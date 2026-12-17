/**
 * Unified run timeline and the UX log pass.
 *
 * `autoqa timeline` merges driver actions, netlog, console errors, the server
 * log, and faults into one time-ordered stream and writes `timeline.jsonl`.
 * `autoqa timeline analyze` reads that stream and appends candidate findings.
 * Those candidates are not a verdict: merge, the ledger, the advocate, and
 * adjudication still run.
 */

import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_CONFIG_FILE, loadConfig } from './config.mjs';
import { appendFinding, fingerprintKey, prepareCandidate, readFindings } from './findings.mjs';

export const TIMELINE_FILE = 'timeline.jsonl';
export const TRACE_FILE = 'trace.jsonl';
export const FAULTS_FILE = 'faults.jsonl';

/** An action or the request it waited on is slow when it takes longer than this. */
export const SLOW_ACTION_MS = 1000;
export const RETRY_STORM_COUNT = 3;
export const RETRY_STORM_WINDOW_MS = 5000;

const USER_ACTIONS = new Set([
  'open',
  'click',
  'double-click',
  'click-then',
  'fill',
  'press',
  'scroll',
  'back',
  'reload',
]);

const STATIC_PATH = /\.(?:js|mjs|css|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|eot)$/i;
const SLOT_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const OWN_SLACK_MS = 50;

const SOURCE_FOR_KIND = {
  action: 'driver',
  request: 'netlog',
  console: 'console',
  server: 'server',
  fault: 'fault',
  finding: 'finding',
};

const TIMELINE_HELP = `autoqa timeline — merge a run into one time-ordered stream

Usage:
  autoqa timeline [--run-dir <dir>] [--slot <id>] [--json]
  autoqa timeline analyze [--run-dir <dir>] [--slot <id>] [--json]

Merges driver actions, netlog, console errors, the server log, and faults.
Writes <runDir>/timeline.jsonl (the full stream). --slot limits what is printed
to that slot; server lines that name no slot stay, because the backend is shared.
--json prints a JSON array.

analyze appends candidate findings for:
  - slow actions (more than 1s with no feedback)
  - silent failures
  - retry storms
  - errors from the real backend (not injected)
  - surprising redirects

Candidates stay status "candidate". decision_ref and advocate stay null.
This pass does not verdict a finding.

Schema: skills/autoqa/references/timeline.md
`;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function usableSlot(slot) {
  return typeof slot === 'string' && SLOT_ID.test(slot);
}

