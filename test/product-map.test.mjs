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
  answerFromSummaryOnly,
  assertProductMap,
  buildProductMap,
  productSummaryText,
  renderProductSummary,
  writeProductMap,
} from '../src/product-map.mjs';

function fingerprintOf(item) {
  return {
    kind: item.kind,
    screen: item.screen,
    component: item.component,
    lens: item.lens,
    claim: item.claim,
    direction: item.direction,
  };
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shopRoot = path.join(repoRoot, 'examples/buggy-shop');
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
    id: 'D-0007',
    fingerprint: {
      kind: 'correctness',
      screen: '/a',
      component: 'form.draft',
      lens: 'correctness',
      claim: 'reload loses the draft',
      direction: 'keep-draft',
    },
    verdict: 'accept',
    reason: 'reproduced',
    rationale: 'The draft is gone after reload.',
    evidence: ['shots/draft.png'],
    advocate_position: 'concede',
    decided_by: 'judge',
    run_id: 'run-fixture',
    commit: 'abc123',
    code_refs: ['app/draft.js:4'],
    reopen_if: [],
    date: '2026-12-17',
    ...overrides,
  };
}

test('answerFromSummaryOnly reads only the questions section', () => {
  const summary = [
    '# Product summary',
    '',
    'Guest prices stay in USD.',
    '',
    '## Questions',
    '',
    '1. What currency do guest prices use?',
    '   USD',
    '',
    '2. What is missing?',
    '',
  ].join('\n');
  assert.equal(answerFromSummaryOnly(summary, 'What currency do guest prices use?'), 'USD');
  assert.equal(answerFromSummaryOnly(summary, 'What is missing?'), '');
  assert.equal(answerFromSummaryOnly('no questions here', 'What currency do guest prices use?'), '');
});

