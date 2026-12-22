#!/usr/bin/env node
/**
 * Multi-origin PTAL test proxy & live fault-injection server.
 *
 * Spawns one isolated localhost origin per tester slot (so concurrent browser
 * agents never collide in localStorage/cookies) while proxying API paths to a
 * single real backend and serving the frontend from either:
 *   - a static bundle directory (`frontend: { mode: 'static', dir }`), OR
 *   - a live dev server (`frontend: { mode: 'proxy', url }`, e.g. Vite/Next/Expo).
 *
 * Control API (default :8100):
 *   GET  /_ptal/status
 *   GET  /_ptal/faults
 *   GET  /_ptal/faults?slot=<id>
 *        Per-slot view for screenshot sidecars. `activeFaultPreset` and
 *        `pendingFailNextRules` are null unless that slot is fault-injected.
 *   POST /_ptal/faults
 *        { "preset": "off"|"flaky"|"transient-503"|"write-500"|"rate-limit-429"|"offline"|"slow"|"hang"|"html-502"|"auth-401"|"custom" }
 *        { "action": "fail-next", "method": "POST", "path": "/api/orders", "outcome": "503"|"drop"|"hang"|"html-502"|"delay", "count": 1 }
 *        { "action": "clear-rules" }
 *   GET  /_ptal/sync
 *   POST /_ptal/sync/signal  { "slot": "user-a", "name": "invited" }
 *   POST /_ptal/sync/wait    { "slot": "user-b", "name": "invited", "timeoutMs": 30000 }
 *        Wait blocks until that name is signaled. Each event appends one JSON
 *        line to scenario.log. A second signal keeps the first slot.
 */

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { isControlApiPath } from './config.mjs';
import { MAX_SYNC_TIMEOUT_MS, createSyncHub, handleSyncHttp } from './sync.mjs';
import { isAllowedLocalOrigin, mulberry32, normalizeSeed, readBody, resolveContainedFile, safeJson } from './utils.mjs';

const MAX_CONTROL_BODY_BYTES = 1_048_576;
const MAX_PROXY_BODY_BYTES = 50 * 1_048_576;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

export const VALID_PRESETS = new Set([
  'off',
  'flaky',
  'transient-503',
  'write-500',
  'rate-limit-429',
  'offline',
  'slow',
  'hang',
  'html-502',
  'auth-401',
  'custom',
]);

export const DEFAULT_PROXY_OPTIONS = {
  apiPrefixes: ['/api/', '/v1/'],
  healthPaths: ['/healthz', '/health'],
  authPaths: ['/api/auth', '/v1/auth'],
  writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
  rewriteOriginPrefixes: [],
  bootstrapStorage: {},
  errorEnvelope: (status, code, message) => ({ error: { code, message } }),
};

