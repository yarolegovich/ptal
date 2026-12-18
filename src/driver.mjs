#!/usr/bin/env node
/**
 * Isolated headless browser driver for one PTAL slot, driven over HTTP.
 *
 * harness.mjs starts one driver per slot and writes that slot's token-scoped
 * command script (`<run>/slots/<slot>/drive`). Each agent only gets its own
 * script and token, preventing cross-slot interference. Network responses and
 * console errors are kept in memory and written into shot `.meta.json` sidecars;
 * with `--run-dir`, `drive note` appends candidate findings to `findings.jsonl`.
 *
 *   node src/driver.mjs serve --slot <id> --origin <url> --port <n> --token <t> \
 *     --shots <dir> [--viewport iphone-15] [--locale en-US] [--color-scheme light] \
 *     [--control-url http://127.0.0.1:8100] [--storage-state <file>] [--no-auto-audit] \
 *     [--fault-injected --fault-match <file>] [--max-shots <n>] [--deadline <iso>]
 *   node src/driver.mjs send --port <n> --token <t> -- <command> [args]
 *
 * Commands:
 *   open <path>                        navigate; silently refreshes @N refs for the new layer
 *   inspect [--json]                   list visible active-layer interactive elements (@1, @2, ...)
 *   text [maxChars]                    visible active-layer text of the page
 *   click <@ref|text> [--exact] [--role <r>] [--nth n]
 *   click --testid <id> | --css <sel>
 *   double-click <@ref|text> [--gap-ms n]
 *   click-then <@ref|text> [--after-ms n] <@ref|text>
 *   fill <@ref|label|ph> <value>       or  fill --testid <id> <value> | fill --css <sel> <value>
 *   press <key>                        e.g. press Enter
 *   scroll [dy]                        scroll active scroll container or page (default 600)
 *   back | reload                      navigate and silently refresh @N refs
 *   wait <ms> | wait --text <text> | wait --gone <text> | wait --idle
 *   inject-css <file> [--finding DF-0001]
 *                                      Inject a CSS file into the live page.
 *   patch [--css <file>] [--dom <file>] [--finding DF-0001]
 *   patch <file.css|file.json> | patch (stdin JSON) | patch --clear
 *                                      Apply a CSS and/or DOM change. --clear reloads without it.
 *                                      --dom JSON is an array of operations (or { "css", "dom": [...] }):
 *                                        [{ "selector": "h1", "text": "Settings" },
 *                                         { "selector": ".row", "style": { "opacity": "0.4" }, "hidden": false }]
 *                                      Allowed op keys: selector, text, attributes, style, hidden.
 *                                      The patch stays applied across open, back, reload, and viewport
 *                                      changes, so a later shot can show a regression on another screen
 *                                      or viewport.
 *   viewport <preset|WxH>              Resize the live page. The next shot records that viewport.
 *   mockup <html> [--css <file>] --finding DF-0001 [--shot <name>]
 *                                      Render an HTML/CSS mockup, screenshot it, and restore the page.
 *   shot <name> [--full] [--finding DF-0001]
 *                                      save <name>.png + <name>.meta.json sidecar with layout audit.
 *                                      Records prevShot and transition (the last open/click/fill/
 *                                      press/scroll/back/reload since the previous shot — not inspect or wait).
 *                                      activeFaultPreset and pendingFailNextRules are set only
 *                                      for fault-injected slots; both are null on normal slots.
 *                                      alerts and visibleText are recorded for screenshot dedup.
 *                                      A successful write stores a capped JSON body on recentNetwork.json.
 *                                      Refuses when --max-shots is already used or --deadline has passed.
 *                                      With a patch applied, capture is "after" and the sidecar keeps the
 *                                      same route, viewport, slot, locale, and color scheme as a before shot.
 *                                      After shots and mockups do not advance the navigation chain.
 *   audit                              run DOM layout & chaos invariants audit on current view
 *   netlog [limit] [--errors] [--json] inspect recent HTTP requests (includes X-PTAL-Fault flag)
 *   errors [--all|--since-last|--clear] console/page/network errors (non-draining with --all)
 *   eval <js>                          evaluate an expression in the page
 *   where                              current URL and title
 *   note <text> | note --json <obj>    append one finding note (plain prose or JSON object).
 *   sync signal <name>                 publish <name> on the control server (an invite uses invited)
 *   sync wait <name> [--timeout <ms>]  block until <name> is signaled (default 30000, max 120000).
 *                                      Returns immediately when the signal is already recorded.
 *                                      Both append a JSON line to <runDir>/scenario.log.
 *   batch [json] [--json]              run commands in one round trip (JSON argv, or stdin JSON/lines)
 *
 * @N refs refresh after open/back/reload and any click that changes the URL.
 * A stale @N prints the current inspect list instead of only an error.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { assertScreenshotAllowed } from './budget.mjs';
import { FindingValidationError, appendFinding, parseFindingJson } from './findings.mjs';
import { createNavigationTracker } from './graph.mjs';
import { isProxyApiPath } from './proxy.mjs';
import { parseSyncTimeout } from './sync.mjs';

const NON_API_RESOURCE_TYPES = new Set([
  'document',
  'stylesheet',
  'image',
  'media',
  'font',
  'script',
  'texttrack',
  'manifest',
]);

const ACTION_TIMEOUT_MS = 10_000;
const MAX_WAIT_MS = 15_000;
const MAX_TEXT_CHARS = 12_000;
const NETLOG_CAPACITY = 200;
const ERROR_PREVIEW_CHARS = 300;
const WRITE_JSON_CHARS = 2000;

export const VIEWPORT_PRESETS = {
  'iphone-se': {
    name: 'iphone-se',
    width: 375,
    height: 667,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  },
  'iphone-15': {
    name: 'iphone-15',
    width: 390,
    height: 844,
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
  },
  'pixel-8': {
    name: 'pixel-8',
    width: 412,
    height: 915,
    deviceScaleFactor: 2.625,
    isMobile: true,
    hasTouch: true,
  },
  'desktop-1440': {
    name: 'desktop-1440',
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
  },
};

export function resolveViewport(spec = 'iphone-15') {
  if (!spec) return { ...VIEWPORT_PRESETS['iphone-15'] };
  const key = String(spec).trim().toLowerCase();
  if (VIEWPORT_PRESETS[key]) {
    return { ...VIEWPORT_PRESETS[key] };
  }
  const match = key.match(/^(\d{3,4})x(\d{3,4})$/);
  if (match) {
    const width = Number(match[1]);
    const height = Number(match[2]);
    const isMobile = width <= 600;
    return {
      name: `${width}x${height}`,
      width,
      height,
      deviceScaleFactor: isMobile ? 2 : 1,
      isMobile,
      hasTouch: isMobile,
    };
  }
  throw new Error(
    `Unknown viewport "${spec}". Valid presets: ${Object.keys(VIEWPORT_PRESETS).join(', ')} or WxH (e.g. 1280x800).`,
  );
}

function argValue(args, flag, fallback = '') {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}

function tokensMatch(given, expected) {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Splits `click Save --nth 2` style argv into positional words and --flags. */
export function parseCommand(argv) {
  const [action = '', ...rest] = argv;
  const flags = {};
  const words = [];
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w.startsWith('--') && w.length > 2) {
      const eqIdx = w.indexOf('=');
      if (eqIdx > 2) {
        flags[w.slice(2, eqIdx)] = w.slice(eqIdx + 1);
      } else {
        const next = rest[i + 1];
        flags[w.slice(2)] = next !== undefined && !next.startsWith('--') ? (i++, next) : true;
      }
    } else {
      words.push(w);
    }
  }
  return { action, words, flags };
}

/** Parses `@3` into `3`, or returns `null` if not an inspect ref token. */
export function parseRefToken(token) {
  if (typeof token !== 'string') return null;
  const m = token.trim().match(/^@(\d+)$/);
  return m ? Number(m[1]) : null;
}

/** Formats one inspected element into a concise human/agent-readable line. */
export function formatInspectLine(item) {
  const ref = `@${item.ref}`.padEnd(4);
  const role = String(item.role || 'element').padEnd(10);
  const parts = [];
  if (item.text) parts.push(JSON.stringify(item.text));
  if (item.ariaLabel && item.ariaLabel !== item.text) {
    parts.push(`label=${JSON.stringify(item.ariaLabel)}`);
  }
  if (item.placeholder) parts.push(`ph=${JSON.stringify(item.placeholder)}`);
  if (item.value !== undefined && item.value !== '') {
    parts.push(`value=${JSON.stringify(item.value)}`);
  }
  if (item.testid) parts.push(`testid=${JSON.stringify(item.testid)}`);
  const states = [];
  states.push(item.disabled ? 'disabled' : 'enabled');
  if (item.selected) states.push('selected');
  if (item.checked) states.push('checked');
  const rect = item.rect
    ? `(${Math.round(item.rect.x)},${Math.round(item.rect.y)} ${Math.round(item.rect.width)}x${Math.round(item.rect.height)})`
    : '';
  return `${ref} ${role} ${parts.join(' ').padEnd(36)} [${states.join(',')}] ${rect}`.trimEnd();
}

/** Text form of an inspect result (`--json` or the `@N` line list). */
export function formatInspectResult(items, { json = false } = {}) {
  if (json) return JSON.stringify(items ?? [], null, 2);
  if (!items || !items.length) return '(no visible interactive elements in active layer)';
  return items.map(formatInspectLine).join('\n');
}

/** Error text for a `@N` that does not resolve on the layer just inspected. */
export function formatStaleRefMessage(refNum, items) {
  return `ref @${refNum} is stale. Current elements:\n${formatInspectResult(items)}`;
}

/**
 * Splits one batch line into argv, honoring single and double quotes.
 * Inside double quotes, a backslash escapes the next character.
 */
export function splitCommandLine(line) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') {
        if (i + 1 < line.length) cur += line[++i];
        continue;
      }
      if (c === quote) quote = null;
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (/\s/.test(c)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
      continue;
    }
    cur += c;
  }
  if (quote) throw new Error(`unclosed quote in batch line: ${line}`);
  if (cur) out.push(cur);
  return out;
}

