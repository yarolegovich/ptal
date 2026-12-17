/**
 * Match open candidates against `.autoqa/decisions.jsonl` before the advocate.
 *
 * Deterministic fingerprint identity (kind, route, component, error signature,
 * lens) runs first. Remaining same-screen candidates can match through a cheap
 * semantic pass (`--confirm` is the LLM override). Matched items are suppressed
 * as previously decided unless a `reopen_if` trigger fires. Human lines are
 * never reopened by an agent. Opposite-direction proposals against an accepted
 * decision are flip-flops and auto-rejected without new evidence. An accepted
 * item that reappears is raised as a regression of its original decision id.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_CONFIG_FILE, loadConfig } from './config.mjs';
import {
  actionOf,
  appendDecisions,
  currentDecisions,
  fingerprintKey,
  isFinalDecision,
  nextDecisionId,
  normalizeDecision,
  readDecisions,
} from './decisions.mjs';
import { errorSignature, normalizeClaim, normalizeRoute } from './findings-merge.mjs';
import { normalizeFinding, readFindings, replaceFindings } from './findings.mjs';

export const LEDGER_MATCH_FILE = 'ledger-match.jsonl';

const OPEN_STATUSES = new Set(['candidate', 'contested']);
const SEVERITY_RANK = { P0: 0, P1: 1, P2: 2 };
const OPPOSITE_PREFIX = new Map([
  ['increase', 'decrease'],
  ['decrease', 'increase'],
  ['enlarge', 'shrink'],
  ['shrink', 'enlarge'],
  ['add', 'remove'],
  ['remove', 'add'],
  ['show', 'hide'],
  ['hide', 'show'],
  ['raise', 'lower'],
  ['lower', 'raise'],
  ['widen', 'narrow'],
  ['narrow', 'widen'],
  ['lift', 'drop'],
  ['drop', 'lift'],
  ['more', 'less'],
  ['less', 'more'],
  ['expand', 'collapse'],
  ['collapse', 'expand'],
  ['open', 'close'],
  ['close', 'open'],
  ['enable', 'disable'],
  ['disable', 'enable'],
]);

const HELP = `autoqa ledger-match — suppress already-decided candidates before the advocate

Usage:
  autoqa ledger-match [--run-dir <dir>] [--app-dir <path>] [--ledger <path>]
        [--confirm <file>] [--config <path>] [--dir <path>] [--json]

Reads findings.jsonl and .autoqa/decisions.jsonl. Updates findings in place and
writes <runDir>/ledger-match.jsonl. A missing ledger holds nothing back.

Matching:
  1. Deterministic identity: kind, route, component, error signature, lens.
  2. Semantic pass for remaining candidates on the same screen (claim overlap,
     or --confirm matches from the LLM).

Outcomes:
  - suppressed + decision_ref — previously decided (default)
  - reopen — reopen_if fired (code_refs_changed, new_evidence_kind, severity);
    the finding stays open for the advocate with the prior decision attached
  - flip-flop — opposite direction vs an accepted decision, no new evidence;
    auto-rejected. A human decision is never raised again
  - regression — an accepted item reappears; kept open as a regression of that id

Human ledger lines (decided_by human:...) are never reopened by this step.
`;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function matchKey(findingOrFingerprint, observed = '') {
  const fp = findingOrFingerprint?.fingerprint || findingOrFingerprint;
  if (!fp || typeof fp !== 'object') return '';
  const route = normalizeRoute(fp.screen);
  const component = String(fp.component || '').trim();
  const kind = String(fp.kind || '').trim();
  const lens = String(fp.lens || '').trim();
  const finding = findingOrFingerprint?.fingerprint
    ? findingOrFingerprint
    : { fingerprint: fp, observed };
  const signature = errorSignature(finding);
  return `${kind}\n${route}\n${component}\n${signature}\n${lens}`;
}

export function directionsOpposite(a, b) {
  const left = String(a || '').trim().toLowerCase();
  const right = String(b || '').trim().toLowerCase();
  if (!left || !right || left === right) return false;
  const leftParts = left.split('-');
  const rightParts = right.split('-');
  if (leftParts.length < 2 || rightParts.length < 2) return left !== right;
  const leftHead = leftParts[0];
  const rightHead = rightParts[0];
  const leftTail = leftParts.slice(1).join('-');
  const rightTail = rightParts.slice(1).join('-');
  if (leftTail && leftTail === rightTail && OPPOSITE_PREFIX.get(leftHead) === rightHead) {
    return true;
  }
  // Same identity with a different direction still counts as a flip-flop candidate.
  return left !== right;
}

function classifyEvidenceRef(value, kinds) {
  const text = String(value || '');
  if (!text) return;
  if (/user[_-]?report/i.test(text)) {
    kinds.add('user_report');
    return;
  }
  if (/\.(?:png|jpe?g|webp|gif)$/i.test(text) || text.startsWith('shots/')) kinds.add('screenshot');
  else if (/^#\d+$/.test(text) || /^\d+$/.test(text)) kinds.add('netlog');
  else if (/\.(?:log|txt)(?:$|:)/i.test(text) || text.includes('log')) kinds.add('log');
  else if (/^[A-Za-z0-9_./@+-]+\.[A-Za-z0-9]+:\d+$/.test(text)) kinds.add('code');
}

export function evidenceKinds(findingOrDecision) {
  const kinds = new Set();
  if (findingOrDecision?.evidence && !Array.isArray(findingOrDecision.evidence)) {
    const evidence = findingOrDecision.evidence;
    if (evidence.screenshots?.length) kinds.add('screenshot');
    if (evidence.netlog_ids?.length) kinds.add('netlog');
    for (const ref of evidence.log_refs || []) {
      const before = kinds.size;
      classifyEvidenceRef(ref, kinds);
      if (kinds.size === before && String(ref || '').trim()) kinds.add('log');
    }
    return kinds;
  }
  const list = Array.isArray(findingOrDecision?.evidence) ? findingOrDecision.evidence : [];
  for (const entry of list) classifyEvidenceRef(entry, kinds);
  return kinds;
}

export function hasNewEvidence(finding, decision) {
  const prior = evidenceKinds(decision);
  const next = evidenceKinds(finding);
  for (const kind of next) {
    if (!prior.has(kind)) return true;
  }
  // A new screenshot path that the decision did not cite also counts.
  const priorShots = new Set(
    (Array.isArray(decision?.evidence) ? decision.evidence : [])
      .filter((entry) => /\.(?:png|jpe?g|webp|gif)$/i.test(entry) || String(entry).startsWith('shots/'))
      .map((entry) => String(entry)),
  );
  for (const shot of finding?.evidence?.screenshots || []) {
    if (!priorShots.has(shot)) return true;
  }
  return false;
}

function codeRefPath(ref) {
  const trimmed = String(ref || '').trim();
  if (!trimmed) return '';
  const cut = trimmed.lastIndexOf(':');
  if (cut > 0 && /^\d+$/.test(trimmed.slice(cut + 1))) return trimmed.slice(0, cut);
  return trimmed;
}

export function codeRefsChanged(decision, { appDir, gitDiff } = {}) {
  const commit = String(decision?.commit || '').trim();
  const refs = Array.isArray(decision?.code_refs) ? decision.code_refs : [];
  if (!commit || !refs.length) return false;
  const paths = [...new Set(refs.map(codeRefPath).filter(Boolean))];
  if (!paths.length) return false;
  if (typeof gitDiff === 'function') {
    return Boolean(gitDiff(commit, paths));
  }
  const cwd = appDir ? path.resolve(appDir) : process.cwd();
  try {
    const output = execFileSync('git', ['diff', '--name-only', commit, '--', ...paths], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return Boolean(output);
  } catch {
    return false;
  }
}

export function severityMeets(findingSeverity, rule) {
  const match = String(rule || '').match(/^severity>=(P[012])$/);
  if (!match) return false;
  const floor = match[1];
  if (!Object.prototype.hasOwnProperty.call(SEVERITY_RANK, findingSeverity)) return false;
  if (!Object.prototype.hasOwnProperty.call(SEVERITY_RANK, floor)) return false;
  return SEVERITY_RANK[findingSeverity] <= SEVERITY_RANK[floor];
}

/**
 * Evaluate reopen_if rules on a current decision against a new candidate.
 * Human final lines never reopen here.
 */
