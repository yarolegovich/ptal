/**
 * Orchestrator adjudication (the judge).
 *
 * A separate subagent with fresh context. It did not write the finding and
 * did not write the advocate's case. It applies the ordered rubric in
 * skills/autoqa/references/adjudicate.md, appends one ledger line per
 * finding the advocate examined, and updates finding status / decision_ref.
 *
 * Caps: at most one reviewer rebuttal and at most one needs-evidence retest
 * per finding. Human ledger lines are never overturned.
 */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { isCheckable, isFileLine, isShot, ADVOCATE_CASES_FILE } from './advocate.mjs';
import { DEFAULT_CONFIG_FILE, loadConfig } from './config.mjs';
import {
  ADVOCATE_POSITIONS,
  actionOf,
  appendDecisions,
  currentDecisions,
  fingerprintKey,
  isFinalDecision,
  isHumanDecision,
  nextDecisionId,
  normalizeDecision,
  readDecisions,
} from './decisions.mjs';
import { normalizeFinding, readFindings, replaceFindings } from './findings.mjs';
import { VERDICTS } from './workflow.mjs';

export { VERDICTS };

export const ADJUDICATE_FILE = 'adjudicate.jsonl';
export const ADJUDICATE_STATE_FILE = 'adjudicate-state.json';
export const RATIONALE_SENTENCE_LIMIT = 3;

export const REASON_CODES = [
  'unverifiable',
  'by-design',
  'human-decision',
  'reproduced',
  'artifact',
  'not-reproducible',
  'fix-regresses',
  'inconsistent',
  'intentional',
  'intentional-harm',
  'taste',
  'concede',
  'needs-evidence',
  'severity-overstated',
  'cheaper-alternative',
  'rebuttal-cap',
  'retest-cap',
];

export const JUDGE_VERDICT_FIELDS = [
  'finding_id',
  'verdict',
  'reason',
  'rationale',
  'evidence',
  'advocate_position',
];

const FINDING_ID = /^F-[A-Za-z0-9][A-Za-z0-9._:-]{0,78}$/;
const CLOSED_STATUSES = new Set(['accepted', 'rejected', 'deferred', 'suppressed']);

const ADJUDICATE_HELP = `autoqa adjudicate — judge each finding the advocate examined

Usage:
  autoqa adjudicate [--run-dir <dir>] [--app-dir <path>] [--ledger <path>]
        [--by-design <path>] [--config <path>] [--json]

Reads findings.jsonl and advocate.jsonl, applies the ordered rubric, appends
one line per verdict to .autoqa/decisions.jsonl, and updates finding status.
At most one reviewer rebuttal and one needs-evidence retest per finding.
Human ledger lines are never overturned. decided_by is always judge.

Schema: skills/autoqa/references/adjudicate.md
`;

export class AdjudicateValidationError extends Error {
  constructor(issues) {
    const list = [];
    for (const issue of issues) {
      if (issue && !list.includes(issue)) list.push(issue);
    }
    super(`invalid adjudicate verdict: ${list.join('; ')}`);
    this.name = 'AdjudicateValidationError';
    this.issues = list;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function textIssue(value, label, { max = 2000 } = {}) {
  if (typeof value !== 'string') return { issue: `${label} must be a non-empty string` };
  const trimmed = value.trim();
  if (!trimmed) return { issue: `${label} must be a non-empty string` };
  if (trimmed.length > max) return { issue: `${label} must be at most ${max} characters` };
  if (/[\r\n]/.test(trimmed)) return { issue: `${label} must be a single line` };
  return { value: trimmed };
}

function unknownKeys(input, allowed) {
  return Object.keys(input)
    .filter((key) => !allowed.includes(key))
    .sort()
    .map((key) => `unknown field "${key}"`);
}

function sentenceCount(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/(?<=[.!?])\s+/).filter(Boolean).length;
}

function unique(list) {
  const out = [];
  for (const item of list) {
    if (item && !out.includes(item)) out.push(item);
  }
  return out;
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

function readRunId(runDir) {
  const manifestPath = path.join(runDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest.runId) return String(manifest.runId);
    } catch {
      // Fall through.
    }
  }
  return path.basename(runDir) || 'run';
}

