#!/usr/bin/env node
/**
 * Slim PTAL local harness:
 *   - Optional backend & frontend launcher with readiness polling
 *   - Multi-origin fault-injection proxy cluster (one isolated localhost origin per slot)
 *   - Live HTTP fault switching (`ptal faults`), log inspection (`ptal logs`),
 *     health check (`ptal status`), and process-group-safe teardown (`ptal stop`)
 *
 * PTAL does NOT wrap Playwright, fetch, or shell commands in custom driver DSLs:
 * `ptal start` prints the isolated slot URLs and control API so your coding agent
 * drives them directly with Playwright, curl/fetch, or isolated temp-HOME shells.
 */

import { execFileSync, execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { stopChaosDaemon } from './chaos.mjs';
import {
  DIRECT_MODE_PRODUCTION_WARNING,
  VALID_TARGET_KINDS,
  directModeAdvisory,
  inlineDirectConfig,
  loadConfig,
  resolveConfigPath,
  resolveSeedFn,
  resolveSlots,
  resolveStateFile,
} from './config.mjs';
import { scaffoldRejections } from './rejections.mjs';
import { getArg, hasFlag, normalizeSeed } from './utils.mjs';

const INIT_HELP = `ptal init — scaffold ptal.config.mjs and .ptal/ baseline files

Usage:
  ptal init [--kind web|api|cli] [--dir <path>] [--force]

Options:
  --kind <kind>   Target kind: web (default), api, or cli
  --dir <path>    Project directory (default: current directory)
  --force         Overwrite existing scaffolded files
`;

const START_HELP = `ptal start — start optional backend/frontend and multi-origin fault proxy

Usage:
  ptal start [--config <path>] [--url <url>] [--kind web|api|cli] [--fault-preset <p>] [--fault-seed <n>] [--skip-seed]

Options:
  --config <path>        Path to ptal.config.mjs
  --url <url>            Start in direct mode against an already-running URL
  --kind <kind>          Override target kind (web, api, cli)
  --fault-preset <name>  Initial HTTP fault preset (default: off)
  --fault-seed <n>       Deterministic RNG seed for probabilistic faults
  --skip-seed            Skip configured seed hook
`;

const STOP_HELP = `ptal stop — stop managed PTAL processes and preserve run artifacts

Usage:
  ptal stop [--config <path>] [--url <url>]
`;

const STATUS_HELP = `ptal status — check health of managed backend, frontend, and proxy cluster

Usage:
  ptal status [--config <path>] [--url <url>]
`;

const LOGS_HELP = `ptal logs — inspect backend logs, faults.jsonl, and chaos.jsonl

Usage:
  ptal logs [--config <path>] [--url <url>] [--tail <n>] [--errors]

Options:
  --tail <n>   Number of log lines to show (positive integer, default: 80)
  --errors     Filter server log to warning/error and 4xx/5xx lines
`;

const FAULTS_HELP = `ptal faults — live-switch HTTP fault profiles on fault-injected proxy slots

Usage:
  ptal faults [status] [--verbose|--json]
  ptal faults <preset> [--rate <0..1>] [--status <code>] [--delay <ms>] [--path <prefix>] [--methods <list>] [--seed <n>] [--drop|--hang|--html]
  ptal faults fail-next [method] [path] [outcome] [--count <n>] [--delay <ms>]
  ptal faults clear-rules
  ptal faults seed <n>

Options:
  --config <path>  Path to ptal.config.mjs
  --url <url>      Match direct-mode state for this target URL
  --verbose        Print full raw JSON response
  --json           Alias for --verbose
`;

function wantsHelp(args) {
  return hasFlag(args, '--help') || hasFlag(args, '-h');
}

function parseLocalPort(urlStr) {
  if (!urlStr) return null;
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '0.0.0.0') {
      return null;
    }
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    if (!Number.isInteger(port) || port <= 0) return null;
    return { host: host === '0.0.0.0' ? '127.0.0.1' : host, port };
  } catch {
    return null;
  }
}

async function isPortAccepting(host, port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      sock.removeAllListeners();
      sock.destroy();
      resolve(val);
    };
    sock.setTimeout(300, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

async function assertPortAvailable(port, label, host = '127.0.0.1') {
  if (!Number.isInteger(port) || port <= 0) return;
  const hostsToCheck = host === 'localhost' ? ['127.0.0.1', '::1'] : [host];
  for (const h of hostsToCheck) {
    if (await isPortAccepting(h, port)) {
      throw new Error(`Port ${port} is already in use (${label} at ${h}:${port})`);
    }
  }
  await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', (err) => {
      if (err?.code === 'EADDRINUSE') {
        reject(new Error(`Port ${port} is already in use (${label} at 127.0.0.1:${port})`));
      } else {
        resolve();
      }
    });
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      srv.close(() => resolve());
    });
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROXY_PATH = path.join(__dirname, 'proxy.mjs');

