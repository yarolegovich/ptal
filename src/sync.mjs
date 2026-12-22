/**
 * Named sync points for parallel slots.
 *
 * The control server stores each signal and parks `wait` until that name is
 * published, or until the timeout. Every signal and wait appends one JSON
 * line to the shared `scenario.log` so slots can coordinate without the
 * orchestrator relaying messages. A second signal for the same name keeps
 * the first slot and the first timestamp.
 */

import fs from 'node:fs';
import path from 'node:path';

import { isControlApiPath } from './config.mjs';

export const DEFAULT_SYNC_TIMEOUT_MS = 30_000;
export const MAX_SYNC_TIMEOUT_MS = 120_000;

const SYNC_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

const NAME_ERROR = 'signal name must be 1-64 letters, digits, "_", ".", or "-" and start with a letter or digit (for example "invited")';

export function parseSyncTimeout(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_SYNC_TIMEOUT_MS;
  if (value === true) {
    throw new Error('--timeout requires a non-negative integer number of milliseconds');
  }
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < 0) {
    throw new Error('--timeout must be a non-negative integer number of milliseconds');
  }
  if (n > MAX_SYNC_TIMEOUT_MS) {
    throw new Error(`--timeout cannot exceed ${MAX_SYNC_TIMEOUT_MS}ms`);
  }
  return n;
}

function appendLog(scenarioLogPath, event) {
  if (!scenarioLogPath) return;
  const line = `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`;
  try {
    fs.appendFileSync(scenarioLogPath, line, 'utf8');
  } catch (err) {
    throw new Error(`could not write scenario.log: ${err.message}`);
  }
}

function signaledResult(record, slot, waitedMs) {
  return {
    ok: true,
    status: 'signaled',
    name: record.name,
    slot,
    signaledBy: record.slot,
    at: record.at,
    waitedMs,
  };
}

/**
 * In-memory sync board. `slots` restricts signal and wait to those ids.
 * Pass `null` to allow any non-empty slot id.
 */
