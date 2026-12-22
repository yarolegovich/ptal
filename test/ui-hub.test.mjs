import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { readDecisions } from '../src/decisions.mjs';
import { writeFindingsReport } from '../src/findings-report.mjs';
import { startUiHub } from '../src/ui-hub.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('ptal ui hub serves reports browser, on-demand Product Book/mind map, knowledge base, and live /api/reject', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-ui-hub-'));
  const reportsDir = path.join(dir, 'reports');
  const projectDir = path.join(dir, 'demo-shop');
  let hub;

  try {
    fs.mkdirSync(path.join(projectDir, '.ptal'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'shots'), { recursive: true });
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'shots/home.png'), PNG);
    fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'demo-shop', private: true }));
    fs.writeFileSync(path.join(projectDir, '.ptal/by-design.md'), '- Currency stays USD.\n');
    fs.writeFileSync(path.join(projectDir, '.ptal/journeys.md'), '- Browse and checkout.\n');
    fs.writeFileSync(
      path.join(projectDir, '.ptal/product-book.json'),
      JSON.stringify({
        headline: 'Shop cleanly',
        lede: 'Fast checkout with zero clutter.',
        firstRun: [{ title: 'Home', caption: 'browse', shot: 'shots/home.png', tier: 'free' }],
      }),
    );

    fs.writeFileSync(
      path.join(projectDir, '.ptal/rounds.md'),
      [
        '# PTAL Rounds',
        '',
        '| Date | Commit | Kind | Slots | Personas | Novelty & Seeds | Findings | Rechecks | Notes |',
        '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
        '| 2026-12-19 | abc1234 | web | user-a | user-a=newcomer | wildcard | 1 (P0:0 P1:1 P2:0) | - | checked cart |',
        '',
      ].join('\n'),
    );

    // Generate an older QA report with its own runDir and a newer QA report with a different runDir
    const oldRunDir = path.join(dir, 'run-old');
    const newRunDir = path.join(dir, 'run-new');
    fs.mkdirSync(path.join(oldRunDir, 'traces'), { recursive: true });
    fs.mkdirSync(path.join(newRunDir, 'traces'), { recursive: true });
    fs.writeFileSync(path.join(oldRunDir, 'traces/old.json'), JSON.stringify({ from: 'old-run' }));
    fs.writeFileSync(path.join(newRunDir, 'traces/new.json'), JSON.stringify({ from: 'new-run' }));

    const oldInputPath = path.join(oldRunDir, 'in.json');
    fs.writeFileSync(oldInputPath, JSON.stringify({ title: 'Older QA', items: [{ severity: 'P2', title: 'Old item' }] }));
    const oldQaRep = writeFindingsReport({
      inputFile: oldInputPath,
      runDir: oldRunDir,
      project: 'demo-shop',
      out: path.join(reportsDir, 'older-qa-20261218.html'),
      title: 'Older QA',
    });

    const inputPath = path.join(newRunDir, 'in.json');
    fs.writeFileSync(inputPath, JSON.stringify({ title: 'demo-shop QA', items: [{ severity: 'P1', title: 'Cart stale' }] }));
    const qaRep = writeFindingsReport({
      inputFile: inputPath,
      runDir: newRunDir,
      project: 'demo-shop',
      out: path.join(reportsDir, 'demo-shop-qa-20261219.html'),
      title: 'demo-shop QA',
    });
    const reviewInputPath = path.join(newRunDir, 'review.json');
    fs.writeFileSync(reviewInputPath, JSON.stringify({
      title: 'demo-shop Review',
      roundMeta: { kind: 'review', commit: 'abc1234', scope: 'src/' },
      items: [{ severity: 'P1', title: 'Timer leak' }],
    }));
    const reviewRep = writeFindingsReport({
      inputFile: reviewInputPath,
      runDir: newRunDir,
      project: 'demo-shop',
      out: path.join(reportsDir, 'demo-shop-review-20261219.html'),
      title: 'demo-shop Review',
    });
    fs.writeFileSync(
      path.join(reportsDir, 'demo-shop-design-20261219.html'),
      '<!doctype html><html><head><title>demo-shop Design Review</title></head><body data-compare="slider">ok</body></html>',
    );
    fs.writeFileSync(
      path.join(reportsDir, 'other-app-qa-20261219.html'),
      '<!doctype html><html><head><meta name="ptal-project" content="other-app" /><title>demo-shop lookalike QA</title></head><body>ok</body></html>',
    );

    hub = await startUiHub({ projectDir, reportsDir, port: 0 });
    assert.match(hub.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);

    // 1. Hub shell renders cleanly with valid inline JS and zero external links
    const shellRes = await fetch(hub.url);
    assert.equal(shellRes.status, 200);
    const shellHtml = await shellRes.text();
    assert.match(shellHtml, /PTAL Hub — demo-shop/);
    assert.match(shellHtml, /<h2>Reports<\/h2>/);
    assert.match(shellHtml, /Product Book/);
    assert.match(shellHtml, /Knowledge/);
    assert.doesNotMatch(shellHtml, /data-view="mindmap"/);
    assert.doesNotMatch(shellHtml, /<(?:script|link|img)\b[^>]+(?:src|href)="https?:/i);
    for (const m of shellHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
      if (m[0].includes('application/json')) continue;
      new vm.Script(m[1]);
    }

    // 2. /api/index lists reports, classifies QA vs Design, flags project matches, and returns rounds
    const idxRes = await fetch(`${hub.url}api/index`);
    assert.equal(idxRes.status, 200);
    const idx = await idxRes.json();
    assert.equal(idx.projectName, 'demo-shop');
    assert.equal(idx.hasProductMap, false);
    assert.equal(idx.hasProductBook, true);
    assert.equal(idx.rounds.length, 1);
    assert.equal(idx.reports.length, 5);
    const oldQaEntry = idx.reports.find((r) => r.file === path.basename(oldQaRep.htmlPath));
    const qaEntry = idx.reports.find((r) => r.file === path.basename(qaRep.htmlPath));
    const reviewEntry = idx.reports.find((r) => r.file === path.basename(reviewRep.htmlPath));
    const designEntry = idx.reports.find((r) => r.file === 'demo-shop-design-20261219.html');
    const otherEntry = idx.reports.find((r) => r.file === 'other-app-qa-20261219.html');
    assert.equal(oldQaEntry.matchesProject, true);
    assert.equal(qaEntry.kind, 'qa');
    assert.equal(qaEntry.matchesProject, true);
    assert.equal(reviewEntry.kind, 'review');
    assert.equal(reviewEntry.matchesProject, true);
    assert.equal(designEntry.kind, 'design');
    assert.equal(designEntry.matchesProject, true);
    // Explicit ptal-project="other-app" prevents false substring match on title
    assert.equal(otherEntry.matchesProject, false);

    // 3. Report serving, per-report /files/ resolution, path traversal & non-image root blocking
    const repRes = await fetch(`${hub.url}reports/${encodeURIComponent(qaEntry.file)}`);
    assert.equal(repRes.status, 200);
    assert.match(await repRes.text(), /Cart stale/);

    const oldFileRes = await fetch(`${hub.url}files/traces/old.json`, {
      headers: { Referer: `${hub.url}reports/${encodeURIComponent(oldQaEntry.file)}` },
    });
    assert.equal(oldFileRes.status, 200);
    assert.deepEqual(await oldFileRes.json(), { from: 'old-run' });

    const escapeRes = await fetch(`${hub.url}reports/..%2Fdemo-shop%2F.ptal%2Fby-design.md`);
    assert.equal(escapeRes.status, 404);

    // Repo-root fallback serves images (for Product Book) but refuses arbitrary non-image files
    const rootImgRes = await fetch(`${hub.url}shots/home.png`);
    assert.equal(rootImgRes.status, 200);
    const rootPkgRes = await fetch(`${hub.url}package.json`);
    assert.equal(rootPkgRes.status, 404);

    // 4. Live POST /api/reject reconciles BOTH .ptal/rejections.md and .ptal/decisions.jsonl, and blocks cross-origin POST
    const badOrigin = await fetch(`${hub.url}api/reject`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Should block' }),
    });
    assert.equal(badOrigin.status, 403);

    const rejRes = await fetch(`${hub.url}api/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Cart stale', severity: 'P1', reason: 'Intentional cache' }),
    });
    assert.equal(rejRes.status, 200);
    const rejPayload = await rejRes.json();
    assert.equal(rejPayload.decisionId, 'D-0001');
    const rejText = fs.readFileSync(path.join(projectDir, '.ptal/rejections.md'), 'utf8');
    assert.match(rejText, /\[P1\] Cart stale — Intentional cache/);

    // Second identical POST is idempotent in both rejections.md and decisions.jsonl
    const rejRes2 = await fetch(`${hub.url}api/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Cart stale', severity: 'P1', reason: 'Intentional cache' }),
    });
    assert.equal(rejRes2.status, 200);
    const decisions = readDecisions(path.join(projectDir, '.ptal/decisions.jsonl'));
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].id, 'D-0001');
    assert.equal(decisions[0].verdict, 'reject');
    assert.equal(decisions[0].decided_by, 'human:ui');
    assert.equal(decisions[0].fingerprint.claim, 'Cart stale');

    // 5. On-demand Product Book build + base64 image inlining + /product-book serving
    const missingBook = await fetch(`${hub.url}product-book`);
    assert.equal(missingBook.status, 404);

    const buildRes = await fetch(`${hub.url}api/mind-map/build`, { method: 'POST' });
    assert.equal(buildRes.status, 200);

    const bookRes = await fetch(`${hub.url}product-book`);
    assert.equal(bookRes.status, 200);
    const bookHtml = await bookRes.text();
    assert.match(bookHtml, /Shop cleanly/);
    assert.match(bookHtml, /data:image\/png;base64,/);
  } finally {
    if (hub?.server) {
      hub.server.closeAllConnections?.();
      await new Promise((r) => hub.server.close(r));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ptal ui strictly scopes default project reports, guards cross-project rejections, surfaces bad book JSON, and ships overflow/badge/italic fixes (F-0012, F-0014, F-0016, F-0017)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-ui-scope-'));
  const reportsDir = path.join(dir, 'reports');
  const projectDir = path.join(dir, 'empty-proj');
  let hub;

  try {
    fs.mkdirSync(path.join(projectDir, '.ptal'), { recursive: true });
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.ptal/product-book.json'), '{bad json');
    fs.writeFileSync(
      path.join(reportsDir, 'other-app-qa.html'),
      '<!doctype html><html><head><meta name="ptal-project" content="other-app" /><title>Other App QA</title></head><body>ok</body></html>',
    );

    hub = await startUiHub({ projectDir, reportsDir, port: 0 });

    const shellHtml = await (await fetch(hub.url)).text();
    // Strict project count is 00 even when other-app reports exist
    assert.match(shellHtml, /id="report-count">00</);
    assert.match(shellHtml, /id="book-badge"/);
    assert.match(shellHtml, /id="knowledge-badge"/);
    assert.doesNotMatch(shellHtml, /projectOnly\.length === 0/);
    assert.match(shellHtml, /\.kb-table-wrap\s*\{[^}]*overflow-x:\s*auto/);
    assert.match(shellHtml, /\.report-item\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    assert.match(shellHtml, /ptal:rejection-saved/);
    assert.match(shellHtml, /<em>\$2<\/em>/);

    // Cross-project rejection from other-app report referer is rejected with 409
    const crossRej = await fetch(`${hub.url}api/reject`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Referer: `${hub.url}reports/other-app-qa.html`,
      },
      body: JSON.stringify({ title: 'Should not leak', severity: 'P1' }),
    });
    assert.equal(crossRej.status, 409);
    assert.equal(fs.existsSync(path.join(projectDir, '.ptal/rejections.md')), false);

    // Bad product-book.json returns 400 + error JSON on POST /api/mind-map/build
    const badBuild = await fetch(`${hub.url}api/mind-map/build`, { method: 'POST' });
    assert.equal(badBuild.status, 400);
    const badPayload = await badBuild.json();
    assert.equal(badPayload.ok, false);
    assert.match(badPayload.error, /not valid JSON/i);
  } finally {
    if (hub?.server) {
      hub.server.closeAllConnections?.();
      await new Promise((r) => hub.server.close(r));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
