import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ADJUDICATE_FILE,
  AdjudicateValidationError,
  JUDGE_VERDICT_FIELDS,
  RATIONALE_SENTENCE_LIMIT,
  REASON_CODES,
  VERDICTS,
  applyAdjudicationRubric,
  filterVerifiableEvidence,
  normalizeJudgeVerdict,
  runAdjudicate,
} from '../src/adjudicate.mjs';
import { runAdvocate } from '../src/advocate.mjs';
import {
  appendDecision,
  normalizeDecision,
  readDecisions,
} from '../src/decisions.mjs';
import { readFindings, replaceFindings } from '../src/findings.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(repoRoot, 'examples/buggy-shop');
const byDesignPath = path.join(appDir, '.autoqa/by-design.md');
const cli = path.join(repoRoot, 'bin/autoqa.mjs');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-adjudicate-'));
}

function finding(overrides = {}) {
  const category = overrides.category || 'design';
  const out = {
    id: overrides.id || 'F-0001',
    slot: 'user-primary',
    scenario: overrides.scenario || 'catalog',
    step: overrides.step || 'review',
    category,
    severity: overrides.severity || 'P1',
    observed: overrides.observed || 'The screen shows the current behavior.',
    expected: overrides.expected || 'The screen should follow the suggestion.',
    why_it_matters: overrides.why_it_matters || 'A shopper can take the wrong action.',
    suggested_fix: overrides.suggested_fix || 'Change the control.',
    risk: overrides.risk || 'The change can crowd a neighbor.',
    evidence: overrides.evidence || {
      screenshots: ['shots/user-primary/01-catalog.png'],
      netlog_ids: [],
      log_refs: [],
    },
    fingerprint: {
      kind: category,
      screen: overrides.screen || '/',
      component: overrides.component || '#catalog',
      lens: overrides.lens || 'layout',
      claim: overrides.claim || 'the screen needs a change',
      direction: overrides.direction || 'keep-current',
    },
    status: overrides.status || 'contested',
    decision_ref: overrides.decision_ref === undefined ? null : overrides.decision_ref,
    advocate: overrides.advocate === undefined
      ? {
          position: 'concede',
          argument: 'Nothing defends the current behavior.',
          evidence: ['shots/user-primary/01-catalog.png'],
        }
      : overrides.advocate,
  };
  if (overrides.defaultVerdict !== undefined) out.defaultVerdict = overrides.defaultVerdict;
  if (overrides.radical !== undefined) out.radical = overrides.radical;
  if (overrides.tier !== undefined) out.tier = overrides.tier;
  return out;
}

function writeShot(runDir, rel) {
  const file = path.join(runDir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'png');
}