const ROUNDS_HEADER = `# PTAL Rounds

Append-only history of QA and review rounds.

| Date | Commit | Kind | Slots | Personas | Novelty & Seeds | Findings | Rechecks | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
`;

const BRAND_RUBRIC_TEMPLATE = `# Brand rubric

Replace placeholders with this product's voice, palette, and typography rules.

## Voice
- Calm, specific, concise.

## Palette & Typography
- Describe surfaces, text, accent colors, and type scale.

## Do / Don't
- List concrete rules and patterns to keep or avoid.
`;

// ── Process-group management (guards against orphan children & PID reuse) ──

function readProcStat(pid) {
  if (!pid || process.platform === 'win32') return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen < 0) return null;
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
    if (fields.length < 3) return null;
    return { state: fields[0], pgrp: Number(fields[2]) };
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  const stat = readProcStat(pid);
  if (stat) return stat.state !== 'Z' && stat.state !== 'X';
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function orderGroupPids(leaderPid, pids) {
  if (pids.includes(leaderPid)) return [leaderPid, ...pids.filter((pid) => pid !== leaderPid)];
  return pids;
}

function listProcessGroupPidsFromProc(leaderPid) {
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return [];
  }
  const pids = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const stat = readProcStat(pid);
    if (stat?.pgrp === leaderPid) pids.push(pid);
  }
  return pids;
}

function listProcessGroupPids(leaderPid) {
  if (!leaderPid || typeof leaderPid !== 'number' || leaderPid <= 0) return [];
  if (process.platform === 'win32') return isPidAlive(leaderPid) ? [leaderPid] : [];
  if (process.platform === 'linux') {
    const fromProc = listProcessGroupPidsFromProc(leaderPid);
    if (fromProc.length || !isPidAlive(leaderPid)) return orderGroupPids(leaderPid, fromProc);
  }
  try {
    const out = execFileSync('ps', ['-o', 'pid=', '-g', String(leaderPid)], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const pids = [];
    for (const line of out.split('\n')) {
      const pid = Number(line.trim());
      if (Number.isInteger(pid) && pid > 0 && !pids.includes(pid)) pids.push(pid);
    }
    if (!pids.length && isPidAlive(leaderPid)) return [leaderPid];
    return orderGroupPids(leaderPid, pids);
  } catch {
    const fromProc = listProcessGroupPidsFromProc(leaderPid);
    if (fromProc.length) return orderGroupPids(leaderPid, fromProc);
    return isPidAlive(leaderPid) ? [leaderPid] : [];
  }
}

function captureGroupPids(leaderPid) {
  if (!leaderPid) return [];
  const pids = listProcessGroupPids(leaderPid).filter((pid) => pid === leaderPid || isPidAlive(pid));
  if (!pids.includes(leaderPid)) pids.unshift(leaderPid);
  return pids;
}

function readPidPgrp(pid) {
  if (!pid || typeof pid !== 'number' || process.platform === 'win32') return null;
  const stat = readProcStat(pid);
  if (stat) return Number.isInteger(stat.pgrp) ? stat.pgrp : null;
  try {
    const out = execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const pgrp = Number(out.trim());
    return Number.isInteger(pgrp) && pgrp > 0 ? pgrp : null;
  } catch {
    return null;
  }
}

function isGroupAlive(leaderPid, recordedPids = []) {
  if (!leaderPid || typeof leaderPid !== 'number') return false;
  if (isPidAlive(leaderPid)) return true;
  if (listProcessGroupPids(leaderPid).some((pid) => isPidAlive(pid))) return true;
  for (const pid of recordedPids || []) {
    if (!pid || pid === leaderPid || !isPidAlive(pid)) continue;
    if (process.platform === 'win32') return true;
    if (readPidPgrp(pid) === leaderPid) return true;
  }
  return false;
}

function signalTarget(target, signal, labelPid) {
  try {
    process.kill(target, signal);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') {
      const error = new Error(`Cannot stop process ${labelPid}: permission denied`);
      error.code = 'EPERM';
      throw error;
    }
    if (err?.code === 'ESRCH' || err?.code === 'EINVAL') return false;
    throw err;
  }
}

function signalGroup(leaderPid, signal, recordedPids = []) {
  if (!leaderPid || typeof leaderPid !== 'number' || leaderPid <= 1) return false;
  let signaled = false;
  if (process.platform !== 'win32') {
    const stat = readProcStat(leaderPid);
    if (!stat || stat.pgrp === leaderPid) {
      signaled = signalTarget(-leaderPid, signal, leaderPid) || signaled;
    }
  }
  signaled = signalTarget(leaderPid, signal, leaderPid) || signaled;
  for (const pid of recordedPids || []) {
    if (!pid || pid === leaderPid || pid <= 1 || !isPidAlive(pid)) continue;
    if (process.platform !== 'win32' && readPidPgrp(pid) !== leaderPid) continue;
    signaled = signalTarget(pid, signal, pid) || signaled;
  }
  return signaled;
}

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeGroups(entries) {
  const groups = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!entry) continue;
    const pid = typeof entry === 'number' ? entry : entry.pid;
    if (!pid || typeof pid !== 'number' || seen.has(pid)) continue;
    seen.add(pid);
    const recorded = typeof entry === 'number' ? [] : entry.groupPids;
    groups.push({ pid, groupPids: Array.isArray(recorded) ? [...new Set(recorded.filter(Boolean))] : [] });
  }
  return groups;
}

