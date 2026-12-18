import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  renderReportHtml,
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
