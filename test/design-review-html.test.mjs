import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

import { DESIGN_REVIEW_HTML_FILENAME, buildDesignReviewModel, renderDesignReviewHtml, reviewImageHref, writeDesignReviewHtml } from '../src/design-review-html.mjs';
import { DESIGN_FINDINGS_FILENAME, DESIGN_FINDINGS_KIND, prepareDesignFinding } from '../src/design-review.mjs';
import { VERDICTS } from '../src/constants.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(repoRoot, 'bin/ptal.mjs');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function writePng(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, PNG);
}

function finding(input) {
  return prepareDesignFinding({ id: 'DF-0000', ...input });
}

function graphFixture() {
  const nodes = [
    { id: 'home', route: '/', entry: true, deadEnd: false, shot: 'home.png' },
    { id: 'cart', route: '/cart', entry: false, deadEnd: true, shot: 'cart.png' },
    { id: 'settings', route: '/settings', entry: true, deadEnd: true, shot: 'settings.png' },
  ];
  const edges = [{ id: 'home -> cart | click Cart', from: 'home', to: 'cart', action: 'click Cart', count: 1 }];
  return {
    version: 1,
    kind: 'ptal.nav-graph',
    nodes,
    edges,
    entryPoints: ['home', 'settings'],
    deadEnds: ['cart', 'settings'],
    nodeCount: nodes.length,
    edgeCount: edges.length,
  };
}

function docFixture(findings, graph = graphFixture()) {
  return {
    version: 1,
    kind: DESIGN_FINDINGS_KIND,
    graph: 'nav-graph.json',
    nodeCount: graph.nodeCount,
    edgeCount: graph.edgeCount,
    findings,
  };
}

function pageModel({ findings, candidates = [], ledger = [], runDir, htmlDir }) {
  const graph = graphFixture();
  return buildDesignReviewModel({
    graph,
    doc: docFixture(findings, graph),
    assessment: '# Design assessment\n\nPay is too small.\n',
    candidates,
    ledger,
    runDir,
    htmlDir,
  });
}

const tactical = () => finding({
  id: 'DF-0001',
  tier: 'tactical',
  lens: 'ergonomics',
  dimension: 'layout',
  changeKind: 'local',
  direction: 'enlarge-target',
  title: 'Enlarge Pay',
  nodes: ['cart'],
  proposal: 'Make Pay at least 44 by 44 pixels on /cart.',
  before: 'shots/user-primary/cart.png',
  after: 'shots/user-primary/cart-after.png',
  regressions: ['shots/user-primary/cart-se.png', 'https://evil.example/leak.png'],
});

const radical = () => finding({
  id: 'DF-0002',
  tier: 'radical',
  lens: 'consistency',
  dimension: 'flow',
  changeKind: 'ia',
  direction: 'relocate-destructive-action',
  title: 'Move account deletion out of settings',
  nodes: ['settings'],
  proposal: 'Move account deletion into its own confirmation flow.',
  rationale: 'The disagreement is whether deletion belongs on settings.',
  risk: 'A separate flow adds a step.',
  tasteOnly: true,
  before: null,
  after: null,
  mockup: 'shots/user-primary/settings-mockup.png',
});

const undecided = () => finding({
  id: 'DF-0003',
  tier: 'tactical',
  lens: 'consistency',
  dimension: 'hierarchy',
  changeKind: 'local',
  direction: 'keep-label-intact',
  title: 'Keep the home label intact',
  nodes: ['home'],
  proposal: 'Do not break the home label across lines.',
});

function candidateForPay() {
  return {
    id: 'F-0001',
    category: 'design',
    decision_ref: 'D-0001',
    advocate: {
      position: 'fix-regresses',
      argument: 'The enlarged Pay control covers the total on iphone-se.',
      evidence: ['shots/user-primary/cart-se.png', 'server.log:40'],
    },
    fingerprint: {
      kind: 'design',
      screen: '/cart',
      component: 'cart',
      lens: 'ergonomics',
      claim: 'Enlarge Pay',
      direction: 'enlarge-target',
    },
  };
}