function oneLine(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function timestampFrom(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

export function pathnameOf(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '/';
  try {
    const url = raw.includes('://') ? new URL(raw) : new URL(raw, 'http://127.0.0.1');
    const pathName = url.pathname || '/';
    return pathName.startsWith('/') ? pathName : `/${pathName}`;
  } catch {
    const cut = raw.split('?')[0].split('#')[0].trim();
    if (!cut) return '/';
    return cut.startsWith('/') ? cut : `/${cut}`;
  }
}

function normalizePath(pathname) {
  const pathName = pathnameOf(pathname);
  if (pathName.length > 1 && pathName.endsWith('/')) return pathName.slice(0, -1);
  return pathName;
}

function screenOf(value) {
  return normalizePath(value).replace(/\s+/g, '').slice(0, 200) || '/';
}

function requestComponent(method, urlPath) {
  const bare = normalizePath(urlPath)
    .replace(/^\//, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const slug = (bare || 'root').slice(0, 80);
  return `request.${String(method || 'get').toLowerCase()}.${slug}`.slice(0, 120);
}

function isStaticRequest(url) {
  return STATIC_PATH.test(pathnameOf(url));
}

function eventTime(event) {
  const parsed = Date.parse(event?.ts);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function requestStart(event) {
  return eventTime(event) - (Number(event.durationMs) || 0);
}

function readJsonLines(file, label) {
  const text = fs.readFileSync(file, 'utf8');
  const rows = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    try {
      const value = JSON.parse(lines[i]);
      if (!isPlainObject(value)) {
        throw new Error('expected an object');
      }
      rows.push({ value, line: i + 1 });
    } catch (err) {
      throw new Error(`${label}:${i + 1} is not JSON (${err.message})`);
    }
  }
  return rows;
}

/**
 * Append one structured driver event to `<runDir>/slots/<slot>/trace.jsonl`.
 * No-op when the driver was started without `--run-dir`.
 */
export function appendSlotTrace(runDir, slot, event) {
  if (!runDir || !slot || !isPlainObject(event) || !event.kind) return;
  const dir = path.join(path.resolve(runDir), 'slots', String(slot));
  fs.mkdirSync(dir, { recursive: true });
  const record = {
    ...event,
    ts: event.ts || new Date().toISOString(),
    slot: String(slot),
    source: event.source || SOURCE_FOR_KIND[event.kind] || event.kind,
  };
  if (record.seq == null) delete record.seq;
  fs.appendFileSync(path.join(dir, TRACE_FILE), `${JSON.stringify(record)}\n`);
}

function compareTimeline(a, b, indexA, indexB) {
  const time = eventTime(a) - eventTime(b);
  if (time !== 0) return time;
  const seqA = Number.isInteger(a.seq) ? a.seq : Number.MAX_SAFE_INTEGER;
  const seqB = Number.isInteger(b.seq) ? b.seq : Number.MAX_SAFE_INTEGER;
  if (seqA !== seqB) return seqA - seqB;
  return indexA - indexB;
}

export function sortTimeline(events) {
  return events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => compareTimeline(a.event, b.event, a.index, b.index))
    .map(({ event }) => event);
}

function asArgs(value) {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => String(entry));
}

function normalizeTrace(raw, slot, line) {
  const kind = raw.kind;
  const event = {
    ts: timestampFrom(raw.ts) || new Date(0).toISOString(),
    seq: Number.isInteger(raw.seq) ? raw.seq : undefined,
    slot: usableSlot(raw.slot) ? raw.slot : (usableSlot(slot) ? slot : null),
    source: raw.source || SOURCE_FOR_KIND[kind] || 'driver',
    kind,
    ref: `slots/${slot}/${TRACE_FILE}:${line}`,
  };
  if (event.seq === undefined) delete event.seq;
  if (kind === 'action') {
    return {
      ...event,
      source: 'driver',
      action: String(raw.action || ''),
      args: asArgs(raw.args),
      ok: Boolean(raw.ok),
      durationMs: Math.max(0, Number(raw.durationMs) || 0),
      urlBefore: typeof raw.urlBefore === 'string' ? raw.urlBefore : '',
      url: typeof raw.url === 'string' ? raw.url : '',
    };
  }
  if (kind === 'request') {
    return {
      ...event,
      source: 'netlog',
      id: Number(raw.id) || 0,
      method: String(raw.method || 'GET').toUpperCase(),
      url: String(raw.url || ''),
      status: Number(raw.status) || 0,
      durationMs: Math.max(0, Number(raw.durationMs) || 0),
      injected: Boolean(raw.injected),
      faultReason: raw.faultReason ? String(raw.faultReason) : null,
      errorPreview: raw.errorPreview ? String(raw.errorPreview).slice(0, 500) : null,
    };
  }
  if (kind === 'console') {
    return {
      ...event,
      source: 'console',
      message: String(raw.message || ''),
    };
  }
  if (kind === 'finding') {
    return {
      ...event,
      source: 'finding',
      id: String(raw.id || ''),
      category: raw.category ? String(raw.category) : null,
      severity: raw.severity ? String(raw.severity) : null,
      status: raw.status ? String(raw.status) : 'candidate',
    };
  }
  return event;
}

function readTraces(runDir) {
  const slotsDir = path.join(runDir, 'slots');
  if (!fs.existsSync(slotsDir)) return [];
  const events = [];
  const names = fs.readdirSync(slotsDir).sort((a, b) => a.localeCompare(b));
  for (const name of names) {
    const file = path.join(slotsDir, name, TRACE_FILE);
    if (!fs.existsSync(file)) continue;
    for (const row of readJsonLines(file, `slots/${name}/${TRACE_FILE}`)) {
      events.push(normalizeTrace(row.value, name, row.line));
    }
  }
  return events;
}

function readFaults(runDir) {
  const file = path.join(runDir, FAULTS_FILE);
  if (!fs.existsSync(file)) return [];
  return readJsonLines(file, FAULTS_FILE).map(({ value, line }) => ({
    ts: timestampFrom(value.ts) || new Date(0).toISOString(),
    slot: usableSlot(value.slot) ? value.slot : null,
    source: 'fault',
    kind: 'fault',
    method: value.method ? String(value.method).toUpperCase() : '',
    path: value.path ? pathnameOf(value.path) : '',
    action: value.action ? String(value.action) : '',
    status: Number(value.status) || 0,
    delayMs: Math.max(0, Number(value.delayMs) || 0),
    reason: value.reason ? String(value.reason) : '',
    ref: `${FAULTS_FILE}:${line}`,
  }));
}

function serverLevel(message, hinted) {
  if (hinted) return hinted;
  if (/\b(FATAL|ERROR|Error:|unhandled|exception)\b/.test(message)) return 'error';
  if (/\b5\d\d\b/.test(message)) return 'error';
  return 'info';
}

function parseServerLine(line, lineNo, fallbackMs, logName) {
  let rest = line;
  let ts = null;
  const bracket = line.match(/^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]\s*(.*)$/);
  const bare = line.match(/^(\d{4}-\d{2}-\d{2}T\S+)\s+(.*)$/);
  if (bracket) {
    ts = timestampFrom(bracket[1]);
    rest = bracket[2];
  } else if (bare) {
    ts = timestampFrom(bare[1]);
    rest = bare[2];
  }

  let message = rest;
  let hinted = null;
  if (line.startsWith('{')) {
    try {
      const obj = JSON.parse(line);
      ts = timestampFrom(obj.time ?? obj.ts ?? obj.timestamp) || ts;
      message = String(obj.msg ?? obj.message ?? message);
      const level = obj.level ?? obj.severity;
      if (typeof level === 'number') hinted = level >= 50 ? 'error' : 'info';
      else if (typeof level === 'string' && /fatal|error|critical/i.test(level)) hinted = 'error';
      else if (typeof level === 'string') hinted = 'info';
    } catch {
      message = rest;
    }
  }

  const http = String(message).match(/\b(GET|POST|PUT|PATCH|DELETE|HEAD)\s+(\/\S*)\s+(\d{3})\b/i);
  if (http && Number(http[3]) >= 500) hinted = 'error';

  return {
    ts: ts || new Date(fallbackMs + lineNo).toISOString(),
    slot: null,
    source: 'server',
    kind: 'server',
    line: lineNo,
    level: serverLevel(String(message), hinted),
    message: String(message).trim(),
    method: http ? http[1].toUpperCase() : '',
    path: http ? pathnameOf(http[2]) : '',
    status: http ? Number(http[3]) : 0,
    ref: `${logName}:${lineNo}`,
  };
}

