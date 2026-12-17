/**
 * Solution advocate.
 *
 * One evidence-backed position per open finding, and at most one rebuttal.
 * The advocate sees the finding and its evidence, not reviewer notes. It
 * reads the repo, by-design.md, app-model.md, and the decision ledger. It
 * does not append a verdict. A current ledger line that is not a reopen is
 * left alone so a later round does not flip the position.
 *
 * The case schema is skills/autoqa/references/advocate.md. A case with no
 * checkable evidence is rejected and not written.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { advocateDecision, isRadicalFinding, readBudgetFile, resolveBudget, BUDGET_PRESETS } from './budget.mjs';
import { DEFAULT_CONFIG_FILE, loadConfig } from './config.mjs';
import { ADVOCATE_POSITIONS, actionOf, fingerprintKey, readDecisions } from './decisions.mjs';
import { normalizeFinding, readFindings, replaceFindings } from './findings.mjs';
import { readLedgerMatchReopens } from './ledger-match.mjs';

export { ADVOCATE_POSITIONS };

export const ADVOCATE_SLOT = 'advocate';
export const ADVOCATE_CASES_FILE = 'advocate.jsonl';
export const ADVOCATE_PACKET_FILE = 'advocate-packet.json';
export const ADVOCATE_CONFIDENCE = ['low', 'medium', 'high'];
export const ARGUMENT_WORD_LIMIT = 150;

export const ADVOCATE_CASE_FIELDS = [
  'finding_id',
  'position',
  'argument',
  'evidence',
  'counter_cases',
  'confidence',
];

const COUNTER_FIELDS = ['scenario', 'repro', 'screenshot'];
const PRIVATE_FIELDS = [
  'reviewer_notes',
  'reviewer_reasoning',
  'reasoning',
  'private_notes',
  'notes',
  'comment',
  'rationale',
];
const FINDING_ID = /^F-[A-Za-z0-9][A-Za-z0-9._:-]{0,78}$/;
const FILE_LINE = /^[A-Za-z0-9_./@+-]+\.[A-Za-z0-9]+:\d+$/;
const POINTER = /^[A-Za-z0-9_./@+-]+\.[A-Za-z0-9]+:[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SHA = /^[0-9a-f]{7,64}$/i;
const SHOT = /^[A-Za-z0-9_./@+-]+\.(?:png|jpe?g|webp|gif)$/i;
const DRIVE = /^drive(?:\s+\S+)+$/;
const LEDGER_ID = /^D-\d{4,8}$/;
const BY_DESIGN_ID = /^by-design:[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const NETLOG_ID = /^#\d+$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MARKER = /autoqa-(intentional|proposed-fix|bug):\s*([a-z0-9]+(?:-[a-z0-9]+)*)/i;
const VIEWPORT_PREFERENCE = ['iphone-se', 'iphone-15', 'pixel-8', 'desktop-1440'];
const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.html', '.md', '.vue', '.scss']);
const SKIP_DIR = new Set(['node_modules', '.git', 'dist', 'coverage', 'shots']);
const OPEN_STATUSES = new Set(['candidate', 'contested']);
const CLOSED_STATUSES = new Set(['accepted', 'rejected', 'deferred']);

const ADVOCATE_HELP = `autoqa advocate — one evidence-backed position per open finding

Usage:
  autoqa advocate [--run-dir <dir>] [--app-dir <path>] [--ledger <path>]
        [--by-design <path>] [--app-model <path>] [--config <path>] [--json]

Reads findings.jsonl, the decision ledger, by-design.md, and the repo (read-only).
Writes <runDir>/advocate.jsonl and copies position, argument, and evidence onto
each finding. A candidate becomes contested. Does not append a ledger line.

Exactly one position, and at most one rebuttal. A finding that already has a
case is kept. A current ledger line that is not a reopen is not argued again.
Findings are batched per screen. The driver slot is slots/advocate.

A case with no checkable evidence is rejected and not written.
Schema: skills/autoqa/references/advocate.md
`;

export class AdvocateValidationError extends Error {
  constructor(issues) {
    const list = [];
    for (const issue of issues) {
      if (issue && !list.includes(issue)) list.push(issue);
    }
    super(`invalid advocate case: ${list.join('; ')}`);
    this.name = 'AdvocateValidationError';
    this.issues = list;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function wordCount(text) {
  return String(text).trim().split(/\s+/).filter(Boolean).length;
}

export function isFileLine(ref) {
  return FILE_LINE.test(ref);
}

export function isShot(ref) {
  return SHOT.test(ref);
}

export function isDriveCommand(ref) {
  return DRIVE.test(ref);
}

export function isCheckable(ref) {
  return isFileLine(ref)
    || SHA.test(ref)
    || isShot(ref)
    || isDriveCommand(ref)
    || LEDGER_ID.test(ref)
    || BY_DESIGN_ID.test(ref)
    || NETLOG_ID.test(ref)
    || POINTER.test(ref);
}

function isCitation(ref) {
  return isFileLine(ref) || SHA.test(ref) || LEDGER_ID.test(ref) || BY_DESIGN_ID.test(ref);
}

function textIssue(value, label, { max = 2000 } = {}) {
  if (typeof value !== 'string') return { issue: `${label} must be a non-empty string` };
  const trimmed = value.trim();
  if (!trimmed) return { issue: `${label} must be a non-empty string` };
  if (trimmed.length > max) return { issue: `${label} must be at most ${max} characters` };
  if (/[\r\n]/.test(trimmed)) return { issue: `${label} must be a single line` };
  return { value: trimmed };
}

function unknownKeys(input, allowed, label) {
  return Object.keys(input)
    .filter((key) => !allowed.includes(key))
    .sort()
    .map((key) => `unknown ${label}field "${key}"`);
}

function collectCounterCase(input, issues, index) {
  const label = `counter_cases[${index}]`;
  if (!isPlainObject(input)) {
    issues.push(`${label} must be an object with scenario, repro, and screenshot`);
    return null;
  }
  for (const issue of unknownKeys(input, COUNTER_FIELDS, `${label}.`)) issues.push(issue);
  const scenario = textIssue(input.scenario, `${label}.scenario`, { max: 200 });
  if (scenario.issue) issues.push(scenario.issue);
  if (!Array.isArray(input.repro) || input.repro.length === 0) {
    issues.push(`${label}.repro must be a list of drive commands`);
  } else if (input.repro.length > 8) {
    issues.push(`${label}.repro must contain at most 8 commands`);
  } else if (input.repro.some((command) => !isDriveCommand(String(command).trim()))) {
    issues.push(`${label}.repro entries must be drive commands`);
  }
  const screenshot = textIssue(input.screenshot, `${label}.screenshot`, { max: 500 });
  if (screenshot.issue) issues.push(screenshot.issue);
  else if (!isShot(screenshot.value)) issues.push(`${label}.screenshot must be a screenshot path`);
  if (issues.some((issue) => issue.startsWith(label))) return null;
  return {
    scenario: scenario.value,
    repro: input.repro.map((command) => String(command).trim()),
    screenshot: screenshot.value,
  };
}

/**
 * Validate one advocate case. Missing or non-checkable evidence fails.
 * The object is exactly one position. `fix-regresses` needs a counter-case
 * screenshot. `cheaper-alternative` needs `proposed_modification`.
 */