function formatArgv(argv) {
  return argv
    .map((word) => (/[\s"']/.test(String(word)) ? JSON.stringify(String(word)) : String(word)))
    .join(' ');
}

function normalizeBatchStep(step, index) {
  const n = index + 1;
  if (typeof step === 'string') {
    const argv = splitCommandLine(step);
    if (!argv.length) throw new Error(`batch step ${n} is empty`);
    return argv;
  }
  if (Array.isArray(step)) {
    if (!step.length) throw new Error(`batch step ${n} is empty`);
    for (const part of step) {
      const kind = typeof part;
      if (kind !== 'string' && kind !== 'number' && kind !== 'boolean') {
        throw new Error(`batch step ${n} must be an argv array of strings`);
      }
    }
    return step.map((part) => String(part));
  }
  if (step && typeof step === 'object') {
    if (Array.isArray(step.argv)) return normalizeBatchStep(step.argv, index);
    const action = step.action ?? step.cmd ?? step.command;
    const args = step.args ?? step.words ?? [];
    if (typeof action !== 'string' || !action.trim()) {
      throw new Error(`batch step ${n} is missing a command`);
    }
    if (!Array.isArray(args)) throw new Error(`batch step ${n} args must be an array`);
    return [action, ...args.map((part) => String(part))];
  }
  throw new Error(`batch step ${n} is invalid`);
}

/**
 * Parses a `batch` payload: a JSON array (argv arrays, command strings, or
 * `{cmd,args}` / `{argv}` objects), a `{steps|commands}` wrapper, or
 * newline-delimited commands (`#` comments and blank lines are skipped).
 */
export function parseBatchSteps(source) {
  const text = String(source ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error('batch requires JSON or stdin commands');
  if (text.startsWith('[') || text.startsWith('{')) {
    let data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw new Error(`batch JSON parse error: ${err.message}`);
    }
    const steps = Array.isArray(data) ? data : data?.steps ?? data?.commands;
    if (!Array.isArray(steps)) {
      throw new Error('batch JSON must be an array of commands (or {"steps":[...]})');
    }
    if (!steps.length) throw new Error('batch has no steps');
    return steps.map(normalizeBatchStep);
  }
  const steps = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const argv = splitCommandLine(trimmed);
    if (argv.length) steps.push(argv);
  }
  if (!steps.length) throw new Error('batch has no steps');
  return steps;
}

/** Resolves a `batch` command's payload source and whether the report is JSON. */
export function resolveBatchInput({ words = [], flags = {}, stdin = '' } = {}) {
  let jsonOut = false;
  let source = '';
  const jsonFlag = flags.json;
  if (jsonFlag === true) jsonOut = true;
  else if (typeof jsonFlag === 'string') {
    jsonOut = true;
    source = jsonFlag;
  }
  if (!String(source).trim() && words.length) source = words.join(' ');
  if (!String(source).trim() && stdin && String(stdin).trim()) source = String(stdin);
  if (!String(source).trim()) {
    throw new Error(
      'batch needs a JSON command list or stdin (JSON or one command per line). Example: batch \'[["open","/"],["fill","@1","hi"],["click","@2"]]\'',
    );
  }
  return { steps: parseBatchSteps(source), jsonOut };
}

/** True when `send` should read stdin and forward it as the command payload. */
export function commandReadsStdin(argv) {
  const cmd = parseCommand(argv);
  if (cmd.action === 'note') {
    if (cmd.words.length > 0) return false;
    return cmd.flags.json === true || (typeof cmd.flags.json === 'string' && !cmd.flags.json.trim());
  }
  if (cmd.action === 'patch') {
    if (cmd.flags.clear === true) return false;
    if (typeof cmd.flags.css === 'string' && cmd.flags.css.trim()) return false;
    if (typeof cmd.flags.dom === 'string' && cmd.flags.dom.trim()) return false;
    return cmd.words.length === 0;
  }
  if (cmd.action !== 'batch') return false;
  if (typeof cmd.flags.json === 'string' && cmd.flags.json.trim()) return false;
  return cmd.words.length === 0;
}

const PATCH_CSS_BYTES = 200_000;
const PATCH_HTML_BYTES = 500_000;
const PATCH_JSON_BYTES = 200_000;
const MAX_DOM_OPERATIONS = 40;
const FINDING_ID_RE = /^DF-\d{4}$/;

function driverUserError(message) {
  const err = new Error(message);
  err.expose = true;
  return err;
}

/** `DF-0001`, or null when the flag was omitted. */
export function requireFindingId(value, { required = false } = {}) {
  if (value == null || value === '' || value === true) {
    if (required) throw driverUserError('finding must look like DF-0001');
    return null;
  }
  const id = String(value).trim();
  if (!FINDING_ID_RE.test(id)) throw driverUserError(`finding must look like DF-0001 (got ${value})`);
  return id;
}

export function readDriverText(file, { label, maxBytes }) {
  if (!file || typeof file !== 'string' || !file.trim() || file === 'true') {
    throw driverUserError(`${label} needs a file path`);
  }
  const abs = path.resolve(file);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw driverUserError(`${label} file not found: ${file}`);
  }
  if (!stat.isFile()) throw driverUserError(`${label} file not found: ${file}`);
  if (stat.size > maxBytes) throw driverUserError(`${label} file exceeds ${maxBytes} bytes`);
  return fs.readFileSync(abs, 'utf8');
}

/**
 * DOM operations a live patch may apply. Selectors are CSS selectors.
 * Each operation sets text, attributes, inline style, and/or hidden.
 */
export function normalizeDomOperations(raw) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw driverUserError('dom patch must be an array of operations');
  if (raw.length > MAX_DOM_OPERATIONS) {
    throw driverUserError(`dom patch cannot list more than ${MAX_DOM_OPERATIONS} operations`);
  }
  return raw.map((op, index) => {
    const label = `dom patch operation ${index + 1}`;
    if (!op || typeof op !== 'object' || Array.isArray(op)) throw driverUserError(`${label} must be an object`);
    const extra = Object.keys(op).filter((key) => !['selector', 'text', 'attributes', 'style', 'hidden'].includes(key));
    if (extra.length) throw driverUserError(`${label} has unknown fields ${extra.join(', ')}`);
    if (typeof op.selector !== 'string' || !op.selector.trim() || op.selector.length > 300) {
      throw driverUserError(`${label} needs a CSS selector`);
    }
    const normalized = { selector: op.selector };
    if (op.text !== undefined) {
      if (typeof op.text !== 'string' || op.text.length > 2000) throw driverUserError(`${label} text must be a string`);
      normalized.text = op.text;
    }
    if (op.attributes !== undefined) {
      if (!op.attributes || typeof op.attributes !== 'object' || Array.isArray(op.attributes)) {
        throw driverUserError(`${label} attributes must be an object`);
      }
      normalized.attributes = {};
      for (const [key, value] of Object.entries(op.attributes)) {
        if (!key.trim() || /\s/.test(key) || typeof value !== 'string') {
          throw driverUserError(`${label} attribute ${key} must be a string`);
        }
        normalized.attributes[key] = value;
      }
    }
    if (op.style !== undefined) {
      if (!op.style || typeof op.style !== 'object' || Array.isArray(op.style)) {
        throw driverUserError(`${label} style must be an object`);
      }
      normalized.style = {};
      for (const [key, value] of Object.entries(op.style)) {
        if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(key) || typeof value !== 'string') {
          throw driverUserError(`${label} style ${key} must be a string`);
        }
        normalized.style[key] = value;
      }
    }
    if (op.hidden !== undefined) {
      if (typeof op.hidden !== 'boolean') throw driverUserError(`${label} hidden must be a boolean`);
      normalized.hidden = op.hidden;
    }
    if (Object.keys(normalized).length === 1) {
      throw driverUserError(`${label} needs text, attributes, style, or hidden`);
    }
    return normalized;
  });
}

/** Parse a patch JSON object, or a bare array of DOM operations. */
export function parsePatchDocument(value) {
  let data = value;
  if (typeof value === 'string') {
    const text = value.replace(/^\uFEFF/, '').trim();
    if (!text) throw driverUserError('patch JSON is empty');
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw driverUserError(`patch JSON parse error: ${err.message}`);
    }
  }
  if (Array.isArray(data)) return { css: '', operations: normalizeDomOperations(data), finding: null };
  if (!data || typeof data !== 'object') {
    throw driverUserError('patch JSON must be an object or an array of DOM operations');
  }
  const css = data.css == null ? '' : String(data.css);
  const operations = normalizeDomOperations(data.dom ?? data.operations ?? []);
  return { css, operations, finding: data.finding ?? null };
}

/**
 * Wrap a radical mockup. A full document gets the CSS in its head.
 * A fragment is wrapped in a document.
 */
