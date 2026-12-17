/**
 * Structured findings schema for `<runDir>/findings.jsonl`.
 *
 * Testers append candidates with `drive note --json` or `autoqa finding add`.
 * Merge, ledger match, the advocate, and adjudication update these records
 * later. This module checks the line shape and rejects invalid candidates
 * before they are written. Clustering and the filter gate live in
 * src/findings-merge.mjs.
 */

import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_CONFIG_FILE, loadConfig } from './config.mjs';

export const FINDINGS_FILE = 'findings.jsonl';

export const FINDING_FIELDS = [
  'id',
  'slot',
  'scenario',
  'step',
  'category',
  'severity',
  'observed',
  'expected',
  'why_it_matters',
  'suggested_fix',
  'risk',
  'evidence',
  'fingerprint',
  'status',
  'decision_ref',
  'advocate',
];

export const FINDING_STATUSES = [
  'candidate',
  'suppressed',
  'contested',
  'accepted',
  'rejected',
  'deferred',
];

export const FINDING_SEVERITIES = ['P0', 'P1', 'P2'];

/** CUJ lenses plus design-review candidates. */
export const FINDING_CATEGORIES = ['correctness', 'network', 'ux', 'clarity', 'design'];

export const EVIDENCE_FIELDS = ['screenshots', 'netlog_ids', 'log_refs'];

export const FINGERPRINT_FIELDS = ['kind', 'screen', 'component', 'lens', 'claim', 'direction'];

export const ADVOCATE_FIELDS = ['position', 'argument', 'evidence'];

/** Optional fields `autoqa findings merge` may add. Candidates cannot set them. */
export const FINDING_MERGE_FIELDS = ['slots', 'merged_from'];

const SLOT_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const FINDING_ID = /^F-[A-Za-z0-9][A-Za-z0-9._:-]{0,78}$/;

const PROSE_MAX = 8000;
const LIST_MAX = 20;

const FINDING_HELP = `autoqa finding — append a candidate to the run's findings.jsonl

Usage:
  autoqa finding add [--run-dir <dir>] [--slot <id>] [--json <object>]

Appends one candidate finding. Pass --json '<object>' or pipe the object on
stdin. The run directory is --run-dir, or <workDir>/current from autoqa.config.mjs.

Invalid findings are rejected and not written. Free prose is rejected.
Candidates stay status "candidate" with decision_ref and advocate null.

Schema: skills/autoqa/references/findings-schema.md
`;

export class FindingValidationError extends Error {
  constructor(issues) {
    const list = [];
    for (const issue of issues) {
      if (!list.includes(issue)) list.push(issue);
    }
    super(`invalid finding: ${list.join('; ')}`);
    this.name = 'FindingValidationError';
    this.issues = list;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function findingsFile(runDir) {
  if (!runDir || typeof runDir !== 'string') throw new Error('runDir is required');
  return path.join(path.resolve(runDir), FINDINGS_FILE);
}

function requireRunDir(runDir) {
  const dir = path.resolve(runDir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`run directory does not exist: ${dir}`);
  }
  return dir;
}

function textIssue(value, label, { max = PROSE_MAX, singleLine = false } = {}) {
  if (typeof value !== 'string') return { issue: `${label} must be a non-empty string` };
  const trimmed = value.trim();
  if (!trimmed) return { issue: `${label} must be a non-empty string` };
  if (trimmed.length > max) return { issue: `${label} must be at most ${max} characters` };
  if (singleLine && /[\r\n]/.test(trimmed)) return { issue: `${label} must be a single line` };
  return { value: trimmed };
}

function pushText(issues, target, key, value, options) {
  const result = textIssue(value, key, options);
  if (result.issue) issues.push(result.issue);
  else target[key] = result.value;
}

function stringList(issues, value, label) {
  if (value === undefined) return [];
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
    const result = textIssue(entry, `${label} entries`, { max: 500, singleLine: true });
    if (result.issue) {
      issues.push(`${label} entries must be non-empty strings`);
      return [];
    }
    out.push(result.value);
  }
  return out;
}

function normalizeNetlogId(entry) {
  if (typeof entry === 'number' && Number.isInteger(entry) && entry > 0) return `#${entry}`;
  if (typeof entry !== 'string') return null;
  const match = entry.trim().match(/^#?(\d+)$/);
  if (!match) return null;
  const n = Number(match[1]);
  if (!Number.isInteger(n) || n <= 0) return null;
  return `#${n}`;
}

function netlogList(issues, value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issues.push('evidence.netlog_ids must be an array of netlog ids');
    return [];
  }
  if (value.length > LIST_MAX) {
    issues.push(`evidence.netlog_ids must contain at most ${LIST_MAX} entries`);
    return [];
  }
  const out = [];
  for (const entry of value) {
    const id = normalizeNetlogId(entry);
    if (!id) {
      issues.push('evidence.netlog_ids entries must be ids from drive netlog, such as 12 or "#12"');
      return [];
    }
    out.push(id);
  }
  return out;
}