async function stopProcessGroups(entries, { termGraceMs = 3000, killWaitMs = 2000 } = {}) {
  const groups = normalizeGroups(entries);
  if (!groups.length) return false;
  for (const g of groups) {
    for (const p of listProcessGroupPids(g.pid)) {
      if (!g.groupPids.includes(p)) g.groupPids.push(p);
    }
  }
  let stoppedAny = false;
  for (const g of groups) {
    if (isGroupAlive(g.pid, g.groupPids)) {
      stoppedAny = signalGroup(g.pid, 'SIGTERM', g.groupPids) || stoppedAny;
    }
  }
  const termDeadline = Date.now() + termGraceMs;
  while (Date.now() < termDeadline) {
    if (!groups.some((g) => isGroupAlive(g.pid, g.groupPids))) return stoppedAny;
    await sleepAsync(40);
  }
  const survivors = groups.filter((g) => isGroupAlive(g.pid, g.groupPids));
  if (survivors.length) {
    for (const g of survivors) {
      for (const p of listProcessGroupPids(g.pid)) {
        if (!g.groupPids.includes(p)) g.groupPids.push(p);
      }
      try {
        stoppedAny = signalGroup(g.pid, 'SIGKILL', g.groupPids) || stoppedAny;
      } catch {
        // SIGTERM already reported permission errors; SIGKILL is best-effort
        // (on macOS, signaling a just-exited zombie pgrp returns EPERM).
      }
    }
    const killDeadline = Date.now() + killWaitMs;
    while (Date.now() < killDeadline) {
      if (!survivors.some((g) => isGroupAlive(g.pid, g.groupPids))) break;
      await sleepAsync(40);
    }
  }
  return stoppedAny;
}

async function stopRunning(stateFile) {
  if (!fs.existsSync(stateFile)) return false;
  let state;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    fs.rmSync(stateFile, { force: true });
    return false;
  }
  if (state.runDir) {
    try {
      stopChaosDaemon(state.runDir);
    } catch {
      // best effort
    }
  }
  const groups = [
    { pid: state.proxyPid, groupPids: state.proxyGroupPids },
    { pid: state.faultControlPid, groupPids: state.faultControlGroupPids },
    { pid: state.frontendPid, groupPids: state.frontendGroupPids },
    { pid: state.backendPid, groupPids: state.backendGroupPids },
  ];
  const stopped = await stopProcessGroups(groups);
  fs.rmSync(stateFile, { force: true });
  return stopped;
}

async function rollbackStartup(stateFile, groups, cause) {
  let cleanupErr = null;
  try {
    await stopProcessGroups(groups);
  } catch (err) {
    cleanupErr = err;
  }
  try {
    fs.rmSync(stateFile, { force: true });
  } catch {
    // ignore
  }
  if (cleanupErr) {
    throw new Error(`${cause.message} (rollback error: ${cleanupErr.message})`);
  }
}

