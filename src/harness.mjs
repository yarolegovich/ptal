#!/usr/bin/env node
/**
 * Generalized PTAL orchestrator.
 *
 * Loads `ptal.config.mjs`, runs `doctor` preflight, manages optional backend
 * & frontend startup (or attaches to already-running URLs), runs optional
 * persona seeding, launches the multi-origin fault-injection proxy cluster,
 * starts isolated per-slot Playwright browser drivers, and provides status,
 * live fault switching, log inspection, screenshot deduplication, and clean
 * teardown.
 *
 * Direct mode (`target: { url }`) skips the proxy. Each slot gets its own
 * Playwright context pointed at that deployed URL, with auth from the slot's
 * `storageState`. Fault-injected slots apply the same presets and fail-next
 * rules in the browser, including cross-origin APIs.
 */

import { execFileSync, execSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeApiDriveScript } from './api-driver.mjs';
import { UNBOOTSTRAPPED_MARKER, inspectProject } from './bootstrap.mjs';
import { BudgetExceededError, applyRunBudget, budgetFlagsFromArgs, driverBudgetArgs } from './budget.mjs';
import { stopChaosDaemon } from './chaos.mjs';
import { initCliSlotSandbox, loadBgRegistry } from './cli-driver.mjs';
import {
  DIRECT_MODE_PRODUCTION_WARNING,
  directModeAdvisory,
  inlineDirectConfig,
  loadConfig,
  materializeStorageState,
  resolveSeedFn,
  resolveStateFile,
} from './config.mjs';
import { formatDoctorReport, runDoctor } from './doctor.mjs';
import { assignRechecksToSlots, discoverOpenIssues, writeRecheckArtifacts } from './recheck.mjs';
import { scaffoldRejections } from './rejections.mjs';
import { buildRoundPlan, scaffoldRounds } from './rounds.mjs';
import { getArg, hasFlag, normalizeSeed } from './utils.mjs';

const BRAND_RUBRIC_TEMPLATE = `# Brand rubric

Scaffold for design and redesign reviews. Replace the placeholders with this product's voice, palette, and type.

## Voice

- Describe the product voice. Example: calm, specific, and short.

## Palette

- Name the background, text, and accent colors.

## Typography

- Name the typefaces and the sizes for title, body, and labels.

## Do

- Write the rules the product should keep.

## Don't

- Write the patterns the product should avoid.
`;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DRIVER_PATH = path.join(__dirname, 'driver.mjs');
const PROXY_PATH = path.join(__dirname, 'proxy.mjs');

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function readProcStat(pid) {
  if (!pid || process.platform === 'win32') return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen < 0) return null;
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
    if (fields.length < 3) return null;
    return {
      state: fields[0],
      pgrp: Number(fields[2]),
    };
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  const stat = readProcStat(pid);
  // Zombies are not running children; init reaps them after the group is killed.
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

/** PIDs currently in `leaderPid`'s process group, leader first when it is still a member. */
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
    const pgrp = readPidPgrp(pid);
    // Only treat the recorded pid as ours when its current process group still matches,
    // guarding against PID reuse or daemonized processes on both Linux and macOS.
    if (pgrp === leaderPid) return true;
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

/**
 * Signal a detached child and every process still in its group.
 * `kill(-pid)` is the group; the leader pid alone is only the shell wrapper.
 */
function signalGroup(leaderPid, signal, recordedPids = []) {
  if (!leaderPid || typeof leaderPid !== 'number' || leaderPid <= 1) return false;
  let signaled = false;
  if (process.platform !== 'win32') {
    const stat = readProcStat(leaderPid);
    // Detached spawns are group leaders. Once the leader has exited, members
    // keep its pgid, so -pid still reaches them.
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

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
    groups.push({
      pid,
      groupPids: Array.isArray(recorded) && recorded.length ? recorded : [pid],
    });
  }
  return groups;
}

function collectSlotBgGroups(runDir) {
  if (!runDir) return [];
  const slotsRoot = path.join(runDir, 'slots');
  if (!fs.existsSync(slotsRoot)) return [];
  const groups = [];
  for (const slotId of fs.readdirSync(slotsRoot)) {
    const slotDir = path.join(slotsRoot, slotId);
    for (const entry of loadBgRegistry(slotDir)) {
      if (entry?.pid) groups.push({ pid: entry.pid, groupPids: entry.groupPids || [entry.pid] });
    }
  }
  return groups;
}

function groupsFromState(state) {
  if (!state || typeof state !== 'object') return [];
  return normalizeGroups([
    { pid: state.proxyPid, groupPids: state.proxyGroupPids },
    { pid: state.faultControlPid, groupPids: state.faultControlGroupPids },
    { pid: state.backendPid, groupPids: state.backendGroupPids },
    { pid: state.frontendPid, groupPids: state.frontendGroupPids },
    ...(state.drivers ?? []).map((driver) => ({ pid: driver.pid, groupPids: driver.groupPids })),
    ...collectSlotBgGroups(state.runDir),
  ]);
}

function terminatePids(entries, timeoutMs = 5000) {
  const groups = normalizeGroups(entries);
  let stoppedAny = false;
  for (const group of groups) {
    if (!isGroupAlive(group.pid, group.groupPids)) continue;
    if (signalGroup(group.pid, 'SIGTERM', group.groupPids)) stoppedAny = true;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && groups.some((group) => isGroupAlive(group.pid, group.groupPids))) {
    sleepMs(100);
  }

  for (const group of groups) {
    if (!isGroupAlive(group.pid, group.groupPids)) continue;
    try {
      if (signalGroup(group.pid, 'SIGKILL', group.groupPids)) stoppedAny = true;
    } catch {
      // SIGTERM already reported permission errors. SIGKILL is best-effort.
    }
  }
  return stoppedAny;
}

function spawnedGroupGone(leader) {
  if (!leader?.pid) return false;
  if (isGroupAlive(leader.pid, [])) return false;
  // The exit event is async, and /proc can lag a new pid. Once the leader has
  // exited, or the group has been missing for a beat, the stage has failed.
  return leader.exited || Date.now() - leader.started >= 300;
}

async function waitForHttp(url, timeoutMs = 20_000, acceptAnyStatus = false, leader = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (acceptAnyStatus || r.ok) return true;
    } catch {
      // keep polling
    }
    if (spawnedGroupGone(leader)) return false;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function waitForSpawnedHttp(url, timeoutMs, acceptAnyStatus, child) {
  if (!child?.pid) return waitForHttp(url, timeoutMs, acceptAnyStatus);
  const leader = { pid: child.pid, exited: false, started: Date.now() };
  const onExit = () => {
    leader.exited = true;
  };
  child.on('exit', onExit);
  try {
    return await waitForHttp(url, timeoutMs, acceptAnyStatus, leader);
  } finally {
    child.off('exit', onExit);
  }
}

