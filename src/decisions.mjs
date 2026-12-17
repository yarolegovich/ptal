/**
 * Append-only decision ledger at `.ptal/decisions.jsonl`.
 *
 * Run directories are temporary. This file lives in the target repo.
 * Each line is a validated decision. Lines are never edited. A later line
 * with the same id supersedes it and stays in `show` history. The fingerprint
 * is stable for that id (`computeFingerprint`).
 *
 * `decided_by` is `judge`, `filter`, or `human:<name>`. A current human line is
 * final unless its action is `reopen`. Agent writes cannot supersede a settled
 * line and cannot use `human:`. Filter rejects (`ptal findings merge`) use
 * `decided_by` `filter` and store the filter reason in `reason` and
 * `advocate_position`.
 *
 * Optional `finding_id` links a finding. Optional `action` is `override` or
 * `reopen` (omitted means `decide`). `reopen_if` uses `code_refs_changed`,
 * `new_evidence_kind:<kind>`, and `severity>=P0|P1|P2` for later rounds.
 * P0 is the most severe, so `severity>=P1` means P0 or P1.
 */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { docsPath, envWithLegacyFallback } from './config.mjs';
import { FindingValidationError, fingerprintKey, normalizeFingerprint } from './findings.mjs';
import { DECISION_FIELDS, FILTER_ACTOR, FILTER_REASONS, VERDICTS } from './workflow.mjs';

export { fingerprintKey };

export const ADVOCATE_POSITIONS = [
  'intentional',
  'fix-regresses',
  'not-reproducible',
  'artifact',
  'inconsistent',
  'severity-overstated',
  'cheaper-alternative',
  'concede',
];

/** Stored only when the line is not the implicit `decide` action. */
export const DECISION_ACTIONS = ['decide', 'override', 'reopen'];

/** Advocate positions plus the filter-reject reasons stored in the same field. */
const POSITION_VALUES = [...ADVOCATE_POSITIONS, ...FILTER_REASONS];

export const OPTIONAL_DECISION_FIELDS = ['finding_id', 'action'];

const decisionAppendListeners = [];

/**
 * Derived views (the product map) register here. Listeners run after a
 * successful append and must not append to the ledger themselves.
 */
export function onDecisionsAppended(listener) {
  if (typeof listener === 'function') decisionAppendListeners.push(listener);
}

function notifyDecisionsAppended(ledgerFile) {
  for (const listener of decisionAppendListeners) {
    try {
      listener(ledgerFile);
    } catch {
      // A view of the ledger must not roll back a line that was already appended.
    }
  }
}

/** A rejection reason current on this many decisions is a by-design suggestion. */
export const BY_DESIGN_REPEAT = 3;