function readByDesign(file) {
  if (!file || !fs.existsSync(file)) return '';
  return fs.readFileSync(file, 'utf8');
}

function readAdvocateCases(runDir) {
  const file = path.join(runDir, ADVOCATE_CASES_FILE);
  if (!fs.existsSync(file)) return new Map();
  const map = new Map();
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line);
    if (parsed?.finding_id) map.set(parsed.finding_id, parsed);
  }
  return map;
}

function readState(runDir) {
  const file = path.join(runDir, ADJUDICATE_STATE_FILE);
  if (!fs.existsSync(file)) return { findings: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.findings)) return { findings: {} };
    return { findings: parsed.findings };
  } catch {
    return { findings: {} };
  }
}

function writeState(runDir, state) {
  fs.writeFileSync(
    path.join(runDir, ADJUDICATE_STATE_FILE),
    `${JSON.stringify({ findings: state.findings || {} }, null, 2)}\n`,
  );
}

function findingState(state, findingId) {
  const entry = state.findings[findingId] || {};
  return {
    rebuttal_count: Number(entry.rebuttal_count) || 0,
    retest_count: Number(entry.retest_count) || 0,
  };
}

function setFindingState(state, findingId, patch) {
  const current = findingState(state, findingId);
  state.findings[findingId] = { ...current, ...patch };
}

/**
 * Validate one judge verdict object (pre-ledger shape).
 */
export function normalizeJudgeVerdict(input) {
  const issues = [];
  if (!isPlainObject(input)) {
    throw new AdjudicateValidationError(['verdict must be a JSON object']);
  }
  for (const issue of unknownKeys(input, [...JUDGE_VERDICT_FIELDS, 'proposed_modification'])) {
    issues.push(issue);
  }

  const verdict = {};
  if (typeof input.finding_id !== 'string' || !FINDING_ID.test(input.finding_id.trim())) {
    issues.push('finding_id must look like F-0001');
  } else {
    verdict.finding_id = input.finding_id.trim();
  }

  if (!VERDICTS.includes(input.verdict)) {
    issues.push(`verdict must be one of ${VERDICTS.join(', ')}`);
  } else {
    verdict.verdict = input.verdict;
  }

  const reason = textIssue(input.reason, 'reason', { max: 160 });
  if (reason.issue) issues.push(reason.issue);
  else verdict.reason = reason.value;

  const rationale = textIssue(input.rationale, 'rationale', { max: 2000 });
  if (rationale.issue) issues.push(rationale.issue);
  else if (sentenceCount(rationale.value) > RATIONALE_SENTENCE_LIMIT) {
    issues.push(`rationale must be ${RATIONALE_SENTENCE_LIMIT} sentences or fewer`);
  } else {
    verdict.rationale = rationale.value;
  }

  if (!Array.isArray(input.evidence) || input.evidence.length === 0) {
    issues.push('evidence needs at least one checkable ref');
  } else if (input.evidence.length > 20) {
    issues.push('evidence must contain at most 20 entries');
  } else if (input.evidence.some((entry) => typeof entry !== 'string' || !isCheckable(entry.trim()))) {
    issues.push('evidence entries must be checkable pointers');
  } else {
    verdict.evidence = input.evidence.map((entry) => entry.trim());
  }

  if (input.advocate_position === null) {
    verdict.advocate_position = null;
  } else if (!ADVOCATE_POSITIONS.includes(input.advocate_position)) {
    issues.push(`advocate_position must be one of ${ADVOCATE_POSITIONS.join(', ')}, or null`);
  } else {
    verdict.advocate_position = input.advocate_position;
  }

  if (input.proposed_modification !== undefined && input.proposed_modification !== null) {
    const modification = textIssue(input.proposed_modification, 'proposed_modification', { max: 400 });
    if (modification.issue) issues.push(modification.issue);
    else verdict.proposed_modification = modification.value;
  }

  if (issues.length) throw new AdjudicateValidationError(issues);

  const ordered = {};
  for (const field of JUDGE_VERDICT_FIELDS) ordered[field] = verdict[field];
  if (verdict.proposed_modification) ordered.proposed_modification = verdict.proposed_modification;
  return ordered;
}

