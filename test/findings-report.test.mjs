import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  renderReportHtml,
  serveReport,
  uniqueReportPath,
  writeFindingsReport,
} from '../src/findings-report.mjs';
import { appendRejection, readRejections } from '../src/rejections.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(repoRoot, 'bin/ptal.mjs');

function tempDir(prefix = 'ptal-report-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('writeFindingsReport renders compact UI, 2-paragraph What/Why, Fix/Risks, decisions, and Copy button', () => {
  const dir = tempDir();
  try {
    const inputFile = path.join(dir, 'input.json');
    const existingMd = path.join(dir, 'report.md');
    fs.writeFileSync(existingMd, '# Keep my hand-written report\n');
    fs.writeFileSync(inputFile, JSON.stringify({
      title: 'SplitTab QA',
      note: 'Code-only pass; no screenshots.',
      cujs: [
        { id: 'add-expense', title: 'Add expense flow', slot: 'alice', status: 'issue', notes: 'Total stays stale' },
        { id: 'view-balances', title: 'View balances', slot: 'bob', status: 'passed' },
      ],
      items: [
        {
          id: 'DF-0001',
          severity: 'P1',
          title: 'Total stays stale after add',
          what: 'Adding an expense appends the row but leaves the summary card unchanged.',
          why: 'Users see conflicting totals and may submit twice.',
          fix: ['Use `result.summary` returned by `POST /api/expenses`.', 'Refetch on tab focus.'],
          risks: 'Verify ordering matches the server response.',
          steps: [
            { label: 'normal add', steps: ['Submit form in `src/App.jsx:60`.', 'Summary stays stale.'] },
            { label: 'tab switch', steps: ['Return to Expenses (`src/App.jsx:53`).', 'Still stale.'] },
          ],
          caveat: 'Full reload recovers the total.',
          decision: 'fix',
          comment: 'Keep optimistic row order matching server.',
          evidence: ['src/App.jsx:58'],
          advocate: 'Conceded: real bug.',
        },
        {
          id: 'custom-id-99',
          severity: 'P2',
          title: 'Guest currency is USD only',
          observed: 'No currency switcher in Group tab.',
          why_it_matters: 'International trips must convert manually.',
          suggested_fix: 'Add a currency picker.',
          extraField: 'ignored gracefully',
        },
      ],
    }));

    const out1 = writeFindingsReport({ inputFile, runDir: dir });
    const out2 = writeFindingsReport({ inputFile, runDir: dir });
    assert.notEqual(out1.htmlPath, out2.htmlPath, 'must never overwrite previous reports');
    assert.ok(out1.htmlPath.startsWith(path.join(os.tmpdir(), 'ptal-reports')));
    assert.equal(fs.readFileSync(existingMd, 'utf8'), '# Keep my hand-written report\n', 'must not clobber report.md');

    const html = fs.readFileSync(out1.htmlPath, 'utf8');
    assert.match(html, /SplitTab QA/);
    assert.match(html, /Code-only pass; no screenshots\./);
    assert.match(html, /What &amp; Why/);
    assert.match(html, /Fix &amp; Risks/);
    assert.match(html, /class="p-what"/);
    assert.match(html, /class="p-why"/);
    assert.match(html, /class="fix-list"/);
    assert.match(html, /<code>result\.summary<\/code>/);
    assert.match(html, /Steps \(normal add\)/);
    assert.match(html, /Steps \(tab switch\)/);
    assert.match(html, /<code>src\/App\.jsx:60<\/code>/);
    assert.match(html, /Full reload recovers the total\./);
    assert.match(html, /class="p-risks"/);
    assert.match(html, /<option value="fix" selected>fix<\/option>/);
    assert.match(html, /<option value="file issue">file issue<\/option>/);
    assert.match(html, /<option value="reject">reject<\/option>/);
    assert.match(html, /Copy decisions/);
    assert.match(html, /id="theme-toggle"/);
    assert.match(html, /id="cuj-panel"/);
    assert.match(html, /Add expense flow/);
    assert.match(html, /View balances/);
    assert.match(html, /class="cuj-check"/);
    assert.match(html, /Decision &amp; Comment/);
    assert.match(html, /class="item-comment"/);
    assert.match(html, /Keep optimistic row order matching server\./);
    assert.match(html, /Comments — undecided/);
    assert.match(html, /src\/App\.jsx:58/);
    assert.match(html, /DF-0001/);
    assert.match(html, /custom-id-99/);
    // P0, P1, and P2 severity badges use distinct semantic color tokens
    assert.match(html, /\.sev-p0\s*\{[^}]*--p0-ink/);
    assert.match(html, /\.sev-p1\s*\{[^}]*--p1-ink/);
    assert.match(html, /\.sev-p2\s*\{[^}]*--p2-ink/);
    const p0Color = html.match(/--p0:\s*([^;]+);/)?.[1];
    const p1Color = html.match(/--p1:\s*([^;]+);/)?.[1];
    const p2Color = html.match(/--p2:\s*([^;]+);/)?.[1];
    assert.ok(p0Color && p1Color && p2Color);
    assert.notEqual(p0Color, p1Color);
    assert.notEqual(p1Color, p2Color);
    assert.notEqual(p0Color, p2Color);

    fs.rmSync(out1.htmlPath, { force: true });
    fs.rmSync(out2.htmlPath, { force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('uniqueReportPath never overwrites an explicit existing --out file', () => {
  const dir = tempDir();
  try {
    const target = path.join(dir, 'my-report.html');
    fs.writeFileSync(target, 'old');
    const next = uniqueReportPath({ out: target });
    assert.notEqual(next, target);
    assert.match(path.basename(next), /^my-report-[0-9a-f]{4}\.html$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renderReportHtml escapes HTML and script tags safely', () => {
  const html = renderReportHtml({
    title: '</script><script>alert(1)</script>',
    items: [
      {
        index: 0,
        id: '1',
        severity: 'P0',
        title: '<img src=x onerror=alert(1)>',
        what: 'Raw <b>html</b>',
        why: '',
        fix: '',
        risks: '',
        decision: '',
        comment: '<script>x</script>',
        reason: '',
        repro: [],
        screenshots: [],
        refs: [],
        advocate: '',
        judge: '',
        screen: '',
        category: '',
      },
    ],
  });
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(html, /<script>x<\/script>/);
  assert.doesNotMatch(html, /<img src=x onerror=alert\(1\)>/);
  assert.match(html, /\\u003c\/script>/);
});

test('appendRejection creates .ptal/rejections.md and deduplicates identical lines', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, '.ptal', 'rejections.md');
    const first = appendRejection(file, {
      severity: 'P2',
      title: 'USD only currency',
      reason: 'Intentional in v1',
      date: '2026-12-18',
    });
    assert.equal(first.appended, true);
    const second = appendRejection(file, {
      severity: 'P2',
      title: 'USD only currency',
      reason: 'Intentional in v1',
      date: '2026-12-18',
    });
    assert.equal(second.appended, false);
    const text = readRejections(file);
    assert.match(text, /# Rejected findings/);
    assert.match(text, /- \[P2\] USD only currency — Intentional in v1 _\(2026-12-18\)_/);
    assert.equal(text.split('USD only currency').length - 1, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI report --no-serve works without ptal.config.mjs and prints unique path', () => {
  const dir = tempDir();
  try {
    const input = path.join(dir, 'f.jsonl');
    fs.writeFileSync(input, `${JSON.stringify({ severity: 'P1', title: 'Stale badge', what: 'Stays 0', why: 'Confusing' })}\n`);
    const res = spawnSync(
      process.execPath,
      [cli, 'report', '--input', input, '--title', 'Smoke', '--no-serve'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    const match = res.stdout.match(/report saved: (.+\.html) \(1 findings\)/);
    assert.ok(match, res.stdout);
    assert.equal(fs.existsSync(match[1]), true);
    fs.rmSync(match[1], { force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('defer-human maps to undecided and serveReport enforces origin, size, symlink containment, and PID cleanup', async () => {
  const dir = tempDir();
  const reportsDir = path.join(dir, 'reports');
  const outside = path.join(dir, 'secret.txt');
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(outside, 'top-secret');
  fs.writeFileSync(path.join(runDir, 'ok.txt'), 'hello');
  fs.symlinkSync(outside, path.join(runDir, 'escape.txt'));

  const inputFile = path.join(runDir, 'input.json');
  fs.writeFileSync(inputFile, JSON.stringify([
    { id: '1', severity: 'P2', title: 'Taste call', verdict: 'defer-human' },
  ]));
  const written = writeFindingsReport({ inputFile, runDir, out: path.join(dir, 'out.html') });
  const html = fs.readFileSync(written.htmlPath, 'utf8');
  assert.doesNotMatch(html, /<option value="file issue" selected>/);
  assert.match(html, /<option value="" selected>/);

  const rejectionsPath = path.join(dir, 'rejections.md');
  const { server, url, pidFile } = await serveReport({
    htmlPath: written.htmlPath,
    runDir,
    rejectionsPath,
    reportsDir,
  });
  try {
    assert.ok(pidFile && fs.existsSync(pidFile), 'writes pid file while running');

    const okFile = await fetch(`${url}files/ok.txt`);
    assert.equal(okFile.status, 200);
    assert.equal(await okFile.text(), 'hello');

    const escaped = await fetch(`${url}files/escape.txt`);
    assert.equal(escaped.status, 404);

    const crossOrigin = await fetch(`${url}api/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ title: 'Should block' }),
    });
    assert.equal(crossOrigin.status, 403);

    const huge = await fetch(`${url}api/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'x'.repeat(1_200_000) }),
    });
    assert.equal(huge.status, 413);

    const accepted = await fetch(`${url}api/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url.slice(0, -1) },
      body: JSON.stringify({ title: 'Valid reject', severity: 'P2' }),
    });
    assert.equal(accepted.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    assert.equal(fs.existsSync(pidFile), false, 'removes pid file on close');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeCujs refuses screenshot traversal outside runDir', () => {
  const dir = tempDir();
  try {
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(path.join(runDir, 'shots'), { recursive: true });
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const outsidePng = path.join(dir, 'outside.png');
    const insidePng = path.join(runDir, 'shots', 'inside.png');
    fs.writeFileSync(outsidePng, png);
    fs.writeFileSync(insidePng, png);
    fs.symlinkSync(outsidePng, path.join(runDir, 'shots', 'symlink.png'));

    const inputFile = path.join(runDir, 'report-input.json');
    fs.writeFileSync(
      inputFile,
      JSON.stringify({
        title: 'Containment check',
        cujs: [
          {
            id: 'c1',
            title: 'Shots containment',
            shots: ['shots/inside.png', '../outside.png', outsidePng, 'shots/symlink.png'],
          },
        ],
        items: [{ id: 'F-1', severity: 'P2', title: 'Item' }],
      }),
    );

    const written = writeFindingsReport({ inputFile, runDir, out: path.join(dir, 'report.html') });
    const html = fs.readFileSync(written.htmlPath, 'utf8');
    assert.match(html, /shots\/inside\.png/);
    assert.doesNotMatch(html, /outside\.png/);
    assert.doesNotMatch(html, /symlink\.png/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('uniqueReportPath handles extensionless --out and existing directory cleanly (F-0011)', () => {
  const dir = tempDir('ptal-out-edge-');
  try {
    // Existing extensionless file with short name must not chop 5 chars or escape dir
    const extless = path.join(dir, 'ab');
    fs.writeFileSync(extless, 'old');
    const nextExtless = uniqueReportPath({ out: extless });
    assert.equal(path.dirname(nextExtless), dir);
    assert.match(path.basename(nextExtless), /^ab-[0-9a-f]{4}\.html$/);

    // Existing directory appends report.html and makes unique on collision
    const firstInDir = uniqueReportPath({ out: dir });
    assert.equal(firstInDir, path.join(dir, 'report.html'));
    fs.writeFileSync(firstInDir, 'first');
    const secondInDir = uniqueReportPath({ out: dir });
    assert.equal(path.dirname(secondInDir), dir);
    assert.match(path.basename(secondInDir), /^report-[0-9a-f]{4}\.html$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rejection deduplication, in-place reason update, decision override, and ledger sync work cleanly (F-0010)', async () => {
  const { recordHumanRejection, syncRejectionsFromDecisions } = await import('../src/rejections.mjs');
  const { currentDecisions, readDecisions } = await import('../src/decisions.mjs');
  const dir = tempDir('ptal-rej-reconcile-');
  try {
    const rejFile = path.join(dir, '.ptal', 'rejections.md');
    const ledgerFile = path.join(dir, '.ptal', 'decisions.jsonl');

    // Prefix-sharing distinct titles must NOT collide
    const r1 = recordHumanRejection(rejFile, { severity: 'P1\n', title: 'Login error', reason: 'Expected', date: '2026-12-21' });
    const r2 = recordHumanRejection(rejFile, { severity: 'P1', title: 'Login', reason: '', date: '2026-12-21' });
    assert.equal(r1.appended, true);
    assert.equal(r2.appended, true);
    assert.notEqual(r1.decisionId, r2.decisionId);
    const mdAfterTwo = readRejections(rejFile);
    assert.match(mdAfterTwo, /- \[P1\] Login error — Expected _\(2026-12-21\)_/);
    assert.match(mdAfterTwo, /- \[P1\] Login _\(2026-12-21\)_/);

    // Adding a reason to an existing reasonless rejection updates the bullet in place AND overrides SAME decision ID
    const r2WithReason = recordHumanRejection(rejFile, { severity: 'P1', title: 'Login', reason: 'By design', date: '2026-12-21' });
    assert.equal(r2WithReason.decisionId, r2.decisionId);
    const mdUpdated = readRejections(rejFile);
    assert.match(mdUpdated, /- \[P1\] Login — By design _\(2026-12-21\)_/);
    assert.equal(mdUpdated.match(/^- \[P1\] Login\b/gm).length, 2, 'only Login error and Login (updated in place)');
    const ledgerRows = readDecisions(ledgerFile);
    const overrideRow = ledgerRows[ledgerRows.length - 1];
    assert.equal(overrideRow.id, r2.decisionId);
    assert.equal(overrideRow.action, 'override');
    assert.equal(overrideRow.rationale, 'By design');
    assert.equal(currentDecisions(ledgerRows).length, 2);

    // Default human rejection rationale is symmetric in syncRejectionsFromDecisions
    const r3 = recordHumanRejection(rejFile, { severity: 'P2', title: 'Bare rejection', date: '2026-12-21' });
    assert.equal(r3.appended, true);
    const synced = syncRejectionsFromDecisions(ledgerFile, rejFile);
    assert.equal(synced.added, 0);
    assert.doesNotMatch(readRejections(rejFile), /Rejected during interactive PTAL report review/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('QA report detects HTTP serving at runtime for /api/reject and includes mobile/recheck CSS fixes (F-0009, F-0012, F-0017)', () => {
  const html = renderReportHtml({
    title: 'Runtime reject check',
    served: false,
    items: [{ index: 0, id: 'F-1', severity: 'P1', title: 'Bug', what: 'w', why: '', fix: '', risks: '', decision: '', comment: '', reason: '', repro: [], screenshots: [], refs: [], advocate: '', judge: '', screen: '', category: '' }],
    rechecks: [{ number: 12, title: 'Old bug', status: 'fixed', notes: 'Verified' }],
  });
  assert.match(html, /window\.location\.protocol === 'http:' \|\| window\.location\.protocol === 'https:'/);
  assert.doesNotMatch(html, /if \(!data\.served\) return;/);
  assert.match(html, /\.table-wrap\s*\{\s*position:\s*relative;\s*overflow-x:\s*auto;\s*\}/);
  assert.match(html, /td\.col-dec\s*\{\s*position:\s*relative;/);
  assert.match(html, /#recheck-panel \.cuj-top\s*\{[^}]*display:\s*flex[^}]*gap:/);
});

test('writeFindingsReport renders review-kind reports with Areas reviewed, scope/lenses metadata, and ptal-kind=review', () => {
  const dir = tempDir('ptal-review-report-');
  try {
    const inputFile = path.join(dir, 'report-input.json');
    fs.writeFileSync(inputFile, JSON.stringify({
      title: 'Repo Review',
      roundMeta: {
        kind: 'review',
        commit: 'deadbeef',
        scope: 'src/',
        lenses: ['correctness', 'security', 'performance'],
      },
      lenses: [
        { id: 'correctness', title: 'Correctness, Invariants & State Lifecycle', status: 'issue', notes: '1 finding' },
        { id: 'security', title: 'Security & Trust Boundaries', status: 'passed', notes: 'No issues' },
      ],
      items: [
        {
          id: 'F-0001',
          severity: 'P1',
          title: 'Timer leaks when socket closes early',
          what: 'Aborting the connection skips `clearTimeout`.',
          why: 'Keeps handles open across reconnects.',
          fix: 'Clear the timer inside the `close` listener.',
          risks: 'Ensure callback checks closed state before resolving.',
          steps: ['Start request in `src/proxy.mjs:10`.', 'Client disconnects before response.', 'Timer stays active.'],
        },
      ],
    }));

    const out = writeFindingsReport({ inputFile, runDir: dir, out: path.join(dir, 'review.html') });
    const html = fs.readFileSync(out.htmlPath, 'utf8');
    assert.match(html, /<meta name="ptal-kind" content="review" \/>/);
    assert.match(html, /<h2>Areas reviewed<\/h2>/);
    assert.match(html, /Show 1 passed area<\/summary>/);
    assert.match(html, /"coverageVerb":"reviewed"/);
    assert.match(html, /kind: review/);
    assert.match(html, /scope: src\//);
    assert.match(html, /lenses: correctness, security, performance/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
