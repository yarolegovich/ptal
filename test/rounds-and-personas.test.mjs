import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assignBehavioralPersonas, eligiblePersonas } from '../src/personas.mjs';
import { appendRoundRecord, buildRoundPlan, parseRoundsFile, scaffoldRounds } from '../src/rounds.mjs';

test('eligiblePersonas filters web-only personas out for api and cli targets', () => {
  assert.ok(eligiblePersonas('web').some((p) => p.id === 'keyboard-a11y'));
  assert.equal(eligiblePersonas('api').some((p) => p.id === 'keyboard-a11y'), false);
  assert.equal(eligiblePersonas('cli').some((p) => p.id === 'keyboard-a11y'), false);
});

test('assignBehavioralPersonas rotates personas across rounds without immediate repeats', () => {
  const slots = [{ id: 'slot-a' }, { id: 'slot-b' }, { id: 'slot-c' }];
  const r1 = assignBehavioralPersonas(slots, { kind: 'api', recentRounds: [] });
  const ids1 = Object.values(r1.assignments).map((p) => p.id);
  assert.equal(new Set(ids1).size, 3, 'distinct personas within one round');

  const r2 = assignBehavioralPersonas(slots, {
    kind: 'api',
    recentRounds: [{ personasMap: { 'slot-a': r1.assignments['slot-a'].id, 'slot-b': r1.assignments['slot-b'].id, 'slot-c': r1.assignments['slot-c'].id } }],
  });
  for (const s of slots) {
    assert.notEqual(
      r2.assignments[s.id].id,
      r1.assignments[s.id].id,
      `${s.id} should rotate to a new behavioral persona`,
    );
  }
});

test('rounds.md scaffolds, appends, parses, and builds git-diff wildcard context', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-rounds-test-'));
  try {
    // Initialize tiny git repo with two commits
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'v1\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'initial commit'], { cwd: dir });
    const firstSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

    const { file, created } = scaffoldRounds(dir);
    assert.equal(created, true);
    appendRoundRecord(file, {
      date: '2026-12-18',
      commit: firstSha,
      kind: 'cli',
      slots: ['cli-a', 'cli-b'],
      personas: 'cli-a=newcomer, cli-b=impatient',
      novelty: 'fault-seed=101; wildcard',
      findings: '2 (P0:0 P1:1 P2:1)',
      rechecks: '1 open',
      notes: 'covered auth',
    });

    const parsed = parseRoundsFile(file);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].commit, firstSha);
    assert.equal(parsed[0].personasMap['cli-a'], 'newcomer');

    // Add second commit
    fs.writeFileSync(path.join(dir, 'b.txt'), 'v2\n');
    execFileSync('git', ['add', 'b.txt'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'add payments command'], { cwd: dir });

    const runDir = path.join(dir, 'run-2');
    const plan = buildRoundPlan({
      config: { baseDir: dir, target: { kind: 'cli' }, rounds: { file, wildcard: true, personas: true } },
      slots: [{ id: 'cli-a' }, { id: 'cli-b' }],
      runDir,
      faultSeed: 202,
    });

    assert.equal(plan.roundNumber, 2);
    assert.equal(plan.git.sinceCommit, firstSha);
    assert.ok(plan.git.commits.some((c) => c.includes('add payments command')));
    assert.ok(plan.git.changedFiles.includes('b.txt'));
    assert.notEqual(plan.personas['cli-a'].id, 'newcomer');
    assert.notEqual(plan.personas['cli-b'].id, 'impatient');

    const wildcardMd = fs.readFileSync(path.join(runDir, 'wildcard-context.md'), 'utf8');
    assert.match(wildcardMd, /add payments command/);
    assert.match(wildcardMd, /b\.txt/);
    assert.ok(fs.existsSync(path.join(runDir, 'round-plan.json')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