export function normalizeAdvocateCase(input) {
  const issues = [];
  if (!isPlainObject(input)) {
    throw new AdvocateValidationError(['advocate case must be a JSON object']);
  }
  for (const issue of unknownKeys(input, [...ADVOCATE_CASE_FIELDS, 'proposed_modification'], '')) {
    issues.push(issue);
  }

  const advocateCase = {};
  if (typeof input.finding_id !== 'string' || !FINDING_ID.test(input.finding_id.trim())) {
    issues.push('finding_id must look like F-0001');
  } else {
    advocateCase.finding_id = input.finding_id.trim();
  }

  if (!ADVOCATE_POSITIONS.includes(input.position)) {
    issues.push(`position must be one of ${ADVOCATE_POSITIONS.join(', ')}`);
  } else {
    advocateCase.position = input.position;
  }

  if (typeof input.argument !== 'string' || !input.argument.trim()) {
    issues.push('argument must be a non-empty string');
  } else if (input.argument.trim().length > 4000) {
    issues.push('argument must be at most 4000 characters');
  } else if (wordCount(input.argument) > ARGUMENT_WORD_LIMIT) {
    issues.push(`argument must be ${ARGUMENT_WORD_LIMIT} words or fewer`);
  } else {
    advocateCase.argument = input.argument.trim();
  }

  if (!Array.isArray(input.evidence) || input.evidence.length === 0) {
    issues.push('evidence needs at least one checkable ref');
  } else if (input.evidence.length > 20) {
    issues.push('evidence must contain at most 20 entries');
  } else if (input.evidence.some((entry) => typeof entry !== 'string' || !isCheckable(entry.trim()))) {
    issues.push('evidence entries must be checkable pointers (file:line, commit SHA, screenshot path, drive command, ledger id, or by-design id)');
  } else {
    advocateCase.evidence = input.evidence.map((entry) => entry.trim());
  }

  if (!Array.isArray(input.counter_cases)) {
    issues.push('counter_cases must be an array');
  } else if (input.counter_cases.length > 8) {
    issues.push('counter_cases must contain at most 8 entries');
  } else {
    const counters = [];
    for (let i = 0; i < input.counter_cases.length; i += 1) {
      const before = issues.length;
      const counter = collectCounterCase(input.counter_cases[i], issues, i);
      if (issues.length === before && counter) counters.push(counter);
    }
    if (issues.length === 0 || counters.length === input.counter_cases.length) {
      advocateCase.counter_cases = counters;
    }
  }

  if (input.proposed_modification !== undefined && input.proposed_modification !== null) {
    const modification = textIssue(input.proposed_modification, 'proposed_modification', { max: 400 });
    if (modification.issue) issues.push(modification.issue);
    else advocateCase.proposed_modification = modification.value;
  }

  if (!ADVOCATE_CONFIDENCE.includes(input.confidence)) {
    issues.push(`confidence must be one of ${ADVOCATE_CONFIDENCE.join(', ')}`);
  } else {
    advocateCase.confidence = input.confidence;
  }

  if (advocateCase.position === 'intentional' && advocateCase.evidence && !advocateCase.evidence.some(isCitation)) {
    issues.push('intentional evidence needs a file:line, commit SHA, ledger id, or by-design id');
  }
  if (advocateCase.position === 'fix-regresses') {
    const counters = advocateCase.counter_cases || [];
    if (!counters.length) issues.push('fix-regresses needs a counter-case with a screenshot');
    else if (advocateCase.evidence && counters.some((counter) => !advocateCase.evidence.includes(counter.screenshot))) {
      issues.push('fix-regresses evidence must include the counter-case screenshot');
    }
  }
  if (advocateCase.position === 'not-reproducible') {
    const drives = [
      ...(advocateCase.evidence || []).filter(isDriveCommand),
      ...(advocateCase.counter_cases || []).flatMap((counter) => counter.repro || []),
    ];
    if (!drives.length) issues.push('not-reproducible needs a drive command for each repro attempt');
  }
  if (advocateCase.position === 'cheaper-alternative' && !advocateCase.proposed_modification) {
    issues.push('cheaper-alternative needs proposed_modification');
  }

  if (issues.length) throw new AdvocateValidationError(issues);

  const ordered = {};
  for (const field of ADVOCATE_CASE_FIELDS) {
    if (field === 'confidence' && advocateCase.proposed_modification) {
      ordered.proposed_modification = advocateCase.proposed_modification;
    }
    ordered[field] = advocateCase[field];
  }
  return ordered;
}

