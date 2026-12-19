#!/usr/bin/env node
/**
 * Seeded, replayable process-level chaos engine (`ptal chaos`).
 *
 * Scoped strictly to processes owned by the active PTAL run (recorded in
 * `state.json` and `<runDir>/slots/<slot>/bg.json`). Never touches unrelated
 * host processes. Every injected fault is appended to `<runDir>/chaos.jsonl`
 * with the seed so any chaos schedule can be replayed with `--seed <n>`.
 */

import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { resolveStateFile } from './config.mjs';
import { getArg, hasFlag, mulberry32, normalizeSeed } from './utils.mjs';

function loadBgRegistry(slotDir) {
  const file = path.join(slotDir, 'bg.json');
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveBgRegistry(slotDir, entries) {
  const file = path.join(slotDir, 'bg.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
}

export const BUILTIN_PROCESS_FAULTS = [
  'server-freeze',
  'server-kill',
  'server-restart',
  'slot-bg-freeze',
  'slot-bg-kill',
];

export const CHAOS_HELP = `ptal chaos — seeded process-level chaos scoped to the active PTAL run

Usage:
  ptal chaos start [--seed <n>] [--interval 60:180] [--hold 5:30] [--minutes 25] [--faults list]
  ptal chaos once <fault> [--hold <sec>] [--target backend|<slot>:<bgId>] [--seed <n>]
  ptal chaos status
  ptal chaos stop

Built-in faults: ${BUILTIN_PROCESS_FAULTS.join(', ')}
`;

function parseRange(spec, fallbackLo, fallbackHi) {
  const str = String(spec ?? '').trim();
  if (!str) return [fallbackLo, fallbackHi];
  const parts = str.split(':').map((p) => Number(p.trim()));
  if (parts.length === 1 && Number.isFinite(parts[0]) && parts[0] >= 0) {
    return [parts[0], parts[0]];
  }
  if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]) && parts[0] >= 0 && parts[1] >= parts[0]) {
    return [parts[0], parts[1]];
  }
  throw new Error(`Invalid range "${spec}" (expected N or MIN:MAX)`);
}

function between(rng, lo, hi) {
  if (hi <= lo) return lo;
  return lo + Math.floor(rng() * (hi - lo + 1));
}

function pick(rng, list) {
  if (!list.length) return null;
  return list[Math.floor(rng() * list.length)];
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function signalGroup(pid, sig) {
  if (!pid || pid <= 1) return false;
  let ok = false;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, sig);
      ok = true;
    } catch {
      // fall back to pid directly
    }
  }
  try {
    process.kill(pid, sig);
    ok = true;
  } catch {
    // already gone
  }
  return ok;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