function readServerLog(runDir, logFile) {
  const logName = path.basename(logFile || 'server.log');
  const file = path.isAbsolute(logFile || '') ? logFile : path.join(runDir, logName);
  if (!fs.existsSync(file)) return [];
  let fallbackMs = Date.now();
  try {
    fallbackMs = fs.statSync(file).mtimeMs;
  } catch {
    fallbackMs = Date.now();
  }
  const text = fs.readFileSync(file, 'utf8');
  const events = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    events.push(parseServerLine(lines[i], i + 1, fallbackMs, logName));
  }
  return events;
}

function findingEvent(finding, ts) {
  return {
    ts,
    slot: finding.slot,
    source: 'finding',
    kind: 'finding',
    id: finding.id,
    category: finding.category,
    severity: finding.severity,
    status: finding.status,
  };
}

function readFindingEvents(runDir, seenIds, baseMs) {
  let findings = [];
  try {
    findings = readFindings(runDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const events = [];
  let extra = 0;
  for (const finding of findings) {
    if (!finding.id || seenIds.has(finding.id)) continue;
    extra += 1;
    events.push(findingEvent(finding, new Date(baseMs + extra).toISOString()));
  }
  return events;
}

/**
 * Build the merged stream for a run directory. Does not write `timeline.jsonl`.
 */
export function buildTimeline(runDir, { logFile = 'server.log' } = {}) {
  const dir = path.resolve(runDir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`run directory does not exist: ${dir}`);
  }
  const traced = readTraces(dir);
  const faults = readFaults(dir);
  const server = readServerLog(dir, logFile);
  const seenFindings = new Set(traced.filter((event) => event.kind === 'finding' && event.id).map((event) => event.id));
  const baseMs = [...traced, ...faults, ...server].reduce((max, event) => Math.max(max, eventTime(event)), 0);
  const findings = readFindingEvents(dir, seenFindings, baseMs || Date.now());
  return sortTimeline([...traced, ...faults, ...server, ...findings]);
}

/** Keep one slot's events. Server lines that name no slot stay (shared backend). */
export function filterTimeline(events, slot) {
  if (!slot) return events;
  return events.filter((event) => event.slot === slot || event.slot == null);
}

export function writeTimeline(runDir, events) {
  const file = path.join(path.resolve(runDir), TIMELINE_FILE);
  const body = events.map((event) => JSON.stringify(event)).join('\n');
  fs.writeFileSync(file, body ? `${body}\n` : '');
  return file;
}

function formatArgs(args) {
  return (args || []).join(' ');
}

export function formatTimelineLine(event) {
  const slot = event.slot || '-';
  if (event.kind === 'action') {
    const args = formatArgs(event.args);
    const mark = event.ok ? 'ok' : 'failed';
    return `${event.ts}  ${slot}  action  ${event.action}${args ? ` ${args}` : ''}  ${mark}  ${event.durationMs}ms`;
  }
  if (event.kind === 'request') {
    const fault = event.injected ? `  injected:${event.faultReason || 'fault'}` : '';
    const status = event.status || 'ERR';
    return `${event.ts}  ${slot}  request  #${event.id}  ${status} ${event.method} ${event.url}  ${event.durationMs}ms${fault}`;
  }
  if (event.kind === 'console') {
    return `${event.ts}  ${slot}  console  ${event.message}`;
  }
  if (event.kind === 'server') {
    return `${event.ts}  ${slot}  server  ${event.ref}  ${event.level}  ${event.message}`;
  }
  if (event.kind === 'fault') {
    const target = [event.method, event.path].filter(Boolean).join(' ');
    return `${event.ts}  ${slot}  fault  ${target}  ${event.reason || event.action || 'fault'}  ${event.status || event.delayMs || ''}`.trimEnd();
  }
  if (event.kind === 'finding') {
    return `${event.ts}  ${slot}  finding  ${event.id}  ${event.category || ''}  ${event.severity || ''}  ${event.status || ''}`.replace(/\s+/g, ' ').trim();
  }
  return `${event.ts}  ${slot}  ${event.kind}`;
}

export function formatTimeline(events) {
  return events.map(formatTimelineLine).join('\n');
}

function actionWindow(action) {
  const start = eventTime(action);
  return { start, end: start + (Number(action.durationMs) || 0) };
}

function owns(action, began, slack) {
  const { start, end } = actionWindow(action);
  return began >= start - slack && began <= end + slack;
}

function owningAction(request, actions) {
  const began = requestStart(request);
  const sameSlot = actions.filter((action) => action.slot === request.slot);
  const exact = sameSlot.filter((action) => owns(action, began, 0));
  const pool = exact.length ? exact : sameSlot.filter((action) => owns(action, began, OWN_SLACK_MS));
  let owner = null;
  for (const action of pool) {
    if (!owner || eventTime(action) >= eventTime(owner)) owner = action;
  }
  return owner;
}

function requestsDuring(action, requests) {
  return requests.filter((request) => owningAction(request, [action]) === action);
}

function consoleDuring(action, consoles) {
  const { start, end } = actionWindow(action);
  return consoles.some((entry) => {
    if (entry.slot !== action.slot) return false;
    const at = eventTime(entry);
    return at >= start - OWN_SLACK_MS && at <= end + OWN_SLACK_MS;
  });
}

function netlogId(request) {
  const id = Number(request?.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  return `#${id}`;
}

function draftFinding(fields) {
  if (!usableSlot(fields.slot)) return null;
  const netlogIds = [];
  for (const id of fields.netlogIds || []) {
    if (id && !netlogIds.includes(id)) netlogIds.push(id);
  }
  const logRefs = [];
  for (const ref of fields.logRefs || []) {
    if (ref && !logRefs.includes(ref)) logRefs.push(ref);
  }
  if (netlogIds.length + logRefs.length === 0) return null;
  const category = fields.category;
  return {
    slot: fields.slot,
    scenario: 'timeline',
    step: fields.step,
    category,
    severity: fields.severity,
    observed: oneLine(fields.observed, 2000),
    expected: oneLine(fields.expected, 2000),
    why_it_matters: oneLine(fields.why, 2000),
    suggested_fix: oneLine(fields.fix, 2000),
    risk: oneLine(fields.risk, 2000),
    evidence: {
      screenshots: [],
      netlog_ids: netlogIds.slice(0, 20),
      log_refs: logRefs.slice(0, 20),
    },
    fingerprint: {
      kind: category,
      screen: screenOf(fields.screen),
      component: oneLine(fields.component, 120),
      lens: oneLine(fields.lens, 80),
      claim: oneLine(fields.claim, 240),
      direction: fields.direction,
    },
    status: 'candidate',
    decision_ref: null,
    advocate: null,
  };
}

function isAborted(request) {
  if (request.status !== 0) return false;
  return /aborted|ERR_ABORTED|NS_BINDING_ABORTED|ERR_BLOCKED/i.test(request.errorPreview || '');
}

function failedRequest(request) {
  if (isAborted(request) || isStaticRequest(request.url)) return false;
  return request.status === 0 || request.status >= 400;
}

function slowFindings(events) {
  const actions = events.filter((event) => event.kind === 'action' && USER_ACTIONS.has(event.action));
  const requests = events.filter((event) => event.kind === 'request');
  const consoles = events.filter((event) => event.kind === 'console');
  const found = [];
  for (const action of actions) {
    if (!action.ok || action.durationMs <= SLOW_ACTION_MS) continue;
    if (consoleDuring(action, consoles)) continue;
    const slow = requestsDuring(action, requests).filter((request) => request.durationMs > SLOW_ACTION_MS && !isStaticRequest(request.url));
    if (!slow.length) continue;
    const worst = slow.reduce((best, request) => (request.durationMs > best.durationMs ? request : best), slow[0]);
    const pathName = screenOf(worst.url);
    const ids = slow.map(netlogId).filter(Boolean);
    const injected = worst.injected ? ` The delay was injected (${worst.faultReason || 'fault'}).` : '';
    const finding = draftFinding({
      slot: action.slot,
      step: 'slow-action',
      category: 'ux',
      severity: 'P2',
      observed: `${action.action} ${formatArgs(action.args)} took ${action.durationMs}ms with no feedback while ${worst.method} ${pathName} took ${worst.durationMs}ms.${injected}`,
      expected: 'An action that waits more than 1s shows feedback while it is in flight.',
      why: 'A wait over 1s with no feedback feels frozen and invites extra clicks.',
      fix: `Show a pending state until ${worst.method} ${pathName} finishes.`,
      risk: 'A pending state that never clears would hide a request that does not finish.',
      screen: pathName,
      component: requestComponent(worst.method, pathName),
      lens: 'feedback',
      claim: `slow ${worst.method} ${pathName} with no feedback`,
      direction: 'show-pending-state',
      netlogIds: ids,
      logRefs: ids.length ? [] : [action.ref],
    });
    if (finding) found.push({ finding, at: action.ts });
  }
  return found;
}

function silentFindings(events) {
  const actions = events.filter((event) => event.kind === 'action' && USER_ACTIONS.has(event.action));
  const requests = events.filter((event) => event.kind === 'request');
  const consoles = events.filter((event) => event.kind === 'console');
  const found = [];
  const seen = new Set();
  for (const action of actions) {
    if (!action.ok || consoleDuring(action, consoles)) continue;
    for (const request of requestsDuring(action, requests)) {
      if (!failedRequest(request)) continue;
      const pathName = screenOf(request.url);
      const key = `${action.slot}|${request.method}|${pathName}|${request.status}|${request.injected ? 'injected' : 'real'}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const injected = request.injected ? ` The failure was injected (${request.faultReason || 'fault'}).` : '';
      const status = request.status || 'ERR';
      const finding = draftFinding({
        slot: action.slot,
        step: 'silent-failure',
        category: 'ux',
        severity: 'P1',
        observed: `${request.method} ${pathName} returned ${status} during ${action.action} and the action still completed with no error shown.${injected}`,
        expected: 'A failed request surfaces an error the user can see.',
        why: 'A silent failure leaves the user thinking the action worked.',
        fix: `Show an error when ${request.method} ${pathName} fails and keep the user's input.`,
        risk: 'An error that covers the only recovery path can trap the user on the screen.',
        screen: pathName,
        component: requestComponent(request.method, pathName),
        lens: 'feedback',
        claim: `silent failure ${request.method} ${pathName} ${status}`,
        direction: 'surface-error',
        netlogIds: [netlogId(request)].filter(Boolean),
        logRefs: netlogId(request) ? [] : [request.ref || action.ref],
      });
      if (finding) found.push({ finding, at: request.ts || action.ts });
    }
  }
  return found;
}