/** One case per finding. A repeated finding_id is a second rebuttal and fails. */
export function normalizeAdvocateCases(cases) {
  if (!Array.isArray(cases)) throw new AdvocateValidationError(['advocate cases must be an array']);
  const seen = new Set();
  const normalized = [];
  for (const input of cases) {
    const advocateCase = normalizeAdvocateCase(input);
    if (seen.has(advocateCase.finding_id)) {
      throw new AdvocateValidationError([`finding_id ${advocateCase.finding_id} is repeated`]);
    }
    seen.add(advocateCase.finding_id);
    normalized.push(advocateCase);
  }
  return normalized;
}

/**
 * The finding record the advocate is allowed to see. Reviewer notes and
 * rationale are dropped. Only the finding and its evidence remain.
 */
export function advocateView(finding) {
  if (!isPlainObject(finding)) return {};
  const view = {};
  for (const [key, value] of Object.entries(finding)) {
    if (PRIVATE_FIELDS.includes(key)) continue;
    if (key.startsWith('_')) continue;
    view[key] = value;
  }
  return view;
}

export function screenPath(screen) {
  const text = String(screen || '').trim();
  if (!text) return '/';
  try {
    if (text.startsWith('http://') || text.startsWith('https://')) {
      return new URL(text).pathname || '/';
    }
  } catch {
    // A route, not an absolute URL.
  }
  const pathOnly = text.split(/[?#]/)[0] || '/';
  return pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
}

function isCommentLine(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('//')
    || trimmed.startsWith('/*')
    || trimmed.startsWith('*')
    || trimmed.startsWith('<!--');
}

function displayPath(appDir, file) {
  const rel = path.relative(appDir, path.resolve(file)).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return path.basename(file);
  return rel;
}

function unique(list) {
  const out = [];
  for (const item of list) {
    if (item && !out.includes(item)) out.push(item);
  }
  return out;
}

function haystack(finding) {
  return [
    finding?.id,
    finding?.scenario,
    finding?.step,
    finding?.observed,
    finding?.expected,
    finding?.suggested_fix,
    finding?.why_it_matters,
    finding?.fingerprint?.claim,
    finding?.fingerprint?.component,
    finding?.fingerprint?.screen,
    finding?.fingerprint?.direction,
    finding?.fingerprint?.lens,
  ].filter(Boolean).join(' ');
}

function matchesSlug(finding, slug) {
  if (!slug || !SLUG.test(slug)) return false;
  const raw = haystack(finding).toLowerCase();
  if (raw.includes(slug)) return true;
  const normalized = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return normalized.includes(slug);
}

function scanMarkers(appDir) {
  const found = [];
  if (!appDir || !fs.existsSync(appDir)) return found;
  const walk = (dir, depth) => {
    if (depth > 8 || found.length > 4000) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIR.has(entry.name)) continue;
        if (entry.name === '.autoqa') continue;
        walk(path.join(dir, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile() || !TEXT_EXT.has(path.extname(entry.name))) continue;
      const abs = path.join(dir, entry.name);
      let stat;
      try {
        stat = fs.statSync(abs);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > 500_000) continue;
      const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
      const rel = displayPath(appDir, abs);
      for (let i = 0; i < lines.length; i += 1) {
        if (!isCommentLine(lines[i])) continue;
        const match = lines[i].match(MARKER);
        if (!match) continue;
        found.push({
          kind: match[1].toLowerCase(),
          slug: match[2].toLowerCase(),
          file: rel,
          line: i + 1,
        });
      }
    }
  };
  walk(appDir, 0);
  return found;
}

function scanByDesign(appDir, file) {
  if (!file || !fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const rel = displayPath(appDir, file);
  const found = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(MARKER);
    if (!match || match[1].toLowerCase() !== 'intentional') continue;
    found.push({
      kind: 'intentional',
      slug: match[2].toLowerCase(),
      file: rel,
      line: i + 1,
    });
  }
  return found;
}

function blameSha(appDir, marker) {
  if (!marker?.file || !Number.isInteger(marker.line)) return '';
  const abs = path.resolve(appDir, marker.file);
  const root = path.resolve(appDir) + path.sep;
  if (abs !== path.resolve(appDir) && !abs.startsWith(root)) return '';
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: appDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const out = execFileSync(
      'git',
      ['blame', '-L', `${marker.line},${marker.line}`, '--line-porcelain', '--', abs],
      { cwd: top || appDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const sha = out.split('\n')[0].trim().split(/\s+/)[0];
    if (!SHA.test(sha) || /^0+$/.test(sha)) return '';
    return sha;
  } catch {
    return '';
  }
}

function readShotMetas(runDir) {
  const shots = path.join(runDir, 'shots');
  if (!fs.existsSync(shots)) return [];
  const out = [];
  const stack = [shots];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue;
      try {
        const data = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          data._file = full;
          out.push(data);
        }
      } catch {
        // A broken sidecar is not evidence.
      }
    }
  }
  return out;
}