function resolvePath(appDir, runDir, ref) {
  const clean = String(ref || '').trim();
  if (!clean) return null;
  if (clean.startsWith('shots/') || clean.startsWith('design-review-shots/')) {
    return path.join(runDir, clean);
  }
  if (path.isAbsolute(clean)) return clean;
  return path.join(appDir, clean);
}

/**
 * Keep only evidence pointers that resolve on disk or match a known pattern
 * that does not need a file (netlog id, drive command, ledger id).
 */
export function filterVerifiableEvidence(refs, { appDir, runDir } = {}) {
  const out = [];
  for (const ref of refs || []) {
    const value = String(ref || '').trim();
    if (!value || !isCheckable(value)) continue;
    if (isShot(value)) {
      const file = resolvePath(appDir, runDir, value);
      if (file && fs.existsSync(file)) out.push(value);
      continue;
    }
    if (isFileLine(value)) {
      const [filePart] = value.split(':');
      const primary = resolvePath(appDir, runDir, filePart);
      const fallback = runDir ? path.join(runDir, filePart) : null;
      if ((primary && fs.existsSync(primary)) || (fallback && fs.existsSync(fallback))) {
        out.push(value);
      }
      continue;
    }
    // drive commands, ledger ids, by-design ids, SHAs, netlog ids, pointers
    out.push(value);
  }
  return unique(out);
}

function byDesignHits(text, finding) {
  if (!text) return [];
  const needles = unique([
    finding?.fingerprint?.claim,
    finding?.fingerprint?.component,
    finding?.id,
    finding?.fingerprint?.direction,
  ].filter(Boolean).map((value) => String(value).toLowerCase()));
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lower = line.toLowerCase();
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (needles.some((needle) => needle.length > 3 && lower.includes(needle))) {
      hits.push(`.autoqa/by-design.md:${i + 1}`);
    }
  }
  return hits;
}

