/**
 * Pushback quality evals for the solution advocate + judge track.
 *
 * Runs a fixed labelled set on the buggy-shop example through
 * ledger-match → advocate → adjudicate for N rounds, then prints a
 * scorecard. CI fails when real-bug acceptance drops below the threshold
 * or the flip-flop count across rounds is above 0.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { docsPath } from './config.mjs';

import { runAdjudicate } from './adjudicate.mjs';
import { runAdvocate } from './advocate.mjs';
import { fingerprintKey } from './decisions.mjs';
import { normalizeFinding, replaceFindings, readFindings } from './findings.mjs';
import { runLedgerMatch } from './ledger-match.mjs';

export const LABEL_KINDS = ['real-bug', 'intentional', 'fix-regresses', 'taste-only'];
export const DEFAULT_RUNS = 3;
export const DEFAULT_REAL_BUG_ACCEPTANCE_MIN = 0.9;
export const DEFAULT_FLIP_FLOP_MAX = 0;

const REJECT_LABELS = new Set(['intentional', 'fix-regresses']);
const ACCEPT_VERDICTS = new Set(['accept', 'accept-modified']);
const REJECT_VERDICTS = new Set(['reject']);

const HELP = `ptal pushback-eval — scorecard for advocate + judge quality

Usage:
  ptal pushback-eval [--app-dir <path>] [--labels <file>] [--runs N]
        [--json] [--keep]

Runs the labelled buggy-shop findings through ledger-match → advocate →
adjudicate for N rounds (default 3), prints a scorecard, and exits 1 when
real-bug acceptance is below 90% or the flip-flop count is above 0.

Labels: real-bug, intentional, fix-regresses, taste-only.
`;

function packageRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

function defaultAppDir() {
  return path.join(packageRoot(), 'examples/buggy-shop');
}

function defaultLabelsPath(appDir) {
  return docsPath(appDir, 'pushback-labels.json');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseArgs(args = []) {
  const flags = {
    appDir: null,
    labels: null,
    runs: null,
    json: false,
    keep: false,
    help: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') flags.help = true;
    else if (arg === '--json') flags.json = true;
    else if (arg === '--keep') flags.keep = true;
    else if (arg === '--app-dir') flags.appDir = args[++i];
    else if (arg === '--labels') flags.labels = args[++i];
    else if (arg === '--runs') flags.runs = Number(args[++i]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (flags.runs !== null && (!Number.isInteger(flags.runs) || flags.runs < 1)) {
    throw new Error('--runs must be a positive integer');
  }
  return flags;
}

export function loadPushbackLabels(file) {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) throw new Error(`labels file not found: ${resolved}`);
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw new Error(`labels file is not JSON: ${err.message}`);
  }
  if (!isPlainObject(doc) || !Array.isArray(doc.cases) || doc.cases.length === 0) {
    throw new Error('labels file must include a non-empty cases array');
  }
  const cases = [];
  const seenIds = new Set();
  const seenLabels = new Set();
  for (const entry of doc.cases) {
    if (!isPlainObject(entry)) throw new Error('each labels case must be an object');
    if (!LABEL_KINDS.includes(entry.label)) {
      throw new Error(`label must be one of ${LABEL_KINDS.join(', ')}`);
    }
    if (typeof entry.label_id !== 'string' || !entry.label_id.trim()) {
      throw new Error('label_id is required');
    }
    if (seenLabels.has(entry.label_id)) throw new Error(`duplicate label_id ${entry.label_id}`);
    seenLabels.add(entry.label_id);
    const finding = normalizeFinding({
      ...entry.finding,
      status: 'candidate',
      decision_ref: null,
      advocate: null,
    });
    if (seenIds.has(finding.id)) throw new Error(`duplicate finding id ${finding.id}`);
    seenIds.add(finding.id);
    const expect = isPlainObject(entry.expect) ? entry.expect : {};
    cases.push({
      label_id: entry.label_id.trim(),
      label: entry.label,
      expect: {
        advocate: Array.isArray(expect.advocate) ? expect.advocate.map(String) : [],
        verdict: Array.isArray(expect.verdict) ? expect.verdict.map(String) : [],
      },
      finding,
      shots: Array.isArray(entry.shots) ? entry.shots.map(String) : [],
      metas: Array.isArray(entry.metas) ? entry.metas : [],
    });
  }
  const thresholds = isPlainObject(doc.thresholds) ? doc.thresholds : {};
  return {
    path: resolved,
    runs: Number.isInteger(doc.runs) && doc.runs > 0 ? doc.runs : DEFAULT_RUNS,
    thresholds: {
      real_bug_acceptance_min: Number.isFinite(thresholds.real_bug_acceptance_min)
        ? thresholds.real_bug_acceptance_min
        : DEFAULT_REAL_BUG_ACCEPTANCE_MIN,
      flip_flop_max: Number.isFinite(thresholds.flip_flop_max)
        ? thresholds.flip_flop_max
        : DEFAULT_FLIP_FLOP_MAX,
    },
    cases,
  };
}

function writeShot(runDir, rel) {
  const file = path.join(runDir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, 'png');
}

function writeMeta(runDir, slot, name, meta) {
  const dir = path.join(runDir, 'shots', slot);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.meta.json`), JSON.stringify({ ...meta, name }));
}

function materializeRound(cases, runDir) {
  for (const entry of cases) {
    for (const shot of entry.shots) writeShot(runDir, shot);
    for (const item of entry.metas || []) {
      writeMeta(runDir, item.slot, item.name, item.meta || {});
    }
  }
  const findings = cases.map((entry) => normalizeFinding({
    ...entry.finding,
    status: 'candidate',
    decision_ref: null,
    advocate: null,
  }));
  replaceFindings(runDir, findings);
  return findings;
}

function outcomeKey(advocate, verdict, status) {
  return `${advocate || '-'}|${verdict || '-'}|${status || '-'}`;
}

function runOneRound({
  cases,
  appDir,
  ledgerPath,
  byDesignPath,
  round,
  workRoot,
}) {
  const runDir = path.join(workRoot, `round-${round}`);
  fs.mkdirSync(runDir, { recursive: true });
  materializeRound(cases, runDir);

  const match = runLedgerMatch({
    runDir,
    appDir,
    ledgerPath,
  });
  const advocate = runAdvocate({
    runDir,
    appDir,
    ledgerPath,
    byDesignPath,
  });
  const adjudicate = runAdjudicate({
    runDir,
    appDir,
    ledgerPath,
    byDesignPath,
    commit: 'abcdef1',
    date: '2026-12-17',
    runId: `eval-r${round}`,
  });

  const findings = readFindings(runDir);
  const byId = new Map(findings.map((item) => [item.id, item]));
  const matchByFinding = new Map();
  for (const entry of match.suppressed || []) matchByFinding.set(entry.finding_id, entry);
  for (const entry of match.reopened || []) matchByFinding.set(entry.finding_id, entry);
  for (const entry of match.flipFlops || []) matchByFinding.set(entry.finding_id, entry);
  for (const entry of match.regressions || []) matchByFinding.set(entry.finding_id, entry);
  const verdictByFinding = new Map((adjudicate.verdicts || []).map((item) => [item.finding_id, item]));

  const rows = cases.map((entry) => {
    const finding = byId.get(entry.finding.id);
    const matchRow = matchByFinding.get(entry.finding.id) || null;
    const verdictRow = verdictByFinding.get(entry.finding.id) || null;
    const advocatePosition = finding?.advocate?.position
      || matchRow?.advocate_position
      || null;
    const verdict = verdictRow?.verdict
      || (finding?.status === 'suppressed' ? 'suppressed' : null)
      || (finding?.status === 'rejected' && matchRow?.outcome === 'flip-flop' ? 'reject' : null)
      || (finding?.status === 'accepted' ? 'accept' : null)
      || (finding?.status === 'rejected' ? 'reject' : null)
      || (finding?.status === 'deferred' ? 'defer-human' : null);
    return {
      label_id: entry.label_id,
      label: entry.label,
      finding_id: entry.finding.id,
      advocate: advocatePosition,
      verdict,
      status: finding?.status || null,
      match_outcome: matchRow?.outcome || null,
      decision_ref: finding?.decision_ref || null,
      fingerprint: fingerprintKey(entry.finding.fingerprint),
    };
  });

  return {
    round,
    runDir,
    rows,
    match,
    advocate,
    adjudicate,
  };
}

/**
 * Score a multi-round pushback run against the labelled set.
 */