function ledgerLine(id, verdict) {
  return {
    id,
    fingerprint: {
      kind: 'design',
      screen: '/cart',
      component: 'cart',
      lens: 'ergonomics',
      claim: 'Enlarge Pay',
      direction: 'enlarge-target',
    },
    verdict,
    reason: 'fix-regresses',
    rationale: 'The cited counter-case shows the proposed control covers the total.',
    evidence: ['shots/user-primary/cart-se.png'],
    advocate_position: 'fix-regresses',
    decided_by: 'judge',
  };
}

test('review image hrefs stay inside the run and drop remote urls', () => {
  const runDir = '/work/run';
  const htmlDir = '/work/run/design-review-shots';
  assert.equal(
    reviewImageHref('shots/user-primary/cart.png', { runDir, htmlDir }),
    '../shots/user-primary/cart.png',
  );
  assert.equal(reviewImageHref('https://evil.example/a.png', { runDir, htmlDir }), null);
  assert.equal(reviewImageHref('javascript:alert(1)', { runDir, htmlDir }), null);
  assert.equal(reviewImageHref('../../etc/passwd', { runDir, htmlDir }), null);
  assert.equal(reviewImageHref('/etc/passwd', { runDir, htmlDir }), null);
});

test('the design review page joins verdicts, counter-cases, and the graph', () => {
  const runDir = '/work/run';
  const htmlDir = path.join(runDir, 'design-review-shots');
  const edgeFinding = finding({
    id: 'DF-0004',
    tier: 'tactical',
    lens: 'ergonomics',
    dimension: 'flow',
    changeKind: 'local',
    direction: 'add-exit',
    title: 'Add a way back from the cart',
    nodes: [],
    edges: ['home -> cart | click Cart'],
    proposal: 'Offer a way back to the catalog from /cart.',
  });
  const model = pageModel({
    findings: [tactical(), radical(), undecided(), edgeFinding],
    candidates: [candidateForPay()],
    ledger: [ledgerLine('D-0001', 'reject'), ledgerLine('D-0008', 'accept')],
    runDir,
    htmlDir,
  });
  const pay = model.findings.find((item) => item.id === 'DF-0001');
  const move = model.findings.find((item) => item.id === 'DF-0002');
  const home = model.findings.find((item) => item.id === 'DF-0003');
  const back = model.findings.find((item) => item.id === 'DF-0004');
  assert.equal(pay.verdict, 'accept');
  assert.equal(pay.verdictSource, 'ledger');
  assert.equal(pay.decisionId, 'D-0008');
  assert.deepEqual(pay.counter.map((shot) => shot.file), ['shots/user-primary/cart-se.png']);
  assert.equal(pay.beforeHref, '../shots/user-primary/cart.png');
  assert.equal(pay.afterHref, '../shots/user-primary/cart-after.png');
  assert.equal(move.verdict, 'defer-human');
  assert.equal(move.verdictSource, 'default');
  assert.equal(move.mockupHref, '../shots/user-primary/settings-mockup.png');
  assert.equal(home.verdict, 'undecided');
  assert.deepEqual([...back.nodes].sort(), ['cart', 'home']);
  assert.ok(model.graph.nodes.find((node) => node.id === 'home').x < model.graph.nodes.find((node) => node.id === 'cart').x);

  const html = renderDesignReviewHtml(model);
  assert.match(html, /id="assessment"/);
  assert.match(html, /Pay is too small/);
  assert.ok(html.indexOf('id="assessment"') < html.indexOf('id="graph"'));
  assert.match(html, /data-filter="tier"[^>]*data-value="tactical"/);
  assert.match(html, /data-filter="tier"[^>]*data-value="radical"/);
  assert.match(html, /data-filter="dimension"[^>]*data-value="layout"/);
  for (const verdict of [...VERDICTS, 'undecided']) {
    assert.match(html, new RegExp(`data-filter="verdict"[^>]*data-value="${verdict}"`));
  }
  assert.match(html, /data-compare="slider"/);
  assert.match(html, /data-compare="side"/);
  assert.match(html, /class="slider"/);
  assert.match(html, /class="counter"/);
  assert.match(html, /Counter-case/);
  assert.match(html, /The enlarged Pay control covers the total on iphone-se\./);
  assert.match(html, /cart-se\.png/);
  assert.doesNotMatch(html, /evil\.example/);
  assert.doesNotMatch(html, /<(?:img|script|link|source)\b[^>]+(?:src|href)="https?:/i);
  assert.equal(html.split('<script').length - 1, 1);
  assert.match(html, /data-node="home"/);
  assert.match(html, /data-verdict="accept"/);
  assert.match(html, /data-verdict="defer-human"/);
  assert.match(html, /data-verdict="undecided"/);
  assert.match(html, /Taste-only default/);
  const homeAt = html.indexOf('data-node="home"');
  const cartAt = html.indexOf('data-node="cart"');
  const homeX = Number(/transform="translate\((\d+)/.exec(html.slice(homeAt, homeAt + 400))[1]);
  const cartX = Number(/transform="translate\((\d+)/.exec(html.slice(cartAt, cartAt + 400))[1]);
  assert.ok(homeX < cartX);
});

test('finding_id selects the ledger line, and a reopen is not a current verdict', () => {
  const runDir = '/work/run';
  const htmlDir = path.join(runDir, 'design-review-shots');
  const linked = pageModel({
    findings: [tactical()],
    candidates: [candidateForPay()],
    ledger: [{
      ...ledgerLine('D-0004', 'accept'),
      finding_id: 'F-0001',
      fingerprint: {
        kind: 'design',
        screen: '/elsewhere',
        component: 'other',
        lens: 'ergonomics',
        claim: 'Some other claim',
        direction: 'keep-label-intact',
      },
    }],
    runDir,
    htmlDir,
  });
  assert.equal(linked.findings[0].verdict, 'accept');
  assert.equal(linked.findings[0].decisionId, 'D-0004');

  const reopened = pageModel({
    findings: [tactical()],
    candidates: [candidateForPay()],
    ledger: [
      ledgerLine('D-0001', 'reject'),
      { ...ledgerLine('D-0001', 'reject'), action: 'reopen', reason: 'reopened', decided_by: 'human:ada' },
    ],
    runDir,
    htmlDir,
  });
  assert.equal(reopened.findings[0].verdict, 'undecided');
  assert.equal(reopened.findings[0].verdictSource, 'reopened');
  assert.match(renderDesignReviewHtml(reopened), /Reopened D-0001/);
});

test('a ledger id still supplies the verdict when the fingerprint does not match', () => {
  const runDir = '/work/run';
  const htmlDir = path.join(runDir, 'design-review-shots');
  const model = pageModel({
    findings: [tactical()],
    candidates: [{
      ...candidateForPay(),
      decision_ref: 'D-0009',
      fingerprint: { ...candidateForPay().fingerprint, direction: 'enlarge-target', screen: '/cart' },
    }],
    ledger: [{
      id: 'D-0009',
      fingerprint: { kind: 'design', screen: '/elsewhere', component: 'other', lens: 'ergonomics', claim: 'Other', direction: 'keep-label-intact' },
      verdict: 'reject',
      decided_by: 'judge',
    }],
    runDir,
    htmlDir,
  });
  assert.equal(model.findings[0].verdict, 'reject');
  assert.equal(model.findings[0].decisionId, 'D-0009');
});

test('finding text is escaped and a taste default does not override a ledger verdict', () => {
  const runDir = '/work/run';
  const htmlDir = path.join(runDir, 'design-review-shots');
  const hostile = finding({
    ...radical(),
    id: 'DF-0002',
    title: 'Move </script><img src=x onerror=alert(1)>',
    proposal: 'Keep the mockup & the copy.',
  });
  const graph = graphFixture();
  const accepted = finding({
    ...radical(),
    id: 'DF-0005',
    direction: 'relocate-destructive-action',
    title: 'Move account deletion out of settings',
    nodes: ['settings'],
  });
  const model = buildDesignReviewModel({
    graph,
    doc: docFixture([hostile, accepted], graph),
    assessment: '# Design assessment\n\n<script>alert(1)</script>\n',
    candidates: [],
    ledger: [{
      id: 'D-0010',
      fingerprint: {
        kind: 'design',
        screen: '/settings',
        component: 'settings',
        lens: 'consistency',
        claim: 'Move account deletion out of settings',
        direction: 'relocate-destructive-action',
      },
      verdict: 'accept',
      decided_by: 'human:ada',
    }],
    runDir,
    htmlDir,
  });
  assert.equal(model.findings.find((item) => item.id === 'DF-0005').verdict, 'accept');
  assert.equal(model.findings.find((item) => item.id === 'DF-0005').verdictSource, 'ledger');
  const html = renderDesignReviewHtml(model);
  assert.match(html, /Move &lt;\/script&gt;&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal(html.split('<script').length - 1, 1);
});

test('ptal design-review --html writes an offline page and leaves findings unchanged', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-design-html-'));
  try {
    const outDir = path.join(runDir, 'design-review-shots');
    fs.mkdirSync(outDir, { recursive: true });
    writePng(path.join(runDir, 'shots/user-primary/cart.png'));
    writePng(path.join(runDir, 'shots/user-primary/cart-after.png'));
    writePng(path.join(runDir, 'shots/user-primary/cart-se.png'));
    writePng(path.join(runDir, 'shots/user-primary/settings-mockup.png'));
    writePng(path.join(outDir, 'settings.png'));
    const graph = graphFixture();
    graph.outputDir = outDir;
    const doc = docFixture([tactical(), radical(), undecided()], graph);
    const findingsPath = path.join(outDir, DESIGN_FINDINGS_FILENAME);
    const findingsBytes = `${JSON.stringify(doc, null, 2)}\n`;
    fs.writeFileSync(findingsPath, findingsBytes);
    fs.writeFileSync(path.join(outDir, 'nav-graph.json'), `${JSON.stringify(graph, null, 2)}\n`);
    fs.writeFileSync(path.join(outDir, 'design-assessment.md'), '# Design assessment\n\nPay is too small.\n');
    fs.writeFileSync(path.join(runDir, 'findings.jsonl'), `${JSON.stringify(candidateForPay())}\n`);
    const ledgerPath = path.join(runDir, 'decisions.jsonl');
    fs.writeFileSync(ledgerPath, `${JSON.stringify(ledgerLine('D-0001', 'reject'))}\n`);

    const result = spawnSync(process.execPath, [
      cli, 'report', '--design', '--run-dir', runDir, '--ledger', ledgerPath, '--out', outDir, '--no-serve',
    ], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /design review html written/);
    assert.equal(fs.readFileSync(findingsPath, 'utf8'), findingsBytes);
    const html = fs.readFileSync(path.join(outDir, DESIGN_REVIEW_HTML_FILENAME), 'utf8');
    assert.match(html, /Pay is too small/);
    assert.match(html, /data-verdict="reject"/);
    assert.match(html, /class="counter"/);
    assert.doesNotMatch(html, /<(?:img|script|link|source)\b[^>]+(?:src|href)="https?:/i);

    const missing = spawnSync(process.execPath, [
      cli, 'report', '--design', '--run-dir', path.join(runDir, 'empty'),
    ], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /design findings not found/);

    fs.writeFileSync(ledgerPath, '{not json}\n');
    const bad = spawnSync(process.execPath, [
      cli, 'report', '--design', '--run-dir', runDir, '--ledger', ledgerPath,
    ], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /not valid JSON/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

function materializeReview(runDir) {
  const outDir = path.join(runDir, 'design-review-shots');
  fs.mkdirSync(outDir, { recursive: true });
  writePng(path.join(runDir, 'shots/user-primary/cart.png'));
  writePng(path.join(runDir, 'shots/user-primary/cart-after.png'));
  writePng(path.join(runDir, 'shots/user-primary/cart-se.png'));
  writePng(path.join(runDir, 'shots/user-primary/settings-mockup.png'));
  writePng(path.join(outDir, 'settings.png'));
  const graph = graphFixture();
  graph.outputDir = outDir;
  const doc = docFixture([tactical(), radical(), undecided()], graph);
  fs.writeFileSync(path.join(outDir, DESIGN_FINDINGS_FILENAME), `${JSON.stringify(doc, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'nav-graph.json'), `${JSON.stringify(graph, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'design-assessment.md'), '# Design assessment\n\nPay is too small.\n');
  const candidatesPath = path.join(runDir, 'findings.jsonl');
  const ledgerPath = path.join(runDir, 'decisions.jsonl');
  fs.writeFileSync(candidatesPath, `${JSON.stringify(candidateForPay())}\n`);
  fs.writeFileSync(ledgerPath, `${JSON.stringify(ledgerLine('D-0001', 'reject'))}\n`);
  return writeDesignReviewHtml({ runDir, outputDir: outDir, candidatesPath, ledgerPath });
}

test('the design review page filters by tier, dimension, and verdict', { timeout: 60000 }, async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-design-html-browser-'));
  const browser = await chromium.launch({ headless: true });
  const external = [];
  const pageErrors = [];
  try {
    const written = materializeReview(runDir);
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on('request', (request) => {
      if (!request.url().startsWith('file:')) external.push(request.url());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await page.goto(pathToFileURL(written.htmlPath).href);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(external, []);

    const assessment = await page.locator('#assessment').boundingBox();
    const graph = await page.locator('#graph').boundingBox();
    assert.ok(assessment.y < graph.y);
    await page.getByText('Pay is too small.').waitFor();

    await page.locator('.node[data-node="cart"]').click();
    await assertVisible(page, '#DF-0001');
    await assertHidden(page, '#DF-0002');
    await assertHidden(page, '#DF-0003');
    assert.equal(await page.locator('#screen-title').innerText(), '/cart');
    const counterSrc = await page.locator('#DF-0001 .counter img').getAttribute('src');
    assert.match(counterSrc, /cart-se\.png$/);
    const compareBox = await page.locator('#DF-0001 .compare').boundingBox();
    const counterBox = await page.locator('#DF-0001 .counter').boundingBox();
    assert.ok(counterBox.x >= compareBox.x + compareBox.width - 2);

    await page.locator('#show-all').click();
    await assertVisible(page, '#DF-0002');
    assert.equal(await page.locator('#screen-title').innerText(), 'All screens');

    await page.locator('[data-filter="tier"][data-value="radical"]').click();
    await assertHidden(page, '#DF-0001');
    await assertVisible(page, '#DF-0002');
    await assertVisible(page, '#DF-0002 img.mockup');
    assert.match(await page.locator('.node[data-node="cart"]').getAttribute('class'), /is-dimmed/);

    await page.locator('[data-filter="tier"][data-value="all"]').click();
    await page.locator('[data-filter="verdict"][data-value="reject"]').click();
    await assertVisible(page, '#DF-0001');
    await assertHidden(page, '#DF-0002');
    await assertHidden(page, '#DF-0003');

    await page.locator('[data-filter="verdict"][data-value="defer-human"]').click();
    await assertHidden(page, '#DF-0001');
    await assertVisible(page, '#DF-0002');

    await page.locator('[data-filter="verdict"][data-value="needs-evidence"]').click();
    await assertHidden(page, '#DF-0001');
    await assertHidden(page, '#DF-0002');
    await assertVisible(page, '#empty');

    await page.locator('[data-filter="verdict"][data-value="all"]').click();
    await page.locator('[data-filter="dimension"][data-value="layout"]').click();
    await assertVisible(page, '#DF-0001');
    await assertHidden(page, '#DF-0003');

    await page.locator('[data-filter="dimension"][data-value="all"]').click();
    await page.locator('#DF-0001 .slider').evaluate((input) => {
      input.value = '75';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(
      await page.locator('#DF-0001 .compare').evaluate((el) => el.style.getPropertyValue('--pos')),
      '75%',
    );
    await page.locator('[data-compare="side"]').click();
    assert.equal(await page.locator('#DF-0001 .compare').getAttribute('data-mode'), 'side');
    await assertVisible(page, '#DF-0001 .before');
    await assertVisible(page, '#DF-0001 .after');
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(external, []);
  } finally {
    await browser.close();
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

async function assertVisible(page, selector) {
  assert.equal(await page.locator(selector).isVisible(), true, `${selector} should be visible`);
}

async function assertHidden(page, selector) {
  assert.equal(await page.locator(selector).isHidden(), true, `${selector} should be hidden`);
}
