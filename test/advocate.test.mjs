import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ADVOCATE_CASE_FIELDS,
  ADVOCATE_POSITIONS,
  ADVOCATE_SLOT,
  ARGUMENT_WORD_LIMIT,
  AdvocateValidationError,
  advocateView,
  buildAdvocatePacket,
  normalizeAdvocateCase,
  normalizeAdvocateCases,
  runAdvocate,
  screenPath,
} from '../src/advocate.mjs';
import { normalizeDecision } from '../src/decisions.mjs';
import { readFindings, replaceFindings } from '../src/findings.mjs';
import { buildFindingsReport, renderFindingsHtml } from '../src/findings-report.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(repoRoot, 'examples/buggy-shop');
const byDesignPath = path.join(appDir, '.autoqa/by-design.md');
const cli = path.join(repoRoot, 'bin/autoqa.mjs');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-advocate-'));
}

function finding(overrides = {}) {
  const category = overrides.category || 'design';
  return {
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
    status: overrides.status || 'candidate',
    decision_ref: null,
    advocate: overrides.advocate === undefined ? null : overrides.advocate,
  };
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
    }),
  ]);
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

function runExample(ctx) {
  return runAdvocate({
    runDir: ctx.runDir,
    appDir,
    ledgerPath: ctx.ledgerPath,
    byDesignPath,
  });
}

function schemaExamples() {
  const doc = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/advocate.md'), 'utf8');
  return [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => JSON.parse(match[1]));
}

function validCase(overrides = {}) {
  return {
    finding_id: 'F-0001',
    position: 'concede',
    argument: 'The finding stands. Nothing defends the current behavior.',
    evidence: ['shots/user-primary/01-catalog.png'],
    counter_cases: [],
    confidence: 'high',
    ...overrides,
  };
}

test('advocate output that is missing evidence fails schema validation', () => {
  const doc = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/advocate.md'), 'utf8');
  const examples = schemaExamples();
  assert.equal(examples.length, ADVOCATE_POSITIONS.length);
  for (const position of ADVOCATE_POSITIONS) {
    assert.match(doc, new RegExp(`\\b${position}\\b`));
    const example = examples.find((item) => item.position === position);
    assert.ok(example, position);
    const normalized = normalizeAdvocateCase(example);
    assert.equal(normalized.position, position);
    assert.ok(normalized.evidence.length > 0);
    assert.ok(normalized.argument.trim().split(/\s+/).length <= ARGUMENT_WORD_LIMIT);
  }
  assert.equal(normalizeAdvocateCases(examples).length, ADVOCATE_POSITIONS.length);
  assert.match(doc, /exactly one/i);
  assert.match(doc, /at most one rebuttal/i);
  assert.match(doc, /150 words/);
  assert.match(doc, /read-only/);
  assert.match(doc, /advocate/);
  assert.match(doc, /per screen/i);
  assert.match(doc, /reviewer/i);
  assert.match(doc, /decision ledger/i);
  assert.match(doc, /iphone-se/);

  assert.throws(() => normalizeAdvocateCase(validCase({ evidence: [] })), /evidence/);
  assert.throws(() => normalizeAdvocateCase(validCase({ evidence: undefined })), /evidence/);
  assert.throws(
    () => normalizeAdvocateCase(validCase({ evidence: ['I prefer the current look'] })),
    /checkable/,
  );
  assert.throws(() => normalizeAdvocateCase(validCase({ position: 'maybe' })), /position/);
  assert.throws(
    () => normalizeAdvocateCase(validCase({
      position: 'intentional',
      evidence: ['shots/user-primary/01-catalog.png'],
    })),
    /intentional evidence/,
  );
  assert.throws(
    () => normalizeAdvocateCase(validCase({
      position: 'fix-regresses',
      evidence: ['shots/iphone-se/06-fix-iphone-se.png'],
      counter_cases: [],
    })),
    /counter-case/,
  );
  assert.throws(
    () => normalizeAdvocateCase(validCase({
      position: 'cheaper-alternative',
      evidence: ['src/settings.css:40'],
    })),
    /proposed_modification/,
  );
  assert.throws(
    () => normalizeAdvocateCase(validCase({
      position: 'not-reproducible',
      evidence: ['shots/user-primary/01-catalog.png'],
    })),
    /drive command/,
  );
  const words = Array.from({ length: ARGUMENT_WORD_LIMIT + 1 }, () => 'word').join(' ');
  assert.throws(() => normalizeAdvocateCase(validCase({ argument: words })), /150 words/);
  assert.throws(
    () => normalizeAdvocateCases([validCase(), validCase({ argument: 'A second rebuttal is not allowed.' })]),
    /repeated/,
  );
  assert.throws(() => normalizeAdvocateCase(validCase({ rebuttals: [] })), /unknown field "rebuttals"/);

  const conceded = normalizeAdvocateCase(validCase());
  assert.deepEqual(Object.keys(conceded), ADVOCATE_CASE_FIELDS);
  assert.equal(conceded.position, 'concede');
});