const REOPEN_IF_RULE = /^(?:code_refs_changed|new_evidence_kind:[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*|severity>=P[012])$/;
const DECISION_ID = /^D-\d{4,8}$/;
const FINDING_ID = /^F-[A-Za-z0-9][A-Za-z0-9._:-]{0,78}$/;
const HUMAN_ACTOR = /^human:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LIST_MAX = 20;
const TEXT_MAX = 2000;

const DECISIONS_HELP = `ptal decisions — append-only decision ledger in the target repo

Usage:
  ptal decisions list [--ledger <path>] [--dir <path>] [--all] [--json]
  ptal decisions show <id> [--ledger <path>] [--dir <path>] [--json]
  ptal decisions override <id> <verdict> --reason <text>
        [--by <name>] [--rationale <text>] [--ledger <path>] [--dir <path>]
        [--date <YYYY-MM-DD>] [--commit <sha>] [--run-id <id>]
  ptal decisions reopen <id> [--reason <text>] [--by <name>]
        [--ledger <path>] [--dir <path>] [--date <YYYY-MM-DD>] [--commit <sha>] [--run-id <id>]
  ptal decisions export [--out <file>] [--ledger <path>] [--dir <path>]
  ptal decisions init [--dir <path>]

The ledger is .ptal/decisions.jsonl. Writes append a line. They do not edit
earlier lines. show prints every line for an id. The last line is current.
override appends a human line and is shown as final. reopen appends a human
reopen, which is not final. init creates an empty ledger and does not
overwrite one. A rejection reason that is current on ${BY_DESIGN_REPEAT} or more
decisions is suggested as a by-design.md line. The file is not edited.

Schema: skills/ptal/references/decisions-schema.md
`;

export class DecisionValidationError extends Error {
  constructor(issues) {
    const list = [];
    for (const issue of issues) {
      if (issue && !list.includes(issue)) list.push(issue);
    }
    super(`invalid decision: ${list.join('; ')}`);
    this.name = 'DecisionValidationError';
    this.issues = list;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function textIssue(value, label, { max = TEXT_MAX, allowEmpty = false } = {}) {
  if (typeof value !== 'string') return { issue: `${label} must be a string` };
  const trimmed = value.trim();
  if (!allowEmpty && !trimmed) return { issue: `${label} must be a non-empty string` };
  if (trimmed.length > max) return { issue: `${label} must be at most ${max} characters` };
  if (/[\r\n]/.test(trimmed)) return { issue: `${label} must be a single line` };
  return { value: trimmed };
}

function pushText(issues, target, key, value, options) {
  const result = textIssue(value, key, options);
  if (result.issue) issues.push(result.issue);
  else target[key] = result.value;
}

function stringList(issues, value, label, { pattern, patternHint } = {}) {
  if (!Array.isArray(value)) {
    issues.push(`${label} must be an array of strings`);
    return [];
  }
  if (value.length > LIST_MAX) {
    issues.push(`${label} must contain at most ${LIST_MAX} entries`);
    return [];
  }
  const out = [];
  for (const entry of value) {
    const result = textIssue(entry, `${label} entries`, { max: 500 });
    if (result.issue) {
      issues.push(`${label} entries must be non-empty strings`);
      return [];
    }
    if (pattern && !pattern.test(result.value)) {
      issues.push(patternHint || `${label} entries do not match the ledger rules`);
      return [];
    }
    out.push(result.value);
  }
  return out;
}

function unknownKeys(input, allowed) {
  return Object.keys(input)
    .filter((key) => !allowed.includes(key))
    .sort()
    .map((key) => `unknown field "${key}"`);
}

function isRealDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function actionOf(entry) {
  return entry?.action || 'decide';
}

export function isHumanDecision(entry) {
  return typeof entry?.decided_by === 'string' && entry.decided_by.startsWith('human:');
}

/** A human line is final unless that line reopens the id. */
export function isFinalDecision(entry) {
  return isHumanDecision(entry) && actionOf(entry) !== 'reopen';
}

/**
 * Fingerprint for a finding, a review item, or a fingerprint object.
 * Two runs that carry the same fingerprint fields produce the same object.
 * Run ids, evidence paths, and key order do not change it. Direction does.
 */
export function computeFingerprint(input) {
  if (!isPlainObject(input)) {
    throw new DecisionValidationError(['fingerprint is required (kind, screen, component, lens, claim, direction)']);
  }
  const source = isPlainObject(input.fingerprint)
    ? input.fingerprint
    : {
        kind: input.kind,
        screen: input.screen,
        component: input.component,
        lens: input.lens,
        claim: input.claim,
        direction: input.direction,
      };
  try {
    return normalizeFingerprint(source);
  } catch (err) {
    if (err instanceof FindingValidationError) throw new DecisionValidationError(err.issues);
    throw err;
  }
}

function collectFingerprint(input, issues) {
  if (!isPlainObject(input)) {
    issues.push('fingerprint is required (kind, screen, component, lens, claim, direction)');
    return null;
  }
  try {
    return normalizeFingerprint(input);
  } catch (err) {
    if (err instanceof FindingValidationError) {
      for (const issue of err.issues) issues.push(issue);
      return null;
    }
    throw err;
  }
}

/**
 * Validate a ledger line and return it in canonical field order.
 * `action: "decide"` and a missing action are stored without `action`.
 * `finding_id` is stored only when set.
 */
export function normalizeDecision(input) {
  const issues = [];
  if (!isPlainObject(input)) {
    throw new DecisionValidationError(['decision must be a JSON object']);
  }
  for (const issue of unknownKeys(input, [...DECISION_FIELDS, ...OPTIONAL_DECISION_FIELDS])) issues.push(issue);

  const decision = {};
  if (typeof input.id !== 'string' || !DECISION_ID.test(input.id.trim())) {
    issues.push('id must look like D-0001');
  } else {
    decision.id = input.id.trim();
  }

  const fingerprint = collectFingerprint(input.fingerprint, issues);
  if (fingerprint) decision.fingerprint = fingerprint;

  if (!VERDICTS.includes(input.verdict)) {
    issues.push(`verdict must be one of ${VERDICTS.join(', ')}`);
  } else {
    decision.verdict = input.verdict;
  }

  pushText(issues, decision, 'reason', input.reason, { max: 160 });
  const rationale = textIssue(input.rationale, 'rationale', { max: TEXT_MAX });
  if (rationale.issue) issues.push(rationale.issue);
  else if (/[\r\n]/.test(input.rationale.trim())) {
    issues.push('rationale must be a single line');
  } else {
    decision.rationale = rationale.value;
  }

  const evidence = stringList(issues, input.evidence, 'evidence');
  if (Array.isArray(input.evidence) && input.evidence.length === 0) {
    issues.push('evidence needs at least one checkable ref');
  } else if (evidence.length) {
    decision.evidence = evidence;
  }

  if (input.advocate_position === null) {
    decision.advocate_position = null;
  } else if (!POSITION_VALUES.includes(input.advocate_position)) {
    issues.push(
      `advocate_position must be one of ${ADVOCATE_POSITIONS.join(', ')}, a filter reason (${FILTER_REASONS.join(', ')}), or null`,
    );
  } else {
    decision.advocate_position = input.advocate_position;
  }

  if (input.decided_by === 'judge' || input.decided_by === FILTER_ACTOR) {
    decision.decided_by = input.decided_by;
  } else if (typeof input.decided_by === 'string' && HUMAN_ACTOR.test(input.decided_by.trim())) {
    decision.decided_by = input.decided_by.trim();
  } else {
    issues.push('decided_by must be judge, filter, or human:<name>');
  }

  pushText(issues, decision, 'run_id', input.run_id, { max: 200 });

  if (typeof input.commit !== 'string' || !/^(?:[0-9a-fA-F]{1,64})?$/.test(input.commit.trim())) {
    issues.push('commit must be empty or a hex sha');
  } else {
    decision.commit = input.commit.trim();
  }

  const codeRefs = stringList(issues, input.code_refs, 'code_refs');
  if (Array.isArray(input.code_refs)) decision.code_refs = codeRefs;

  const reopenIf = stringList(issues, input.reopen_if, 'reopen_if', {
    pattern: REOPEN_IF_RULE,
    patternHint: 'reopen_if entries must be code_refs_changed, new_evidence_kind:<kind>, or severity>=P0|P1|P2',
  });
  if (Array.isArray(input.reopen_if) && input.reopen_if.length <= LIST_MAX) decision.reopen_if = reopenIf;

  if (typeof input.date !== 'string' || !isRealDate(input.date.trim())) {
    issues.push('date must be YYYY-MM-DD');
  } else {
    decision.date = input.date.trim();
  }

  if (input.finding_id === undefined || input.finding_id === null || input.finding_id === '') {
    decision.finding_id = undefined;
  } else if (typeof input.finding_id !== 'string' || !FINDING_ID.test(input.finding_id.trim())) {
    issues.push('finding_id must look like F-0001');
  } else {
    decision.finding_id = input.finding_id.trim();
  }

  if (input.action === undefined || input.action === null || input.action === 'decide' || input.action === '') {
    decision.action = undefined;
  } else if (input.action !== 'override' && input.action !== 'reopen') {
    issues.push('action must be decide, override, or reopen');
  } else {
    decision.action = input.action;
  }

  if (issues.length) throw new DecisionValidationError(issues);
  if (DECISION_FIELDS.some((field) => decision[field] === undefined)) {
    throw new DecisionValidationError(['decision is incomplete']);
  }

  const ordered = {};
  for (const field of DECISION_FIELDS) ordered[field] = decision[field];
  if (decision.finding_id) ordered.finding_id = decision.finding_id;
  if (decision.action) ordered.action = decision.action;
  return ordered;
}

export function decisionsFile(root) {
  if (!root || typeof root !== 'string') throw new Error('project directory is required');
  // Prefer `.ptal/`; fall back to legacy `.autoqa/` when that is all that exists.
  return docsPath(root, 'decisions.jsonl');
}

function readDecisionLines(file) {
  const text = fs.readFileSync(file, 'utf8');
  const decisions = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (err) {
      throw new DecisionValidationError([`${path.basename(file)}:${i + 1} is not JSON (${err.message})`]);
    }
    try {
      decisions.push(normalizeDecision(parsed));
    } catch (err) {
      if (err instanceof DecisionValidationError) {
        throw new DecisionValidationError([`${path.basename(file)}:${i + 1} ${err.issues.join('; ')}`]);
      }
      throw err;
    }
  }
  return decisions;
}

/** Read every ledger line in order. A missing file is an empty list. */
export function readDecisions(file) {
  if (!file || typeof file !== 'string') throw new Error('ledger path is required');
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) return [];
  return readDecisionLines(resolved);
}

/** Latest line per id, in the order each id first appeared. */
export function currentDecisions(entries) {
  const map = new Map();
  for (const entry of entries) map.set(entry.id, entry);
  return [...map.values()];
}

export function decisionHistory(entries, id) {
  return entries.filter((entry) => entry.id === id);
}

/**
 * Current reject lines that share a reason, once the reason appears at least
 * three times. The line is a suggestion for by-design.md. This does not write
 * that file. Reopened ids are not current rejects.
 */
export function suggestByDesign(entries) {
  const groups = new Map();
  for (const entry of currentDecisions(entries)) {
    if (entry.verdict !== 'reject' || actionOf(entry) === 'reopen') continue;
    if (!groups.has(entry.reason)) groups.set(entry.reason, []);
    groups.get(entry.reason).push(entry);
  }
  const suggestions = [];
  for (const [reason, group] of groups) {
    if (group.length < BY_DESIGN_REPEAT) continue;
    const parts = group.map((entry) => `${entry.fingerprint.claim} (${entry.id})`);
    suggestions.push({
      reason,
      count: group.length,
      ids: group.map((entry) => entry.id),
      line: `- ${reason}: ${parts.join('; ')}`,
    });
  }
  return suggestions;
}

export function exportDecisionsMarkdown(entries) {
  const current = currentDecisions(entries);
  const suggestions = suggestByDesign(entries);
  const lines = [
    '# Decision ledger',
    '',
    'Append-only. The last line for an id is current. A human line that is not a reopen is final.',
    '',
  ];
  if (!current.length) {
    lines.push('No decisions.', '');
  }
  for (const entry of current) {
    const history = decisionHistory(entries, entry.id);
    const final = isFinalDecision(entry);
    lines.push(`## ${entry.id}${final ? ' — final' : ''}`, '');
    lines.push(`- verdict: \`${entry.verdict}\` (\`${entry.reason}\`)`);
    lines.push(`- decided by: \`${entry.decided_by}\``);
    lines.push(`- date: ${entry.date}`);
    lines.push(`- claim: ${entry.fingerprint.claim}`);
    lines.push(
      `- screen: \`${entry.fingerprint.screen}\` · component: \`${entry.fingerprint.component}\` · direction: \`${entry.fingerprint.direction}\``,
    );
    lines.push(`- rationale: ${entry.rationale}`);
    lines.push(`- evidence: ${entry.evidence.map((item) => `\`${item}\``).join(', ')}`);
    lines.push('', '### History', '');
    history.forEach((line, index) => {
      const mark = final && index === history.length - 1 ? ' final' : '';
      lines.push(
        `${index + 1}. \`${actionOf(line)}\` ${line.date} \`${line.decided_by}\` \`${line.verdict}\` (\`${line.reason}\`)${mark}`,
      );
    });
    lines.push('');
  }
  if (suggestions.length) {
    lines.push('## Suggested by-design.md lines', '');
    lines.push(
      `The same rejection reason is current on ${BY_DESIGN_REPEAT} or more decisions. These lines are suggestions, not edits to \`by-design.md\`.`,
      '',
    );
    for (const suggestion of suggestions) lines.push(suggestion.line);
    lines.push('');
  }
  return `${lines.join('\n')}`;
}