function writeMeta(runDir, slot, name, meta) {
  const dir = path.join(runDir, 'shots', slot);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.meta.json`), JSON.stringify({ ...meta, name }));
}

function exampleFixture() {
  const dir = tempDir();
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir);
  const ledgerPath = path.join(dir, 'decisions.jsonl');
  fs.writeFileSync(ledgerPath, '');
  replaceFindings(runDir, [
    finding({
      id: 'F-0001',
      category: 'correctness',
      severity: 'P0',
      step: 'add-to-cart',
      component: '#cart-line',
      lens: 'correctness',
      claim: 'cart count stays 0 after a successful add',
      direction: 'show-server-count',
      observed: 'Cart count stays 0 after POST /api/cart returns 200.',
      expected: 'The cart count shows the server count.',
      why_it_matters: 'The shopper thinks the add failed.',
      suggested_fix: 'Render data.count from the cart response.',
      risk: 'A stale client count could flash before the response.',
      evidence: {
        screenshots: ['shots/user-primary/02-stale-count.png'],
        netlog_ids: ['#1'],
        log_refs: [],
      },
      advocate: null,
      status: 'candidate',
    }),
    finding({
      id: 'F-0002',
      severity: 'P1',
      step: 'price',
      component: '.price',
      lens: 'product',
      claim: 'guest prices have no currency switcher',
      direction: 'add-currency-switcher',
      observed: 'Guest prices render as USD with no switcher.',
      expected: 'A guest can switch the displayed currency.',
      why_it_matters: 'A shopper may want a local currency.',
      suggested_fix: 'Add a currency switcher for guest prices.',
      risk: 'A guest could see a different amount than the one quoted.',
      advocate: null,
      status: 'candidate',
    }),
    finding({
      id: 'F-0003',
      severity: 'P2',
      step: 'place-order',
      screen: '/?fix=lift-cta',
      component: '#place-order',
      claim: 'lift Place order above the tab bar',
      direction: 'lift-above-tab-bar',
      observed: 'Place order sits under the tab bar until the lift fix is applied.',
      expected: 'Place order should clear the tab bar.',
      why_it_matters: 'The shopper cannot tap Place order.',
      suggested_fix: 'Lift Place order above the tab bar.',
      risk: 'The sheet can overflow a narrow viewport.',
      advocate: null,
      status: 'candidate',
    }),
  ]);
  writeShot(runDir, 'shots/user-primary/02-stale-count.png');
  writeShot(runDir, 'shots/user-primary/01-catalog.png');
  writeShot(runDir, 'shots/iphone-se/06-fix-iphone-se.png');
  writeMeta(runDir, 'iphone-se', '05-baseline-iphone-se', {
    route: '/',
    viewport: { name: 'iphone-se', width: 375, height: 667 },
    layoutAudit: [{ rule: 'fixed-bar-occlusion', element: 'Place order' }],
  });
  writeMeta(runDir, 'iphone-se', '06-fix-iphone-se', {
    route: '/?fix=lift-cta',
    viewport: { name: 'iphone-se', width: 375, height: 667 },
    layoutAudit: [{ rule: 'horizontal-overflow', element: 'main' }],
  });
  writeMeta(runDir, 'iphone-15', '03-fix-iphone-15', {
    route: '/?fix=lift-cta',
    viewport: { name: 'iphone-15', width: 390, height: 844 },
    layoutAudit: [{ rule: 'mid-word-wrap', element: 'BESTSELLER' }],
  });
  writeMeta(runDir, 'iphone-15', '01-baseline-iphone-15', {
    route: '/',
    viewport: { name: 'iphone-15', width: 390, height: 844 },
    layoutAudit: [{ rule: 'mid-word-wrap', element: 'BESTSELLER' }],
  });
  return { dir, runDir, ledgerPath };
}

function validVerdict(overrides = {}) {
  return {
    finding_id: 'F-0001',
    verdict: 'accept',
    reason: 'reproduced',
    rationale: 'The screenshot reproduces the bug. The advocate conceded. Rubric rule 3 accepts it.',
    evidence: ['shots/user-primary/02-stale-count.png'],
    advocate_position: 'concede',
    ...overrides,
  };
}

function schemaExamples() {
  const doc = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/adjudicate.md'), 'utf8');
  return [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => JSON.parse(match[1]));
}

test('adjudicate reference documents the rubric, caps, and example verdicts', () => {
  const doc = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/adjudicate.md'), 'utf8');
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/SKILL.md'), 'utf8');
  const cliDoc = fs.readFileSync(path.join(repoRoot, 'docs/cli.md'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

  assert.equal(pkg.exports['./adjudicate'], './src/adjudicate.mjs');
  assert.deepEqual(VERDICTS, ['accept', 'accept-modified', 'reject', 'defer-human', 'needs-evidence']);
  for (const verdict of VERDICTS) assert.match(doc, new RegExp(`\`${verdict}\``));
  assert.match(doc, /Unverifiable evidence/i);
  assert.match(doc, /Human decisions win/i);
  assert.match(doc, /Reproduced P0\/P1 correctness/i);
  assert.match(doc, /Counter-case/i);
  assert.match(doc, /Intentional/i);
  assert.match(doc, /Taste or brand/i);
  assert.match(doc, /at most one reviewer rebuttal/i);
  assert.match(doc, /needs-evidence/i);
  assert.match(doc, /three sentences or fewer/i);
  assert.match(skill, /autoqa adjudicate/);
  assert.match(skill, /adjudicate\.md/);
  assert.match(cliDoc, /autoqa adjudicate/);

  const examples = schemaExamples();
  assert.ok(examples.length >= 4);
  for (const example of examples) {
    const normalized = normalizeJudgeVerdict(example);
    assert.equal(normalized.finding_id, example.finding_id);
    assert.ok(VERDICTS.includes(normalized.verdict));
    assert.ok(normalized.evidence.length > 0);
    assert.ok(normalized.rationale.trim().split(/(?<=[.!?])\s+/).length <= RATIONALE_SENTENCE_LIMIT);
  }
});