async function waitForHttp(url, timeoutMs = 20_000, label = url, watchPid = null, validate = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (watchPid && !isPidAlive(watchPid)) {
      throw new Error(`${label} process exited before becoming ready`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      const ok = validate ? await validate(res) : res.status >= 200 && res.status < 500;
      if (ok) {
        if (watchPid && !isPidAlive(watchPid)) {
          throw new Error(`${label} process exited before becoming ready`);
        }
        return res;
      }
    } catch (err) {
      if (err?.message?.includes('exited before becoming ready')) throw err;
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${label} not reachable at ${url}`);
}

function ptalStatusValidator(expectedPid, expectedRunDir) {
  return async (res) => {
    if (res.status !== 200) return false;
    try {
      const data = await res.json();
      return data?.ok === true && data?.pid === expectedPid && data?.runDir === expectedRunDir;
    } catch {
      return false;
    }
  };
}

function spawnDetached(cmd, { cwd, env, logFile }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(cmd, {
    cwd,
    env,
    shell: true,
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  fs.closeSync(fd);
  return child.pid;
}

function beginRun(config) {
  fs.mkdirSync(config.workDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runDir = path.join(config.workDir, `run-${stamp}`);
  fs.mkdirSync(runDir, { recursive: true });
  const currentLink = path.join(config.workDir, 'current');
  try {
    fs.rmSync(currentLink, { force: true });
    fs.symlinkSync(runDir, currentLink);
  } catch {
    // non-fatal
  }
  return runDir;
}

// ── CLI Commands ──

export async function cmdInit(args = []) {
  if (wantsHelp(args)) {
    console.log(INIT_HELP);
    return;
  }
  const targetDir = path.resolve(getArg(args, '--dir', process.cwd()));
  const force = hasFlag(args, '--force');
  const rawKind = getArg(args, '--kind', 'web');
  const kind = String(rawKind ?? 'web').trim().toLowerCase();
  if (!VALID_TARGET_KINDS.has(kind)) {
    throw new Error(`Invalid --kind "${rawKind}". Expected one of: ${[...VALID_TARGET_KINDS].join(', ')}`);
  }
  const appName = path.basename(targetDir);

  const created = [];
  const skipped = [];
  const writeOnce = (rel, content) => {
    const abs = path.join(targetDir, rel);
    if (!force && fs.existsSync(abs)) {
      skipped.push(abs);
      return;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    created.push(abs);
  };

  let configContent;
  if (kind === 'api') {
    configContent = `export default {
  name: ${JSON.stringify(appName)},
  target: {
    kind: 'api',
    backend: {
      url: 'http://127.0.0.1:8080',
      health: '/healthz',
      // cmd: 'npm run dev:api',
    },
  },
  proxy: {
    controlPort: 8100,
    apiPrefixes: ['/'],
    healthPaths: ['/healthz', '/health'],
  },
  slots: [
    { id: 'client-primary', port: 8101, role: 'user', faultInjected: false },
    { id: 'chaos-api', port: 8199, role: 'user', faultInjected: true },
  ],
};
`;
  } else if (kind === 'cli') {
    configContent = `export default {
  name: ${JSON.stringify(appName)},
  target: {
    kind: 'cli',
  },
  proxy: {
    controlPort: 8100,
  },
};
`;
  } else {
    configContent = `export default {
  name: ${JSON.stringify(appName)},
  target: {
    kind: 'web',
    backend: {
      url: 'http://127.0.0.1:8080',
      health: '/healthz',
      // cmd: 'npm run dev:api',
    },
    frontend: {
      mode: 'proxy',
      url: 'http://127.0.0.1:5173',
      // cmd: 'npm run dev',
    },
  },
  proxy: {
    controlPort: 8100,
    apiPrefixes: ['/api/', '/v1/'],
    healthPaths: ['/healthz', '/health'],
  },
  slots: [
    { id: 'user-primary', port: 8101, role: 'user', faultInjected: false },
    { id: 'user-peer', port: 8102, role: 'user', faultInjected: false },
    { id: 'chaos-network', port: 8199, role: 'user', faultInjected: true },
  ],
};
`;
  }

  writeOnce('ptal.config.mjs', configContent);
  writeOnce(
    '.ptal/by-design.md',
    '# Intentional "By Design" Behaviors & Exclusions\n\nDocument deliberate product choices here so QA and design reviews do not re-flag them.\n',
  );
  writeOnce(
    '.ptal/journeys.md',
    '# Core Journeys\n\nList the critical user journeys and edge cases to test.\n',
  );
  if (kind === 'web') writeOnce('.ptal/brand-rubric.md', BRAND_RUBRIC_TEMPLATE);
  const rej = scaffoldRejections(targetDir);
  if (rej.created) created.push(rej.file);
  else skipped.push(rej.file);
  writeOnce('.ptal/rounds.md', ROUNDS_HEADER);

  console.log(`[ptal] init complete (${kind})`);
  for (const p of created) console.log(`  created: ${p}`);
  for (const p of skipped) console.log(`  skipped (exists): ${p}`);
}

export async function cmdStart(args = []) {
  if (wantsHelp(args)) {
    console.log(START_HELP);
    return;
  }
  const urlArg = getArg(args, '--url', '');
  const kindArg = getArg(args, '--kind', '');
  const faultPreset = getArg(args, '--fault-preset', 'off');
  const faultSeed = normalizeSeed(getArg(args, '--fault-seed', ''));
  const skipSeed = hasFlag(args, '--skip-seed');

  const configArg = getArg(args, '--config', '');
  const resolvedConfigPath = urlArg ? '' : resolveConfigPath(configArg || undefined);
  const config = urlArg
    ? inlineDirectConfig(urlArg, { kind: kindArg || 'web' }).config
    : await loadConfig(configArg || undefined);
  const kind = kindArg || config.target.kind || 'web';
  const stateFile = path.join(config.workDir, 'state.json');

  if (fs.existsSync(stateFile)) {
    await stopRunning(stateFile);
  }

  const runDir = beginRun(config);
  const scenarioLogPath = path.join(runDir, 'scenario.log');
  const faultsLogPath = path.join(runDir, 'faults.jsonl');
  const manifestPath = path.join(runDir, 'manifest.json');

  let backendPid = null;
  let backendGroupPids = [];
  let frontendPid = null;
  let frontendGroupPids = [];
  let proxyPid = null;
  let proxyGroupPids = [];
  let startupCommitted = false;

  try {
    // Direct URL mode: print advisory, launch control server only (for /_ptal/sync & /_ptal/faults)
    if (config.target.mode === 'direct') {
      for (const line of directModeAdvisory(config.target.url)) console.log(`[ptal] ${line}`);
      const slots = await resolveSlots(config);
      const controlPort = Number(config.proxy.controlPort) || 8100;
      await assertPortAvailable(controlPort, 'control server');
      const proxyLog = path.join(runDir, 'proxy.log');
      const proxyConfigPath = path.join(runDir, 'proxy-config.json');
      fs.writeFileSync(
        proxyConfigPath,
        JSON.stringify(
          {
            mode: 'direct-faults',
            ...(resolvedConfigPath ? { configPath: resolvedConfigPath } : {}),
            runDir,
            allowAnySyncSlot: Boolean(urlArg),
            controlPort,
            targetUrl: config.target.url,
            faultPreset,
            faultSeed,
            faultsLogPath,
            scenarioLogPath,
            slots,
            apiPrefixes: config.proxy.apiPrefixes,
            healthPaths: config.proxy.healthPaths,
            authPaths: config.proxy.authPaths,
            writeMethods: config.proxy.writeMethods,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
      const fd = fs.openSync(proxyLog, 'a');
      const child = spawn(process.execPath, [PROXY_PATH, proxyConfigPath], {
        cwd: config.baseDir,
        env: process.env,
        detached: true,
        stdio: ['ignore', fd, fd],
      });
      child.unref();
      fs.closeSync(fd);
      proxyPid = child.pid;
      const controlUrl = `http://127.0.0.1:${controlPort}`;
      await waitForHttp(
        `${controlUrl}/_ptal/status`,
        10_000,
        'control server',
        proxyPid,
        ptalStatusValidator(proxyPid, runDir),
      );
      proxyGroupPids = captureGroupPids(proxyPid);

      const state = {
        mode: 'direct',
        kind,
        targetUrl: config.target.url,
        runDir,
        manifestPath,
        controlUrl,
        faultSeed,
        faultPreset,
        faultsLogPath,
        scenarioLogPath,
        faultControlPid: proxyPid,
        faultControlGroupPids: proxyGroupPids,
      };
      fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n', 'utf8');
      const manifest = {
        name: config.name,
        kind,
        mode: 'direct',
        targetUrl: config.target.url,
        runDir,
        controlUrl,
        faultSeed,
        scenarioLogPath,
        slots: [{ id: 'user', url: config.target.url, faultInjected: false }],
      };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      console.log(`\n[ptal] environment ready (${config.name}) [direct]`);
      console.log(`  Target:   ${config.target.url}`);
      console.log(`  Run dir:  ${runDir}`);
      console.log(`  Control:  ${controlUrl}/_ptal/status`);
      console.log(`  Sync log: ${scenarioLogPath}`);
      console.log(`  Notice:   ${DIRECT_MODE_PRODUCTION_WARNING}\n`);
      startupCommitted = true;
      return;
    }

    // Launch optional managed backend
    const backendUrl = config.target.backend?.url || '';
    const serverLogPath = path.join(runDir, config.target.backend?.logFile || 'server.log');
    if (config.target.backend?.cmd) {
      const localBackend = parseLocalPort(backendUrl);
      if (localBackend) {
        await assertPortAvailable(localBackend.port, 'backend', localBackend.host);
      }
      console.log(`[ptal] starting backend: ${config.target.backend.cmd}`);
      backendPid = spawnDetached(config.target.backend.cmd, {
        cwd: config.target.backend.cwd || config.baseDir,
        env: { ...process.env, PTAL_RUN_DIR: runDir, ...(config.target.backend.env || {}) },
        logFile: serverLogPath,
      });
      const healthUrl = `${backendUrl.replace(/\/+$/, '')}${config.target.backend.health || '/healthz'}`;
      await waitForHttp(healthUrl, config.target.backend.readyTimeoutMs || 30_000, 'backend', backendPid);
      backendGroupPids = captureGroupPids(backendPid);
    }

    // Launch optional managed frontend dev server
    if (kind === 'web' && config.target.frontend?.mode === 'proxy' && config.target.frontend?.cmd) {
      const localFrontend = parseLocalPort(config.target.frontend.url);
      if (localFrontend) {
        await assertPortAvailable(localFrontend.port, 'frontend dev server', localFrontend.host);
      }
      console.log(`[ptal] starting frontend: ${config.target.frontend.cmd}`);
      const frontendLog = path.join(runDir, 'frontend.log');
      frontendPid = spawnDetached(config.target.frontend.cmd, {
        cwd: config.target.frontend.cwd || config.baseDir,
        env: { ...process.env, PTAL_RUN_DIR: runDir, ...(config.target.frontend.env || {}) },
        logFile: frontendLog,
      });
      await waitForHttp(
        config.target.frontend.url,
        config.target.frontend.readyTimeoutMs || 30_000,
        'frontend dev server',
        frontendPid,
      );
      frontendGroupPids = captureGroupPids(frontendPid);
    }

    // Optional seed hook
    const slots = await resolveSlots(config);
    if (!skipSeed) {
      const seedFn = await resolveSeedFn(config);
      if (seedFn) {
        console.log('[ptal] running seed hook...');
        await seedFn({ config, slots, backendUrl, runDir });
      }
    }

    // Start multi-origin fault-injection proxy cluster (or control-only for CLI)
    const controlPort = Number(config.proxy.controlPort) || 8100;
    await assertPortAvailable(controlPort, 'control server');
    if (kind !== 'cli') {
      for (const s of slots) {
        const slotPort = Number(s?.port);
        if (Number.isInteger(slotPort) && slotPort > 0) {
          await assertPortAvailable(slotPort, `slot "${s.id}"`);
        }
      }
    }
    const controlUrl = `http://127.0.0.1:${controlPort}`;
    const proxyLog = path.join(runDir, 'proxy.log');
    const proxyConfigPath = path.join(runDir, 'proxy-config.json');
    const proxyPayload = {
      ...(kind === 'cli' ? { mode: 'direct-faults' } : {}),
      ...(resolvedConfigPath ? { configPath: resolvedConfigPath } : {}),
      runDir,
      controlPort,
      backendUrl,
      frontend: kind === 'web' ? config.target.frontend : null,
      slots,
      faultPreset,
      faultSeed,
      faultsLogPath,
      scenarioLogPath,
      apiPrefixes: config.proxy.apiPrefixes,
      healthPaths: config.proxy.healthPaths,
      authPaths: config.proxy.authPaths,
      writeMethods: config.proxy.writeMethods,
      rewriteOriginPrefixes: config.proxy.rewriteOriginPrefixes,
      bootstrapStorage: config.proxy.bootstrapStorage,
    };
    fs.writeFileSync(proxyConfigPath, JSON.stringify(proxyPayload, null, 2) + '\n', 'utf8');

    const fd = fs.openSync(proxyLog, 'a');
    const proxyChild = spawn(process.execPath, [PROXY_PATH, proxyConfigPath], {
      cwd: config.baseDir,
      env: process.env,
      detached: true,
      stdio: ['ignore', fd, fd],
    });
    proxyChild.unref();
    fs.closeSync(fd);
    proxyPid = proxyChild.pid;

    await waitForHttp(
      `${controlUrl}/_ptal/status`,
      15_000,
      'proxy cluster',
      proxyPid,
      ptalStatusValidator(proxyPid, runDir),
    );
    proxyGroupPids = captureGroupPids(proxyPid);

    const state = {
      mode: kind === 'cli' ? 'cli' : 'proxy',
      kind,
      runDir,
      manifestPath,
      controlUrl,
      faultSeed,
      faultPreset,
      serverLogPath,
      faultsLogPath,
      scenarioLogPath,
      backendPid,
      backendGroupPids,
      backendSpec: config.target.backend?.cmd
        ? {
            cmd: config.target.backend.cmd,
            cwd: config.target.backend.cwd || config.baseDir,
            env: config.target.backend.env || {},
          }
        : null,
      frontendPid,
      frontendGroupPids,
      proxyPid,
      proxyGroupPids,
    };
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n', 'utf8');

    const manifest = {
      name: config.name,
      kind,
      runDir,
      backendUrl: backendUrl || null,
      controlUrl,
      faultSeed,
      faultPreset,
      scenarioLogPath,
      slots: slots.map((s) => ({
        id: s.id,
        url: kind === 'cli' ? null : `http://127.0.0.1:${s.port}`,
        role: s.role || 'user',
        faultInjected: Boolean(s.faultInjected),
        journey: s.journey || s.description || '',
      })),
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    console.log(`\n[ptal] environment ready (${config.name}) [${kind}]`);
    console.log(`  Run dir:  ${runDir}`);
    if (backendUrl) console.log(`  Backend:  ${backendUrl}`);
    if (kind === 'web' && config.target.frontend) {
      console.log(`  Frontend: ${config.target.frontend.mode} (${config.target.frontend.dir || config.target.frontend.url})`);
    }
    console.log(`  Control:  ${controlUrl}/_ptal/status (fault seed: ${faultSeed})`);
    console.log(`  Sync log: ${scenarioLogPath}`);
    console.log(`  Manifest: ${manifestPath}`);
    if (kind !== 'cli') {
      console.log('\n  Isolated Slot URLs (drive directly with Playwright or curl/fetch):');
      for (const s of manifest.slots) {
        const tag = s.faultInjected ? `FAULT:${faultPreset}` : 'normal';
        console.log(`    ${s.id.padEnd(18)} ${String(s.url).padEnd(26)} [${s.role}, ${tag}]`);
      }
    }
    console.log('');
    startupCommitted = true;
  } catch (err) {
    if (!startupCommitted) {
      await rollbackStartup(
        stateFile,
        [
          { pid: proxyPid, groupPids: proxyGroupPids },
          { pid: frontendPid, groupPids: frontendGroupPids },
          { pid: backendPid, groupPids: backendGroupPids },
        ],
        err,
      );
    }
    throw err;
  }
}

export async function cmdStatus(args = []) {
  if (wantsHelp(args)) {
    console.log(STATUS_HELP);
    return;
  }
  const { stateFile } = await resolveStateFile(args);
  if (!fs.existsSync(stateFile)) {
    console.log('[ptal] not running (no state file)');
    process.exit(1);
  }
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const proxyAlive = state.proxyPid
    ? isGroupAlive(state.proxyPid, state.proxyGroupPids)
    : isGroupAlive(state.faultControlPid, state.faultControlGroupPids);
  const backendAlive = state.backendPid ? isGroupAlive(state.backendPid, state.backendGroupPids) : true;
  const frontendAlive = state.frontendPid ? isGroupAlive(state.frontendPid, state.frontendGroupPids) : true;
  let liveStatus = null;
  if (proxyAlive && state.controlUrl) {
    try {
      const r = await fetch(`${state.controlUrl}/_ptal/status`);
      if (r.ok) liveStatus = await r.json();
    } catch {
      // ignore
    }
  }
  const running = proxyAlive && backendAlive && frontendAlive;
  console.log(
    JSON.stringify(
      {
        running,
        kind: state.kind || 'web',
        mode: state.mode || 'proxy',
        proxyAlive,
        backendAlive,
        frontendAlive,
        runDir: state.runDir,
        manifestPath: state.manifestPath,
        liveStatus,
      },
      null,
      2,
    ),
  );
  if (!running) process.exit(1);
}

export async function cmdFaults(args = []) {
  if (wantsHelp(args)) {
    console.log(FAULTS_HELP);
    return;
  }
  let controlUrl = process.env.PTAL_CONTROL_URL || '';
  try {
    const { config, stateFile } = await resolveStateFile(args);
    if (fs.existsSync(stateFile)) {
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!controlUrl && state?.controlUrl) controlUrl = state.controlUrl;
    }
    if (!controlUrl) controlUrl = `http://127.0.0.1:${config.proxy.controlPort}`;
  } catch {
    if (!controlUrl) controlUrl = `http://127.0.0.1:${process.env.PTAL_CONTROL_PORT || 8100}`;
  }

  const verbose = hasFlag(args, '--verbose') || hasFlag(args, '--json');
  const printFaultReply = (text, ok = true) => {
    if (verbose) {
      console.log(text);
      return;
    }
    try {
      const parsed = JSON.parse(text);
      if (parsed?.ok === false || parsed?.error) {
        console.error(`[ptal] faults error: ${parsed.error || 'request failed'}`);
        return;
      }
      const status = parsed?.faults ?? parsed;
      const preset = parsed?.config?.preset ?? status?.config?.preset ?? parsed?.preset ?? 'unknown';
      const seed = parsed?.seed ?? status?.seed ?? null;
      const injected = status?.injectedCount ?? 0;
      const passed = status?.passedCount ?? 0;
      const pending = Array.isArray(status?.pendingRules) ? status.pendingRules.length : 0;
      console.log(
        `[ptal] faults: preset=${preset}${seed != null ? ` seed=${seed}` : ''} injected=${injected} passed=${passed} pending=${pending}`,
      );
    } catch {
      if (!ok) console.error(`[ptal] faults error: ${text}`);
      else console.log(text);
    }
  };

  const filtered = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--config' || args[i] === '--url') {
      i++;
      continue;
    }
    if (args[i] === '--verbose' || args[i] === '--json') continue;
    filtered.push(args[i]);
  }

  const sub = filtered[0] || 'status';
  if (sub === 'status') {
    const r = await fetch(`${controlUrl}/_ptal/faults`);
    printFaultReply(await r.text(), r.ok);
    if (!r.ok) process.exit(1);
    return;
  }

  let body;
  if (sub === 'fail-next') {
    const positionals = [];
    for (let i = 1; i < filtered.length; i++) {
      if (filtered[i] === '--count' || filtered[i] === '--delay') {
        i++;
        continue;
      }
      positionals.push(filtered[i]);
    }
    const [method = '*', matchPath = '*', outcome = '503'] = positionals;
    const rawCount = getArg(filtered, '--count', '1');
    const count = Number(rawCount);
    if (String(rawCount).trim() === '' || !Number.isInteger(count) || count < 1) {
      throw new Error(`Invalid --count "${rawCount}". Expected a positive integer.`);
    }
    body = {
      action: 'fail-next',
      method,
      path: matchPath,
      outcome,
      count,
    };
    const delayMs = getArg(filtered, '--delay', '');
    if (delayMs) body.delayMs = Number(delayMs);
  } else if (sub === 'clear-rules') {
    body = { action: 'clear-rules' };
  } else if (sub === 'seed') {
    const rawSeed = filtered[1];
    const parsedSeed = Number(rawSeed);
    if (rawSeed == null || String(rawSeed).trim() === '' || !Number.isInteger(parsedSeed)) {
      throw new Error(`Invalid seed "${rawSeed ?? ''}". Expected a finite integer.`);
    }
    body = { seed: parsedSeed };
  } else {
    body = { preset: sub };
    const rate = getArg(filtered, '--rate', '');
    const status = getArg(filtered, '--status', '');
    const delayMs = getArg(filtered, '--delay', '');
    const pathPrefix = getArg(filtered, '--path', '');
    const methods = getArg(filtered, '--methods', '');
    const seed = getArg(filtered, '--seed', '');
    if (rate) body.rate = Number(rate);
    if (status) body.status = Number(status);
    if (delayMs) body.delayMs = Number(delayMs);
    if (pathPrefix) body.pathPrefix = pathPrefix;
    if (methods) body.methods = methods.split(',').map((m) => m.trim().toUpperCase());
    if (seed !== '') {
      const parsedSeed = Number(seed);
      if (!Number.isInteger(parsedSeed)) {
        throw new Error(`Invalid --seed "${seed}". Expected a finite integer.`);
      }
      body.seed = parsedSeed;
    }
    if (hasFlag(filtered, '--drop')) body.drop = true;
    if (hasFlag(filtered, '--hang')) body.hang = true;
    if (hasFlag(filtered, '--html')) body.html = true;
  }

  const r = await fetch(`${controlUrl}/_ptal/faults`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  printFaultReply(await r.text(), r.ok);
  if (!r.ok) process.exit(1);
}

