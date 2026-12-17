/**
 * Actionable findings report.
 *
 * `autoqa report` uses this when the run's findings.jsonl holds schema findings
 * (or when --findings is set). It writes report.md and one self-contained
 * report.html. It does not append ledger lines and it does not rewrite
 * findings.jsonl.
 *
 * The example-run judge in report.mjs stays on --review, on --expect-no-new,
 * and when the run has no schema findings.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { readFindings } from './findings.mjs';
import { FILTER_ACTOR, FILTER_REASONS } from './workflow.mjs';

export const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
export const MAX_EMBED_BYTES = 12 * 1024 * 1024;

const SEVERITIES = ['P0', 'P1', 'P2'];

const CATEGORIES = [
  ['correctness', 'Correctness / Bugs'],
  ['network', 'Network Resilience'],
  ['ux', 'UX / Usability'],
  ['clarity', 'Clarity & Copy'],
  ['design', 'Design'],
];

const DECISION_FILTERS = [
  'pending',
  'contested',
  'accept',
  'accept-modified',
  'needs-evidence',
  'reject',
  'defer-human',
  'reopened',
  ...FILTER_REASONS,
];

const SECTION_ORDER = ['actionable', 'rejected', 'deferred', 'previouslyDecided', 'filtered'];

const PARTS = [
  ['observed', 'what happened'],
  ['why_it_matters', 'why it matters'],
  ['suggested_fix', 'fix'],
  ['risk', 'risks'],
];

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function partText(value) {
  const text = String(value ?? '').trim();
  return text || '—';
}

/** Relative run path. Rejects absolute paths, schemes, and parent segments. */
export function safeRel(value) {
  if (typeof value !== 'string') return null;
  const rel = value.trim().replace(/\\/g, '/');
  if (!rel || rel.startsWith('/') || rel.startsWith('//')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rel)) return null;
  const parts = rel.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null;
  return rel;
}

function parseLogRef(ref) {
  const match = String(ref ?? '').trim().match(/^(.*):(\d+)$/);
  if (!match) return null;
  const line = Number(match[2]);
  if (!Number.isInteger(line) || line < 1) return null;
  const file = safeRel(match[1]);
  if (!file) return null;
  return { file, line, ref: `${file}:${line}` };
}

export function severityRank(value) {
  if (value === 'P0') return 0;
  if (value === 'P1') return 1;
  if (value === 'P2') return 2;
  return 9;
}

/** Whether one findings-table row stays visible for the current filter. */
export function rowVisible(data, filter = {}) {
  const severity = filter.severity || 'all';
  const category = filter.category || 'all';
  const decision = filter.decision || 'all';
  const query = String(filter.query || '').trim().toLowerCase();
  if (severity !== 'all' && data.severity !== severity) return false;
  if (category !== 'all' && data.category !== category) return false;
  if (decision !== 'all' && data.decision !== decision) return false;
  if (query && !String(data.text || '').toLowerCase().includes(query)) return false;
  return true;
}

/** Sort key for the findings table. Severity order is P0, then P1, then P2. */
export function compareRows(a, b, key, direction) {
  const dir = direction === 'desc' ? -1 : 1;
  let cmp = 0;
  if (key === 'severity') cmp = severityRank(a?.severity) - severityRank(b?.severity);
  else {
    cmp = String(a?.[key] ?? '').localeCompare(String(b?.[key] ?? ''), 'en', {
      numeric: true,
      sensitivity: 'base',
    });
  }
  if (cmp === 0) cmp = String(a?.id ?? '').localeCompare(String(b?.id ?? ''), 'en', { numeric: true });
  return cmp * dir;
}

function assertParts(finding) {
  const id = finding?.id || '(missing id)';
  for (const [key, label] of PARTS) {
    if (!String(finding?.[key] ?? '').trim()) {
      throw new Error(`finding ${id} is missing ${label}`);
    }
  }
}

function slotsOf(finding) {
  const listed = Array.isArray(finding?.slots) && finding.slots.length ? finding.slots : [finding?.slot];
  const slots = [];
  for (const slot of listed) {
    if (typeof slot !== 'string' || !slot.trim()) continue;
    if (!slots.includes(slot)) slots.push(slot);
  }
  return slots;
}

function isFilterDecision(decision) {
  return decision?.decided_by === FILTER_ACTOR;
}

/**
 * Contested stays on the main table even when an older ledger line exists.
 * A suppressed row that is not a filter reject is previously decided.
 * Filter rejects, including rows listed in filtered.jsonl, stay in the appendix.
 */
function sectionFor(finding, decision, filteredIds, runId) {
  if (filteredIds.has(finding.id) || isFilterDecision(decision)) return 'filtered';
  // A reopen line is not a current verdict. The finding stays on the main table.
  if (decision?.action === 'reopen') return 'actionable';
  if (finding.status === 'contested') return 'actionable';
  if (finding.status === 'suppressed') return 'previouslyDecided';
  if (decision && !isFilterDecision(decision) && decision.run_id && runId && decision.run_id !== runId) {
    return 'previouslyDecided';
  }
  if (decision?.verdict === 'reject' || finding.status === 'rejected') return 'rejected';
  if (decision?.verdict === 'defer-human' || finding.status === 'deferred') return 'deferred';
  return 'actionable';
}

export function decisionLabel(finding, decision) {
  if (decision?.action === 'reopen') return 'reopened';
  if (finding.status === 'contested') return 'contested';
  if (decision && !isFilterDecision(decision) && decision.verdict) return String(decision.verdict);
  if (finding.status === 'accepted') return 'accept';
  if (finding.status === 'rejected') return 'reject';
  if (finding.status === 'deferred') return 'defer-human';
  return 'pending';
}

function decisionToken(section, label, reason, decision) {
  if (section === 'filtered') return reason || 'reject';
  if (section === 'previouslyDecided' && !decision?.verdict) return 'pending';
  return label;
}

function decisionText(section, label, reason, decision) {
  if (section === 'filtered') return reason || 'filtered';
  if (section === 'previouslyDecided' && !decision?.verdict) return 'previously decided';
  if (section === 'actionable') return label;
  return reason ? `${label} · ${reason}` : label;
}