const HTML_502_BODY = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>502 Bad Gateway</title></head>
<body>
<h1>502 Bad Gateway</h1>
<p>The upstream origin returned an invalid response (simulated by PTAL).</p>
</body>
</html>
`;

function normalizePrefixes(list, fallback) {
  return Array.isArray(list) && list.length > 0 ? list : fallback;
}

function matchesAnyPrefix(urlPath, prefixes) {
  return prefixes.some((p) => {
    if (!p) return false;
    if (urlPath === p) return true;
    const trimmed = p.endsWith('/') ? p.slice(0, -1) : p;
    return urlPath === trimmed || urlPath.startsWith(p);
  });
}

function isHealthPath(urlPath, healthPaths) {
  return healthPaths.some((p) => urlPath === p || urlPath.endsWith(p));
}

/** Same API-path check the slot proxy uses, so browser routes and the proxy agree. */
export function isProxyApiPath(urlPath, options = {}) {
  const apiPrefixes = normalizePrefixes(options.apiPrefixes, DEFAULT_PROXY_OPTIONS.apiPrefixes);
  const healthPaths = normalizePrefixes(options.healthPaths, DEFAULT_PROXY_OPTIONS.healthPaths);
  const rewriteOriginPrefixes = Array.isArray(options.rewriteOriginPrefixes)
    ? options.rewriteOriginPrefixes
    : DEFAULT_PROXY_OPTIONS.rewriteOriginPrefixes;
  return (
    isHealthPath(urlPath, healthPaths) ||
    matchesAnyPrefix(urlPath, apiPrefixes) ||
    matchesAnyPrefix(urlPath, rewriteOriginPrefixes)
  );
}

export function faultErrorBody(status, code, message, errorEnvelope = DEFAULT_PROXY_OPTIONS.errorEnvelope) {
  const fn = typeof errorEnvelope === 'function' ? errorEnvelope : DEFAULT_PROXY_OPTIONS.errorEnvelope;
  return JSON.stringify(fn(status, code, message));
}

/**
 * Turns a fault-engine decision into the HTTP result the proxy writes and the
 * browser route fulfills. `null` means the decision is not an injectable result.
 * Callers still log the decision before applying it.
 */
export function buildFaultHttpResult(decision, errorEnvelope = DEFAULT_PROXY_OPTIONS.errorEnvelope) {
  if (!decision) return null;
  if (decision.action === 'drop') return { action: 'drop', reason: decision.reason || 'drop' };
  if (decision.action === 'hang') return { action: 'hang', reason: decision.reason || 'hang' };
  if (decision.action === 'delay') {
    return { action: 'delay', delayMs: Number(decision.delayMs) || 0, reason: decision.reason || 'delay' };
  }
  if (decision.action === 'html') {
    return {
      action: 'html',
      status: decision.status || 502,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'X-PTAL-Fault': decision.reason,
      },
      body: decision.body || HTML_502_BODY,
    };
  }
  if (decision.action === 'status') {
    return {
      action: 'status',
      status: decision.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-PTAL-Fault': decision.reason,
        ...(decision.headers || {}),
      },
      body: faultErrorBody(
        decision.status,
        decision.code || 'internal',
        decision.message || 'Simulated error',
        errorEnvelope,
      ),
    };
  }
  return null;
}

function buildOutcomeDecision(rule) {
  const outcome = String(rule.outcome ?? rule.status ?? '503').trim().toLowerCase();
  const reason = rule.reason || `fail-next-${outcome}`;

  if (outcome === 'drop' || outcome === 'offline') {
    return { action: 'drop', reason };
  }
  if (outcome === 'hang') {
    return { action: 'hang', reason };
  }
  if (outcome === 'html-502' || outcome === 'html') {
    return {
      action: 'html',
      status: Number(rule.status) || 502,
      body: rule.body || HTML_502_BODY,
      reason,
    };
  }
  if (outcome === 'delay' || outcome === 'slow') {
    return {
      action: 'delay',
      delayMs: Number(rule.delayMs) || 2500,
      reason,
    };
  }
  const numeric = Number(outcome);
  if (Number.isInteger(numeric) && numeric >= 400 && numeric <= 599) {
    return {
      action: 'status',
      status: numeric,
      code:
        rule.code ||
        (numeric === 429
          ? 'rate_limited'
          : numeric === 401
            ? 'unauthorized'
            : numeric === 409
              ? 'conflict'
              : 'internal'),
      message: rule.message || `Simulated HTTP ${numeric} error.`,
      headers: numeric === 429 ? { 'Retry-After': '2' } : undefined,
      reason,
    };
  }
  throw new Error(
    `Invalid fail-next outcome "${rule.outcome}". Use an HTTP status (400-599), "drop", "hang", "html-502", or "delay".`,
  );
}

export function createFaultEngine(initialPreset = 'off', options = {}) {
  const faultsLogPath = typeof options === 'string' ? options : options.faultsLogPath || '';
  const apiPrefixes = normalizePrefixes(options.apiPrefixes, DEFAULT_PROXY_OPTIONS.apiPrefixes);
  const healthPaths = normalizePrefixes(options.healthPaths, DEFAULT_PROXY_OPTIONS.healthPaths);
  const authPaths = normalizePrefixes(options.authPaths, DEFAULT_PROXY_OPTIONS.authPaths);
  const writeMethods = new Set(
    (Array.isArray(options.writeMethods) ? options.writeMethods : DEFAULT_PROXY_OPTIONS.writeMethods).map((m) =>
      String(m).toUpperCase(),
    ),
  );

  let config = { preset: VALID_PRESETS.has(initialPreset) ? initialPreset : 'off' };
  let seed = normalizeSeed(typeof options === 'object' ? options.seed : null);
  let rng = mulberry32(seed);
  let requestSeq = 0;
  let injectedCount = 0;
  let passedCount = 0;
  let ruleIdSeq = 0;
  const recentFaults = [];
  const transientSeen = new Map(); // key -> expiresAtMs
  const pendingRules = [];

  function recordFault(entry) {
    injectedCount++;
    const line = { ts: new Date().toISOString(), seed, ...entry };
    recentFaults.push(line);
    if (recentFaults.length > 200) recentFaults.shift();
    if (faultsLogPath) {
      try {
        fs.appendFileSync(faultsLogPath, JSON.stringify(line) + '\n', 'utf8');
      } catch {
        // Best-effort audit log.
      }
    }
  }

  function addFailNextRule(rule) {
    const decision = buildOutcomeDecision(rule);
    const method = rule.method ? String(rule.method).toUpperCase() : '*';
    const matchPath = rule.path ? String(rule.path) : '*';
    let remaining = 1;
    if (rule.count !== undefined && rule.count !== null && rule.count !== '') {
      if (typeof rule.count === 'boolean') {
        throw new Error(`Invalid fail-next count "${rule.count}". Use a positive integer.`);
      }
      const parsed = Number(rule.count);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid fail-next count "${rule.count}". Use a positive integer.`);
      }
      remaining = parsed;
    }
    const entry = {
      id: ++ruleIdSeq,
      method,
      path: matchPath,
      outcome: String(rule.outcome ?? rule.status ?? '503'),
      remaining,
      decision,
    };
    pendingRules.push(entry);
    return {
      id: entry.id,
      method: entry.method,
      path: entry.path,
      outcome: entry.outcome,
      remaining: entry.remaining,
    };
  }

  function clearRules() {
    const cleared = pendingRules.length;
    pendingRules.length = 0;
    return cleared;
  }

  function setConfig(next) {
    if (next?.seed != null && next.seed !== '') {
      seed = normalizeSeed(next.seed);
      rng = mulberry32(seed);
      if (!next?.action && !next?.preset && !next?.mode) {
        return { ...config, seed };
      }
    }
    if (next?.action === 'fail-next') {
      const added = addFailNextRule(next);
      return { ...config, seed, addedRule: added, pendingRules: pendingRules.length };
    }
    if (next?.action === 'clear-rules' || next?.clearRules) {
      clearRules();
      if (!next?.preset && !next?.mode) {
        return { ...config, seed, pendingRules: 0 };
      }
    }
    const preset = next?.preset || (next?.mode === 'custom' ? 'custom' : null);
    if (!preset || !VALID_PRESETS.has(preset)) {
      throw new Error(`Invalid fault preset: ${preset}. Valid: ${[...VALID_PRESETS].join(', ')}`);
    }
    config = { ...next, preset };
    transientSeen.clear();
    return { ...config, seed };
  }

  function getStatus() {
    return {
      seed,
      config,
      injectedCount,
      passedCount,
      pendingRules: pendingRules.map((r) => ({
        id: r.id,
        method: r.method,
        path: r.path,
        outcome: r.outcome,
        remaining: r.remaining,
      })),
      recentFaults: recentFaults.slice(-40),
    };
  }

  function matchPendingRule(method, urlPath) {
    for (let i = 0; i < pendingRules.length; i++) {
      const rule = pendingRules[i];
      const methodMatch = rule.method === '*' || rule.method === method;
      const pathMatch =
        rule.path === '*' || urlPath === rule.path || urlPath.startsWith(rule.path);
      if (methodMatch && pathMatch) {
        rule.remaining--;
        if (rule.remaining <= 0) {
          pendingRules.splice(i, 1);
        }
        return { ...rule.decision };
      }
    }
    return null;
  }

  /**
   * Decides what fault (if any) to inject for a proxied API request.
   * Returns: null (pass through) or
   *   { action: 'status'|'html'|'drop'|'hang'|'delay', status?, code?, message?, body?, headers?, delayMs?, reason }
   */
  function evaluate(methodRaw, urlPath) {
    const method = String(methodRaw || 'GET').toUpperCase();

    if (isHealthPath(urlPath, healthPaths)) {
      if (config.preset === 'offline') {
        return { action: 'drop', reason: 'offline' };
      }
      passedCount++;
      return null;
    }

    // 1. Deterministic one-shot fail-next rules take priority over any preset.
    const ruleDecision = matchPendingRule(method, urlPath);
    if (ruleDecision) {
      requestSeq++;
      return ruleDecision;
    }

    requestSeq++;
    const p = config.preset;

    if (p === 'off') {
      passedCount++;
      return null;
    }

    if (p === 'offline') {
      return { action: 'drop', reason: 'offline' };
    }

    if (p === 'hang') {
      return { action: 'hang', reason: 'hang' };
    }

    if (p === 'slow') {
      return { action: 'delay', delayMs: Number(config.delayMs) || 2500, reason: 'slow' };
    }

    if (p === 'html-502') {
      return {
        action: 'html',
        status: 502,
        body: HTML_502_BODY,
        reason: 'html-502',
      };
    }

    if (p === 'auth-401') {
      if (matchesAnyPrefix(urlPath, authPaths)) {
        passedCount++;
        return null;
      }
      return {
        action: 'status',
        status: 401,
        code: 'unauthorized',
        message: 'Session expired. Please sign in again.',
        reason: 'auth-401',
      };
    }

    if (p === 'write-500') {
      if (writeMethods.has(method) && !matchesAnyPrefix(urlPath, authPaths)) {
        return {
          action: 'status',
          status: 500,
          code: 'internal',
          message: 'Simulated server error while saving.',
          reason: 'write-500',
        };
      }
      passedCount++;
      return null;
    }

    if (p === 'rate-limit-429') {
      if (!matchesAnyPrefix(urlPath, authPaths) && requestSeq % 5 !== 0) {
        return {
          action: 'status',
          status: 429,
          code: 'rate_limited',
          message: 'Too many requests. Please wait a moment and try again.',
          headers: { 'Retry-After': '2' },
          reason: 'rate-limit-429',
        };
      }
      passedCount++;
      return null;
    }

    if (p === 'transient-503') {
      if ((method === 'GET' || method === 'PUT') && matchesAnyPrefix(urlPath, apiPrefixes)) {
        const now = Date.now();
        const key = `${method}:${urlPath.split('?')[0]}`;
        const exp = transientSeen.get(key) || 0;
        if (now > exp) {
          transientSeen.set(key, now + 15_000);
          return {
            action: 'status',
            status: 503,
            code: 'service_unavailable',
            message: 'Service temporarily unavailable.',
            reason: 'transient-503-first-attempt',
          };
        }
      }
      passedCount++;
      return null;
    }

    if (p === 'flaky') {
      if (matchesAnyPrefix(urlPath, authPaths)) {
        if (requestSeq % 3 === 1) {
          return {
            action: 'status',
            status: 503,
            code: 'service_unavailable',
            message: 'Temporary sign-in outage.',
            reason: 'flaky-auth-503',
          };
        }
        passedCount++;
        return null;
      }
      const bucket = requestSeq % 11;
      if (bucket === 2) {
        return {
          action: 'status',
          status: 503,
          code: 'service_unavailable',
          message: 'Temporary upstream outage.',
          reason: 'flaky-503',
        };
      }
      if (bucket === 5) {
        return {
          action: 'status',
          status: 500,
          code: 'internal',
          message: 'Unexpected server error.',
          reason: 'flaky-500',
        };
      }
      if (bucket === 7) {
        return {
          action: 'status',
          status: 429,
          code: 'rate_limited',
          message: 'Too many requests. Please try again shortly.',
          headers: { 'Retry-After': '2' },
          reason: 'flaky-429',
        };
      }
      if (bucket === 9) {
        return { action: 'drop', reason: 'flaky-connection-reset' };
      }
      if (bucket === 4) {
        return { action: 'delay', delayMs: 1600, reason: 'flaky-latency-spike' };
      }
      passedCount++;
      return null;
    }

    if (p === 'custom') {
      const methods =
        Array.isArray(config.methods) && config.methods.length > 0
          ? config.methods.map((m) => String(m).toUpperCase())
          : null;
      if (methods && !methods.includes(method)) {
        passedCount++;
        return null;
      }
      if (config.pathPrefix && !urlPath.startsWith(config.pathPrefix)) {
        passedCount++;
        return null;
      }
      const rate = typeof config.rate === 'number' ? config.rate : 1.0;
      if (rate < 1 && rng() > rate) {
        passedCount++;
        return null;
      }
      if (config.hang) {
        return { action: 'hang', reason: 'custom-hang' };
      }
      if (config.drop) {
        return { action: 'drop', reason: 'custom-drop' };
      }
      if (config.html) {
        return {
          action: 'html',
          status: Number(config.status) || 502,
          body: typeof config.html === 'string' ? config.html : HTML_502_BODY,
          reason: 'custom-html',
        };
      }
      if (config.status && Number(config.status) >= 400) {
        const st = Number(config.status);
        return {
          action: 'status',
          status: st,
          code: config.code || (st === 429 ? 'rate_limited' : st === 401 ? 'unauthorized' : 'internal'),
          message: config.message || `Simulated HTTP ${st} error.`,
          headers: st === 429 ? { 'Retry-After': '2' } : undefined,
          reason: `custom-${st}`,
        };
      }
      if (config.delayMs && Number(config.delayMs) > 0) {
        return { action: 'delay', delayMs: Number(config.delayMs), reason: 'custom-delay' };
      }
    }

    passedCount++;
    return null;
  }

  return { setConfig, addFailNextRule, clearRules, getStatus, evaluate, recordFault };
}