export function reopenTriggers(decision, finding, { appDir, gitDiff } = {}) {
  if (!decision || isFinalDecision(decision)) return [];
  if (actionOf(decision) === 'reopen') return ['already-reopened'];
  const rules = Array.isArray(decision.reopen_if) ? decision.reopen_if : [];
  const fired = [];
  for (const rule of rules) {
    if (rule === 'code_refs_changed') {
      if (codeRefsChanged(decision, { appDir, gitDiff })) fired.push(rule);
      continue;
    }
    if (rule.startsWith('new_evidence_kind:')) {
      const kind = rule.slice('new_evidence_kind:'.length);
      if (evidenceKinds(finding).has(kind)) {
        const prior = evidenceKinds(decision);
        if (!prior.has(kind)) fired.push(rule);
      }
      continue;
    }
    if (rule.startsWith('severity>=') && severityMeets(finding.severity, rule)) {
      fired.push(rule);
    }
  }
  return fired;
}

export function claimsSimilar(a, b) {
  const left = normalizeClaim(a);
  const right = normalizeClaim(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length >= 12 && right.includes(left)) return true;
  if (right.length >= 12 && left.includes(right)) return true;
  const leftTokens = new Set(left.split('-').filter(Boolean));
  const rightTokens = new Set(right.split('-').filter(Boolean));
  if (!leftTokens.size || !rightTokens.size) return false;
  let overlap = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) overlap += 1;
  }
  const union = new Set([...leftTokens, ...rightTokens]).size;
  return union > 0 && overlap / union >= 0.6;
}

