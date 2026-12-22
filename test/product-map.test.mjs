import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  appendDecision,
  readDecisions,
} from '../src/decisions.mjs';
import {
  EDGE_TYPES,
  assertProductMap,
  buildProductMap,
  productSummaryText,
  renderProductSummary,
  writeProductMap,
} from '../src/product-map.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(repoRoot, 'bin/ptal.mjs');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function runCli(args, cwd) {
  return spawnSync(process.execPath, [binPath, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function decision(overrides = {}) {
  return {
    id: 'D-0001',
    fingerprint: {
      kind: 'correctness',
      screen: '/',
      component: 'cart-badge',
      lens: 'correctness',
      claim: 'cart count stays 0 after a successful add',
      direction: 'sync-badge',
    },
    verdict: 'accept',
    reason: 'reproduced',
    rationale: 'Cart count should update after POST /api/cart succeeds.',
    evidence: ['shots/stale-count.png'],
    advocate_position: 'concede',
    decided_by: 'judge',
    run_id: 'run-fixture',
    commit: 'abc123',
    code_refs: ['public/app.js:12'],
    reopen_if: [],
    date: '2026-12-17',
    ...overrides,
  };
}

function sampleBook() {
  return {
    product: 'Buggy Shop',
    headline: 'Minimal demo storefront\nwith cart & checkout',
    lede: 'Browse products, add items to cart, and place an order.',
    stats: [
      { value: '2', label: 'core flows' },
      { value: '0', label: 'sign-in walls' },
    ],
    conceptFlow: {
      title: 'How an order flows',
      columns: [
        { heading: 'BROWSE', nodes: [{ title: 'Catalog', sub: 'products', tier: 'free' }] },
        { heading: 'CART', nodes: [{ title: 'Add to cart', sub: 'POST /api/cart', tier: 'core' }] },
        { heading: 'CHECKOUT', nodes: [{ title: 'Place order', sub: 'POST /api/checkout', tier: 'prem' }] },
      ],
      feedback: 'order confirmation -> repeat visit',
    },
    firstRun: [
      { title: 'Storefront', route: '/', caption: 'Browse Trail Mug', shot: 'shots/stale-count.png', tier: 'free' },
      { title: 'Checkout', route: '/checkout', caption: 'Place order', tier: 'prem' },
    ],
    surfaces: [
      {
        group: 'Storefront',
        subtitle: 'main shopping screens',
        items: [
          { title: 'Catalog', route: '/', caption: 'Browse and add items', shot: 'shots/stale-count.png', tier: 'free' },
          { title: 'Checkout', route: '/checkout', caption: 'Submit order', tier: 'prem' },
        ],
      },
    ],
    loops: [
      {
        name: 'Purchase loop',
        tier: 'core',
        when: 'per session',
        steps: ['Browse', 'Add to cart', { t: 'Sync badge', gap: true }, 'Checkout'],
        note: 'Core buying loop. Gap: cart badge stays stale.',
      },
      {
        name: 'Team invite',
        tier: 'multi-user',
        when: 'weekly',
        steps: ['Share link', 'Collaborator joins'],
        note: 'Shared cart review.',
      },
    ],
    cadence: [
      { when: 'Day 0', chips: [{ text: 'First purchase', tier: 'free' }] },
      { when: 'Weekly', chips: [{ text: 'Restock reminder', gap: true }] },
    ],
    mechanics: {
      invariants: { title: 'Invariants', items: ['Prices stay in USD'] },
      neverDoes: { title: 'Guardrails', items: ['Never charges without confirmation'] },
      limits: [{ value: '20', label: 'items per order' }],
    },
    questions: [
      { question: 'What currency do prices use?', answer: 'USD' },
    ],
  };
}

test('buildProductMap compiles product-book.json and decisions.jsonl without scraping markdown', () => {
  const map = buildProductMap({
    productName: 'demo',
    book: sampleBook(),
    decisions: [decision()],
  });
  assertProductMap(map);
  assert.equal(map.product, 'Buggy Shop');
  assert.ok(map.nodes.some((n) => n.type === 'feature' && n.title === 'Add to cart'));
  assert.ok(map.nodes.some((n) => n.type === 'screen' && n.screen === '/'));
  assert.ok(map.nodes.some((n) => n.type === 'loop' && n.loopKind === 'multi-user'));
  assert.ok(map.nodes.some((n) => n.type === 'mechanic' && n.title === 'Prices stay in USD'));

  const decided = map.nodes.find((n) => n.decisionId === 'D-0001');
  assert.equal(decided.verdict, 'accept');
  assert.ok(map.edges.some((e) => e.type === 'affects' && e.from === decided.id && e.to === 'screen:/'));
  assert.ok(map.edges.some((e) => e.type === 'decided-by' && e.from === 'screen:/' && e.to === decided.id));
  assert.ok(map.edges.some((e) => e.type === 'depends-on' && e.from === 'screen:/' && e.to === 'screen:/checkout'));
  for (const edge of map.edges) {
    assert.ok(EDGE_TYPES.includes(edge.type));
    assert.notEqual(edge.from, edge.to);
  }

  const summary = renderProductSummary(map);
  assert.match(summary, /Buggy Shop/);
  assert.match(summary, /D-0001/);
  assert.match(summary, /What currency do prices use\?/);
});

test('writeProductMap compiles offline HTML, renders cleanly in Chromium, and stays on-demand only', { timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-product-map-'));
  let browser = null;
  try {
    const pw = await import('playwright');
    browser = await pw.chromium.launch({ headless: true });
  } catch {
    browser = null;
  }
  try {
    fs.mkdirSync(path.join(dir, '.ptal'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'shots'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'shots', 'stale-count.png'), PNG);
    fs.writeFileSync(path.join(dir, '.ptal', 'product-book.json'), `${JSON.stringify(sampleBook(), null, 2)}\n`);

    const ledger = path.join(dir, '.ptal', 'decisions.jsonl');
    appendDecision(ledger, decision());

    const written = writeProductMap(dir);
    assert.equal(written.changed, true);
    assert.equal(writeProductMap(dir).changed, false);
    assertProductMap(written.map);
    assert.equal(productSummaryText(dir), fs.readFileSync(written.summaryPath, 'utf8'));

    const html = fs.readFileSync(written.htmlPath, 'utf8');
    assert.match(html, /<title>Product mind map<\/title>/);
    assert.doesNotMatch(html, /<(?:script|link|img)\b[^>]+(?:src|href)="https?:/i);
    assert.match(html, /id="product-map-data"/);
    assert.match(html, /class="cmap"/);
    assert.match(html, /id="cadence"/);

    if (browser) {
      const external = [];
      const pageErrors = [];
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('request', (request) => {
        if (!request.url().startsWith('file:') && !request.url().startsWith('data:')) {
          external.push(request.url());
        }
      });
      page.on('pageerror', (error) => pageErrors.push(error.message));
      await page.goto(pathToFileURL(written.htmlPath).href);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(external, []);

      await page.locator('#zoom-in').click();
      assert.equal(await page.locator('#stage').getAttribute('data-scale'), '1.2');
      await page.locator('#zoom-out').click();
      await page.locator('#zoom-out').click();
      assert.equal(await page.locator('#stage').getAttribute('data-scale'), '0.8');
      await page.locator('#zoom-reset').click();
      assert.equal(await page.locator('#stage').getAttribute('data-scale'), '1');

      const decButton = page.locator('.node[data-node-id="decision:D-0001"]');
      await page.locator('input[data-filter="decision"]').uncheck();
      assert.equal(await decButton.isHidden(), true);
      await page.locator('input[data-filter="decision"]').check();
      assert.equal(await decButton.isVisible(), true);
      await decButton.click();
      assert.match(await page.locator('#detail-decision').innerText(), /D-0001/);
      assert.equal(await page.locator('#detail-shots [data-shot="shots/stale-count.png"]').count(), 1);
      await page.locator('#detail-shots img').waitFor();
      assert.equal(await page.locator('#detail-shots img').evaluate((img) => img.naturalWidth), 1);

      await page.locator('.node[data-node-id="screen:/"]').click();
      const linked = await page.locator('#detail-decisions [data-decision]').evaluateAll((els) => els.map((el) => el.getAttribute('data-decision')));
      assert.ok(linked.includes('D-0001'), linked.join(','));
      assert.equal(await page.locator('#loopGrid .loop').count(), 2);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(external, []);
    }

    const current = readDecisions(ledger).find((entry) => entry.id === 'D-0001');
    const beforeAppend = fs.readFileSync(written.jsonPath, 'utf8');
    appendDecision(ledger, {
      ...current,
      verdict: 'defer-human',
      reason: 'product-call',
      rationale: 'A person wants another look at the cart count.',
      decided_by: 'human:yarolegovich',
      action: 'override',
      date: '2026-12-17',
    }, { writer: 'human' });
    // Appending a decision must NOT auto-refresh the mind map.
    assert.equal(fs.readFileSync(written.jsonPath, 'utf8'), beforeAppend);

    const rebuilt = runCli(['mind-map', '--dir', dir]);
    assert.equal(rebuilt.status, 0, rebuilt.stderr);
    const refreshed = JSON.parse(fs.readFileSync(written.jsonPath, 'utf8'));
    const again = refreshed.nodes.filter((node) => node.decisionId === 'D-0001');
    assert.equal(again.length, 1);
    assert.equal(again[0].verdict, 'defer-human');
    assert.equal(again[0].final, true);
    assert.match(again[0].summary, /History has 2 lines/);
  } finally {
    if (browser) await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mind-map help is on the CLI and is on-demand only', () => {
  const help = runCli(['mind-map', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /product-summary\.md/);
  assert.match(help.stdout, /on-demand/i);
  assert.match(runCli(['help']).stdout, /mind-map/);
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./product-map'], './src/product-map.mjs');
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/ptal/SKILL.md'), 'utf8');
  assert.match(skill, /product-summary\.md/);
  const mindMapSkill = fs.readFileSync(path.join(repoRoot, 'skills/ptal-mind-map/SKILL.md'), 'utf8');
  assert.match(mindMapSkill, /npx ptal mind-map/);
  const cli = fs.readFileSync(path.join(repoRoot, 'docs/cli.md'), 'utf8');
  assert.match(cli, /ptal mind-map/);
});

test('mind-map handles --run-dir, bad product-book.json, null entries, empty features[], missing shots, and accessible shot buttons (F-0016, F-0017)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-mm-edge-'));
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-mm-run-'));
  try {
    fs.mkdirSync(path.join(dir, '.ptal'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'shots'), { recursive: true });
    fs.writeFileSync(path.join(runDir, 'shots', 'from-run.png'), PNG);

    // 1. Bad JSON fails CLI non-zero
    fs.writeFileSync(path.join(dir, '.ptal', 'product-book.json'), '{not valid json');
    const badRes = runCli(['mind-map', '--dir', dir], dir);
    assert.equal(badRes.status, 1);
    assert.match(badRes.stderr, /not valid JSON/i);

    // 2. Null entries, empty features: [] fallback to conceptFlow.columns, --run-dir shot, missing shot -> .phone-wire
    const messyBook = {
      product: 'Edge App',
      headline: 'Edge',
      features: [],
      stats: [null, { value: '1', label: 'stat' }],
      conceptFlow: {
        columns: [
          null,
          { heading: 'IN', nodes: [null, { title: 'Flow Feature', sub: 'from conceptFlow' }] },
        ],
      },
      firstRun: [
        null,
        { title: 'Existing Shot', route: '/ok', shot: 'shots/from-run.png' },
        { title: 'Missing Shot', route: '/missing', shot: 'shots/nope.png' },
      ],
      surfaces: [
        null,
        { group: 'Main', items: [null, { title: 'Card', route: '/card', shot: 'shots/nope.png' }] },
      ],
      loops: [null, { name: 'Loop A', steps: [null, 'Step 1'] }],
      cadence: [null, { when: 'Day 1', chips: [null, { text: 'Chip' }] }],
      mechanics: {
        plans: { tiers: ['Free'], rows: [null, { feature: 'F1', vals: ['●'] }] },
        pipeline: { stages: [null, 'Stage 1'] },
        invariants: { items: [null, 'Always safe'] },
        limits: [null, { value: '10', label: 'max' }],
        neverDoes: { items: [null, 'Never breaks'] },
      },
    };
    fs.writeFileSync(path.join(dir, '.ptal', 'product-book.json'), JSON.stringify(messyBook, null, 2));

    const okRes = runCli(['mind-map', '--dir', dir, '--run-dir', runDir], dir);
    assert.equal(okRes.status, 0, okRes.stderr);

    const mapJson = JSON.parse(fs.readFileSync(path.join(dir, '.ptal', 'product-map.json'), 'utf8'));
    assert.ok(mapJson.nodes.some((n) => n.type === 'feature' && n.title === 'Flow Feature'));

    const html = fs.readFileSync(path.join(dir, '.ptal', 'product-map.html'), 'utf8');
    // Shot from --run-dir is inlined and wrapped in an accessible <button>
    assert.match(html, /<button type="button" class="phone-shot-btn"[^>]*><img src="data:image\/png;base64,/);
    // Missing shot is NOT emitted as a broken <img>; renders .phone-wire instead
    assert.doesNotMatch(html, /<img[^>]+shots\/nope\.png/);
    assert.match(html, /class="phone-wire"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