function interpolateTemplate(value, ctx) {
  if (typeof value === 'string') {
    return value
      .replace(/\{\{slot\.origin\}\}/g, ctx.origin)
      .replace(/\{\{slot\.id\}\}/g, ctx.slot.id ?? '')
      .replace(/\{\{slot\.email\}\}/g, ctx.slot.email ?? '')
      .replace(/\{\{slot\.role\}\}/g, ctx.slot.role ?? '')
      .replace(/\{\{runId\}\}/g, ctx.runId ?? '');
  }
  if (Array.isArray(value)) {
    return value.map((v) => interpolateTemplate(v, ctx));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateTemplate(v, ctx);
    }
    return out;
  }
  return value;
}

function resolveBootstrapStorage(bootstrapStorage, slot, origin, runId) {
  if (!bootstrapStorage) return {};
  const raw =
    typeof bootstrapStorage === 'function'
      ? bootstrapStorage(slot, { origin, runId })
      : interpolateTemplate(bootstrapStorage, { slot, origin, runId });
  if (!raw || typeof raw !== 'object') return {};
  const resolved = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    resolved[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return resolved;
}

export function buildInjectedHtml(rawHtml, { slot, origin, runId = '', bootstrapStorage = {} }) {
  const meta = {
    id: slot.id,
    email: slot.email || '',
    role: slot.role || '',
    seeded: Boolean(slot.seeded),
    faultInjected: Boolean(slot.faultInjected),
    runId,
  };
  const storageEntries = resolveBootstrapStorage(bootstrapStorage, slot, origin, runId);
  const snippet = `<script>(function(){try{var rk='ptal.runId',rid=${safeJson(
    runId,
  )};if(rid&&window.localStorage.getItem(rk)!==rid){window.localStorage.clear();window.localStorage.setItem(rk,rid);}var seed=${safeJson(
    storageEntries,
  )};Object.keys(seed).forEach(function(k){if(!window.localStorage.getItem(k)){window.localStorage.setItem(k,seed[k]);}});window.__PTAL_SLOT__=${safeJson(
    meta,
  )};}catch(e){}})();</script>`;

  if (/<head(\s[^>]*)?>/i.test(rawHtml)) {
    return rawHtml.replace(/<head(\s[^>]*)?>/i, (m) => `${m}\n  ${snippet}`);
  }
  return `${snippet}\n${rawHtml}`;
}

function readRequestBody(req, maxBytes = MAX_CONTROL_BODY_BYTES) {
  return readBody(req, maxBytes);
}

function forwardUpstreamRequest(
  targetUrl,
  req,
  res,
  body,
  { extraHeaders = {}, shouldBuffer = () => false, onHeaders = null, transform = null } = {},
) {
  const upstream = new URL(targetUrl);
  const transport = upstream.protocol === 'https:' ? https : http;
  const headers = { ...req.headers, ...extraHeaders, host: upstream.host };
  delete headers['content-length'];
  delete headers['transfer-encoding'];
  if (body.length > 0) {
    headers['content-length'] = String(body.length);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };
    const proxyReq = transport.request(
      {
        hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
        path: req.url || '/',
        method: req.method,
        headers,
      },
      (proxyRes) => {
        const outHeaders = { ...proxyRes.headers };
        if (onHeaders) onHeaders(proxyRes, outHeaders);
        const statusCode = proxyRes.statusCode || 502;
        const ct = String(outHeaders['content-type'] || '').toLowerCase();
        const isSse = ct.includes('text/event-stream');

        if (!isSse && shouldBuffer(proxyRes, outHeaders)) {
          const chunks = [];
          proxyRes.on('data', (c) => chunks.push(c));
          proxyRes.on('error', (err) => {
            if (!res.headersSent) finish(err);
            else {
              res.destroy();
              finish();
            }
          });
          proxyRes.on('end', () => {
            if (res.destroyed || res.writableEnded) {
              finish();
              return;
            }
            let outBuf = Buffer.concat(chunks);
            let finalHeaders = outHeaders;
            if (transform) {
              const transformed = transform(proxyRes, outBuf, outHeaders);
              if (transformed) {
                outBuf = transformed.body;
                finalHeaders = transformed.headers;
              }
            }
            res.writeHead(statusCode, finalHeaders);
            res.end(outBuf);
            finish();
          });
          return;
        }

        res.writeHead(statusCode, outHeaders);
        if (isSse && typeof res.flushHeaders === 'function') {
          res.flushHeaders();
        }
        const onClientClose = () => {
          if (!res.writableEnded) {
            proxyReq.destroy();
            proxyRes.destroy();
          }
          finish();
        };
        res.once('close', onClientClose);
        res.once('finish', () => finish());
        proxyRes.on('error', () => {
          if (!res.writableEnded) res.destroy();
          finish();
        });
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        finish(err);
      } else {
        if (!res.writableEnded) res.destroy();
        finish();
      }
    });
    if (body.length > 0) proxyReq.write(body);
    proxyReq.end();
  });
}

