import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { renderReportHtml } from '../src/findings-report.mjs';

import { curateScreenshots } from '../src/dedup.mjs';
import {
  reviewImageHref,
  writeDesignReviewHtml,
} from '../src/design-review-html.mjs';
import {
  buildProductMap,
  renderProductMapHtml,
  writeProductMap,
} from '../src/product-map.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(repoRoot, 'bin/ptal.mjs');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function assertValidInlineScripts(html, label) {
  let count = 0;
  for (const m of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
    if (/type="application\/json"/i.test(m[0])) {
      JSON.parse(m[1]);
      continue;
    }
    count += 1;
    new vm.Script(m[1], { filename: `${label}-${count}.js` });
  }
  assert.ok(count >= 1, `${label} must include at least one inline script`);
}

test('design review HTML renders side-by-side preview, comments, copy button, and single script', () => {
  const runDir = tempDir('ptal-dr-unit-');
  try {
    const shotsDir = path.join(runDir, 'design-review-shots');
    fs.mkdirSync(path.join(runDir, 'shots'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'proposals'), { recursive: true });
    fs.writeFileSync(path.join(runDir, 'shots', 'before.png'), PNG);
    fs.writeFileSync(path.join(runDir, 'shots', 'after.png'), PNG);
    fs.writeFileSync(
      path.join(runDir, 'proposals', 'sheet.html'),
      '<!doctype html><html><body><h1>New sheet</h1></body></html>',
    );
    fs.writeFileSync(path.join(runDir, 'design-assessment.md'), '# Assessment\n\nClean layout.\n');

    // Bare array input and NO nav-graph.json
    const doc = [
      {
        id: 'DF-0001',
        tier: 'tactical',
        dimension: 'layout',
        title: 'Enlarge Pay button',
        proposal: 'Make Pay 44x44px.',
        rationale: 'Too small on touch screens.',
        risk: 'May wrap on 320px.',
        steps: [
          'Open `/cart` on `390x844`.',
          'Tap near the top edge of `PayButton` (`src/Cart.jsx:42`).',
        ],
        caveat: 'Desktop pointer clicks are unaffected.',
        before: 'shots/before.png',
        after: 'shots/after.png',
      },
      {
        tier: 'radical',
        title: 'Move delete into </script><img src=x onerror=alert(1)> sheet',
        proposal: 'Open a confirmation sheet.',
        mockup: 'proposals/sheet.html',
        tasteOnly: true,
      },
      {
        tier: 'tactical',
        dimension: 'copy',
        title: 'Improve unknown-command CLI error hint',
        proposal: 'Print actionable hint to stderr and exit 2.',
        beforeText: '$ my-cli bogus\nunknown command: bogus (exit 0)',
        afterText: '$ my-cli bogus\nerror: unknown command "bogus". Run "my-cli --help". (exit 2)',
      },
    ];
    const findingsPath = path.join(shotsDir, 'design-findings.json');
    fs.mkdirSync(shotsDir, { recursive: true });
    fs.writeFileSync(findingsPath, JSON.stringify(doc, null, 2));

    const written = writeDesignReviewHtml({
      runDir,
      outputDir: shotsDir,
      title: 'SplitTab Review',
    });
    const html = written.html;

    assert.equal(html.split('<script').length - 1, 1, 'must stay a single inline script tag');
    assertValidInlineScripts(html, 'design-review');
    assert.match(html, /SplitTab Review/);
    assert.match(html, /data-compare="side" aria-pressed="true"/);
    assert.match(html, /data-compare="slider" aria-pressed="false"/);
    assert.match(html, /id="copy-feedback"/);
    assert.match(html, /id="theme-toggle"/);
    assert.match(html, /class="slider-divider"/);
    assert.match(html, /class="slider-knob"/);
    assert.doesNotMatch(html, /id="graph"/);
    assert.match(html, /class="decision-select"/);
    assert.match(html, /class="change-comment"/);
    assert.match(html, /class="slider"/);
    assert.match(html, /class="mockup-frame"/);
    assert.match(html, /class="trace-details"/);
    assert.match(html, /<code>src\/Cart\.jsx:42<\/code>/);
    assert.match(html, /Desktop pointer clicks are unaffected\./);
    assert.match(html, /Taste-only default/);
    assert.match(html, /Clean layout\./);
    assert.doesNotMatch(html, /<img src=x onerror=alert\(1\)>/);
    assert.match(html, /Move delete into &lt;\/script&gt;&lt;img src=x onerror=alert\(1\)&gt; sheet/);
    assert.match(html, /class="text-preview"/);
    assert.match(html, /unknown command: bogus/);
    assert.doesNotMatch(html, /<(?:img|script|link|source|iframe)\b[^>]+(?:src|href)="https?:/i);

    // Inline asset verification when writing outside runDir with --no-serve
    const outTmp = path.join(runDir, '..', `ptal-dr-standalone-${Date.now()}.html`);
    const standalone = writeDesignReviewHtml({
      runDir,
      outputDir: shotsDir,
      outPath: outTmp,
      inlineOutsideRun: true,
    });
    assert.match(standalone.html, /data:image\/png;base64,/);
    assert.match(standalone.html, /srcdoc="[^"]*New sheet/);
    fs.rmSync(outTmp, { force: true });
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('design review HTML resolves assets relative to findings dir, object regressions, and inline judge/advocate', () => {
  const runDir = tempDir('ptal-dr-inline-');
  const outFile = path.join(os.tmpdir(), `ptal-dr-inline-out-${Date.now()}.html`);
  try {
    const shotsDir = path.join(runDir, 'design-review-shots');
    fs.mkdirSync(shotsDir, { recursive: true });
    fs.writeFileSync(path.join(shotsDir, 'b.png'), PNG);
    fs.writeFileSync(path.join(shotsDir, 'a.png'), PNG);
    fs.writeFileSync(path.join(shotsDir, 'se.png'), PNG);
    fs.writeFileSync(path.join(shotsDir, 'design-findings.json'), JSON.stringify([
      {
        id: 'DF-1',
        title: 'Fix button',
        route: '/dashboard',
        before: 'b.png',
        after: 'a.png',
        regressions: [{ viewport: 'iphone-se', screenshot: 'se.png', note: 'wraps' }],
        advocate: { position: 'fix-regresses', argument: 'Wraps on 375px.' },
        judge: { verdict: 'accept-modified', rationale: 'Use hitSlop.' },
      },
    ]));
    const written = writeDesignReviewHtml({
      runDir,
      outputDir: shotsDir,
      outPath: outFile,
      inlineOutsideRun: true,
    });
    assert.equal(written.model.counts.counterCases, 1);
    assert.equal((written.html.match(/src="data:image\/png;base64,/g) || []).length, 3);
    assert.match(written.html, /data-verdict="accept-modified"/);
    assert.match(written.html, /Wraps on 375px\./);
    assert.match(written.html, /\/dashboard/);
    assertValidInlineScripts(written.html, 'design-review-inline');
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
    fs.rmSync(outFile, { force: true });
  }
});

test('reviewImageHref drops remote URLs and parent traversal', () => {
  const runDir = tempDir('ptal-dr-href-');
  const htmlDir = path.join(runDir, 'design-review-shots');
  try {
    assert.equal(reviewImageHref('https://evil.example/a.png', { runDir, htmlDir }), null);
    assert.equal(reviewImageHref('javascript:alert(1)', { runDir, htmlDir }), null);
    assert.equal(reviewImageHref('../../etc/passwd', { runDir, htmlDir }), null);
    assert.equal(reviewImageHref('shots/a.png', { runDir, htmlDir }), '../shots/a.png');
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('CLI report --design --no-serve writes unique /tmp paths without overwriting', () => {
  const runDir = tempDir('ptal-dr-cli-');
  try {
    const shotsDir = path.join(runDir, 'design-review-shots');
    fs.mkdirSync(shotsDir, { recursive: true });
    fs.writeFileSync(
      path.join(shotsDir, 'design-findings.json'),
      JSON.stringify([{ title: 'Tighten card padding', proposal: 'Use 16px.' }]),
    );
    const r1 = spawnSync(process.execPath, [
      cli, 'report', '--design', '--run-dir', runDir, '--title', 'Demo Design', '--no-serve',
    ], { cwd: repoRoot, encoding: 'utf8' });
    const r2 = spawnSync(process.execPath, [
      cli, 'report', '--design', '--run-dir', runDir, '--title', 'Demo Design', '--no-serve',
    ], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(r2.status, 0, r2.stderr);
    const p1 = /Page:\s+(.+)/.exec(r1.stdout)?.[1]?.trim();
    const p2 = /Page:\s+(.+)/.exec(r2.stdout)?.[1]?.trim();
    assert.ok(p1 && p2 && p1 !== p2, `expected two unique paths, got ${p1} and ${p2}`);
    assert.ok(p1.startsWith(path.join(os.tmpdir(), 'ptal-reports')));
    assert.ok(fs.existsSync(p1) && fs.existsSync(p2));
    fs.rmSync(p1, { force: true });
    fs.rmSync(p2, { force: true });
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('product mind-map HTML renders offline overview with preserved inspector hooks', () => {
  const map = buildProductMap({
    productName: 'SplitTab',
    journeys: '## Core journeys\n\n- Add an expense\n',
    byDesign: '- Currency stays USD.\n',
    navGraph: {
      nodes: [
        { id: 'home', route: '/', title: 'Expenses', entry: true, deadEnd: false },
        { id: 'balances', route: '/balances', title: 'Balances', entry: false, deadEnd: false },
      ],
      edges: [
        { from: 'home', to: 'balances', action: 'tap Balances', count: 2 },
        { from: 'balances', to: 'home', action: 'tap Expenses', count: 1 },
      ],
    },
    decisions: [
      {
        id: 'D-0001',
        fingerprint: { kind: 'correctness', screen: '/', component: 'card', lens: 'correctness', claim: 'stale total', direction: 'sync' },
        verdict: 'accept',
        reason: 'reproduced',
        rationale: 'Total should update after add.',
        evidence: [],
      },
    ],
  });
  const html = renderProductMapHtml(map);
  assertValidInlineScripts(html, 'product-map');
  assertValidInlineScripts(renderReportHtml({ title: 'QA', items: [] }), 'qa-report');
  assert.match(html, /<title>Product mind map<\/title>/);
  assert.match(html, /SplitTab/);
  assert.match(html, /id="product-map-data"/);
  assert.match(html, /id="concept"/);
  assert.match(html, /id="screens"/);
  assert.match(html, /id="loops"/);
  assert.match(html, /id="mechanics"/);
  assert.match(html, /id="zoom-in"/);
  assert.match(html, /id="zoom-out"/);
  assert.match(html, /id="zoom-reset"/);
  assert.match(html, /id="stage"/);
  assert.match(html, /id="detail"/);
  assert.match(html, /data-filter="decision"/);
  assert.match(html, /D-0001/);
  assert.match(html, /id="loopGrid"/);
  assert.match(html, /<dialog id="zoom">/);
  assert.doesNotMatch(html, /<(?:script|link|img)\b[^>]+(?:src|href)="https?:/i);

  // Confirm escaping of < in embedded JSON
  const xssMap = buildProductMap({ productName: '</script><script>alert(1)</script>' });
  const xssHtml = renderProductMapHtml(xssMap);
  assert.doesNotMatch(xssHtml, /<script>alert\(1\)<\/script>/);
  assert.match(xssHtml, /\\u003c\/script>/);
});

test('product mind-map renders full Product Book sections from .ptal/product-book.json offline', () => {
  const dir = tempDir('ptal-product-book-');
  try {
    fs.mkdirSync(path.join(dir, '.ptal'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ptal/product-book.json'),
      JSON.stringify(
        {
          headline: 'Fast team budgets\nwithout spreadsheets',
          lede: 'Add expenses in seconds. Shared balances, reminders, and guardrails stay in sync.',
          stats: [
            { value: '2', label: 'plans: Free, Pro' },
            { value: '0', label: 'sign-ins before first split' },
          ],
          conceptFlow: {
            title: 'What goes in, what comes out',
            columns: [
              { heading: 'YOU ENTER', nodes: [{ title: 'Expenses', sub: 'amount, split', tier: 'free' }] },
              {
                heading: 'ENGINE',
                nodes: [{ title: 'Balance solver', sub: 'min transfers', tier: 'core' }],
                rails: { title: 'Safety rails', sub: 'no double charges' },
              },
              { heading: 'YOU GET', nodes: [{ title: 'Settlement plan', sub: '1-tap settle', tier: 'prem' }] },
              { heading: 'DAILY USE', nodes: [{ title: 'Today', sub: 'who owes whom', tier: 'core' }] },
            ],
            feedback: 'monthly reminders · settled receipts',
          },
          firstRun: [
            { title: 'Welcome', caption: 'free to start', tier: 'free' },
            { title: 'First split', caption: 'add 1 expense', tier: 'free' },
          ],
          surfaces: [
            {
              group: 'Today',
              subtitle: 'daily balances',
              items: [{ title: 'Overview', caption: 'net balance', tier: 'free', badge: 'Free', route: '/' }],
            },
          ],
          loops: [
            {
              name: 'Weekly settle',
              tier: 'prem',
              when: 'weekly',
              steps: ['Add expenses', 'Review balance', { t: 'Auto-remind', gap: true }, 'Settle up'],
              note: 'Core settlement loop. Gap: no automatic reminder yet.',
            },
          ],
          cadence: [
            { when: 'Day 0', chips: [{ text: 'First expense', tier: 'free' }] },
            { when: 'Weekly', chips: [{ text: 'Balance digest', tier: 'prem' }, { text: 'No push nudge', gap: true }] },
          ],
          mechanics: {
            plans: {
              tiers: ['Free', 'Pro'],
              rows: [{ feature: 'Basic splits', values: ['●', '●'] }, { feature: 'Auto-settle', values: ['lock', '●'] }],
              footnote: 'Server enforces plan checks.',
            },
            pipeline: {
              title: 'How a balance gets made',
              stages: [{ title: 'App', detail: 'POST /expense' }, { title: 'Server', detail: 'recomputes ledger' }],
            },
            invariants: { title: 'Idempotency', items: ['Duplicate POST keys are ignored'] },
            limits: [{ value: '50', label: 'expenses / day (Free)' }],
            neverDoes: { title: 'Hard guardrails', items: ['Never initiates bank transfers without explicit confirmation'] },
          },
        },
        null,
        2,
      ),
    );
    const written = writeProductMap(dir);
    const html = fs.readFileSync(written.htmlPath, 'utf8');
    assertValidInlineScripts(html, 'product-book');
    assert.match(html, /Fast team budgets<br>without spreadsheets/);
    assert.match(html, /class="cmap"/);
    assert.match(html, /Safety rails/);
    assert.match(html, /monthly reminders/);
    assert.match(html, /class="flow"/);
    assert.match(html, /id="cadence"/);
    assert.match(html, /Return triggers on one timeline/);
    assert.match(html, /How a balance gets made/);
    assert.match(html, /Hard guardrails/);
    assert.match(html, /Gap today/);
    assert.doesNotMatch(html, /<(?:script|link|img)\b[^>]+(?:src|href)="https?:/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeProductMap generates all four files cleanly on a minimal repo', () => {
  const dir = tempDir('ptal-pm-unit-');
  try {
    fs.mkdirSync(path.join(dir, '.ptal'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ptal', 'by-design.md'), '- Guest mode only.\n');
    const written = writeProductMap(dir);
    assert.ok(fs.existsSync(written.jsonPath));
    assert.ok(fs.existsSync(written.markdownPath));
    assert.ok(fs.existsSync(written.htmlPath));
    assert.ok(fs.existsSync(written.summaryPath));
    const again = writeProductMap(dir);
    assert.equal(again.changed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('curateScreenshots collapses repeated layout audit warnings in INDEX.md', () => {
  const dir = tempDir('ptal-dedup-unit-');
  try {
    const shots = path.join(dir, 'shots', 'u');
    const out = path.join(dir, 'design-review-shots');
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, '01-cal.png'), PNG);
    fs.writeFileSync(path.join(shots, '01-cal.meta.json'), JSON.stringify({
      route: '/calendar',
      layoutAudit: Array.from({ length: 12 }, (_, i) => ({
        severity: 'warn',
        rule: 'small-tap-target',
        message: `Day ${i + 1} is 36x43px`,
      })),
    }));
    curateScreenshots({ inputDir: dir, outputDir: out });
    const index = fs.readFileSync(path.join(out, 'INDEX.md'), 'utf8');
    assert.match(index, /12× `small-tap-target`/);
    assert.match(index, /\(\+11 more in sidecar\)/);
    assert.doesNotMatch(index, /small-tap-target`, `small-tap-target`/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