function redirectFindings(events) {
  const actions = events.filter((event) => event.kind === 'action' && USER_ACTIONS.has(event.action));
  const requests = events.filter((event) => event.kind === 'request');
  const found = [];
  for (const action of actions) {
    if (!action.ok) continue;
    const finalPath = action.url ? normalizePath(action.url) : '';
    if (!finalPath) continue;
    let requested = '';
    let claim = '';
    if (action.action === 'open') {
      requested = normalizePath(action.args?.[0] || '/');
      if (requested !== finalPath) {
        claim = `open ${requested} redirected to ${finalPath}`;
      }
    }
    if (!claim) {
      const before = action.urlBefore && action.urlBefore !== 'about:blank' ? originOf(action.urlBefore) : '';
      const after = originOf(action.url);
      if (before && after && before !== after) {
        claim = `navigation left ${before} for ${after}`;
        requested = before;
      }
    }
    if (!claim) continue;
    const during = requestsDuring(action, requests);
    const ids = during.map(netlogId).filter(Boolean).slice(0, 5);
    const finding = draftFinding({
      slot: action.slot,
      step: 'surprising-redirect',
      category: 'ux',
      severity: 'P2',
      observed: claim.startsWith('open ')
        ? `open ${requested} ended on ${finalPath}.`
        : `${action.action} ended on ${action.url}.`,
      expected: claim.startsWith('open ')
        ? `open ${requested} stays on ${requested}.`
        : 'The action stays on the same origin.',
      why: 'An unexpected redirect drops the user into a flow they did not start.',
      fix: claim.startsWith('open ')
        ? `Send ${requested} to ${requested}, or explain the redirect before leaving.`
        : 'Stay on the slot origin unless the user asked to leave.',
      risk: 'Blocking a legitimate auth redirect can trap a signed-out user.',
      screen: finalPath,
      component: claim.startsWith('open ') ? 'navigation.open' : 'navigation.origin',
      lens: 'navigation',
      claim,
      direction: 'stay-on-target',
      netlogIds: ids,
      logRefs: ids.length ? [] : [action.ref],
    });
    if (finding) found.push({ finding, at: action.ts });
  }
  return found;
}

