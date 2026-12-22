/**
 * Shared zero-dependency helpers used across PTAL modules.
 */

import fs from 'node:fs';
import path from 'node:path';

export function getArg(args, flag, fallback = '') {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--') ? args[idx + 1] : fallback;
}

export function hasFlag(args, flag) {
  return args.includes(flag);
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/**
 * Read a Node IncomingMessage body up to `maxBytes`.
 * Rejects with an Error carrying `statusCode = 413` if the limit is exceeded.
 */
export function readBody(req, maxBytes = 1_048_576) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (maxBytes > 0 && total > maxBytes) {
        settled = true;
        const err = new Error(`request body exceeds ${maxBytes} bytes`);
        err.statusCode = 413;
        req.pause();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Guard mutating localhost HTTP endpoints against cross-origin browser requests.
 * Requests without an `Origin` header (e.g. curl, Node fetch, CLI) are allowed.
 * When `Origin` is present, it must be http on a loopback host matching `Host`
 * (or the server's listening port when provided).
 */
export function isAllowedLocalOrigin(req, expectedPort = null) {
  const origin = req?.headers?.origin;
  if (!origin) return true;
  let parsed;
  try {
    parsed = new URL(String(origin));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) return false;
  if (expectedPort != null && expectedPort !== 0) {
    const originPort = parsed.port || '80';
    return originPort === String(expectedPort);
  }
  const host = String(req?.headers?.host || '').trim();
  if (!host) return false;
  const hostPort = host.includes(':') ? host.slice(host.lastIndexOf(':') + 1) : '80';
  const originPort = parsed.port || '80';
  return originPort === hostPort;
}

/**
 * Resolve `relPath` inside `rootDir` using `realpathSync` so symlinks cannot escape.
 * Returns the real absolute file path when it exists and is a regular file, else `null`.
 */
export function resolveContainedFile(rootDir, relPath) {
  if (!rootDir || !relPath) return null;
  const absRoot = path.resolve(rootDir);
  const candidate = path.resolve(absRoot, relPath);
  if (candidate !== absRoot && !candidate.startsWith(absRoot + path.sep)) return null;
  try {
    const realRoot = fs.realpathSync(absRoot);
    const realCandidate = fs.realpathSync(candidate);
    if (!realCandidate.startsWith(realRoot + path.sep)) return null;
    if (!fs.statSync(realCandidate).isFile()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

/** Deterministic 32-bit PRNG (Mulberry32) for replayable fault and chaos schedules. */
export function mulberry32(seed) {
  let state = (Number(seed) >>> 0) || 1;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Coerce an explicit seed or generate a fresh 32-bit positive integer seed. */
export function normalizeSeed(raw) {
  if (raw != null && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n)) return (Math.trunc(n) >>> 0) || 1;
  }
  return ((Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0) || 1;
}

/** Return true if a positive integer PID appears alive on this host. */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Stop tracked background servers whose PID metadata files in `reportsDir`
 * match `pattern` (excluding the current process) and prune stale files.
 */
export function stopTrackedServers(reportsDir, pattern) {
  if (!reportsDir || !fs.existsSync(reportsDir)) return { stopped: 0, pruned: 0 };
  let stopped = 0;
  let pruned = 0;
  for (const name of fs.readdirSync(reportsDir)) {
    if (!pattern.test(name)) continue;
    const file = path.join(reportsDir, name);
    let info = null;
    try {
      info = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      fs.rmSync(file, { force: true });
      pruned += 1;
      continue;
    }
    const pid = Number(info?.pid);
    if (pid === process.pid) continue;
    if (!isPidAlive(pid)) {
      fs.rmSync(file, { force: true });
      pruned += 1;
      continue;
    }
    try {
      process.kill(pid, 'SIGTERM');
      stopped += 1;
      fs.rmSync(file, { force: true });
    } catch (err) {
      if (err?.code === 'ESRCH') {
        fs.rmSync(file, { force: true });
        pruned += 1;
      }
    }
  }
  return { stopped, pruned };
}
