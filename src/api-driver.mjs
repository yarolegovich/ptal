#!/usr/bin/env node
/**
 * Per-slot stateful HTTP/API driver for `target.kind === 'api'`.
 *
 * Stateless per invocation: persists per-slot auth/cookies in `<slotDir>/session.json`,
 * appends every call to `<slotDir>/netlog.jsonl`, and writes structured `.trace.json`
 * artifacts under `<runDir>/traces/<slot>/` with secret scrubbing and `X-PTAL-Fault`
 * attribution.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { appendFinding } from './findings.mjs';
import { collectSecretValues, getArg, hasFlag, scrubHeaders, scrubSecrets } from './utils.mjs';

const MAX_BODY_CAPTURE = 65_536;
const MAX_DISPLAY_BODY = 2_000;

export const API_DRIVE_HELP = `ptal api drive — stateful per-slot HTTP/API client

Commands:
  req <METHOD> <path> [--json <str>|--body <str>|--file <p>] [-H "K: V"] [--save <name>] [--timeout <ms>] [--no-follow]
  auth bearer <token> | basic <user:pass> | header <name> <value> | cookie <name=value> | show | clear
  race <count> <METHOD> <path> [--json <str>|--body <str>] [-H "K: V"] [--gap-ms <n>] [--save <name>]
  stream <METHOD> <path> [--timeout <ms>] [--max-events <n>] [-H "K: V"] [--save <name>]
  batch [json] [--json]
  wait <ms>
  netlog [limit] [--errors] [--json]
  errors [--all|--since-last|--clear]
  sync signal <name> | sync wait <name> [--timeout <ms>]
  note [--json <object> | <text>]
  help
`;

function slugify(value, fallback = 'req') {
  return (
    String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || fallback
  );
}

function loadSession(sessionPath) {
  if (!fs.existsSync(sessionPath)) {
    return { headers: {}, cookies: {}, lastErrorCursor: 0, seq: 0 };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
    return {
      headers: raw.headers && typeof raw.headers === 'object' ? raw.headers : {},
      cookies: raw.cookies && typeof raw.cookies === 'object' ? raw.cookies : {},
      lastErrorCursor: Number(raw.lastErrorCursor) || 0,
      seq: Number(raw.seq) || 0,
    };
  } catch {
    return { headers: {}, cookies: {}, lastErrorCursor: 0, seq: 0 };
  }
}

function saveSession(sessionPath, session) {
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  fs.writeFileSync(sessionPath, JSON.stringify(session, null, 2) + '\n', { mode: 0o600 });
}

function checkDeadline(deadline) {
  if (!deadline) return;
  const ms = Date.parse(deadline);
  if (Number.isFinite(ms) && Date.now() > ms) {
    throw new Error(`wall-clock deadline (${deadline}) has passed`);
  }
}

function resolveRequestUrl(origin, rawPath) {
  const target = String(rawPath || '/').trim();
  if (/^https?:\/\//i.test(target)) return target;
  const base = String(origin || '').replace(/\/+$/, '');
  return `${base}${target.startsWith('/') ? target : `/${target}`}`;
}

function parseHeadersFlag(args) {
  const headers = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-H' || args[i] === '--header') {
      const pair = args[++i];
      if (!pair) continue;
      const idx = pair.indexOf(':');
      if (idx > 0) {
        headers[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
      }
    }
  }
  return headers;
}

function mergeCookies(session, res) {
  const getSetCookie = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : res.headers.get('set-cookie')
      ? [res.headers.get('set-cookie')]
      : [];
  for (const raw of getSetCookie) {
    const first = String(raw || '').split(';')[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const val = first.slice(eq + 1).trim();
    if (val === '') delete session.cookies[name];
    else session.cookies[name] = val;
  }
}

function cookieHeaderValue(cookies) {
  return Object.entries(cookies || {})
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function extractSecrets(session, extraSecretNames) {
  const values = collectSecretValues(process.env, extraSecretNames);
  for (const [k, v] of Object.entries(session?.headers || {})) {
    if (/^(?:authorization|x-api-key|x-auth-token)$/i.test(k) && typeof v === 'string' && v.length >= 6) {
      values.push(v);
      if (v.startsWith('Bearer ')) values.push(v.slice(7));
    }
  }
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

function parseMaybeJson(text, contentType = '') {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  if (contentType.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  return null;
}

function capText(text, limit = MAX_BODY_CAPTURE) {
  const str = String(text ?? '');
  if (str.length <= limit) return { text: str, truncated: false };
  return { text: str.slice(0, limit), truncated: true };
}

function appendNetlog(netlogPath, entry) {
  fs.mkdirSync(path.dirname(netlogPath), { recursive: true });
  fs.appendFileSync(netlogPath, JSON.stringify(entry) + '\n', 'utf8');
}

function readNetlog(netlogPath) {
  if (!fs.existsSync(netlogPath)) return [];
  return fs
    .readFileSync(netlogPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function writeTrace(tracesDir, runDir, seq, label, payload) {
  fs.mkdirSync(tracesDir, { recursive: true });
  const filename = `${String(seq).padStart(3, '0')}-${slugify(label, 'req')}.trace.json`;
  const abs = path.join(tracesDir, filename);
  fs.writeFileSync(abs, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return runDir ? path.relative(runDir, abs) : abs;
}

function parseReqOptions(args) {
  const positionals = [];
  let jsonArg = '';
  let bodyArg = '';
  let fileArg = '';
  let saveName = '';
  let timeoutMs = 15_000;
  let follow = true;
  let asJson = false;
  const extraHeaders = {};

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json' && args[i + 1] && !args[i + 1].startsWith('--')) {
      jsonArg = args[++i];
    } else if (a === '--output-json') {
      asJson = true;
    } else if (a === '--body') {
      bodyArg = args[++i] ?? '';
    } else if (a === '--file') {
      fileArg = args[++i] ?? '';
    } else if (a === '--save') {
      saveName = args[++i] ?? '';
    } else if (a === '--timeout') {
      timeoutMs = Number(args[++i]) || 15_000;
    } else if (a === '--no-follow') {
      follow = false;
    } else if (a === '-H' || a === '--header') {
      const pair = args[++i] ?? '';
      const idx = pair.indexOf(':');
      if (idx > 0) extraHeaders[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
    } else {
      positionals.push(a);
    }
  }
  return { positionals, jsonArg, bodyArg, fileArg, saveName, timeoutMs, follow, asJson, extraHeaders };
}

async function executeSingleRequest(ctx, { method, rawPath, jsonArg, bodyArg, fileArg, extraHeaders, timeoutMs, follow }) {
  const { session, origin, slot, netlogPath, secretNames } = ctx;
  const upperMethod = String(method || 'GET').toUpperCase();
  const url = resolveRequestUrl(origin, rawPath);
  const headers = { ...session.headers, ...extraHeaders };
  const cookieVal = cookieHeaderValue(session.cookies);
  if (cookieVal && !Object.keys(headers).some((k) => k.toLowerCase() === 'cookie')) {
    headers.Cookie = cookieVal;
  }

  let body;
  let bodyPreview = '';
  if (jsonArg) {
    body = jsonArg;
    bodyPreview = jsonArg;
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
  } else if (fileArg) {
    body = fs.readFileSync(fileArg);
    bodyPreview = `<file:${fileArg} (${body.length} bytes)>`;
  } else if (bodyArg) {
    body = bodyArg;
    bodyPreview = bodyArg;
  }

  const secretValues = extractSecrets(session, secretNames);
  const startedAt = Date.now();
  try {
    const res = await fetch(url, {
      method: upperMethod,
      headers,
      body: upperMethod === 'GET' || upperMethod === 'HEAD' ? undefined : body,
      redirect: follow ? 'follow' : 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const durationMs = Date.now() - startedAt;
    mergeCookies(session, res);

    const rawText = await res.text();
    const scrubbedText = scrubSecrets(rawText, secretValues);
    const capped = capText(scrubbedText);
    const contentType = res.headers.get('content-type') || '';
    const faultReason = res.headers.get('x-ptal-fault') || null;
    const resHeaders = {};
    res.headers.forEach((v, k) => {
      resHeaders[k] = v;
    });

    const netEntry = {
      id: ++session.seq,
      ts: new Date().toISOString(),
      slot,
      method: upperMethod,
      url: scrubSecrets(url, secretValues),
      status: res.status,
      ok: res.ok,
      durationMs,
      injected: Boolean(faultReason),
      faultReason,
      contentType,
      errorPreview: res.ok ? '' : capped.text.slice(0, 300),
    };
    appendNetlog(netlogPath, netEntry);

    return {
      ok: res.ok,
      networkError: null,
      status: res.status,
      durationMs,
      injected: Boolean(faultReason),
      faultReason,
      netlogId: netEntry.id,
      request: {
        method: upperMethod,
        url: scrubSecrets(url, secretValues),
        headers: scrubHeaders(headers, secretValues),
        body: scrubSecrets(capText(bodyPreview, 8_192).text, secretValues),
      },
      response: {
        status: res.status,
        statusText: res.statusText,
        headers: scrubHeaders(resHeaders, secretValues),
        body: capped.text,
        truncated: capped.truncated,
        json: parseMaybeJson(capped.text, contentType),
      },
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const message = scrubSecrets(err?.cause?.message || err?.message || String(err), secretValues);
    const netEntry = {
      id: ++session.seq,
      ts: new Date().toISOString(),
      slot,
      method: upperMethod,
      url: scrubSecrets(url, secretValues),
      status: 0,
      ok: false,
      durationMs,
      injected: false,
      faultReason: null,
      errorPreview: message.slice(0, 300),
    };
    appendNetlog(netlogPath, netEntry);
    return {
      ok: false,
      networkError: message,
      status: 0,
      durationMs,
      injected: false,
      faultReason: null,
      netlogId: netEntry.id,
      request: {
        method: upperMethod,
        url: scrubSecrets(url, secretValues),
        headers: scrubHeaders(headers, secretValues),
        body: scrubSecrets(capText(bodyPreview, 8_192).text, secretValues),
      },
      response: null,
    };
  }
}

async function handleSync(controlUrl, slot, args) {
  if (!controlUrl) throw new Error('drive sync requires --control-url');
  const action = args[0];
  const name = args[1];
  if (action !== 'signal' && action !== 'wait') {
    throw new Error('usage: sync signal <name> | sync wait <name> [--timeout <ms>]');
  }
  if (!name) throw new Error(`sync ${action} requires a signal name`);
  const payload = { slot, name };
  if (action === 'wait') {
    const t = getArg(args, '--timeout', '');
    if (t) payload.timeoutMs = Number(t);
  }
  const res = await fetch(`${controlUrl.replace(/\/+$/, '')}/_ptal/sync/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(text || `sync ${action} failed (${res.status})`);
  return text.trim() || `sync ${action} ${name} ok`;
}

export async function runApiCommand(opts, cmdArgs) {
  const {
    slot,
    origin,
    slotDir,
    tracesDir,
    runDir,
    controlUrl = '',
    deadline = '',
    secretNames = [],
  } = opts;
  const sessionPath = path.join(slotDir, 'session.json');
  const netlogPath = path.join(slotDir, 'netlog.jsonl');
  const [cmd = 'help', ...rest] = cmdArgs;

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    return { output: API_DRIVE_HELP };
  }

  const session = loadSession(sessionPath);
  const ctx = { slot, origin, slotDir, tracesDir, runDir, netlogPath, session, secretNames };

  if (cmd === 'wait') {
    const ms = Math.max(0, Number(rest[0]) || 0);
    await new Promise((r) => setTimeout(r, ms));
    return { output: `waited ${ms}ms` };
  }

  if (cmd === 'auth') {
    const sub = rest[0] || 'show';
    if (sub === 'clear') {
      session.headers = {};
      session.cookies = {};
      saveSession(sessionPath, session);
      return { output: 'auth cleared' };
    }
    if (sub === 'bearer') {
      if (!rest[1]) throw new Error('usage: auth bearer <token>');
      session.headers.Authorization = `Bearer ${rest[1]}`;
      saveSession(sessionPath, session);
      return { output: 'auth bearer set' };
    }
    if (sub === 'basic') {
      if (!rest[1]) throw new Error('usage: auth basic <user:pass>');
      const encoded = Buffer.from(rest[1], 'utf8').toString('base64');
      session.headers.Authorization = `Basic ${encoded}`;
      saveSession(sessionPath, session);
      return { output: 'auth basic set' };
    }
    if (sub === 'header') {
      if (!rest[1] || rest[2] === undefined) throw new Error('usage: auth header <name> <value>');
      session.headers[rest[1]] = rest.slice(2).join(' ');
      saveSession(sessionPath, session);
      return { output: `auth header ${rest[1]} set` };
    }
    if (sub === 'cookie') {
      const pair = rest[1] || '';
      const eq = pair.indexOf('=');
      if (eq <= 0) throw new Error('usage: auth cookie <name=value>');
      session.cookies[pair.slice(0, eq)] = pair.slice(eq + 1);
      saveSession(sessionPath, session);
      return { output: `auth cookie ${pair.slice(0, eq)} set` };
    }
    const secretValues = extractSecrets(session, secretNames);
    return {
      output: JSON.stringify(
        {
          headers: scrubHeaders(session.headers, secretValues),
          cookies: Object.keys(session.cookies),
        },
        null,
        2,
      ),
    };
  }

  if (cmd === 'req') {
    checkDeadline(deadline);
    const parsed = parseReqOptions(rest);
    const [method = 'GET', rawPath = '/'] = parsed.positionals;
    const result = await executeSingleRequest(ctx, {
      method,
      rawPath,
      jsonArg: parsed.jsonArg,
      bodyArg: parsed.bodyArg,
      fileArg: parsed.fileArg,
      extraHeaders: parsed.extraHeaders,
      timeoutMs: parsed.timeoutMs,
      follow: parsed.follow,
    });
    const label = parsed.saveName || `${method.toLowerCase()}-${rawPath.replace(/\?.*$/, '')}`;
    const saved = writeTrace(tracesDir, runDir, result.netlogId, label, {
      kind: 'http',
      slot,
      ts: new Date().toISOString(),
      ...result,
    });
    saveSession(sessionPath, session);

    if (parsed.asJson) {
      return { output: JSON.stringify({ ...result, trace: saved }, null, 2), result };
    }
    const tag = result.injected ? ` [injected:${result.faultReason}]` : '';
    const head = result.networkError
      ? `ERR ${method.toUpperCase()} ${rawPath} (${result.durationMs}ms): ${result.networkError} [trace: ${saved}]`
      : `${result.status} ${method.toUpperCase()} ${rawPath} ${result.durationMs}ms${tag} [trace: ${saved}]`;
    const bodyOut = result.response?.body
      ? `\n${result.response.body.slice(0, MAX_DISPLAY_BODY)}${result.response.body.length > MAX_DISPLAY_BODY ? '\n...[truncated]' : ''}`
      : '';
    return { output: `${head}${bodyOut}`, result };
  }

  if (cmd === 'race') {
    checkDeadline(deadline);
    const count = Math.min(50, Math.max(2, Number(rest[0]) || 2));
    const gapMs = Math.max(0, Number(getArg(rest, '--gap-ms', '0')) || 0);
    const stripped = [];
    for (let i = 1; i < rest.length; i++) {
      if (rest[i] === '--gap-ms') {
        i++;
        continue;
      }
      stripped.push(rest[i]);
    }
    const parsed = parseReqOptions(stripped);
    const [method = 'POST', rawPath = '/'] = parsed.positionals;
    const tasks = [];
    for (let i = 0; i < count; i++) {
      if (gapMs > 0 && i > 0) await new Promise((r) => setTimeout(r, gapMs));
      tasks.push(
        executeSingleRequest(ctx, {
          method,
          rawPath,
          jsonArg: parsed.jsonArg,
          bodyArg: parsed.bodyArg,
          fileArg: parsed.fileArg,
          extraHeaders: parsed.extraHeaders,
          timeoutMs: parsed.timeoutMs,
          follow: parsed.follow,
        }),
      );
    }
    const results = await Promise.all(tasks);
    const seq = ++session.seq;
    const label = parsed.saveName || `race-${count}-${method.toLowerCase()}-${rawPath.replace(/\?.*$/, '')}`;
    const saved = writeTrace(tracesDir, runDir, seq, label, {
      kind: 'race',
      slot,
      ts: new Date().toISOString(),
      count,
      gapMs,
      method: method.toUpperCase(),
      path: rawPath,
      results,
    });
    saveSession(sessionPath, session);
    const byStatus = {};
    for (const r of results) {
      const k = r.networkError ? 'ERR' : String(r.status);
      byStatus[k] = (byStatus[k] || 0) + 1;
    }
    const summary = Object.entries(byStatus)
      .map(([k, v]) => `${k}x${v}`)
      .join(', ');
    return {
      output: `race ${count}x ${method.toUpperCase()} ${rawPath}: ${summary} [trace: ${saved}]`,
      result: { count, byStatus, trace: saved, results },
    };
  }

  if (cmd === 'stream') {
    checkDeadline(deadline);
    const parsed = parseReqOptions(rest);
    const maxEvents = Math.max(1, Number(getArg(rest, '--max-events', '20')) || 20);
    const [method = 'GET', rawPath = '/'] = parsed.positionals.filter((p) => p !== '--max-events' && p !== String(maxEvents));
    const url = resolveRequestUrl(origin, rawPath);
    const headers = { Accept: 'text/event-stream', ...session.headers, ...parsed.extraHeaders };
    const cookieVal = cookieHeaderValue(session.cookies);
    if (cookieVal && !Object.keys(headers).some((k) => k.toLowerCase() === 'cookie')) {
      headers.Cookie = cookieVal;
    }
    const secretValues = extractSecrets(session, secretNames);
    const startedAt = Date.now();
    const events = [];
    let status = 0;
    let error = null;
    try {
      const res = await fetch(url, {
        method: method.toUpperCase(),
        headers,
        signal: AbortSignal.timeout(parsed.timeoutMs),
      });
      status = res.status;
      const reader = res.body?.getReader?.();
      const decoder = new TextDecoder();
      let buf = '';
      if (reader) {
        while (events.length < maxEvents) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            const clean = scrubSecrets(line.replace(/\r$/, ''), secretValues);
            if (clean) events.push(clean);
            if (events.length >= maxEvents) break;
          }
        }
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
      }
      if (buf.trim() && events.length < maxEvents) {
        events.push(scrubSecrets(buf.trim(), secretValues));
      }
    } catch (err) {
      if (err?.name !== 'TimeoutError' && err?.name !== 'AbortError') {
        error = scrubSecrets(err?.message || String(err), secretValues);
      }
    }
    const durationMs = Date.now() - startedAt;
    const seq = ++session.seq;
    const saved = writeTrace(tracesDir, runDir, seq, parsed.saveName || `stream-${rawPath}`, {
      kind: 'stream',
      slot,
      ts: new Date().toISOString(),
      method: method.toUpperCase(),
      url: scrubSecrets(url, secretValues),
      status,
      durationMs,
      events,
      error,
    });
    saveSession(sessionPath, session);
    return {
      output: `stream ${status || 'ERR'} ${method.toUpperCase()} ${rawPath}: ${events.length} event(s) in ${durationMs}ms [trace: ${saved}]${events.length ? '\n' + events.slice(0, 10).join('\n') : ''}`,
    };
  }

  if (cmd === 'netlog') {
    const entries = readNetlog(netlogPath);
    const errorsOnly = hasFlag(rest, '--errors');
    const asJson = hasFlag(rest, '--json');
    const limitArg = rest.find((a) => /^\d+$/.test(a));
    const limit = limitArg ? Number(limitArg) : 30;
    let list = errorsOnly ? entries.filter((e) => !e.ok) : entries;
    list = list.slice(-limit);
    if (asJson) return { output: JSON.stringify(list, null, 2) };
    if (!list.length) return { output: '(empty netlog)' };
    return {
      output: list
        .map((e) => {
          const tag = e.injected ? ` [injected:${e.faultReason}]` : '';
          const preview = e.errorPreview ? ` — ${e.errorPreview}` : '';
          return `#${e.id} ${e.status || 'ERR'} ${e.method} ${e.url} ${e.durationMs}ms${tag}${preview}`;
        })
        .join('\n'),
    };
  }

  if (cmd === 'errors') {
    if (hasFlag(rest, '--clear')) {
      const entries = readNetlog(netlogPath);
      session.lastErrorCursor = entries.length;
      saveSession(sessionPath, session);
      return { output: 'error cursor cleared' };
    }
    const entries = readNetlog(netlogPath);
    const sinceLast = hasFlag(rest, '--since-last');
    const slice = sinceLast ? entries.slice(session.lastErrorCursor) : entries;
    if (sinceLast) {
      session.lastErrorCursor = entries.length;
      saveSession(sessionPath, session);
    }
    const failed = slice.filter((e) => !e.ok);
    if (!failed.length) return { output: '(no errors)' };
    return {
      output: failed
        .map((e) => {
          const tag = e.injected ? ` [injected:${e.faultReason}]` : '';
          return `#${e.id} ${e.status || 'ERR'} ${e.method} ${e.url}${tag} ${e.errorPreview || ''}`.trim();
        })
        .join('\n'),
    };
  }

  if (cmd === 'sync') {
    return { output: await handleSync(controlUrl, slot, rest) };
  }

  if (cmd === 'note') {
    const jsonVal = getArg(rest, '--json', '');
    let record;
    if (jsonVal) {
      record = JSON.parse(jsonVal);
    } else {
      const text = rest.join(' ').trim();
      if (!text) throw new Error('note requires text or --json <object>');
      record = { note: text };
    }
    const saved = appendFinding(runDir, record, { slot });
    return { output: `recorded finding ${saved.id} in ${path.join(runDir, 'findings.jsonl')}` };
  }

  if (cmd === 'batch') {
    const asJson = hasFlag(rest, '--json');
    const rawArg = rest.find((a) => !a.startsWith('--')) || '';
    const raw = rawArg || fs.readFileSync(0, 'utf8');
    let steps;
    try {
      const parsed = JSON.parse(raw);
      steps = Array.isArray(parsed) ? parsed : [];
    } catch {
      steps = raw
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
        .map((l) => l.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((t) => t.replace(/^["']|["']$/g, '')) || []);
    }
    const out = [];
    for (const step of steps) {
      const argv = Array.isArray(step)
        ? step
        : typeof step === 'string'
          ? step.split(/\s+/)
          : [step.cmd, ...(step.args || [])];
      const r = await runApiCommand(opts, argv);
      out.push({ argv, output: r.output });
    }
    return {
      output: asJson ? JSON.stringify(out, null, 2) : out.map((o) => o.output).join('\n'),
    };
  }

  throw new Error(`Unknown api drive command "${cmd}". Run "drive help" for usage.`);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Write the per-slot `<runDir>/slots/<slot>/drive` wrapper for an `api` target. */