function originOf(url) {
  try {
    const origin = new URL(url).origin;
    if (!origin || origin === 'null') return '';
    return origin;
  } catch {
    return '';
  }
}

function retryFindings(events) {
  const groups = new Map();
  for (const request of events.filter((event) => event.kind === 'request')) {
    if (!usableSlot(request.slot) || isStaticRequest(request.url)) continue;
    const pathName = screenOf(request.url);
    const key = `${request.slot}|${request.method}|${pathName}`;
    const list = groups.get(key) || [];
    list.push(request);
    groups.set(key, list);
  }
  const found = [];
  for (const [key, group] of groups) {
    const ordered = [...group].sort((a, b) => requestStart(a) - requestStart(b));
    let storm = false;
    for (let i = 0; i < ordered.length && !storm; i += 1) {
      let count = 1;
      for (let j = i + 1; j < ordered.length; j += 1) {
        if (requestStart(ordered[j]) - requestStart(ordered[i]) <= RETRY_STORM_WINDOW_MS) count += 1;
        else break;
      }
      if (count >= RETRY_STORM_COUNT) storm = true;
    }
    if (!storm) continue;
    const [slot, method, pathName] = key.split('|');
    const ids = ordered.map(netlogId).filter(Boolean);
    const finding = draftFinding({
      slot,
      step: 'retry-storm',
      category: 'ux',
      severity: 'P2',
      observed: `${method} ${pathName} was sent ${ordered.length} times within ${RETRY_STORM_WINDOW_MS / 1000}s.`,
      expected: 'The same request is not repeated in a tight loop.',
      why: 'A retry storm adds load and makes a failure feel like the app is stuck.',
      fix: `Back off after ${method} ${pathName} fails, and show the error instead of retrying immediately.`,
      risk: 'Too little retry can leave a transient blip looking like a hard failure.',
      screen: pathName,
      component: requestComponent(method, pathName),
      lens: 'retries',
      claim: `retry storm ${method} ${pathName}`,
      direction: 'stop-retry-loop',
      netlogIds: ids,
      logRefs: ids.length ? [] : ordered.map((request) => request.ref).filter(Boolean),
    });
    if (finding) found.push({ finding, at: ordered[0].ts });
  }
  return found;
}