function spawnShellProcess(cmd, { cwd, env, logPath }) {
  const fd = fs.openSync(logPath, 'a');
  // detached: the shell is the process-group leader. `shell: true` otherwise
  // leaves the real server as a child of a wrapper that `kill(pid)` does not reap.
  const child = spawn(cmd, {
    cwd,
    env: { ...process.env, ...env },
    shell: true,
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  fs.closeSync(fd);
  return child;
}

function stopRunning(stateFile) {
  if (!fs.existsSync(stateFile)) return false;
  let state;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return false;
  }

  const stoppedChaos = state.runDir ? stopChaosDaemon(state.runDir) : false;
  const stoppedAny = terminatePids(groupsFromState(state)) || stoppedChaos;
  fs.rmSync(stateFile, { force: true });
  return stoppedAny;
}

function cleanSensitiveRunFiles(runDir) {
  if (!runDir) return;
  const slotsRoot = path.join(runDir, 'slots');
  if (!fs.existsSync(slotsRoot)) return;
  for (const slotId of fs.readdirSync(slotsRoot)) {
    const slotDir = path.join(slotsRoot, slotId);
    for (const rel of ['tmp', 'session.json', 'slot-env.json', 'storage-state.json']) {
      fs.rmSync(path.join(slotDir, rel), { recursive: true, force: true });
    }
  }
}

function runSmokeCheck(config, runDir, args = []) {
  if (!config.smoke?.cmd || hasFlag(args, '--skip-smoke')) return;
  console.log(`[ptal] running smoke check: ${config.smoke.cmd}`);
  const smokeDir = path.join(runDir, 'smoke');
  const smokeHome = path.join(smokeDir, 'home');
  const smokeTmp = path.join(smokeDir, 'tmp');
  fs.mkdirSync(smokeHome, { recursive: true });
  fs.mkdirSync(smokeTmp, { recursive: true });
  const pathPrefix = config.target?.binDir ? `${config.target.binDir}${path.delimiter}` : '';
  try {
    execSync(config.smoke.cmd, {
      cwd: config.smoke.cwd || config.baseDir,
      timeout: config.smoke.timeoutMs || 30_000,
      env: {
        ...process.env,
        ...(config.target?.env || {}),
        ...(config.smoke.env || {}),
        HOME: smokeHome,
        TMPDIR: smokeTmp,
        PTAL_RUN_DIR: runDir,
        PATH: `${pathPrefix}${process.env.PATH || ''}`,
      },
      stdio: 'pipe',
    });
    console.log('[ptal] smoke check passed');
  } catch (err) {
    const stderr = String(err?.stderr || err?.stdout || err?.message || '').trim();
    throw new Error(`Smoke check failed (${config.smoke.cmd}): ${stderr.slice(0, 500)}`);
  }
}

function runOptionalRecheck(config, args, slots, runDir, hooks = {}) {
  const enabled = hasFlag(args, '--recheck') || Boolean(config.recheck?.enabled);
  if (!enabled) return null;
  const discovery = discoverOpenIssues({
    cwd: config.baseDir,
    query: getArg(args, '--recheck-query', '') || config.recheck?.query,
    label: getArg(args, '--recheck-label', '') || config.recheck?.label,
    limit: config.recheck?.limit || 50,
    execGh: hooks.execGh,
  });
  const assignments = assignRechecksToSlots(discovery.issues, slots);
  const files = writeRecheckArtifacts(runDir, discovery, assignments);
  if (!discovery.available) {
    console.log(`[ptal] recheck skipped: ${discovery.reason}`);
  } else {
    console.log(`[ptal] recheck found ${discovery.issues.length} open issue(s) (${files.mdPath})`);
  }
  return { ...discovery, assignments, ...files };
}

function releaseStartupProcesses(stateFile, groups) {
  let recorded = [];
  if (stateFile && fs.existsSync(stateFile)) {
    try {
      recorded = groupsFromState(JSON.parse(fs.readFileSync(stateFile, 'utf8')));
    } catch {
      recorded = [];
    }
  }
  // Throws EPERM so a half-started harness keeps state.json and can be stopped again.
  terminatePids([...recorded, ...groups]);
  if (stateFile) fs.rmSync(stateFile, { force: true });
}

function startupFailure(message, logPath) {
  const error = new Error(message);
  if (logPath) error.logPath = logPath;
  return error;
}

function rollbackStartup(stateFile, groups, err) {
  if (typeof err?.logPath === 'string' && err.logPath) {
    console.error(`[ptal] failing log: ${err.logPath}`);
  }
  releaseStartupProcesses(stateFile, groups);
}

function driverLaunchOptions(hooks = {}) {
  const timeout = Number(hooks.driverReadyTimeoutMs);
  const driverPath = typeof hooks.driverPath === 'string' ? hooks.driverPath.trim() : '';
  return {
    driverPath: driverPath || DRIVER_PATH,
    readyTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 30_000,
  };
}

async function startDrivers(slots, {
  runDir,
  driverBasePort,
  viewport,
  locale,
  colorScheme,
  controlUrl,
  autoAuditOnShot,
  originFor = (slot) => `http://127.0.0.1:${slot.port}`,
  storageStateFor = () => '',
  driverPath = DRIVER_PATH,
  readyTimeoutMs = 30_000,
  startedDrivers = null,
  faultMatchPath = '',
  budget = null,
  deadline = null,
}) {
  const drivers = startedDrivers ?? [];
  const children = new Map();
  for (const [i, slot] of slots.entries()) {
    const port = driverBasePort + i;
    const token = crypto.randomBytes(18).toString('hex');
    const slotDir = path.join(runDir, 'slots', slot.id);
    const shotsDir = path.join(runDir, 'shots', slot.id);
    fs.mkdirSync(slotDir, { recursive: true });
    fs.mkdirSync(shotsDir, { recursive: true });

    const slotViewport = slot.viewport || viewport;
    const slotLocale = slot.locale || locale;
    const slotScheme = slot.colorScheme || colorScheme;
    const origin = String(originFor(slot) || '').replace(/\/+$/, '');
    const storageStatePath = storageStateFor(slot) || '';

    const logPath = path.join(runDir, `driver-${slot.id}.log`);
    const logFd = fs.openSync(logPath, 'a');
    const driverArgs = [
      driverPath,
      'serve',
      '--slot',
      slot.id,
      '--origin',
      origin,
      '--port',
      String(port),
      '--token',
      token,
      '--shots',
      shotsDir,
      '--viewport',
      slotViewport,
      '--locale',
      slotLocale,
      '--color-scheme',
      slotScheme,
    ];
    if (controlUrl) driverArgs.push('--control-url', controlUrl);
    if (storageStatePath) driverArgs.push('--storage-state', storageStatePath);
    if (slot.faultInjected && faultMatchPath) driverArgs.push('--fault-injected', '--fault-match', faultMatchPath);
    if (!autoAuditOnShot) driverArgs.push('--no-auto-audit');
    if (budget) driverArgs.push(...driverBudgetArgs(budget, { deadline }));
    driverArgs.push('--run-dir', runDir);

    let child;
    try {
      child = spawn(process.execPath, driverArgs, {
        cwd: runDir,
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
    } finally {
      fs.closeSync(logFd);
    }
    child.unref();

    const script = path.join(slotDir, 'drive');
    fs.writeFileSync(
      script,
      [
        '#!/bin/sh',
        `# Drives the ${slot.id} browser (${origin}) and no other.`,
        `# Run with no arguments for command help. Screenshots go to ${shotsDir}.`,
        `# Record a candidate finding with: drive note --json '<object>'`,
        `# Coordinate with other slots: sync signal <name> | sync wait <name> [--timeout <ms>]`,
        `# Those events append to ${path.join(runDir, 'scenario.log')}.`,
        `exec ${shellQuote(process.execPath)} ${shellQuote(DRIVER_PATH)} send --port ${port} --token ${token} -- "$@"`,
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    children.set(child.pid, child);
    drivers.push({
      id: slot.id,
      pid: child.pid,
      groupPids: [child.pid],
      port,
      script,
      shotsDir,
      viewport: slotViewport,
    });
  }

  for (const d of drivers) {
    const logPath = path.join(runDir, `driver-${d.id}.log`);
    const ready = await waitForSpawnedHttp(
      `http://127.0.0.1:${d.port}/health`,
      readyTimeoutMs,
      false,
      children.get(d.pid),
    );
    if (!ready) {
      d.groupPids = captureGroupPids(d.pid);
      throw startupFailure(`Browser for ${d.id} did not start. Check ${logPath}`, logPath);
    }
    d.groupPids = captureGroupPids(d.pid);
  }
  return drivers;
}

export const INIT_PERSONAS_TEMPLATE = `${UNBOOTSTRAPPED_MARKER}
export function defaultSlots() {
  return [
    {
      id: 'user-primary',
      port: 8101,
      email: 'user1@ptal.local',
      role: 'standard',
      seeded: false,
      faultInjected: false,
      journey: 'Primary user onboarding, core CRUD workflow, and navigation.',
    },
    {
      id: 'user-power',
      port: 8102,
      email: 'power@ptal.local',
      role: 'power',
      seeded: false,
      faultInjected: false,
      journey: 'Secondary flows, edge inputs, filtering, settings, and account actions.',
    },
    {
      id: 'chaos-network',
      port: 8199,
      email: 'chaos@ptal.local',
      role: 'standard',
      seeded: false,
      faultInjected: true,
      journey: 'Multi-phase fault injection (flaky -> write-500 -> html-502 -> offline -> off).',
    },
  ];
}
`;

export const INIT_JOURNEYS_TEMPLATE = `# Critical User Journeys & Variability Menu

## Charters
- **user-primary**: Complete first-run flow, create a primary record, edit it, and verify persistence across reload.
- **user-power**: Explore search/filtering, empty states, form validation, and settings.
- **chaos-network**: Exercise core screens under \`flaky\`, \`write-500\`, \`html-502\`, and \`offline\` -> \`off\` recovery.

## Action Variability Ideas
- Vary input lengths (empty, 1 character, long multi-word strings, special characters).
- Mix browser Back navigation, reload mid-flow, and rapid double-taps on submit buttons.
`;

export async function cmdInit(args = []) {
  const targetDir = path.resolve(getArg(args, '--dir', process.cwd()));
  if (hasFlag(args, '--inspect')) {
    const info = inspectProject(targetDir);
    console.log(JSON.stringify(info, null, 2));
    return info;
  }
  const force = hasFlag(args, '--force');
  const kind = (getArg(args, '--kind', 'web') || 'web').trim().toLowerCase();
  const appName = path.basename(targetDir);

  let configContent;
  let personasContent = INIT_PERSONAS_TEMPLATE;
  let journeysContent = INIT_JOURNEYS_TEMPLATE;

  if (kind === 'api') {
    configContent = `export default {
  name: ${JSON.stringify(appName)},
  target: {
    kind: 'api',
    backend: {
      url: 'http://127.0.0.1:8080',
      health: '/healthz',
      // cmd: 'npm run dev',
      logFile: 'server.log',
    },
    // Or point at a staging API directly (no proxy):
    // url: 'https://staging-api.example.com',
  },
  proxy: {
    apiPrefixes: ['/'],
    healthPaths: ['/healthz', '/health'],
    authPaths: ['/auth', '/api/auth'],
    writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
  },
  budget: {
    preset: 'deep',
  },
  slots: './.ptal/personas.mjs',
  docs: {
    journeys: './.ptal/journeys.md',
    byDesign: './.ptal/by-design.md',
  },
};
`;
    personasContent = `${UNBOOTSTRAPPED_MARKER}
export function defaultSlots() {
  return [
    {
      id: 'client-primary',
      port: 8101,
      role: 'standard',
      faultInjected: false,
      journey: 'Core CRUD endpoints, pagination, validation, and error envelopes.',
    },
    {
      id: 'client-secondary',
      port: 8102,
      role: 'peer',
      faultInjected: false,
      journey: 'Cross-user access boundaries, concurrent writes, and shared-state sync.',
    },
    {
      id: 'chaos-api',
      port: 8199,
      role: 'standard',
      faultInjected: true,
      journey: 'Fault injection (flaky, write-500, rate-limit-429, hang) and retry idempotency.',
    },
  ];
}
`;
    journeysContent = `# API Journeys & Variability Menu

## Charters
- **client-primary**: Authenticate, create/read/update/delete primary resources, and verify response schemas and status codes.
- **client-secondary**: Probe cross-user isolation, concurrent mutation races (\`drive race\`), and malformed payloads.
- **chaos-api**: Exercise retries and error handling under seeded faults and backend restarts.
`;
  } else if (kind === 'cli') {
    configContent = `export default {
  name: ${JSON.stringify(appName)},
  target: {
    kind: 'cli',
    // buildCmd: 'npm run build',
    binDir: './bin',
    stubBrowser: true,
  },
  // Optional smoke check run before launching parallel slots:
  // smoke: { cmd: '${appName} --help' },
  budget: {
    preset: 'deep',
  },
  slots: './.ptal/personas.mjs',
  docs: {
    journeys: './.ptal/journeys.md',
    byDesign: './.ptal/by-design.md',
  },
};
`;
    personasContent = `${UNBOOTSTRAPPED_MARKER}
export function defaultSlots() {
  return [
    {
      id: 'cli-primary',
      role: 'owner',
      faultInjected: false,
      journey: 'Follow README getting-started steps, lifecycle commands, and config flows.',
    },
    {
      id: 'cli-peer',
      role: 'peer',
      faultInjected: false,
      journey: 'Edge inputs, wrong directories, exit codes, concurrent invocations, and signals.',
    },
  ];
}
`;
    journeysContent = `# CLI Journeys & Variability Menu

## Charters
- **cli-primary**: Run getting-started commands verbatim, test happy paths, \`--help\`, and docs accuracy.
- **cli-peer**: Test invalid flags, exit codes, non-TTY piping, \`drive race\` concurrency, and \`drive pty --sigint-after\`.
`;
  } else {
    configContent = `export default {
  name: ${JSON.stringify(appName)},
  target: {
    // Deployed site (direct mode, no proxy). Replace the backend/frontend block with:
    //   target: { url: 'https://staging.example.com' }
    // Each slot gets its own Playwright context. Auth is storageState: './.ptal/auth/<slot>.json'.
    // Slots with faultInjected: true apply presets and fail-next in the browser, including cross-origin APIs.
    // ${DIRECT_MODE_PRODUCTION_WARNING}
    // Local mode below attaches to an already-running backend, or add \`cmd\` to have PTAL start it:
    backend: {
      url: 'http://127.0.0.1:8080',
      health: '/healthz',
      // cmd: 'npm run dev:api',
      logFile: 'server.log',
    },
    // Proxy a live dev server (Vite/Next/Expo) OR serve a static build ({ mode: 'static', dir: './dist' }):
    frontend: {
      mode: 'proxy',
      url: 'http://127.0.0.1:3000',
      // cmd: 'npm run dev:web',
    },
  },
  proxy: {
    apiPrefixes: ['/api/', '/v1/'],
    healthPaths: ['/healthz', '/health'],
    authPaths: ['/api/auth', '/v1/auth'],
    writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    errorEnvelope: (status, code, message) => ({ error: { code, message } }),
    bootstrapStorage: {
      // Optional per-slot localStorage keys seeded before your app boots.
      // Supports {{slot.origin}}, {{slot.id}}, {{slot.email}}, {{runId}}.
    },
  },
  driver: {
    viewport: 'iphone-15',
    locale: 'en-US',
    colorScheme: 'light',
    autoAuditOnShot: true,
    dedupThreshold: 0.98,
  },
  // quick: 2 subagents, 4 screenshots/slot, 180000ms, advocate >= P1, 2 calls.
  // deep (default): 8 subagents, 40 screenshots/slot, 1800000ms, advocate >= P2, 24 calls.
  budget: {
    preset: 'deep',
  },
  slots: './.ptal/personas.mjs',
  docs: {
    journeys: './.ptal/journeys.md',
    byDesign: './.ptal/by-design.md',
    brandRubric: './.ptal/brand-rubric.md',
  },
};
`;
  }

  const files = [
    { rel: 'ptal.config.mjs', content: configContent },
    { rel: '.ptal/personas.mjs', content: personasContent },
    {
      rel: '.ptal/by-design.md',
      content: `# Intentional "By Design" Behaviors & Exclusions

List deliberate product choices and test-environment limitations here so QA and
Design Review agents filter them out instead of filing false positives.

## Intentional Product Decisions
- (Example) Free tier hides premium analytics cards behind an upgrade CTA.
- (Example) Session tokens expire after 15 minutes of inactivity.

## Local / Preview Limitations
- (Example) External services and OAuth providers are stubbed in local runs.
`,
    },
    ...(kind === 'web' ? [{ rel: '.ptal/brand-rubric.md', content: BRAND_RUBRIC_TEMPLATE }] : []),
    { rel: '.ptal/journeys.md', content: journeysContent },
  ];

  const created = [];
  const skipped = [];
  for (const f of files) {
    const dest = path.join(targetDir, f.rel);
    if (fs.existsSync(dest) && !force) {
      skipped.push(dest);
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.content, 'utf8');
    created.push(dest);
  }

  const rejections = scaffoldRejections(targetDir);
  if (rejections.created) created.push(rejections.file);
  else skipped.push(rejections.file);

  const rounds = scaffoldRounds(targetDir);
  if (rounds.created) created.push(rounds.file);
  else skipped.push(rounds.file);

  console.log(`[ptal] init complete (${kind})`);
  for (const p of created) console.log(`  created: ${p}`);
  for (const p of skipped) console.log(`  skipped (exists): ${p}`);
  console.log(
    '[ptal] next: analyze the repo (`ptal init --inspect`), propose tailored personas & journeys to the user, and update .ptal/personas.mjs (removing the unbootstrapped marker) once confirmed.',
  );
}

function beginRun(config, args) {
  fs.mkdirSync(config.workDir, { recursive: true });
  const stateFile = path.join(config.workDir, 'state.json');
  if (stopRunning(stateFile)) {
    console.log('[ptal] stopped previous running instance');
  }

  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const runDir = path.resolve(getArg(args, '--run-dir', path.join(config.workDir, `run-${runId}`)));
  fs.mkdirSync(runDir, { recursive: true });
  const currentLink = path.join(config.workDir, 'current');
  fs.rmSync(currentLink, { force: true });
  fs.symlinkSync(runDir, currentLink);
  return { stateFile, runId, runDir };
}

function activateBudget(config, args, allSlots, runDir, startedAt) {
  const applied = applyRunBudget(config, args, allSlots, { runDir, startedAt });
  console.log(
    `[ptal] budget ${applied.budget.preset}: ${applied.budget.maxSubagents} subagents, ${applied.budget.screenshotsPerSlot} screenshots/slot, wall clock ${applied.budget.wallClockMs}ms, advocate >= ${applied.budget.advocateMinSeverity} (${applied.budget.maxAdvocateCalls} calls)`,
  );
  if (applied.dropped.length) {
    console.log(
      `[ptal] budget dropped slots over the subagent cap: ${applied.dropped.map((slot) => slot.id).join(', ')}`,
    );
  }
  return applied;
}

function assertBudgetOpen(applied) {
  if (Date.now() > applied.deadlineAt.getTime()) {
    throw new BudgetExceededError(
      'wall-clock',
      `wall-clock limit of ${applied.budget.wallClockMs}ms is already used`,
    );
  }
}

async function startDirect(config, args, slots, resolvedConfigPath, hooks = {}) {
  const kind = config.target?.kind || 'web';
  const targetUrl = config.target.url;
  for (const line of directModeAdvisory(targetUrl)) {
    console.log(`[ptal] warning: ${line}`);
  }

  const faultPreset = getArg(args, '--fault-preset', 'off');
  const faultSeed = normalizeSeed(getArg(args, '--fault-seed', '') || config.chaos?.seed);
  const viewport = getArg(args, '--viewport', config.driver.viewport);
  const locale = getArg(args, '--locale', config.driver.locale);
  const colorScheme = getArg(args, '--color-scheme', config.driver.colorScheme);
  const withBrowsers = kind === 'web' && !hasFlag(args, '--no-browsers');
  const skipSeed = hasFlag(args, '--skip-seed');
  const includeWildcard = hasFlag(args, '--no-wildcard') ? false : null;

  const { stateFile, runId, runDir } = beginRun(config, args);
  const manifestPath = path.join(runDir, 'manifest.json');
  const faultsLogPath = path.join(runDir, 'faults.jsonl');
  const scenarioLogPath = path.join(runDir, 'scenario.log');
  const faultMatchPath = path.join(runDir, 'fault-match.json');
  const faultControlLogPath = path.join(runDir, 'fault-control.log');
  const faultControlCfgPath = path.join(runDir, 'fault-control.json');
  const startedDrivers = [];
  let faultControlPid = null;
  let faultControlGroupPids = [];
  let startupCommitted = false;

  try {
    console.log(`[ptal] direct mode target (${kind}): ${targetUrl}`);
    const ready = await waitForHttp(targetUrl, config.target.readyTimeoutMs, true);
    if (!ready) {
      throw new Error(
        `Deployed target not reachable at ${targetUrl}. Direct mode does not start a server; the URL must already be up.`,
      );
    }

    if (!slots.length) {
      throw new Error('Direct mode needs at least one slot.');
    }
    for (const slot of slots) {
      if (!slot?.id) throw new Error('Each slot needs an id.');
    }
    const budgeted = activateBudget(config, args, slots, runDir, hooks.startedAt || new Date());
    slots = budgeted.slots;
    if (!slots.length) throw new Error('Budget left no slots to start.');

    runSmokeCheck(config, runDir, args);

    const faultSlots = slots.filter((s) => s.faultInjected);
    if (faultSlots.length && kind === 'web') {
      console.log(
        `[ptal] in-browser faults on ${faultSlots.map((s) => s.id).join(', ')} (preset ${faultPreset}, seed ${faultSeed}). Cross-origin API calls are included.`,
      );
    } else if (kind === 'web') {
      console.log('[ptal] no fault-injected slots in direct mode; fault presets are not applied to browsers.');
    }

    const storageStatePaths = new Map();
    if (kind === 'web') {
      for (const slot of slots) {
        const dest = path.join(runDir, 'slots', slot.id, 'storage-state.json');
        const resolved = materializeStorageState(slot, config.baseDir, dest);
        if (resolved) storageStatePaths.set(slot.id, resolved);
      }
    }

    let seedSummary = null;
    const seedFn = await resolveSeedFn(config);
    if (seedFn && !skipSeed) {
      console.log(
        `[ptal] warning: running the seed hook against ${targetUrl}. ${DIRECT_MODE_PRODUCTION_WARNING}`,
      );
      console.log('[ptal] running seed hook...');
      seedSummary = await seedFn(slots, {
        config,
        backendUrl: targetUrl,
        targetUrl,
        runDir,
        runId,
        mode: 'direct',
      });
    }

    fs.writeFileSync(faultsLogPath, '', 'utf8');
    fs.writeFileSync(
      faultMatchPath,
      JSON.stringify(
        {
          apiPrefixes: config.proxy.apiPrefixes,
          healthPaths: config.proxy.healthPaths,
          rewriteOriginPrefixes: config.proxy.rewriteOriginPrefixes,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      faultControlCfgPath,
      JSON.stringify(
        {
          mode: 'direct-faults',
          configPath: resolvedConfigPath,
          slots: slots.map((s) => ({
            id: s.id,
            email: s.email || '',
            role: s.role || '',
            seeded: Boolean(s.seeded),
            faultInjected: Boolean(s.faultInjected),
            journey: s.journey || '',
            url: targetUrl,
          })),
          controlPort: config.proxy.controlPort,
          faultPreset,
          faultSeed,
          faultsLogPath,
          scenarioLogPath,
          targetUrl,
          apiPrefixes: config.proxy.apiPrefixes,
          healthPaths: config.proxy.healthPaths,
          authPaths: config.proxy.authPaths,
          writeMethods: config.proxy.writeMethods,
        },
        null,
        2,
      ),
      'utf8',
    );

    const controlUrl = `http://127.0.0.1:${config.proxy.controlPort}`;
    const faultsActive = faultSlots.length > 0;
    const faultLogFd = fs.openSync(faultControlLogPath, 'a');
    const faultChild = spawn(process.execPath, [PROXY_PATH, faultControlCfgPath], {
      cwd: config.baseDir,
      detached: true,
      stdio: ['ignore', faultLogFd, faultLogFd],
    });
    faultChild.unref();
    fs.closeSync(faultLogFd);
    faultControlPid = faultChild.pid;
    if (!(await waitForSpawnedHttp(`${controlUrl}/_ptal/status`, 15_000, false, faultChild))) {
      faultControlGroupPids = captureGroupPids(faultControlPid);
      throw startupFailure(
        `Direct-mode fault control did not start. Check ${faultControlLogPath}`,
        faultControlLogPath,
      );
    }
    faultControlGroupPids = captureGroupPids(faultControlPid);

    const state = {
      name: config.name,
      kind,
      mode: 'direct',
      workDir: config.workDir,
      runDir,
      runId,
      backendPid: null,
      frontendPid: null,
      proxyPid: null,
      faultControlPid,
      faultControlGroupPids,
      backendUrl: '',
      targetUrl,
      frontend: null,
      controlUrl,
      faultPreset,
      faultSeed,
      faultsActive,
      viewport,
      locale,
      colorScheme,
      withBrowsers,
      startedAt: budgeted.startedAt.toISOString(),
      budget: budgeted.record,
      serverLogPath: null,
      frontendLogPath: null,
      proxyLogPath: null,
      faultControlLogPath,
      faultsLogPath,
      manifestPath,
      drivers: [],
    };
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n', 'utf8');

    assertBudgetOpen(budgeted);
    const apiDrivers = new Map();
    if (kind === 'api') {
      for (const slot of slots) {
        const info = writeApiDriveScript(slot, {
          runDir,
          origin: targetUrl,
          controlUrl,
          deadline: budgeted.deadlineAt.toISOString(),
          secrets: config.secrets,
        });
        apiDrivers.set(slot.id, info);
      }
    } else if (withBrowsers) {
      console.log(
        `[ptal] starting ${slots.length} isolated browser context(s) (${viewport}, ${locale}, ${colorScheme})...`,
      );
      try {
        state.drivers = await startDrivers(slots, {
          runDir,
          driverBasePort: config.proxy.driverBasePort,
          viewport,
          locale,
          colorScheme,
          controlUrl,
          autoAuditOnShot: config.driver.autoAuditOnShot,
          originFor: () => targetUrl,
          storageStateFor: (slot) => storageStatePaths.get(slot.id) || '',
          faultMatchPath,
          ...driverLaunchOptions(hooks),
          startedDrivers,
          budget: budgeted.budget,
          deadline: budgeted.deadlineAt,
        });
      } finally {
        state.drivers = startedDrivers;
        fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n', 'utf8');
      }
    }

    const roundPlan = buildRoundPlan({
      config,
      slots,
      runDir,
      faultSeed,
      includeWildcard,
    });
    const recheck = runOptionalRecheck(config, args, slots, runDir, hooks);

    const manifest = {
      ...state,
      docs: config.docs,
      seedSummary,
      roundPlan: {
        roundNumber: roundPlan.roundNumber,
        commit: roundPlan.git.head,
        wildcardEnabled: roundPlan.wildcardEnabled,
        wildcardContextPath: roundPlan.wildcardEnabled ? path.join(runDir, 'wildcard-context.md') : null,
        personasSummary: roundPlan.personasSummary,
      },
      recheck: recheck
        ? { available: recheck.available, count: recheck.issues.length, mdPath: recheck.mdPath }
        : null,
      slots: slots.map((s) => ({
        id: s.id,
        url: targetUrl,
        email: s.email || '',
        role: s.role || '',
        seeded: Boolean(s.seeded),
        faultInjected: Boolean(s.faultInjected),
        faultsActive: Boolean(s.faultInjected),
        hasStorageState: storageStatePaths.has(s.id),
        behavioralPersona: roundPlan.personas?.[s.id]?.id || null,
        journey: s.journey || '',
        driveScript:
          kind === 'api'
            ? (apiDrivers.get(s.id)?.script ?? null)
            : (state.drivers.find((d) => d.id === s.id)?.script ?? null),
        shotsDir: state.drivers.find((d) => d.id === s.id)?.shotsDir ?? null,
        tracesDir: apiDrivers.get(s.id)?.tracesDir ?? null,
        viewport: kind === 'web' ? (state.drivers.find((d) => d.id === s.id)?.viewport ?? viewport) : null,
      })),
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    console.log(`\n[ptal] environment ready (${config.name}) [direct/${kind}]`);
    console.log(`  Run dir:  ${runDir}`);
    console.log(`  Target:   ${targetUrl}`);
    console.log(`  Proxy:    none (${kind === 'api' ? 'direct API driver per slot' : 'separate Playwright context per slot'})`);
    console.log(
      `  Faults:   ${faultsActive && kind === 'web' ? `in-browser (${faultPreset}, seed ${faultSeed}), including cross-origin APIs` : `control only (seed ${faultSeed})`}`,
    );
    console.log(`  Control:  ${controlUrl}/_ptal/faults`);
    console.log(`  Sync log: ${scenarioLogPath}`);
    console.log(`  Manifest: ${manifestPath}`);
    if (roundPlan.personasSummary) console.log(`  Personas: ${roundPlan.personasSummary}`);
    console.log('\n  Isolated slots:');
    for (const s of manifest.slots) {
      const flags = [
        kind === 'api' ? 'api' : (s.hasStorageState ? 'storageState' : 'anonymous'),
        s.behavioralPersona ? `persona:${s.behavioralPersona}` : '',
        s.faultInjected ? `FAULT:${faultPreset}` : 'normal',
      ]
        .filter(Boolean)
        .join(', ');
      console.log(`    ${s.id.padEnd(16)} ${s.url}  [${flags}]`);
      if (s.driveScript) console.log(`    ${''.padEnd(16)} drive: ${s.driveScript}`);
    }
    console.log('');
    console.log(`[ptal] warning: ${DIRECT_MODE_PRODUCTION_WARNING}`);
    startupCommitted = true;
  } catch (err) {
    if (!startupCommitted) {
      rollbackStartup(
        stateFile,
        [{ pid: faultControlPid, groupPids: faultControlGroupPids }, ...startedDrivers],
        err,
      );
    }
    throw err;
  }
}

async function startCli(config, args, slots, resolvedConfigPath, hooks = {}) {
  const faultPreset = getArg(args, '--fault-preset', 'off');
  const faultSeed = normalizeSeed(getArg(args, '--fault-seed', '') || config.chaos?.seed);
  const rebuild = hasFlag(args, '--rebuild');
  const skipSeed = hasFlag(args, '--skip-seed');
  const includeWildcard = hasFlag(args, '--no-wildcard') ? false : null;

  const { stateFile, runId, runDir } = beginRun(config, args);
  const serverLogPath = path.join(runDir, config.target.backend?.logFile || 'server.log');
  const controlLogPath = path.join(runDir, 'control.log');
  const faultsLogPath = path.join(runDir, 'faults.jsonl');
  const scenarioLogPath = path.join(runDir, 'scenario.log');
  const manifestPath = path.join(runDir, 'manifest.json');
  fs.writeFileSync(faultsLogPath, '', 'utf8');

  let backendPid = null;
  let backendGroupPids = [];
  let backendChild = null;
  let controlPid = null;
  let controlGroupPids = [];
  let startupCommitted = false;

  try {
    const budgeted = activateBudget(config, args, slots, runDir, hooks.startedAt || new Date());
    slots = budgeted.slots;
    if (!slots.length) throw new Error('Budget left no slots to start.');

    // 1. Optional CLI build step.
    if (config.target.buildCmd && (rebuild || !config.target.binDir || !fs.existsSync(config.target.binDir))) {
      console.log(`[ptal] building cli target: ${config.target.buildCmd}`);
      execSync(config.target.buildCmd, {
        cwd: config.target.buildCwd,
        env: { ...process.env, ...config.target.buildEnv },
        stdio: 'inherit',
      });
    }

    // 2. Optional companion backend.
    const backendUrl = config.target.backend?.url || '';
    const backendHealthPath = config.target.backend?.health || '/healthz';
    if (config.target.backend) {
      if (config.target.backend.cmd) {
        console.log(`[ptal] starting backend: ${config.target.backend.cmd}`);
        backendChild = spawnShellProcess(config.target.backend.cmd, {
          cwd: config.target.backend.cwd,
          env: { PTAL_RUN_DIR: runDir, ...config.target.backend.env },
          logPath: serverLogPath,
        });
        backendPid = backendChild.pid;
      }
      const healthUrl = `${backendUrl.replace(/\/+$/, '')}${backendHealthPath}`;
      const ready = await waitForSpawnedHttp(
        healthUrl,
        config.target.backend.readyTimeoutMs,
        false,
        backendChild,
      );
      if (backendPid) backendGroupPids = captureGroupPids(backendPid);
      if (!ready) {
        throw startupFailure(`Backend not healthy at ${healthUrl}. Check ${serverLogPath}`, serverLogPath);
      }
    }

    // 3. Optional smoke gate before fanning out slots.
    runSmokeCheck(config, runDir, args);

    // 4. Optional seed hook.
    let seedSummary = null;
    const seedFn = await resolveSeedFn(config);
    if (seedFn && !skipSeed) {
      console.log('[ptal] running seed hook...');
      seedSummary = await seedFn(slots, { config, backendUrl, runDir, runId, kind: 'cli' });
    }

    // 5. Start control server (with optional upstream proxy cluster).
    const controlPort = config.proxy.controlPort;
    const controlUrl = `http://127.0.0.1:${controlPort}`;
    const useUpstreamProxy = Boolean(config.target.upstreamProxy && backendUrl);
    const controlCfgPath = path.join(runDir, 'control-config.json');
    fs.writeFileSync(
      controlCfgPath,
      JSON.stringify(
        useUpstreamProxy
          ? {
              configPath: resolvedConfigPath,
              slots,
              backendUrl,
              backendHealthPath,
              frontend: { mode: 'none' },
              controlPort,
              faultPreset,
              faultSeed,
              faultsLogPath,
              scenarioLogPath,
              runId,
              apiPrefixes: config.proxy.apiPrefixes,
              healthPaths: config.proxy.healthPaths,
              authPaths: config.proxy.authPaths,
              writeMethods: config.proxy.writeMethods,
            }
          : {
              mode: 'direct-faults',
              configPath: resolvedConfigPath,
              slots: slots.map((s) => ({
                id: s.id,
                role: s.role || '',
                faultInjected: Boolean(s.faultInjected),
                journey: s.journey || '',
                url: '',
              })),
              controlPort,
              faultPreset,
              faultSeed,
              faultsLogPath,
              scenarioLogPath,
              targetUrl: '',
            },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    const logFd = fs.openSync(controlLogPath, 'a');
    const ctrlChild = spawn(process.execPath, [PROXY_PATH, controlCfgPath], {
      cwd: config.baseDir,
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
    ctrlChild.unref();
    fs.closeSync(logFd);
    controlPid = ctrlChild.pid;
    if (!(await waitForSpawnedHttp(`${controlUrl}/_ptal/status`, 15_000, false, ctrlChild))) {
      controlGroupPids = captureGroupPids(controlPid);
      throw startupFailure(`PTAL control server did not start. Check ${controlLogPath}`, controlLogPath);
    }
    controlGroupPids = captureGroupPids(controlPid);

    // 6. Initialize isolated CLI sandboxes per slot.
    const cliSlots = new Map();
    for (const slot of slots) {
      const proxyUrl = useUpstreamProxy && slot.port ? `http://127.0.0.1:${slot.port}` : '';
      const info = initCliSlotSandbox(slot, {
        runDir,
        config,
        controlUrl,
        proxyUrl,
        deadline: budgeted.deadlineAt.toISOString(),
      });
      cliSlots.set(slot.id, info);
    }

    const roundPlan = buildRoundPlan({
      config,
      slots,
      runDir,
      faultSeed,
      includeWildcard,
    });
    const recheck = runOptionalRecheck(config, args, slots, runDir, hooks);

    const state = {
      name: config.name,
      kind: 'cli',
      mode: 'cli',
      startedAt: budgeted.startedAt.toISOString(),
      budget: budgeted.record,
      workDir: config.workDir,
      runDir,
      runId,
      backendPid,
      backendGroupPids,
      backendSpec: config.target.backend?.cmd
        ? { cmd: config.target.backend.cmd, cwd: config.target.backend.cwd, env: config.target.backend.env }
        : null,
      frontendPid: null,
      proxyPid: useUpstreamProxy ? controlPid : null,
      proxyGroupPids: useUpstreamProxy ? controlGroupPids : [],
      faultControlPid: useUpstreamProxy ? null : controlPid,
      faultControlGroupPids: useUpstreamProxy ? [] : controlGroupPids,
      backendUrl,
      frontend: null,
      controlUrl,
      faultPreset,
      faultSeed,
      serverLogPath: config.target.backend ? serverLogPath : null,
      faultsLogPath,
      manifestPath,
      drivers: [],
    };
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n', 'utf8');

    const manifest = {
      ...state,
      docs: config.docs,
      seedSummary,
      roundPlan: {
        roundNumber: roundPlan.roundNumber,
        commit: roundPlan.git.head,
        wildcardEnabled: roundPlan.wildcardEnabled,
        wildcardContextPath: roundPlan.wildcardEnabled ? path.join(runDir, 'wildcard-context.md') : null,
        personasSummary: roundPlan.personasSummary,
      },
      recheck: recheck
        ? { available: recheck.available, count: recheck.issues.length, mdPath: recheck.mdPath }
        : null,
      slots: slots.map((s) => {
        const info = cliSlots.get(s.id);
        return {
          id: s.id,
          role: s.role || '',
          faultInjected: Boolean(s.faultInjected),
          behavioralPersona: roundPlan.personas?.[s.id]?.id || null,
          journey: s.journey || '',
          driveScript: info?.script ?? null,
          envScript: info?.envScript ?? null,
          homeDir: info?.homeDir ?? null,
          workDir: info?.workDir ?? null,
          transcriptsDir: info?.transcriptsDir ?? null,
        };
      }),
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    console.log(`\n[ptal] environment ready (${config.name}) [cli]`);
    console.log(`  Run dir:  ${runDir}`);
    if (config.target.binDir) console.log(`  Bin dir:  ${config.target.binDir}`);
    if (backendUrl) console.log(`  Backend:  ${backendUrl}`);
    console.log(`  Control:  ${controlUrl}/_ptal/status`);
    console.log(`  Sync log: ${scenarioLogPath}`);
    console.log(`  Manifest: ${manifestPath}`);
    if (roundPlan.personasSummary) console.log(`  Personas: ${roundPlan.personasSummary}`);
    console.log('\n  Isolated CLI slots:');
    for (const s of manifest.slots) {
      const flags = [s.role || 'user', s.behavioralPersona ? `persona:${s.behavioralPersona}` : ''].filter(Boolean).join(', ');
      console.log(`    ${s.id.padEnd(16)} [${flags}]`);
      if (s.driveScript) console.log(`    ${''.padEnd(16)} drive: ${s.driveScript}`);
      if (s.envScript) console.log(`    ${''.padEnd(16)} env:   ${s.envScript}`);
    }
    console.log('');
    startupCommitted = true;
  } catch (err) {
    if (!startupCommitted) {
      rollbackStartup(
        stateFile,
        [
          { pid: controlPid, groupPids: controlGroupPids },
          { pid: backendPid, groupPids: backendGroupPids },
        ],
        err,
      );
    }
    throw err;
  }
}

export async function cmdStart(args = [], hooks = {}) {
  const configPathArg = getArg(args, '--config', '');
  const urlArg = getArg(args, '--url', '');
  const kindArg = getArg(args, '--kind', '');
  const withBrowsers = !hasFlag(args, '--no-browsers');
  const inline = urlArg ? inlineDirectConfig(urlArg, { kind: kindArg || 'web' }) : null;

  // Release ports held by a previous run before doctor checks that they are free.
  try {
    const existing = inline ? inline.config : await loadConfig(configPathArg || undefined);
    const previousState = path.join(existing.workDir, 'state.json');
    if (stopRunning(previousState)) {
      console.log('[ptal] stopped previous running instance');
    }
  } catch {
    // Doctor reports an invalid or missing config below.
  }

  const report = await runDoctor({
    configPath: inline ? undefined : (configPathArg || undefined),
    config: inline?.config,
    slots: inline?.slots,
    withBrowsers,
    launchChromium: hooks.launchChromium,
    nodeVersion: hooks.nodeVersion,
    nodeRange: hooks.nodeRange,
    probePort: hooks.probePort,
    fetchImpl: hooks.fetchImpl,
    probeTimeoutMs: hooks.probeTimeoutMs,
  });
  console.log(formatDoctorReport(report));
  if (!report.ok) {
    throw new Error('preflight checks failed');
  }

  const config = report.config;
  let slots = report.slots;
  const kind = config.target?.kind || 'web';
  const startedAt = new Date();
  budgetFlagsFromArgs(args);
  const resolvedConfigPath = inline ? '' : path.resolve(config.baseDir, configPathArg || 'ptal.config.mjs');

  if (kind === 'cli') {
    await startCli(config, args, slots, resolvedConfigPath, { ...hooks, startedAt });
    return;
  }

  if (config.target.mode === 'direct') {
    await startDirect(config, args, slots, resolvedConfigPath, { ...hooks, startedAt });
    return;
  }

  const faultPreset = getArg(args, '--fault-preset', 'flaky');
  const faultSeed = normalizeSeed(getArg(args, '--fault-seed', '') || config.chaos?.seed);
  const viewport = getArg(args, '--viewport', config.driver.viewport);
  const locale = getArg(args, '--locale', config.driver.locale);
  const colorScheme = getArg(args, '--color-scheme', config.driver.colorScheme);
  const skipSeed = hasFlag(args, '--skip-seed');
  const rebuild = hasFlag(args, '--rebuild');
  const includeWildcard = hasFlag(args, '--no-wildcard') ? false : null;

  const { stateFile, runId, runDir } = beginRun(config, args);

  const serverLogPath = path.join(runDir, config.target.backend?.logFile || 'server.log');
  const frontendLogPath = path.join(runDir, config.target.frontend?.logFile || 'frontend.log');
  const proxyLogPath = path.join(runDir, 'proxy.log');
  const faultsLogPath = path.join(runDir, 'faults.jsonl');
  const scenarioLogPath = path.join(runDir, 'scenario.log');
  const manifestPath = path.join(runDir, 'manifest.json');
  fs.writeFileSync(faultsLogPath, '', 'utf8');

  let backendPid = null;
  let frontendPid = null;
  let proxyPid = null;
  let backendChild = null;
  let frontendChild = null;
  let backendGroupPids = [];
  let frontendGroupPids = [];
  let proxyGroupPids = [];
  const startedDrivers = [];
  let startupCommitted = false;
  const backendUrl = config.target.backend?.url || '';
  const backendHealthPath = config.target.backend?.health || '/healthz';

  let budgeted;
  try {
    budgeted = activateBudget(config, args, slots, runDir, startedAt);
    slots = budgeted.slots;
    if (!slots.length) throw new Error('Budget left no slots to start.');

    // 1. Backend: spawn if cmd configured, else verify running URL.
    if (config.target.backend) {
      if (config.target.backend.cmd) {
        console.log(`[ptal] starting backend: ${config.target.backend.cmd}`);
        backendChild = spawnShellProcess(config.target.backend.cmd, {
          cwd: config.target.backend.cwd,
          env: { PTAL_RUN_DIR: runDir, ...config.target.backend.env },
          logPath: serverLogPath,
        });
        backendPid = backendChild.pid;
      }
      const healthUrl = `${backendUrl.replace(/\/+$/, '')}${backendHealthPath}`;
      const ready = await waitForSpawnedHttp(
        healthUrl,
        config.target.backend.readyTimeoutMs,
        false,
        backendChild,
      );
      if (backendPid) backendGroupPids = captureGroupPids(backendPid);
      if (!ready) {
        throw startupFailure(`Backend not healthy at ${healthUrl}. Check ${serverLogPath}`, serverLogPath);
      }
    }

    // 2. Frontend: static build (optional) OR live dev server proxy (web only).
    if (kind === 'web' && config.target.frontend?.mode === 'static') {
      const indexHtml = path.join(config.target.frontend.dir, 'index.html');
      if (config.target.frontend.buildCmd && (rebuild || !fs.existsSync(indexHtml))) {
        console.log(`[ptal] building frontend: ${config.target.frontend.buildCmd}`);
        execSync(config.target.frontend.buildCmd, {
          cwd: config.target.frontend.buildCwd,
          env: { ...process.env, ...config.target.frontend.buildEnv },
          stdio: 'inherit',
        });
      }
      if (!fs.existsSync(indexHtml)) {
        throw new Error(`Static frontend index.html not found at ${indexHtml}`);
      }
    } else if (kind === 'web' && config.target.frontend?.mode === 'proxy') {
      if (config.target.frontend.cmd) {
        console.log(`[ptal] starting frontend dev server: ${config.target.frontend.cmd}`);
        frontendChild = spawnShellProcess(config.target.frontend.cmd, {
          cwd: config.target.frontend.cwd,
          env: { PTAL_RUN_DIR: runDir, ...config.target.frontend.env },
          logPath: frontendLogPath,
        });
        frontendPid = frontendChild.pid;
      }
      const feHealthUrl = `${config.target.frontend.url.replace(/\/+$/, '')}${config.target.frontend.health}`;
      const ready = await waitForSpawnedHttp(
        feHealthUrl,
        config.target.frontend.readyTimeoutMs,
        true,
        frontendChild,
      );
      if (frontendPid) frontendGroupPids = captureGroupPids(frontendPid);
      if (!ready) {
        throw startupFailure(
          `Frontend dev server not reachable at ${feHealthUrl}. Check ${frontendLogPath}`,
          frontendLogPath,
        );
      }
    }

    runSmokeCheck(config, runDir, args);

    // 3. Run optional seed hook. Slots were resolved during preflight.
    let seedSummary = null;
    const seedFn = await resolveSeedFn(config);
    if (seedFn && !skipSeed) {
      console.log('[ptal] running seed hook...');
      seedSummary = await seedFn(slots, { config, backendUrl, runDir });
    }

    // 4. Start multi-origin proxy + fault-injection cluster.
    const controlPort = config.proxy.controlPort;
    const controlUrl = `http://127.0.0.1:${controlPort}`;
    const proxyCfgPath = path.join(runDir, 'proxy-config.json');
    fs.writeFileSync(
      proxyCfgPath,
      JSON.stringify(
        {
          configPath: resolvedConfigPath,
          slots,
          backendUrl,
          backendHealthPath,
          frontend: kind === 'api' ? { mode: 'none' } : config.target.frontend,
          controlPort,
          faultPreset,
          faultSeed,
          faultsLogPath,
          scenarioLogPath,
          runId,
          apiPrefixes: config.proxy.apiPrefixes,
          healthPaths: config.proxy.healthPaths,
          authPaths: config.proxy.authPaths,
          writeMethods: config.proxy.writeMethods,
          rewriteOriginPrefixes: config.proxy.rewriteOriginPrefixes,
          bootstrapStorage:
            typeof config.proxy.bootstrapStorage === 'function' ? {} : config.proxy.bootstrapStorage,
        },
        null,
        2,
      ),
      'utf8',
    );

    const proxyLogFd = fs.openSync(proxyLogPath, 'a');
    const proxyChild = spawn(process.execPath, [PROXY_PATH, proxyCfgPath], {
      cwd: config.baseDir,
      detached: true,
      stdio: ['ignore', proxyLogFd, proxyLogFd],
    });
    proxyChild.unref();
    fs.closeSync(proxyLogFd);
    proxyPid = proxyChild.pid;

    if (!(await waitForSpawnedHttp(`${controlUrl}/_ptal/status`, 15_000, false, proxyChild))) {
      proxyGroupPids = captureGroupPids(proxyPid);
      throw startupFailure(`PTAL proxy cluster did not start. Check ${proxyLogPath}`, proxyLogPath);
    }
    proxyGroupPids = captureGroupPids(proxyPid);

    const state = {
      name: config.name,
      kind,
      startedAt: budgeted.startedAt.toISOString(),
      budget: budgeted.record,
      workDir: config.workDir,
      runDir,
      backendPid,
      backendGroupPids,
      backendSpec: config.target.backend?.cmd
        ? { cmd: config.target.backend.cmd, cwd: config.target.backend.cwd, env: config.target.backend.env }
        : null,
      frontendPid,
      frontendGroupPids,
      proxyPid,
      proxyGroupPids,
      backendUrl,
      frontend: config.target.frontend,
      controlUrl,
      faultPreset,
      faultSeed,
      viewport,
      locale,
      colorScheme,
      serverLogPath,
      frontendLogPath: kind === 'web' ? frontendLogPath : null,
      proxyLogPath,
      faultsLogPath,
      manifestPath,
      drivers: [],
    };
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n', 'utf8');

    // 5. Start per-slot drivers (Playwright for web; stateless API drive scripts for api).
    assertBudgetOpen(budgeted);
    const apiDrivers = new Map();
    if (kind === 'api') {
      for (const slot of slots) {
        const info = writeApiDriveScript(slot, {
          runDir,
          origin: `http://127.0.0.1:${slot.port}`,
          controlUrl,
          deadline: budgeted.deadlineAt.toISOString(),
          secrets: config.secrets,
        });
        apiDrivers.set(slot.id, info);
      }
    } else if (withBrowsers) {
      console.log(`[ptal] starting ${slots.length} headless browser(s) (${viewport}, ${locale}, ${colorScheme})...`);
      try {
        state.drivers = await startDrivers(slots, {
          runDir,
          driverBasePort: config.proxy.driverBasePort,
          viewport,
          locale,
          colorScheme,
          controlUrl,
          autoAuditOnShot: config.driver.autoAuditOnShot,
          ...driverLaunchOptions(hooks),
          startedDrivers,
          budget: budgeted.budget,
          deadline: budgeted.deadlineAt,
        });
      } finally {
        state.drivers = startedDrivers;
        fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n', 'utf8');
      }
    }

    const roundPlan = buildRoundPlan({
      config,
      slots,
      runDir,
      faultSeed,
      includeWildcard,
    });
    const recheck = runOptionalRecheck(config, args, slots, runDir, hooks);

    const manifest = {
      ...state,
      docs: config.docs,
      seedSummary,
      roundPlan: {
        roundNumber: roundPlan.roundNumber,
        commit: roundPlan.git.head,
        wildcardEnabled: roundPlan.wildcardEnabled,
        wildcardContextPath: roundPlan.wildcardEnabled ? path.join(runDir, 'wildcard-context.md') : null,
        personasSummary: roundPlan.personasSummary,
      },
      recheck: recheck
        ? { available: recheck.available, count: recheck.issues.length, mdPath: recheck.mdPath }
        : null,
      slots: slots.map((s) => ({
        id: s.id,
        url: `http://127.0.0.1:${s.port}`,
        email: s.email || '',
        role: s.role || '',
        seeded: Boolean(s.seeded),
        faultInjected: Boolean(s.faultInjected),
        behavioralPersona: roundPlan.personas?.[s.id]?.id || null,
        journey: s.journey || '',
        driveScript:
          kind === 'api'
            ? (apiDrivers.get(s.id)?.script ?? null)
            : (state.drivers.find((d) => d.id === s.id)?.script ?? null),
        shotsDir: state.drivers.find((d) => d.id === s.id)?.shotsDir ?? null,
        tracesDir: apiDrivers.get(s.id)?.tracesDir ?? null,
        viewport: kind === 'web' ? (state.drivers.find((d) => d.id === s.id)?.viewport ?? viewport) : null,
      })),
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    console.log(`\n[ptal] environment ready (${config.name})${kind !== 'web' ? ` [${kind}]` : ''}`);
    console.log(`  Run dir:  ${runDir}`);
    if (backendUrl) console.log(`  Backend:  ${backendUrl}`);
    if (kind === 'web' && config.target.frontend) {
      console.log(`  Frontend: ${config.target.frontend.mode} (${config.target.frontend.dir || config.target.frontend.url})`);
    }
    console.log(`  Control:  ${controlUrl}/_ptal/status (fault seed: ${faultSeed})`);
    console.log(`  Sync log: ${scenarioLogPath}`);
    console.log(`  Manifest: ${manifestPath}`);
    if (roundPlan.personasSummary) console.log(`  Personas: ${roundPlan.personasSummary}`);
    console.log('\n  Isolated Slots:');
    for (const s of manifest.slots) {
      const flags = [
        s.role || 'user',
        s.behavioralPersona ? `persona:${s.behavioralPersona}` : '',
        s.faultInjected ? `FAULT:${faultPreset}` : 'normal',
      ]
        .filter(Boolean)
        .join(', ');
      console.log(`    ${s.id.padEnd(16)} ${s.url.padEnd(24)} [${flags}]`);
      if (s.driveScript) console.log(`    ${''.padEnd(16)} drive: ${s.driveScript}`);
    }
    console.log('');
    startupCommitted = true;
  } catch (err) {
    if (!startupCommitted) {
      rollbackStartup(
        stateFile,
        [
          { pid: proxyPid, groupPids: proxyGroupPids },
          { pid: frontendPid, groupPids: frontendGroupPids },
          { pid: backendPid, groupPids: backendGroupPids },
          ...startedDrivers,
        ],
        err,
      );
    }
    throw err;
  }
}

export async function cmdStatus(args = []) {
  const { stateFile } = await resolveStateFile(args);
  if (!fs.existsSync(stateFile)) {
    console.log('[ptal] not running (no state file)');
    process.exit(1);
  }
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  if (state.mode === 'cli') {
    const controlAlive = state.proxyPid
      ? isGroupAlive(state.proxyPid, state.proxyGroupPids)
      : isGroupAlive(state.faultControlPid, state.faultControlGroupPids);
    const backendAlive = state.backendPid ? isGroupAlive(state.backendPid, state.backendGroupPids) : true;
    let liveStatus = null;
    if (controlAlive && state.controlUrl) {
      try {
        const r = await fetch(`${state.controlUrl}/_ptal/status`);
        if (r.ok) liveStatus = await r.json();
      } catch {
        // ignore
      }
    }
    const running = controlAlive && backendAlive;
    console.log(
      JSON.stringify(
        {
          running,
          kind: 'cli',
          mode: 'cli',
          controlAlive,
          backendAlive,
          faultSeed: state.faultSeed ?? null,
          runDir: state.runDir,
          manifestPath: state.manifestPath,
          liveStatus,
        },
        null,
        2,
      ),
    );
    if (!running) process.exit(1);
    return;
  }
  if (state.mode === 'direct') {
    const kind = state.kind || 'web';
    const browsers = (state.drivers ?? []).map((d) => ({
      slot: d.id,
      alive: isGroupAlive(d.pid, d.groupPids),
      script: d.script,
      viewport: d.viewport,
    }));
    const browsersOk = kind !== 'web' || (state.withBrowsers === true && browsers.length > 0 && browsers.every((b) => b.alive));
    const controlAlive = isGroupAlive(state.faultControlPid, state.faultControlGroupPids);
    let liveStatus = null;
    if (controlAlive && state.controlUrl) {
      try {
        const r = await fetch(`${state.controlUrl}/_ptal/status`);
        if (r.ok) liveStatus = await r.json();
      } catch {
        // ignore
      }
    }
    const running = browsersOk && controlAlive;
    console.log(
      JSON.stringify(
        {
          running,
          kind,
          mode: 'direct',
          targetUrl: state.targetUrl,
          proxyAlive: false,
          controlAlive,
          faultsActive: Boolean(state.faultsActive),
          faultPreset: liveStatus?.faults?.config?.preset ?? state.faultPreset ?? null,
          faultSeed: liveStatus?.faults?.seed ?? state.faultSeed ?? null,
          browsers,
          runDir: state.runDir,
          manifestPath: state.manifestPath,
          liveStatus,
        },
        null,
        2,
      ),
    );
    if (!running) process.exit(1);
    return;
  }
  const proxyAlive = isGroupAlive(state.proxyPid, state.proxyGroupPids);
  const backendAlive = state.backendPid ? isGroupAlive(state.backendPid, state.backendGroupPids) : true;
  const frontendAlive = state.frontendPid ? isGroupAlive(state.frontendPid, state.frontendGroupPids) : true;
  let liveStatus = null;
  if (proxyAlive) {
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
        proxyAlive,
        backendAlive,
        frontendAlive,
        browsers: (state.drivers ?? []).map((d) => ({
          slot: d.id,
          alive: isGroupAlive(d.pid, d.groupPids),
          script: d.script,
          viewport: d.viewport,
        })),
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
  let controlUrl = process.env.PTAL_CONTROL_URL || '';
  let loaded = null;
  try {
    loaded = await resolveStateFile(args);
  } catch {
    if (!controlUrl) {
      controlUrl = `http://127.0.0.1:${process.env.PTAL_CONTROL_PORT || 8100}`;
    }
  }
  if (loaded) {
    const { config, stateFile } = loaded;
    let state = null;
    if (fs.existsSync(stateFile)) {
      try {
        state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      } catch {
        state = null;
      }
    }
    if (config.target.mode === 'direct' || state?.mode === 'direct') {
      if (!controlUrl) controlUrl = state?.controlUrl || '';
      if (!controlUrl) {
        throw new Error(
          'Direct mode fault control is not running. Start the run before applying presets or fail-next rules.',
        );
      }
    } else if (!controlUrl) {
      controlUrl = state?.controlUrl || `http://127.0.0.1:${config.proxy.controlPort}`;
    }
  }
  if (!controlUrl) {
    controlUrl = `http://127.0.0.1:${process.env.PTAL_CONTROL_PORT || 8100}`;
  }

  const verbose = hasFlag(args, '--verbose') || hasFlag(args, '--json');
  const printFaultReply = (text) => {
    if (verbose) {
      console.log(text);
      return;
    }
    try {
      const parsed = JSON.parse(text);
      const status = parsed?.faults ?? parsed;
      const preset = parsed?.config?.preset ?? status?.config?.preset ?? parsed?.preset ?? 'unknown';
      const seed = parsed?.seed ?? status?.seed ?? null;
      const injected = status?.injectedCount ?? 0;
      const passed = status?.passedCount ?? 0;
      const pending = Array.isArray(status?.pendingRules)
        ? status.pendingRules.length
        : (typeof parsed?.config?.pendingRules === 'number' ? parsed.config.pendingRules : 0);
      const seedSuffix = seed != null ? ` seed=${seed}` : '';
      console.log(`[ptal] faults: preset=${preset}${seedSuffix} injected=${injected} passed=${passed} pending=${pending}`);
    } catch {
      console.log(text);
    }
  };

  // Filter out --config <val>, --url <val>, --verbose, --json from positional fault args.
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
    printFaultReply(await r.text());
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
    body = {
      action: 'fail-next',
      method,
      path: matchPath,
      outcome,
      count: Number(getArg(filtered, '--count', '1')),
    };
    const delayMs = getArg(filtered, '--delay', '');
    if (delayMs) body.delayMs = Number(delayMs);
  } else if (sub === 'clear-rules') {
    body = { action: 'clear-rules' };
  } else if (sub === 'seed') {
    body = { seed: Number(filtered[1]) };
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
    if (seed) body.seed = Number(seed);
    if (hasFlag(filtered, '--drop')) body.drop = true;
    if (hasFlag(filtered, '--hang')) body.hang = true;
    if (hasFlag(filtered, '--html')) body.html = true;
  }

  const r = await fetch(`${controlUrl}/_ptal/faults`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  printFaultReply(await r.text());
  if (!r.ok) process.exit(1);
}

export async function cmdLogs(args = []) {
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
  if (!runDir) {
    throw new Error('No run directory found');
  }
  const tail = Number(getArg(args, '--tail', '80'));
  if (state?.mode === 'direct' || (!state && config.target.mode === 'direct')) {
    const targetUrl = state?.targetUrl || config.target.url;
    console.log(`[ptal] direct mode has no backend log and no fault proxy log. Target: ${targetUrl}`);
    const faultsLog = state?.faultsLogPath || path.join(runDir, 'faults.jsonl');
    if (fs.existsSync(faultsLog)) {
      const flines = fs.readFileSync(faultsLog, 'utf8').trim().split('\n').filter(Boolean);
      console.log(`\n=== ${faultsLog} (${flines.length} injected faults, showing last ${Math.min(20, flines.length)}) ===`);
      if (flines.length) console.log(flines.slice(-20).join('\n'));
    }
    const driverLogs = fs.readdirSync(runDir).filter((name) => name.startsWith('driver-') && name.endsWith('.log'));
    if (!driverLogs.length) {
      console.log('No per-slot driver logs in this run.');
      return;
    }
    for (const name of driverLogs) {
      const file = path.join(runDir, name);
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
      console.log(`\n=== ${file} (last ${Math.min(tail, lines.length)} lines) ===`);
      console.log(lines.slice(-tail).join('\n'));
    }
    return;
  }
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
  const faultsLog = path.join(runDir, 'faults.jsonl');
  if (fs.existsSync(faultsLog)) {
    const flines = fs.readFileSync(faultsLog, 'utf8').trim().split('\n').filter(Boolean);
    console.log(`\n=== ${faultsLog} (${flines.length} injected faults, showing last ${Math.min(20, flines.length)}) ===`);
    console.log(flines.slice(-20).join('\n'));
  }
  const chaosLog = path.join(runDir, 'chaos.jsonl');
  if (fs.existsSync(chaosLog)) {
    const clines = fs.readFileSync(chaosLog, 'utf8').trim().split('\n').filter(Boolean);
    console.log(`\n=== ${chaosLog} (${clines.length} process chaos events, showing last ${Math.min(20, clines.length)}) ===`);
    console.log(clines.slice(-20).join('\n'));
  }
}

export async function cmdStop(args = []) {
  const { config, stateFile } = await resolveStateFile(args);
  const clean = hasFlag(args, '--clean');
  let runDir = '';
  if (fs.existsSync(stateFile)) {
    try {
      runDir = JSON.parse(fs.readFileSync(stateFile, 'utf8')).runDir;
    } catch {
      // ignore
    }
  }
  const stopped = stopRunning(stateFile);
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
  if (clean && runDir) {
    cleanSensitiveRunFiles(runDir);
  }
  console.log(
    stopped
      ? `[ptal] stopped harness (artifacts preserved at ${runDir}${clean ? ', temp/secrets cleaned' : ''})`
      : '[ptal] harness was not running',
  );
}
