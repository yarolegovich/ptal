import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ADVOCATE_POSITIONS,
  BY_DESIGN_REPEAT,
  DecisionValidationError,
  appendDecision,
  computeFingerprint,
  currentDecisions,
  decisionHistory,
  exportDecisionsMarkdown,
  fingerprintKey,
  isFinalDecision,
  normalizeDecision,
  readDecisions,
  scaffoldLedger,
  suggestByDesign,
} from '../src/decisions.mjs';
import { cmdInit } from '../src/harness.mjs';
import { DECISION_FIELDS, VERDICTS } from '../src/workflow.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(repoRoot, 'bin/autoqa.mjs');
const reviewPath = path.join(repoRoot, 'examples/buggy-shop/.autoqa/review.json');

const FINGERPRINT = {
  kind: 'design',
  screen: '/settings',
  component: 'button.delete-account',
  lens: 'ergonomics',
  claim: 'destructive CTA too close to primary',
  direction: 'increase-separation',
};

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-decisions-'));
}

function ledgerIn(dir) {
  return path.join(dir, '.autoqa', 'decisions.jsonl');
}

function decision(overrides = {}) {
  return {
    id: 'D-0001',
    fingerprint: { ...FINGERPRINT },
    verdict: 'reject',
    reason: 'fix-regresses',
    rationale: 'The cited counter-case shows the proposed move hides the primary action on a narrow viewport.',
    evidence: ['shots/user-primary/01-settings.png'],
    advocate_position: 'fix-regresses',
    decided_by: 'judge',
    run_id: 'run-fixture',
    commit: 'abc123',
    code_refs: ['app/settings.tsx:88'],
    reopen_if: ['code_refs_changed'],
    date: '2026-12-17',
    ...overrides,
  };
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [binPath, ...args], {
    encoding: 'utf8',
    cwd: options.cwd ?? repoRoot,
    input: options.input,
  });
}

function schemaExamples(rel) {
  const doc = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
  return [...doc.matchAll(/```json\n([\s\S]*?)```/g)]
    .map((match) => match[1])
    .filter((block) => block.includes('"fingerprint"'))
    .map((block) => JSON.parse(block));
}