test('the packet shows the finding and its evidence, not reviewer reasoning', () => {
  const packet = buildAdvocatePacket({
    findings: [],
    batches: [{
      screen: '/',
      node: null,
      finding_ids: ['F-0001'],
      findings: [{
        ...finding(),
        reviewer_notes: 'SECRET_NOTES',
        reviewer_reasoning: 'SECRET_REASONING',
        rationale: 'SECRET_RATIONALE',
      }],
    }],
    context: {
      appDir,
      ledgerPath: '/tmp/decisions.jsonl',
      byDesignPath,
      appModelPath: null,
    },
  });
  const text = JSON.stringify(packet);
  assert.equal(text.includes('SECRET_NOTES'), false);
  assert.equal(text.includes('SECRET_REASONING'), false);
  assert.equal(text.includes('SECRET_RATIONALE'), false);
  assert.equal(packet.slot, ADVOCATE_SLOT);
  assert.equal(packet.access, 'read-only');
  assert.equal(packet.repoWrites, false);
  assert.equal(packet.rules.onePosition, true);
  assert.equal(packet.rules.maxRebuttals, 1);
  assert.equal(packet.rules.reviewerReasoning, false);
  assert.equal(packet.batches[0].findings[0].fingerprint.claim, 'the screen needs a change');
  assert.equal(advocateView({ rationale: 'nope', id: 'F-0001' }).rationale, undefined);
  assert.equal(screenPath('/?fix=lift-cta'), '/');
  assert.equal(screenPath('/cart'), '/cart');
});