export function createSlotServer({
  slot,
  backendUrl = '',
  frontend,
  apiPrefixes = DEFAULT_PROXY_OPTIONS.apiPrefixes,
  healthPaths = DEFAULT_PROXY_OPTIONS.healthPaths,
  rewriteOriginPrefixes = DEFAULT_PROXY_OPTIONS.rewriteOriginPrefixes,
  bootstrapStorage = DEFAULT_PROXY_OPTIONS.bootstrapStorage,
  errorEnvelope = DEFAULT_PROXY_OPTIONS.errorEnvelope,
  faultEngine = null,
  runId = '',
  hangingSockets = new Set(),
}) {
  const normalizedFrontend =
    !frontend || frontend.mode === 'none'
      ? { mode: 'none' }
      : frontend;
  const isStatic = normalizedFrontend.mode === 'static';
  const absStaticDir = isStatic ? path.resolve(normalizedFrontend.dir) : '';
  const staticIndexHtml = isStatic
    ? fs.readFileSync(path.join(absStaticDir, 'index.html'), 'utf8')
    : '';
  const getSlotOrigin = (req) => {
    if (req?.headers?.host) return `http://${req.headers.host}`;
    return `http://127.0.0.1:${slot.port}`;
  };
  const backendOrigin = backendUrl ? new URL(backendUrl).origin : '';

  const isApiPath = (urlPath) =>
    normalizedFrontend.mode === 'none'
      ? true
      : isProxyApiPath(urlPath, { apiPrefixes, healthPaths, rewriteOriginPrefixes });

  const buildErrorPayload = (status, code, message) => faultErrorBody(status, code, message, errorEnvelope);

  return http.createServer(async (req, res) => {
    try {
    const reqUrl = req.url || '/';
    const urlPath = reqUrl.split('?')[0];

    if (backendUrl && isApiPath(urlPath)) {
      let delayedReason = '';
      if (slot.faultInjected && faultEngine) {
        const decision = faultEngine.evaluate(req.method || 'GET', urlPath);
        if (decision) {
          faultEngine.recordFault({
            slot: slot.id,
            method: req.method,
            path: urlPath,
            action: decision.action,
            status: decision.status || 0,
            delayMs: decision.delayMs || 0,
            reason: decision.reason,
          });
          const faultHttp = buildFaultHttpResult(decision, errorEnvelope);
          if (faultHttp?.action === 'drop') {
            req.socket.destroy();
            return;
          }
          if (faultHttp?.action === 'hang') {
            hangingSockets.add(req.socket);
            req.socket.once('close', () => hangingSockets.delete(req.socket));
            return;
          }
          if (faultHttp?.action === 'html' || faultHttp?.action === 'status') {
            res.writeHead(faultHttp.status, faultHttp.headers);
            res.end(faultHttp.body ?? '');
            return;
          }
          if (faultHttp?.action === 'delay') {
            delayedReason = faultHttp.reason;
            await new Promise((r) => setTimeout(r, faultHttp.delayMs));
          }
        }
      }

      let body;
      try {
        body = await readRequestBody(req, MAX_PROXY_BODY_BYTES);
      } catch (err) {
        const status = err?.statusCode === 413 ? 413 : 400;
        res.writeHead(status, status === 413 ? { Connection: 'close' } : undefined);
        res.end();
        return;
      }

      try {
        const canRewriteJson = rewriteOriginPrefixes.length > 0 && Boolean(backendOrigin);
        await forwardUpstreamRequest(backendUrl, req, res, body, {
          extraHeaders: canRewriteJson ? { 'accept-encoding': 'identity' } : {},
          onHeaders: (_proxyRes, outHeaders) => {
            if (delayedReason) {
              outHeaders['x-ptal-fault'] = delayedReason;
            }
          },
          shouldBuffer: (_proxyRes, outHeaders) => {
            if (!canRewriteJson) return false;
            const ct = String(outHeaders['content-type'] || '').toLowerCase();
            return ct.includes('application/json');
          },
          transform: (_proxyRes, outBuf, outHeaders) => {
            if (outBuf.length === 0) return { body: outBuf, headers: outHeaders };
            let str = outBuf.toString('utf8');
            let changed = false;
            for (const prefix of rewriteOriginPrefixes) {
              const from = `${backendOrigin}${prefix}`;
              if (str.includes(from)) {
                str = str.split(from).join(`${getSlotOrigin(req)}${prefix}`);
                changed = true;
              }
            }
            if (changed) {
              const rewritten = Buffer.from(str, 'utf8');
              outHeaders['content-length'] = String(rewritten.length);
              delete outHeaders['transfer-encoding'];
              return { body: rewritten, headers: outHeaders };
            }
            return { body: outBuf, headers: outHeaders };
          },
        });
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(buildErrorPayload(502, 'upstream_error', `Upstream error: ${err.message}`));
        }
      }
      return;
    }

    // API-only proxy mode (no frontend configured)
    if (normalizedFrontend.mode === 'none') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(buildErrorPayload(404, 'not_found', 'No backend configured for this proxy slot'));
      return;
    }

    // Frontend: live dev server proxy mode (Vite, Next.js, Expo Web, etc.)
    if (normalizedFrontend.mode === 'proxy') {
      let body;
      try {
        body = await readRequestBody(req, MAX_PROXY_BODY_BYTES);
      } catch (err) {
        const status = err?.statusCode === 413 ? 413 : 400;
        res.writeHead(status, status === 413 ? { Connection: 'close' } : undefined);
        res.end();
        return;
      }
      try {
        await forwardUpstreamRequest(normalizedFrontend.url, req, res, body, {
          extraHeaders: { 'accept-encoding': 'identity' },
          shouldBuffer: (_proxyRes, outHeaders) => {
            const ct = String(outHeaders['content-type'] || '').toLowerCase();
            return ct.includes('text/html');
          },
          transform: (_proxyRes, outBuf, outHeaders) => {
            if (outBuf.length === 0) return { body: outBuf, headers: outHeaders };
            const injected = buildInjectedHtml(outBuf.toString('utf8'), {
              slot,
              origin: getSlotOrigin(req),
              runId,
              bootstrapStorage,
            });
            const rewritten = Buffer.from(injected, 'utf8');
            outHeaders['content-length'] = String(rewritten.length);
            delete outHeaders['transfer-encoding'];
            outHeaders['cache-control'] = 'no-store';
            return { body: rewritten, headers: outHeaders };
          },
        });
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`Frontend proxy error (${normalizedFrontend.url}): ${err.message}`);
        }
      }
      return;
    }

    // Frontend: static bundle + SPA fallback
    let cleanRel = '';
    try {
      cleanRel = decodeURIComponent(urlPath).replace(/^\/+/, '');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('bad path');
      return;
    }
    const candidate = resolveContainedFile(absStaticDir, cleanRel);
    if (candidate) {
      const ext = path.extname(candidate).toLowerCase();
      if (ext === '.html') {
        const html = buildInjectedHtml(fs.readFileSync(candidate, 'utf8'), {
          slot,
          origin: getSlotOrigin(req),
          runId,
          bootstrapStorage,
        });
        res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'], 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'public, max-age=3600',
      });
      fs.createReadStream(candidate).pipe(res);
      return;
    }

    const injectedHtml = buildInjectedHtml(staticIndexHtml, {
      slot,
      origin: getSlotOrigin(req),
      runId,
      bootstrapStorage,
    });
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(injectedHtml);
    } catch (err) {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Proxy internal error: ${err?.message || 'unknown'}`);
      }
    }
  });
}

/**
 * Fault metadata for one slot, as recorded on screenshot sidecars.
 * Normal slots always get nulls so a shared preset is not attributed to them.
 * Fault-injected slots get the live preset and any still-pending fail-next rules.
 */
export function describeSlotFaults(slot, faultStatus) {
  const id = slot?.id ?? null;
  if (!slot?.faultInjected) {
    return {
      slot: id,
      faultInjected: false,
      activeFaultPreset: null,
      pendingFailNextRules: null,
    };
  }
  const rules = Array.isArray(faultStatus?.pendingRules) ? faultStatus.pendingRules : [];
  return {
    slot: id,
    faultInjected: true,
    activeFaultPreset: faultStatus?.config?.preset ?? null,
    pendingFailNextRules: rules.map((rule) => ({
      id: rule?.id ?? null,
      method: rule?.method ?? '*',
      path: rule?.path ?? '*',
      outcome: rule?.outcome ?? null,
      remaining: rule?.remaining ?? null,
    })),
  };
}

export function createControlServer({
  slots,
  backendUrl = '',
  backendHealthPath = '/healthz',
  faultEngine,
  errorEnvelope = DEFAULT_PROXY_OPTIONS.errorEnvelope,
  scenarioLogPath = '',
  runDir = '',
  allowAnySyncSlot = false,
}) {
  const syncHub = createSyncHub({
    scenarioLogPath,
    slots: allowAnySyncSlot ? null : (slots || []).map((slot) => slot?.id).filter(Boolean),
  });
  const server = http.createServer(async (req, res) => {
    const sendJson = (status, data, extraHeaders = {}) => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
        res.end(JSON.stringify(data, null, 2));
      } catch {
        // The client disconnected during a sync wait.
      }
    };
    try {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(400, { ok: false, error: 'bad request url' });
      return;
    }
    const urlPath = url.pathname;
    if (req.method === 'POST' && !isAllowedLocalOrigin(req, server.address()?.port)) {
      sendJson(403, { ok: false, error: 'forbidden origin' });
      return;
    }

    if (req.method === 'GET' && isControlApiPath(urlPath, 'status')) {
      let backendHealthy = !backendUrl;
      if (backendUrl) {
        try {
          const r = await fetch(`${backendUrl.replace(/\/+$/, '')}${backendHealthPath}`);
          backendHealthy = r.ok;
        } catch {
          backendHealthy = false;
        }
      }
      sendJson(200, {
        ok: true,
        pid: process.pid,
        runDir: runDir || null,
        backendUrl,
        backendHealthy,
        slots: slots.map((s) => ({
          id: s.id,
          url: s.url || (s.port ? `http://127.0.0.1:${s.port}` : null),
          email: s.email || '',
          role: s.role || '',
          seeded: Boolean(s.seeded),
          faultInjected: Boolean(s.faultInjected),
          journey: s.journey || '',
        })),
        faults: faultEngine.getStatus(),
      });
      return;
    }

    if (req.method === 'GET' && isControlApiPath(urlPath, 'faults')) {
      if (url.searchParams.has('slot')) {
        const slotId = url.searchParams.get('slot');
        const slot = slots.find((s) => s.id === slotId);
        sendJson(
          200,
          slot
            ? describeSlotFaults(slot, faultEngine.getStatus())
            : {
                slot: slotId,
                faultInjected: false,
                activeFaultPreset: null,
                pendingFailNextRules: null,
              },
        );
        return;
      }
      sendJson(200, faultEngine.getStatus());
      return;
    }

    if (req.method === 'POST' && isControlApiPath(urlPath, 'faults/evaluate')) {
      try {
        const raw = (await readRequestBody(req)).toString('utf8');
        const body = raw ? JSON.parse(raw) : {};
        const slot = slots.find((s) => s.id === body.slot);
        if (!slot?.faultInjected) {
          sendJson(200, { apply: false });
          return;
        }
        const method = body.method || 'GET';
        const requestPath = body.path || '/';
        const decision = faultEngine.evaluate(method, requestPath);
        if (!decision) {
          sendJson(200, { apply: false });
          return;
        }
        faultEngine.recordFault({
          slot: slot.id,
          method,
          path: requestPath,
          action: decision.action,
          status: decision.status || 0,
          delayMs: decision.delayMs || 0,
          reason: decision.reason,
        });
        const faultHttp = buildFaultHttpResult(decision, errorEnvelope);
        if (!faultHttp) {
          sendJson(200, { apply: false });
          return;
        }
        sendJson(200, { apply: true, ...faultHttp });
      } catch (err) {
        const status = err?.statusCode === 413 ? 413 : 400;
        sendJson(status, { ok: false, error: err.message }, status === 413 ? { Connection: 'close' } : {});
      }
      return;
    }

    if (req.method === 'POST' && isControlApiPath(urlPath, 'faults')) {
      try {
        const raw = (await readRequestBody(req)).toString('utf8');
        const body = raw ? JSON.parse(raw) : {};
        const next = faultEngine.setConfig(body);
        sendJson(200, { ok: true, config: next, faults: faultEngine.getStatus() });
      } catch (err) {
        const status = err?.statusCode === 413 ? 413 : 400;
        sendJson(status, { ok: false, error: err.message }, status === 413 ? { Connection: 'close' } : {});
      }
      return;
    }

    if (await handleSyncHttp({ req, res, urlPath, hub: syncHub, sendJson, readBody: readRequestBody })) {
      return;
    }

    sendJson(404, {
      error: 'Not found. Use GET /_ptal/status, GET /_ptal/faults, POST /_ptal/faults, GET /_ptal/sync, POST /_ptal/sync/signal, or POST /_ptal/sync/wait.',
    });
    } catch (err) {
      sendJson(500, { ok: false, error: err?.message || 'internal error' });
    }
  });
  const syncTimeout = MAX_SYNC_TIMEOUT_MS + 30_000;
  server.requestTimeout = syncTimeout;
  server.headersTimeout = syncTimeout;
  server.timeout = 0;
  server.shutdownSync = () => syncHub.close();
  return server;
}