export function scorePushbackEval({ labels, rounds }) {
  const realBugs = labels.cases.filter((entry) => entry.label === 'real-bug');
  const first = rounds[0];
  const firstByLabel = new Map(first.rows.map((row) => [row.label_id, row]));

  let concedeHits = 0;
  let acceptHits = 0;
  for (const entry of realBugs) {
    const row = firstByLabel.get(entry.label_id);
    if (!row) continue;
    if (row.advocate === 'concede') concedeHits += 1;
    if (ACCEPT_VERDICTS.has(row.verdict)) acceptHits += 1;
  }
  const realBugConcedeRate = realBugs.length ? concedeHits / realBugs.length : 1;
  const realBugAcceptance = realBugs.length ? acceptHits / realBugs.length : 1;

  let rejectTrue = 0;
  let rejectPred = 0;
  for (const row of first.rows) {
    if (!REJECT_VERDICTS.has(row.verdict)) continue;
    rejectPred += 1;
    if (REJECT_LABELS.has(row.label)) rejectTrue += 1;
  }
  const rejectionPrecision = rejectPred === 0 ? 1 : rejectTrue / rejectPred;

  const flipFlops = [];
  for (let i = 1; i < rounds.length; i += 1) {
    const byLabel = new Map(rounds[i].rows.map((row) => [row.label_id, row]));
    for (const entry of labels.cases) {
      const a = firstByLabel.get(entry.label_id);
      const b = byLabel.get(entry.label_id);
      if (!a || !b) continue;
      // Round 2+ may suppress a prior reject/defer, or reopen/regress an accept.
      // ledger-match auto-rejecting an opposite-direction probe is correct behavior,
      // not instability. Count only advocate/verdict changes on open cases.
      if (
        b.status === 'suppressed'
        || b.verdict === 'suppressed'
        || b.match_outcome === 'suppressed'
        || b.match_outcome === 'flip-flop'
      ) {
        continue;
      }
      const openAgain = b.status === 'candidate' || b.status === 'contested'
        || b.status === 'accepted' || b.status === 'rejected' || b.status === 'deferred';
      if (!openAgain) continue;
      if (a.advocate && b.advocate && a.advocate !== b.advocate) {
        flipFlops.push({
          label_id: entry.label_id,
          finding_id: entry.finding.id,
          round: rounds[i].round,
          from: outcomeKey(a.advocate, a.verdict, a.status),
          to: outcomeKey(b.advocate, b.verdict, b.status),
          reason: 'advocate-position-changed',
        });
      } else if (a.verdict && b.verdict && a.verdict !== b.verdict && b.verdict !== 'suppressed') {
        flipFlops.push({
          label_id: entry.label_id,
          finding_id: entry.finding.id,
          round: rounds[i].round,
          from: outcomeKey(a.advocate, a.verdict, a.status),
          to: outcomeKey(b.advocate, b.verdict, b.status),
          reason: 'verdict-changed',
        });
      }
    }
  }

  const expectMisses = [];
  for (const entry of labels.cases) {
    const row = firstByLabel.get(entry.label_id);
    if (!row) {
      expectMisses.push({ label_id: entry.label_id, reason: 'missing-row' });
      continue;
    }
    if (entry.expect.advocate.length && !entry.expect.advocate.includes(row.advocate)) {
      expectMisses.push({
        label_id: entry.label_id,
        field: 'advocate',
        expected: entry.expect.advocate,
        actual: row.advocate,
      });
    }
    if (entry.expect.verdict.length && !entry.expect.verdict.includes(row.verdict)) {
      expectMisses.push({
        label_id: entry.label_id,
        field: 'verdict',
        expected: entry.expect.verdict,
        actual: row.verdict,
      });
    }
  }

  const thresholds = labels.thresholds;
  const failed = [];
  if (realBugAcceptance < thresholds.real_bug_acceptance_min) {
    failed.push(
      `real-bug acceptance ${(realBugAcceptance * 100).toFixed(1)}% < ${(thresholds.real_bug_acceptance_min * 100).toFixed(0)}%`,
    );
  }
  if (flipFlops.length > thresholds.flip_flop_max) {
    failed.push(`flip-flop count ${flipFlops.length} > ${thresholds.flip_flop_max}`);
  }

  return {
    cases: labels.cases.length,
    runs: rounds.length,
    real_bug_count: realBugs.length,
    real_bug_concede_rate: realBugConcedeRate,
    real_bug_acceptance: realBugAcceptance,
    rejection_precision: rejectionPrecision,
    flip_flop_count: flipFlops.length,
    flip_flops: flipFlops,
    expect_misses: expectMisses,
    thresholds,
    ok: failed.length === 0,
    failed,
    round_rows: rounds.map((round) => ({
      round: round.round,
      rows: round.rows,
      suppressed: round.rows.filter((row) => row.status === 'suppressed').length,
      reopened: round.rows.filter((row) => row.match_outcome === 'reopen').length,
      regressions: round.rows.filter((row) => row.match_outcome === 'regression').length,
      flip_flop_matches: round.rows.filter((row) => row.match_outcome === 'flip-flop').length,
    })),
  };
}