function screenOf(entry) {
  return normalizeRoute(entry?.fingerprint?.screen || entry?.screen || '');
}

export function parseConfirm(value) {
  if (!isPlainObject(value)) throw new Error('ledger-match confirm file must be a JSON object');
  for (const key of Object.keys(value)) {
    if (key !== 'matches' && key !== 'flip_flops' && key !== 'regressions') {
      throw new Error(`unknown ledger-match confirm field "${key}"`);
    }
  }
  const matches = [];
  if (value.matches !== undefined) {
    if (!Array.isArray(value.matches)) throw new Error('ledger-match confirm matches must be an array');
    for (let i = 0; i < value.matches.length; i += 1) {
      const entry = value.matches[i];
      if (Array.isArray(entry) && entry.length === 2) {
        matches.push({ finding_id: String(entry[0]), decision_id: String(entry[1]), via: 'semantic' });
        continue;
      }
      if (!isPlainObject(entry) || typeof entry.finding_id !== 'string' || typeof entry.decision_id !== 'string') {
        throw new Error(`ledger-match confirm matches[${i}] must be {finding_id, decision_id} or [finding_id, decision_id]`);
      }
      matches.push({
        finding_id: entry.finding_id.trim(),
        decision_id: entry.decision_id.trim(),
        via: 'semantic',
      });
    }
  }
  return { matches };
}