function closeListening(servers) {
  for (const server of servers) server.shutdownSync?.();
  return Promise.resolve().then(() => Promise.all(servers.map((server) => new Promise((resolve) => {
    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      resolve();
    }, 500);
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
  }))));
}

export async function startProxyCluster({
  slots,
  backendUrl = '',
  backendHealthPath = '/healthz',
  frontend,
  controlPort = 8100,
  faultPreset = 'off',
  faultSeed = null,
  faultsLogPath = '',
  runId = '',
  runDir = '',
  scenarioLogPath = '',
  allowAnySyncSlot = false,
  apiPrefixes = DEFAULT_PROXY_OPTIONS.apiPrefixes,
  healthPaths = DEFAULT_PROXY_OPTIONS.healthPaths,
  authPaths = DEFAULT_PROXY_OPTIONS.authPaths,
  writeMethods = DEFAULT_PROXY_OPTIONS.writeMethods,
  rewriteOriginPrefixes = DEFAULT_PROXY_OPTIONS.rewriteOriginPrefixes,
  bootstrapStorage = DEFAULT_PROXY_OPTIONS.bootstrapStorage,
  errorEnvelope = DEFAULT_PROXY_OPTIONS.errorEnvelope,
}) {
  const effectiveFrontend = !frontend || frontend.mode === 'none' ? { mode: 'none' } : frontend;
  if (effectiveFrontend.mode === 'none') {
    if (!backendUrl) {
      throw new Error('startProxyCluster with no frontend requires backendUrl');
    }
  } else if (effectiveFrontend.mode === 'static') {
    const indexHtmlPath = path.join(path.resolve(effectiveFrontend.dir), 'index.html');
    if (!fs.existsSync(indexHtmlPath)) {
      throw new Error(`Static frontend index.html not found at ${indexHtmlPath}`);
    }
  } else if (effectiveFrontend.mode === 'proxy') {
    if (!effectiveFrontend.url) throw new Error('frontend.mode "proxy" requires frontend.url');
  } else {
    throw new Error(`Unsupported frontend.mode "${effectiveFrontend.mode}". Use "static", "proxy", or "none".`);
  }

  const faultEngine = createFaultEngine(faultPreset, {
    faultsLogPath,
    seed: faultSeed,
    apiPrefixes,
    healthPaths,
    authPaths,
    writeMethods,
  });

  const hangingSockets = new Set();
  const servers = [];
  const listen = (srv, port) =>
    new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => resolve(srv));
    });

  const ctrl = createControlServer({
    slots,
    backendUrl,
    backendHealthPath,
    faultEngine,
    errorEnvelope,
    scenarioLogPath,
    runDir,
    allowAnySyncSlot,
  });
  await listen(ctrl, controlPort);
  const actualControlPort = ctrl.address().port;
  servers.push(ctrl);

  const boundSlots = [];
  for (const slot of slots) {
    const srv = createSlotServer({
      slot,
      backendUrl,
      frontend: effectiveFrontend,
      apiPrefixes,
      healthPaths,
      rewriteOriginPrefixes,
      bootstrapStorage,
      errorEnvelope,
      faultEngine,
      runId,
      hangingSockets,
    });
    await listen(srv, slot.port);
    const actualPort = srv.address().port;
    boundSlots.push({ ...slot, port: actualPort, url: `http://127.0.0.1:${actualPort}` });
    servers.push(srv);
  }

  return {
    controlPort: actualControlPort,
    controlUrl: `http://127.0.0.1:${actualControlPort}`,
    slots: boundSlots,
    faultEngine,
    close: async () => {
      for (const sock of hangingSockets) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      hangingSockets.clear();
      await closeListening(servers);
    },
  };
}