function assertCanAppend(existing, decision) {
  const key = fingerprintKey(decision.fingerprint);
  for (const line of existing) {
    if (line.id === decision.id && fingerprintKey(line.fingerprint) !== key) {
      throw new DecisionValidationError([`${decision.id} is already bound to a different fingerprint`]);
    }
  }

  let latest = null;
  for (const line of existing) {
    if (fingerprintKey(line.fingerprint) === key) latest = line;
  }
  const human = isHumanDecision(decision);
  const action = actionOf(decision);

  if (!latest) {
    if (existing.some((line) => line.id === decision.id)) {
      throw new DecisionValidationError([`${decision.id} already exists with a different fingerprint`]);
    }
    if (action === 'override' || action === 'reopen') {
      throw new DecisionValidationError([`${decision.id} does not exist`]);
    }
    return;
  }

  if (decision.id !== latest.id) {
    throw new DecisionValidationError([
      `fingerprint is already decided as ${latest.id}; append further verdicts to ${latest.id}`,
    ]);
  }
  if ((action === 'override' || action === 'reopen') && !human) {
    throw new DecisionValidationError(['override and reopen require decided_by human:<name>']);
  }
  // A judge may supersede its own needs-evidence line once with a final verdict
  // after the single allowed retest. A second needs-evidence is not allowed.
  const judgeRetestFollowup = !human
    && decision.decided_by === 'judge'
    && latest.decided_by === 'judge'
    && latest.verdict === 'needs-evidence'
    && actionOf(latest) !== 'reopen'
    && decision.verdict !== 'needs-evidence'
    && action === 'decide';
  if (actionOf(latest) !== 'reopen' && !human && !judgeRetestFollowup) {
    const note = isFinalDecision(latest) ? ' is final and' : '';
    throw new DecisionValidationError([
      `${latest.id}${note} is settled by ${latest.decided_by}; only a human can override or reopen it`,
    ]);
  }
}