test('judge verdict schema rejects missing evidence and long rationales', () => {
  assert.throws(() => normalizeJudgeVerdict(validVerdict({ evidence: [] })), /evidence/);
  assert.throws(
    () => normalizeJudgeVerdict(validVerdict({ evidence: ['I prefer the current look'] })),
    /checkable/,
  );
  assert.throws(() => normalizeJudgeVerdict(validVerdict({ verdict: 'maybe' })), /verdict/);
  const long = 'Sentence one. Sentence two. Sentence three. Sentence four.';
  assert.throws(() => normalizeJudgeVerdict(validVerdict({ rationale: long })), /sentences/);
  assert.throws(() => normalizeJudgeVerdict(validVerdict({ extra: true })), /unknown field/);
  const ok = normalizeJudgeVerdict(validVerdict());
  assert.deepEqual(Object.keys(ok), JUDGE_VERDICT_FIELDS);
  assert.ok(REASON_CODES.includes('reproduced'));
});

test('unverifiable screenshot evidence is discarded', () => {
  const dir = tempDir();
  try {
    const kept = filterVerifiableEvidence(
      ['shots/missing.png', 'shots/user-primary/01-catalog.png', '#1'],
      { appDir: dir, runDir: dir },
    );
    assert.deepEqual(kept, ['#1']);
    writeShot(dir, 'shots/user-primary/01-catalog.png');
    const again = filterVerifiableEvidence(
      ['shots/missing.png', 'shots/user-primary/01-catalog.png', '#1'],
      { appDir: dir, runDir: dir },
    );
    assert.deepEqual(again, ['shots/user-primary/01-catalog.png', '#1']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rubric accepts reproduced P0 correctness unless artifact or not-reproducible', () => {
  const dir = tempDir();
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir);
  writeShot(runDir, 'shots/user-primary/02-stale-count.png');
  const bug = finding({
    id: 'F-0001',
    category: 'correctness',
    severity: 'P0',
    lens: 'correctness',
    claim: 'cart count stays 0',
    evidence: {
      screenshots: ['shots/user-primary/02-stale-count.png'],
      netlog_ids: ['#1'],
      log_refs: [],
    },
  });
  const accepted = applyAdjudicationRubric(bug, {
    finding_id: 'F-0001',
    position: 'concede',
    argument: 'No defense.',
    evidence: ['shots/user-primary/02-stale-count.png'],
    counter_cases: [],
    confidence: 'high',
  }, { appDir: dir, runDir });
  assert.equal(accepted.verdict, 'accept');
  assert.equal(accepted.reason, 'reproduced');

  fs.writeFileSync(path.join(runDir, 'faults.jsonl'), '{"fault":"html-502"}\n');
  const artifact = applyAdjudicationRubric(bug, {
    finding_id: 'F-0001',
    position: 'artifact',
    argument: 'Injected fault.',
    evidence: ['faults.jsonl:1'],
    counter_cases: [],
    confidence: 'high',
  }, { appDir: dir, runDir });
  assert.equal(artifact.verdict, 'reject');
  assert.equal(artifact.reason, 'artifact');
});

test('rubric reject vs accept-modified on verified fix-regresses', () => {
  const dir = tempDir();
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir);
  writeShot(runDir, 'shots/iphone-se/06-fix-iphone-se.png');
  writeShot(runDir, 'shots/user-primary/01-catalog.png');
  const item = finding({
    id: 'F-0003',
    severity: 'P2',
    claim: 'lift Place order above the tab bar',
    evidence: {
      screenshots: ['shots/user-primary/01-catalog.png'],
      netlog_ids: [],
      log_refs: [],
    },
  });
  const rejected = applyAdjudicationRubric(item, {
    finding_id: 'F-0003',
    position: 'fix-regresses',
    argument: 'Overflows on iphone-se.',
    evidence: ['shots/iphone-se/06-fix-iphone-se.png'],
    counter_cases: [{
      scenario: 'iphone-se',
      repro: ['drive viewport iphone-se', 'drive open /?fix=lift-cta'],
      screenshot: 'shots/iphone-se/06-fix-iphone-se.png',
    }],
    confidence: 'high',
  }, { appDir: dir, runDir });
  assert.equal(rejected.verdict, 'reject');
  assert.equal(rejected.reason, 'fix-regresses');

  const modified = applyAdjudicationRubric(item, {
    finding_id: 'F-0003',
    position: 'fix-regresses',
    argument: 'Overflows on iphone-se.',
    evidence: ['shots/iphone-se/06-fix-iphone-se.png'],
    counter_cases: [{
      scenario: 'iphone-se',
      repro: ['drive viewport iphone-se', 'drive open /?fix=lift-cta'],
      screenshot: 'shots/iphone-se/06-fix-iphone-se.png',
    }],
    proposed_modification: 'Add padding above the tab bar instead of lifting the sheet.',
    confidence: 'high',
  }, { appDir: dir, runDir });
  assert.equal(modified.verdict, 'accept-modified');
  assert.equal(modified.proposed_modification.includes('padding'), true);
});