function viewportName(meta) {
  if (meta?.viewport && typeof meta.viewport === 'object') return String(meta.viewport.name || '');
  return String(meta?.viewport || '');
}

function routeOf(meta) {
  return String(meta?.route || '');
}

function rulesOf(meta) {
  const warnings = Array.isArray(meta?.layoutAudit) ? meta.layoutAudit : [];
  return warnings.map((warning) => warning?.rule).filter((rule) => typeof rule === 'string' && rule);
}

function screenshotRef(runDir, meta) {
  if (!meta?._file) return '';
  let rel = path.relative(runDir, meta._file).split(path.sep).join('/');
  if (!rel || rel.startsWith('..')) return '';
  if (rel.endsWith('.meta.json')) rel = rel.replace(/\.meta\.json$/, '.png');
  return isShot(rel) ? rel : '';
}

function fixSlugFor(finding, markers) {
  const screen = String(finding?.fingerprint?.screen || '');
  const query = screen.split('?')[1] || '';
  const fix = new URLSearchParams(query).get('fix') || '';
  if (SLUG.test(fix)) return fix;
  const hit = markers.find((marker) => marker.kind === 'proposed-fix' && matchesSlug(finding, marker.slug));
  return hit?.slug || '';
}

function intentionalCase(finding, ctx) {
  const comments = ctx.markers.filter((marker) => marker.kind === 'intentional' && matchesSlug(finding, marker.slug));
  const docs = ctx.byDesign.filter((marker) => matchesSlug(finding, marker.slug));
  if (!comments.length && !docs.length) return null;
  const evidence = [];
  for (const marker of comments) evidence.push(`${marker.file}:${marker.line}`);
  for (const marker of docs) evidence.push(`${marker.file}:${marker.line}`);
  const sha = comments[0] ? blameSha(ctx.appDir, comments[0]) : '';
  if (sha) evidence.push(sha);
  const cite = evidence[0];
  const argument = docs.length
    ? `${cite} marks this behavior intentional. ${docs[0].file}:${docs[0].line} cites the same marker.`
    : `${cite} marks this behavior intentional.`;
  return {
    position: 'intentional',
    argument,
    evidence: unique(evidence),
    counter_cases: [],
    confidence: 'high',
  };
}