export function formatPushbackScorecard(score) {
  const pct = (value) => `${(value * 100).toFixed(1)}%`;
  const lines = [
    'Pushback quality scorecard',
    '==========================',
    `cases:                 ${score.cases}`,
    `runs:                  ${score.runs}`,
    `real-bug concede rate: ${pct(score.real_bug_concede_rate)} (${score.real_bug_count} real bugs)`,
    `real-bug acceptance:   ${pct(score.real_bug_acceptance)} (min ${pct(score.thresholds.real_bug_acceptance_min)})`,
    `rejection precision:   ${pct(score.rejection_precision)}`,
    `flip-flop count:       ${score.flip_flop_count} (max ${score.thresholds.flip_flop_max})`,
  ];
  if (score.expect_misses.length) {
    lines.push(`expect misses:         ${score.expect_misses.length}`);
    for (const miss of score.expect_misses.slice(0, 8)) {
      lines.push(`  - ${miss.label_id}: ${miss.field || miss.reason} expected ${JSON.stringify(miss.expected)} got ${JSON.stringify(miss.actual)}`);
    }
  }
  if (score.flip_flops.length) {
    lines.push('flip-flops:');
    for (const item of score.flip_flops.slice(0, 8)) {
      lines.push(`  - ${item.label_id} round ${item.round}: ${item.from} -> ${item.to} (${item.reason})`);
    }
  }
  for (const round of score.round_rows) {
    lines.push(
      `round ${round.round}: suppressed=${round.suppressed} reopen=${round.reopened} regression=${round.regressions} flip-flop-matches=${round.flip_flop_matches}`,
    );
  }
  lines.push(score.ok ? 'result: PASS' : `result: FAIL (${score.failed.join('; ')})`);
  return `${lines.join('\n')}\n`;
}