test('intentional without harm rejects; with harm defers; taste defers', () => {
  const dir = tempDir();
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir);
  const marker = path.join(dir, 'public');
  fs.mkdirSync(marker);
  fs.writeFileSync(path.join(marker, 'app.js'), '// intentional\n');
  writeShot(runDir, 'shots/user-primary/01-catalog.png');

  const intentional = finding({
    id: 'F-0002',
    severity: 'P2',
    why_it_matters: 'A shopper may prefer another label.',
    claim: 'guest prices have no currency switcher',
  });
  const rejected = applyAdjudicationRubric(intentional, {
    finding_id: 'F-0002',
    position: 'intentional',
    argument: 'Marked intentional.',
    evidence: ['public/app.js:1'],
    counter_cases: [],
    confidence: 'high',
  }, { appDir: dir, runDir });
  assert.equal(rejected.verdict, 'reject');
  assert.equal(rejected.reason, 'intentional');

  const harm = finding({
    id: 'F-0002',
    severity: 'P1',
    why_it_matters: 'A mis-tap can delete the account.',
    claim: 'guest prices have no currency switcher',
  });
  const deferred = applyAdjudicationRubric(harm, {
    finding_id: 'F-0002',
    position: 'intentional',
    argument: 'Marked intentional.',
    evidence: ['public/app.js:1'],
    counter_cases: [],
    confidence: 'high',
  }, { appDir: dir, runDir });
  assert.equal(deferred.verdict, 'defer-human');
  assert.equal(deferred.reason, 'intentional-harm');

  const taste = {
    ...finding({
      id: 'F-0009',
      severity: 'P2',
      step: 'radical-home',
      lens: 'brand',
      why_it_matters: 'The brand voice feels off.',
    }),
    defaultVerdict: 'defer-human',
    radical: true,
  };
  const tasteVerdict = applyAdjudicationRubric(taste, {
    finding_id: 'F-0009',
    position: 'concede',
    argument: 'No defense.',
    evidence: ['shots/user-primary/01-catalog.png'],
    counter_cases: [],
    confidence: 'low',
  }, { appDir: dir, runDir });
  assert.equal(tasteVerdict.verdict, 'defer-human');
  assert.equal(tasteVerdict.reason, 'taste');
});