export function writeApiDriveScript(slot, { runDir, origin, controlUrl = '', deadline = '', secrets = [] }) {
  const slotDir = path.join(runDir, 'slots', slot.id);
  const tracesDir = path.join(runDir, 'traces', slot.id);
  fs.mkdirSync(slotDir, { recursive: true });
  fs.mkdirSync(tracesDir, { recursive: true });

  const driverFile = path.resolve(new URL(import.meta.url).pathname);
  const args = [
    '--slot', slot.id,
    '--origin', origin,
    '--slot-dir', slotDir,
    '--traces-dir', tracesDir,
    '--run-dir', runDir,
  ];
  if (controlUrl) args.push('--control-url', controlUrl);
  if (deadline) args.push('--deadline', deadline);
  if (secrets.length) args.push('--secrets', secrets.join(','));

  const script = path.join(slotDir, 'drive');
  fs.writeFileSync(
    script,
    [
      '#!/bin/sh',
      `# Drives the ${slot.id} API slot (${origin}).`,
      `# Traces go to ${tracesDir}.`,
      `exec ${shellQuote(process.execPath)} ${shellQuote(driverFile)} ${args.map(shellQuote).join(' ')} -- "$@"`,
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  return { id: slot.id, script, slotDir, tracesDir, origin };
}

async function main() {
  const raw = process.argv.slice(2);
  const sep = raw.indexOf('--');
  const flagArgs = sep >= 0 ? raw.slice(0, sep) : raw;
  const cmdArgs = sep >= 0 ? raw.slice(sep + 1) : [];

  const opts = {
    slot: getArg(flagArgs, '--slot', 'api'),
    origin: getArg(flagArgs, '--origin', 'http://127.0.0.1:8080'),
    slotDir: getArg(flagArgs, '--slot-dir', process.cwd()),
    tracesDir: getArg(flagArgs, '--traces-dir', path.join(process.cwd(), 'traces')),
    runDir: getArg(flagArgs, '--run-dir', process.cwd()),
    controlUrl: getArg(flagArgs, '--control-url', ''),
    deadline: getArg(flagArgs, '--deadline', ''),
    secretNames: getArg(flagArgs, '--secrets', '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };

  try {
    const res = await runApiCommand(opts, cmdArgs);
    if (res?.output) console.log(res.output);
  } catch (err) {
    console.error(`[ptal api-driver] ${err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