test('nav cycles, a self-loop, and a multi-user scenario become loops', () => {
  const map = buildProductMap({
    productName: 'demo',
    journeys: '## Planted bugs\n\n- reload loses the draft\n',
    byDesign: '- Drafts stay on the device.\n',
    scenarios: [
      '## 1. invite',
      '',
      '- Id: `invite`',
      '- Interaction: yes',
      '- Actors: alice, bob',
      '',
      '### Expected effects',
      '',
      '- Bob sees the invite',
      '',
    ].join('\n'),
    navGraph: {
      nodes: [
        { id: 'a', route: '/a', entry: true, deadEnd: false },
        { id: 'b', route: '/b', entry: false, deadEnd: false },
        { id: 'c', route: '/c', entry: false, deadEnd: false },
      ],
      edges: [
        { from: 'a', to: 'a', action: 'reload', count: 3 },
        { from: 'a', to: 'b', action: 'open', count: 1 },
        { from: 'b', to: 'c', action: 'next', count: 1 },
        { from: 'c', to: 'b', action: 'back', count: 1 },
      ],
    },
    decisions: [decision()],
  });
  assertProductMap(map);
  assert.equal(map.nodes.filter((node) => node.type === 'loop' && node.loopKind === 'retention' && /\/a/.test(node.summary)).length > 0, true);
  const side = map.nodes.find((node) => node.type === 'loop' && node.loopKind === 'retention' && node.summary.includes('/b') && node.summary.includes('/c'));
  assert.ok(side, JSON.stringify(map.nodes.filter((node) => node.type === 'loop'), null, 2));
  const core = map.nodes.find((node) => node.type === 'loop' && node.loopKind === 'core' && node.summary.includes('/a') && node.summary.includes('/b'));
  assert.ok(core);
  const invite = map.nodes.find((node) => node.id === 'loop:invite');
  assert.equal(invite.loopKind, 'multi-user');
  assert.match(invite.summary, /Bob sees the invite/);
  const decided = map.nodes.find((node) => node.decisionId === 'D-0007');
  assert.equal(decided.verdict, 'accept');
  assert.ok(map.edges.some((edge) => edge.type === 'affects' && edge.from === decided.id && edge.to === 'screen:/a'));
  assert.ok(map.edges.some((edge) => edge.type === 'decided-by' && edge.to === decided.id));
  assert.ok(map.edges.some((edge) => edge.type === 'part-of'));
  assert.ok(map.edges.some((edge) => edge.type === 'depends-on' && edge.label === 'open'));
  for (const edge of map.edges) {
    assert.ok(EDGE_TYPES.includes(edge.type));
    assert.notEqual(edge.from, edge.to);
  }
  const summary = renderProductSummary(map);
  const narrative = summary.split(/^## Questions$/m)[0];
  for (const question of map.questions) {
    assert.equal(question.supported, true, question.question);
    assert.ok(narrative.includes(question.answer), question.answer);
    assert.equal(answerFromSummaryOnly(summary, question.question), question.answer);
  }
});

test('the example shop map lists planted features, loops, and linked decisions', { timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-product-map-'));
  let browser = null;
  try {
    const pw = await import('playwright');
    browser = await pw.chromium.launch({ headless: true });
  } catch {
    browser = null;
  }
  try {
    fs.cpSync(shopRoot, dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ptal', 'app-model.md'),
      [
        '# App model — buggy-shop',
        '',
        '## Product',
        '',
        'A small demo storefront with cart and checkout flows.',
        '',
        '## Entities',
        '',
        '- **Add to cart** — adds Trail Mug via POST /api/cart and updates the cart line.',
        '- **Checkout** — submits POST /api/checkout from the Place order CTA.',
        '',
      ].join('\n'),
    );

    const runDir = path.join(dir, '.ptal', 'runs', 'fixture');
    const graphDir = path.join(runDir, 'design-review-shots');
    fs.mkdirSync(graphDir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'shots'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'shots', 'stale-count.png'), PNG);
    const nav = {
      version: 1,
      kind: 'ptal.nav-graph',
      nodes: [
        { id: 'home', route: '/', entry: true, deadEnd: false, shot: 'shots/stale-count.png' },
        { id: 'fix', route: '/?fix=lift-cta', entry: false, deadEnd: true, shot: 'shots/stale-count.png' },
      ],
      edges: [
        { from: 'home', to: 'fix', action: 'click Place order', count: 2 },
      ],
      entryPoints: ['home'],
      deadEnds: ['fix'],
    };
    fs.writeFileSync(path.join(graphDir, 'nav-graph.json'), `${JSON.stringify(nav, null, 2)}\n`);
    const spec = JSON.parse(fs.readFileSync(path.join(dir, '.ptal', 'review.json'), 'utf8'));
    const items = [...spec.accept, ...spec.reject];
    fs.writeFileSync(path.join(runDir, 'findings.jsonl'), `${JSON.stringify({
      id: 'F-0001',
      slot: 'user-primary',
      scenario: 'user-primary',
      step: 'add',
      category: 'correctness',
      severity: 'P0',
      observed: 'Cart count stayed 0',
      expected: 'Cart count is 1',
      why_it_matters: 'The cart looks empty',
      suggested_fix: 'Paint the server count',
      risk: 'None',
      evidence: { screenshots: ['shots/stale-count.png'], netlog_ids: [], log_refs: [] },
      fingerprint: fingerprintOf(spec.accept[0]),
      status: 'accepted',
      decision_ref: 'D-0001',
      advocate: null,
    })}\n`);

    const ledger = path.join(dir, '.ptal', 'decisions.jsonl');
    items.forEach((item, index) => {
      const rejecting = spec.reject.includes(item);
      appendDecision(ledger, {
        id: `D-${String(index + 1).padStart(4, '0')}`,
        fingerprint: fingerprintOf(item),
        verdict: rejecting ? 'reject' : 'accept',
        reason: item.reason || 'reproduced',
        rationale: item.claim,
        evidence: ['shots/stale-count.png'],
        advocate_position: item.reason || 'concede',
        decided_by: 'judge',
        run_id: 'run-fixture',
        commit: 'abc123',
        code_refs: ['public/app.js'],
        reopen_if: [],
        date: '2026-12-17',
      });
    });

    const written = writeProductMap(dir);
    assert.equal(written.changed, true);
    assert.equal(writeProductMap(dir).changed, false);
    const map = written.map;
    assertProductMap(map);
    const featureText = map.nodes.filter((node) => node.type === 'feature').map((node) => `${node.title} ${node.summary}`).join('\n');
    for (const planted of ['Stale cart count', 'HTML 502', 'fixed tab bar', 'mid-word', 'Add to cart']) {
      assert.ok(featureText.includes(planted), planted);
    }
    for (const name of ['user-primary', 'chaos-network', 'iphone-se']) {
      const loop = map.nodes.find((node) => node.type === 'loop' && node.title === name);
      assert.ok(loop, name);
      assert.equal(loop.loopKind, 'core');
    }
    assert.match(map.nodes.find((node) => node.title === 'user-primary').summary, /Trail Mug/);
    assert.match(map.nodes.find((node) => node.title === 'chaos-network').summary, /html-502/);
    assert.match(map.nodes.find((node) => node.title === 'iphone-se').summary, /lift-cta/);
    assert.ok(map.edges.some((edge) => edge.type === 'depends-on' && edge.label === 'click Place order' && edge.count === 2));

    assert.equal(map.nodes.filter((node) => node.type === 'decision').length, 6);
    for (const node of map.nodes.filter((node) => node.type === 'decision')) {
      assert.match(node.decisionId, /^D-\d{4}$/);
      assert.equal(map.nodes.filter((item) => item.decisionId === node.decisionId).length, 1);
      assert.ok(map.edges.some((edge) => edge.type === 'affects' && edge.from === node.id), node.decisionId);
      assert.ok(map.edges.some((edge) => edge.type === 'decided-by' && edge.to === node.id), node.title);
    }
    const stale = map.nodes.find((node) => node.decisionId === 'D-0001');
    assert.equal(stale.title, 'cart count stays 0 after a successful add');
    assert.ok(map.edges.some((edge) => edge.type === 'affects' && edge.from === stale.id && edge.to === 'screen:/'));
    const lift = map.nodes.find((node) => node.title === 'lift Place order above the tab bar');
    assert.ok(map.edges.some((edge) => edge.type === 'affects' && edge.from === lift.id && edge.to === 'screen:/?fix=lift-cta'));
    assert.ok(stale.findings.some((finding) => finding.id === 'F-0001'));
    assert.ok(stale.screenshots.includes('shots/stale-count.png'));

    const seeded = JSON.parse(fs.readFileSync(path.join(shopRoot, '.ptal/product-questions.json'), 'utf8')).questions;
    assert.equal(seeded.length, 5);
    assert.equal(map.questions.length, 5);
    const summary = fs.readFileSync(written.summaryPath, 'utf8');
    const narrative = summary.split(/^## Questions$/m)[0];
    for (const question of seeded) {
      assert.ok(narrative.includes(question.answer), question.answer);
      assert.equal(answerFromSummaryOnly(summary, question.question), question.answer);
    }
    assert.equal(productSummaryText(dir), summary);

    const html = fs.readFileSync(written.htmlPath, 'utf8');
    assert.match(html, /<title>Product mind map<\/title>/);
    assert.doesNotMatch(html, /<(?:script|link|img)\b[^>]+(?:src|href)="https?:/i);
    assert.match(html, /id="product-map-data"/);

    if (browser) {
      const external = [];
      const pageErrors = [];
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('request', (request) => {
        if (!request.url().startsWith('file:')) external.push(request.url());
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

      const staleButton = page.locator(`.node[data-node-id="${stale.id}"]`);
      await page.locator('input[data-filter="decision"]').uncheck();
      assert.equal(await staleButton.isHidden(), true);
      await page.locator('input[data-filter="decision"]').check();
      assert.equal(await staleButton.isVisible(), true);
      await staleButton.click();
      assert.match(await page.locator('#detail-decision').innerText(), /D-0001/);
      assert.equal(await page.locator('#detail-findings [data-finding="F-0001"]').count(), 1);
      assert.equal(await page.locator('#detail-shots [data-shot="shots/stale-count.png"]').count(), 1);
      await page.locator('#detail-shots img').waitFor();
      assert.equal(await page.locator('#detail-shots img').evaluate((img) => img.naturalWidth), 1);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(external, []);

      const feature = map.nodes.find((node) => node.type === 'feature' && node.summary.includes('Stale cart count'));
      await page.locator(`.node[data-node-id="${feature.id}"]`).click();
      const linked = await page.locator('#detail-decisions [data-decision]').evaluateAll((els) => els.map((el) => el.getAttribute('data-decision')));
      assert.ok(linked.includes('D-0001'), linked.join(','));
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
    assert.doesNotMatch(again[0].id, /line/i);
  } finally {
    if (browser) await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mind-map help is on the CLI and is on-demand only', async () => {
  const help = runCli(['mind-map', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /product-summary.md/);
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