function loadConfirm(file) {
  let text;
  try {
    text = fs.readFileSync(path.resolve(file), 'utf8');
  } catch (err) {
    throw new Error(`cannot read ledger-match confirm file: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`ledger-match confirm file is not JSON: ${err.message}`);
  }
  return parseConfirm(parsed);
}

function indexCurrentDecisions(entries) {
  const current = currentDecisions(entries);
  const byId = new Map();
  const byFingerprint = new Map();
  const byMatchKey = new Map();
  const byScreen = new Map();
  for (const entry of current) {
    byId.set(entry.id, entry);
    try {
      byFingerprint.set(fingerprintKey(entry.fingerprint), entry);
    } catch {
      // Skip bad fingerprints.
    }
    const key = matchKey(entry.fingerprint, Array.isArray(entry.evidence) ? entry.evidence.join(' ') : '');
    if (key) {
      if (!byMatchKey.has(key)) byMatchKey.set(key, []);
      byMatchKey.get(key).push(entry);
    }
    const screen = screenOf(entry);
    if (!byScreen.has(screen)) byScreen.set(screen, []);
    byScreen.get(screen).push(entry);
  }
  return { current, byId, byFingerprint, byMatchKey, byScreen };
}

function sameDirection(decision, finding) {
  return decision?.fingerprint?.direction === finding?.fingerprint?.direction;
}

function pickDeterministic(finding, index) {
  let exact = null;
  try {
    exact = index.byFingerprint.get(fingerprintKey(finding.fingerprint)) || null;
  } catch {
    exact = null;
  }
  if (exact) return { decision: exact, via: 'fingerprint' };

  const key = matchKey(finding);
  const group = index.byMatchKey.get(key) || [];
  if (!group.length) return null;
  const same = group.find((entry) => sameDirection(entry, finding));
  if (same) return { decision: same, via: 'identity' };
  return { decision: group[0], via: 'identity', opposite: true };
}

function pickSemantic(finding, index, confirmMatches) {
  const confirmed = confirmMatches.get(finding.id);
  if (confirmed) {
    const decision = index.byId.get(confirmed);
    if (!decision) throw new Error(`ledger-match confirm unknown decision ${confirmed}`);
    return { decision, via: 'semantic' };
  }
  const screen = screenOf(finding);
  const peers = index.byScreen.get(screen) || [];
  for (const entry of peers) {
    if (claimsSimilar(finding.fingerprint?.claim, entry.fingerprint?.claim)) {
      return {
        decision: entry,
        via: 'semantic',
        opposite: !sameDirection(entry, finding) && directionsOpposite(finding.fingerprint?.direction, entry.fingerprint?.direction),
      };
    }
  }
  return null;
}

function recordBase(finding, decision, via) {
  return {
    finding_id: finding.id,
    decision_id: decision.id,
    via,
    verdict: decision.verdict,
    decided_by: decision.decided_by,
    fingerprint: { ...finding.fingerprint },
  };
}

function buildFlipFlopDecision({ id, finding, prior, runId, commit, date }) {
  return normalizeDecision({
    id,
    fingerprint: { ...finding.fingerprint },
    verdict: 'reject',
    reason: 'flip-flop',
    rationale: `Opposite direction of accepted ${prior.id} (${prior.fingerprint.direction} → ${finding.fingerprint.direction}) without new evidence.`,
    evidence: [
      ...(finding.evidence?.screenshots || []),
      ...(finding.evidence?.netlog_ids || []),
      ...(finding.evidence?.log_refs || []),
      prior.id,
    ].filter(Boolean).slice(0, 20),
    advocate_position: null,
    decided_by: 'judge',
    run_id: runId,
    commit: commit || '',
    code_refs: [...(prior.code_refs || [])],
    reopen_if: [],
    date,
    finding_id: finding.id,
  });
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function gitCommit(cwd) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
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
      // Fall through.
    }
  }
  return path.basename(runDir) || 'unknown';
}

/**
 * Match open findings against the ledger and rewrite findings.jsonl.
 */
export function runLedgerMatch({
  runDir,
  appDir,
  ledgerPath,
  confirm = null,
  gitDiff = null,
  runId = null,
  commit = null,
  date = null,
} = {}) {
  if (!runDir) throw new Error('runDir is required');
  const resolvedRun = path.resolve(runDir);
  if (!fs.existsSync(resolvedRun) || !fs.statSync(resolvedRun).isDirectory()) {
    throw new Error(`run directory does not exist: ${resolvedRun}`);
  }
  const resolvedApp = path.resolve(appDir || process.cwd());
  const resolvedLedger = ledgerPath
    ? path.resolve(ledgerPath)
    : path.join(resolvedApp, '.autoqa', 'decisions.jsonl');

  const findings = readFindings(resolvedRun);
  const ledgerEntries = readDecisions(resolvedLedger);
  const index = indexCurrentDecisions(ledgerEntries);
  const confirmMatches = new Map(
    (confirm?.matches || []).map((entry) => [entry.finding_id, entry.decision_id]),
  );
  const resolvedRunId = runId || readRunId(resolvedRun);
  const resolvedCommit = commit !== undefined && commit !== null ? commit : gitCommit(resolvedApp);
  const resolvedDate = date || today();

  const suppressed = [];
  const reopened = [];
  const flipFlops = [];
  const regressions = [];
  const open = [];
  const skipped = [];
  const appended = [];
  let nextId = nextDecisionId(ledgerEntries);

  const nextFindings = findings.map((finding) => {
    if (finding.status === 'suppressed') {
      skipped.push({ finding_id: finding.id, reason: 'already-suppressed' });
      return finding;
    }
    if (!OPEN_STATUSES.has(finding.status)) {
      skipped.push({ finding_id: finding.id, reason: 'closed' });
      return finding;
    }

    let hit = pickDeterministic(finding, index);
    if (hit) {
      const oppositeHit = !sameDirection(hit.decision, finding)
        && directionsOpposite(finding.fingerprint?.direction, hit.decision.fingerprint?.direction);
      const acceptedHit = hit.decision.verdict === 'accept' || hit.decision.verdict === 'accept-modified';
      // An opposite direction only binds when the prior verdict was accept* (flip-flop /
      // regression territory). Otherwise keep looking via the semantic pass.
      if (oppositeHit && !acceptedHit && !isFinalDecision(hit.decision)) {
        hit = null;
      } else if (oppositeHit) {
        hit = { ...hit, opposite: true };
      }
    }
    if (!hit) hit = pickSemantic(finding, index, confirmMatches);
    if (!hit) {
      open.push({ finding_id: finding.id });
      return finding;
    }

    const { decision, via } = hit;
    const opposite = Boolean(
      hit.opposite
      || (
        !sameDirection(decision, finding)
        && directionsOpposite(finding.fingerprint?.direction, decision.fingerprint?.direction)
      ),
    );
    const triggers = reopenTriggers(decision, finding, { appDir: resolvedApp, gitDiff });
    const humanFinal = isFinalDecision(decision);
    const accepted = decision.verdict === 'accept' || decision.verdict === 'accept-modified';

    // Human decisions are never overturned or re-raised.
    if (humanFinal) {
      const record = {
        ...recordBase(finding, decision, via),
        outcome: 'suppressed',
        reason: 'human-final',
      };
      suppressed.push(record);
      return normalizeFinding({
        ...finding,
        status: 'suppressed',
        decision_ref: decision.id,
        advocate: null,
      });
    }

    // Already reopened on the ledger: leave open and attach the prior id in the audit trail.
    if (actionOf(decision) === 'reopen' || triggers.includes('already-reopened')) {
      const record = {
        ...recordBase(finding, decision, via),
        outcome: 'reopen',
        triggers: ['already-reopened'],
      };
      reopened.push(record);
      return finding;
    }

    // Opposite-direction flip-flop against an accepted decision.
    if (opposite && accepted) {
      if (!hasNewEvidence(finding, decision)) {
        const line = buildFlipFlopDecision({
          id: nextId,
          finding,
          prior: decision,
          runId: resolvedRunId,
          commit: resolvedCommit,
          date: resolvedDate,
        });
        appended.push(line);
        nextId = nextDecisionId([...ledgerEntries, ...appended]);
        const record = {
          ...recordBase(finding, decision, via),
          outcome: 'flip-flop',
          reason: 'flip-flop',
          flip_flop_decision_id: line.id,
        };
        flipFlops.push(record);
        return normalizeFinding({
          ...finding,
          status: 'rejected',
          decision_ref: line.id,
          advocate: null,
        });
      }
      const record = {
        ...recordBase(finding, decision, via),
        outcome: 'reopen',
        triggers: ['flip-flop-new-evidence'],
        reason: 'flip-flop-new-evidence',
      };
      reopened.push(record);
      return finding;
    }

    // reopen_if triggers.
    if (triggers.length) {
      const record = {
        ...recordBase(finding, decision, via),
        outcome: 'reopen',
        triggers,
      };
      reopened.push(record);
      return finding;
    }

    // Accepted item reappears → regression of the original id.
    if (accepted) {
      const record = {
        ...recordBase(finding, decision, via),
        outcome: 'regression',
        regression_of: decision.id,
      };
      regressions.push(record);
      return finding;
    }

    // Default: previously decided.
    const record = {
      ...recordBase(finding, decision, via),
      outcome: 'suppressed',
      reason: decision.reason || decision.verdict,
    };
    suppressed.push(record);
    return normalizeFinding({
      ...finding,
      status: 'suppressed',
      decision_ref: decision.id,
      advocate: null,
    });
  });

  if (appended.length) {
    appendDecisions(resolvedLedger, appended);
  }

  const records = [
    ...suppressed,
    ...reopened,
    ...flipFlops,
    ...regressions,
    ...open.map((item) => ({ ...item, outcome: 'open' })),
    ...skipped.map((item) => ({ ...item, outcome: 'skipped' })),
  ];
  const auditPath = path.join(resolvedRun, LEDGER_MATCH_FILE);
  const body = records.length ? `${records.map((entry) => JSON.stringify(entry)).join('\n')}\n` : '';
  fs.writeFileSync(auditPath, body);

  const changed = nextFindings.some((finding, indexFinding) => (
    JSON.stringify(finding) !== JSON.stringify(findings[indexFinding])
  ));
  if (changed) replaceFindings(resolvedRun, nextFindings);

  return {
    findings: nextFindings,
    suppressed,
    reopened,
    flipFlops,
    regressions,
    open,
    skipped,
    appended,
    auditPath,
    ledgerPath: resolvedLedger,
  };
}

/** Finding ids ledger-match left open as reopen or regression for the advocate. */
export function readLedgerMatchReopens(runDir) {
  const file = path.join(path.resolve(runDir), LEDGER_MATCH_FILE);
  if (!fs.existsSync(file)) return new Map();
  const map = new Map();
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed?.finding_id) continue;
    if (parsed.outcome === 'reopen' || parsed.outcome === 'regression') {
      map.set(parsed.finding_id, parsed);
    }
  }
  return map;
}

function parseArgs(args) {
  const valueFlags = new Set(['run-dir', 'app-dir', 'ledger', 'confirm', 'config', 'dir']);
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

async function resolveInvocation(flags) {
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
  const confirm = flags.confirm ? loadConfirm(flags.confirm) : null;
  return { runDir, appDir, ledgerPath, confirm };
}

function formatResult(result) {
  const lines = [
    `[autoqa] ledger-match suppressed ${result.suppressed.length}`,
    `[autoqa] ledger-match reopened ${result.reopened.length}`,
    `[autoqa] ledger-match flip-flops ${result.flipFlops.length}`,
    `[autoqa] ledger-match regressions ${result.regressions.length}`,
    `[autoqa] ledger-match open ${result.open.length}`,
  ];
  for (const entry of result.suppressed) {
    lines.push(`[autoqa] suppressed ${entry.finding_id} -> ${entry.decision_id} (${entry.via})`);
  }
  for (const entry of result.reopened) {
    const triggers = (entry.triggers || []).join(',') || entry.reason || 'reopen';
    lines.push(`[autoqa] reopened ${entry.finding_id} -> ${entry.decision_id} (${triggers})`);
  }
  for (const entry of result.flipFlops) {
    lines.push(`[autoqa] flip-flop ${entry.finding_id} -> ${entry.flip_flop_decision_id} (vs ${entry.decision_id})`);
  }
  for (const entry of result.regressions) {
    lines.push(`[autoqa] regression ${entry.finding_id} of ${entry.regression_of}`);
  }
  return lines.join('\n');
}

export async function cmdLedgerMatch(args = []) {
  const parsed = parseArgs(args);
  if (parsed.flags.help) {
    console.log(HELP);
    return { ok: true };
  }
  if (parsed.positionals.length) {
    throw new Error(`unknown argument "${parsed.positionals[0]}". Try: autoqa ledger-match --help`);
  }
  const resolved = await resolveInvocation(parsed.flags);
  const result = runLedgerMatch(resolved);
  if (parsed.flags.json) {
    console.log(JSON.stringify({
      suppressed: result.suppressed,
      reopened: result.reopened,
      flipFlops: result.flipFlops,
      regressions: result.regressions,
      open: result.open,
      skipped: result.skipped,
      appended: result.appended.map((entry) => entry.id),
      auditPath: result.auditPath,
    }));
  } else {
    console.log(formatResult(result));
  }
  return result;
}