function regressionCase(finding, ctx) {
  const slug = fixSlugFor(finding, ctx.markers);
  if (!slug) return null;
  const hits = [];
  for (const meta of ctx.metas) {
    if (!routeOf(meta).includes(`fix=${slug}`)) continue;
    const viewport = viewportName(meta);
    if (!viewport) continue;
    const baseline = ctx.metas.find((item) => viewportName(item) === viewport && !routeOf(item).includes('fix='));
    if (!baseline) continue;
    const baselineRules = new Set(rulesOf(baseline));
    const shot = screenshotRef(ctx.runDir, meta);
    if (!shot) continue;
    for (const rule of rulesOf(meta)) {
      if (baselineRules.has(rule)) continue;
      hits.push({ viewport, rule, meta, shot, route: routeOf(meta) });
    }
  }
  if (!hits.length) return null;
  const rank = (viewport) => {
    const index = VIEWPORT_PREFERENCE.indexOf(viewport);
    return index === -1 ? VIEWPORT_PREFERENCE.length : index;
  };
  hits.sort((a, b) => rank(a.viewport) - rank(b.viewport) || a.rule.localeCompare(b.rule));
  const best = hits[0];
  const name = best.meta.name || 'counter';
  const repro = [`drive viewport ${best.viewport}`, `drive open ${best.route || '/'}`, `drive shot ${name}`];
  const evidence = [best.shot];
  for (const marker of ctx.markers) {
    if (marker.kind === 'proposed-fix' && marker.slug === slug) evidence.push(`${marker.file}:${marker.line}`);
  }
  return {
    position: 'fix-regresses',
    argument: `Applying the fix on ${best.viewport} introduces ${best.rule}. That viewport does not show ${best.rule} without the fix.`,
    evidence: unique(evidence),
    counter_cases: [{
      scenario: `${best.viewport} ${best.route}`,
      repro,
      screenshot: best.shot,
    }],
    confidence: 'high',
  };
}

function concedeCase(finding) {
  const evidence = [];
  const stored = finding.evidence || {};
  for (const shot of stored.screenshots || []) evidence.push(shot);
  for (const id of stored.netlog_ids || []) evidence.push(id);
  for (const ref of stored.log_refs || []) evidence.push(ref);
  const checkable = unique(evidence.filter((entry) => typeof entry === 'string' && isCheckable(entry)));
  if (!checkable.length) {
    throw new AdvocateValidationError([`${finding.id} has no checkable evidence to concede from`]);
  }
  return {
    position: 'concede',
    argument: 'No comment, by-design line, ledger entry, or counter-example defends the current behavior. The finding\'s own evidence stands.',
    evidence: checkable.slice(0, 20),
    counter_cases: [],
    confidence: 'high',
  };
}

function chooseCase(finding, ctx) {
  return intentionalCase(finding, ctx) || regressionCase(finding, ctx) || concedeCase(finding);
}

function budgetFinding(finding) {
  if (isRadicalFinding(finding) || String(finding.step || '').startsWith('radical-')) {
    return { ...finding, radical: true };
  }
  return finding;
}

function loadGraphNodes(runDir) {
  for (const rel of ['design-review-shots/nav-graph.json', 'nav-graph.json']) {
    const file = path.join(runDir, rel);
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(parsed?.nodes) ? parsed.nodes : [];
    } catch {
      return [];
    }
  }
  return [];
}

function batchOf(finding, nodes) {
  const screen = screenPath(finding?.fingerprint?.screen);
  const node = nodes.find((item) => item && screenPath(item.route || '') === screen);
  return {
    screen,
    node: node?.id ? String(node.id) : null,
    key: node?.id ? `node:${node.id}` : `screen:${screen}`,
  };
}