test('published decision examples match the validator', () => {
  const doc = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/decisions-schema.md'), 'utf8');
  const contract = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/artifact-contract.md'), 'utf8');
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/SKILL.md'), 'utf8');
  const cli = fs.readFileSync(path.join(repoRoot, 'docs/cli.md'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

  assert.equal(pkg.exports['./decisions'], './src/decisions.mjs');
  assert.equal(BY_DESIGN_REPEAT, 3);
  assert.deepEqual(VERDICTS, ['accept', 'accept-modified', 'reject', 'defer-human', 'needs-evidence']);
  for (const position of ADVOCATE_POSITIONS) assert.match(doc, new RegExp(position.replace('-', '\\-')));
  for (const field of [...DECISION_FIELDS, 'finding_id', 'action']) assert.match(doc, new RegExp(`\`${field}\``));
  assert.match(doc, /computeFingerprint/);
  assert.match(doc, /by-design\.md/);
  assert.match(contract, /decisions-schema\.md/);
  assert.match(contract, /computeFingerprint/);
  assert.match(skill, /autoqa decisions override/);
  assert.match(skill, /autoqa decisions show/);
  assert.match(skill, /decisions-schema\.md/);
  assert.match(cli, /autoqa decisions/);
  assert.match(cli, /--reason/);

  const examples = schemaExamples('skills/autoqa/references/decisions-schema.md');
  for (const example of examples) assert.deepEqual(normalizeDecision(example), example);
  const judgeLine = examples.find((entry) => entry.decided_by === 'judge');
  const overrideLine = examples.find((entry) => entry.action === 'override');
  const reopenLine = examples.find((entry) => entry.action === 'reopen');
  const filterLine = examples.find((entry) => entry.decided_by === 'filter');
  assert.deepEqual(Object.keys(judgeLine), DECISION_FIELDS);
  assert.equal(overrideLine.action, 'override');
  assert.equal(overrideLine.decided_by, 'human:yarolegovich');
  assert.equal(isFinalDecision(overrideLine), true);
  assert.equal(reopenLine.action, 'reopen');
  assert.equal(isFinalDecision(reopenLine), false);
  assert.equal(filterLine.decided_by, 'filter');
  assert.equal(filterLine.reason, 'by-design');
  assert.equal(isFinalDecision(filterLine), false);

  const [contractLine] = schemaExamples('skills/autoqa/references/artifact-contract.md');
  assert.deepEqual(Object.keys(contractLine).sort(), [...DECISION_FIELDS].sort());
  assert.deepEqual(normalizeDecision(contractLine), contractLine);
});

test('the example app yields the same fingerprint on two runs', () => {
  const spec = JSON.parse(fs.readFileSync(reviewPath, 'utf8'));
  const items = [...spec.accept, ...spec.reject];
  assert.equal(items.length, 6);
  for (const item of items) {
    const first = computeFingerprint(item);
    const second = computeFingerprint({
      id: `F-${item.id}`,
      run_id: 'run-b',
      evidence: ['shots/run-b.png'],
      fingerprint: {
        direction: item.direction,
        claim: item.claim,
        lens: item.lens,
        component: item.component,
        screen: item.screen,
        kind: item.kind,
      },
    });
    assert.deepEqual(first, second);
    assert.equal(fingerprintKey(first), fingerprintKey(second));
    assert.deepEqual(Object.keys(first), ['kind', 'screen', 'component', 'lens', 'claim', 'direction']);
  }

  const stale = items.find((item) => item.id === 'stale-count');
  const opposite = computeFingerprint({ ...stale, direction: 'hide-server-count' });
  assert.notEqual(fingerprintKey(computeFingerprint(stale)), fingerprintKey(opposite));
  assert.equal(computeFingerprint(stale).screen, '/');
  assert.notEqual(computeFingerprint(stale).screen, computeFingerprint(items.find((item) => item.id === 'lift-cta')).screen);
});

test('invalid decisions are rejected and the ledger is left unchanged', () => {
  const dir = tempDir();
  const file = ledgerIn(dir);
  try {
    const stored = appendDecision(file, decision());
    assert.deepEqual(Object.keys(stored), DECISION_FIELDS);
    assert.equal(isFinalDecision(stored), false);
    const before = fs.readFileSync(file, 'utf8');

    const rejected = [
      decision({ id: 'D-1' }),
      decision({ id: 'D-0002', verdict: 'wontfix' }),
      decision({ id: 'D-0002', decided_by: 'orchestrator' }),
      decision({ id: 'D-0002', advocate_position: 'maybe' }),
      decision({ id: 'D-0002', evidence: [] }),
      decision({ id: 'D-0002', date: '2026-13-40' }),
      decision({ id: 'D-0002', commit: 'not a sha' }),
      decision({ id: 'D-0002', reopen_if: ['whenever'] }),
      decision({ id: 'D-0002', fingerprint: { ...FINGERPRINT, direction: 'closer together' } }),
      decision({ id: 'D-0002', extra: true }),
      '{not json',
    ];
    for (const input of rejected) {
      assert.throws(() => appendDecision(file, input), DecisionValidationError);
    }
    assert.throws(
      () => appendDecision(file, decision({ id: 'D-0002', decided_by: 'human:yarolegovich' })),
      /agent writes cannot set decided_by human:/,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(readDecisions(file).length, 1);

    fs.writeFileSync(file, `${before}{`);
    const corrupt = fs.readFileSync(file, 'utf8');
    assert.throws(() => appendDecision(file, decision({ id: 'D-0002' })), /is not JSON/);
    assert.equal(fs.readFileSync(file, 'utf8'), corrupt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('override appends a final human line and show keeps the history', () => {
  const dir = tempDir();
  const file = ledgerIn(dir);
  try {
    appendDecision(file, decision());
    const firstLine = fs.readFileSync(file, 'utf8');
    const result = runCli([
      'decisions', 'override', 'D-0001', 'reject',
      '--reason', 'product-call',
      '--by', 'yarolegovich',
      '--date', '2026-12-17',
      '--commit', 'abc123',
      '--ledger', file,
    ]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /D-0001/);
    assert.match(result.stdout, /final/);
    assert.match(result.stdout, /human:yarolegovich/);

    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.startsWith(firstLine), true);
    const lines = text.trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).decided_by, 'judge');
    const override = JSON.parse(lines[1]);
    assert.equal(override.action, 'override');
    assert.equal(override.id, 'D-0001');
    assert.deepEqual(override.fingerprint, FINGERPRINT);
    assert.equal(isFinalDecision(override), true);

    const beforeAgent = text;
    assert.throws(
      () => appendDecision(file, decision({ verdict: 'accept', reason: 'reproduced', rationale: 'Seen again.' })),
      /final/,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), beforeAgent);

    const show = runCli(['decisions', 'show', 'D-0001', '--ledger', file]);
    assert.equal(show.status, 0, show.stderr);
    assert.match(show.stdout, /history \(2\)/);
    assert.match(show.stdout, /1\. decide/);
    assert.match(show.stdout, /2\. override/);
    assert.match(show.stdout, /judge/);
    assert.match(show.stdout, /human:yarolegovich/);
    assert.match(show.stdout, /final/);

    const listed = runCli(['decisions', 'list', '--ledger', file, '--json']);
    assert.equal(listed.status, 0, listed.stderr);
    const body = JSON.parse(listed.stdout);
    assert.equal(body.current.length, 1);
    assert.equal(body.current[0].final, true);
    assert.equal(body.current[0].decision.decided_by, 'human:yarolegovich');
    assert.equal(body.current[0].decision.verdict, 'reject');
    assert.deepEqual(decisionHistory(readDecisions(file), 'D-0001').map((entry) => entry.decided_by), [
      'judge',
      'human:yarolegovich',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reopen is not final and lets the same id take a new judge line', () => {
  const dir = tempDir();
  const file = ledgerIn(dir);
  try {
    appendDecision(file, decision());
    const opened = runCli([
      'decisions', 'reopen', 'D-0001',
      '--by', 'yarolegovich',
      '--date', '2026-12-17',
      '--commit', 'abc123',
      '--ledger', file,
    ]);
    assert.equal(opened.status, 0, opened.stderr);
    assert.match(opened.stdout, /reopened/);
    const current = currentDecisions(readDecisions(file))[0];
    assert.equal(current.action, 'reopen');
    assert.equal(isFinalDecision(current), false);

    const again = appendDecision(file, decision({
      verdict: 'accept',
      reason: 'reproduced',
      rationale: 'The cited code changed and the bug is back.',
    }));
    assert.equal(again.id, 'D-0001');
    assert.equal(again.verdict, 'accept');
    assert.equal(decisionHistory(readDecisions(file), 'D-0001').length, 3);
    assert.throws(() => appendDecision(file, decision({
      verdict: 'reject',
      reason: 'intentional',
      rationale: 'A second judge line without a reopen.',
    })), /settled/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a judge may finalize a needs-evidence line once but not write a second one', () => {
  const dir = tempDir();
  const file = ledgerIn(dir);
  try {
    appendDecision(file, decision({
      verdict: 'needs-evidence',
      reason: 'needs-evidence',
      rationale: 'One targeted retest is required.',
      advocate_position: 'concede',
    }));
    const final = appendDecision(file, decision({
      verdict: 'defer-human',
      reason: 'retest-cap',
      rationale: 'The single retest ran and nothing checkable remains.',
      advocate_position: 'concede',
    }));
    assert.equal(final.verdict, 'defer-human');
    assert.throws(
      () => appendDecision(file, decision({
        verdict: 'needs-evidence',
        reason: 'needs-evidence',
        rationale: 'A second needs-evidence is not allowed.',
        advocate_position: 'concede',
      })),
      /settled/,
    );
    assert.throws(
      () => appendDecision(file, decision({
        verdict: 'accept',
        reason: 'reproduced',
        rationale: 'A second final judge line without a reopen.',
        advocate_position: 'concede',
      })),
      /settled/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a rejection reason repeated three times is suggested as a by-design line', () => {
  const kept = tempDir();
  const keptFile = ledgerIn(kept);
  const keptByDesign = path.join(kept, '.autoqa', 'by-design.md');
  try {
    fs.mkdirSync(path.dirname(keptByDesign), { recursive: true });
    fs.writeFileSync(keptByDesign, '# Intentional\n\n- Guest prices stay in USD.\n');
    const original = fs.readFileSync(keptByDesign, 'utf8');
    const claims = ['guest prices stay in USD', 'no tax line on the receipt', 'locale switcher is account-only'];
    claims.forEach((claim, index) => {
      appendDecision(keptFile, decision({
        id: `D-000${index + 1}`,
        reason: 'intentional',
        rationale: `${claim} is intentional.`,
        fingerprint: { ...FINGERPRINT, screen: `/price-${index + 1}`, claim, component: `price-${index + 1}` },
      }));
    });
    const suggestions = suggestByDesign(readDecisions(keptFile));
    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0].count, 3);
    assert.match(suggestions[0].line, /^- intentional: /);
    assert.match(suggestions[0].line, /D-0001/);
    assert.match(suggestions[0].line, /D-0003/);

    const listed = runCli(['decisions', 'list', '--ledger', keptFile]);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /Suggested by-design\.md lines/);
    assert.match(listed.stdout, /guest prices stay in USD \(D-0001\)/);
    assert.equal(fs.readFileSync(keptByDesign, 'utf8'), original);

    const exported = runCli(['decisions', 'export', '--ledger', keptFile]);
    assert.equal(exported.status, 0, exported.stderr);
    assert.match(exported.stdout, /# Decision ledger/);
    assert.match(exported.stdout, /## Suggested by-design\.md lines/);
    assert.match(exported.stdout, /locale switcher is account-only \(D-0003\)/);
    assert.equal(exportDecisionsMarkdown(readDecisions(keptFile)).includes('Suggested by-design.md lines'), true);

    const reopened = runCli([
      'decisions', 'reopen', 'D-0003',
      '--by', 'yarolegovich',
      '--date', '2026-12-17',
      '--commit', 'abc123',
      '--ledger', keptFile,
    ]);
    assert.equal(reopened.status, 0, reopened.stderr);
    assert.equal(suggestByDesign(readDecisions(keptFile)).length, 0);
    const after = runCli(['decisions', 'list', '--ledger', keptFile]);
    assert.doesNotMatch(after.stdout, /Suggested by-design\.md lines/);
    assert.equal(fs.readFileSync(keptByDesign, 'utf8'), original);
  } finally {
    fs.rmSync(kept, { recursive: true, force: true });
  }
});

test('init scaffolds an empty ledger and does not overwrite it', async () => {
  const dir = tempDir();
  try {
    const first = scaffoldLedger(dir);
    assert.equal(first.created, true);
    assert.equal(fs.readFileSync(first.file, 'utf8'), '');
    assert.deepEqual(readDecisions(first.file), []);
    fs.writeFileSync(first.file, 'keep-me\n');

    await cmdInit(['--dir', dir, '--force']);
    assert.equal(fs.readFileSync(first.file, 'utf8'), 'keep-me\n');
    const config = fs.readFileSync(path.join(dir, 'autoqa.config.mjs'), 'utf8');
    assert.match(config, /byDesign/);

    const other = tempDir();
    const init = runCli(['decisions', 'init', '--dir', other]);
    assert.equal(init.status, 0, init.stderr);
    const created = ledgerIn(other);
    assert.equal(fs.readFileSync(created, 'utf8'), '');
    fs.writeFileSync(created, `${JSON.stringify(decision())}\n`);
    const again = runCli(['decisions', 'init', '--dir', other]);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /ledger exists/);
    assert.equal(readDecisions(created).length, 1);
    fs.rmSync(other, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('decisions CLI rejects an invalid override without writing', () => {
  const dir = tempDir();
  const file = ledgerIn(dir);
  try {
    appendDecision(file, decision());
    const before = fs.readFileSync(file, 'utf8');
    const bad = runCli([
      'decisions', 'override', 'D-0001', 'wontfix',
      '--reason', 'no',
      '--by', 'yarolegovich',
      '--ledger', file,
    ]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /verdict must be one of/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);

    const prose = runCli(['decisions', 'override', 'D-0001', 'reject', 'because I said so', '--ledger', file]);
    assert.equal(prose.status, 1);
    assert.match(prose.stderr, /--reason/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);

    const help = runCli(['decisions', '--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /decisions override <id> <verdict> --reason/);
    assert.match(help.stdout, /decisions show <id>/);
    const top = runCli(['help']);
    assert.match(top.stdout, /decisions override/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