function faultCoversServerLine(line, faults) {
  const at = eventTime(line);
  for (const fault of faults) {
    const pathMention = fault.path && line.message.includes(fault.path);
    const reasonMention = fault.reason && fault.reason.length >= 3 && line.message.includes(fault.reason);
    if (!pathMention && !reasonMention) continue;
    const faultAt = eventTime(fault);
    if (!at || !faultAt || Math.abs(at - faultAt) <= 5000) return true;
  }
  return false;
}

function onlySlot(events) {
  const slots = new Set(events.map((event) => event.slot).filter(usableSlot));
  if (slots.size === 1) return [...slots][0];
  return 'backend';
}

function slotMentioned(message, events) {
  const ids = [...new Set(events.map((event) => event.slot).filter(usableSlot))];
  return ids.find((id) => new RegExp(`\\b${id}\\b`).test(message)) || '';
}

function backendFindings(events) {
  const requests = events.filter((event) => event.kind === 'request');
  const faults = events.filter((event) => event.kind === 'fault');
  const found = [];
  const covered = new Set();
  for (const request of requests) {
    if (request.injected || request.status < 500 || !usableSlot(request.slot)) continue;
    const pathName = screenOf(request.url);
    const key = `${request.slot}|${request.method}|${pathName}|${request.status}`;
    if (covered.has(key)) continue;
    covered.add(key);
    const finding = draftFinding({
      slot: request.slot,
      step: 'backend-error',
      category: 'network',
      severity: 'P1',
      observed: `${request.method} ${pathName} returned ${request.status} from the real backend.`,
      expected: `${request.method} ${pathName} succeeds, or the failure is an injected fault.`,
      why: 'A real 5xx is a product failure, not a chaos preset.',
      fix: `Fix the server error behind ${request.method} ${pathName}.`,
      risk: 'A change that only hides the status can leave the failing work in place.',
      screen: pathName,
      component: requestComponent(request.method, pathName),
      lens: 'backend',
      claim: `backend ${request.status} ${request.method} ${pathName}`,
      direction: 'fix-server-error',
      netlogIds: [netlogId(request)].filter(Boolean),
      logRefs: netlogId(request) ? [] : [request.ref],
    });
    if (finding) found.push({ finding, at: request.ts });
  }

  for (const line of events.filter((event) => event.kind === 'server' && event.level === 'error')) {
    if (faultCoversServerLine(line, faults)) continue;
    if (line.path && line.status >= 500) {
      const already = [...covered].some((key) => key.endsWith(`|${line.path}|${line.status}`) || key.includes(`|${line.path}|`));
      if (already) continue;
    }
    const slot = slotMentioned(line.message, events) || onlySlot(events);
    const pathName = line.path ? screenOf(line.path) : '/';
    const status = line.status || 500;
    const method = line.method || 'GET';
    const finding = draftFinding({
      slot,
      step: 'backend-error',
      category: 'network',
      severity: 'P1',
      observed: `Server log ${line.ref} reports an error that is not an injected fault: ${line.message}`,
      expected: 'The server log has no unexplained errors during the run.',
      why: 'An error from the real backend can break the journey even when the page stays up.',
      fix: `Fix the failure reported at ${line.ref}.`,
      risk: 'Treating a logged warning as fatal can hide a path that still completed.',
      screen: pathName,
      component: line.path ? requestComponent(method, pathName) : 'server.log',
      lens: 'backend',
      claim: line.path ? `backend ${status} ${method} ${pathName}` : `backend error ${line.ref}`,
      direction: 'fix-server-error',
      netlogIds: [],
      logRefs: [line.ref],
    });
    if (finding) found.push({ finding, at: line.ts });
  }
  return found;
}