export function classifyReport(findings, { decisions = [], filtered = [], runId = '' } = {}) {
  if (!Array.isArray(findings)) throw new Error('findings report expected an array of findings');
  const decisionById = new Map();
  for (const entry of decisions) {
    if (entry && typeof entry.id === 'string') decisionById.set(entry.id, entry);
  }
  const filteredById = new Map();
  for (const record of filtered) {
    if (record && typeof record.id === 'string') filteredById.set(record.id, record);
  }
  const buckets = {
    actionable: [],
    rejected: [],
    deferred: [],
    previouslyDecided: [],
    filtered: [],
  };
  const seen = new Set();
  for (const finding of findings) {
    if (!finding || typeof finding.id !== 'string' || !finding.id.trim()) {
      throw new Error('finding is missing id');
    }
    if (seen.has(finding.id)) throw new Error(`duplicate finding id ${finding.id}`);
    seen.add(finding.id);
    if (!finding.synthetic) assertParts(finding);
    const decision = finding.decision_ref ? decisionById.get(finding.decision_ref) || null : null;
    const section = sectionFor(finding, decision, filteredById, runId);
    const record = filteredById.get(finding.id) || null;
    buckets[section].push({ finding, decision, section, record });
  }
  for (const record of filtered) {
    if (!record || typeof record.id !== 'string' || seen.has(record.id)) continue;
    const finding = placeholderFromFiltered(record);
    const decision = finding.decision_ref ? decisionById.get(finding.decision_ref) || null : null;
    buckets.filtered.push({ finding, decision, section: 'filtered', record });
    seen.add(record.id);
  }
  for (const key of SECTION_ORDER) {
    buckets[key].sort((a, b) => compareRows(sortData(a.finding), sortData(b.finding), 'severity', 'asc'));
  }
  return buckets;
}

function sortData(finding) {
  return {
    id: finding.id,
    severity: finding.severity,
    title: finding.fingerprint?.claim || finding.id,
  };
}

function placeholderFromFiltered(record) {
  const fingerprint = record.fingerprint && typeof record.fingerprint === 'object' ? record.fingerprint : {};
  const slots = Array.isArray(record.slots) ? record.slots : [];
  return {
    id: record.id,
    slot: slots[0] || '',
    slots,
    scenario: record.scenario || fingerprint.screen || '',
    step: record.step || '',
    category: fingerprint.kind || 'ux',
    severity: record.severity || 'P2',
    observed: record.observed || '',
    expected: record.expected || '',
    why_it_matters: record.why_it_matters || '',
    suggested_fix: record.suggested_fix || '',
    risk: record.risk || '',
    evidence: record.evidence || { screenshots: [], netlog_ids: [], log_refs: [] },
    fingerprint,
    status: 'suppressed',
    decision_ref: record.decision_ref || null,
    advocate: null,
    synthetic: true,
  };
}

function eventMs(event) {
  const parsed = Date.parse(event?.ts || '');
  return Number.isNaN(parsed) ? null : parsed;
}

function byTime(a, b) {
  const ta = eventMs(a);
  const tb = eventMs(b);
  if (ta != null && tb != null && ta !== tb) return ta - tb;
  return (Number(a?.seq) || 0) - (Number(b?.seq) || 0);
}

function formatAction(event, prefixSlot) {
  const args = Array.isArray(event.args) ? event.args.filter((arg) => arg != null && String(arg) !== '').join(' ') : '';
  const name = event.action || 'action';
  const failed = event.ok === false ? ' (failed)' : '';
  const body = `${name}${args ? ` ${args}` : ''}${failed}`;
  return prefixSlot && event.slot ? `${event.slot}: ${body}` : body;
}

function urlPath(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = raw.includes('://') ? new URL(raw) : new URL(raw, 'http://127.0.0.1');
    return url.pathname || '/';
  } catch {
    return '';
  }
}

function mentionsScreen(event, screen) {
  if (!screen) return false;
  const paths = [urlPath(event.url), urlPath(event.urlBefore)].filter(Boolean);
  if (paths.some((item) => item === screen || (screen !== '/' && item.startsWith(`${screen}/`)))) return true;
  const args = Array.isArray(event.args) ? event.args.map((arg) => String(arg)) : [];
  return args.some((arg) => arg === screen || arg.startsWith(`${screen}?`) || arg.startsWith(`${screen}#`));
}

export function reproSteps(finding, events) {
  const slots = new Set(slotsOf(finding));
  const list = Array.isArray(events) ? events : [];
  const actions = list.filter((event) => event && event.kind === 'action' && slots.has(event.slot));
  const mine = list.filter((event) => event && event.kind === 'finding' && event.id === finding.id && eventMs(event) != null);
  let chosen = [];
  if (mine.length) {
    const at = eventMs(mine[0]);
    let after = null;
    for (const event of list) {
      if (!event || event.kind !== 'finding' || event.id === finding.id || !slots.has(event.slot)) continue;
      const ts = eventMs(event);
      if (ts == null || ts >= at) continue;
      if (after == null || ts > after) after = ts;
    }
    chosen = actions.filter((event) => {
      const ts = eventMs(event);
      if (ts == null || ts > at) return false;
      if (after != null && ts <= after) return false;
      return true;
    });
  }
  if (!chosen.length) {
    const screen = finding.fingerprint?.screen || '';
    chosen = actions.filter((event) => mentionsScreen(event, screen));
  }
  const steps = chosen.sort(byTime).slice(-12).map((event) => formatAction(event, slots.size > 1));
  if (steps.length) return steps;
  const scenario = finding.scenario || 'scenario';
  const step = finding.step || 'step';
  return [`Scenario ${scenario}, step ${step}.`];
}