function unknownKeys(input, allowed, label) {
  return Object.keys(input)
    .filter((key) => !allowed.includes(key))
    .sort()
    .map((key) => `unknown ${label}field "${key}"`);
}

function collectFingerprint(input, issues) {
  if (!isPlainObject(input)) {
    issues.push('fingerprint is required (kind, screen, component, lens, claim, direction)');
    return null;
  }
  const before = issues.length;
  for (const issue of unknownKeys(input, FINGERPRINT_FIELDS, 'fingerprint ')) issues.push(issue);
  const fingerprint = {};
  if (!FINDING_CATEGORIES.includes(input.kind)) {
    issues.push(`fingerprint.kind must be one of ${FINDING_CATEGORIES.join(', ')}`);
  } else {
    fingerprint.kind = input.kind;
  }
  if (typeof input.screen !== 'string' || !input.screen.trim() || /\s/.test(input.screen.trim()) || !input.screen.trim().startsWith('/')) {
    issues.push('fingerprint.screen must be a path starting with /');
  } else if (input.screen.trim().length > 200) {
    issues.push('fingerprint.screen must be at most 200 characters');
  } else {
    fingerprint.screen = input.screen.trim();
  }
  const component = textIssue(input.component, 'fingerprint.component', { max: 120, singleLine: true });
  if (component.issue) issues.push(component.issue);
  else fingerprint.component = component.value;
  const lens = textIssue(input.lens, 'fingerprint.lens', { max: 80, singleLine: true });
  if (lens.issue) issues.push(lens.issue);
  else fingerprint.lens = lens.value;
  const claim = textIssue(input.claim, 'fingerprint.claim', { max: 240, singleLine: true });
  if (claim.issue) issues.push(claim.issue);
  else fingerprint.claim = claim.value;
  const direction = textIssue(input.direction, 'fingerprint.direction', { max: 80, singleLine: true });
  if (direction.issue || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(direction.value)) {
    issues.push('fingerprint.direction must be a slug such as increase-separation');
  } else {
    fingerprint.direction = direction.value;
  }
  if (issues.length > before) return null;
  return {
    kind: fingerprint.kind,
    screen: fingerprint.screen,
    component: fingerprint.component,
    lens: fingerprint.lens,
    claim: fingerprint.claim,
    direction: fingerprint.direction,
  };
}

function collectEvidence(input, issues) {
  if (!isPlainObject(input)) {
    issues.push('evidence must be an object with screenshots, netlog_ids, and log_refs');
    return null;
  }
  const before = issues.length;
  for (const issue of unknownKeys(input, EVIDENCE_FIELDS, 'evidence ')) issues.push(issue);
  const screenshots = stringList(issues, input.screenshots, 'evidence.screenshots');
  const netlogIds = netlogList(issues, input.netlog_ids);
  const logRefs = stringList(issues, input.log_refs, 'evidence.log_refs');
  if (issues.length > before) return null;
  if (screenshots.length + netlogIds.length + logRefs.length === 0) {
    issues.push('evidence needs a screenshot path, a netlog id, or a log ref');
    return null;
  }
  return {
    screenshots,
    netlog_ids: netlogIds,
    log_refs: logRefs,
  };
}

function collectAdvocate(input, issues) {
  if (input === undefined || input === null) return null;
  if (!isPlainObject(input)) {
    issues.push('advocate must be an object with position, argument, and evidence, or null');
    return null;
  }
  const before = issues.length;
  for (const issue of unknownKeys(input, ADVOCATE_FIELDS, 'advocate ')) issues.push(issue);
  const position = textIssue(input.position, 'advocate.position', { max: 120, singleLine: true });
  if (position.issue) issues.push(position.issue);
  const argument = textIssue(input.argument, 'advocate.argument', { max: PROSE_MAX });
  if (argument.issue) issues.push(argument.issue);
  if (input.evidence === undefined || (Array.isArray(input.evidence) && input.evidence.length === 0)) {
    issues.push('advocate.evidence needs at least one checkable ref');
  }
  const evidence = stringList(issues, input.evidence, 'advocate.evidence');
  if (issues.length > before) return null;
  return {
    position: position.value,
    argument: argument.value,
    evidence,
  };
}