test('human ledger entries are never overturned', () => {
  const ctx = exampleFixture();
  try {
    runAdvocate({
      runDir: ctx.runDir,
      appDir,
      ledgerPath: ctx.ledgerPath,
      byDesignPath,
    });
    const findings = readFindings(ctx.runDir);
    const target = findings.find((item) => item.id === 'F-0002');
    assert.ok(target?.advocate);

    appendDecision(ctx.ledgerPath, normalizeDecision({
      id: 'D-0001',
      fingerprint: { ...target.fingerprint },
      verdict: 'reject',
      reason: 'product-call',
      rationale: 'Human decision to reject: product-call',
      evidence: ['shots/user-primary/01-catalog.png'],
      advocate_position: 'intentional',
      decided_by: 'human:yarolegovich',
      run_id: 'cli',
      commit: 'abc123',
      code_refs: [],
      reopen_if: [],
      date: '2026-12-17',
      finding_id: 'F-0002',
    }), { writer: 'human' });

    const before = fs.readFileSync(ctx.ledgerPath, 'utf8');
    const result = runAdjudicate({
      runDir: ctx.runDir,
      appDir,
      ledgerPath: ctx.ledgerPath,
      byDesignPath,
      commit: 'abc123',
      date: '2026-12-17',
      runId: 'run-test',
    });
    const after = fs.readFileSync(ctx.ledgerPath, 'utf8');
    assert.ok(result.held.some((item) => item.finding_id === 'F-0002' && item.reason === 'human-final'));
    assert.equal(
      after.split(/\n/).filter((line) => line.includes('"F-0002"')).length,
      before.split(/\n/).filter((line) => line.includes('"F-0002"')).length,
    );
    const lines = readDecisions(ctx.ledgerPath).filter((entry) => entry.finding_id === 'F-0002');
    assert.ok(lines.every((entry) => entry.decided_by.startsWith('human:') || entry.id === 'D-0001'));
    assert.equal(lines.at(-1).decided_by, 'human:yarolegovich');
    assert.ok(!result.verdicts.some((item) => item.finding_id === 'F-0002'));
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('advocate examined findings get a verdict, reason, and rationale citing evidence', () => {
  const ctx = exampleFixture();
  try {
    runAdvocate({
      runDir: ctx.runDir,
      appDir,
      ledgerPath: ctx.ledgerPath,
      byDesignPath,
    });
    const result = runAdjudicate({
      runDir: ctx.runDir,
      appDir,
      ledgerPath: ctx.ledgerPath,
      byDesignPath,
      commit: 'abc123',
      date: '2026-12-17',
      runId: 'run-test',
    });
    assert.ok(result.verdicts.length >= 3);
    for (const verdict of result.verdicts) {
      assert.ok(VERDICTS.includes(verdict.verdict), verdict.finding_id);
      assert.equal(typeof verdict.reason, 'string');
      assert.ok(verdict.reason.length > 0);
      assert.equal(typeof verdict.rationale, 'string');
      assert.ok(verdict.evidence.length > 0);
      assert.ok(verdict.decision_id.startsWith('D-'));
      assert.match(verdict.rationale, /[A-Za-z0-9_./#:-]+/);
    }
    const byId = Object.fromEntries(result.verdicts.map((item) => [item.finding_id, item]));
    assert.equal(byId['F-0001'].verdict, 'accept');
    assert.equal(byId['F-0002'].verdict, 'reject');
    assert.ok(['reject', 'accept-modified'].includes(byId['F-0003'].verdict));

    const findings = readFindings(ctx.runDir);
    for (const item of findings) {
      if (!item.advocate) continue;
      assert.ok(item.decision_ref);
      assert.ok(['accepted', 'rejected', 'deferred', 'contested'].includes(item.status));
    }
    assert.equal(fs.existsSync(path.join(ctx.runDir, ADJUDICATE_FILE)), true);
    const ledger = readDecisions(ctx.ledgerPath);
    assert.ok(ledger.every((entry) => entry.decided_by === 'judge'));
    assert.ok(ledger.every((entry) => entry.rationale.trim().split(/(?<=[.!?])\s+/).length <= 3));
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('no finding gets more than one rebuttal or one needs-evidence retest', () => {
  const dir = tempDir();
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir);
  const ledgerPath = path.join(dir, 'decisions.jsonl');
  fs.writeFileSync(ledgerPath, '');
  writeShot(runDir, 'shots/user-primary/01-catalog.png');

  const open = finding({
    id: 'F-0010',
    severity: 'P2',
    category: 'ux',
    lens: 'ergonomics',
    claim: 'empty state is unclear',
    why_it_matters: 'Shopper is unsure what to do next.',
    evidence: {
      screenshots: ['shots/missing-will-drop.png'],
      netlog_ids: [],
      log_refs: [],
    },
    advocate: {
      position: 'concede',
      argument: 'No defense.',
      evidence: ['shots/missing-will-drop.png'],
    },
  });
  replaceFindings(runDir, [open]);

  const first = runAdjudicate({
    runDir,
    appDir: dir,
    ledgerPath,
    byDesignPath: path.join(dir, 'missing-by-design.md'),
    commit: 'abc123',
    date: '2026-12-17',
    runId: 'run-1',
  });
  assert.equal(first.verdicts.length, 1);
  assert.equal(first.verdicts[0].verdict, 'needs-evidence');

  // Provide still-unverifiable advocate evidence; the retest must finalize.
  const second = runAdjudicate({
    runDir,
    appDir: dir,
    ledgerPath,
    byDesignPath: path.join(dir, 'missing-by-design.md'),
    commit: 'abc123',
    date: '2026-12-17',
    runId: 'run-2',
  });
  assert.equal(second.verdicts.length, 1);
  assert.notEqual(second.verdicts[0].verdict, 'needs-evidence');
  assert.ok(['defer-human', 'reject', 'accept', 'accept-modified'].includes(second.verdicts[0].verdict));

  const ledger = readDecisions(ledgerPath);
  const needs = ledger.filter((entry) => entry.verdict === 'needs-evidence');
  assert.equal(needs.length, 1);
  assert.equal(ledger.at(-1).verdict !== 'needs-evidence', true);

  const capped = applyAdjudicationRubric(open, {
    finding_id: 'F-0010',
    position: 'concede',
    argument: 'No defense.',
    evidence: ['shots/user-primary/01-catalog.png'],
    counter_cases: [],
    confidence: 'high',
  }, { appDir: dir, runDir, rebuttalCount: 2 });
  assert.equal(capped.verdict, 'defer-human');
  assert.equal(capped.reason, 'rebuttal-cap');
});

test('CLI adjudicate writes ledger lines and help text', () => {
  const ctx = exampleFixture();
  try {
    runAdvocate({
      runDir: ctx.runDir,
      appDir,
      ledgerPath: ctx.ledgerPath,
      byDesignPath,
    });
    const help = spawnSync(process.execPath, [cli, 'adjudicate', '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /ordered rubric|needs-evidence|Human ledger/i);

    const run = spawnSync(
      process.execPath,
      [
        cli,
        'adjudicate',
        '--run-dir',
        ctx.runDir,
        '--app-dir',
        appDir,
        '--ledger',
        ctx.ledgerPath,
        '--by-design',
        byDesignPath,
        '--json',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    const payload = JSON.parse(run.stdout);
    assert.ok(payload.verdicts.length >= 3);
    assert.equal(readDecisions(ctx.ledgerPath).length, payload.verdicts.length);
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('normalizeJudgeVerdict is the published shape', () => {
  assert.throws(() => normalizeJudgeVerdict(null), AdjudicateValidationError);
});