export function createSyncHub({ scenarioLogPath = '', slots = null } = {}) {
  const logPath = scenarioLogPath ? path.resolve(scenarioLogPath) : '';
  if (logPath) {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const fd = fs.openSync(logPath, 'a');
    fs.closeSync(fd);
  }

  const known = Array.isArray(slots) ? new Set(slots.map((slot) => String(slot))) : null;
  const signals = new Map();
  const waiters = new Map();
  let closed = false;
  let nextId = 1;

  function validate(input) {
    if (closed) throw new Error('control server is closed');
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('sync body must be a JSON object');
    }
    const name = typeof input.name === 'string' ? input.name : '';
    const slot = typeof input.slot === 'string' ? input.slot : '';
    if (!SYNC_NAME.test(name)) throw new Error(NAME_ERROR);
    if (!slot) throw new Error('slot is required');
    if (known && !known.has(slot)) throw new Error(`unknown slot "${slot}"`);
    return { name, slot };
  }

  function dropWaiter(waiter) {
    const set = waiters.get(waiter.name);
    if (!set) return;
    set.delete(waiter);
    if (set.size === 0) waiters.delete(waiter.name);
  }

  function release(name, record) {
    const set = waiters.get(name);
    if (!set || set.size === 0) return;
    const pending = [...set];
    waiters.delete(name);
    for (const waiter of pending) {
      const waitedMs = Math.max(0, Date.now() - waiter.started);
      waiter.finish(signaledResult(record, waiter.slot, waitedMs), {
        event: 'wait',
        name,
        slot: waiter.slot,
        status: 'signaled',
        signaledBy: record.slot,
        waitedMs,
        timeoutMs: waiter.timeoutMs,
        at: record.at,
      });
    }
  }

  function signal(input) {
    const { name, slot } = validate(input);
    const existing = signals.get(name);
    const at = existing?.at ?? new Date().toISOString();
    appendLog(logPath, {
      event: 'signal',
      name,
      slot,
      status: existing ? 'already' : 'signaled',
      signaledBy: existing?.slot ?? slot,
      at,
    });
    if (!existing) {
      const record = { name, slot, at };
      signals.set(name, record);
      release(name, record);
    }
    return {
      ok: true,
      status: existing ? 'already' : 'signaled',
      name,
      slot,
      signaledBy: existing?.slot ?? slot,
      at,
      already: Boolean(existing),
    };
  }

  function wait(input, options = {}) {
    const { name, slot } = validate(input);
    const timeoutMs = parseSyncTimeout(input.timeoutMs);
    const existing = signals.get(name);
    if (existing) {
      const result = signaledResult(existing, slot, 0);
      appendLog(logPath, {
        event: 'wait',
        name,
        slot,
        status: 'signaled',
        signaledBy: existing.slot,
        waitedMs: 0,
        timeoutMs,
        at: existing.at,
      });
      return Promise.resolve(result);
    }
    if (options.signal?.aborted) {
      appendLog(logPath, {
        event: 'wait',
        name,
        slot,
        status: 'cancelled',
        timeoutMs,
        waitedMs: 0,
      });
      return Promise.resolve({
        ok: false,
        status: 'cancelled',
        error: `wait for signal "${name}" was cancelled`,
        name,
        slot,
        timeoutMs,
        waitedMs: 0,
      });
    }

    return new Promise((resolve) => {
      const started = Date.now();
      const waiter = {
        id: nextId++,
        name,
        slot,
        timeoutMs,
        started,
        done: false,
        timer: null,
        finish: null,
      };
      let onAbort = null;
      const finish = (result, logEvent) => {
        if (waiter.done) return;
        waiter.done = true;
        clearTimeout(waiter.timer);
        dropWaiter(waiter);
        if (onAbort && options.signal) options.signal.removeEventListener('abort', onAbort);
        if (logEvent) {
          try {
            appendLog(logPath, logEvent);
          } catch (err) {
            resolve({
              ok: false,
              status: 'error',
              error: err.message,
              name,
              slot,
            });
            return;
          }
        }
        resolve(result);
      };
      waiter.finish = finish;
      waiter.timer = setTimeout(() => {
        const waitedMs = Math.max(0, Date.now() - started);
        finish(
          {
            ok: false,
            status: 'timeout',
            error: `timed out waiting for signal "${name}" after ${timeoutMs}ms`,
            name,
            slot,
            timeoutMs,
            waitedMs,
          },
          {
            event: 'wait',
            name,
            slot,
            status: 'timeout',
            timeoutMs,
            waitedMs,
          },
        );
      }, timeoutMs);

      let set = waiters.get(name);
      if (!set) {
        set = new Set();
        waiters.set(name, set);
      }
      set.add(waiter);

      try {
        appendLog(logPath, {
          event: 'wait',
          name,
          slot,
          status: 'waiting',
          timeoutMs,
        });
      } catch (err) {
        finish({
          ok: false,
          status: 'error',
          error: err.message,
          name,
          slot,
        }, null);
        return;
      }

      if (options.signal) {
        onAbort = () => {
          const waitedMs = Math.max(0, Date.now() - started);
          finish(
            {
              ok: false,
              status: 'cancelled',
              error: `wait for signal "${name}" was cancelled`,
              name,
              slot,
              timeoutMs,
              waitedMs,
            },
            {
              event: 'wait',
              name,
              slot,
              status: 'cancelled',
              timeoutMs,
              waitedMs,
            },
          );
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  function snapshot() {
    const waiting = [];
    for (const [name, set] of waiters) {
      waiting.push({ name, slots: [...set].map((waiter) => waiter.slot) });
    }
    waiting.sort((a, b) => a.name.localeCompare(b.name));
    const published = [...signals.values()].sort((a, b) => a.name.localeCompare(b.name));
    return { ok: true, signals: published, waiting };
  }

  function close() {
    if (closed) return;
    closed = true;
    const pending = [];
    for (const set of waiters.values()) pending.push(...set);
    waiters.clear();
    for (const waiter of pending) {
      waiter.finish(
        {
          ok: false,
          status: 'closed',
          error: 'sync wait cancelled because the control server closed',
          name: waiter.name,
          slot: waiter.slot,
        },
        {
          event: 'wait',
          name: waiter.name,
          slot: waiter.slot,
          status: 'cancelled',
          timeoutMs: waiter.timeoutMs,
          waitedMs: Math.max(0, Date.now() - waiter.started),
        },
      );
    }
  }

  return { signal, wait, snapshot, close };
}

/** Control-server routes for sync. Returns true when the request was handled. */
export async function handleSyncHttp({ req, res, urlPath, hub, sendJson, readBody }) {
  const isList = req.method === 'GET' && isControlApiPath(urlPath, 'sync');
  const isSignal = req.method === 'POST' && isControlApiPath(urlPath, 'sync/signal');
  const isWait = req.method === 'POST' && isControlApiPath(urlPath, 'sync/wait');
  if (!isList && !isSignal && !isWait) return false;

  if (isList) {
    sendJson(200, hub.snapshot());
    return true;
  }

  try {
    const raw = await readBody(req);
    const body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    if (isSignal) {
      sendJson(200, hub.signal(body));
      return true;
    }
    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    res.on('close', onClose);
    const result = await hub.wait(body, { signal: ac.signal });
    res.off?.('close', onClose);
    if (res.writableEnded || result.status === 'cancelled') return true;
    const status = result.ok ? 200 : result.status === 'timeout' ? 408 : 500;
    sendJson(status, result);
  } catch (err) {
    if (!res.writableEnded) {
      const status = err?.statusCode === 413 ? 413 : 400;
      sendJson(status, { ok: false, error: err.message }, status === 413 ? { Connection: 'close' } : {});
    }
  }
  return true;
}