function nextFindingNumber(findings) {
  let max = 0;
  for (const finding of findings) {
    const match = /^F-(\d+)$/.exec(finding.id || '');
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

function findingId(n) {
  return `F-${String(n).padStart(4, '0')}`;
}

function sameFingerprint(a, b) {
  return a.slot === b.slot && fingerprintKey(a.fingerprint) === fingerprintKey(b.fingerprint);
}

/**
 * Candidate findings for the UX log pass. Each item is `{ finding, at }`.
 * `at` is the stream time the finding sits next to. Findings are candidates.
 */
export function analyzeTimeline(events, { existing = [] } = {}) {
  const detected = [
    ...slowFindings(events),
    ...silentFindings(events),
    ...redirectFindings(events),
    ...retryFindings(events),
    ...backendFindings(events),
  ];
  const kept = [];
  for (const item of detected) {
    if (existing.some((finding) => sameFingerprint(finding, item.finding))) continue;
    if (kept.some((prior) => sameFingerprint(prior.finding, item.finding))) continue;
    kept.push(item);
  }
  let number = nextFindingNumber([...existing, ...kept.map((item) => item.finding)]);
  return kept.map((item) => {
    const finding = prepareCandidate({
      ...item.finding,
      id: findingId(number),
      status: 'candidate',
      decision_ref: null,
      advocate: null,
    });
    number += 1;
    return { finding, at: item.at || null };
  });
}

/**
 * Write `timeline.jsonl` and append new candidate findings. A second call does
 * not duplicate a candidate with the same slot and fingerprint.
 */
export function recordTimelineFindings(runDir, { slot = '', logFile = 'server.log' } = {}) {
  const first = buildTimeline(runDir, { logFile });
  const existing = readFindings(runDir);
  const detected = analyzeTimeline(filterTimeline(first, slot), { existing });
  const written = [];
  for (const item of detected) {
    const stored = appendFinding(runDir, item.finding);
    written.push(stored);
    if (usableSlot(stored.slot)) {
      appendSlotTrace(runDir, stored.slot, {
        ts: item.at || new Date().toISOString(),
        kind: 'finding',
        source: 'finding',
        id: stored.id,
        category: stored.category,
        severity: stored.severity,
        status: stored.status,
      });
    }
  }
  const events = written.length ? buildTimeline(runDir, { logFile }) : first;
  const file = writeTimeline(runDir, events);
  return { events, findings: written, file };
}

function currentRunDir(workDir) {
  const link = path.join(workDir, 'current');
  if (!fs.existsSync(link)) return null;
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return null;
    return fs.realpathSync(link);
  } catch {
    return null;
  }
}

async function resolveContext(flags) {
  const project = path.resolve(flags.dir || process.cwd());
  const configPath = flags.config ? path.resolve(project, flags.config) : path.join(project, DEFAULT_CONFIG_FILE);
  let config = null;
  if (fs.existsSync(configPath)) config = await loadConfig(configPath);
  let runDir = flags['run-dir'] ? path.resolve(flags['run-dir']) : null;
  if (!runDir && config) runDir = currentRunDir(config.workDir);
  if (!runDir) throw new Error('no run directory. Pass --run-dir or run autoqa workflow open');
  const logFile = config?.target?.backend?.logFile || 'server.log';
  return { runDir, logFile };
}

function parseTimelineArgs(args) {
  const valueFlags = new Set(['run-dir', 'slot', 'dir', 'config']);
  const flags = {};
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '--json') {
      flags.json = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const key = eq > 2 ? arg.slice(2, eq) : arg.slice(2);
    if (!valueFlags.has(key)) throw new Error(`unknown flag --${key}`);
    if (flags[key] !== undefined) throw new Error(`duplicate --${key}`);
    if (eq > 2) {
      flags[key] = arg.slice(eq + 1);
      continue;
    }
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`--${key} requires a value`);
    flags[key] = next;
    i += 1;
  }
  return { flags, positionals };
}