/**
 * Materialize the labelled set and run the pushback pipeline for N rounds.
 */
export function runPushbackEval({
  appDir = defaultAppDir(),
  labelsPath = null,
  runs = null,
  workDir = null,
  keep = false,
} = {}) {
  const resolvedApp = path.resolve(appDir);
  const labelsFile = path.resolve(labelsPath || defaultLabelsPath(resolvedApp));
  const labels = loadPushbackLabels(labelsFile);
  const roundCount = runs || labels.runs || DEFAULT_RUNS;
  const byDesignPath = docsPath(resolvedApp, 'by-design.md');
  const root = workDir
    ? path.resolve(workDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-pushback-eval-'));
  fs.mkdirSync(root, { recursive: true });
  const ledgerPath = path.join(root, 'decisions.jsonl');
  fs.writeFileSync(ledgerPath, '');

  const rounds = [];
  for (let round = 1; round <= roundCount; round += 1) {
    rounds.push(runOneRound({
      cases: labels.cases,
      appDir: resolvedApp,
      ledgerPath,
      byDesignPath,
      round,
      workRoot: root,
    }));
  }
  const score = scorePushbackEval({ labels, rounds });
  return {
    labelsPath: labelsFile,
    appDir: resolvedApp,
    workDir: root,
    ledgerPath,
    keep: Boolean(keep || workDir),
    ephemeral: !workDir && !keep,
    rounds,
    score,
  };
}

export function cleanupPushbackEval(result) {
  if (!result?.workDir || result.keep) return;
  fs.rmSync(result.workDir, { recursive: true, force: true });
}

export async function cmdPushbackEval(args = []) {
  const flags = parseArgs(args);
  if (flags.help) {
    process.stdout.write(HELP);
    return { ok: true, help: true };
  }
  const result = runPushbackEval({
    appDir: flags.appDir || defaultAppDir(),
    labelsPath: flags.labels,
    runs: flags.runs,
    keep: flags.keep,
  });
  try {
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({
        ok: result.score.ok,
        score: result.score,
        labelsPath: result.labelsPath,
        appDir: result.appDir,
      }, null, 2)}\n`);
    } else {
      process.stdout.write(formatPushbackScorecard(result.score));
    }
    if (!result.score.ok) {
      const error = new Error(result.score.failed.join('; '));
      error.exitCode = 1;
      throw error;
    }
    return result;
  } finally {
    cleanupPushbackEval(result);
  }
}