function groupBatches(findings, nodes) {
  const batches = [];
  const index = new Map();
  for (const finding of findings) {
    const info = batchOf(finding, nodes);
    let batch = index.get(info.key);
    if (!batch) {
      batch = { screen: info.screen, node: info.node, finding_ids: [], findings: [] };
      index.set(info.key, batch);
      batches.push(batch);
    }
    batch.finding_ids.push(finding.id);
    batch.findings.push(finding);
  }
  return batches;
}

function readExistingCases(runDir) {
  const file = path.join(runDir, ADVOCATE_CASES_FILE);
  if (!fs.existsSync(file)) return new Map();
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const map = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (err) {
      throw new AdvocateValidationError([`${ADVOCATE_CASES_FILE}:${i + 1} is not JSON (${err.message})`]);
    }
    try {
      const advocateCase = normalizeAdvocateCase(parsed);
      if (map.has(advocateCase.finding_id)) {
        throw new AdvocateValidationError([`${ADVOCATE_CASES_FILE}:${i + 1} repeats ${advocateCase.finding_id}`]);
      }
      map.set(advocateCase.finding_id, advocateCase);
    } catch (err) {
      if (err instanceof AdvocateValidationError && err.issues[0]?.startsWith(ADVOCATE_CASES_FILE)) throw err;
      const detail = err instanceof AdvocateValidationError ? err.issues.join('; ') : err.message;
      throw new AdvocateValidationError([`${ADVOCATE_CASES_FILE}:${i + 1} ${detail}`]);
    }
  }
  return map;
}

function ledgerByFingerprint(entries) {
  const map = new Map();
  for (const entry of entries) {
    if (!entry?.fingerprint) continue;
    try {
      map.set(fingerprintKey(entry.fingerprint), entry);
    } catch {
      // A line the ledger already accepted has a fingerprint. Skip anything else.
    }
  }
  return map;
}

function resolveAppModel(appDir, runDir, explicit) {
  if (explicit) return explicit;
  const candidates = [
    path.join(appDir, '.autoqa', 'app-model.md'),
    path.join(runDir, 'app-model.md'),
  ];
  return candidates.find((file) => fs.existsSync(file)) || null;
}

function writeSlot(runDir) {
  const dir = path.join(runDir, 'slots', ADVOCATE_SLOT);
  fs.mkdirSync(dir, { recursive: true });
  const body = {
    id: ADVOCATE_SLOT,
    role: 'advocate',
    access: 'read-only',
    repoWrites: false,
    batch: 'screen',
  };
  fs.writeFileSync(path.join(dir, 'slot.json'), `${JSON.stringify(body, null, 2)}\n`);
  return { ...body, dir };
}

export function buildAdvocatePacket({ findings, batches, context }) {
  const priorByFinding = context.priorByFinding || new Map();
  return {
    role: 'advocate',
    slot: ADVOCATE_SLOT,
    access: 'read-only',
    repoWrites: false,
    prompt: 'skills/autoqa/references/advocate.md',
    rules: {
      onePosition: true,
      maxRebuttals: 1,
      reviewerReasoning: false,
    },
    context: {
      repo: context.appDir,
      ledger: context.ledgerPath,
      byDesign: context.byDesignPath,
      appModel: context.appModelPath,
    },
    batches: batches.map((batch) => ({
      screen: batch.screen,
      node: batch.node,
      findings: batch.findings.map((finding) => {
        const view = advocateView(finding);
        const prior = priorByFinding.get(finding.id);
        if (prior) view.previous_decision = prior;
        return view;
      }),
    })),
  };
}

function budgetFor(runDir, override) {
  if (override) return resolveBudget(override);
  const record = runDir ? readBudgetFile(runDir) : null;
  if (record) return resolveBudget(record);
  return resolveBudget(BUDGET_PRESETS.deep);
}

function toStoredAdvocate(advocateCase) {
  return {
    position: advocateCase.position,
    argument: advocateCase.argument,
    evidence: [...advocateCase.evidence],
  };
}

/**
 * Argue each open finding once. Held ledger matches and existing cases are
 * not rewritten. The ledger file is not modified.
 */
