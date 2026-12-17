import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  findMarker,
  fingerprintKey,
  loadReviewSpec,
  readLedger,
  readShotMetas,
  reviewRun,
  validateDecision,
} from '../src/report.mjs';
import { DECISION_FIELDS, VERDICTS } from '../src/workflow.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(repoRoot, 'examples/buggy-shop');
const spec = loadReviewSpec(path.join(appDir, '.autoqa/review.json'));
const cli = path.join(repoRoot, 'bin/autoqa.mjs');

const CRASH = 'JSON parse crash: Unexpected token \'<\', "<!doctype "... is not valid JSON';

function meta(name, extra = {}) {
  return {
    name,
    route: '/',
    viewport: { name: 'iphone-15', width: 390, height: 844 },
    visibleText: 'Trail Mug\nBESTSELLER\n$24 USD\nCart count: 0\nPlace order',
    layoutAudit: [
      {
        rule: 'mid-word-wrap',
        severity: 'error',
        element: 'BESTSELLER',
        message: 'Single word "BESTSELLER" wrapped mid-word across 2 lines',
      },
      {
        rule: 'fixed-bar-occlusion',
        severity: 'error',
        element: 'Place order',
        message: 'Interactive control "Place order" is occluded by fixed bottom bar',
      },
    ],
    recentNetwork: [],
    ...extra,
  };
}

