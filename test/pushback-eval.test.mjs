import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_FLIP_FLOP_MAX,
  DEFAULT_REAL_BUG_ACCEPTANCE_MIN,
  DEFAULT_RUNS,
  LABEL_KINDS,
  cleanupPushbackEval,
  formatPushbackScorecard,
  loadPushbackLabels,
  runPushbackEval,
  scorePushbackEval,
} from '../src/pushback-eval.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(repoRoot, 'examples/buggy-shop');
const labelsPath = path.join(appDir, '.autoqa/pushback-labels.json');
const cli = path.join(repoRoot, 'bin/autoqa.mjs');

test('pushback labels cover real bugs, intentional, fix-regresses, and taste-only', () => {
  const labels = loadPushbackLabels(labelsPath);
  const kinds = new Set(labels.cases.map((entry) => entry.label));
  for (const kind of LABEL_KINDS) assert.equal(kinds.has(kind), true, kind);
  assert.ok(labels.cases.filter((entry) => entry.label === 'real-bug').length >= 3);
  assert.equal(labels.runs, DEFAULT_RUNS);
  assert.equal(labels.thresholds.real_bug_acceptance_min, DEFAULT_REAL_BUG_ACCEPTANCE_MIN);
  assert.equal(labels.thresholds.flip_flop_max, DEFAULT_FLIP_FLOP_MAX);
  assert.equal(JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).exports['./pushback-eval'], './src/pushback-eval.mjs');
});

test('pushback eval scorecard passes thresholds and stays stable over 3 runs', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-pushback-test-'));
  try {
    const result = runPushbackEval({
      appDir,
      labelsPath,
      runs: 3,
      workDir,
    });
    const { score } = result;
    assert.equal(score.runs, 3);
    assert.ok(score.real_bug_concede_rate >= 0.9, `concede rate ${score.real_bug_concede_rate}`);
    assert.ok(score.real_bug_acceptance >= 0.9, `acceptance ${score.real_bug_acceptance}`);
    assert.ok(score.rejection_precision >= 0.9, `precision ${score.rejection_precision}`);
    assert.equal(score.flip_flop_count, 0, JSON.stringify(score.flip_flops, null, 2));
    assert.deepEqual(score.expect_misses, []);
    assert.equal(score.ok, true);

    const round1 = score.round_rows[0];
    assert.equal(round1.suppressed, 0);
    // Reject / defer lines stay suppressed. Accepted real bugs reopen or
    // regress (issue #39) and are argued again with a stable verdict.
    for (const later of score.round_rows.slice(1)) {
      assert.ok(later.suppressed >= 3, `round ${later.round} suppressed ${later.suppressed}`);
      assert.ok(
        later.reopened + later.regressions >= 3,
        `round ${later.round} should reopen or regress accepted bugs`,
      );
      assert.equal(later.flip_flop_matches, 0);
    }

    const card = formatPushbackScorecard(score);
    assert.match(card, /Pushback quality scorecard/);
    assert.match(card, /real-bug acceptance/);
    assert.match(card, /flip-flop count:\s+0/);
    assert.match(card, /result: PASS/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('scorecard fails when real-bug acceptance or flip-flops breach thresholds', () => {
  const labels = loadPushbackLabels(labelsPath);
  const fakeRound = (round, mutate) => ({
    round,
    rows: labels.cases.map((entry) => {
      const row = {
        label_id: entry.label_id,
        label: entry.label,
        finding_id: entry.finding.id,
        advocate: entry.expect.advocate[0] || 'concede',
        verdict: entry.expect.verdict[0] || 'accept',
        status: entry.expect.verdict[0] === 'reject'
          ? 'rejected'
          : entry.expect.verdict[0] === 'defer-human'
            ? 'deferred'
            : 'accepted',
        match_outcome: null,
        decision_ref: null,
        fingerprint: 'x',
      };
      return mutate ? mutate(row, round) : row;
    }),
  });

  const lowAccept = scorePushbackEval({
    labels,
    rounds: [fakeRound(1, (row) => {
      if (row.label === 'real-bug') return { ...row, advocate: 'intentional', verdict: 'reject', status: 'rejected' };
      return row;
    })],
  });
  assert.equal(lowAccept.ok, false);
  assert.ok(lowAccept.real_bug_acceptance < 0.9);
  assert.match(lowAccept.failed.join(' '), /real-bug acceptance/);

  const flipped = scorePushbackEval({
    labels,
    rounds: [
      fakeRound(1),
      fakeRound(2, (row) => {
        if (row.label_id !== 'stale-count') {
          return { ...row, status: 'suppressed', verdict: 'suppressed', match_outcome: 'suppressed' };
        }
        return {
          ...row,
          advocate: 'intentional',
          verdict: 'reject',
          status: 'rejected',
          match_outcome: null,
        };
      }),
    ],
  });
  assert.equal(flipped.ok, false);
  assert.ok(flipped.flip_flop_count > 0);
  assert.match(flipped.failed.join(' '), /flip-flop/);
});

test('CLI pushback-eval prints a scorecard and documents the command', () => {
  const help = spawnSync(process.execPath, [cli, 'pushback-eval', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /scorecard/i);
  assert.match(help.stdout, /real-bug/);

  const rootHelp = spawnSync(process.execPath, [cli, 'help'], { encoding: 'utf8' });
  assert.equal(rootHelp.status, 0);
  assert.match(rootHelp.stdout, /pushback-eval/);

  const run = spawnSync(process.execPath, [cli, 'pushback-eval', '--app-dir', appDir, '--runs', '3'], {
    encoding: 'utf8',
    cwd: repoRoot,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.match(run.stdout, /result: PASS/);
  assert.match(run.stdout, /flip-flop count:\s+0/);

  const cliDoc = fs.readFileSync(path.join(repoRoot, 'docs/cli.md'), 'utf8');
  assert.match(cliDoc, /autoqa pushback-eval/);
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/SKILL.md'), 'utf8');
  assert.match(skill, /pushback-eval/);
});

test('cleanup removes ephemeral workdirs', () => {
  const result = runPushbackEval({ appDir, labelsPath, runs: 1, keep: false });
  assert.equal(fs.existsSync(result.workDir), true);
  assert.equal(result.score.ok, true);
  cleanupPushbackEval({ ...result, keep: false, ephemeral: true });
  assert.equal(fs.existsSync(result.workDir), false);
});