export function composeMockupHtml(html, css = '') {
  const source = String(html ?? '');
  const trimmedCss = String(css ?? '').trim();
  if (!trimmedCss) return source;
  const style = `<style id="ptal-mockup-css">\n${trimmedCss}\n</style>`;
  if (/<\/head>/i.test(source)) return source.replace(/<\/head>/i, `${style}</head>`);
  if (/<html[\s>]/i.test(source)) return source.replace(/<html([^>]*)>/i, `<html$1><head>${style}</head>`);
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${style}</head><body>${source}</body></html>`;
}

/**
 * Apply one CSS string and DOM operations inside the page.
 * Replacing the style tag keeps a second apply from stacking rules.
 */
export function browserApplyLivePatch(payload = {}) {
  const css = typeof payload.css === 'string' ? payload.css : '';
  const operations = Array.isArray(payload.operations) ? payload.operations : [];
  const styleId = 'ptal-patch-css';
  let style = document.getElementById(styleId);
  if (!style) {
    style = document.createElement('style');
    style.id = styleId;
    const parent = document.head || document.documentElement;
    parent.appendChild(style);
  }
  style.textContent = css;
  const applied = [];
  const missing = [];
  for (const op of operations) {
    const nodes = document.querySelectorAll(op.selector);
    if (!nodes.length) {
      missing.push(op.selector);
      continue;
    }
    for (const node of nodes) {
      if (op.text !== undefined) node.textContent = op.text;
      if (op.attributes) {
        for (const key of Object.keys(op.attributes)) node.setAttribute(key, op.attributes[key]);
      }
      if (op.style) {
        for (const key of Object.keys(op.style)) node.style[key] = op.style[key];
      }
      if (op.hidden === true) node.setAttribute('hidden', '');
      if (op.hidden === false) node.removeAttribute('hidden');
    }
    applied.push({ selector: op.selector, count: nodes.length });
  }
  return { cssBytes: css.length, applied, missing };
}

/** Remove the injected style tag. DOM mutations stay until the page reloads. */
export function browserClearLivePatch() {
  const style = document.getElementById('ptal-patch-css');
  if (style && style.parentNode) style.parentNode.removeChild(style);
  return { cleared: Boolean(style) };
}

/** Renders a batch run. `planned` counts steps that were skipped after a failure. */
export function formatBatchReport(entries, elapsedMs, { json = false, planned } = {}) {
  const total = planned ?? entries.length;
  const okCount = entries.filter((entry) => entry.ok).length;
  if (json) {
    return JSON.stringify(
      { ok: total > 0 && okCount === total, elapsedMs, steps: entries },
      null,
      2,
    );
  }
  const lines = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    lines.push(`[${i + 1}] ${formatArgv(entry.command)}`);
    lines.push(entry.ok ? String(entry.result ?? '') : `error: ${entry.error}`);
  }
  lines.push(`batch: ${okCount}/${total} steps in ${elapsedMs}ms`);
  return lines.join('\n');
}

function storedJson(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const text = JSON.stringify(value);
    if (!text || text.length > WRITE_JSON_CHARS) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Bounded ring buffer of recent network requests with X-PTAL-Fault attribution. */
export function createNetlogBuffer(capacity = NETLOG_CAPACITY) {
  const entries = [];
  let seq = 0;

  return {
    push(entry) {
      const record = {
        id: ++seq,
        ts: entry.ts || new Date().toISOString(),
        method: String(entry.method || 'GET').toUpperCase(),
        url: String(entry.url || ''),
        status: entry.status ?? 0,
        durationMs: entry.durationMs ?? 0,
        injected: Boolean(entry.injected),
        faultReason: entry.faultReason || null,
        errorPreview: entry.errorPreview
          ? String(entry.errorPreview).slice(0, ERROR_PREVIEW_CHARS)
          : null,
        json: storedJson(entry.json),
      };
      entries.push(record);
      if (entries.length > capacity) entries.shift();
      return record;
    },
    list({ limit = 20, errorsOnly = false } = {}) {
      const filtered = errorsOnly
        ? entries.filter((e) => e.status === 0 || e.status >= 400)
        : entries;
      return filtered.slice(-Math.max(1, limit));
    },
    recent(n = 5) {
      return entries.slice(-n);
    },
    size() {
      return entries.length;
    },
    clear() {
      entries.length = 0;
    },
  };
}

/** Non-draining error log with cursor support (`--all`, `--since-last`, `--clear`). */
export function createErrorLog(capacity = 500) {
  const items = [];
  let cursor = 0;

  return {
    push(message) {
      items.push({ ts: new Date().toISOString(), message: String(message) });
      if (items.length > capacity) {
        items.shift();
        cursor = Math.max(0, cursor - 1);
      }
    },
    read({ all = false } = {}) {
      if (all) {
        return items.map((i) => i.message);
      }
      const slice = items.slice(cursor).map((i) => i.message);
      cursor = items.length;
      return slice;
    },
    count() {
      return items.length;
    },
    clear() {
      items.length = 0;
      cursor = 0;
    },
  };
}

/**
 * Browser-side active-layer inspection + DOM layout audit routines.
 * Executed inside page.evaluate().
 */
function browserInspectActiveLayer() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  function isHiddenSubtree(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute('hidden') || cur.hasAttribute('inert')) return true;
      if (cur.getAttribute('aria-hidden') === 'true') return true;
      const st = window.getComputedStyle(cur);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) {
        return true;
      }
      if (st.pointerEvents === 'none' && cur === el) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  // Detect a topmost modal/dialog layer if one is open.
  const dialogs = Array.from(
    document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open], [aria-modal="true"]'),
  ).filter((d) => {
    if (isHiddenSubtree(d)) return false;
    const r = d.getBoundingClientRect();
    return r.width > 10 && r.height > 10;
  });
  const scopeRoot = dialogs.length > 0 ? dialogs[dialogs.length - 1] : document.body;

  // Clear previous ref markers.
  document.querySelectorAll('[data-ptal-ref]').forEach((n) => n.removeAttribute('data-ptal-ref'));

  const selector = [
    'button',
    'a[href]',
    'input:not([type="hidden"])',
    'textarea',
    'select',
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="option"]',
    '[role="textbox"]',
    '[role="combobox"]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  const candidates = Array.from(scopeRoot.querySelectorAll(selector));
  const results = [];
  let ref = 0;

  for (const el of candidates) {
    if (isHiddenSubtree(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    // Skip elements completely outside viewport horizontally (e.g. offscreen slide tabs).
    if (rect.right <= 0 || rect.left >= vw) continue;

    // Hit-test center point if element is inside the vertical viewport to skip occluded tabs.
    const cx = Math.min(Math.max(rect.left + rect.width / 2, 1), vw - 1);
    const cy = Math.min(Math.max(rect.top + rect.height / 2, 1), vh - 1);
    if (rect.bottom > 0 && rect.top < vh) {
      const topEl = document.elementFromPoint(cx, cy);
      if (topEl && !el.contains(topEl) && !topEl.contains(el)) {
        // Could be occluded by another tab panel or modal backdrop.
        continue;
      }
    }

    const tag = el.tagName.toLowerCase();
    const explicitRole = el.getAttribute('role');
    let role = explicitRole || tag;
    if (tag === 'a') role = 'link';
    if (tag === 'input') role = el.getAttribute('type') || 'input';

    const rawText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const ariaLabel = (el.getAttribute('aria-label') || '').trim();
    const placeholder = (el.getAttribute('placeholder') || '').trim();
    const testid = (el.getAttribute('data-testid') || '').trim();
    const isInput = tag === 'input' || tag === 'textarea' || tag === 'select';
    const value = isInput ? String(el.value ?? '').slice(0, 80) : '';
    const disabled =
      Boolean(el.disabled) ||
      el.getAttribute('aria-disabled') === 'true' ||
      el.hasAttribute('disabled');
    const selected = el.getAttribute('aria-selected') === 'true';
    const checked =
      Boolean(el.checked) || el.getAttribute('aria-checked') === 'true';

    // Skip generic tabindex containers with no label/text unless input.
    if (!isInput && !rawText && !ariaLabel && !placeholder && !testid && !explicitRole) continue;

    ref++;
    el.setAttribute('data-ptal-ref', String(ref));
    results.push({
      ref,
      role,
      text: rawText.slice(0, 80),
      ariaLabel: ariaLabel.slice(0, 80),
      placeholder: placeholder.slice(0, 80),
      value,
      testid,
      disabled,
      selected,
      checked,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    });
  }

  return results;
}

export function browserAuditLayout(isMobileViewport) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const warnings = [];
  const minTap = isMobileViewport ? 44 : 24;

  function isVisible(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute('hidden') || cur.hasAttribute('inert')) return false;
      if (cur.getAttribute('aria-hidden') === 'true') return false;
      const st = window.getComputedStyle(cur);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) {
        return false;
      }
      cur = cur.parentElement;
    }
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1 && r.right > 0 && r.left < vw;
  }

  // 1. Page-level horizontal overflow.
  // On mobile, content wider than the device expands the layout viewport
  // (window.innerWidth tracks that expanded width) or drops
  // visualViewport.scale below 1. scrollWidth > innerWidth alone misses both,
  // so compare against the device width and name the widest element past it.
  const docEl = document.documentElement;
  const scrollWidth = docEl.scrollWidth;
  const clientWidth = docEl.clientWidth || vw;
  const vv = window.visualViewport;
  const scale = vv && Number.isFinite(vv.scale) && vv.scale > 0 ? vv.scale : 1;
  const visualWidth = vv && Number.isFinite(vv.width) && vv.width > 0 ? vv.width : vw;
  let deviceWidth = Math.min(clientWidth, visualWidth);
  if (scale < 0.999) deviceWidth = Math.min(deviceWidth, vw * scale);
  const pageOverflows =
    scrollWidth > vw + 2 ||
    scrollWidth > deviceWidth + 2 ||
    vw > deviceWidth + 2 ||
    scale < 0.999;

  function elementName(el) {
    if (!el || el === docEl || el === document.body) return 'documentElement';
    const tag = el.tagName.toLowerCase();
    const id = typeof el.id === 'string' ? el.id.trim() : '';
    if (id) return `${tag}#${id}`;
    const testid = (el.getAttribute('data-testid') || '').trim();
    if (testid) return `${tag}[data-testid="${testid}"]`;
    const aria = (el.getAttribute('aria-label') || '').trim().slice(0, 40);
    if (aria) return `${tag} "${aria}"`;
    const className =
      typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean)[0] : '';
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (className && text) return `${tag}.${className} "${text}"`;
    if (text) return `${tag} "${text}"`;
    if (className) return `${tag}.${className}`;
    return tag;
  }

  function findWidestOffender(limit) {
    const root = document.body;
    if (!root) return null;
    let best = null;
    let bestWidth = 0;
    for (const el of root.querySelectorAll('*')) {
      const st = window.getComputedStyle(el);
      if (st.display === 'none') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 && rect.height < 1) continue;
      const extendsPast = rect.right > limit + 2 || rect.left < -2;
      const tooWide = rect.width > limit + 2;
      if (!extendsPast && !tooWide) continue;
      if (!best || rect.width > bestWidth + 0.5) {
        best = el;
        bestWidth = rect.width;
      } else if (best.contains(el) && rect.width >= bestWidth - 0.5) {
        // Same width: the inner node is the more specific offender.
        best = el;
        bestWidth = rect.width;
      }
    }
    return best;
  }

  if (pageOverflows) {
    const offender = findWidestOffender(deviceWidth);
    const name = elementName(offender);
    const rect = offender ? offender.getBoundingClientRect() : null;
    const offenderWidth = rect ? Math.round(rect.width) : Math.round(scrollWidth);
    const scaleNote = scale < 0.999 ? `, visualViewport scale ${Number(scale.toFixed(3))}` : '';
    const warning = {
      rule: 'horizontal-overflow',
      severity: 'warn',
      message: `${name} is ${offenderWidth}px wide and overflows the ${Math.round(deviceWidth)}px device width (layout viewport ${Math.round(vw)}px, scrollWidth ${Math.round(scrollWidth)}px${scaleNote})`,
      element: name,
    };
    if (rect) {
      warning.rect = {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
    }
    warnings.push(warning);
  }

  // 2. Fixed/sticky bars (top header / bottom tab bar)
  const fixedBars = [];
  for (const el of document.querySelectorAll('*')) {
    if (!isVisible(el)) continue;
    const st = window.getComputedStyle(el);
    if (st.position !== 'fixed' && st.position !== 'sticky') continue;
    const r = el.getBoundingClientRect();
    if (r.width >= vw * 0.6 && r.height >= 36 && r.height <= 140) {
      if (r.bottom >= vh - 8 || r.top <= 8) {
        fixedBars.push({ el, rect: r, edge: r.top <= 8 ? 'top' : 'bottom' });
      }
    }
  }

  // 3. Interactive elements: small tap targets, mid-word badge wraps, fixed-bar occlusion
  const interactiveSelector =
    'button, a[href], input:not([type="hidden"]), textarea, select, [role="button"], [role="tab"], [role="link"]';
  for (const el of document.querySelectorAll(interactiveSelector)) {
    if (!isVisible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > vh) continue;
    const label = (
      el.getAttribute('aria-label') ||
      el.innerText ||
      el.getAttribute('placeholder') ||
      el.tagName
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 50);

    // Small tap target
    if (r.width < minTap || r.height < minTap) {
      warnings.push({
        rule: 'small-tap-target',
        severity: 'warn',
        message: `Interactive target "${label}" is ${Math.round(r.width)}x${Math.round(r.height)}px (min ${minTap}x${minTap}px)`,
        element: label,
        rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
      });
    }

    // Horizontal clipping inside control/input
    if (el.scrollWidth > el.clientWidth + 3 && el.clientWidth > 0) {
      const st = window.getComputedStyle(el);
      if (st.overflowX === 'hidden' || el.tagName === 'INPUT') {
        warnings.push({
          rule: 'horizontal-overflow',
          severity: 'warn',
          message: `Clipped horizontal content in "${label}" (scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth})`,
          element: label,
        });
      }
    }

    // Fixed-bar occlusion (skip elements that belong to the bar itself)
    for (const bar of fixedBars) {
      if (bar.el.contains(el) || el.contains(bar.el)) continue;
      const overlapY = Math.min(r.bottom, bar.rect.bottom) - Math.max(r.top, bar.rect.top);
      const overlapX = Math.min(r.right, bar.rect.right) - Math.max(r.left, bar.rect.left);
      if (overlapY > 4 && overlapX > 4) {
        warnings.push({
          rule: 'fixed-bar-occlusion',
          severity: 'error',
          message: `Interactive control "${label}" is occluded by fixed ${bar.edge} bar (${Math.round(overlapY)}px overlap)`,
          element: label,
          rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
        });
      }
    }
  }

  // 4. Mid-word wrapping on single-word badges/pills/buttons
  const badgeCandidates = document.querySelectorAll('button, [role="button"], span, div, a');
  for (const el of badgeCandidates) {
    if (!isVisible(el) || el.children.length > 0) continue;
    const text = (el.textContent || '').trim();
    if (!text || /\s/.test(text) || text.length < 4 || text.length > 24) continue;
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = Array.from(range.getClientRects()).filter((cr) => cr.width > 0 && cr.height > 0);
    if (rects.length > 1) {
      warnings.push({
        rule: 'mid-word-wrap',
        severity: 'error',
        message: `Single word "${text}" wrapped mid-word across ${rects.length} lines`,
        element: text,
      });
    }
  }

  // 5. Offscreen alert/status banners
  for (const el of document.querySelectorAll('[role="alert"], [role="status"]')) {
    if (!isVisible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom <= 0 || r.top >= vh) {
      const txt = (el.innerText || '').trim().slice(0, 60);
      warnings.push({
        rule: 'offscreen-alert',
        severity: 'error',
        message: `Live alert/status "${txt}" mounted offscreen (y=${Math.round(r.y)}, viewportHeight=${vh})`,
        element: txt || el.getAttribute('role'),
      });
    }
  }

  // Deduplicate identical warnings and cap list length.
  const seen = new Set();
  const unique = [];
  for (const w of warnings) {
    const k = `${w.rule}|${w.element}|${w.message}`;
    if (seen.has(k)) continue;
    seen.add(k);
    unique.push(w);
    if (unique.length >= 40) break;
  }

  // Active scroll container metrics (detect nested ScrollView / overflow-y container).
  let bestScroll = {
    target: 'documentElement',
    scrollTop: Math.round(window.scrollY || document.documentElement.scrollTop || 0),
    scrollHeight: Math.round(document.documentElement.scrollHeight),
    clientHeight: Math.round(window.innerHeight),
    scrollable: document.documentElement.scrollHeight > window.innerHeight + 4,
    atBottom:
      (window.scrollY || document.documentElement.scrollTop || 0) + window.innerHeight >=
      document.documentElement.scrollHeight - 4,
  };
  let bestDelta = bestScroll.scrollHeight - bestScroll.clientHeight;
  for (const el of document.querySelectorAll('*')) {
    if (!isVisible(el)) continue;
    const st = window.getComputedStyle(el);
    if (st.overflowY !== 'auto' && st.overflowY !== 'scroll') continue;
    const delta = el.scrollHeight - el.clientHeight;
    if (delta > bestDelta && el.clientHeight > vh * 0.3) {
      bestDelta = delta;
      bestScroll = {
        target: el.getAttribute('data-testid') || el.tagName.toLowerCase(),
        scrollTop: Math.round(el.scrollTop),
        scrollHeight: Math.round(el.scrollHeight),
        clientHeight: Math.round(el.clientHeight),
        scrollable: delta > 4,
        atBottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 4,
      };
    }
  }

  return { warnings: unique, scroll: bestScroll };
}