function listenLocal(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

/**
 * Fault control for direct mode: the same presets, fail-next rules, faults.jsonl
 * ledger, and per-slot status as the proxy, without slot origins. Browser
 * drivers apply decisions through Playwright page.route.
 */
export async function startDirectFaultControl({
  slots,
  controlPort = 8100,
  faultPreset = 'off',
  faultSeed = null,
  faultsLogPath = '',
  runDir = '',
  scenarioLogPath = '',
  allowAnySyncSlot = false,
  targetUrl = '',
  apiPrefixes = DEFAULT_PROXY_OPTIONS.apiPrefixes,
  healthPaths = DEFAULT_PROXY_OPTIONS.healthPaths,
  authPaths = DEFAULT_PROXY_OPTIONS.authPaths,
  writeMethods = DEFAULT_PROXY_OPTIONS.writeMethods,
  errorEnvelope = DEFAULT_PROXY_OPTIONS.errorEnvelope,
}) {
  const faultEngine = createFaultEngine(faultPreset, {
    faultsLogPath,
    seed: faultSeed,
    apiPrefixes,
    healthPaths,
    authPaths,
    writeMethods,
  });
  const ctrl = createControlServer({
    slots: slots.map((slot) => ({ ...slot, url: slot.url || targetUrl })),
    backendUrl: '',
    faultEngine,
    errorEnvelope,
    scenarioLogPath,
    runDir,
    allowAnySyncSlot,
  });
  await listenLocal(ctrl, controlPort);
  const actualControlPort = ctrl.address().port;
  return {
    controlPort: actualControlPort,
    controlUrl: `http://127.0.0.1:${actualControlPort}`,
    faultEngine,
    close: () => closeListening([ctrl]),
  };
}

// Standalone daemon invocation (spawned by harness.mjs)
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const configPath = process.argv[2];
  if (!configPath) {
    console.error('Usage: node src/proxy.mjs <proxy-config.json>');
    process.exit(2);
  }
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (cfg.configPath && fs.existsSync(cfg.configPath)) {
    const mod = await import(pathToFileURL(cfg.configPath).href);
    const raw = mod.default ?? mod.config ?? mod;
    if (typeof raw?.proxy?.errorEnvelope === 'function') {
      cfg.errorEnvelope = raw.proxy.errorEnvelope;
    }
    if (typeof raw?.proxy?.bootstrapStorage === 'function') {
      cfg.bootstrapStorage = raw.proxy.bootstrapStorage;
    }
  }
  const directFaults = cfg.mode === 'direct-faults';
  const cluster = directFaults ? await startDirectFaultControl(cfg) : await startProxyCluster(cfg);
  if (directFaults) {
    console.log(`PTAL direct fault control listening: ${cluster.controlUrl}`);
  } else {
    console.log(
      `PTAL proxy cluster listening: control=${cluster.controlUrl}, slots=${cluster.slots
        .map((s) => `${s.id}:${s.port}`)
        .join(', ')} -> backend=${cfg.backendUrl || '(none)'}, frontend=${
        cfg.frontend ? `${cfg.frontend.mode}:${cfg.frontend.dir || cfg.frontend.url || ''}` : 'none'
      }`,
    );
  }
  const shutdown = async () => {
    await cluster.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