export async function cmdLogs(args = []) {
  if (wantsHelp(args)) {
    console.log(LOGS_HELP);
    return;
  }
  const rawTail = getArg(args, '--tail', '80');
  const tail = Number(rawTail);
  if (String(rawTail).trim() === '' || !Number.isInteger(tail) || tail < 1) {
    throw new Error(`Invalid --tail "${rawTail}". Expected a positive integer.`);
  }
  const { config, stateFile } = await resolveStateFile(args);
  let state = null;
  if (fs.existsSync(stateFile)) {
    try {
      state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
      state = null;
    }
  }
  const runDir = state?.runDir
    ? state.runDir
    : fs.existsSync(path.join(config.workDir, 'current'))
      ? fs.realpathSync(path.join(config.workDir, 'current'))
      : '';
  if (!runDir) throw new Error('No run directory found');

  const errorsOnly = hasFlag(args, '--errors');
  const serverLog = path.join(runDir, config.target.backend?.logFile || 'server.log');
  if (fs.existsSync(serverLog)) {
    let lines = fs.readFileSync(serverLog, 'utf8').trim().split('\n').filter(Boolean);
    if (errorsOnly) {
      lines = lines.filter((l) => /error|warn|status=5\d\d|status=4\d\d|\s5\d\d\s|\s4\d\d\s/i.test(l));
    }
    console.log(`=== ${serverLog} (last ${Math.min(tail, lines.length)} lines) ===`);
    console.log(lines.slice(-tail).join('\n'));
  }
  for (const [label, file] of [
    ['injected faults', path.join(runDir, 'faults.jsonl')],
    ['process chaos events', path.join(runDir, 'chaos.jsonl')],
  ]) {
    if (fs.existsSync(file)) {
      const flines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
      console.log(`\n=== ${file} (${flines.length} ${label}, showing last ${Math.min(20, flines.length)}) ===`);
      if (flines.length) console.log(flines.slice(-20).join('\n'));
    }
  }
}

export async function cmdStop(args = []) {
  if (wantsHelp(args)) {
    console.log(STOP_HELP);
    return;
  }
  const { config, stateFile } = await resolveStateFile(args);
  let runDir = '';
  if (fs.existsSync(stateFile)) {
    try {
      runDir = JSON.parse(fs.readFileSync(stateFile, 'utf8')).runDir || '';
    } catch {
      // ignore
    }
  }
  const stopped = await stopRunning(stateFile);
  if (config.teardown?.cmd) {
    try {
      execSync(config.teardown.cmd, {
        cwd: config.teardown.cwd || config.baseDir,
        timeout: config.teardown.timeoutMs || 15_000,
        env: { ...process.env, PTAL_RUN_DIR: runDir, ...(config.teardown.env || {}) },
        stdio: 'pipe',
      });
    } catch (err) {
      console.error(`[ptal] teardown hook warning: ${err.message}`);
    }
  }
  console.log(
    stopped
      ? `[ptal] stopped harness (artifacts preserved at ${runDir})`
      : '[ptal] harness was not running',
  );
}