test('on the example app the advocate concedes a planted bug, cites intentional file:line, and cites the iphone-se regression', () => {
  const ctx = exampleFixture();
  const appJs = fs.readFileSync(path.join(appDir, 'public/app.js'));
  const byDesign = fs.readFileSync(byDesignPath);
  try {
    const first = runExample(ctx);
    const byId = new Map(first.cases.map((item) => [item.finding_id, item]));
    const bug = byId.get('F-0001');
    const intentional = byId.get('F-0002');
    const regress = byId.get('F-0003');

    assert.equal(bug.position, 'concede');
    assert.ok(bug.evidence.includes('shots/user-primary/02-stale-count.png'));
    assert.equal(bug.counter_cases.length, 0);

    assert.equal(intentional.position, 'intentional');
    const codeRef = intentional.evidence.find((item) => /^public\/app\.js:\d+$/.test(item));
    assert.ok(codeRef, intentional.evidence.join(', '));
    const lineNo = Number(codeRef.split(':')[1]);
    const source = fs.readFileSync(path.join(appDir, 'public/app.js'), 'utf8').split(/\n/);
    assert.match(source[lineNo - 1], /^\s*\/\//);
    assert.match(source[lineNo - 1], /autoqa-intentional:\s*currency-switcher/);
    assert.ok(intentional.evidence.some((item) => /^\.autoqa\/by-design\.md:\d+$/.test(item)));

    assert.equal(regress.position, 'fix-regresses');
    assert.match(regress.counter_cases[0].screenshot, /iphone-se/);
    assert.match(regress.counter_cases[0].screenshot, /\.png$/);
    assert.ok(regress.evidence.includes(regress.counter_cases[0].screenshot));
    assert.ok(regress.counter_cases[0].repro.some((command) => command.includes('iphone-se')));
    assert.equal(regress.counter_cases[0].repro.some((command) => command.startsWith('drive ')), true);

    assert.equal(first.batches.length, 1);
    assert.equal(first.batches[0].screen, '/');
    assert.deepEqual(first.batches[0].finding_ids, ['F-0001', 'F-0002', 'F-0003']);
    assert.equal(first.slot.id, ADVOCATE_SLOT);
    assert.equal(first.slot.access, 'read-only');
    assert.equal(first.slot.repoWrites, false);
    assert.equal(fs.readFileSync(path.join(ctx.runDir, 'slots/advocate/slot.json'), 'utf8').includes('"advocate"'), true);

    const stored = new Map(readFindings(ctx.runDir).map((item) => [item.id, item]));
    for (const id of ['F-0001', 'F-0002', 'F-0003']) {
      assert.equal(stored.get(id).status, 'contested');
      assert.equal(stored.get(id).decision_ref, null);
      assert.equal(stored.get(id).advocate.position, byId.get(id).position);
      assert.equal(stored.get(id).slot, 'user-primary');
    }
    assert.equal(fs.readFileSync(ctx.ledgerPath, 'utf8'), '');
    assert.deepEqual(fs.readFileSync(path.join(appDir, 'public/app.js')), appJs);
    assert.deepEqual(fs.readFileSync(byDesignPath), byDesign);

    const packet = fs.readFileSync(first.packetPath, 'utf8');
    assert.equal(packet.includes('shared cart link'), false);
    assert.equal(packet.includes('reviewer_notes'), false);
    assert.equal(JSON.parse(packet).access, 'read-only');

    const html = renderFindingsHtml(buildFindingsReport({ findings: readFindings(ctx.runDir) }));
    assert.match(html, /Position: concede/);
    assert.match(html, /Position: intentional/);
    assert.match(html, /Position: fix-regresses/);
    assert.match(html, /badge-contested/);
    assert.match(html, /iphone-se/);
    assert.match(html, /public\/app\.js:\d+/);

    const second = runExample(ctx);
    assert.deepEqual(second.cases, first.cases);
    assert.equal(second.kept.length, 3);
    assert.equal(fs.readFileSync(ctx.ledgerPath, 'utf8'), '');
    const lines = fs.readFileSync(first.casesPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 3);
    assert.deepEqual(lines.map((line) => JSON.parse(line).finding_id), ['F-0001', 'F-0002', 'F-0003']);
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a fix that does not overflow iphone-se is not called fix-regresses', () => {
  const ctx = exampleFixture();
  try {
    const fix = path.join(ctx.runDir, 'shots/iphone-se/06-fix-iphone-se.meta.json');
    const meta = JSON.parse(fs.readFileSync(fix, 'utf8'));
    meta.layoutAudit = [{ rule: 'fixed-bar-occlusion', element: 'Place order' }];
    fs.writeFileSync(fix, JSON.stringify(meta));
    const result = runExample(ctx);
    assert.equal(result.cases.find((item) => item.finding_id === 'F-0003').position, 'concede');
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('an existing advocate case is the one rebuttal and is not flipped', () => {
  const dir = tempDir();
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir);
  try {
    replaceFindings(runDir, [
      finding({
        id: 'F-0002',
        status: 'contested',
        claim: 'guest prices have no currency switcher',
        component: '.price',
        direction: 'add-currency-switcher',
        suggested_fix: 'Add a currency switcher for guest prices.',
        advocate: {
          position: 'concede',
          argument: 'Already answered.',
          evidence: ['shots/user-primary/01-catalog.png'],
        },
      }),
    ]);
    const result = runAdvocate({ runDir, appDir, ledgerPath: path.join(dir, 'missing.jsonl'), byDesignPath });
    const stored = readFindings(runDir)[0];
    assert.equal(stored.advocate.position, 'concede');
    assert.equal(stored.advocate.argument, 'Already answered.');
    assert.deepEqual(stored.advocate.evidence, ['shots/user-primary/01-catalog.png']);
    assert.equal(result.kept.length, 1);
    assert.equal(result.cases.some((item) => item.position === 'intentional'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a settled ledger line holds the finding and a reopen lets the advocate answer once', () => {
  const dir = tempDir();
  const runDir = path.join(dir, 'run');
  const ledgerPath = path.join(dir, 'decisions.jsonl');
  const emptyApp = path.join(dir, 'app');
  fs.mkdirSync(runDir);
  fs.mkdirSync(emptyApp);
  const open = finding({
    id: 'F-0009',
    claim: 'nothing planted here',
    screen: '/nope',
    component: '#nope',
    direction: 'leave-it',
    evidence: { screenshots: ['shots/user-primary/01-catalog.png'], netlog_ids: [], log_refs: [] },
  });
  try {
    replaceFindings(runDir, [open]);
    const stored = readFindings(runDir)[0];
    const line = normalizeDecision({
      id: 'D-0007',
      fingerprint: stored.fingerprint,
      verdict: 'reject',
      reason: 'intentional',
      rationale: 'SECRET_RATIONALE_DO_NOT_COPY',
      evidence: ['public/app.js:1'],
      advocate_position: 'intentional',
      decided_by: 'judge',
      run_id: 'run-earlier',
      commit: 'abc123',
      code_refs: ['public/app.js:1'],
      reopen_if: [],
      date: '2026-12-17',
    });
    fs.writeFileSync(ledgerPath, `${JSON.stringify(line)}\n`);
    const before = fs.readFileSync(ledgerPath);

    const held = runAdvocate({ runDir, appDir: emptyApp, ledgerPath, byDesignPath: path.join(emptyApp, 'by-design.md') });
    assert.equal(held.held.length, 1);
    assert.equal(held.held[0].decision_id, 'D-0007');
    assert.equal(held.held[0].advocate_position, 'intentional');
    assert.equal(held.cases.length, 0);
    assert.equal(readFindings(runDir)[0].advocate, null);
    assert.deepEqual(fs.readFileSync(ledgerPath), before);
    const packet = fs.readFileSync(held.packetPath, 'utf8');
    assert.equal(packet.includes('SECRET_RATIONALE_DO_NOT_COPY'), false);

    const reopened = normalizeDecision({ ...line, action: 'reopen', reason: 'reopened', rationale: 'SECRET_RATIONALE_DO_NOT_COPY' });
    fs.writeFileSync(ledgerPath, `${JSON.stringify(line)}\n${JSON.stringify(reopened)}\n`);
    const againBefore = fs.readFileSync(ledgerPath);
    const opened = runAdvocate({ runDir, appDir: emptyApp, ledgerPath, byDesignPath: path.join(emptyApp, 'by-design.md') });
    assert.equal(opened.held.length, 0);
    assert.equal(opened.cases[0].position, 'concede');
    assert.equal(opened.cases[0].argument.includes('SECRET_RATIONALE_DO_NOT_COPY'), false);
    assert.deepEqual(fs.readFileSync(ledgerPath), againBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('batches follow the screen or the nav-graph node, and the budget still gates calls', () => {
  const dir = tempDir();
  const runDir = path.join(dir, 'run');
  const emptyApp = path.join(dir, 'app');
  fs.mkdirSync(runDir);
  fs.mkdirSync(emptyApp);
  try {
    replaceFindings(runDir, [
      finding({ id: 'F-0001', screen: '/', claim: 'home needs work', direction: 'keep-home' }),
      finding({ id: 'F-0002', screen: '/cart', claim: 'cart needs work', component: '#cart', direction: 'keep-cart' }),
    ]);
    fs.writeFileSync(path.join(runDir, 'nav-graph.json'), JSON.stringify({
      nodes: [
        { id: 'catalog', route: '/' },
        { id: 'cart', route: '/cart' },
      ],
    }));
    const batched = runAdvocate({
      runDir,
      appDir: emptyApp,
      ledgerPath: path.join(dir, 'none.jsonl'),
      byDesignPath: path.join(emptyApp, 'by-design.md'),
    });
    assert.deepEqual(batched.batches, [
      { screen: '/', node: 'catalog', finding_ids: ['F-0001'] },
      { screen: '/cart', node: 'cart', finding_ids: ['F-0002'] },
    ]);
    assert.equal(batched.cases.every((item) => item.position === 'concede'), true);

    const gatedDir = path.join(dir, 'gated');
    fs.mkdirSync(gatedDir);
    replaceFindings(gatedDir, [
      finding({ id: 'F-0010', severity: 'P1', claim: 'mild', direction: 'leave-mild' }),
      finding({
        id: 'F-0011',
        severity: 'P2',
        step: 'radical-move-nav',
        claim: 'move the whole nav',
        direction: 'move-nav',
      }),
      finding({ id: 'F-0012', severity: 'P0', claim: 'blocked by the cap', direction: 'leave-blocked' }),
    ]);
    const gated = runAdvocate({
      runDir: gatedDir,
      appDir: emptyApp,
      ledgerPath: path.join(dir, 'none.jsonl'),
      byDesignPath: path.join(emptyApp, 'by-design.md'),
      budget: { preset: 'deep', advocateMinSeverity: 'P0', maxAdvocateCalls: 1 },
    });
    assert.deepEqual(gated.cases.map((item) => item.finding_id), ['F-0011']);
    assert.equal(gated.cases[0].position, 'concede');
    assert.deepEqual(gated.skipped.map((item) => [item.finding_id, item.reason]), [
      ['F-0010', 'below-severity'],
      ['F-0012', 'advocate-cap'],
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('advocate CLI records the example cases and does not append the ledger', () => {
  const ctx = exampleFixture();
  try {
    const help = spawnSync(process.execPath, [cli, 'advocate', '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /exactly one/i);
    assert.match(help.stdout, /advocate\.jsonl/);

    const run = spawnSync(process.execPath, [
      cli,
      'advocate',
      '--run-dir', ctx.runDir,
      '--app-dir', appDir,
      '--ledger', ctx.ledgerPath,
      '--by-design', byDesignPath,
      '--json',
    ], { encoding: 'utf8' });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const body = JSON.parse(run.stdout);
    assert.deepEqual(body.cases.map((item) => [item.finding_id, item.position]), [
      ['F-0001', 'concede'],
      ['F-0002', 'intentional'],
      ['F-0003', 'fix-regresses'],
    ]);
    assert.match(body.cases[1].evidence.join(' '), /public\/app\.js:\d+/);
    assert.match(body.cases[2].counter_cases[0].screenshot, /iphone-se/);
    assert.equal(fs.readFileSync(ctx.ledgerPath, 'utf8'), '');
    assert.equal(body.slot.id, 'advocate');
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});