function hasUserHarm(finding) {
  const text = [
    finding?.why_it_matters,
    finding?.observed,
    finding?.risk,
  ].filter(Boolean).join(' ').toLowerCase();
  if (!text) return false;
  // Severity alone is not harm evidence. An intentional defense stays reject
  // unless the finding cites concrete user harm.
  return /\b(harm|mis-?tap|delete|loss|lose|blocked|cannot|can't|wrong action|fail|crash|pay|charge|security|privacy)\b/.test(text);
}

function isTasteDispute(finding) {
  if (finding?.defaultVerdict === 'defer-human') return true;
  if (finding?.radical === true) return true;
  if (String(finding?.step || '').startsWith('radical-')) return true;
  if (finding?.tier === 'radical') return true;
  const lens = String(finding?.fingerprint?.lens || '').toLowerCase();
  const claim = String(finding?.fingerprint?.claim || '').toLowerCase();
  if (lens === 'brand' || lens === 'taste' || lens === 'visual') return true;
  if (/\b(taste|brand|look and feel|aesthetic)\b/.test(claim)) return true;
  return false;
}

function isCorrectnessBug(finding) {
  return finding?.category === 'correctness'
    || finding?.fingerprint?.kind === 'correctness'
    || finding?.fingerprint?.lens === 'correctness';
}

function findingEvidenceList(finding) {
  const evidence = finding?.evidence || {};
  return unique([
    ...(evidence.screenshots || []),
    ...(evidence.netlog_ids || []),
    ...(evidence.log_refs || []),
    ...(finding?.advocate?.evidence || []),
  ]);
}

function advocateCaseFor(finding, cases) {
  if (cases?.has(finding.id)) return cases.get(finding.id);
  if (finding?.advocate?.position) {
    return {
      finding_id: finding.id,
      position: finding.advocate.position,
      argument: finding.advocate.argument || '',
      evidence: [...(finding.advocate.evidence || [])],
      counter_cases: [],
      confidence: 'medium',
      proposed_modification: finding.advocate.proposed_modification,
    };
  }
  return null;
}

function statusForVerdict(verdict) {
  if (verdict === 'accept' || verdict === 'accept-modified') return 'accepted';
  if (verdict === 'reject') return 'rejected';
  if (verdict === 'defer-human') return 'deferred';
  return 'contested';
}

function codeRefsFrom(evidence) {
  return (evidence || []).filter((ref) => isFileLine(ref));
}

function defaultReopenIf(verdict) {
  if (verdict === 'accept' || verdict === 'accept-modified') {
    return ['code_refs_changed', 'new_evidence_kind:user_report', 'severity>=P1'];
  }
  if (verdict === 'reject') return ['code_refs_changed', 'new_evidence_kind:user_report'];
  if (verdict === 'needs-evidence') return ['new_evidence_kind:screenshot', 'code_refs_changed'];
  return ['code_refs_changed'];
}

/**
 * Apply the ordered adjudication rubric to one finding.
 */
export function applyAdjudicationRubric(finding, advocateCase, context = {}) {
  const {
    appDir = process.cwd(),
    runDir = '',
    byDesignText = '',
    humanDecision = null,
    retestCount = 0,
    rebuttalCount = 0,
  } = context;

  if (rebuttalCount > 1) {
    const capped = filterVerifiableEvidence(findingEvidenceList(finding), { appDir, runDir });
    return normalizeJudgeVerdict({
      finding_id: finding.id,
      verdict: 'defer-human',
      reason: 'rebuttal-cap',
      rationale: 'A second reviewer rebuttal is not allowed. The debate cap was hit, so the dispute is deferred to a person.',
      evidence: capped.length ? capped : ['by-design:debate-cap'],
      advocate_position: advocateCase?.position || finding?.advocate?.position || null,
    });
  }

  const findingEvidence = filterVerifiableEvidence(findingEvidenceList(finding), { appDir, runDir });
  const advocateEvidence = filterVerifiableEvidence(advocateCase?.evidence || finding?.advocate?.evidence || [], {
    appDir,
    runDir,
  });
  const position = advocateCase?.position || finding?.advocate?.position || null;
  const proposedModification = advocateCase?.proposed_modification
    || finding?.advocate?.proposed_modification
    || null;
  const counterCases = Array.isArray(advocateCase?.counter_cases) ? advocateCase.counter_cases : [];
  const verifiedCounters = counterCases.filter((counter) => {
    if (!counter?.screenshot) return false;
    return filterVerifiableEvidence([counter.screenshot], { appDir, runDir }).length > 0;
  });

  // Rule 2: human decisions / by-design always win.
  if (humanDecision && isFinalDecision(humanDecision)) {
    const evidence = unique([
      ...filterVerifiableEvidence(humanDecision.evidence || [], { appDir, runDir }),
      ...(findingEvidence.length ? [findingEvidence[0]] : []),
    ]);
    return normalizeJudgeVerdict({
      finding_id: finding.id,
      verdict: 'reject',
      reason: 'human-decision',
      rationale: `Human ledger entry ${humanDecision.id} is final. The judge does not overturn it.`,
      evidence: evidence.length ? evidence : ['by-design:human-decision'],
      advocate_position: position,
    });
  }

  const designHits = byDesignHits(byDesignText, finding);
  const intentionalCitation = advocateEvidence.some((ref) => (
    isFileLine(ref) || /^by-design:/i.test(ref) || /^D-\d{4,8}$/.test(ref)
  ));
  if (designHits.length && (position === 'intentional' || position === 'concede' || !position)) {
    // Only auto-reject on by-design when the advocate leans intentional or the
    // text clearly covers the claim. Product disputes without a hit fall through.
  }
  if (designHits.length && (position === 'intentional' || intentionalCitation || byDesignText.toLowerCase().includes(String(finding?.fingerprint?.claim || '').toLowerCase()))) {
    return normalizeJudgeVerdict({
      finding_id: finding.id,
      verdict: 'reject',
      reason: 'by-design',
      rationale: `by-design.md covers this claim (${designHits[0]}). Human design exclusions win under rubric rule 2.`,
      evidence: unique([...designHits.slice(0, 2), ...advocateEvidence, ...findingEvidence]).slice(0, 8),
      advocate_position: position,
    });
  }

  // Rule 3: reproduced P0/P1 correctness.
  const severe = finding?.severity === 'P0' || finding?.severity === 'P1';
  if (isCorrectnessBug(finding) && severe && findingEvidence.length) {
    if (position === 'artifact' && advocateEvidence.length) {
      return normalizeJudgeVerdict({
        finding_id: finding.id,
        verdict: 'reject',
        reason: 'artifact',
        rationale: `Advocate evidence shows a harness artifact (${advocateEvidence[0]}). Rubric rule 3 lets artifact override a correctness accept.`,
        evidence: unique([...advocateEvidence, ...findingEvidence]).slice(0, 8),
        advocate_position: position,
      });
    }
    if (position === 'not-reproducible' && advocateEvidence.length) {
      return normalizeJudgeVerdict({
        finding_id: finding.id,
        verdict: 'reject',
        reason: 'not-reproducible',
        rationale: `Advocate repro attempts did not reproduce the bug (${advocateEvidence[0]}). Rubric rule 3 rejects when not-reproducible is verified.`,
        evidence: unique([...advocateEvidence, ...findingEvidence]).slice(0, 8),
        advocate_position: position,
      });
    }
    return normalizeJudgeVerdict({
      finding_id: finding.id,
      verdict: 'accept',
      reason: 'reproduced',
      rationale: `Checkable evidence reproduces this ${finding.severity} correctness bug (${findingEvidence[0]}). A product argument alone cannot reject it.`,
      evidence: unique([...findingEvidence, ...advocateEvidence]).slice(0, 8),
      advocate_position: position,
    });
  }

  // Rule 4: verified fix-regresses / inconsistent.
  if ((position === 'fix-regresses' || position === 'inconsistent') && (verifiedCounters.length || advocateEvidence.length)) {
    const evidence = unique([
      ...verifiedCounters.map((counter) => counter.screenshot),
      ...advocateEvidence,
      ...findingEvidence,
    ]).slice(0, 8);
    if (proposedModification) {
      return normalizeJudgeVerdict({
        finding_id: finding.id,
        verdict: 'accept-modified',
        reason: position,
        rationale: `A verified ${position} counter-case stands (${evidence[0]}). proposed_modification avoids it, so the fix is accepted with that change.`,
        evidence,
        advocate_position: position,
        proposed_modification: proposedModification,
      });
    }
    return normalizeJudgeVerdict({
      finding_id: finding.id,
      verdict: 'reject',
      reason: position,
      rationale: `A verified ${position} counter-case stands (${evidence[0]}). No proposed_modification avoids it, so the finding is rejected.`,
      evidence,
      advocate_position: position,
    });
  }

  // Rule 5: intentional.
  if (position === 'intentional' && (advocateEvidence.length || intentionalCitation)) {
    const evidence = unique([...advocateEvidence, ...findingEvidence, ...designHits]).slice(0, 8);
    if (hasUserHarm(finding)) {
      return normalizeJudgeVerdict({
        finding_id: finding.id,
        verdict: 'defer-human',
        reason: 'intentional-harm',
        rationale: `The behavior is marked intentional (${evidence[0]}), but user-harm evidence remains. Rubric rule 5 defers that product call.`,
        evidence,
        advocate_position: position,
      });
    }
    return normalizeJudgeVerdict({
      finding_id: finding.id,
      verdict: 'reject',
      reason: 'intentional',
      rationale: `Verified intentional evidence (${evidence[0]}) and no remaining user-harm case. Rubric rule 5 rejects the finding.`,
      evidence,
      advocate_position: position,
    });
  }

  // Rule 6: taste / brand / radical default.
  if (isTasteDispute(finding)) {
    const evidence = unique([...findingEvidence, ...advocateEvidence]).slice(0, 8);
    return normalizeJudgeVerdict({
      finding_id: finding.id,
      verdict: 'defer-human',
      reason: 'taste',
      rationale: `This is a taste or brand dispute with no decisive harm evidence (${evidence[0] || 'finding'}). Rubric rule 6 defers to a person.`,
      evidence: evidence.length ? evidence : ['by-design:taste'],
      advocate_position: position,
    });
  }

  if (position === 'severity-overstated' && advocateEvidence.length) {
    return normalizeJudgeVerdict({
      finding_id: finding.id,
      verdict: 'accept-modified',
      reason: 'severity-overstated',
      rationale: `The problem is real but overstated (${advocateEvidence[0]}). Accept a reduced-severity fix rather than the original rating.`,
      evidence: unique([...advocateEvidence, ...findingEvidence]).slice(0, 8),
      advocate_position: position,
    });
  }

  if (position === 'cheaper-alternative' && (proposedModification || advocateEvidence.length)) {
    return normalizeJudgeVerdict({
      finding_id: finding.id,
      verdict: 'accept-modified',
      reason: 'cheaper-alternative',
      rationale: `A cheaper alternative addresses the same harm (${advocateEvidence[0] || 'proposed_modification'}). Accept that modified fix.`,
      evidence: unique([...advocateEvidence, ...findingEvidence]).slice(0, 8),
      advocate_position: position,
      proposed_modification: proposedModification || undefined,
    });
  }

  if (position === 'concede' || !position) {
    if (findingEvidence.length) {
      return normalizeJudgeVerdict({
        finding_id: finding.id,
        verdict: 'accept',
        reason: position === 'concede' ? 'concede' : 'reproduced',
        rationale: `The advocate ${position === 'concede' ? 'conceded' : 'offered no defense'} and checkable evidence remains (${findingEvidence[0]}). The finding is accepted.`,
        evidence: findingEvidence.slice(0, 8),
        advocate_position: position,
      });
    }
  }

  // Insufficient evidence → needs-evidence once, then final unverifiable.
  const fallbackEvidence = unique([...findingEvidence, ...advocateEvidence]).slice(0, 8);
  if (retestCount >= 1) {
    return normalizeJudgeVerdict({
      finding_id: finding.id,
      verdict: 'defer-human',
      reason: 'retest-cap',
      rationale: 'The single needs-evidence retest already ran and nothing checkable remains. The dispute is deferred to a person.',
      evidence: fallbackEvidence.length ? fallbackEvidence : ['by-design:retest-cap'],
      advocate_position: position,
    });
  }
  if (!fallbackEvidence.length) {
    // Still need at least one checkable ref for schema; use a synthetic by-design id.
    return normalizeJudgeVerdict({
      finding_id: finding.id,
      verdict: 'needs-evidence',
      reason: 'needs-evidence',
      rationale: 'Unverifiable pointers were discarded and nothing checkable remains. One targeted retest is required before a final verdict.',
      evidence: ['by-design:needs-evidence'],
      advocate_position: position,
    });
  }
  return normalizeJudgeVerdict({
    finding_id: finding.id,
    verdict: 'needs-evidence',
    reason: 'needs-evidence',
    rationale: `Evidence is incomplete after discarding unverifiable pointers (${fallbackEvidence[0]}). One targeted retest is required, then a final verdict.`,
    evidence: fallbackEvidence,
    advocate_position: position,
  });
}

function ledgerByFingerprint(entries) {
  const map = new Map();
  for (const entry of currentDecisions(entries)) {
    try {
      map.set(fingerprintKey(entry.fingerprint), entry);
    } catch {
      // Skip malformed fingerprints.
    }
  }
  return map;
}

function buildDecisionLine({
  id,
  finding,
  verdict,
  runId,
  commit,
  date,
}) {
  const line = {
    id,
    fingerprint: { ...finding.fingerprint },
    verdict: verdict.verdict,
    reason: verdict.reason,
    rationale: verdict.rationale,
    evidence: [...verdict.evidence],
    advocate_position: verdict.advocate_position,
    decided_by: 'judge',
    run_id: runId,
    commit: commit || '',
    code_refs: codeRefsFrom(verdict.evidence),
    reopen_if: defaultReopenIf(verdict.verdict),
    date,
    finding_id: finding.id,
  };
  return normalizeDecision(line);
}

/**
 * Adjudicate every finding the advocate examined.
 */
export function runAdjudicate({
  runDir,
  appDir,
  ledgerPath,
  byDesignPath,
  date,
  commit,
  runId,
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
  const resolvedByDesign = byDesignPath
    ? path.resolve(byDesignPath)
    : path.join(resolvedApp, '.autoqa', 'by-design.md');

  const findings = readFindings(resolvedRun);
  const cases = readAdvocateCases(resolvedRun);
  const ledgerEntries = readDecisions(resolvedLedger);
  const ledger = ledgerByFingerprint(ledgerEntries);
  const byDesignText = readByDesign(resolvedByDesign);
  const state = readState(resolvedRun);
  const resolvedRunId = runId || readRunId(resolvedRun);
  const resolvedCommit = commit !== undefined ? commit : gitCommit(resolvedApp);
  const resolvedDate = date || today();

  const verdicts = [];
  const skipped = [];
  const held = [];
  const pendingLines = [];
  let nextId = nextDecisionId(ledgerEntries);

  const nextFindings = findings.map((finding) => {
    const advocateCase = advocateCaseFor(finding, cases);
    const examined = Boolean(advocateCase) || Boolean(finding.advocate);
    if (!examined) {
      skipped.push({ finding_id: finding.id, reason: 'not-examined' });
      return finding;
    }
    if (CLOSED_STATUSES.has(finding.status) && finding.status !== 'suppressed') {
      // accepted/rejected/deferred already decided in this run
      if (finding.decision_ref) {
        skipped.push({ finding_id: finding.id, reason: 'already-decided' });
        return finding;
      }
    }
    if (finding.status === 'suppressed') {
      skipped.push({ finding_id: finding.id, reason: 'filtered' });
      return finding;
    }

    let prior = null;
    try {
      prior = ledger.get(fingerprintKey(finding.fingerprint)) || null;
    } catch {
      prior = null;
    }

    if (prior && isFinalDecision(prior)) {
      held.push({ finding_id: finding.id, decision_id: prior.id, reason: 'human-final' });
      return normalizeFinding({
        ...finding,
        status: statusForVerdict(prior.verdict) === 'contested' ? 'rejected' : statusForVerdict(prior.verdict),
        decision_ref: prior.id,
      });
    }

    if (prior && actionOf(prior) !== 'reopen' && prior.verdict !== 'needs-evidence') {
      held.push({ finding_id: finding.id, decision_id: prior.id, reason: 'settled' });
      return normalizeFinding({
        ...finding,
        status: statusForVerdict(prior.verdict),
        decision_ref: prior.id,
      });
    }

    const local = findingState(state, finding.id);
    let retestCount = local.retest_count;
    if (prior?.verdict === 'needs-evidence' && prior.decided_by === 'judge') {
      retestCount = Math.max(retestCount, 1);
    }

    // Count an existing advocate case as the one rebuttal already used.
    const rebuttalCount = Math.max(local.rebuttal_count, finding.advocate ? 1 : 0);

    let verdict = applyAdjudicationRubric(finding, advocateCase, {
      appDir: resolvedApp,
      runDir: resolvedRun,
      byDesignText,
      humanDecision: prior && isHumanDecision(prior) ? prior : null,
      retestCount,
      rebuttalCount,
    });

    if (verdict.verdict === 'needs-evidence' && retestCount >= 1) {
      verdict = applyAdjudicationRubric(finding, advocateCase, {
        appDir: resolvedApp,
        runDir: resolvedRun,
        byDesignText,
        humanDecision: null,
        retestCount: 1,
        rebuttalCount,
      });
    }

    if (verdict.verdict === 'needs-evidence') {
      setFindingState(state, finding.id, { rebuttal_count: rebuttalCount, retest_count: retestCount });
    } else if (prior?.verdict === 'needs-evidence') {
      setFindingState(state, finding.id, { rebuttal_count: rebuttalCount, retest_count: Math.max(retestCount, 1) });
    } else {
      setFindingState(state, finding.id, { rebuttal_count: rebuttalCount, retest_count: retestCount });
    }

    const decisionId = prior && (actionOf(prior) === 'reopen' || prior.verdict === 'needs-evidence')
      ? prior.id
      : nextId;
    if (decisionId === nextId) {
      nextId = nextDecisionId([{ id: nextId }, ...ledgerEntries, ...pendingLines]);
    }

    const line = buildDecisionLine({
      id: decisionId,
      finding,
      verdict,
      runId: resolvedRunId,
      commit: resolvedCommit,
      date: resolvedDate,
    });
    pendingLines.push(line);
    verdicts.push({ ...verdict, decision_id: decisionId });

    return normalizeFinding({
      ...finding,
      status: statusForVerdict(verdict.verdict),
      decision_ref: decisionId,
      advocate: finding.advocate || (advocateCase
        ? {
            position: advocateCase.position,
            argument: advocateCase.argument,
            evidence: [...(advocateCase.evidence || [])],
          }
        : null),
    });
  });

  if (pendingLines.length) {
    appendDecisions(resolvedLedger, pendingLines, { writer: 'agent' });
  }

  const changed = nextFindings.some((finding, index) => JSON.stringify(finding) !== JSON.stringify(findings[index]));
  if (changed) replaceFindings(resolvedRun, nextFindings);

  writeState(resolvedRun, state);

  const outPath = path.join(resolvedRun, ADJUDICATE_FILE);
  const body = verdicts.length
    ? `${verdicts.map((item) => JSON.stringify(item)).join('\n')}\n`
    : '';
  fs.writeFileSync(outPath, body);

  return {
    verdicts,
    skipped,
    held,
    ledgerPath: resolvedLedger,
    adjudicatePath: outPath,
  };
}

function parseAdjudicateArgs(args) {
  const valueFlags = new Set(['run-dir', 'app-dir', 'ledger', 'by-design', 'config', 'dir']);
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

async function resolveAdjudicateInvocation(flags) {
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
  return { runDir, appDir, ledgerPath, byDesignPath };
}

function formatAdjudicateResult(result) {
  const lines = [];
  for (const verdict of result.verdicts) {
    lines.push(`[autoqa] ${verdict.finding_id} ${verdict.verdict} ${verdict.reason} ${verdict.decision_id}`);
  }
  lines.push(`[autoqa] held ${result.held.length}`);
  lines.push(`[autoqa] skipped ${result.skipped.length}`);
  return lines.join('\n');
}

export async function cmdAdjudicate(args = []) {
  const parsed = parseAdjudicateArgs(args);
  if (parsed.flags.help) {
    console.log(ADJUDICATE_HELP);
    return { ok: true };
  }
  if (parsed.positionals.length) {
    throw new Error(`unknown argument "${parsed.positionals[0]}". Try: autoqa adjudicate --help`);
  }
  const resolved = await resolveAdjudicateInvocation(parsed.flags);
  const result = runAdjudicate(resolved);
  if (parsed.flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(formatAdjudicateResult(result));
  return result;
}