export function runAdvocate({
  runDir,
  appDir,
  ledgerPath,
  byDesignPath,
  appModelPath,
  budget,
} = {}) {
  if (!runDir) throw new Error('runDir is required');
  const resolvedRun = path.resolve(runDir);
  if (!fs.existsSync(resolvedRun) || !fs.statSync(resolvedRun).isDirectory()) {
    throw new Error(`run directory does not exist: ${resolvedRun}`);
  }
  const resolvedApp = path.resolve(appDir || process.cwd());
  const resolvedLedger = ledgerPath ? path.resolve(ledgerPath) : path.join(resolvedApp, '.autoqa', 'decisions.jsonl');
  const resolvedByDesign = byDesignPath ? path.resolve(byDesignPath) : path.join(resolvedApp, '.autoqa', 'by-design.md');
  const resolvedModel = resolveAppModel(resolvedApp, resolvedRun, appModelPath ? path.resolve(appModelPath) : null);

  const findings = readFindings(resolvedRun);
  const existing = readExistingCases(resolvedRun);
  const ledger = ledgerByFingerprint(readDecisions(resolvedLedger));
  const ledgerMatchOpen = readLedgerMatchReopens(resolvedRun);
  const limits = budgetFor(resolvedRun, budget);
  const nodes = loadGraphNodes(resolvedRun);
  const ctx = {
    appDir: resolvedApp,
    runDir: resolvedRun,
    markers: scanMarkers(resolvedApp),
    byDesign: scanByDesign(resolvedApp, resolvedByDesign),
    metas: readShotMetas(resolvedRun),
  };

  const selected = [];
  const held = [];
  const kept = [];
  const skipped = [];
  let calls = 0;

  for (const finding of findings) {
    if (finding.status === 'suppressed') {
      skipped.push({ finding_id: finding.id, reason: 'filtered' });
      continue;
    }
    if (CLOSED_STATUSES.has(finding.status)) {
      skipped.push({ finding_id: finding.id, reason: 'closed' });
      continue;
    }
    if (!OPEN_STATUSES.has(finding.status)) {
      skipped.push({ finding_id: finding.id, reason: 'closed' });
      continue;
    }
    let prior = null;
    try {
      prior = ledger.get(fingerprintKey(finding.fingerprint)) || null;
    } catch {
      prior = null;
    }
    const matchOpen = ledgerMatchOpen.get(finding.id) || null;
    // ledger-match may reopen via reopen_if or raise a regression without a
    // ledger reopen line (agent writes cannot append action:reopen).
    if (prior && actionOf(prior) !== 'reopen' && !matchOpen) {
      held.push({
        finding_id: finding.id,
        decision_id: prior.id,
        advocate_position: prior.advocate_position,
      });
      continue;
    }
    if (finding.advocate) {
      kept.push({ finding_id: finding.id, position: finding.advocate.position });
      continue;
    }
    const decision = advocateDecision(budgetFinding(finding), limits, calls);
    if (!decision.allow) {
      skipped.push({ finding_id: finding.id, reason: decision.reason });
      continue;
    }
    calls += 1;
    selected.push(finding);
  }

  const batches = groupBatches(selected, nodes);
  const fresh = [];
  for (const finding of selected) {
    const advocateCase = normalizeAdvocateCase({
      ...chooseCase(finding, ctx),
      finding_id: finding.id,
    });
    fresh.push(advocateCase);
  }
  const freshById = new Map(fresh.map((advocateCase) => [advocateCase.finding_id, advocateCase]));

  const cases = [];
  const nextFindings = findings.map((finding) => {
    const priorCase = existing.get(finding.id);
    if (kept.some((item) => item.finding_id === finding.id) && priorCase && priorCase.position === finding.advocate?.position) {
      cases.push(priorCase);
      return finding;
    }
    const advocateCase = freshById.get(finding.id);
    if (!advocateCase) return finding;
    cases.push(advocateCase);
    const stored = {
      ...finding,
      advocate: toStoredAdvocate(advocateCase),
      status: finding.status === 'candidate' ? 'contested' : finding.status,
    };
    return stored;
  });

  const writtenCases = normalizeAdvocateCases(cases);
  const normalizedNext = nextFindings.map((finding, index) => (
    finding === findings[index] ? finding : normalizeFinding(finding)
  ));
  const slot = writeSlot(resolvedRun);
  const priorByFinding = new Map();
  for (const finding of selected) {
    const matchOpen = ledgerMatchOpen.get(finding.id);
    if (!matchOpen?.decision_id) continue;
    let prior = null;
    try {
      prior = ledger.get(fingerprintKey(finding.fingerprint)) || null;
    } catch {
      prior = null;
    }
    if (!prior) {
      for (const entry of ledger.values()) {
        if (entry.id === matchOpen.decision_id) {
          prior = entry;
          break;
        }
      }
    }
    if (prior) {
      priorByFinding.set(finding.id, {
        id: prior.id,
        verdict: prior.verdict,
        reason: prior.reason,
        rationale: prior.rationale,
        outcome: matchOpen.outcome,
        triggers: matchOpen.triggers || [],
        regression_of: matchOpen.regression_of,
      });
    }
  }
  const packet = buildAdvocatePacket({
    findings: selected,
    batches,
    context: {
      appDir: resolvedApp,
      ledgerPath: resolvedLedger,
      byDesignPath: fs.existsSync(resolvedByDesign) ? resolvedByDesign : null,
      appModelPath: resolvedModel,
      priorByFinding,
    },
  });
  const packetPath = path.join(resolvedRun, ADVOCATE_PACKET_FILE);
  const casesPath = path.join(resolvedRun, ADVOCATE_CASES_FILE);
  fs.writeFileSync(packetPath, `${JSON.stringify(packet, null, 2)}\n`);
  const body = writtenCases.length ? `${writtenCases.map((item) => JSON.stringify(item)).join('\n')}\n` : '';
  fs.writeFileSync(casesPath, body);

  const changed = normalizedNext.some((finding, index) => JSON.stringify(finding) !== JSON.stringify(findings[index]));
  if (changed) replaceFindings(resolvedRun, normalizedNext);

  return {
    slot,
    cases: writtenCases,
    held,
    kept,
    skipped,
    batches: batches.map(({ screen, node, finding_ids }) => ({ screen, node, finding_ids })),
    packetPath,
    casesPath,
  };
}