function collectIdList(input, issues, key, pattern, label) {
  if (!Object.prototype.hasOwnProperty.call(input, key) || input[key] === undefined) return undefined;
  if (!Array.isArray(input[key]) || input[key].length === 0) {
    issues.push(`${key} must be a non-empty array of ${label}`);
    return undefined;
  }
  if (input[key].length > LIST_MAX) {
    issues.push(`${key} must contain at most ${LIST_MAX} entries`);
    return undefined;
  }
  const out = [];
  const seen = new Set();
  for (const entry of input[key]) {
    if (typeof entry !== 'string' || !pattern.test(entry.trim())) {
      issues.push(`${key} entries must be ${label}`);
      return undefined;
    }
    const id = entry.trim();
    if (seen.has(id)) {
      issues.push(`${key} repeats ${id}`);
      return undefined;
    }
    seen.add(id);
    out.push(id);
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

function collectFinding(input, issues) {
  if (!isPlainObject(input)) {
    issues.push('finding must be a JSON object');
    return null;
  }
  for (const issue of unknownKeys(input, [...FINDING_FIELDS, ...FINDING_MERGE_FIELDS], '')) issues.push(issue);

  const finding = {};
  if (typeof input.id !== 'string' || !FINDING_ID.test(input.id.trim())) {
    issues.push('id must look like F-0001');
  } else {
    finding.id = input.id.trim();
  }
  if (typeof input.slot !== 'string' || !SLOT_ID.test(input.slot.trim())) {
    issues.push('slot must be a slot id such as user-primary');
  } else {
    finding.slot = input.slot.trim();
  }
  const slots = collectIdList(input, issues, 'slots', SLOT_ID, 'slot ids such as user-primary');
  if (slots) {
    if (finding.slot && !slots.includes(finding.slot)) issues.push('slots must include the finding slot');
    else finding.slots = slots;
  }
  const mergedFrom = collectIdList(input, issues, 'merged_from', FINDING_ID, 'finding ids such as F-0001');
  if (mergedFrom) {
    if (finding.id && mergedFrom.includes(finding.id)) issues.push('merged_from must not include the finding id');
    else finding.merged_from = mergedFrom;
  }
  pushText(issues, finding, 'scenario', input.scenario, { max: 160, singleLine: true });
  pushText(issues, finding, 'step', input.step, { max: 160, singleLine: true });
  if (!FINDING_CATEGORIES.includes(input.category)) {
    issues.push(`category must be one of ${FINDING_CATEGORIES.join(', ')}`);
  } else {
    finding.category = input.category;
  }
  if (!FINDING_SEVERITIES.includes(input.severity)) {
    issues.push(`severity must be one of ${FINDING_SEVERITIES.join(', ')}`);
  } else {
    finding.severity = input.severity;
  }
  pushText(issues, finding, 'observed', input.observed);
  pushText(issues, finding, 'expected', input.expected);
  pushText(issues, finding, 'why_it_matters', input.why_it_matters);
  pushText(issues, finding, 'suggested_fix', input.suggested_fix);
  pushText(issues, finding, 'risk', input.risk);

  const evidence = collectEvidence(input.evidence, issues);
  if (evidence) finding.evidence = evidence;
  const fingerprint = collectFingerprint(input.fingerprint, issues);
  if (fingerprint) finding.fingerprint = fingerprint;

  if (!FINDING_STATUSES.includes(input.status)) {
    issues.push(`status must be one of ${FINDING_STATUSES.join(', ')}`);
  } else {
    finding.status = input.status;
  }

  if (input.decision_ref === undefined || input.decision_ref === null) {
    finding.decision_ref = null;
  } else if (typeof input.decision_ref !== 'string' || !/^D-[A-Za-z0-9][A-Za-z0-9._:-]{0,78}$/.test(input.decision_ref.trim())) {
    issues.push('decision_ref must be a ledger id like D-0042, or null');
  } else {
    finding.decision_ref = input.decision_ref.trim();
  }

  const advocate = collectAdvocate(input.advocate, issues);
  if (input.advocate === undefined || input.advocate === null || advocate) {
    finding.advocate = advocate;
  }

  if (FINDING_FIELDS.some((field) => finding[field] === undefined)) return null;
  const ordered = {};
  for (const field of FINDING_FIELDS) {
    ordered[field] = finding[field];
    if (field === 'slot' && finding.slots) ordered.slots = finding.slots;
  }
  if (finding.merged_from) ordered.merged_from = finding.merged_from;
  return ordered;
}

/**
 * Validate a stored finding and return it in canonical field order.
 * `decision_ref` and `advocate` may be null. Status may be any published value.
 * `slots` and `merged_from` are kept when merge wrote them, and omitted otherwise.
 */
export function normalizeFinding(input) {
  const issues = [];
  const finding = collectFinding(input, issues);
  if (issues.length || !finding) throw new FindingValidationError(issues.length ? issues : ['finding is incomplete']);
  return finding;
}

/**
 * Canonical fingerprint object. The same fields in any key order produce the
 * same object, including direction. Screen queries and claim text are kept
 * after trimming, so `/` and `/?fix=lift-cta` stay distinct.
 */
export function normalizeFingerprint(input) {
  const issues = [];
  const normalized = collectFingerprint(input, issues);
  if (issues.length || !normalized) {
    throw new FindingValidationError(
      issues.length ? issues : ['fingerprint is required (kind, screen, component, lens, claim, direction)'],
    );
  }
  return normalized;
}

/**
 * Stable identity of a fingerprint, including direction.
 * The same fields in any key order produce the same string.
 */
export function fingerprintKey(fingerprint) {
  return JSON.stringify(normalizeFingerprint(fingerprint));
}

/**
 * Validate a tester-supplied candidate. Defaults status to candidate and
 * rejects a decision or an advocate case. `slot` fills a missing slot and
 * must match when the finding already names one.
 */
export function prepareCandidate(input, { slot } = {}) {
  if (!isPlainObject(input)) {
    throw new FindingValidationError(['finding must be a JSON object']);
  }
  const issues = [];
  if (Object.prototype.hasOwnProperty.call(input, 'status') && input.status !== 'candidate') {
    issues.push('finding add records candidates only (status must be "candidate")');
  }
  if (Object.prototype.hasOwnProperty.call(input, 'decision_ref') && input.decision_ref !== null) {
    issues.push('candidates cannot set decision_ref');
  }
  if (Object.prototype.hasOwnProperty.call(input, 'advocate') && input.advocate !== null) {
    issues.push('candidates cannot set advocate');
  }
  if (Object.prototype.hasOwnProperty.call(input, 'slots')) {
    issues.push('candidates cannot set slots');
  }
  if (Object.prototype.hasOwnProperty.call(input, 'merged_from')) {
    issues.push('candidates cannot set merged_from');
  }
  const draft = { ...input, status: 'candidate', decision_ref: null, advocate: null };
  delete draft.slots;
  delete draft.merged_from;
  if (slot !== undefined && slot !== null && String(slot) !== '') {
    if (draft.slot === undefined) draft.slot = slot;
    else if (draft.slot !== slot) issues.push(`slot must match the recording slot (${slot})`);
  }
  try {
    const finding = normalizeFinding(draft);
    if (issues.length) throw new FindingValidationError(issues);
    return finding;
  } catch (err) {
    if (err instanceof FindingValidationError) {
      throw new FindingValidationError([...issues, ...err.issues]);
    }
    throw err;
  }
}

export function parseFindingJson(text) {
  let value;
  try {
    value = JSON.parse(String(text));
  } catch (err) {
    throw new FindingValidationError([`JSON parse error: ${err.message}`]);
  }
  if (!isPlainObject(value)) {
    throw new FindingValidationError(['finding must be a JSON object']);
  }
  return value;
}

function readFindingLines(file) {
  const text = fs.readFileSync(file, 'utf8');
  const findings = [];
  const seen = new Set();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (err) {
      throw new FindingValidationError([`${path.basename(file)}:${i + 1} is not JSON (${err.message})`]);
    }
    let finding;
    try {
      finding = normalizeFinding(parsed);
    } catch (err) {
      if (err instanceof FindingValidationError) {
        throw new FindingValidationError([`${path.basename(file)}:${i + 1} ${err.issues.join('; ')}`]);
      }
      throw err;
    }
    if (seen.has(finding.id)) {
      throw new FindingValidationError([`${path.basename(file)}:${i + 1} repeats id ${finding.id}`]);
    }
    seen.add(finding.id);
    findings.push(finding);
  }
  return findings;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withFindingsLock(file, fn) {
  const lockPath = `${file}.lock`;
  const deadline = Date.now() + 2000;
  let fd;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (Date.now() > deadline) throw new Error(`findings file is locked (${path.basename(lockPath)})`);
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

/** Read and validate every finding in the run directory. An absent file is an empty list. */
export function readFindings(runDir) {
  const dir = requireRunDir(runDir);
  const file = path.join(dir, FINDINGS_FILE);
  if (!fs.existsSync(file)) return [];
  return readFindingLines(file);
}

/**
 * Append one candidate. Rejects invalid objects, duplicate ids, and a corrupt
 * file. The previous lines are left in place when validation fails.
 */
export function appendFinding(runDir, input, options = {}) {
  const finding = prepareCandidate(input, { slot: options.slot });
  const dir = requireRunDir(runDir);
  const file = path.join(dir, FINDINGS_FILE);
  return withFindingsLock(file, () => {
    const existing = fs.existsSync(file) ? readFindingLines(file) : [];
    if (existing.some((item) => item.id === finding.id)) {
      throw new FindingValidationError([`id ${finding.id} is already in findings.jsonl`]);
    }
    fs.appendFileSync(file, `${JSON.stringify(finding)}\n`);
    return finding;
  });
}

/** Replace findings.jsonl with these records. Invalid records leave the file unchanged. */
export function replaceFindings(runDir, findings) {
  const dir = requireRunDir(runDir);
  const file = path.join(dir, FINDINGS_FILE);
  const normalized = [];
  const seen = new Set();
  for (const input of findings) {
    const finding = normalizeFinding(input);
    if (seen.has(finding.id)) throw new FindingValidationError([`id ${finding.id} is repeated`]);
    seen.add(finding.id);
    normalized.push(finding);
  }
  const body = normalized.length ? `${normalized.map((item) => JSON.stringify(item)).join('\n')}\n` : '';
  return withFindingsLock(file, () => {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    return normalized;
  });
}

function parseFindingArgs(args) {
  const valueFlags = new Set(['json', 'run-dir', 'slot', 'dir', 'config']);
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
    if (!valueFlags.has(key)) throw new Error(`unknown flag --${key}`);
    if (flags[key] !== undefined) throw new Error(`duplicate --${key}`);
    if (eq > 2) {
      flags[key] = arg.slice(eq + 1);
      continue;
    }
    const next = args[i + 1];
    if (key === 'json' && (next === undefined || next.startsWith('--'))) {
      flags.json = true;
      continue;
    }
    if (next === undefined || next.startsWith('--')) throw new Error(`--${key} requires a value`);
    flags[key] = next;
    i += 1;
  }
  return { flags, positionals };
}

function currentRunDir(workDir) {
  const link = path.join(workDir, 'current');
  if (!fs.existsSync(link)) return null;
  let stat;
  try {
    stat = fs.lstatSync(link);
  } catch {
    return null;
  }
  if (!stat.isSymbolicLink()) return null;
  try {
    return fs.realpathSync(link);
  } catch {
    return null;
  }
}

async function resolveRunDir(flags) {
  if (flags['run-dir']) return path.resolve(flags['run-dir']);
  const project = path.resolve(flags.dir || process.cwd());
  const configPath = flags.config
    ? path.resolve(project, flags.config)
    : path.join(project, DEFAULT_CONFIG_FILE);
  if (!fs.existsSync(configPath)) {
    throw new Error('no run directory. Pass --run-dir or run autoqa workflow open');
  }
  const config = await loadConfig(configPath);
  const runDir = currentRunDir(config.workDir);
  if (!runDir) throw new Error('no run directory. Pass --run-dir or run autoqa workflow open');
  return runDir;
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > 1_000_000) throw new Error('finding JSON exceeds 1MB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function addFromCli(args) {
  const parsed = parseFindingArgs(args);
  if (parsed.flags.help) {
    console.log(FINDING_HELP);
    return;
  }
  if (parsed.positionals.length) {
    throw new FindingValidationError(['finding add takes only --json. Free prose is rejected.']);
  }
  const runDir = await resolveRunDir(parsed.flags);
  let jsonText = '';
  if (parsed.flags.json === true || parsed.flags.json === undefined || parsed.flags.json === '') {
    jsonText = await readStdin();
  } else {
    jsonText = parsed.flags.json;
  }
  if (!String(jsonText).trim()) {
    throw new FindingValidationError(['finding add requires --json \'<object>\' or a JSON object on stdin']);
  }
  const finding = appendFinding(runDir, parseFindingJson(jsonText), { slot: parsed.flags.slot || undefined });
  console.log(JSON.stringify(finding));
}

export async function cmdFinding(args = []) {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(FINDING_HELP);
    return;
  }
  if (sub === 'add') {
    await addFromCli(rest);
    return;
  }
  throw new Error(`unknown finding command "${sub}". Try: autoqa finding --help`);
}