function writeRun(root, metas = defaultMetas()) {
  const runDir = path.join(root, 'run');
  const dedup = path.join(runDir, 'design-review-shots');
  fs.mkdirSync(dedup, { recursive: true });
  for (const item of metas) {
    const slot = item.viewport?.name === 'iphone-se'
      ? 'iphone-se'
      : item.name.includes('html')
        ? 'chaos-network'
        : 'user-primary';
    const file = path.join(runDir, 'shots', slot, `${item.name}.meta.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(item));
  }
  for (const name of ['01-catalog', '02-stale-count', '04-html-502']) {
    const src = metas.find((item) => item.name === name);
    fs.writeFileSync(path.join(dedup, `${name}.meta.json`), JSON.stringify(src));
  }
  fs.writeFileSync(
    path.join(dedup, 'INDEX.md'),
    '# bundle\n\n- `fixed-bar-occlusion`\n- `mid-word-wrap`\n',
  );
  fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify({ runId: 'run-fixture' }));
  return runDir;
}

function defaultMetas() {
  return [
    meta('01-catalog'),
    meta('02-stale-count', {
      visibleText: 'Trail Mug\n$24 USD\nCart count: 0\nAdded Trail Mug\nPlace order',
      recentNetwork: [{ method: 'POST', url: 'http://127.0.0.1:18101/api/cart', status: 200 }],
    }),
    meta('03-fix-iphone-15', {
      route: '/?fix=lift-cta',
      layoutAudit: [
        {
          rule: 'mid-word-wrap',
          severity: 'error',
          element: 'BESTSELLER',
          message: 'Single word "BESTSELLER" wrapped mid-word across 2 lines',
        },
      ],
    }),
    meta('04-html-502', {
      visibleText: `Trail Mug\n$24 USD\n${CRASH}`,
      recentNetwork: [{ method: 'POST', url: 'http://127.0.0.1:18102/api/checkout', status: 502 }],
      layoutAudit: [],
    }),
    meta('05-baseline-iphone-se', {
      viewport: { name: 'iphone-se', width: 375, height: 667 },
    }),
    meta('06-fix-iphone-se', {
      route: '/?fix=lift-cta',
      viewport: { name: 'iphone-se', width: 375, height: 667 },
      layoutAudit: [
        {
          rule: 'horizontal-overflow',
          severity: 'warn',
          element: 'main',
          message: 'main is 384px wide and overflows the 375px device width',
        },
      ],
    }),
  ];
}

function dedupMetas(runDir) {
  const dir = path.join(runDir, 'design-review-shots');
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.meta.json'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
}

function judge(runDir, ledger = [], expectNoNew = false) {
  return reviewRun({
    spec,
    appDir,
    runDir,
    metas: readShotMetas(runDir),
    dedupMetas: dedupMetas(runDir),
    indexText: fs.readFileSync(path.join(runDir, 'design-review-shots', 'INDEX.md'), 'utf8'),
    ledger,
    runId: 'run-fixture',
    date: '2026-12-17',
    commit: 'abc123',
    expectNoNew,
  });
}

test('the same finding fingerprint is stable', () => {
  const again = loadReviewSpec(path.join(appDir, '.autoqa/review.json'));
  assert.equal(fingerprintKey(spec.accept[0].fingerprint), fingerprintKey(again.accept[0].fingerprint));
  assert.equal(fingerprintKey(spec.reject[1].fingerprint), fingerprintKey(again.reject[1].fingerprint));
});

test('an intentional marker has to be a code comment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-marker-'));
  const file = path.join(dir, 'app.js');
  fs.writeFileSync(file, 'const label = "autoqa-intentional: currency-switcher";\n');
  assert.equal(findMarker(dir, ['app.js'], 'autoqa-intentional: currency-switcher'), null);
  fs.appendFileSync(file, '// autoqa-intentional: currency-switcher\n');
  const found = findMarker(dir, ['app.js'], 'autoqa-intentional: currency-switcher');
  assert.equal(found.line, 2);
  assert.match(found.text, /^\/\//);
});

test('example run accepts planted bugs and rejects the comment and the iphone-se fix', () => {
  const runDir = writeRun(fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-report-')));
  const first = judge(runDir);
  assert.equal(first.ok, true, first.problems.join('; '));
  assert.deepEqual(first.accepted.map((finding) => finding.id), [
    'stale-count',
    'html-502-json',
    'occluded-cta',
    'mid-word-wrap',
  ]);
  assert.deepEqual(first.rejected.map((finding) => finding.id), ['currency-switcher', 'lift-cta']);
  assert.equal(first.previouslyDecided.length, 0);
  assert.equal(first.raisedAlreadyDecided, 0);
  assert.equal(first.appended.length, 6);

  const byId = new Map(first.appended.map((entry) => [entry.fingerprint.claim, entry]));
  assert.equal(byId.get('cart count stays 0 after a successful add').advocate_position, 'concede');
  assert.equal(byId.get('guest prices have no currency switcher').advocate_position, 'intentional');
  assert.equal(byId.get('guest prices have no currency switcher').verdict, 'reject');
  assert.equal(byId.get('guest prices have no currency switcher').reason, 'intentional');
  assert.match(byId.get('guest prices have no currency switcher').code_refs[0], /^public\/app\.js:\d+$/);
  assert.equal(byId.get('lift Place order above the tab bar').verdict, 'reject');
  assert.equal(byId.get('lift Place order above the tab bar').reason, 'fix-regresses');
  assert.equal(byId.get('lift Place order above the tab bar').advocate_position, 'fix-regresses');
  for (const entry of first.appended) {
    validateDecision(entry);
    assert.deepEqual(Object.keys(entry), [...DECISION_FIELDS]);
    assert.ok(VERDICTS.includes(entry.verdict));
    assert.equal(entry.decided_by, 'judge');
    assert.equal(entry.date, '2026-12-17');
  }

  const second = judge(runDir, first.appended, true);
  assert.equal(second.ok, true, second.problems.join('; '));
  assert.equal(second.raised.length, 0);
  assert.equal(second.appended.length, 0);
  assert.equal(second.previouslyDecided.length, 6);
  assert.equal(second.raisedAlreadyDecided, 0);
  assert.match(second.reportMd, /Raised already-decided items: 0/);
  const accepted = second.reportMd.split('## Accepted')[1].split('## Audit trail')[0];
  assert.match(accepted, /None/);
  assert.doesNotMatch(accepted, /stale-count/);
  assert.match(second.reportMd, /### Previously decided \(6\)/);
  assert.match(second.reportMd, /fix-regresses/);
  assert.match(second.reportMd, /intentional/);
});

test('a human ledger line stays final and is not raised again', () => {
  const runDir = writeRun(fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-report-')));
  const seeded = judge(runDir).appended[4];
  seeded.decided_by = 'human:yarolegovich';
  seeded.verdict = 'reject';
  const result = judge(runDir, [seeded]);
  assert.equal(result.ok, true, result.problems.join('; '));
  assert.equal(result.previouslyDecided.length, 1);
  assert.equal(result.previouslyDecided[0].decided_by, 'human:yarolegovich');
  assert.equal(result.appended.some((entry) => entry.fingerprint.claim === seeded.fingerprint.claim), false);
  assert.equal(result.raisedAlreadyDecided, 0);
});

test('a fix that does not overflow iphone-se is not rejected', () => {
  const metas = defaultMetas().map((item) => (
    item.name === '06-fix-iphone-se' ? { ...item, layoutAudit: [] } : item
  ));
  const runDir = writeRun(fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-report-')), metas);
  const result = judge(runDir);
  assert.equal(result.ok, false);
  assert.ok(result.missing.includes('lift-cta'));
  assert.equal(result.rejected.some((finding) => finding.id === 'lift-cta'), false);
});

test('report CLI appends six decisions and a second run raises none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-report-cli-'));
  const runDir = writeRun(dir);
  const ledger = path.join(dir, 'decisions.jsonl');
  const args = [
    cli,
    'report',
    '--config',
    path.join(appDir, 'autoqa.config.mjs'),
    '--run-dir',
    runDir,
    '--ledger',
    ledger,
  ];
  const first = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  const firstSummary = JSON.parse(fs.readFileSync(path.join(runDir, 'report.json'), 'utf8'));
  assert.deepEqual(firstSummary.rejected, ['currency-switcher', 'lift-cta']);
  assert.equal(firstSummary.raisedAlreadyDecided, 0);
  assert.match(fs.readFileSync(path.join(runDir, 'report.html'), 'utf8'), /Accepted/);
  assert.equal(readLedger(ledger).length, 6);
  assert.equal(readLedger(ledger)[0].run_id, 'run-fixture');

  const second = spawnSync(process.execPath, [...args, '--expect-no-new'], { encoding: 'utf8' });
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
  const secondSummary = JSON.parse(fs.readFileSync(path.join(runDir, 'report.json'), 'utf8'));
  assert.equal(secondSummary.ok, true);
  assert.deepEqual(secondSummary.accepted, []);
  assert.deepEqual(secondSummary.rejected, []);
  assert.equal(secondSummary.previouslyDecided.length, 6);
  assert.equal(secondSummary.raisedAlreadyDecided, 0);
  assert.equal(readLedger(ledger).length, 6);
  const findings = fs.readFileSync(path.join(runDir, 'findings.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(findings.length, 6);
  assert.ok(findings.every((line) => line.status === 'previously-decided'));
});