function parseAdvocateArgs(args) {
  const valueFlags = new Set(['run-dir', 'app-dir', 'ledger', 'by-design', 'app-model', 'config', 'dir']);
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
    const key = arg.slice(2);
    if (!valueFlags.has(key)) throw new Error(`unknown flag --${key}`);
    if (flags[key] !== undefined) throw new Error(`duplicate --${key}`);
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`--${key} requires a value`);
    flags[key] = next;
    i += 1;
  }
  return { flags, positionals };
}

async function resolveAdvocateInvocation(flags) {
  const dir = path.resolve(flags.dir || process.cwd());
  const configPath = flags.config ? path.resolve(dir, flags.config) : path.join(dir, DEFAULT_CONFIG_FILE);
  let config = null;
  if (flags.config || fs.existsSync(configPath)) {
    config = await loadConfig(configPath);
  }
  const appDir = flags['app-dir'] ? path.resolve(flags['app-dir']) : config?.baseDir || dir;
  let runDir = flags['run-dir'] ? path.resolve(flags['run-dir']) : '';
  if (!runDir && config?.workDir) {
    const current = path.join(config.workDir, 'current');
    if (fs.existsSync(current)) {
      try {
        runDir = fs.realpathSync(current);
      } catch {
        runDir = '';
      }
    }
  }
  if (!runDir) throw new Error('no run directory. Pass --run-dir or run autoqa workflow open');
  const ledgerPath = flags.ledger
    ? path.resolve(flags.ledger)
    : path.join(appDir, '.autoqa', 'decisions.jsonl');
  const byDesignPath = flags['by-design']
    ? path.resolve(flags['by-design'])
    : config?.docs?.byDesign || path.join(appDir, '.autoqa', 'by-design.md');
  const appModelPath = flags['app-model'] ? path.resolve(flags['app-model']) : null;
  return { runDir, appDir, ledgerPath, byDesignPath, appModelPath };
}

function formatAdvocateResult(result) {
  const lines = [`[autoqa] advocate slot ${result.slot.id} (${result.slot.access})`];
  for (const advocateCase of result.cases) {
    const cite = advocateCase.evidence[0] || '';
    lines.push(`[autoqa] ${advocateCase.finding_id} ${advocateCase.position}${cite ? ` ${cite}` : ''}`);
  }
  lines.push(`[autoqa] held ${result.held.length}`);
  lines.push(`[autoqa] kept ${result.kept.length}`);
  lines.push(`[autoqa] skipped ${result.skipped.length}`);
  lines.push(`[autoqa] batches ${result.batches.length}`);
  return lines.join('\n');
}

export async function cmdAdvocate(args = []) {
  const parsed = parseAdvocateArgs(args);
  if (parsed.flags.help) {
    console.log(ADVOCATE_HELP);
    return { ok: true };
  }
  if (parsed.positionals.length) {
    throw new Error(`unknown argument "${parsed.positionals[0]}". Try: autoqa advocate --help`);
  }
  const resolved = await resolveAdvocateInvocation(parsed.flags);
  const result = runAdvocate(resolved);
  if (parsed.flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(formatAdvocateResult(result));
  return result;
}
