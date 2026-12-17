/**
 * Merge duplicate candidate findings and apply the filter gate.
 *
 * `autoqa findings merge` clusters candidates by route, component, and error
 * signature, then keeps one finding that lists every affected slot. The
 * orchestrator is the LLM pass: `--dry-run` shows the proposal, and `--confirm`
 * replaces clusters or the gate. Filtered clusters are suppressed, recorded in
 * filtered.jsonl, and appended to the ledger as lightweight rejects by the
 * filter actor. Ledger match runs after this and is not done here.
 */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_CONFIG_FILE, DEFAULT_FILTER_CONFIG, loadConfig, resolveSlots } from './config.mjs';
import {
  FINDINGS_FILE,
  findingsFile,
  fingerprintKey,
  normalizeFinding,
  readFindings,
  replaceFindings,
} from './findings.mjs';
import { appendLedger, readLedger, validateDecision } from './report.mjs';
import { DECISION_FIELDS, FILTER_ACTOR, FILTER_REASONS } from './workflow.mjs';

export const FILTERED_FILE = 'filtered.jsonl';

const SEVERITY_RANK = { P0: 0, P1: 1, P2: 2 };
const LIST_MAX = 20;
const GRACEFUL_RESPONSE = /\b(toast|retried|retry-after|recovered|gracefully|graceful|non-blocking)\b/i;
const MISHANDLED = /\b(crash|crashed|uncaught|unhandled|white screen|stuck spinner|wiped|data loss|lost the form|lost form input|stack trace)\b/i;
const AESTHETIC = /\b(colou?rs?|fonts?|padding|margins?|spacing|alignment|kerning|whitespace|shades?|rounded corners|border radius)\b/i;
const USABILITY = /\b(cannot|can't|blocked|blocks|blocking|mis-tap|mistap|data loss|crash|crashed|unreachable|impossible|obscur\w*|overlap\w*|clipped|unreadable|untappable)\b/i;
const EDGE = /\b(edge case|edge-case|empty state|maximum length|max length|single character|off-screen|rare path)\b/i;

const HELP = `autoqa findings merge — cluster candidates and apply the filter gate

Usage:
  autoqa findings merge [--run-dir <dir>] [--config <path>] [--dir <path>]
                        [--ledger <path>] [--by-design <path>] [--confirm <file>]
                        [--fault-slot <id>] [--dry-run] [--json]

Clusters candidate findings that share a route (fingerprint.screen), a component
(fingerprint.component), and an error signature. The signature is the HTTP status
or ERROR_CODE in observed when one is present, otherwise the normalized claim.
Duplicates across slots collapse to one finding. Its slots field lists every
affected slot.

The orchestrator confirms that proposal. --dry-run prints it and writes nothing.
--confirm <file> is the LLM pass and replaces the clusters, the gate, or both:

  { "clusters": [["F-0001", "F-0002"], ["F-0003"]],
    "filters": [{ "id": "F-0003", "reason": "by-design", "rationale": "..." }] }

When filters is present, it is the whole gate (an empty list keeps every cluster).
When it is omitted, the deterministic gate runs.

Reason codes, shared with the ledger: ${FILTER_REASONS.join(', ')}.
Thresholds live in autoqa.config.mjs under filter (minEvidence, nitpickMaxSeverity,
edgeCaseMaxSeverity). A ceiling of P2 filters only P2. null disables that reason.

Each filtered cluster is rewritten as status suppressed. filtered.jsonl is the
audit trail. A lightweight reject is appended to .autoqa/decisions.jsonl with
decided_by ${FILTER_ACTOR}. Earlier ledger lines are not rewritten. A human
decision (decided_by human:...) is left in place and the cluster stays a candidate
for ledger-match, which runs after merge.
`;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeRoute(screen) {
  let route = String(screen || '').trim();
  const cut = route.search(/[?#]/);
  if (cut >= 0) route = route.slice(0, cut);
  if (route.length > 1 && route.endsWith('/')) route = route.slice(0, -1);
  return route || '/';
}

export function normalizeClaim(claim) {
  return String(claim || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

/** Error signature: status codes and ERROR_CODES from observed, else the claim slug. */
export function errorSignature(finding) {
  const observed = String(finding?.observed || '');
  const statuses = [...observed.matchAll(/\b([45]\d{2})\b/g)].map((match) => match[1]);
  const codes = [...observed.matchAll(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)].map((match) => match[1]);
  const tokens = [...new Set([...statuses, ...codes])].sort();
  if (tokens.length) return tokens.join('+');
  return normalizeClaim(finding?.fingerprint?.claim) || 'unspecified';
}

export function clusterKey(finding) {
  const route = normalizeRoute(finding?.fingerprint?.screen);
  const component = String(finding?.fingerprint?.component || '').trim();
  return `${route}\n${component}\n${errorSignature(finding)}`;
}

function evidenceCount(finding) {
  const evidence = finding.evidence || {};
  return (evidence.screenshots?.length || 0) + (evidence.netlog_ids?.length || 0) + (evidence.log_refs?.length || 0);
}

function severityWithin(severity, ceiling) {
  if (ceiling == null) return false;
  if (!Object.prototype.hasOwnProperty.call(SEVERITY_RANK, severity)) return false;
  if (!Object.prototype.hasOwnProperty.call(SEVERITY_RANK, ceiling)) return false;
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[ceiling];
}

function compareSurvivor(a, b) {
  const severity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
  if (severity) return severity;
  const evidence = evidenceCount(b) - evidenceCount(a);
  if (evidence) return evidence;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function unionList(members, key, cap) {
  const out = [];
  const seen = new Set();
  for (const member of members) {
    for (const entry of member.evidence[key]) {
      if (seen.has(entry) || out.length >= cap) continue;
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

function combinedText(members) {
  return members
    .map((member) => [
      member.observed,
      member.expected,
      member.why_it_matters,
      member.scenario,
      member.step,
      member.fingerprint?.claim,
      member.fingerprint?.lens,
      member.fingerprint?.component,
      member.fingerprint?.screen,
    ].join('\n'))
    .join('\n');
}

function memberSlots(member) {
  return [member.slot, ...(member.slots || [])];
}

export function matchByDesign(members, byDesignText) {
  if (!byDesignText || !String(byDesignText).trim()) return null;
  const hay = combinedText(members).toLowerCase();
  for (const line of String(byDesignText).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const bullet = trimmed.replace(/^[-*]\s+/, '').trim();
    if (!bullet) continue;
    for (const match of bullet.matchAll(/autoqa-intentional:\s*([A-Za-z0-9][\w.-]*)/gi)) {
      if (hay.includes(match[1].toLowerCase())) return { bullet };
    }
    for (const match of bullet.matchAll(/`([^`]{6,})`/g)) {
      const token = match[1].trim().toLowerCase();
      if (token && hay.includes(token)) return { bullet };
    }
    for (const member of members) {
      const claim = String(member.fingerprint?.claim || '').trim().toLowerCase();
      if (claim.length >= 20 && bullet.toLowerCase().includes(claim)) return { bullet };
    }
  }
  return null;
}

function screenshotExists(runDir, rel) {
  if (typeof rel !== 'string' || !rel.trim()) return false;
  const root = path.resolve(runDir);
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) return false;
  try {
    return fs.statSync(abs).isFile();
  } catch {
    return false;
  }
}

function evidenceGap(finding, filter, runDir) {
  const count = evidenceCount(finding);
  if (count < filter.minEvidence) {
    const noun = count === 1 ? 'entry' : 'entries';
    return `Evidence has ${count} ${noun}; filter.minEvidence is ${filter.minEvidence}.`;
  }
  if (!filter.checkEvidenceFiles || !runDir) return null;
  if (finding.evidence.netlog_ids.length || finding.evidence.log_refs.length) return null;
  if (finding.evidence.screenshots.some((rel) => screenshotExists(runDir, rel))) return null;
  return 'Screenshot evidence is not in the run directory.';
}

function entirelyFaultInjected(members, faultSlots) {
  if (!faultSlots.size) return false;
  for (const member of members) {
    for (const slot of memberSlots(member)) {
      if (!faultSlots.has(slot)) return false;
    }
  }
  return true;
}

/**
 * Deterministic filter gate. Returns `{reason, rationale}` or null to keep.
 * Order: no-evidence, by-design, graceful-fault, nitpick, edge-case.
 */
export function evaluateFilter(finding, {
  filter = DEFAULT_FILTER_CONFIG,
  byDesignText = '',
  faultSlots = new Set(),
  members = null,
  runDir = null,
} = {}) {
  const group = members?.length ? members : [finding];
  const slots = faultSlots instanceof Set ? faultSlots : new Set(faultSlots || []);
  const gap = evidenceGap(finding, filter, runDir);
  if (gap) return { reason: 'no-evidence', rationale: gap };
  const designed = matchByDesign(group, byDesignText);
  if (designed) return { reason: 'by-design', rationale: `Matched by-design.md: ${designed.bullet}` };
  const text = combinedText(group);
  if (entirelyFaultInjected(group, slots) && GRACEFUL_RESPONSE.test(text) && !MISHANDLED.test(text)) {
    return { reason: 'graceful-fault', rationale: 'Fault-injected slots showed a handled error response.' };
  }
  if (severityWithin(finding.severity, filter.nitpickMaxSeverity) && AESTHETIC.test(text) && !USABILITY.test(text)) {
    return {
      reason: 'nitpick',
      rationale: `${finding.severity} aesthetic note is within nitpickMaxSeverity ${filter.nitpickMaxSeverity}.`,
    };
  }
  if (severityWithin(finding.severity, filter.edgeCaseMaxSeverity) && EDGE.test(text) && !USABILITY.test(text)) {
    return {
      reason: 'edge-case',
      rationale: `${finding.severity} edge case is within edgeCaseMaxSeverity ${filter.edgeCaseMaxSeverity}.`,
    };
  }
  return null;
}

function defaultRationale(reason, finding) {
  if (reason === 'by-design') return 'Filtered as by-design.';
  if (reason === 'graceful-fault') return 'Fault-injected slots showed a handled error response.';
  if (reason === 'nitpick') return `${finding.severity} aesthetic note filtered as nitpick.`;
  if (reason === 'edge-case') return `${finding.severity} edge case filtered.`;
  if (reason === 'no-evidence') return 'The finding does not meet the evidence minimum.';
  return `Filtered as ${reason}.`;
}

export function parseConfirm(value) {
  if (!isPlainObject(value)) throw new Error('merge confirm file must be a JSON object');
  for (const key of Object.keys(value)) {
    if (key !== 'clusters' && key !== 'filters') throw new Error(`unknown merge confirm field "${key}"`);
  }
  let clusters = null;
  if (value.clusters !== undefined) {
    if (!Array.isArray(value.clusters)) throw new Error('merge confirm clusters must be an array of id lists');
    clusters = value.clusters.map((group, index) => {
      if (!Array.isArray(group) || group.length === 0 || !group.every((id) => typeof id === 'string' && id.trim())) {
        throw new Error(`merge confirm clusters[${index}] must be a non-empty list of finding ids`);
      }
      return group.map((id) => id.trim());
    });
  }
  let filters = null;
  if (value.filters !== undefined) {
    if (!Array.isArray(value.filters)) throw new Error('merge confirm filters must be an array');
    const seen = new Map();
    filters = [];
    value.filters.forEach((entry, index) => {
      if (!isPlainObject(entry)) throw new Error(`merge confirm filters[${index}] must be an object`);
      for (const key of Object.keys(entry)) {
        if (key !== 'id' && key !== 'reason' && key !== 'rationale') {
          throw new Error(`unknown merge confirm filters[${index}] field "${key}"`);
        }
      }
      if (typeof entry.id !== 'string' || !entry.id.trim()) {
        throw new Error(`merge confirm filters[${index}].id must be a finding id`);
      }
      const id = entry.id.trim();
      if (!FILTER_REASONS.includes(entry.reason)) {
        throw new Error(`merge confirm filters[${index}].reason must be one of ${FILTER_REASONS.join(', ')}`);
      }
      let rationale = '';
      if (entry.rationale !== undefined && entry.rationale !== null && entry.rationale !== '') {
        if (typeof entry.rationale !== 'string' || !entry.rationale.trim()) {
          throw new Error(`merge confirm filters[${index}].rationale must be a string`);
        }
        rationale = entry.rationale.trim();
        if (rationale.length > 2000) {
          throw new Error(`merge confirm filters[${index}].rationale must be at most 2000 characters`);
        }
      }
      const prior = seen.get(id);
      if (prior && prior.reason !== entry.reason) {
        throw new Error(`merge confirm filters repeat ${id} with a different reason`);
      }
      if (!prior) {
        const stored = { id, reason: entry.reason, rationale };
        seen.set(id, stored);
        filters.push(stored);
      }
    });
  }
  return { clusters, filters };
}

function groupCandidates(candidates, confirm) {
  if (!confirm?.clusters) {
    const groups = [];
    const index = new Map();
    for (const finding of candidates) {
      const key = clusterKey(finding);
      if (!index.has(key)) {
        index.set(key, groups.length);
        groups.push([]);
      }
      groups[index.get(key)].push(finding);
    }
    return groups;
  }
  const byId = new Map(candidates.map((finding) => [finding.id, finding]));
  const seen = new Set();
  const groups = [];
  for (const ids of confirm.clusters) {
    const members = [];
    for (const id of ids) {
      if (seen.has(id)) throw new Error(`merge confirm repeats ${id}`);
      const finding = byId.get(id);
      if (!finding) throw new Error(`merge confirm clusters unknown candidate ${id}`);
      seen.add(id);
      members.push(finding);
    }
    groups.push(members);
  }
  const missing = candidates.filter((finding) => !seen.has(finding.id)).map((finding) => finding.id);
  if (missing.length) {
    throw new Error(`merge confirm clusters must include every candidate exactly once: missing ${missing.join(', ')}`);
  }
  return groups;
}

function mergeCluster(members) {
  const ordered = [...members].sort(compareSurvivor);
  const primary = ordered[0];
  const slots = [...new Set(ordered.flatMap((member) => memberSlots(member)))].sort((a, b) => a.localeCompare(b));
  const mergedFrom = [...new Set(ordered.flatMap((member) => [member.id, ...(member.merged_from || [])]))]
    .filter((id) => id !== primary.id)
    .sort((a, b) => a.localeCompare(b));
  const draft = {
    ...primary,
    evidence: {
      screenshots: unionList(ordered, 'screenshots', LIST_MAX),
      netlog_ids: unionList(ordered, 'netlog_ids', LIST_MAX),
      log_refs: unionList(ordered, 'log_refs', LIST_MAX),
    },
    slots,
    status: 'candidate',
    decision_ref: null,
    advocate: null,
  };
  if (mergedFrom.length) draft.merged_from = mergedFrom;
  else delete draft.merged_from;
  return normalizeFinding(draft);
}

function maxDecisionNumber(ledger) {
  let max = 0;
  for (const entry of ledger) {
    const match = String(entry?.id || '').match(/^D-(\d+)$/);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max;
}

function latestByFingerprint(ledger) {
  const map = new Map();
  for (const entry of ledger) {
    if (!entry?.fingerprint) continue;
    let key;
    try {
      key = fingerprintKey(entry.fingerprint);
    } catch {
      continue;
    }
    map.set(key, entry);
  }
  return map;
}

function humanCovering(members, latest) {
  for (const member of members) {
    let key;
    try {
      key = fingerprintKey(member.fingerprint);
    } catch {
      continue;
    }
    const entry = latest.get(key);
    if (entry && String(entry.decided_by || '').startsWith('human:')) return entry;
  }
  return null;
}

function reusableFilter(merged, latest, reason) {
  let key;
  try {
    key = fingerprintKey(merged.fingerprint);
  } catch {
    return null;
  }
  const entry = latest.get(key);
  if (!entry) return null;
  if (entry.decided_by === FILTER_ACTOR && entry.verdict === 'reject' && entry.reason === reason) return entry;
  return null;
}

function ledgerEvidence(finding) {
  return [
    ...finding.evidence.screenshots,
    ...finding.evidence.netlog_ids,
    ...finding.evidence.log_refs,
  ];
}

function buildDecision({ id, finding, reason, rationale, runId, commit, date }) {
  const fingerprint = {};
  for (const key of ['kind', 'screen', 'component', 'lens', 'claim', 'direction']) {
    fingerprint[key] = finding.fingerprint[key];
  }
  const entry = {
    id,
    fingerprint,
    verdict: 'reject',
    reason,
    rationale,
    evidence: ledgerEvidence(finding),
    advocate_position: reason,
    decided_by: FILTER_ACTOR,
    run_id: runId,
    commit: commit || '',
    code_refs: [],
    reopen_if: [],
    date,
  };
  const ordered = {};
  for (const field of DECISION_FIELDS) ordered[field] = entry[field];
  validateDecision(ordered);
  return ordered;
}

function gateFor(members, merged, confirm, ctx) {
  if (confirm?.filters) {
    const ids = new Set(members.map((member) => member.id));
    const hits = confirm.filters.filter((entry) => ids.has(entry.id));
    if (!hits.length) return null;
    const reasons = new Set(hits.map((entry) => entry.reason));
    if (reasons.size > 1) {
      throw new Error(`cluster ${members.map((member) => member.id).join(', ')} has conflicting filter reasons`);
    }
    const hit = hits.find((entry) => entry.rationale) || hits[0];
    return { reason: hit.reason, rationale: hit.rationale || defaultRationale(hit.reason, merged) };
  }
  return evaluateFilter(merged, { ...ctx, members });
}

function filteredRecord(merged, members, gate) {
  return {
    id: merged.id,
    source_ids: [...new Set(members.flatMap((member) => [member.id, ...(member.merged_from || [])]))]
      .sort((a, b) => a.localeCompare(b)),
    slots: [...merged.slots],
    reason: gate.reason,
    rationale: gate.rationale,
    fingerprint: merged.fingerprint,
    decision_ref: merged.decision_ref,
    severity: merged.severity,
    observed: merged.observed,
    route: normalizeRoute(merged.fingerprint.screen),
    component: merged.fingerprint.component,
    error_signature: errorSignature(merged),
  };
}

function assertUnique(findings) {
  const seen = new Set();
  for (const finding of findings) {
    if (!finding || typeof finding.id !== 'string') throw new Error('findings merge expected normalized findings');
    if (seen.has(finding.id)) throw new Error(`duplicate finding id ${finding.id}`);
    seen.add(finding.id);
  }
}

/**
 * Plan the merge. Does not write. `findings` are normalized records.
 * Only `status: candidate` rows are clustered. Other statuses pass through.
 */
export function planMerge(findings, options = {}) {
  if (!Array.isArray(findings)) throw new Error('findings merge expected an array of findings');
  assertUnique(findings);
  const filter = options.filter ?? DEFAULT_FILTER_CONFIG;
  const confirm = options.confirm ?? null;
  const faultSlots = options.faultSlots instanceof Set ? options.faultSlots : new Set(options.faultSlots || []);
  const byDesignText = options.byDesignText ?? '';
  const runDir = options.runDir ?? null;
  const ledger = Array.isArray(options.ledger) ? options.ledger : [];
  const runId = options.runId || 'run';
  const commit = options.commit || '';
  const date = options.date || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`invalid decision date ${date}`);

  const candidates = findings.filter((finding) => finding.status === 'candidate');
  if (confirm?.filters) {
    const known = new Set(candidates.map((finding) => finding.id));
    for (const entry of confirm.filters) {
      if (!known.has(entry.id)) throw new Error(`merge confirm filters unknown candidate ${entry.id}`);
    }
  }
  const groups = groupCandidates(candidates, confirm);
  const latest = latestByFingerprint(ledger);
  let seq = maxDecisionNumber(ledger);
  const byMember = new Map();

  for (const members of groups) {
    const merged = mergeCluster(members);
    const human = humanCovering(members, latest);
    const gate = human ? null : gateFor(members, merged, confirm, { filter, byDesignText, faultSlots, runDir });
    let finding = merged;
    let appended = null;
    if (gate) {
      const reused = reusableFilter(merged, latest, gate.reason);
      const decisionRef = reused
        ? reused.id
        : `D-${String(seq + 1).padStart(4, '0')}`;
      if (!reused) seq += 1;
      finding = normalizeFinding({ ...merged, status: 'suppressed', decision_ref: decisionRef, advocate: null });
      if (!reused) {
        appended = buildDecision({
          id: decisionRef,
          finding,
          reason: gate.reason,
          rationale: gate.rationale,
          runId,
          commit,
          date,
        });
        latest.set(fingerprintKey(finding.fingerprint), appended);
      }
    }
    const judged = { members, finding, gate, human, appended };
    for (const member of members) byMember.set(member.id, judged);
  }

  const output = [];
  const emitted = new Set();
  const filteredRecords = [];
  const appended = [];
  const clusters = [];
  const keptIds = [];
  const heldForHuman = [];

  for (const finding of findings) {
    if (finding.status !== 'candidate') {
      output.push(finding);
      continue;
    }
    if (emitted.has(finding.id)) continue;
    const judged = byMember.get(finding.id);
    for (const member of judged.members) emitted.add(member.id);
    output.push(judged.finding);
    const cluster = {
      ids: judged.members.map((member) => member.id),
      keep: judged.finding.id,
      slots: [...judged.finding.slots],
      route: normalizeRoute(judged.finding.fingerprint.screen),
      component: judged.finding.fingerprint.component,
      error_signature: errorSignature(judged.finding),
      filter: judged.gate
        ? { reason: judged.gate.reason, rationale: judged.gate.rationale, decision_ref: judged.finding.decision_ref }
        : null,
      held_for_human: judged.human ? judged.human.id : null,
    };
    clusters.push(cluster);
    if (judged.gate) {
      filteredRecords.push(filteredRecord(judged.finding, judged.members, judged.gate));
      if (judged.appended) appended.push(judged.appended);
    } else {
      keptIds.push(judged.finding.id);
      if (judged.human) heldForHuman.push({ id: judged.finding.id, decision_ref: judged.human.id });
    }
  }

  return { findings: output, filteredRecords, appended, keptIds, heldForHuman, clusters };
}

export function readFiltered(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const records = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    try {
      records.push(JSON.parse(lines[i]));
    } catch (err) {
      throw new Error(`${path.basename(file)}:${i + 1} is not JSON (${err.message})`);
    }
  }
  return records;
}

export function mergeFilteredAudit(existing, records, { keepIds = [], liveIds = null } = {}) {
  const drop = new Set(keepIds);
  const live = liveIds ? new Set(liveIds) : null;
  const map = new Map();
  for (const record of existing) {
    if (!record || typeof record.id !== 'string') continue;
    if (drop.has(record.id)) continue;
    if (live && !live.has(record.id)) continue;
    map.set(record.id, record);
  }
  for (const record of records) map.set(record.id, record);
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function writeFilteredFile(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = records.length ? `${records.map((record) => JSON.stringify(record)).join('\n')}\n` : '';
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function applyOutputs(runDir, result, { filteredPath, ledgerFile }) {
  const findingsPath = findingsFile(runDir);
  const previousFindings = fs.existsSync(findingsPath) ? fs.readFileSync(findingsPath) : null;
  const previousFiltered = fs.existsSync(filteredPath) ? fs.readFileSync(filteredPath) : null;
  const liveIds = result.findings.map((finding) => finding.id);
  const audit = mergeFilteredAudit(readFiltered(filteredPath), result.filteredRecords, {
    keepIds: result.keptIds,
    liveIds,
  });
  try {
    replaceFindings(runDir, result.findings);
    writeFilteredFile(filteredPath, audit);
    if (result.appended.length) appendLedger(ledgerFile, result.appended);
  } catch (err) {
    if (previousFindings === null) fs.rmSync(findingsPath, { force: true });
    else fs.writeFileSync(findingsPath, previousFindings);
    if (previousFiltered === null) fs.rmSync(filteredPath, { force: true });
    else fs.writeFileSync(filteredPath, previousFiltered);
    throw err;
  }
  return audit;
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

async function resolveRunDir(flags, config) {
  if (flags['run-dir']) return path.resolve(flags['run-dir']);
  const runDir = config ? currentRunDir(config.workDir) : null;
  if (!runDir) throw new Error('no run directory. Pass --run-dir or run autoqa workflow open');
  return runDir;
}

async function loadOptionalConfig(flags) {
  const project = path.resolve(flags.dir || process.cwd());
  const configPath = flags.config ? path.resolve(project, flags.config) : path.join(project, DEFAULT_CONFIG_FILE);
  if (!fs.existsSync(configPath)) {
    if (flags.config) throw new Error(`Config file not found at ${configPath}`);
    return null;
  }
  return loadConfig(configPath);
}

function readByDesign(flags, config) {
  const file = flags['by-design']
    ? path.resolve(flags['by-design'])
    : config?.docs?.byDesign || '';
  if (!file) return '';
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`by-design file not found: ${file}`);
  return fs.readFileSync(file, 'utf8');
}

async function collectFaultSlots(runDir, config, flags) {
  const slots = new Set(flags['fault-slot'] || []);
  const manifestPath = path.join(runDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      throw new Error(`cannot read manifest.json: ${err.message}`);
    }
    for (const slot of manifest.slots || []) {
      if (slot?.faultInjected && slot.id) slots.add(String(slot.id));
    }
  }
  if (config) {
    const resolved = await resolveSlots(config);
    for (const slot of resolved) {
      if (slot?.faultInjected && slot.id) slots.add(String(slot.id));
    }
  }
  return slots;
}

function readRunId(runDir) {
  const manifestPath = path.join(runDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest.runId) return String(manifest.runId);
    } catch {
      // The directory name is the run id when the manifest is unreadable.
    }
  }
  return path.basename(runDir) || 'run';
}

function gitCommit(cwd) {
  if (!cwd) return '';
  try {
    return execSync('git rev-parse HEAD', {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function parseMergeArgs(args) {
  const flags = { 'fault-slot': [] };
  const positionals = [];
  const valueFlags = new Set(['run-dir', 'dir', 'config', 'ledger', 'by-design', 'confirm']);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '--dry-run') {
      flags.dryRun = true;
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
    if (key === 'fault-slot') {
      const value = eq > 2 ? arg.slice(eq + 1) : args[i + 1];
      if (value === undefined || String(value).startsWith('--')) throw new Error('--fault-slot requires a value');
      flags['fault-slot'].push(value);
      if (eq === -1) i += 1;
      continue;
    }
    if (!valueFlags.has(key)) throw new Error(`unknown flag --${key}`);
    if (flags[key] !== undefined) throw new Error(`duplicate --${key}`);
    const value = eq > 2 ? arg.slice(eq + 1) : args[i + 1];
    if (value === undefined || String(value).startsWith('--')) throw new Error(`--${key} requires a value`);
    flags[key] = value;
    if (eq === -1) i += 1;
  }
  return { flags, positionals };
}

function loadConfirm(file) {
  const resolved = path.resolve(file);
  let text;
  try {
    text = fs.readFileSync(resolved, 'utf8');
  } catch (err) {
    throw new Error(`cannot read merge confirm file: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`merge confirm file is not JSON: ${err.message}`);
  }
  return parseConfirm(parsed);
}

function summaryOf(result, { dryRun }) {
  return {
    dryRun,
    candidates: result.clusters.reduce((sum, cluster) => sum + cluster.ids.length, 0),
    kept: result.clusters.filter((cluster) => !cluster.filter).map((cluster) => ({
      id: cluster.keep,
      slots: cluster.slots,
      ids: cluster.ids,
    })),
    filtered: result.filteredRecords.map((record) => ({
      id: record.id,
      reason: record.reason,
      decision_ref: record.decision_ref,
      source_ids: record.source_ids,
      slots: record.slots,
    })),
    appended: result.appended.map((entry) => entry.id),
    heldForHuman: result.heldForHuman,
    clusters: result.clusters,
  };
}

function printSummary(summary, { filteredPath, ledgerFile }) {
  const prefix = summary.dryRun ? '[autoqa] dry-run:' : '[autoqa]';
  console.log(`${prefix} findings merge: ${summary.candidates} candidates, ${summary.kept.length} kept, ${summary.filtered.length} filtered`);
  for (const cluster of summary.clusters) {
    if (cluster.filter) {
      console.log(`[autoqa] filtered ${cluster.keep} ${cluster.filter.reason} -> ${cluster.filter.decision_ref} slots ${cluster.slots.join(', ')}`);
    } else if (cluster.ids.length > 1) {
      console.log(`[autoqa] collapsed ${cluster.ids.join(', ')} -> ${cluster.keep} slots ${cluster.slots.join(', ')}`);
    }
    if (cluster.held_for_human) {
      console.log(`[autoqa] held ${cluster.keep} for human decision ${cluster.held_for_human}`);
    }
  }
  if (!summary.dryRun) {
    console.log(`[autoqa] filtered.jsonl: ${filteredPath}`);
    if (ledgerFile) console.log(`[autoqa] ledger: ${ledgerFile} (+${summary.appended.length})`);
  }
}

async function mergeFromCli(args) {
  const parsed = parseMergeArgs(args);
  if (parsed.flags.help) {
    console.log(HELP);
    return;
  }
  if (parsed.positionals.length) throw new Error('findings merge takes no positional arguments. Free prose is rejected.');
  const config = await loadOptionalConfig(parsed.flags);
  const runDir = await resolveRunDir(parsed.flags, config);
  const ledgerFile = parsed.flags.ledger
    ? path.resolve(parsed.flags.ledger)
    : config
      ? path.join(config.baseDir, '.autoqa', 'decisions.jsonl')
      : null;
  const confirm = parsed.flags.confirm ? loadConfirm(parsed.flags.confirm) : null;
  if (!fs.existsSync(findingsFile(runDir))) {
    throw new Error(`findings.jsonl is missing in ${runDir}. Record candidates before merge.`);
  }
  const findings = readFindings(runDir);
  const result = planMerge(findings, {
    filter: config?.filter ?? DEFAULT_FILTER_CONFIG,
    confirm,
    byDesignText: readByDesign(parsed.flags, config),
    faultSlots: await collectFaultSlots(runDir, config, parsed.flags),
    ledger: ledgerFile ? readLedger(ledgerFile) : [],
    runDir,
    runId: readRunId(runDir),
    commit: gitCommit(config?.baseDir),
    date: new Date().toISOString().slice(0, 10),
  });
  if (result.appended.length && !ledgerFile) {
    throw new Error('pass --ledger or run from a project with autoqa.config.mjs');
  }
  const filteredPath = path.join(runDir, FILTERED_FILE);
  if (!parsed.flags.dryRun) applyOutputs(runDir, result, { filteredPath, ledgerFile });
  const summary = summaryOf(result, { dryRun: Boolean(parsed.flags.dryRun) });
  if (parsed.flags.json) console.log(JSON.stringify(summary, null, 2));
  else printSummary(summary, { filteredPath, ledgerFile });
}

export async function cmdFindings(args = []) {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(HELP);
    return;
  }
  if (sub === 'merge') {
    await mergeFromCli(rest);
    return;
  }
  throw new Error(`unknown findings command "${sub}". Try: autoqa findings --help`);
}

export { FINDINGS_FILE };