function readJsonSafe(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonSafe(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function appendChaosLog(logPath, entry) {
  const line = { ts: new Date().toISOString(), ...entry };
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, JSON.stringify(line) + '\n', 'utf8');
  return line;
}

function listSlotBgTargets(runDir) {
  const slotsRoot = path.join(runDir, 'slots');
  if (!fs.existsSync(slotsRoot)) return [];
  const targets = [];
  for (const slotId of fs.readdirSync(slotsRoot)) {
    const slotDir = path.join(slotsRoot, slotId);
    for (const entry of loadBgRegistry(slotDir)) {
      if (isPidAlive(entry.pid)) {
        targets.push({ slotId, slotDir, entry });
      }
    }
  }
  return targets;
}

function respawnBackend(stateFile, state) {
  const spec = state.backendSpec;
  if (!spec?.cmd) return { restarted: false, reason: 'backend was attached (no cmd to restart)' };
  const logPath = state.serverLogPath || path.join(state.runDir, 'server.log');
  const fd = fs.openSync(logPath, 'a');
  const child = spawn(spec.cmd, {
    cwd: spec.cwd || process.cwd(),
    env: { ...process.env, PTAL_RUN_DIR: state.runDir, ...(spec.env || {}) },
    shell: true,
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  fs.closeSync(fd);

  const latest = readJsonSafe(stateFile) || state;
  latest.backendPid = child.pid;
  latest.backendGroupPids = [child.pid];
  writeJsonSafe(stateFile, latest);
  return { restarted: true, newPid: child.pid };
}

/**
 * Inject one process-level fault scoped to the active run.
 * Tracks frozen PIDs in `activeFrozen` so shutdown handlers can always SIGCONT them.
 */
export async function injectProcessFault({
  fault,
  stateFile,
  runDir,
  seed,
  holdSec = 5,
  targetFilter = '',
  customFaults = {},
  rng = mulberry32(seed),
  activeFrozen = new Set(),
}) {
  const chaosLogPath = path.join(runDir, 'chaos.jsonl');
  const state = readJsonSafe(stateFile);
  if (!state) {
    return appendChaosLog(chaosLogPath, { seed, fault, outcome: 'skipped', detail: 'no active state.json' });
  }

  if (customFaults && typeof customFaults[fault] === 'string' && customFaults[fault].trim()) {
    try {
      execSync(customFaults[fault], {
        cwd: runDir,
        env: { ...process.env, PTAL_RUN_DIR: runDir, PTAL_CHAOS_SEED: String(seed), PTAL_CHAOS_HOLD: String(holdSec) },
        timeout: Math.max(15_000, holdSec * 1000 + 10_000),
        stdio: 'pipe',
      });
      return appendChaosLog(chaosLogPath, { seed, fault, target: 'custom', holdSec, outcome: 'injected' });
    } catch (err) {
      return appendChaosLog(chaosLogPath, {
        seed,
        fault,
        target: 'custom',
        holdSec,
        outcome: 'error',
        detail: err.message,
      });
    }
  }

  if (fault === 'server-freeze') {
    const pid = state.backendPid;
    if (!pid || !isPidAlive(pid)) {
      return appendChaosLog(chaosLogPath, { seed, fault, target: 'backend', outcome: 'skipped', detail: 'no live managed backend pid' });
    }
    signalGroup(pid, 'SIGSTOP');
    activeFrozen.add(pid);
    appendChaosLog(chaosLogPath, { seed, fault, target: 'backend', pid, holdSec, outcome: 'started' });
    try {
      await sleep(holdSec * 1000);
    } finally {
      signalGroup(pid, 'SIGCONT');
      activeFrozen.delete(pid);
    }
    return appendChaosLog(chaosLogPath, { seed, fault, target: 'backend', pid, holdSec, outcome: 'resumed' });
  }

  if (fault === 'server-kill') {
    const pid = state.backendPid;
    if (!pid || !isPidAlive(pid)) {
      return appendChaosLog(chaosLogPath, { seed, fault, target: 'backend', outcome: 'skipped', detail: 'no live managed backend pid' });
    }
    signalGroup(pid, 'SIGKILL');
    appendChaosLog(chaosLogPath, { seed, fault, target: 'backend', pid, holdSec, outcome: 'killed' });
    if (holdSec > 0) await sleep(holdSec * 1000);
    const res = respawnBackend(stateFile, state);
    return appendChaosLog(chaosLogPath, {
      seed,
      fault,
      target: 'backend',
      pid: res.newPid || null,
      holdSec,
      outcome: res.restarted ? 'restarted' : 'stopped',
      detail: res.reason || undefined,
    });
  }

  if (fault === 'server-restart') {
    const pid = state.backendPid;
    if (!pid || !isPidAlive(pid)) {
      return appendChaosLog(chaosLogPath, { seed, fault, target: 'backend', outcome: 'skipped', detail: 'no live managed backend pid' });
    }
    signalGroup(pid, 'SIGTERM');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && isPidAlive(pid)) {
      await sleep(100);
    }
    if (isPidAlive(pid)) signalGroup(pid, 'SIGKILL');
    const res = respawnBackend(stateFile, state);
    return appendChaosLog(chaosLogPath, {
      seed,
      fault,
      target: 'backend',
      pid: res.newPid || null,
      outcome: res.restarted ? 'restarted' : 'stopped',
      detail: res.reason || undefined,
    });
  }

  if (fault === 'slot-bg-freeze' || fault === 'slot-bg-kill') {
    let candidates = listSlotBgTargets(runDir);
    if (targetFilter) {
      candidates = candidates.filter((c) => `${c.slotId}:${c.entry.id}` === targetFilter || c.slotId === targetFilter);
    }
    const chosen = pick(rng, candidates);
    if (!chosen) {
      return appendChaosLog(chaosLogPath, { seed, fault, target: targetFilter || 'slot-bg', outcome: 'skipped', detail: 'no live slot bg daemons' });
    }
    const label = `${chosen.slotId}:${chosen.entry.id}`;
    const pid = chosen.entry.pid;
    if (fault === 'slot-bg-freeze') {
      signalGroup(pid, 'SIGSTOP');
      activeFrozen.add(pid);
      appendChaosLog(chaosLogPath, { seed, fault, target: label, pid, holdSec, outcome: 'started' });
      try {
        await sleep(holdSec * 1000);
      } finally {
        signalGroup(pid, 'SIGCONT');
        activeFrozen.delete(pid);
      }
      return appendChaosLog(chaosLogPath, { seed, fault, target: label, pid, holdSec, outcome: 'resumed' });
    }
    signalGroup(pid, 'SIGKILL');
    const rest = loadBgRegistry(chosen.slotDir).filter((e) => e.id !== chosen.entry.id);
    saveBgRegistry(chosen.slotDir, rest);
    return appendChaosLog(chaosLogPath, { seed, fault, target: label, pid, outcome: 'killed' });
  }

  throw new Error(`Unknown process chaos fault "${fault}". Valid: ${BUILTIN_PROCESS_FAULTS.join(', ')}`);
}

/** Stop any running chaos daemon associated with `runDir`. */
export function stopChaosDaemon(runDir) {
  if (!runDir) return false;
  const chaosStateFile = path.join(runDir, 'chaos-state.json');
  const chaosState = readJsonSafe(chaosStateFile);
  if (!chaosState?.pid) return false;
  const alive = isPidAlive(chaosState.pid);
  if (alive) {
    signalGroup(chaosState.pid, 'SIGTERM');
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && isPidAlive(chaosState.pid)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    if (isPidAlive(chaosState.pid)) signalGroup(chaosState.pid, 'SIGKILL');
  }
  fs.rmSync(chaosStateFile, { force: true });
  return alive;
}

/** Deterministic schedule preview for tests and logging. */
export function planChaosSchedule({ seed, count = 5, faults = BUILTIN_PROCESS_FAULTS, interval = '60:180', hold = '5:30' }) {
  const normalized = normalizeSeed(seed);
  const rng = mulberry32(normalized);
  const [intLo, intHi] = parseRange(interval, 60, 180);
  const [holdLo, holdHi] = parseRange(hold, 5, 30);
  const items = [];
  for (let i = 0; i < count; i++) {
    items.push({
      waitSec: between(rng, intLo, intHi),
      fault: pick(rng, faults),
      holdSec: between(rng, holdLo, holdHi),
    });
  }
  return { seed: normalized, items };
}

async function runDaemonLoop(cfg) {
  const { stateFile, runDir, seed, interval, hold, minutes, faults, customFaults } = cfg;
  const [intLo, intHi] = parseRange(interval, 60, 180);
  const [holdLo, holdHi] = parseRange(hold, 5, 30);
  const rng = mulberry32(seed);
  const chaosLogPath = path.join(runDir, 'chaos.jsonl');
  const chaosStateFile = path.join(runDir, 'chaos-state.json');
  const activeFrozen = new Set();
  let stopped = false;

  const cleanup = () => {
    stopped = true;
    for (const pid of activeFrozen) {
      signalGroup(pid, 'SIGCONT');
    }
    activeFrozen.clear();
    appendChaosLog(chaosLogPath, { seed, fault: 'lifecycle', outcome: 'stopped' });
    fs.rmSync(chaosStateFile, { force: true });
    process.exit(0);
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);

  appendChaosLog(chaosLogPath, {
    seed,
    fault: 'lifecycle',
    outcome: 'started',
    detail: `interval=${interval} hold=${hold} minutes=${minutes} faults=${faults.join(',')}`,
  });

  const endAt = Date.now() + Math.max(1, Number(minutes) || 25) * 60_000;
  while (!stopped && Date.now() < endAt) {
    const waitSec = between(rng, intLo, intHi);
    await sleep(waitSec * 1000);
    if (stopped || Date.now() >= endAt) break;
    const fault = pick(rng, faults);
    const holdSec = between(rng, holdLo, holdHi);
    if (!fault) continue;
    await injectProcessFault({
      fault,
      stateFile,
      runDir,
      seed,
      holdSec,
      customFaults,
      rng,
      activeFrozen,
    });
  }
  cleanup();
}

export async function cmdChaos(args = []) {
  const sub = args[0] || 'status';
  if (sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(CHAOS_HELP);
    return;
  }

  const { config, stateFile } = await resolveStateFile(args);
  const state = readJsonSafe(stateFile);
  const runDir = getArg(args, '--run-dir', '') || state?.runDir || '';
  if (!runDir) {
    throw new Error('No active run directory found. Start the harness first.');
  }

  const chaosStateFile = path.join(runDir, 'chaos-state.json');
  const chaosLogPath = path.join(runDir, 'chaos.jsonl');

  if (sub === 'status') {
    const cs = readJsonSafe(chaosStateFile);
    const running = Boolean(cs?.pid && isPidAlive(cs.pid));
    const events = fs.existsSync(chaosLogPath)
      ? fs.readFileSync(chaosLogPath, 'utf8').trim().split('\n').filter(Boolean).length
      : 0;
    console.log(JSON.stringify({ running, pid: cs?.pid || null, seed: cs?.seed ?? null, events, chaosLogPath }, null, 2));
    return;
  }

  if (sub === 'stop') {
    const stopped = stopChaosDaemon(runDir);
    console.log(stopped ? `[ptal] stopped chaos daemon (${chaosLogPath})` : '[ptal] chaos daemon was not running');
    return;
  }

  const seed = normalizeSeed(getArg(args, '--seed', '') || config.chaos?.seed);

  if (sub === 'once') {
    const fault = args[1];
    if (!fault || fault.startsWith('--')) {
      throw new Error(`usage: ptal chaos once <fault> (valid: ${BUILTIN_PROCESS_FAULTS.join(', ')})`);
    }
    const holdSec = Number(getArg(args, '--hold', '2'));
    const targetFilter = getArg(args, '--target', '');
    const entry = await injectProcessFault({
      fault,
      stateFile,
      runDir,
      seed,
      holdSec: Number.isFinite(holdSec) ? holdSec : 2,
      targetFilter,
      customFaults: config.chaos?.custom || {},
    });
    console.log(JSON.stringify(entry));
    return;
  }

  if (sub === 'start') {
    stopChaosDaemon(runDir);
    const interval = getArg(args, '--interval', config.chaos?.interval || '60:180');
    const hold = getArg(args, '--hold', config.chaos?.hold || '5:30');
    const minutes = Number(getArg(args, '--minutes', '25')) || 25;
    const rawFaults = getArg(args, '--faults', '');
    const faults = rawFaults
      ? rawFaults.split(',').map((f) => f.trim()).filter(Boolean)
      : config.chaos?.faults || ['server-freeze', 'server-restart', 'server-kill', 'slot-bg-freeze', 'slot-bg-kill'];

    const cfgPath = path.join(runDir, 'chaos-config.json');
    writeJsonSafe(cfgPath, {
      stateFile,
      runDir,
      seed,
      interval,
      hold,
      minutes,
      faults,
      customFaults: config.chaos?.custom || {},
    });

    const daemonFile = path.resolve(new URL(import.meta.url).pathname);
    const logFd = fs.openSync(path.join(runDir, 'chaos-daemon.log'), 'a');
    const child = spawn(process.execPath, [daemonFile, '--daemon', cfgPath], {
      cwd: runDir,
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
    child.unref();
    fs.closeSync(logFd);

    writeJsonSafe(chaosStateFile, {
      pid: child.pid,
      seed,
      interval,
      hold,
      minutes,
      faults,
      startedAt: new Date().toISOString(),
    });
    console.log(`[ptal] chaos started (pid ${child.pid}, seed=${seed}, interval=${interval}, hold=${hold}, log=${chaosLogPath})`);
    return;
  }

  throw new Error(`Unknown chaos subcommand "${sub}". Run "ptal chaos --help".`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (hasFlag(process.argv.slice(2), '--daemon')) {
    const cfgPath = getArg(process.argv.slice(2), '--daemon', '');
    const cfg = readJsonSafe(cfgPath);
    if (!cfg) {
      console.error('[ptal chaos] missing daemon config');
      process.exit(1);
    }
    await runDaemonLoop(cfg);
  }
}