export async function cmdTimeline(args = []) {
  const [first, ...rest] = args;
  const analyze = first === 'analyze';
  const parsed = parseTimelineArgs(analyze ? rest : args);
  if (parsed.flags.help || first === 'help' || first === '--help' || first === '-h') {
    console.log(TIMELINE_HELP);
    return;
  }
  if (!analyze && first && !first.startsWith('--')) {
    throw new Error(`unknown timeline command "${first}". Try: autoqa timeline --help`);
  }
  if (parsed.positionals.length) {
    throw new Error(`unknown timeline argument "${parsed.positionals[0]}"`);
  }
  const { runDir, logFile } = await resolveContext(parsed.flags);
  const slot = parsed.flags.slot || '';
  if (slot && !usableSlot(slot)) {
    throw new Error(`slot must be a slot id such as user-primary (got ${slot})`);
  }

  if (!analyze) {
    const events = buildTimeline(runDir, { logFile });
    writeTimeline(runDir, events);
    const view = filterTimeline(events, slot);
    if (parsed.flags.json) console.log(JSON.stringify(view, null, 2));
    else if (view.length) console.log(formatTimeline(view));
    return;
  }

  const { findings } = recordTimelineFindings(runDir, { slot, logFile });
  if (parsed.flags.json) {
    console.log(JSON.stringify(findings, null, 2));
    return;
  }
  if (!findings.length) {
    console.log('[autoqa] no candidate findings');
    return;
  }
  for (const finding of findings) {
    console.log(`[autoqa] candidate ${finding.id} ${finding.category} ${finding.severity} ${finding.slot} ${finding.step}`);
  }
}