function netlogLabel(event) {
  const raw = event?.id;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return `#${raw}`;
  if (typeof raw === 'string') {
    const match = raw.trim().match(/^#?(\d+)$/);
    if (match) return `#${match[1]}`;
  }
  return null;
}

function formatNetlog(event, id) {
  const status = event.status === 0 || event.status ? event.status : 'ERR';
  const method = event.method || '';
  const url = event.url || '';
  const duration = Number.isFinite(Number(event.durationMs)) ? `${event.durationMs}ms` : '';
  const lines = [`${id}  ${status} ${method} ${url}${duration ? `  ${duration}` : ''}`.trim()];
  if (event.injected) lines.push(`injected:${event.faultReason || 'fault'}`);
  if (event.errorPreview) lines.push(String(event.errorPreview).replace(/\s+$/g, '').slice(0, 500));
  return lines.join('\n');
}

function netlogEntries(finding, events) {
  const slots = new Set(slotsOf(finding));
  const wanted = [];
  for (const id of finding.evidence?.netlog_ids || []) {
    if (typeof id === 'string' && !wanted.includes(id)) wanted.push(id);
  }
  return wanted.map((id) => {
    let fallback = null;
    let match = null;
    for (const event of events || []) {
      if (!event || event.kind !== 'request' || netlogLabel(event) !== id) continue;
      if (slots.has(event.slot)) {
        match = event;
        break;
      }
      if (!fallback) fallback = event;
    }
    const event = match || fallback;
    if (!event) return { id, text: `No netlog line for ${id}.`, missing: true };
    return { id, text: formatNetlog(event, id), missing: false };
  });
}

function fileBytes(files, rel) {
  if (!files || !rel) return null;
  const value = files instanceof Map
    ? (files.has(rel) ? files.get(rel) : null)
    : (Object.prototype.hasOwnProperty.call(files, rel) ? files[rel] : null);
  if (value == null) return null;
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string') return Buffer.from(value);
  return null;
}

function fileLines(bytes) {
  const lines = bytes.toString('utf8').split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function logEntries(finding, files) {
  const refs = [];
  for (const ref of finding.evidence?.log_refs || []) {
    if (typeof ref === 'string' && !refs.includes(ref)) refs.push(ref);
  }
  return refs.map((ref) => {
    const parsed = parseLogRef(ref);
    if (!parsed) {
      return { ref: String(ref), href: null, text: `${ref} is not a file:line reference inside the run.`, missing: true };
    }
    const bytes = fileBytes(files, parsed.file);
    if (!bytes) {
      return { ref: parsed.ref, href: parsed.file, text: `${parsed.ref} is not in the run directory.`, missing: true };
    }
    const lines = fileLines(bytes);
    if (parsed.line > lines.length) {
      return { ref: parsed.ref, href: parsed.file, text: `${parsed.ref} is past the end of the file.`, missing: true };
    }
    return { ref: parsed.ref, href: parsed.file, text: `${parsed.ref}: ${lines[parsed.line - 1]}`, missing: false };
  });
}

function imageMime(bytes, rel) {
  const ext = path.extname(rel).toLowerCase();
  if (ext === '.png' && bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if ((ext === '.jpg' || ext === '.jpeg') && bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (ext === '.gif' && bytes.length >= 6 && bytes.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (ext === '.webp' && bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function shotEntries(finding, files, limits, budget) {
  const shots = [];
  const seen = new Set();
  for (const raw of finding.evidence?.screenshots || []) {
    if (seen.has(raw)) continue;
    seen.add(raw);
    const rel = safeRel(raw);
    if (!rel) {
      shots.push({
        href: null,
        label: String(raw),
        src: null,
        missing: true,
        note: 'Path is outside the run directory.',
      });
      continue;
    }
    const bytes = fileBytes(files, rel);
    if (!bytes) {
      shots.push({ href: rel, label: rel, src: null, missing: true, note: 'File is not in the run directory.' });
      continue;
    }
    const mime = imageMime(bytes, rel);
    if (!mime) {
      shots.push({ href: rel, label: rel, src: null, missing: false, note: 'Linked, not embedded.' });
      continue;
    }
    if (bytes.length > limits.maxImageBytes || budget.used + bytes.length > limits.maxTotalBytes) {
      shots.push({ href: rel, label: rel, src: null, missing: false, note: 'Linked, not embedded (size cap).' });
      continue;
    }
    budget.used += bytes.length;
    shots.push({
      href: rel,
      label: rel,
      src: `data:${mime};base64,${bytes.toString('base64')}`,
      missing: false,
      note: '',
    });
  }
  return shots;
}

function scenarioExcerpt(markdown, scenarioId) {
  const text = String(markdown || '');
  const id = String(scenarioId || '').trim();
  if (!text.trim() || !id) return '';
  const lines = text.split(/\r?\n/);
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const idPattern = new RegExp('`' + escaped + '`');
  let anchor = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (idPattern.test(lines[i]) || (lines[i].startsWith('## ') && lines[i].includes(id))) {
      anchor = i;
      break;
    }
  }
  if (anchor < 0) return '';
  let start = anchor;
  while (start > 0 && !lines[start].startsWith('## ')) start -= 1;
  const chunk = [];
  for (let i = start; i < lines.length; i += 1) {
    if (i > start && lines[i].startsWith('## ')) break;
    chunk.push(lines[i]);
    if (chunk.length >= 40) break;
  }
  return chunk.join('\n').trim().slice(0, 2500);
}

function scenarioText(finding, markdown) {
  const fp = finding.fingerprint || {};
  const slots = slotsOf(finding).join(', ');
  const head = [
    finding.scenario,
    finding.step ? `step ${finding.step}` : '',
    fp.screen,
    fp.component,
    fp.lens ? `lens ${fp.lens}` : '',
    fp.direction ? `direction ${fp.direction}` : '',
    slots ? `slots ${slots}` : '',
  ].filter(Boolean).join(' · ');
  const excerpt = scenarioExcerpt(markdown, finding.scenario);
  return excerpt ? `${head}\n\n${excerpt}` : head;
}

function advocateText(advocate) {
  if (!advocate) return 'The advocate has not written a case.';
  const evidence = Array.isArray(advocate.evidence) ? advocate.evidence.filter(Boolean).join(', ') : '';
  return [
    `Position: ${advocate.position || ''}`,
    advocate.argument || '',
    evidence ? `Evidence: ${evidence}` : '',
  ].filter(Boolean).join('\n');
}

function judgeText(decision, record) {
  const rationale = decision?.rationale || record?.rationale || '';
  if (!decision && !rationale) return 'No verdict yet.';
  const head = [decision?.id, decision?.action, decision?.verdict, decision?.reason, decision?.decided_by]
    .filter(Boolean)
    .join(' · ');
  const lines = [];
  if (head) lines.push(head);
  if (rationale) lines.push(String(rationale));
  const codeRefs = Array.isArray(decision?.code_refs) ? decision.code_refs.filter(Boolean) : [];
  if (codeRefs.length) lines.push(`Code: ${codeRefs.join(', ')}`);
  return lines.join('\n') || 'No verdict yet.';
}

function evidenceLinks(finding, shots, logs) {
  const links = [];
  const seen = new Set();
  const push = (href, label) => {
    const key = `${href || ''} ${label}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ href, label });
  };
  for (const shot of shots) push(shot.href, shot.label);
  for (const log of logs) push(log.href, log.ref);
  for (const id of finding.evidence?.netlog_ids || []) push(null, id);
  for (const ref of finding.advocate?.evidence || []) {
    const rel = safeRel(ref);
    const parsed = parseLogRef(ref);
    if (parsed) push(parsed.file, parsed.ref);
    else if (rel) push(rel, rel);
    else push(null, String(ref));
  }
  return links;
}

function limitsOf(limits) {
  return {
    maxImageBytes: Number.isFinite(limits?.maxImageBytes) ? limits.maxImageBytes : MAX_IMAGE_BYTES,
    maxTotalBytes: Number.isFinite(limits?.maxTotalBytes) ? limits.maxTotalBytes : MAX_EMBED_BYTES,
  };
}

function enrich(entry, context, budget, limits) {
  const { finding, decision, section, record } = entry;
  const label = decisionLabel(finding, decision);
  const reason = section === 'filtered'
    ? (record?.reason || decision?.reason || '')
    : (decision?.reason || '');
  const shots = shotEntries(finding, context.files, limits, budget);
  const logs = logEntries(finding, context.files);
  return {
    ...entry,
    label,
    reason,
    token: decisionToken(section, label, reason, decision),
    decisionText: decisionText(section, label, reason, decision),
    contested: finding.status === 'contested',
    title: finding.fingerprint?.claim || finding.id,
    repro: reproSteps(finding, context.events),
    shots,
    netlog: netlogEntries(finding, context.events),
    logs,
    scenario: scenarioText(finding, context.scenarios),
    advocate: advocateText(finding.advocate),
    judge: judgeText(decision, record),
    links: evidenceLinks(finding, shots, logs),
  };
}

function matrixOf(items) {
  const matrix = {};
  for (const severity of SEVERITIES) {
    matrix[severity] = {};
    for (const [category] of CATEGORIES) matrix[severity][category] = 0;
  }
  for (const item of items) {
    const severity = item.finding.severity;
    const category = item.finding.category;
    if (!matrix[severity] || matrix[severity][category] == null) continue;
    matrix[severity][category] += 1;
  }
  return matrix;
}

function tally(items) {
  const counts = { accepted: 0, contested: 0, pending: 0, needsEvidence: 0 };
  for (const item of items) {
    if (item.contested || item.label === 'contested') counts.contested += 1;
    else if (item.label === 'needs-evidence') counts.needsEvidence += 1;
    else if (item.label === 'pending') counts.pending += 1;
    else counts.accepted += 1;
  }
  return counts;
}

function highestSeverity(items) {
  let best = null;
  let label = '';
  for (const item of items) {
    const rank = severityRank(item.finding.severity);
    if (best == null || rank < best) {
      best = rank;
      label = item.finding.severity || '';
    }
  }
  return label;
}

function slotRows(sections) {
  const map = new Map();
  for (const key of ['actionable', 'rejected', 'deferred', 'previouslyDecided']) {
    for (const item of sections[key]) {
      for (const slot of slotsOf(item.finding)) {
        if (!map.has(slot)) map.set(slot, []);
        map.get(slot).push(item);
      }
    }
  }
  return [...map.keys()].sort((a, b) => a.localeCompare(b)).map((id) => ({
    id,
    count: map.get(id).length,
    severity: highestSeverity(map.get(id)),
  }));
}

function countEvents(events) {
  let serverErrors = 0;
  let injectedFaults = 0;
  for (const event of events || []) {
    if (!event) continue;
    if (event.kind === 'fault') injectedFaults += 1;
    if (event.kind === 'server' && event.level === 'error' && !/injected/i.test(String(event.message || ''))) {
      serverErrors += 1;
    }
  }
  return { serverErrors, injectedFaults };
}

export function buildFindingsReport({
  findings = [],
  decisions = [],
  filtered = [],
  events = [],
  scenarios = '',
  files = {},
  meta = {},
  limits,
} = {}) {
  const runId = meta.runId || '';
  const classified = classifyReport(findings, { decisions, filtered, runId });
  const imageLimits = limitsOf(limits);
  const budget = { used: 0 };
  const context = { events, scenarios, files };
  const sections = {};
  for (const key of SECTION_ORDER) {
    sections[key] = classified[key].map((entry) => enrich(entry, context, budget, imageLimits));
  }
  const open = tally(sections.actionable);
  const counts = {
    ...open,
    rejected: sections.rejected.length,
    deferred: sections.deferred.length,
    previouslyDecided: sections.previouslyDecided.length,
    filtered: sections.filtered.length,
  };
  const bullets = sections.actionable.slice(0, 4).map((item) => ({
    severity: item.finding.severity,
    title: item.title,
    why: oneLine(item.finding.why_it_matters),
  }));
  return {
    meta: {
      app: meta.app || '',
      date: meta.date || '',
      commit: meta.commit || '',
      branch: meta.branch || '',
      runId,
      viewport: meta.viewport || '',
      locale: meta.locale || '',
      theme: meta.theme || '',
    },
    counts,
    matrix: matrixOf(sections.actionable),
    bullets,
    slots: slotRows(sections),
    ...countEvents(events),
    sections,
  };
}

function mdEscape(value) {
  return oneLine(value).replace(/\|/g, '\\|');
}

function mdCode(value) {
  return '`' + String(value ?? '').replace(/`/g, "'") + '`';
}

function mdLink(href, label) {
  const rel = safeRel(href);
  if (!rel) return mdCode(label || href || '');
  return `[${rel}](${encodeURI(rel)})`;
}

function bulletParts(item) {
  const finding = item.finding;
  const lines = [
    `- **${finding.id}** — ${mdEscape(item.title)}`,
    `  - severity: ${mdCode(finding.severity)} · category: ${mdCode(finding.category)} · decision: ${mdCode(item.decisionText)}`,
    `  - affected slots: ${slotsOf(finding).map((slot) => mdCode(slot)).join(', ') || 'none'}`,
    `  - route: ${mdCode(finding.fingerprint?.screen || '')}`,
    `  - repro steps: ${item.repro.map((step, index) => `${index + 1}. ${mdEscape(step)}`).join(' ')}`,
    `  - observed: ${mdEscape(partText(finding.observed))}`,
    `  - expected: ${mdEscape(partText(finding.expected))}`,
    `  - why it matters: ${mdEscape(partText(finding.why_it_matters))}`,
    `  - suggested fix: ${mdEscape(partText(finding.suggested_fix))}`,
    `  - risk: ${mdEscape(partText(finding.risk))}`,
  ];
  const evidence = item.links.map((link) => (link.href ? mdLink(link.href, link.label) : mdCode(link.label)));
  lines.push(`  - evidence: ${evidence.join(', ') || 'none'}`);
  lines.push(`  - advocate: ${mdEscape(item.advocate)}`);
  lines.push(`  - judge: ${mdEscape(item.judge)}`);
  return lines.join('\n');
}

export function renderFindingsMarkdown(model) {
  const meta = model.meta;
  const commit = [meta.commit, meta.branch ? `(${meta.branch})` : ''].filter(Boolean).join(' ');
  const header = [
    '# AutoQA report',
    '',
    `- **App**: ${mdEscape(meta.app || 'app')}`,
    `- **Date**: ${meta.date || ''}`,
    `- **Commit / Branch**: ${commit ? mdCode(commit) : 'unknown'}`,
    `- **Run**: ${mdCode(meta.runId || 'unknown')}`,
    `- **Viewport / Locale / Theme**: ${mdEscape([meta.viewport, meta.locale, meta.theme].filter(Boolean).join(' / ') || 'unspecified')}`,
    `- **Sessions**: ${model.slots.length}`,
    `- **Non-Injected Backend Errors**: ${model.serverErrors}`,
    `- **Injected Faults Exercised**: ${model.injectedFaults}`,
    '',
    `Accepted ${model.counts.accepted} · Contested ${model.counts.contested} · Pending ${model.counts.pending} · Needs evidence ${model.counts.needsEvidence} · Rejected ${model.counts.rejected} · Deferred ${model.counts.deferred} · Previously decided ${model.counts.previouslyDecided} · Filtered ${model.counts.filtered}`,
    '',
    '## Executive Summary',
    '',
    `| Severity | ${CATEGORIES.map(([, label]) => label).join(' | ')} | Total |`,
    `|---|${CATEGORIES.map(() => '---:').join('|')}|---:|`,
  ];
  for (const severity of SEVERITIES) {
    const cells = CATEGORIES.map(([key]) => String(model.matrix[severity][key]));
    const total = CATEGORIES.reduce((sum, [key]) => sum + model.matrix[severity][key], 0);
    header.push(`| ${severity} | ${cells.join(' | ')} | ${total} |`);
  }
  header.push('');
  if (!model.bullets.length) header.push('- No actionable findings.');
  for (const bullet of model.bullets) {
    header.push(`- **${bullet.severity}** ${mdEscape(bullet.title)} — ${mdEscape(bullet.why)}`);
  }
  header.push('', '## Session coverage', '');
  if (!model.slots.length) header.push('No slots recorded.');
  else {
    header.push('| Slot | Findings | Highest severity |', '|---|---:|---|');
    for (const slot of model.slots) {
      header.push(`| ${mdCode(slot.id)} | ${slot.count} | ${slot.severity || '—'} |`);
    }
  }
  header.push('', '## Findings', '');
  for (const [category, label] of CATEGORIES) {
    header.push(`### ${label}`, '');
    const items = model.sections.actionable.filter((item) => item.finding.category === category);
    header.push(items.length ? items.map(bulletParts).join('\n\n') : 'No actionable issues found.');
    header.push('');
  }
  const audit = [
    ['## Rejected', model.sections.rejected, 'None.'],
    ['## Deferred to human', model.sections.deferred, 'None.'],
    ['## Previously decided', model.sections.previouslyDecided, 'None.'],
    ['## Filtered out', model.sections.filtered, 'None.'],
  ];
  for (const [title, items, empty] of audit) {
    header.push(title, '', items.length ? items.map(bulletParts).join('\n\n') : empty, '');
  }
  return `${header.join('\n').trim()}\n`;
}

function attrText(value) {
  return escapeHtml(oneLine(value));
}

function optionList(values, labelFor) {
  const all = '<option value="all">All</option>';
  return all + values.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(labelFor ? labelFor(value) : value)}</option>`).join('');
}

function renderLinks(links) {
  if (!links.length) return '<p>None.</p>';
  return `<ul class="evidence-list">${links.map((link) => {
    if (!link.href) return `<li><code>${escapeHtml(link.label)}</code></li>`;
    return `<li><a class="evidence" href="${escapeHtml(encodeURI(link.href))}">${escapeHtml(link.label)}</a></li>`;
  }).join('')}</ul>`;
}

function renderShots(item) {
  if (!item.shots.length) return '<p>None.</p>';
  return `<div class="strip">${item.shots.map((shot) => {
    const caption = shot.href
      ? `<a class="evidence" href="${escapeHtml(encodeURI(shot.href))}">${escapeHtml(shot.label)}</a>`
      : `<code>${escapeHtml(shot.label)}</code>`;
    const picture = shot.src
      ? `<button type="button" class="shot"><img src="${shot.src}" alt="${attrText(`Screenshot of ${item.title}`)}"></button>`
      : '';
    const note = shot.note ? `<p class="shot-note">${escapeHtml(shot.note)}</p>` : '';
    return `<figure class="shot-frame">${picture}${note}<figcaption>${caption}</figcaption></figure>`;
  }).join('')}</div>`;
}

function renderBlocks(item) {
  const finding = item.finding;
  const netlog = item.netlog.length
    ? item.netlog.map((entry) => `<pre class="netlog">${escapeHtml(entry.text)}</pre>`).join('')
    : '<p>None.</p>';
  const logs = item.logs.length
    ? item.logs.map((entry) => `<pre class="log-excerpt">${escapeHtml(entry.text)}</pre>`).join('')
    : '<p>None.</p>';
  return [
    '<div class="drill">',
    `<div class="drill-block"><h3>Repro steps</h3><ol class="repro">${item.repro.map((step) => `<li>${escapeHtml(step)}</li>`).join('')}</ol></div>`,
    `<div class="drill-block"><h3>Screenshots</h3>${renderShots(item)}</div>`,
    `<div class="drill-block"><h3>Netlog</h3>${netlog}</div>`,
    `<div class="drill-block"><h3>Logs</h3>${logs}</div>`,
    `<div class="drill-block"><h3>Scenario</h3><pre class="scenario-context">${escapeHtml(item.scenario)}</pre></div>`,
    `<div class="drill-block"><h3>Expected</h3><p class="expected">${escapeHtml(partText(finding.expected))}</p></div>`,
    `<div class="drill-block"><h3>Advocate</h3><pre class="advocate-case">${escapeHtml(item.advocate)}</pre></div>`,
    `<div class="drill-block"><h3>Judge</h3><pre class="judge-rationale">${escapeHtml(item.judge)}</pre></div>`,
    `<div class="drill-block"><h3>Evidence</h3>${renderLinks(item.links)}</div>`,
    '</div>',
  ].join('');
}

function renderBody(item) {
  const finding = item.finding;
  const badge = item.contested ? '<span class="badge badge-contested">contested</span>' : '';
  const slots = slotsOf(finding).join(', ');
  const meta = [finding.id, finding.category, finding.fingerprint?.screen, slots].filter(Boolean).join(' · ');
  const search = [
    item.title,
    finding.observed,
    finding.why_it_matters,
    finding.suggested_fix,
    finding.risk,
    finding.expected,
    item.advocate,
    item.judge,
    item.scenario,
  ].map(oneLine).join(' ');
  return [
    `<tbody class="finding" data-id="${escapeHtml(finding.id)}" data-severity="${escapeHtml(finding.severity || '')}" data-category="${escapeHtml(finding.category || '')}" data-decision="${escapeHtml(item.token)}" data-title="${attrText(item.title)}" data-what="${attrText(finding.observed)}" data-why="${attrText(finding.why_it_matters)}" data-fix="${attrText(finding.suggested_fix)}" data-risk="${attrText(finding.risk)}" data-text="${attrText(search)}">`,
    '<tr class="summary">',
    '<td><button type="button" class="expander" aria-expanded="false">Show</button></td>',
    `<td><span class="sev sev-${escapeHtml(finding.severity || 'na')}">${escapeHtml(finding.severity || '—')}</span></td>`,
    `<td class="title"><div class="title-line"><span class="finding-title">${escapeHtml(item.title)}</span>${badge}</div><div class="meta-line">${escapeHtml(meta)}</div></td>`,
    `<td class="part-what prose">${escapeHtml(partText(finding.observed))}</td>`,
    `<td class="part-why prose">${escapeHtml(partText(finding.why_it_matters))}</td>`,
    `<td class="part-fix prose">${escapeHtml(partText(finding.suggested_fix))}</td>`,
    `<td class="part-risk prose">${escapeHtml(partText(finding.risk))}</td>`,
    `<td class="decision">${escapeHtml(item.decisionText)}</td>`,
    '</tr>',
    `<tr class="detail" hidden><td colspan="8">${renderBlocks(item)}</td></tr>`,
    '</tbody>',
  ].join('');
}

function headerRow() {
  const columns = [
    ['severity', 'Severity'],
    ['title', 'Title'],
    ['what', 'What happened'],
    ['why', 'Why it matters'],
    ['fix', 'Fix'],
    ['risk', 'Risks'],
    ['decision', 'Decision'],
  ];
  const cells = columns.map(([key, label]) => {
    const pressed = key === 'severity' ? ' aria-sort="ascending"' : '';
    return `<th><button type="button" class="sort" data-sort="${key}"${pressed}>${label}</button></th>`;
  });
  return `<thead><tr><th><span class="visually-hidden">Details</span></th>${cells.join('')}</tr></thead>`;
}

function renderTable(items) {
  if (!items.length) return '<p class="empty">None.</p>';
  return `<div class="table-wrap"><table class="sortable">${headerRow()}${items.map(renderBody).join('')}</table></div>`;
}

function renderMatrix(model) {
  const head = CATEGORIES.map(([, label]) => `<th>${escapeHtml(label)}</th>`).join('');
  const rows = SEVERITIES.map((severity) => {
    const cells = CATEGORIES.map(([key]) => `<td>${model.matrix[severity][key]}</td>`);
    const total = CATEGORIES.reduce((sum, [key]) => sum + model.matrix[severity][key], 0);
    return `<tr><th>${severity}</th>${cells.join('')}<td>${total}</td></tr>`;
  }).join('');
  return `<table class="matrix"><thead><tr><th>Severity</th>${head}<th>Total</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function countCard(key, label, value) {
  return `<div class="count" data-count="${key}"><b>${value}</b><span>${escapeHtml(label)}</span></div>`;
}

function readRow(row) {
  return {
    id: row.getAttribute('data-id') || '',
    severity: row.getAttribute('data-severity') || '',
    category: row.getAttribute('data-category') || '',
    decision: row.getAttribute('data-decision') || '',
    title: row.getAttribute('data-title') || '',
    what: row.getAttribute('data-what') || '',
    why: row.getAttribute('data-why') || '',
    fix: row.getAttribute('data-fix') || '',
    risk: row.getAttribute('data-risk') || '',
    text: row.getAttribute('data-text') || row.textContent || '',
  };
}

function bindReport() {
  const query = document.getElementById('filter-q');
  const severity = document.getElementById('filter-severity');
  const category = document.getElementById('filter-category');
  const decision = document.getElementById('filter-decision');
  const note = document.getElementById('filter-count');

  function currentFilter() {
    return {
      query: query ? query.value : '',
      severity: severity ? severity.value : 'all',
      category: category ? category.value : 'all',
      decision: decision ? decision.value : 'all',
    };
  }

  function applyFilters() {
    const filter = currentFilter();
    const rows = document.querySelectorAll('tbody.finding');
    let shown = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const visible = rowVisible(readRow(rows[i]), filter);
      rows[i].hidden = !visible;
      if (visible) shown += 1;
    }
    if (note) note.textContent = `Showing ${shown} of ${rows.length}`;
  }

  function sortTable(table, key, direction) {
    const bodies = Array.prototype.slice.call(table.querySelectorAll('tbody.finding'));
    bodies.sort((a, b) => compareRows(readRow(a), readRow(b), key, direction));
    for (let i = 0; i < bodies.length; i += 1) table.appendChild(bodies[i]);
  }

  if (query) query.addEventListener('input', applyFilters);
  if (severity) severity.addEventListener('change', applyFilters);
  if (category) category.addEventListener('change', applyFilters);
  if (decision) decision.addEventListener('change', applyFilters);

  const headers = document.querySelectorAll('button.sort');
  for (let i = 0; i < headers.length; i += 1) {
    headers[i].addEventListener('click', function onSort() {
      const table = this.closest('table');
      const key = this.getAttribute('data-sort');
      const next = this.getAttribute('aria-sort') === 'ascending' ? 'desc' : 'asc';
      const buttons = table.querySelectorAll('button.sort');
      for (let j = 0; j < buttons.length; j += 1) buttons[j].removeAttribute('aria-sort');
      this.setAttribute('aria-sort', next === 'asc' ? 'ascending' : 'descending');
      sortTable(table, key, next);
    });
  }

  const expanders = document.querySelectorAll('button.expander');
  for (let i = 0; i < expanders.length; i += 1) {
    expanders[i].addEventListener('click', function onExpand() {
      const body = this.closest('tbody');
      const detail = body ? body.querySelector('tr.detail') : null;
      const open = this.getAttribute('aria-expanded') === 'true';
      this.setAttribute('aria-expanded', open ? 'false' : 'true');
      this.textContent = open ? 'Show' : 'Hide';
      if (detail) detail.hidden = open;
    });
  }

  const lightbox = document.getElementById('lightbox');
  const lightboxImg = document.getElementById('lightbox-img');
  function closeLightbox() {
    if (!lightbox) return;
    lightbox.hidden = true;
    if (lightboxImg) {
      lightboxImg.removeAttribute('src');
      lightboxImg.alt = '';
    }
  }
  const shots = document.querySelectorAll('button.shot');
  for (let i = 0; i < shots.length; i += 1) {
    shots[i].addEventListener('click', function onShot() {
      const img = this.querySelector('img');
      if (!img) return;
      if (!lightbox || !lightboxImg) return;
      lightboxImg.src = img.getAttribute('src');
      lightboxImg.alt = img.getAttribute('alt') || 'Screenshot';
      lightbox.hidden = false;
    });
  }
  const close = document.getElementById('lightbox-close');
  if (close) close.addEventListener('click', closeLightbox);
  if (lightbox) {
    lightbox.addEventListener('click', function onBackdrop(event) {
      if (event.target === lightbox) closeLightbox();
    });
  }
  document.addEventListener('keydown', function onKey(event) {
    if (event.key === 'Escape') closeLightbox();
  });
  applyFilters();
}

export function clientScript() {
  return `"use strict";\n${[severityRank, rowVisible, compareRows, readRow, bindReport].map((fn) => fn.toString()).join('\n')}\nbindReport();\n`;
}

function pageStyle() {
  return `
    :root {
      color-scheme: light;
      --paper: #f3efe6;
      --ink: #1c1915;
      --muted: #5c564c;
      --line: #e2d9cc;
      --card: #fffdf8;
      --accept: #1f6b4a;
      --accept-bg: #e5f4ec;
      --reject: #9a3412;
      --reject-bg: #fde8df;
      --defer: #854d0e;
      --contest: #6b21a8;
      --contest-bg: #f3e8ff;
      --p0: #9f1239;
      --p0-bg: #ffe4e6;
      --p1: #9a3412;
      --p1-bg: #ffedd5;
      --p2: #44403c;
      --p2-bg: #ece7df;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; background: var(--paper); color: var(--ink); }
    body { font: 15px/1.45 "Segoe UI", Helvetica, Arial, sans-serif; padding: 28px 32px 48px; }
    h1 { margin: 0; font-size: 28px; letter-spacing: -0.03em; }
    h2 { margin: 0 0 12px; font-size: 18px; }
    h3 { margin: 0 0 8px; font-size: 13px; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); }
    a { color: #1d4ed8; }
    code, .meta-line { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
    .eyebrow { margin: 0 0 4px; font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
    .meta, .offline { margin: 8px 0 0; color: var(--muted); font-size: 13px; }
    .counts { display: flex; gap: 8px; margin: 18px 0; flex-wrap: wrap; }
    .count { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 8px 12px; min-width: 120px; }
    .count b { display: block; font-size: 20px; letter-spacing: -0.03em; }
    .count span { color: var(--muted); font-size: 12px; }
    .summary-points { margin: 12px 0 0; padding-left: 18px; }
    .matrix, .sortable { width: 100%; border-collapse: collapse; background: var(--card); }
    .matrix { margin-top: 12px; }
    .table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 14px; background: var(--card); }
    .sortable { min-width: 980px; }
    th, td { text-align: left; padding: 10px 12px; vertical-align: top; border-bottom: 1px solid var(--line); }
    button.sort, button.expander, button.shot, #lightbox-close {
      font: inherit; color: inherit; background: transparent; border: 0; padding: 0; cursor: pointer;
    }
    button.sort { font-size: 12px; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); font-weight: 650; }
    button.expander { border: 1px solid var(--line); border-radius: 999px; padding: 2px 8px; font-size: 12px; background: #fff; }
    .title-line { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .finding-title { font-weight: 650; }
    .meta-line { color: var(--muted); margin-top: 4px; }
    .prose, pre { white-space: pre-wrap; word-break: break-word; }
    pre { margin: 0; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .sev, .badge { display: inline-block; border-radius: 999px; padding: 2px 8px; font-size: 12px; font-weight: 650; white-space: nowrap; }
    .sev-P0 { background: var(--p0-bg); color: var(--p0); }
    .sev-P1 { background: var(--p1-bg); color: var(--p1); }
    .sev-P2 { background: var(--p2-bg); color: var(--p2); }
    .badge-contested { background: var(--contest-bg); color: var(--contest); }
    .filters { display: flex; gap: 12px; flex-wrap: wrap; align-items: end; margin: 8px 0 18px; }
    .filters label { display: grid; gap: 4px; font-size: 12px; color: var(--muted); }
    .filters input, .filters select { font: inherit; color: var(--ink); background: #fff; border: 1px solid var(--line); border-radius: 8px; padding: 6px 8px; min-width: 140px; }
    #filter-count { font-size: 12px; color: var(--muted); }
    section { margin-top: 22px; }
    .drill { display: grid; gap: 14px; padding: 4px 0 8px; }
    .strip { display: flex; gap: 12px; flex-wrap: wrap; }
    .shot-frame { margin: 0; }
    button.shot img { display: block; width: 180px; height: auto; max-height: 280px; object-fit: contain; border-radius: 12px; border: 1px solid var(--line); background: #fff; }
    .shot-note { margin: 0 0 4px; color: var(--muted); font-size: 12px; }
    #lightbox { position: fixed; inset: 0; background: rgba(28, 25, 21, 0.86); display: flex; align-items: center; justify-content: center; padding: 24px; }
    #lightbox[hidden] { display: none; }
    #lightbox img { max-width: min(960px, 100%); max-height: calc(100vh - 80px); border-radius: 12px; background: #fff; }
    #lightbox-close { position: fixed; top: 16px; right: 16px; color: #fff; border: 1px solid rgba(255,255,255,0.4); border-radius: 999px; padding: 6px 12px; }
    .visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); border: 0; }
    footer { margin-top: 18px; color: var(--muted); font-size: 12px; }
    @media print {
      .filters, #lightbox { display: none !important; }
      tbody.finding[hidden] { display: table-row-group !important; }
      tr.detail[hidden] { display: table-row !important; }
      body { padding: 0; }
    }
  `;
}

export function renderFindingsHtml(model) {
  const meta = model.meta;
  const identity = [meta.runId, meta.date, meta.commit, meta.branch && `(${meta.branch})`].filter(Boolean).join(' · ');
  const setup = [meta.viewport, meta.locale, meta.theme].filter(Boolean).join(' / ');
  const points = model.bullets.length
    ? `<ul class="summary-points">${model.bullets.map((bullet) => `<li><span class="sev sev-${escapeHtml(bullet.severity)}">${escapeHtml(bullet.severity)}</span> ${escapeHtml(bullet.title)} — ${escapeHtml(bullet.why)}</li>`).join('')}</ul>`
    : '<p class="empty">No actionable findings.</p>';
  const cards = [
    countCard('accepted', 'Accepted', model.counts.accepted),
    countCard('contested', 'Contested', model.counts.contested),
    countCard('pending', 'Pending', model.counts.pending),
    countCard('needs-evidence', 'Needs evidence', model.counts.needsEvidence),
    countCard('rejected', 'Rejected', model.counts.rejected),
    countCard('deferred', 'Deferred', model.counts.deferred),
    countCard('previously-decided', 'Previously decided', model.counts.previouslyDecided),
    countCard('filtered', 'Filtered', model.counts.filtered),
  ].join('');
  const categoryLabel = (value) => CATEGORIES.find(([key]) => key === value)?.[1] || value;
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>AutoQA report${meta.app ? ` · ${escapeHtml(meta.app)}` : ''}</title>`,
    `<style>${pageStyle()}</style>`,
    '</head><body>',
    '<header>',
    '<p class="eyebrow">AutoQA</p>',
    `<h1>${escapeHtml(meta.app || 'Report')}</h1>`,
    `<p class="meta">${escapeHtml(identity || 'findings report')}</p>`,
    setup ? `<p class="meta">${escapeHtml(setup)}</p>` : '',
    '<p class="offline">Opens offline. Screenshots in this file stay in this file.</p>',
    '</header>',
    '<section id="summary">',
    '<h2>Summary</h2>',
    `<div class="counts">${cards}</div>`,
    renderMatrix(model),
    points,
    '</section>',
    '<div class="filters">',
    '<label>Search <input id="filter-q" type="search" autocomplete="off"></label>',
    `<label>Severity <select id="filter-severity">${optionList(SEVERITIES)}</select></label>`,
    `<label>Category <select id="filter-category">${optionList(CATEGORIES.map(([key]) => key), categoryLabel)}</select></label>`,
    `<label>Decision <select id="filter-decision">${optionList(DECISION_FILTERS)}</select></label>`,
    '<p id="filter-count"></p>',
    '</div>',
    '<section id="findings"><h2>Findings</h2>',
    renderTable(model.sections.actionable),
    '</section>',
    '<section id="rejected"><h2>Rejected</h2>',
    renderTable(model.sections.rejected),
    '</section>',
    '<section id="deferred"><h2>Deferred to human</h2>',
    renderTable(model.sections.deferred),
    '</section>',
    '<section id="previously-decided"><h2>Previously decided</h2>',
    renderTable(model.sections.previouslyDecided),
    '</section>',
    '<section id="filtered"><h2>Filtered out</h2>',
    renderTable(model.sections.filtered),
    '</section>',
    '<div id="lightbox" hidden><button type="button" id="lightbox-close">Close</button><img id="lightbox-img" alt=""></div>',
    '<footer>Rejected, deferred, and previously decided items stay out of the findings table. Filtered items were held back before the judge. The ledger is .autoqa/decisions.jsonl in the repo. This file does not change it.</footer>',
    `<script>${clientScript()}</script>`,
    '</body></html>',
    '',
  ].join('\n');
}

function readJsonl(file) {
  if (!file || !fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split(/\n/);
  const rows = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    try {
      rows.push(JSON.parse(lines[i]));
    } catch (err) {
      throw new Error(`${file}:${i + 1} is not JSON (${err.message})`);
    }
  }
  return rows;
}

function readTextOptional(file) {
  if (!fs.existsSync(file)) return '';
  return fs.readFileSync(file, 'utf8');
}

function gitText(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function readRunId(runDir) {
  const manifestPath = path.join(runDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest.runId) return String(manifest.runId);
      if (manifest.startedAt) return String(manifest.startedAt);
    } catch {
      // Fall through to the directory name.
    }
  }
  return path.basename(runDir) || 'unknown';
}

function citedRels(findings) {
  const rels = new Set();
  const add = (value) => {
    const rel = safeRel(value);
    if (rel) rels.add(rel);
  };
  for (const finding of findings) {
    for (const shot of finding.evidence?.screenshots || []) add(shot);
    for (const ref of finding.evidence?.log_refs || []) {
      const parsed = parseLogRef(ref);
      if (parsed) rels.add(parsed.file);
    }
    for (const ref of finding.advocate?.evidence || []) {
      add(ref);
      const parsed = parseLogRef(ref);
      if (parsed) rels.add(parsed.file);
    }
  }
  return [...rels];
}

function readRunFiles(runDir, rels) {
  const files = new Map();
  const root = path.resolve(runDir) + path.sep;
  for (const rel of rels) {
    const abs = path.resolve(runDir, rel);
    if (abs !== path.resolve(runDir) && !abs.startsWith(root)) continue;
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    files.set(rel, fs.readFileSync(abs));
  }
  return files;
}

function loadTraceEvents(runDir) {
  const slotsDir = path.join(runDir, 'slots');
  if (!fs.existsSync(slotsDir)) return [];
  const events = [];
  const names = fs.readdirSync(slotsDir).sort((a, b) => a.localeCompare(b));
  for (const name of names) {
    const file = path.join(slotsDir, name, 'trace.jsonl');
    if (!fs.existsSync(file)) continue;
    events.push(...readJsonl(file));
  }
  return events;
}

function loadEvents(runDir) {
  const timeline = path.join(runDir, 'timeline.jsonl');
  if (fs.existsSync(timeline)) return readJsonl(timeline);
  return loadTraceEvents(runDir);
}

export function schemaFindingsPresent(runDir) {
  if (!runDir) return false;
  const file = path.join(runDir, 'findings.jsonl');
  if (!fs.existsSync(file)) return false;
  const lines = fs.readFileSync(file, 'utf8').split(/\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return false;
  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return true;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return true;
    if (typeof obj.observed === 'string') return true;
    if (obj.evidence && typeof obj.evidence === 'object' && !Array.isArray(obj.evidence)) return true;
  }
  return false;
}

export function reportMode(args, runDir) {
  const flags = new Set(Array.isArray(args) ? args : []);
  if (flags.has('--review')) return 'review';
  if (flags.has('--findings')) return 'findings';
  if (flags.has('--expect-no-new')) return 'review';
  if (schemaFindingsPresent(runDir)) return 'findings';
  return 'review';
}

export function loadFindingsReport(runDir, { ledgerFile, config, meta = {}, limits } = {}) {
  const dir = path.resolve(runDir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`run directory does not exist: ${dir}`);
  }
  const findings = readFindings(dir);
  const baseDir = config?.baseDir;
  return buildFindingsReport({
    findings,
    decisions: ledgerFile ? readJsonl(ledgerFile) : [],
    filtered: readJsonl(path.join(dir, 'filtered.jsonl')),
    events: loadEvents(dir),
    scenarios: readTextOptional(path.join(dir, 'scenarios.md')),
    files: readRunFiles(dir, citedRels(findings)),
    limits,
    meta: {
      app: meta.app || config?.name || '',
      date: meta.date || new Date().toISOString().slice(0, 10),
      commit: meta.commit ?? (baseDir ? gitText(baseDir, ['rev-parse', 'HEAD']) : ''),
      branch: meta.branch ?? (baseDir ? gitText(baseDir, ['rev-parse', '--abbrev-ref', 'HEAD']) : ''),
      runId: meta.runId || readRunId(dir),
      viewport: meta.viewport || config?.driver?.viewport || '',
      locale: meta.locale || config?.driver?.locale || '',
      theme: meta.theme || config?.driver?.colorScheme || '',
    },
  });
}

export function writeFindingsReport({ runDir, ledgerFile, config, meta, limits } = {}) {
  const model = loadFindingsReport(runDir, { ledgerFile, config, meta, limits });
  const markdown = renderFindingsMarkdown(model);
  const html = renderFindingsHtml(model);
  const dir = path.resolve(runDir);
  fs.writeFileSync(path.join(dir, 'report.md'), markdown);
  fs.writeFileSync(path.join(dir, 'report.html'), html);
  const counts = model.counts;
  console.log(`[autoqa] wrote ${path.join(dir, 'report.md')}`);
  console.log(`[autoqa] wrote ${path.join(dir, 'report.html')}`);
  console.log(
    `[autoqa] report ok: accepted ${counts.accepted}, contested ${counts.contested}, pending ${counts.pending}, needs evidence ${counts.needsEvidence}, rejected ${counts.rejected}, deferred ${counts.deferred}, previously decided ${counts.previouslyDecided}, filtered ${counts.filtered}`,
  );
  return {
    ok: true,
    kind: 'findings',
    runId: model.meta.runId,
    ...counts,
  };
}