/** Visible alert and status banners. Hidden nodes are omitted; text is trimmed. */
export function browserVisibleAlerts() {
  function isHidden(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute('hidden') || cur.hasAttribute('inert')) return true;
      if (cur.getAttribute('aria-hidden') === 'true') return true;
      const st = window.getComputedStyle(cur);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  const alerts = [];
  const seen = new Set();
  for (const el of document.querySelectorAll('[role="alert"], [role="status"]')) {
    if (isHidden(el)) continue;
    const role = el.getAttribute('role') || 'alert';
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!text) continue;
    const key = `${role}\n${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    alerts.push({ role, text });
    if (alerts.length >= 20) break;
  }
  return alerts;
}

export function browserActiveLayerText() {
  const vw = window.innerWidth;
  function isHidden(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute('hidden') || cur.hasAttribute('inert')) return true;
      if (cur.getAttribute('aria-hidden') === 'true') return true;
      const st = window.getComputedStyle(cur);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  const dialogs = Array.from(
    document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open], [aria-modal="true"]'),
  ).filter((d) => !isHidden(d) && d.getBoundingClientRect().width > 10);
  const root = dialogs.length > 0 ? dialogs[dialogs.length - 1] : document.body;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const chunks = [];
  let node;
  while ((node = walker.nextNode())) {
    const val = (node.nodeValue || '').trim();
    if (!val) continue;
    const parent = node.parentElement;
    if (!parent || isHidden(parent)) continue;
    const tag = parent.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript') continue;
    const rect = parent.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1 || rect.right <= 0 || rect.left >= vw) continue;
    chunks.push(val);
  }
  return chunks.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Screenshot sidecar fault fields for one slot.
 * A response is attributed only when it explicitly marks the slot fault-injected.
 * Global fault status (preset without `faultInjected`) stays null so normal
 * slots are not stamped with a chaos preset.
 */
export function screenshotFaultMetadata(slotFaultStatus) {
  if (!slotFaultStatus || slotFaultStatus.faultInjected !== true) {
    return { activeFaultPreset: null, pendingFailNextRules: null };
  }
  const rules = Array.isArray(slotFaultStatus.pendingFailNextRules)
    ? slotFaultStatus.pendingFailNextRules.map((rule) => ({
        id: rule?.id ?? null,
        method: rule?.method ?? '*',
        path: rule?.path ?? '*',
        outcome: rule?.outcome ?? null,
        remaining: rule?.remaining ?? null,
      }))
    : [];
  return {
    activeFaultPreset: slotFaultStatus.activeFaultPreset ?? null,
    pendingFailNextRules: rules,
  };
}

/**
 * Whether a browser request should consult the fault engine.
 * API paths match the proxy (any host). Cross-origin fetch/XHR to an `api.*`
 * host — including `api.example` — is included so deployed targets can fault
 * APIs that never pass through the local proxy. Documents, scripts, images,
 * and styles on those hosts are left alone.
 */
export function shouldInterceptForFault(urlString, resourceType, options = {}) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (
    isProxyApiPath(url.pathname || '/', {
      apiPrefixes: options.apiPrefixes,
      healthPaths: options.healthPaths,
      rewriteOriginPrefixes: options.rewriteOriginPrefixes,
    })
  ) {
    return true;
  }
  let pageOrigin = '';
  try {
    pageOrigin = new URL(options.origin).origin;
  } catch {
    pageOrigin = '';
  }
  if (!pageOrigin || url.origin === pageOrigin) return false;
  if (NON_API_RESOURCE_TYPES.has(resourceType)) return false;
  return url.hostname === 'api.example' || url.hostname.startsWith('api.');
}

function faultCorsHeaders(headers, request) {
  const origin = request?.headers?.()?.origin;
  if (!headers['access-control-allow-origin'] && !headers['Access-Control-Allow-Origin']) {
    headers['access-control-allow-origin'] = origin || '*';
  }
  if (origin && !headers['access-control-allow-credentials'] && !headers['Access-Control-Allow-Credentials']) {
    headers['access-control-allow-credentials'] = 'true';
  }
  if (!headers['access-control-expose-headers'] && !headers['Access-Control-Expose-Headers']) {
    headers['access-control-expose-headers'] = 'X-PTAL-Fault, Content-Type';
  }
  return headers;
}

/** Applies a control-server fault result to a Playwright route. */
export async function applyBrowserFaultResult(route, result) {
  if (!result?.apply) {
    await route.continue();
    return;
  }
  if (result.action === 'drop') {
    await route.abort('connectionreset');
    return;
  }
  if (result.action === 'hang') {
    await new Promise(() => {});
    return;
  }
  if (result.action === 'delay') {
    await new Promise((resolve) => setTimeout(resolve, Number(result.delayMs) || 0));
    const response = await route.fetch();
    const headers = faultCorsHeaders({ ...response.headers() }, route.request());
    if (result.reason) headers['x-ptal-fault'] = result.reason;
    await route.fulfill({ response, headers });
    return;
  }
  const headers = faultCorsHeaders({ ...(result.headers || {}) }, route.request());
  await route.fulfill({
    status: Number(result.status) || 500,
    headers,
    body: result.body ?? '',
  });
}

function corsPreflightHeaders(request) {
  const headers = request.headers();
  return {
    'access-control-allow-origin': headers.origin || '*',
    'access-control-allow-methods': headers['access-control-request-method'] || 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'access-control-allow-headers': headers['access-control-request-headers'] || 'Content-Type',
    'access-control-max-age': '600',
    ...(headers.origin ? { 'access-control-allow-credentials': 'true' } : {}),
  };
}

async function installBrowserFaultRoutes(page, { controlUrl, slot, origin, match }) {
  const base = String(controlUrl).replace(/\/+$/, '');
  const handler = async (route) => {
    const request = route.request();
    let intercepted = false;
    try {
      intercepted = shouldInterceptForFault(request.url(), request.resourceType(), { origin, ...match });
    } catch {
      intercepted = false;
    }
    if (!intercepted) {
      await route.continue();
      return;
    }
    if (request.method() === 'OPTIONS') {
      let preset = 'off';
      let pending = false;
      try {
        const response = await fetch(`${base}/_ptal/faults?slot=${encodeURIComponent(slot)}`, {
          signal: AbortSignal.timeout(1500),
        });
        if (response.ok) {
          const body = await response.json();
          preset = body.activeFaultPreset || 'off';
          pending = Array.isArray(body.pendingFailNextRules) && body.pendingFailNextRules.length > 0;
        }
      } catch {
        preset = 'off';
      }
      let pageOrigin = '';
      try {
        pageOrigin = new URL(origin).origin;
      } catch {
        pageOrigin = '';
      }
      let requestOrigin = '';
      try {
        requestOrigin = new URL(request.url()).origin;
      } catch {
        requestOrigin = '';
      }
      const crossOrigin = !pageOrigin || requestOrigin !== pageOrigin;
      if (crossOrigin && preset !== 'offline' && preset !== 'hang' && (preset !== 'off' || pending)) {
        await route.fulfill({ status: 204, headers: corsPreflightHeaders(request) });
        return;
      }
      if (crossOrigin && preset !== 'offline' && preset !== 'hang') {
        await route.continue();
        return;
      }
    }
    let result = null;
    try {
      const url = new URL(request.url());
      const response = await fetch(`${base}/_ptal/faults/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot, method: request.method(), path: url.pathname || '/' }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      result = await response.json();
    } catch (err) {
      console.log(`[ptal] fault evaluate failed for ${request.method()} ${request.url()}: ${err.message}`);
      await route.continue();
      return;
    }
    try {
      await applyBrowserFaultResult(route, result);
    } catch (err) {
      console.log(`[ptal] fault apply failed for ${request.method()} ${request.url()}: ${err.message}`);
      try {
        await route.abort('failed');
      } catch {
        // The route was already settled.
      }
    }
  };

  const context = typeof page.context === 'function' ? page.context() : null;
  if (context && typeof context.route === 'function') {
    await context.route('**/*', handler);
    return;
  }
  if (typeof page.route === 'function') {
    await page.route('**/*', handler);
    return;
  }
  throw new Error('fault injection requires Playwright page.route or context.route');
}