function assertWriter(decision, writer) {
  if (writer !== 'agent' && writer !== 'human') {
    throw new Error('writer must be agent or human');
  }
  if (writer === 'agent' && isHumanDecision(decision)) {
    throw new DecisionValidationError(['agent writes cannot set decided_by human:<name>']);
  }
  if (writer === 'human' && !isHumanDecision(decision)) {
    throw new DecisionValidationError(['human writes must set decided_by human:<name>']);
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLedgerLock(file, fn) {
  const lockPath = `${file}.lock`;
  const deadline = Date.now() + 2000;
  let fd;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (Date.now() > deadline) throw new Error(`decision ledger is locked (${path.basename(lockPath)})`);
      sleepSync(15);
    }
  }
  try {
    return fn();
  } finally {
    fs.closeSync(fd);
    fs.rmSync(lockPath, { force: true });
  }
}

/**
 * Append decisions in one locked write. Invalid input leaves the file unchanged.
 * `writer: "agent"` (the default) cannot set `human:` and cannot supersede a
 * settled line. `writer: "human"` is the decisions CLI.
 */
export function appendDecisions(ledgerFile, inputs, { writer = 'agent' } = {}) {
  if (!Array.isArray(inputs) || inputs.length === 0) return [];
  const file = path.resolve(ledgerFile);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const written = withLedgerLock(file, () => {
    const existing = fs.existsSync(file) ? readDecisionLines(file) : [];
    const staged = existing.slice();
    const appended = [];
    for (const input of inputs) {
      const decision = normalizeDecision(input);
      assertWriter(decision, writer);
      assertCanAppend(staged, decision);
      staged.push(decision);
      appended.push(decision);
    }
    if (fs.existsSync(file)) {
      const existingText = fs.readFileSync(file);
      if (existingText.length && !existingText.toString('utf8').endsWith('\n')) {
        fs.appendFileSync(file, '\n');
      }
    }
    fs.appendFileSync(file, `${appended.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
    return appended;
  });
  notifyDecisionsAppended(file);
  return written;
}

export function appendDecision(ledgerFile, input, options) {
  return appendDecisions(ledgerFile, [input], options)[0];
}

/** Create an empty ledger. An existing file is left as it is, including with --force on init. */
export function scaffoldLedger(root) {
  const file = decisionsFile(root);
  if (fs.existsSync(file)) return { file, created: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '', 'utf8');
  return { file, created: true };
}

export function nextDecisionId(entries) {
  let max = 0;
  for (const entry of entries) {
    const match = String(entry?.id || '').match(/^D-(\d+)$/);
    if (match) max = Math.max(max, Number(match[1]));
  }
  const next = max + 1;
  const width = Math.max(4, String(next).length);
  return `D-${String(next).padStart(width, '0')}`;
}

function parseArgs(args) {
  const valueFlags = new Set(['ledger', 'dir', 'reason', 'rationale', 'by', 'date', 'commit', 'run-id', 'out']);
  const boolFlags = new Set(['json', 'all', 'help']);
  const flags = {};
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const key = eq > 2 ? arg.slice(2, eq) : arg.slice(2);
    if (boolFlags.has(key)) {
      if (flags[key] !== undefined) throw new Error(`duplicate --${key}`);
      if (eq > 2) throw new Error(`--${key} does not take a value`);
      flags[key] = true;
      continue;
    }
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

function resolveLedger(flags) {
  if (flags.ledger) return path.resolve(flags.ledger);
  return decisionsFile(flags.dir || process.cwd());
}

function humanActor(name) {
  const raw = String(
    name ||
      envWithLegacyFallback('PTAL_ACTOR', 'AUTOQA_ACTOR') ||
      process.env.USER ||
      process.env.LOGNAME ||
      'user',
  ).trim();
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug)) {
    throw new DecisionValidationError(['--by must be a name such as yarolegovich']);
  }
  return `human:${slug}`;
}

function gitCommit(cwd) {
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

function today() {
  return new Date().toISOString().slice(0, 10);
}

function requireCurrent(entries, id) {
  if (typeof id !== 'string' || !DECISION_ID.test(id)) {
    throw new DecisionValidationError(['id must look like D-0001']);
  }
  const history = decisionHistory(entries, id);
  if (!history.length) throw new Error(`no decision ${id}`);
  return history[history.length - 1];
}

function copyForward(current, overrides) {
  const next = {
    id: current.id,
    fingerprint: current.fingerprint,
    verdict: current.verdict,
    reason: current.reason,
    rationale: current.rationale,
    evidence: [...current.evidence],
    advocate_position: current.advocate_position,
    decided_by: current.decided_by,
    run_id: current.run_id,
    commit: current.commit,
    code_refs: [...current.code_refs],
    reopen_if: [...current.reopen_if],
    date: current.date,
    ...overrides,
  };
  if (current.finding_id) next.finding_id = current.finding_id;
  return next;
}

function formatSuggestions(suggestions) {
  if (!suggestions.length) return '';
  return [
    '',
    `Suggested by-design.md lines (rejection reason repeated ${BY_DESIGN_REPEAT} or more times):`,
    ...suggestions.map((item) => item.line),
  ].join('\n');
}

function formatCurrentLine(entry) {
  const state = isFinalDecision(entry) ? ' final' : actionOf(entry) === 'reopen' ? ' reopened' : '';
  return `${entry.id}${state}  ${entry.verdict}  ${entry.reason}  ${entry.decided_by}  ${actionOf(entry)}  ${entry.date}  ${entry.fingerprint.claim}`;
}

function formatShow(entries, id) {
  const history = decisionHistory(entries, id);
  if (!history.length) throw new Error(`no decision ${id}`);
  const current = history[history.length - 1];
  const final = isFinalDecision(current);
  const lines = [
    `${current.id}${final ? ' final' : actionOf(current) === 'reopen' ? ' reopened' : ''}`,
    `current: ${current.verdict} (${current.reason}) by ${current.decided_by} on ${current.date}`,
    `fingerprint: ${current.fingerprint.kind} ${current.fingerprint.screen} ${current.fingerprint.component} ${current.fingerprint.lens} ${JSON.stringify(current.fingerprint.claim)} ${current.fingerprint.direction}`,
    `rationale: ${current.rationale}`,
    `evidence: ${current.evidence.join(', ')}`,
    '',
    `history (${history.length}):`,
  ];
  history.forEach((entry, index) => {
    const mark = final && index === history.length - 1 ? ' final' : '';
    lines.push(`${index + 1}. ${actionOf(entry)} ${entry.date} ${entry.decided_by} ${entry.verdict} (${entry.reason})${mark}`);
    lines.push(`   ${entry.rationale}`);
  });
  return lines.join('\n');
}

function printList(entries, { all = false, json = false } = {}) {
  const suggestions = suggestByDesign(entries);
  if (json) {
    const payload = all
      ? {
          entries: entries.map((decision) => ({
            final: isFinalDecision(decision) && currentDecisions(entries).some((item) => item === decision),
            decision,
          })),
          suggestions,
        }
      : {
          current: currentDecisions(entries).map((decision) => ({
            final: isFinalDecision(decision),
            decision,
          })),
          suggestions,
        };
    console.log(JSON.stringify(payload));
    return;
  }
  const rows = all ? entries : currentDecisions(entries);
  if (!rows.length) console.log('No decisions.');
  for (const entry of rows) console.log(formatCurrentLine(entry));
  const suggestionText = formatSuggestions(suggestions);
  if (suggestionText) console.log(suggestionText);
}

function humanContext(flags, current) {
  const root = flags.dir ? path.resolve(flags.dir) : process.cwd();
  return {
    decided_by: humanActor(flags.by),
    date: flags.date || today(),
    commit: flags.commit !== undefined ? flags.commit : (current?.commit ?? gitCommit(root)),
    run_id: flags['run-id'] || 'cli',
  };
}

function listFromCli(args) {
  const { flags, positionals } = parseArgs(args);
  if (flags.help) {
    console.log(DECISIONS_HELP);
    return;
  }
  if (positionals.length) throw new Error('decisions list takes no id. Use decisions show <id> for history.');
  printList(readDecisions(resolveLedger(flags)), { all: flags.all === true, json: flags.json === true });
}

function showFromCli(args) {
  const { flags, positionals } = parseArgs(args);
  if (flags.help) {
    console.log(DECISIONS_HELP);
    return;
  }
  if (positionals.length !== 1) throw new Error('decisions show requires <id>');
  const entries = readDecisions(resolveLedger(flags));
  const id = positionals[0];
  requireCurrent(entries, id);
  if (flags.json) {
    const history = decisionHistory(entries, id);
    const current = history[history.length - 1];
    console.log(JSON.stringify({
      id,
      final: isFinalDecision(current),
      current,
      history,
    }));
    return;
  }
  console.log(formatShow(entries, id));
}

function overrideFromCli(args) {
  const { flags, positionals } = parseArgs(args);
  if (flags.help) {
    console.log(DECISIONS_HELP);
    return;
  }
  if (positionals.length !== 2) throw new Error('decisions override requires <id> <verdict> --reason <text>');
  if (!flags.reason) throw new Error('decisions override requires --reason <text>');
  const file = resolveLedger(flags);
  const entries = readDecisions(file);
  const current = requireCurrent(entries, positionals[0]);
  const context = humanContext(flags, current);
  const written = appendDecision(file, copyForward(current, {
    verdict: positionals[1],
    reason: flags.reason,
    rationale: flags.rationale || `Human override to ${positionals[1]}: ${flags.reason}`,
    decided_by: context.decided_by,
    run_id: context.run_id,
    commit: context.commit,
    date: context.date,
    action: 'override',
  }), { writer: 'human' });
  console.log(`${written.id} final  ${written.verdict}  ${written.reason}  ${written.decided_by}`);
}

function reopenFromCli(args) {
  const { flags, positionals } = parseArgs(args);
  if (flags.help) {
    console.log(DECISIONS_HELP);
    return;
  }
  if (positionals.length !== 1) throw new Error('decisions reopen requires <id>');
  const file = resolveLedger(flags);
  const entries = readDecisions(file);
  const current = requireCurrent(entries, positionals[0]);
  const context = humanContext(flags, current);
  const reason = flags.reason || 'reopened';
  const rationale = flags.reason
    ? `Reopened by ${context.decided_by}. ${flags.reason}`
    : `Reopened by ${context.decided_by}.`;
  const written = appendDecision(file, copyForward(current, {
    reason,
    rationale,
    decided_by: context.decided_by,
    run_id: context.run_id,
    commit: context.commit,
    date: context.date,
    action: 'reopen',
  }), { writer: 'human' });
  console.log(`${written.id} reopened  ${written.verdict}  ${written.reason}  ${written.decided_by}`);
}

function exportFromCli(args) {
  const { flags, positionals } = parseArgs(args);
  if (flags.help) {
    console.log(DECISIONS_HELP);
    return;
  }
  if (positionals.length) throw new Error('decisions export writes Markdown. Pass --out <file> to save it.');
  const markdown = exportDecisionsMarkdown(readDecisions(resolveLedger(flags)));
  if (flags.out) {
    const dest = path.resolve(flags.out);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, markdown.endsWith('\n') ? markdown : `${markdown}\n`, 'utf8');
    console.log(`[ptal] wrote ${dest}`);
    return;
  }
  process.stdout.write(markdown.endsWith('\n') ? markdown : `${markdown}\n`);
}

function initFromCli(args) {
  const { flags, positionals } = parseArgs(args);
  if (flags.help) {
    console.log(DECISIONS_HELP);
    return;
  }
  if (positionals.length) throw new Error('decisions init takes --dir <path>');
  const { file, created } = scaffoldLedger(flags.dir || process.cwd());
  if (created) console.log(`[ptal] created empty ledger ${file}`);
  else console.log(`[ptal] ledger exists ${file}`);
}

export async function cmdDecisions(args = []) {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(DECISIONS_HELP);
    return;
  }
  if (sub === 'list') {
    listFromCli(rest);
    return;
  }
  if (sub === 'show') {
    showFromCli(rest);
    return;
  }
  if (sub === 'override') {
    overrideFromCli(rest);
    return;
  }
  if (sub === 'reopen') {
    reopenFromCli(rest);
    return;
  }
  if (sub === 'export') {
    exportFromCli(rest);
    return;
  }
  if (sub === 'init') {
    initFromCli(rest);
    return;
  }
  throw new Error(`unknown decisions command "${sub}". Try: ptal decisions --help`);
}