/** Loads per-slot fault metadata from the control server. Failures record nulls. */
export async function fetchScreenshotFaultMetadata(controlUrl, slotId) {
  if (!controlUrl || !slotId) return screenshotFaultMetadata(null);
  try {
    const base = String(controlUrl).replace(/\/+$/, '');
    const url = new URL(`${base}/_ptal/faults`);
    url.searchParams.set('slot', String(slotId));
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return screenshotFaultMetadata(null);
    return screenshotFaultMetadata(await r.json());
  } catch {
    return screenshotFaultMetadata(null);
  }
}

/**
 * Starts the slot driver HTTP server.
 * Pass `options.page` to inject a Playwright-like page (used by tests); otherwise
 * a headless Chromium is launched. Does not install process signal handlers.
 * Returns `{ port, token, close }`. `--port 0` binds an ephemeral port.
 */
export async function startDriverServer(args, options = {}) {
  const slot = argValue(args, '--slot');
  const origin = argValue(args, '--origin').replace(/\/+$/, '');
  const portArg = argValue(args, '--port', '');
  const port = portArg === '' ? NaN : Number(portArg);
  const token = argValue(args, '--token');
  const shotsDir = path.resolve(argValue(args, '--shots', `shots/${slot}`));
  const viewportSpec = argValue(args, '--viewport', 'iphone-15');
  const locale = argValue(args, '--locale', 'en-US');
  const colorScheme = argValue(args, '--color-scheme', 'light');
  const controlUrl = argValue(args, '--control-url', '');
  const storageStatePath = argValue(args, '--storage-state', '');
  const faultInjected = args.includes('--fault-injected');
  const faultMatchPath = argValue(args, '--fault-match', '');
  const runDirArg = argValue(args, '--run-dir', '');
  const runDir = runDirArg ? path.resolve(runDirArg) : null;
  const autoAuditOnShot = !args.includes('--no-auto-audit');
  const maxShotsArg = argValue(args, '--max-shots', '');
  let maxShots = null;
  if (maxShotsArg !== '') {
    maxShots = Number(maxShotsArg);
    if (!Number.isInteger(maxShots) || maxShots < 1) {
      throw new Error(`--max-shots must be a positive integer (got ${maxShotsArg})`);
    }
  }
  const deadline = argValue(args, '--deadline', '');

  if (!slot || !origin || !Number.isInteger(port) || port < 0 || port > 65535 || !token) {
    throw new Error('serve needs --slot, --origin, --port and --token');
  }
  if (storageStatePath && !fs.existsSync(storageStatePath)) {
    throw new Error(`storageState file not found at ${storageStatePath}`);
  }
  let viewport = resolveViewport(viewportSpec);
  fs.mkdirSync(shotsDir, { recursive: true });

  let browser = null;
  let page;
  if (options.page) {
    page = options.page;
  } else {
    const { chromium } = await import('playwright');
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: viewport.deviceScaleFactor,
      isMobile: viewport.isMobile,
      hasTouch: viewport.hasTouch,
      locale,
      colorScheme,
      ...(storageStatePath ? { storageState: storageStatePath } : {}),
    });
    page = await context.newPage();
  }
  page.setDefaultTimeout(ACTION_TIMEOUT_MS);

  if (faultInjected) {
    if (!controlUrl) throw new Error(`slot ${slot} is fault-injected but has no --control-url`);
    if (!faultMatchPath || !fs.existsSync(faultMatchPath)) {
      throw new Error(`slot ${slot} is fault-injected but the fault match file is missing (${faultMatchPath || 'not set'})`);
    }
    const match = JSON.parse(fs.readFileSync(faultMatchPath, 'utf8'));
    await installBrowserFaultRoutes(page, { controlUrl, slot, origin, match });
    console.log(`[ptal] in-browser fault injection enabled for ${slot}`);
  }

  const errorLog = createErrorLog();
  const netlog = createNetlogBuffer();
  const requestStartTimes = new WeakMap();
  const pendingNetwork = new Set();
  let lastAction = null;
  let traceSeq = 0;
  const navigation = createNavigationTracker();
  const rememberAction = (entry) => {
    lastAction = entry;
    navigation.note(entry);
  };
  let activePatch = null;

  function rememberPatch({ css, operations, sources, finding }) {
    const text = String(css ?? '');
    const ops = operations ?? [];
    if (!text.trim() && ops.length === 0) throw driverUserError('patch needs CSS or at least one DOM operation');
    const kind = text.trim() && ops.length ? 'css+dom' : ops.length ? 'dom' : 'css';
    activePatch = {
      css: text,
      operations: ops,
      sources: sources.filter(Boolean),
      finding: requireFindingId(finding),
      kind,
    };
    return activePatch;
  }

  function publicPatch(patch) {
    if (!patch) return null;
    return {
      finding: patch.finding,
      kind: patch.kind,
      sources: [...patch.sources],
      cssBytes: patch.css.length,
      domOperations: patch.operations.length,
    };
  }

  async function reapplyActivePatch() {
    if (!activePatch) return null;
    return page.evaluate(browserApplyLivePatch, {
      css: activePatch.css,
      operations: activePatch.operations,
    });
  }

  function formatPatchResult(prefix, applied) {
    const missing = applied?.missing?.length ? `, missing: ${applied.missing.join(', ')}` : '';
    const finding = activePatch.finding ? `, finding ${activePatch.finding}` : '';
    const dom = activePatch.operations.length ? `, ${activePatch.operations.length} dom` : '';
    return `${prefix} ${activePatch.kind}${finding}${dom} (${activePatch.css.length} css bytes${missing})`;
  }

  function reserveTraceSeq() {
    if (!runDir) return null;
    traceSeq += 1;
    return traceSeq;
  }

  function slotTrace() {
    // Trace export removed with ptal timeline; netlog and errorLog stay in memory and shot sidecars.
  }

  function currentUrl() {
    try {
      return page.url();
    } catch {
      return '';
    }
  }

  function traceRequest(record) {
    slotTrace({
      ts: record.ts,
      kind: 'request',
      source: 'netlog',
      id: record.id,
      method: record.method,
      url: record.url,
      status: record.status,
      durationMs: record.durationMs,
      injected: record.injected,
      faultReason: record.faultReason,
      errorPreview: record.errorPreview,
    });
  }

  function traceAction({ seq, action, args, ok, startedAt, urlBefore, result }) {
    slotTrace({
      seq,
      ts: new Date(startedAt).toISOString(),
      kind: 'action',
      source: 'driver',
      action,
      args: Array.isArray(args) ? args : [],
      ok: Boolean(ok),
      durationMs: Math.max(0, Date.now() - startedAt),
      urlBefore: urlBefore || '',
      url: currentUrl(),
    });
    if (!ok || action !== 'note' || typeof result !== 'string') return;
    try {
      const finding = JSON.parse(result);
      if (!finding || typeof finding.id !== 'string') return;
      slotTrace({
        kind: 'finding',
        source: 'finding',
        id: finding.id,
        category: finding.category ?? null,
        severity: finding.severity ?? null,
        status: finding.status || 'candidate',
      });
    } catch {
      // note can fail before it returns a finding object.
    }
  }

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const message = `console: ${msg.text()}`;
    errorLog.push(message);
    slotTrace({ kind: 'console', source: 'console', message });
  });
  page.on('pageerror', (err) => {
    const message = `page error: ${err.message}`;
    errorLog.push(message);
    slotTrace({ kind: 'console', source: 'console', message });
  });
  page.on('request', (req) => {
    requestStartTimes.set(req, Date.now());
  });
  function trackNetwork(job) {
    const tracked = Promise.resolve(job).then(() => undefined, () => undefined);
    pendingNetwork.add(tracked);
    tracked.finally(() => pendingNetwork.delete(tracked));
  }

  async function settleNetwork() {
    while (pendingNetwork.size > 0) {
      await Promise.all([...pendingNetwork]);
    }
  }

  async function readWriteJson(res, headers) {
    const type = String(headers['content-type'] || '');
    if (type && !type.includes('json') && !type.includes('text/plain')) return null;
    try {
      const raw = await res.text();
      if (!raw || raw.length > WRITE_JSON_CHARS) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async function recordResponse(res) {
    const req = res.request();
    const started = requestStartTimes.get(req) ?? Date.now();
    const durationMs = Math.max(0, Date.now() - started);
    const headers = res.headers();
    const faultReason = headers['x-ptal-fault'] || null;
    const status = res.status();
    const method = String(req.method() || 'GET').toUpperCase();
    const isWrite = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
    let errorPreview = null;
    let json = null;
    if (status >= 400) {
      try {
        errorPreview = (await res.text()).slice(0, ERROR_PREVIEW_CHARS);
      } catch {
        errorPreview = null;
      }
      const tag = faultReason ? ` [injected:${faultReason}]` : '';
      errorLog.push(
        `${status} ${method} ${res.url()}${tag}${errorPreview ? ` :: ${errorPreview.replace(/\s+/g, ' ').slice(0, 160)}` : ''}`,
      );
    } else if (isWrite && status >= 200 && status < 300) {
      json = await readWriteJson(res, headers);
    }
    traceRequest(netlog.push({
      method,
      url: res.url(),
      status,
      durationMs,
      injected: Boolean(faultReason),
      faultReason,
      errorPreview,
      json,
    }));
  }

  page.on('response', (res) => {
    trackNetwork(recordResponse(res));
  });
  function recentDroppedFault(method, reqUrl) {
    if (!runDir) return null;
    const faultsFile = path.join(runDir, 'faults.jsonl');
    if (!fs.existsSync(faultsFile)) return null;
    try {
      const text = fs.readFileSync(faultsFile, 'utf8');
      const lines = text.trim().split('\n').slice(-20).reverse();
      const now = Date.now();
      let reqPath = '';
      try { reqPath = new URL(reqUrl).pathname; } catch { reqPath = ''; }
      for (const line of lines) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line);
        if (entry.action !== 'drop') continue;
        const ts = Date.parse(entry.ts || '');
        if (Number.isFinite(ts) && now - ts > 3000) break;
        if (entry.method && String(entry.method).toUpperCase() !== String(method).toUpperCase()) continue;
        if (reqPath && entry.path && entry.path !== reqPath) continue;
        return entry.reason || entry.preset || 'drop';
      }
    } catch {
      return null;
    }
    return null;
  }

  page.on('requestfailed', (req) => {
    const started = requestStartTimes.get(req) ?? Date.now();
    const durationMs = Math.max(0, Date.now() - started);
    const errText = req.failure()?.errorText || 'request failed';
    const isDropErr = /ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|ERR_INTERNET_DISCONNECTED|ERR_FAILED/i.test(errText);
    const droppedReason = isDropErr ? recentDroppedFault(req.method(), req.url()) : null;
    const tag = droppedReason ? ` [injected:${droppedReason}]` : '';
    errorLog.push(`failed ${req.method()} ${req.url()}${tag}: ${errText}`);
    traceRequest(netlog.push({
      method: req.method(),
      url: req.url(),
      status: 0,
      durationMs,
      injected: Boolean(droppedReason),
      faultReason: droppedReason,
      errorPreview: errText,
    }));
  });

  const pick = async (loc, flags) => {
    const visible = loc.filter({ visible: true });
    const n = flags.nth !== undefined ? Number(flags.nth) : 0;
    if ((await visible.count()) > n) return visible.nth(n);
    return null;
  };

  function readDelay(flags, key, fallback) {
    const raw = flags[key];
    if (raw === undefined || raw === true) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(`--${key} must be a non-negative number of milliseconds`);
    }
    if (n > MAX_WAIT_MS) {
      throw new Error(`--${key} cannot exceed ${MAX_WAIT_MS}ms`);
    }
    return n;
  }

  async function refreshRefs() {
    return page.evaluate(browserInspectActiveLayer);
  }

  async function refreshIfUrlChanged(urlBefore) {
    let now = urlBefore;
    try {
      now = page.url();
    } catch {
      return;
    }
    if (now !== urlBefore) {
      await refreshRefs();
      await reapplyActivePatch();
    }
  }

  function pageRoute() {
    try {
      const current = new URL(page.url());
      return { url: page.url(), route: `${current.pathname}${current.search}${current.hash}` };
    } catch {
      return { url: page.url(), route: page.url() };
    }
  }

  /**
   * Write a screenshot and the same sidecar fields `shot` always writes.
   * After shots and mockups record that metadata without advancing prevShot,
   * so a proposal capture does not become a navigation-graph screen.
   */
  async function writeShot({
    name,
    full = false,
    capture,
    finding = null,
    mockup = null,
    routeOverride = null,
    urlOverride = null,
    recordNavigation = true,
  }) {
    await settleNetwork();
    assertScreenshotAllowed({ shotsDir, maxShots, deadline });
    const safe = String(name || `shot-${Date.now()}`).replace(/[^A-Za-z0-9_.-]/g, '_').replace(/\.png$/, '');
    const file = path.join(shotsDir, `${safe}.png`);
    const metaFile = path.join(shotsDir, `${safe}.meta.json`);
    await page.screenshot({ path: file, fullPage: Boolean(full) });

    const auditData = autoAuditOnShot
      ? await page.evaluate(browserAuditLayout, viewport.isMobile).catch(() => ({ warnings: [], scroll: null }))
      : { warnings: [], scroll: null };
    const faultMeta = await fetchScreenshotFaultMetadata(controlUrl, slot);
    const alerts = await page.evaluate(browserVisibleAlerts).catch(() => []);
    const visibleText = await page.evaluate(browserActiveLayerText).catch(() => '');
    const located = pageRoute();
    const recordedNav = recordNavigation ? navigation.noteShot(safe) : navigation.peek();
    const meta = {
      name: safe,
      file,
      ts: new Date().toISOString(),
      slot,
      url: urlOverride ?? located.url,
      route: routeOverride ?? located.route,
      viewport,
      locale,
      colorScheme,
      activeFaultPreset: faultMeta.activeFaultPreset,
      pendingFailNextRules: faultMeta.pendingFailNextRules,
      lastAction,
      prevShot: recordedNav.prevShot,
      transition: recordedNav.transition,
      scroll: auditData.scroll,
      recentNetwork: netlog.recent(5),
      errorCount: errorLog.count(),
      layoutAudit: auditData.warnings,
      alerts: Array.isArray(alerts) ? alerts : [],
      visibleText: String(visibleText ?? '').slice(0, MAX_TEXT_CHARS),
      capture,
      finding,
      patch: capture === 'after' ? publicPatch(activePatch) : null,
      mockup,
    };
    fs.writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    const warnSuffix = auditData.warnings.length > 0 ? ` (${auditData.warnings.length} layout audit warnings)` : '';
    return { file, metaFile, meta, result: `${file}${warnSuffix}` };
  }

  function throwStaleRef(refNum, items) {
    const err = new Error(formatStaleRefMessage(refNum, items));
    err.expose = true;
    err.code = 'STALE_REF';
    err.inspect = formatInspectResult(items);
    throw err;
  }

  /** Uses an existing `@N` stamp. On a miss, re-inspects and reports the new list. */
  async function locatorForRef(refNum) {
    const selector = `[data-ptal-ref="${refNum}"]`;
    const existing = page.locator(selector).first();
    if ((await existing.count()) > 0) return existing;
    const items = await refreshRefs();
    throwStaleRef(refNum, items);
  }

  async function assertEnabled(target, label) {
    const isDisabled = await target
      .evaluate((el) => Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true')
      .catch(() => false);
    if (isDisabled) throw new Error(`target is disabled (${label})`);
  }

  async function resolveClickTarget(cmd) {
    const { words, flags } = cmd;
    if (flags.testid) return await pick(page.getByTestId(String(flags.testid)), flags);
    if (flags.css) return await pick(page.locator(String(flags.css)), flags);

    const token = words[0];
    if (!token) throw new Error('specify what to click: @ref, text, --testid, or --css');

    const refNum = parseRefToken(token);
    if (refNum !== null) return await locatorForRef(refNum);

    const exact = Boolean(flags.exact);
    if (flags.role) {
      return await pick(page.getByRole(String(flags.role), { name: token, exact }), flags);
    }

    // Prioritize interactive roles over static headings/paragraphs.
    const interactiveRoles = ['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch', 'option'];
    for (const exactPass of exact ? [true] : [true, false]) {
      for (const role of interactiveRoles) {
        const hit = await pick(page.getByRole(role, { name: token, exact: exactPass }), flags);
        if (hit) return hit;
      }
    }

    // Fallback to visible text (exact first, then substring unless --exact).
    const exactText = await pick(page.getByText(token, { exact: true }), flags);
    if (exactText) return exactText;
    if (!exact) {
      const partialText = await pick(page.getByText(token), flags);
      if (partialText) return partialText;
    }
    return null;
  }

  const commands = {
    async open({ words }) {
      const p = words[0] || '/';
      if (/^[a-z]+:/i.test(p)) throw new Error(`open takes a path on ${origin}, not a full URL`);
      await page.goto(`${origin}${p.startsWith('/') ? p : `/${p}`}`, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
      await refreshRefs();
      await reapplyActivePatch();
      return page.url();
    },

    async inspect({ flags }) {
      const items = await refreshRefs();
      return formatInspectResult(items, { json: Boolean(flags.json) });
    },

    async text({ words }) {
      const max = Math.min(Number(words[0]) || MAX_TEXT_CHARS, MAX_TEXT_CHARS);
      const t = await page.evaluate(browserActiveLayerText);
      return t.length > max ? `${t.slice(0, max)}\n… (${t.length - max} more chars)` : t;
    },

    async click(cmd) {
      const target = await resolveClickTarget(cmd);
      if (!target) {
        throw new Error(`nothing visible to click for ${JSON.stringify(cmd.words[0] ?? cmd.flags)}`);
      }
      // Fail fast on disabled controls instead of hanging 10s.
      const label = cmd.words[0] ?? JSON.stringify(cmd.flags);
      await assertEnabled(target, label);
      const before = page.url();
      await target.click();
      await page.waitForTimeout(250);
      await refreshIfUrlChanged(before);
      return 'clicked';
    },

    async 'double-click'(cmd) {
      const target = await resolveClickTarget(cmd);
      if (!target) {
        throw new Error(`nothing visible to double-click for ${JSON.stringify(cmd.words[0] ?? cmd.flags)}`);
      }
      const gap = readDelay(cmd.flags, 'gap-ms', 50);
      const label = cmd.words[0] ?? JSON.stringify(cmd.flags);
      await assertEnabled(target, label);
      const before = page.url();
      await target.click();
      await page.waitForTimeout(gap);
      await target.click();
      await refreshIfUrlChanged(before);
      return `double-clicked (${gap}ms gap)`;
    },

    async 'click-then'(cmd) {
      const firstWord = cmd.words[0];
      const secondWord = cmd.words[1];
      if (!firstWord || !secondWord) {
        throw new Error('click-then needs two targets: click-then <@ref|text> --after-ms <ms> <@ref|text>');
      }
      const after = readDelay(cmd.flags, 'after-ms', 150);
      const flags = { ...cmd.flags };
      delete flags['after-ms'];
      delete flags['gap-ms'];
      delete flags.testid;
      delete flags.css;
      const first = await resolveClickTarget({ words: [firstWord], flags });
      const second = await resolveClickTarget({ words: [secondWord], flags });
      if (!first) throw new Error(`nothing visible to click for ${JSON.stringify(firstWord)}`);
      if (!second) throw new Error(`nothing visible to click for ${JSON.stringify(secondWord)}`);
      await assertEnabled(first, firstWord);
      await assertEnabled(second, secondWord);
      const before = page.url();
      await first.click();
      await page.waitForTimeout(after);
      await second.click();
      await refreshIfUrlChanged(before);
      return `clicked ${firstWord} then ${secondWord} after ${after}ms`;
    },

    async fill({ words, flags }) {
      let target = null;
      let value = '';
      if (flags.testid || flags.css) {
        const field = flags.testid ? page.getByTestId(String(flags.testid)) : page.locator(String(flags.css));
        value = words[0] ?? '';
        target = await pick(field, flags);
      } else {
        const [first, v = ''] = words;
        const refNum = parseRefToken(first);
        if (refNum !== null) {
          value = v;
          target = await locatorForRef(refNum);
        } else {
          value = v;
          const field = page.getByLabel(first).or(page.getByPlaceholder(first));
          target = await pick(field, flags);
        }
      }
      if (!target) throw new Error('no visible field matches');
      const isDisabled = await target
        .evaluate((el) => Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true')
        .catch(() => false);
      if (isDisabled) throw new Error('field is disabled');
      await target.fill(value);
      return 'filled';
    },

    async press({ words }) {
      const before = page.url();
      await page.keyboard.press(words[0] || 'Enter');
      await refreshIfUrlChanged(before);
      return 'pressed';
    },

    async scroll({ words }) {
      const dy = Number(words[0]) || 600;
      const scrolledInner = await page.evaluate((delta) => {
        const vh = window.innerHeight;
        let best = null;
        let bestDelta = 0;
        for (const el of document.querySelectorAll('*')) {
          const st = window.getComputedStyle(el);
          if (st.overflowY !== 'auto' && st.overflowY !== 'scroll') continue;
          const d = el.scrollHeight - el.clientHeight;
          if (d > bestDelta && el.clientHeight > vh * 0.3) {
            bestDelta = d;
            best = el;
          }
        }
        if (best) {
          best.scrollTop += delta;
          return true;
        }
        return false;
      }, dy);
      if (!scrolledInner) {
        await page.mouse.wheel(0, dy);
      }
      await page.waitForTimeout(200);
      return 'scrolled';
    },

    async back() {
      await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
      await refreshRefs();
      await reapplyActivePatch();
      return page.url();
    },

    async reload() {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await refreshRefs();
      await reapplyActivePatch();
      return page.url();
    },

    async wait({ words, flags }) {
      if (flags.idle) {
        await page.waitForLoadState('networkidle', { timeout: MAX_WAIT_MS }).catch(() => undefined);
        return 'idle';
      }
      if (flags.text) {
        await page.getByText(String(flags.text)).first().waitFor({ state: 'visible', timeout: MAX_WAIT_MS });
        return 'visible';
      }
      if (flags.gone) {
        await page.getByText(String(flags.gone)).first().waitFor({ state: 'hidden', timeout: MAX_WAIT_MS });
        return 'gone';
      }
      await page.waitForTimeout(Math.min(Number(words[0]) || 1000, MAX_WAIT_MS));
      return 'waited';
    },

    async audit() {
      const result = await page.evaluate(browserAuditLayout, viewport.isMobile);
      return JSON.stringify(result, null, 2);
    },

    async 'inject-css'(cmd) {
      const css = readDriverText(cmd.words[0], { label: 'inject-css', maxBytes: PATCH_CSS_BYTES });
      if (!css.trim()) throw driverUserError('inject-css file is empty');
      rememberPatch({
        css,
        operations: [],
        sources: [cmd.words[0]],
        finding: cmd.flags.finding,
      });
      const applied = await reapplyActivePatch();
      return formatPatchResult('injected', applied);
    },

    async patch(cmd) {
      if (cmd.flags.clear === true) {
        activePatch = null;
        await page.evaluate(browserClearLivePatch).catch(() => undefined);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await refreshRefs();
        return 'cleared patch and reloaded';
      }
      let css = '';
      let operations = [];
      let finding = cmd.flags.finding;
      const sources = [];
      const positional = cmd.words[0];
      if (positional) {
        const text = readDriverText(positional, {
          label: 'patch',
          maxBytes: positional.endsWith('.json') ? PATCH_JSON_BYTES : PATCH_CSS_BYTES,
        });
        if (positional.endsWith('.json')) {
          const parsed = parsePatchDocument(text);
          css = parsed.css;
          operations = parsed.operations;
          if (finding == null) finding = parsed.finding;
        } else {
          css = text;
        }
        sources.push(positional);
      }
      if (typeof cmd.flags.css === 'string') {
        css = readDriverText(cmd.flags.css, { label: 'patch css', maxBytes: PATCH_CSS_BYTES });
        sources.push(cmd.flags.css);
      }
      if (typeof cmd.flags.dom === 'string') {
        const text = readDriverText(cmd.flags.dom, { label: 'patch dom', maxBytes: PATCH_JSON_BYTES });
        operations = parsePatchDocument(text).operations;
        if (!operations.length) throw driverUserError('patch dom file has no operations');
        sources.push(cmd.flags.dom);
      }
      if (!positional && cmd.flags.css == null && cmd.flags.dom == null) {
        const parsed = parsePatchDocument(cmd.stdin || '');
        css = parsed.css;
        operations = parsed.operations;
        if (finding == null) finding = parsed.finding;
        sources.push('stdin');
      }
      rememberPatch({ css, operations, sources, finding });
      const applied = await reapplyActivePatch();
      return formatPatchResult('patched', applied);
    },

    async viewport({ words }) {
      const spec = words[0];
      if (!spec) throw driverUserError('viewport needs a preset or WxH (e.g. iphone-se or 1280x800)');
      const next = resolveViewport(spec);
      if (typeof page.setViewportSize !== 'function') {
        throw driverUserError('this browser cannot resize the viewport');
      }
      await page.setViewportSize({ width: next.width, height: next.height });
      viewport = next;
      return `${next.name} (${next.width}x${next.height})`;
    },

    async mockup(cmd) {
      const htmlFile = cmd.words[0];
      const html = readDriverText(htmlFile, { label: 'mockup', maxBytes: PATCH_HTML_BYTES });
      if (!html.trim()) throw driverUserError('mockup HTML file is empty');
      const cssFile = typeof cmd.flags.css === 'string' ? cmd.flags.css : '';
      const css = cssFile ? readDriverText(cssFile, { label: 'mockup css', maxBytes: PATCH_CSS_BYTES }) : '';
      const finding = requireFindingId(cmd.flags.finding, { required: true });
      const shotName = (typeof cmd.flags.shot === 'string' && cmd.flags.shot) || cmd.words[1] || `mockup-${finding}`;
      const located = pageRoute();
      const composed = composeMockupHtml(html, css);
      try {
        await page.setContent(composed, { waitUntil: 'domcontentloaded' });
        const written = await writeShot({
          name: shotName,
          full: true,
          capture: 'mockup',
          finding,
          mockup: { html: htmlFile, css: cssFile || null },
          routeOverride: located.route,
          urlOverride: located.url,
          recordNavigation: false,
        });
        return written.result;
      } finally {
        await page.goto(located.url, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
        await refreshRefs().catch(() => undefined);
        await reapplyActivePatch().catch(() => undefined);
      }
    },

    async shot({ words, flags }) {
      const flagged = requireFindingId(flags.finding);
      const capture = activePatch ? 'after' : 'before';
      const written = await writeShot({
        name: words[0],
        full: Boolean(flags.full),
        capture,
        finding: flagged ?? activePatch?.finding ?? null,
        recordNavigation: capture === 'before',
      });
      return written.result;
    },

    async netlog({ words, flags }) {
      await settleNetwork();
      const limit = Number(words[0]) || 20;
      const list = netlog.list({ limit, errorsOnly: Boolean(flags.errors) });
      if (flags.json) return JSON.stringify(list, null, 2);
      if (!list.length) return 'none';
      return list
        .map((e) => {
          const faultTag = e.injected ? ` [injected:${e.faultReason}]` : '';
          const preview = e.errorPreview ? ` :: ${e.errorPreview.replace(/\s+/g, ' ').slice(0, 120)}` : '';
          return `#${e.id} ${e.status || 'ERR'} ${e.method} ${e.url} (${e.durationMs}ms)${faultTag}${preview}`;
        })
        .join('\n');
    },

    async errors({ flags }) {
      if (flags.clear) {
        errorLog.clear();
        return 'cleared';
      }
      const list = errorLog.read({ all: Boolean(flags.all) });
      return list.length ? list.join('\n') : 'none';
    },

    async eval({ words }) {
      const result = await page.evaluate(words.join(' '));
      return typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    },

    async where() {
      return `${page.url()}\n${await page.title()}`;
    },

    async note(cmd) {
      try {
        if (!runDir) throw new Error('drive note requires the driver to be started with --run-dir');
        if (cmd.flags.json !== undefined) {
          const source = cmd.flags.json === true || (typeof cmd.flags.json === 'string' && !cmd.flags.json.trim())
            ? cmd.stdin
            : cmd.flags.json;
          const finding = appendFinding(runDir, parseFindingJson(source), { slot });
          return JSON.stringify(finding);
        }
        const text = cmd.words.length > 0 ? cmd.words.join(' ') : String(cmd.stdin || '').trim();
        if (!text) throw new Error('note requires text or --json <object>');
        const entry = appendFinding(runDir, { note: text, ts: new Date().toISOString() }, { slot });
        return JSON.stringify(entry);
      } catch (err) {
        if (err && typeof err === 'object') err.expose = true;
        throw err;
      }
    },

    async sync({ words, flags }) {
      const fail = (message) => {
        const err = new Error(message);
        err.expose = true;
        throw err;
      };
      if (!controlUrl) fail('drive sync requires the driver to be started with --control-url');
      const sub = words[0];
      const name = words[1];
      if (words.length > 2 || (sub !== 'signal' && sub !== 'wait') || !name) {
        fail('sync requires "signal <name>" or "wait <name> [--timeout <ms>]"');
      }
      const unexpected = Object.keys(flags).filter((key) => !(sub === 'wait' && key === 'timeout'));
      if (unexpected.length) fail(`sync ${sub} does not take --${unexpected[0]}`);
      let timeoutMs = 0;
      if (sub === 'wait') {
        try {
          timeoutMs = parseSyncTimeout(flags.timeout);
        } catch (err) {
          fail(err.message);
        }
      }
      const base = String(controlUrl).replace(/\/+$/, '');
      let response;
      try {
        response = await fetch(`${base}/_ptal/sync/${sub}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(sub === 'wait' ? { slot, name, timeoutMs } : { slot, name }),
          signal: AbortSignal.timeout(sub === 'wait' ? timeoutMs + 5_000 : 5_000),
        });
      } catch (err) {
        fail(`sync ${sub} failed: ${err?.cause?.code || err.message}`);
      }
      let payload = {};
      try {
        payload = await response.json();
      } catch {
        payload = {};
      }
      if (!response.ok || payload.ok === false) {
        fail(payload.error || `sync ${sub} failed (${response.status})`);
      }
      if (sub === 'signal') {
        return payload.already ? `${name} already signaled by ${payload.signaledBy}` : `signaled ${name}`;
      }
      return `${name} signaled by ${payload.signaledBy} (waited ${payload.waitedMs}ms)`;
    },

    async batch(cmd) {
      const { steps, jsonOut } = resolveBatchInput(cmd);
      const started = Date.now();
      const entries = [];
      for (const argv of steps) {
        const step = parseCommand(argv);
        const stepStarted = Date.now();
        const stepSeq = reserveTraceSeq();
        let stepUrlBefore = '';
        try {
          stepUrlBefore = page.url();
        } catch {
          stepUrlBefore = '';
        }
        if (step.action === 'batch') {
          entries.push({ ok: false, command: argv, error: 'batch cannot contain nested batch' });
          traceAction({
            seq: stepSeq,
            action: step.action,
            args: argv.slice(1),
            ok: false,
            startedAt: stepStarted,
            urlBefore: stepUrlBefore,
          });
          break;
        }
        const stepFn = commands[step.action];
        if (!stepFn) {
          entries.push({ ok: false, command: argv, error: `unknown command "${step.action}"` });
          traceAction({
            seq: stepSeq,
            action: step.action,
            args: argv.slice(1),
            ok: false,
            startedAt: stepStarted,
            urlBefore: stepUrlBefore,
          });
          break;
        }
        try {
          const result = await stepFn(step);
          entries.push({ ok: true, command: argv, result });
          if (step.action !== 'shot' && step.action !== 'errors' && step.action !== 'netlog') {
            rememberAction({
              action: step.action,
              args: argv.slice(1),
              ts: new Date().toISOString(),
              ok: true,
            });
          }
          traceAction({
            seq: stepSeq,
            action: step.action,
            args: argv.slice(1),
            ok: true,
            startedAt: stepStarted,
            urlBefore: stepUrlBefore,
            result,
          });
          console.log(`[${new Date().toISOString()}] batch:${step.action} ok`);
        } catch (err) {
          const message = String(err?.message || err);
          entries.push({ ok: false, command: argv, error: message });
          rememberAction({
            action: step.action,
            args: argv.slice(1),
            ts: new Date().toISOString(),
            ok: false,
          });
          traceAction({
            seq: stepSeq,
            action: step.action,
            args: argv.slice(1),
            ok: false,
            startedAt: stepStarted,
            urlBefore: stepUrlBefore,
          });
          console.log(`[${new Date().toISOString()}] batch:${step.action} failed: ${message.split('\n')[0]}`);
          break;
        }
      }
      const elapsedMs = Date.now() - started;
      const report = formatBatchReport(entries, elapsedMs, { json: jsonOut, planned: steps.length });
      if (entries.some((entry) => !entry.ok) || entries.length !== steps.length) {
        const err = new Error(report);
        err.expose = true;
        err.code = 'BATCH_FAILED';
        throw err;
      }
      return report;
    },
  };

  let queue = Promise.resolve();
  const server = http.createServer((req, res) => {
    const reply = (status, body) => {
      if (res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/health') {
      return reply(200, { ok: true, slot, viewport, origin, storageState: Boolean(storageStatePath) });
    }
    if (req.method !== 'POST' || req.url !== '/cmd') return reply(404, { ok: false, error: 'not found' });
    if (!tokensMatch(req.headers['x-ptal-token'], token)) {
      return reply(403, { ok: false, error: 'invalid slot token' });
    }
    let raw = '';
    let tooBig = false;
    req.on('data', (c) => {
      if (tooBig) return;
      raw += c;
      // Batch payloads are one request; allow more than a single short command.
      if (raw.length > 1_000_000) {
        tooBig = true;
        reply(413, { ok: false, error: 'command body too large' });
        req.destroy();
      }
    });
    req.on('end', () => {
      if (tooBig) return;
      queue = queue.then(async () => {
        let parsed;
        let cmd;
        try {
          parsed = JSON.parse(raw);
          cmd = parseCommand(parsed.argv ?? []);
          cmd.stdin = typeof parsed.stdin === 'string' ? parsed.stdin : '';
        } catch {
          return reply(400, { ok: false, error: 'bad request' });
        }
        const fn = commands[cmd.action];
        if (!fn) return reply(400, { ok: false, error: `unknown command "${cmd.action}"` });
        const startedAt = Date.now();
        const actionSeq = cmd.action === 'batch' ? null : reserveTraceSeq();
        let urlBefore = '';
        try {
          urlBefore = page.url();
        } catch {
          urlBefore = '';
        }
        const actionArgs = parsed.argv?.slice(1) ?? [];
        try {
          const result = await fn(cmd);
          if (
            cmd.action !== 'shot' &&
            cmd.action !== 'errors' &&
            cmd.action !== 'netlog' &&
            cmd.action !== 'batch'
          ) {
            rememberAction({
              action: cmd.action,
              args: actionArgs,
              ts: new Date().toISOString(),
              ok: true,
            });
          }
          if (cmd.action !== 'batch') {
            traceAction({
              seq: actionSeq,
              action: cmd.action,
              args: actionArgs,
              ok: true,
              startedAt,
              urlBefore,
              result,
            });
          }
          console.log(`[${new Date().toISOString()}] ${cmd.action} ok`);
          reply(200, { ok: true, result, url: page.url() });
        } catch (err) {
          if (cmd.action !== 'batch') {
            rememberAction({
              action: cmd.action,
              args: actionArgs,
              ts: new Date().toISOString(),
              ok: false,
            });
            traceAction({
              seq: actionSeq,
              action: cmd.action,
              args: actionArgs,
              ok: false,
              startedAt,
              urlBefore,
            });
          }
          const rawMessage = String(err?.message || err);
          console.log(`[${new Date().toISOString()}] ${cmd.action} failed: ${rawMessage.split('\n')[0]}`);
          const errorText = err?.expose ? rawMessage : rawMessage.split('\n')[0];
          const body = { ok: false, error: errorText, url: page.url() };
          if (err?.inspect) body.inspect = err.inspect;
          reply(200, body);
        }
      }).catch((err) => {
        console.error(`[driver] ${String(err?.message || err).split('\n')[0]}`);
      });
    });
  });

  server.on('clientError', (_err, socket) => {
    socket.destroy();
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  server.on('error', (err) => {
    console.error(`[driver] ${err.message}`);
  });
  const boundPort = server.address().port;
  console.log(
    `ptal driver ${slot} on :${boundPort} -> ${origin} (${viewport.name}, ${locale}, ${colorScheme})`,
  );

  return {
    port: boundPort,
    token,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 500);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (browser) await browser.close().catch(() => undefined);
    },
  };
}

async function serve(args) {
  const handle = await startDriverServer(args);
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await handle.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > 1_000_000) throw new Error('batch stdin exceeds 1MB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function send(args) {
  const port = Number(argValue(args, '--port'));
  const token = argValue(args, '--token');
  const sep = args.indexOf('--');
  const argv = sep >= 0 ? args.slice(sep + 1) : [];
  if (!argv.length) {
    const header = fs.readFileSync(new URL(import.meta.url), 'utf8').match(/Commands:[\s\S]*?\*\//);
    console.log(header ? header[0].replace(/^ \* ?/gm, '').replace(/\*\/$/, '').trim() : 'ptal driver');
    return;
  }
  const payload = { argv };
  if (commandReadsStdin(argv)) payload.stdin = await readStdin();
  const res = await fetch(`http://127.0.0.1:${port}/cmd`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-PTAL-Token': token },
    body: JSON.stringify(payload),
  }).catch((err) => {
    throw new Error(`the browser for this slot isn't running (${err.cause?.code ?? err.message})`);
  });
  const body = await res.json();
  if (!body.ok) {
    console.error(`error: ${body.error}${body.url ? `\n(at ${body.url})` : ''}`);
    process.exit(1);
  }
  console.log(body.result);
}

const [mode, ...rest] = process.argv.slice(2);
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (mode === 'serve') await serve(rest);
    else if (mode === 'send') await send(rest);
    else {
      console.log('usage: node src/driver.mjs serve|send ...');
      process.exit(2);
    }
  } catch (err) {
    console.error(`[driver] ${err.message}`);
    process.exit(1);
  }
}
