import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { normalizeFinding } from '../src/findings.mjs';
import {
  buildFindingsReport,
  classifyReport,
  compareRows,
  renderFindingsHtml,
  renderFindingsMarkdown,
  reportMode,
  rowVisible,
  schemaFindingsPresent,
  severityRank,
} from '../src/findings-report.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(repoRoot, 'bin/autoqa.mjs');
const snapshotPath = path.join(repoRoot, 'test/fixtures/findings-report.snapshot.html');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function makeFinding(partial) {
  const category = partial.category || 'ux';
  const finding = {
    id: partial.id,
    slot: partial.slot || 'user-primary',
    scenario: partial.scenario || 'delete-account',
    step: partial.step || 'confirm-dialog',
    category,
    severity: partial.severity || 'P1',
    observed: partial.observed || `${partial.id} happened.`,
    expected: partial.expected || `${partial.id} should not happen.`,
    why_it_matters: partial.why_it_matters || `${partial.id} matters to the user.`,
    suggested_fix: partial.suggested_fix || `${partial.id} fix.`,
    risk: partial.risk || `${partial.id} risk.`,
    evidence: partial.evidence || { screenshots: [], netlog_ids: ['#12'], log_refs: [] },
    fingerprint: {
      kind: category,
      screen: partial.screen || '/settings',
      component: partial.component || 'button.delete-account',
      lens: 'ergonomics',
      claim: partial.claim || partial.id,
      direction: partial.direction || 'increase-separation',
    },
    status: partial.status || 'candidate',
    decision_ref: partial.decision_ref === undefined ? null : partial.decision_ref,
    advocate: partial.advocate === undefined ? null : partial.advocate,
  };
  if (partial.slots) finding.slots = partial.slots;
  return normalizeFinding(finding);
}

function concede(argument = 'The screenshot shows the 8px gap.') {
  return {
    position: 'concede',
    argument,
    evidence: ['shots/user-primary/01-settings.png'],
  };
}

function sample() {
  const findings = [
    makeFinding({
      id: 'F-0001',
      category: 'correctness',
      severity: 'P0',
      status: 'accepted',
      decision_ref: 'D-0100',
      slots: ['user-primary', 'user-power'],
      claim: 'Delete sits on Save',
      observed: 'Delete sits 8px from Save on /settings.',
      expected: 'The destructive action is separated from the primary action.',
      why_it_matters: 'A mis-tap can delete the account.',
      suggested_fix: 'Move delete into a secondary menu.',
      risk: 'The only delete path can become hard to reach on a narrow viewport.',
      evidence: {
        screenshots: ['shots/user-primary/01-settings.png', 'shots/user-primary/02-missing.png'],
        netlog_ids: ['#12', '#99'],
        log_refs: ['server.log:2', 'missing.log:1'],
      },
      advocate: concede(),
    }),
    makeFinding({
      id: 'F-0002',
      category: 'ux',
      severity: 'P1',
      status: 'contested',
      claim: 'Title sits too high',
      observed: 'The title is tight against the status bar.',
      expected: 'The title clears the status bar.',
      why_it_matters: 'The first word is hard to read.',
      suggested_fix: 'Add space above the title.',
      risk: 'The title can scroll out of the first viewport.',
      direction: 'increase-title-offset',
      advocate: {
        position: 'defend',
        argument: 'The current offset matches the brand rubric.',
        evidence: ['shots/user-primary/01-settings.png'],
      },
    }),
    makeFinding({
      id: 'F-0003',
      category: 'design',
      severity: 'P2',
      status: 'rejected',
      decision_ref: 'D-0101',
      claim: 'Move the title up',
      observed: 'The title has extra space above it.',
      expected: 'The title sits higher on the screen.',
      why_it_matters: 'The hierarchy feels loose.',
      suggested_fix: 'Reduce the top margin.',
      risk: 'The move hides the primary action at 375px wide.',
      direction: 'decrease-title-offset',
      advocate: {
        position: 'fix-regresses',
        argument: 'Raising the title covers Place order on a short phone.',
        evidence: ['shots/user-primary/01-settings.png'],
      },
    }),
    makeFinding({
      id: 'F-0004',
      category: 'clarity',
      severity: 'P2',
      status: 'deferred',
      decision_ref: 'D-0102',
      claim: 'Empty search copy',
      observed: 'An empty search says "nope".',
      expected: 'Empty search explains how to try again.',
      why_it_matters: 'The user cannot tell whether search is broken.',
      suggested_fix: 'Write an empty-state sentence.',
      risk: 'The copy can over-promise results that are not there.',
      direction: 'explain-empty-search',
      component: 'text.empty-search',
      advocate: concede('The copy is a product choice, not a defect.'),
    }),
    makeFinding({
      id: 'F-0005',
      category: 'network',
      severity: 'P1',
      status: 'suppressed',
      decision_ref: 'D-0007',
      slot: 'chaos-network',
      claim: 'Offline banner copy',
      observed: 'The offline banner says "you are offline".',
      expected: 'The banner uses the product voice.',
      why_it_matters: 'The tone is harsher than the rest of the app.',
      suggested_fix: 'Rewrite the banner.',
      risk: 'A softer banner can hide a real outage.',
      direction: 'soften-offline-copy',
      component: 'banner.offline',
      screen: '/checkout',
    }),
    makeFinding({
      id: 'F-0006',
      category: 'ux',
      severity: 'P2',
      status: 'suppressed',
      decision_ref: 'D-0103',
      slot: 'chaos-network',
      claim: 'Offline banner is intentional',
      observed: 'Chaos slot showed the offline banner.',
      expected: 'A fault-injected slot may show that banner.',
      why_it_matters: 'It looked like a bug on the first pass.',
      suggested_fix: 'Leave the banner.',
      risk: 'Hiding it would make real outages silent.',
      direction: 'keep-offline-banner',
      component: 'banner.offline',
      screen: '/checkout',
    }),
    makeFinding({
      id: 'F-0007',
      category: 'correctness',
      severity: 'P1',
      status: 'candidate',
      claim: 'Raw error markup',
      observed: 'Saw <script>alert(1)</script> & "quotes".',
      expected: 'The page shows a plain error sentence.',
      why_it_matters: 'A raw tag can run in the page.',
      suggested_fix: 'Escape the error body.',
      risk: 'Over-escaping can hide a useful status code.',
      direction: 'escape-errors',
      component: 'form.checkout',
      screen: '/checkout',
      evidence: { screenshots: [], netlog_ids: ['#12'], log_refs: [] },
    }),
    makeFinding({
      id: 'F-0008',
      category: 'ux',
      severity: 'P0',
      status: 'candidate',
      decision_ref: 'D-0104',
      claim: 'Empty cart has no recovery',
      observed: 'The empty cart is a blank screen.',
      expected: 'The empty cart offers a way back to the catalog.',
      why_it_matters: 'The shopper cannot continue.',
      suggested_fix: 'Add a return link.',
      risk: 'The link can point at a retired route.',
      direction: 'offer-empty-recovery',
      component: 'view.cart',
      screen: '/cart',
      scenario: 'checkout',
      step: 'empty-cart',
    }),
  ];
  const decisions = [
    {
      id: 'D-0100',
      verdict: 'accept',
      reason: 'reproduced',
      rationale: 'The 8px gap matches the screenshot.',
      decided_by: 'judge',
      run_id: 'run-fixture',
      code_refs: ['app/settings.tsx:88'],
    },
    {
      id: 'D-0101',
      verdict: 'reject',
      reason: 'fix-regresses',
      rationale: 'The move hides the primary action at 375px wide.',
      decided_by: 'judge',
      run_id: 'run-fixture',
    },
    {
      id: 'D-0102',
      verdict: 'defer-human',
      reason: 'taste',
      rationale: 'Needs a product decision. No code change was accepted this round.',
      decided_by: 'judge',
      run_id: 'run-fixture',
    },
    {
      id: 'D-0007',
      verdict: 'reject',
      reason: 'by-design',
      rationale: 'Held back. The ledger already rejected this, and the candidate stated no reopen condition.',
      decided_by: 'human:ada',
      run_id: 'run-old',
    },
    {
      id: 'D-0103',
      verdict: 'reject',
      reason: 'by-design',
      rationale: 'The offline banner is listed in by-design.md.',
      decided_by: 'filter',
      run_id: 'run-fixture',
    },
    {
      id: 'D-0104',
      verdict: 'needs-evidence',
      reason: 'needs-evidence',
      rationale: 'One more screenshot of the empty state is required.',
      decided_by: 'judge',
      run_id: 'run-fixture',
    },
  ];
  const filtered = [
    {
      id: 'F-0006',
      slots: ['chaos-network'],
      reason: 'by-design',
      rationale: 'The offline banner is listed in by-design.md.',
      decision_ref: 'D-0103',
      severity: 'P2',
      observed: 'Chaos slot showed the offline banner.',
      fingerprint: findings[5].fingerprint,
    },
  ];
  const events = [
    {
      ts: '2026-12-17T00:00:01.000Z',
      slot: 'user-primary',
      kind: 'action',
      action: 'open',
      args: ['/settings'],
      ok: true,
      seq: 1,
      url: 'http://127.0.0.1:8101/settings',
    },
    {
      ts: '2026-12-17T00:00:02.000Z',
      slot: 'user-primary',
      kind: 'action',
      action: 'click',
      args: ['@4'],
      ok: true,
      seq: 2,
      url: 'http://127.0.0.1:8101/settings',
    },
    {
      ts: '2026-12-17T00:00:03.000Z',
      slot: 'user-primary',
      kind: 'request',
      id: 12,
      method: 'POST',
      url: 'http://127.0.0.1:8101/api/checkout',
      status: 502,
      durationMs: 40,
      injected: true,
      faultReason: 'html-502',
      errorPreview: '<!doctype html>',
    },
    {
      ts: '2026-12-17T00:00:04.000Z',
      slot: 'user-primary',
      kind: 'finding',
      id: 'F-0001',
    },
    {
      ts: '2026-12-17T00:00:05.000Z',
      slot: null,
      kind: 'server',
      level: 'error',
      message: 'checkout exploded',
    },
    {
      ts: '2026-12-17T00:00:00.000Z',
      slot: 'chaos-network',
      kind: 'fault',
      reason: 'html-502',
    },
  ];
  const scenarios = [
    '# Scenarios',
    '',
    '## 1. delete-account',
    '',
    '- Id: `delete-account`',
    '- Actors: user-primary',
    '',
    'The account is not deleted by a miss-tap.',
    '',
    '## 2. other',
    '',
    '- Id: `other`',
    '',
  ].join('\n');
  return {
    findings,
    decisions,
    filtered,
    events,
    scenarios,
    files: {
      'shots/user-primary/01-settings.png': PNG,
      'server.log': 'boot ok\nERROR checkout exploded\n',
    },
    meta: {
      app: 'Fixture',
      date: '2026-12-17',
      commit: 'abc123',
      branch: 'main',
      runId: 'run-fixture',
      viewport: 'iphone-15',
      locale: 'en-US',
      theme: 'light',
    },
  };
}

function sampleModel() {
  return buildFindingsReport(sample());
}

function section(html, id) {
  const match = html.match(new RegExp(`<section id="${id}">([\\s\\S]*?)</section>`));
  assert.ok(match, `missing section ${id}`);
  return match[1];
}

test('table sort and filter helpers keep P0 first and honor the query', () => {
  assert.ok(severityRank('P0') < severityRank('P1'));
  assert.ok(severityRank('P1') < severityRank('P2'));
  assert.ok(compareRows({ severity: 'P1', id: 'F-0002' }, { severity: 'P0', id: 'F-0001' }, 'severity', 'asc') > 0);
  assert.ok(compareRows({ severity: 'P0', id: 'F-0008', title: 'b' }, { severity: 'P0', id: 'F-0001', title: 'a' }, 'severity', 'asc') > 0);
  const row = { severity: 'P0', category: 'ux', decision: 'accept', text: 'Delete sits on Save' };
  assert.equal(rowVisible(row, { query: 'delete', severity: 'P0', category: 'all', decision: 'all' }), true);
  assert.equal(rowVisible(row, { query: 'nope' }), false);
  assert.equal(rowVisible(row, { severity: 'P2' }), false);
  assert.equal(rowVisible(row, { decision: 'reject' }), false);
});

test('findings land in the decision sections', () => {
  const input = sample();
  const buckets = classifyReport(input.findings, {
    decisions: input.decisions,
    filtered: input.filtered,
    runId: 'run-fixture',
  });
  const ids = (items) => items.map((item) => item.finding.id);
  assert.deepEqual(ids(buckets.actionable), ['F-0001', 'F-0008', 'F-0002', 'F-0007']);
  assert.deepEqual(ids(buckets.rejected), ['F-0003']);
  assert.deepEqual(ids(buckets.deferred), ['F-0004']);
  assert.deepEqual(ids(buckets.previouslyDecided), ['F-0005']);
  assert.deepEqual(ids(buckets.filtered), ['F-0006']);

  const held = makeFinding({
    id: 'F-0100',
    status: 'suppressed',
    claim: 'Held without a new verdict',
  });
  const again = classifyReport([held], { runId: 'run-fixture' });
  assert.deepEqual(ids(again.previouslyDecided), ['F-0100']);
  assert.equal(again.actionable.length, 0);
});

test('the latest ledger line is current, and a reopen stays on the main table', () => {
  const finding = makeFinding({
    id: 'F-0001',
    category: 'correctness',
    severity: 'P0',
    status: 'accepted',
    decision_ref: 'D-0100',
    claim: 'Delete sits on Save',
  });
  const judge = {
    id: 'D-0100',
    verdict: 'accept',
    reason: 'reproduced',
    rationale: 'The judge accepted it.',
    decided_by: 'judge',
    run_id: 'run-old',
  };
  const override = {
    ...judge,
    verdict: 'reject',
    reason: 'product-call',
    rationale: 'A person rejected the change.',
    decided_by: 'human:ada',
    run_id: 'cli',
    action: 'override',
  };
  const meta = { app: 'Fixture', date: '2026-12-17', runId: 'run-fixture' };
  const overridden = buildFindingsReport({ findings: [finding], decisions: [judge, override], meta });
  assert.equal(overridden.sections.actionable.length, 0);
  assert.equal(overridden.sections.previouslyDecided.length, 1);
  assert.equal(overridden.sections.previouslyDecided[0].label, 'reject');
  assert.match(overridden.sections.previouslyDecided[0].judge, /A person rejected the change/);
  assert.doesNotMatch(overridden.sections.previouslyDecided[0].judge, /The judge accepted it/);

  const reopened = buildFindingsReport({
    findings: [finding],
    decisions: [judge, { ...override, action: 'reopen', rationale: 'Reopened for another look.' }],
    meta,
  });
  assert.equal(reopened.sections.actionable.length, 1);
  assert.equal(reopened.sections.actionable[0].label, 'reopened');
  assert.equal(reopened.sections.rejected.length, 0);
  assert.equal(reopened.sections.previouslyDecided.length, 0);
  assert.match(reopened.sections.actionable[0].judge, /Reopened for another look/);
});

test('a finding without what, why, fix, and risks is refused', () => {
  const broken = makeFinding({ id: 'F-0300', claim: 'Incomplete' });
  broken.why_it_matters = '   ';
  assert.throws(() => buildFindingsReport({ findings: [broken], meta: { runId: 'run-fixture' } }), /why it matters/);
  const copy = makeFinding({ id: 'F-0300', claim: 'Incomplete' });
  assert.throws(() => classifyReport([copy, copy], { runId: 'run-fixture' }), /duplicate finding id F-0300/);
});

test('html report is offline, linked, and drilled down', () => {
  const model = sampleModel();
  const html = renderFindingsHtml(model);
  assert.equal(model.counts.accepted, 1);
  assert.equal(model.counts.contested, 1);
  assert.equal(model.counts.pending, 1);
  assert.equal(model.counts.needsEvidence, 1);
  assert.equal(model.counts.rejected, 1);
  assert.equal(model.counts.deferred, 1);
  assert.equal(model.counts.previouslyDecided, 1);
  assert.equal(model.counts.filtered, 1);
  assert.equal(model.serverErrors, 1);
  assert.equal(model.injectedFaults, 1);

  const findings = section(html, 'findings');
  const rejected = section(html, 'rejected');
  const deferred = section(html, 'deferred');
  const prior = section(html, 'previously-decided');
  const filtered = section(html, 'filtered');

  assert.match(findings, /Delete sits on Save/);
  assert.match(findings, /A mis-tap can delete the account\./);
  assert.match(findings, /Move delete into a secondary menu\./);
  assert.match(findings, /hard to reach on a narrow viewport/);
  assert.match(findings, /class="part-what prose"/);
  assert.match(findings, /class="part-why prose"/);
  assert.match(findings, /class="part-fix prose"/);
  assert.match(findings, /class="part-risk prose"/);
  assert.match(findings, /class="badge badge-contested"/);
  assert.match(findings, /The current offset matches the brand rubric\./);
  assert.match(findings, /No verdict yet\./);
  assert.match(findings, /The 8px gap matches the screenshot\./);
  assert.match(findings, /One more screenshot of the empty state is required\./);
  assert.match(findings, /needs-evidence/);
  assert.match(findings, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal(findings.includes('<script>alert(1)</script>'), false);
  assert.equal(findings.includes('Offline banner is intentional'), false);
  assert.equal(findings.includes('Move the title up'), false);

  assert.match(findings, /href="shots\/user-primary\/01-settings\.png"/);
  assert.match(findings, /data:image\/png;base64,/);
  assert.match(findings, /File is not in the run directory\./);
  assert.match(findings, /open \/settings/);
  assert.match(findings, /click @4/);
  const cart = findings.match(/data-id="F-0008"[\s\S]*?<\/tbody>/);
  assert.ok(cart, 'cart finding row');
  assert.match(cart[0], /Scenario checkout, step empty-cart/);
  assert.equal(cart[0].includes('open /settings'), false);
  assert.match(findings, /502 POST http:\/\/127\.0\.0\.1:8101\/api\/checkout/);
  assert.match(findings, /injected:html-502/);
  assert.match(findings, /&lt;!doctype html&gt;/);
  assert.match(findings, /No netlog line for #99\./);
  assert.match(findings, /server\.log:2: ERROR checkout exploded/);
  assert.match(findings, /href="server\.log"/);
  assert.match(findings, /not deleted by a miss-tap/);
  assert.match(findings, /app\/settings\.tsx:88/);

  assert.match(rejected, /Move the title up/);
  assert.match(rejected, /fix-regresses/);
  assert.match(rejected, /hides the primary action at 375px wide/);
  assert.match(deferred, /defer-human/);
  assert.match(deferred, /Needs a product decision/);
  assert.match(prior, /human:ada/);
  assert.match(prior, /no reopen condition/);
  assert.match(filtered, /by-design/);
  assert.match(filtered, /listed in by-design\.md/);
  assert.equal(rejected.includes('Delete sits on Save'), false);

  assert.match(html, /id="lightbox"/);
  assert.match(html, /id="lightbox-img"/);
  assert.match(html, /id="filter-q"/);
  assert.match(html, /id="filter-severity"/);
  assert.match(html, /id="filter-category"/);
  assert.match(html, /id="filter-decision"/);
  assert.match(html, /data-sort="severity"/);
  assert.match(html, /data-sort="what"/);
  assert.match(html, /data-sort="why"/);
  assert.match(html, /data-sort="fix"/);
  assert.match(html, /data-sort="risk"/);
  assert.match(html, /data-sort="decision"/);
  assert.match(html, /data-count="accepted"><b>1<\/b>/);
  assert.match(html, /data-count="contested"><b>1<\/b>/);
  assert.doesNotMatch(html, /<(?:img|script|link)\b[^>]*\s(?:src|href)\s*=\s*["']https?:/i);
  assert.doesNotMatch(html, /\shref="https?:/i);
  assert.doesNotMatch(html, /\ssrc="https?:/i);

  const script = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(script, 'inline script');
  assert.equal(script[1].includes('alert(1)'), false);
  new vm.Script(script[1]);
  assert.match(script[1], /function rowVisible/);
  assert.match(script[1], /function compareRows/);
  assert.match(script[1], /function bindReport/);
  assert.match(script[1], /bindReport\(\);/);
});

test('unsafe paths and oversized screenshots stay links', () => {
  const finding = makeFinding({
    id: 'F-0200',
    claim: 'Outside and huge',
    evidence: {
      screenshots: ['../secret.png', 'https://evil.test/a.png', 'shots/big.png'],
      netlog_ids: [],
      log_refs: [],
    },
  });
  const big = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(64, 1)]);
  const html = renderFindingsHtml(buildFindingsReport({
    findings: [finding],
    files: { 'shots/big.png': big },
    limits: { maxImageBytes: 16, maxTotalBytes: 16 },
    meta: { app: 'Fixture', date: '2026-12-17', runId: 'run-fixture' },
  }));
  assert.match(html, /Path is outside the run directory\./);
  assert.match(html, /size cap/);
  assert.match(html, /href="shots\/big\.png"/);
  assert.equal(html.includes('data:image/png'), false);
  assert.equal(html.includes('href="../secret.png"'), false);
  assert.equal(html.includes('href="https://evil.test/a.png"'), false);
  assert.doesNotMatch(html, /\shref="https?:/i);
});

test('markdown report keeps the four parts and the audit sections', () => {
  const markdown = renderFindingsMarkdown(sampleModel());
  for (const heading of [
    '## Executive Summary',
    '## Findings',
    '### Correctness / Bugs',
    '### Network Resilience',
    '## Rejected',
    '## Deferred to human',
    '## Previously decided',
    '## Filtered out',
  ]) {
    assert.ok(markdown.includes(heading), heading);
  }
  assert.match(markdown, /observed: Delete sits 8px from Save/);
  assert.match(markdown, /why it matters: A mis-tap can delete the account/);
  assert.match(markdown, /suggested fix: Move delete into a secondary menu/);
  assert.match(markdown, /risk: The only delete path can become hard to reach/);
  assert.match(markdown, /\[shots\/user-primary\/01-settings\.png\]\(shots\/user-primary\/01-settings\.png\)/);
  assert.match(markdown, /fix-regresses/);
  assert.match(markdown, /human:ada/);
  assert.match(markdown, /by-design/);
  assert.match(markdown, /No actionable issues found\./);
  const actionable = markdown.split('## Findings')[1].split('## Rejected')[0];
  assert.match(actionable, /Delete sits on Save/);
  assert.doesNotMatch(actionable, /Move the title up/);
  assert.doesNotMatch(actionable, /Offline banner is intentional/);
});

test('html snapshot covers the report', () => {
  const html = renderFindingsHtml(sampleModel());
  if (process.env.UPDATE_SNAPSHOT === '1') {
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
    fs.writeFileSync(snapshotPath, html);
  }
  assert.equal(fs.existsSync(snapshotPath), true, 'missing test/fixtures/findings-report.snapshot.html');
  assert.equal(html, fs.readFileSync(snapshotPath, 'utf8'));
});

test('schema findings select the findings report unless review is requested', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-report-mode-'));
  const schema = path.join(dir, 'schema');
  const judge = path.join(dir, 'judge');
  fs.mkdirSync(schema);
  fs.mkdirSync(judge);
  fs.writeFileSync(path.join(schema, 'findings.jsonl'), `${JSON.stringify(makeFinding({ id: 'F-0001', claim: 'Gap' }))}\n`);
  fs.writeFileSync(path.join(judge, 'findings.jsonl'), `${JSON.stringify({ id: 'local', verdict: 'accept', evidence: [] })}\n`);
  assert.equal(schemaFindingsPresent(schema), true);
  assert.equal(schemaFindingsPresent(judge), false);
  assert.equal(schemaFindingsPresent(dir), false);
  assert.equal(reportMode([], schema), 'findings');
  assert.equal(reportMode(['--expect-no-new'], schema), 'review');
  assert.equal(reportMode(['--findings', '--expect-no-new'], schema), 'findings');
  assert.equal(reportMode(['--review'], schema), 'review');
  assert.equal(reportMode([], judge), 'review');
  assert.equal(reportMode(['--findings'], judge), 'findings');
});

test('report CLI writes the offline report and leaves findings and the ledger untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-findings-report-'));
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(path.join(runDir, 'shots/user-primary'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'autoqa.config.mjs'), "export default { name: 'fixture-app', target: { url: 'https://staging.example.test' } };\n");
  fs.mkdirSync(path.join(dir, '.autoqa'));
  fs.writeFileSync(path.join(dir, '.autoqa/review.json'), 'this is not a review spec\n');
  const finding = makeFinding({
    id: 'F-0001',
    category: 'correctness',
    severity: 'P0',
    status: 'accepted',
    decision_ref: 'D-0100',
    claim: 'Delete sits on Save',
    observed: 'Delete sits 8px from Save on /settings.',
    why_it_matters: 'A mis-tap can delete the account.',
    suggested_fix: 'Move delete into a secondary menu.',
    risk: 'The only delete path can become hard to reach.',
    evidence: {
      screenshots: ['shots/user-primary/01-settings.png'],
      netlog_ids: [],
      log_refs: [],
    },
    advocate: concede(),
  });
  const findingsPath = path.join(runDir, 'findings.jsonl');
  const findingsBytes = `${JSON.stringify(finding)}\n`;
  fs.writeFileSync(findingsPath, findingsBytes);
  fs.writeFileSync(path.join(runDir, 'shots/user-primary/01-settings.png'), PNG);
  fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify({ runId: 'run-cli' }));
  const ledgerPath = path.join(dir, 'decisions.jsonl');
  const ledgerBytes = `${JSON.stringify({
    id: 'D-0100',
    verdict: 'accept',
    reason: 'reproduced',
    rationale: 'The 8px gap matches the screenshot.',
    decided_by: 'judge',
    run_id: 'run-cli',
  })}\n`;
  fs.writeFileSync(ledgerPath, ledgerBytes);

  const result = spawnSync(process.execPath, [
    cli,
    'report',
    '--config',
    path.join(dir, 'autoqa.config.mjs'),
    '--run-dir',
    runDir,
    '--ledger',
    ledgerPath,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(fs.readFileSync(findingsPath, 'utf8'), findingsBytes);
  assert.equal(fs.readFileSync(ledgerPath, 'utf8'), ledgerBytes);
  assert.equal(fs.readFileSync(path.join(dir, '.autoqa/review.json'), 'utf8'), 'this is not a review spec\n');
  const html = fs.readFileSync(path.join(runDir, 'report.html'), 'utf8');
  const markdown = fs.readFileSync(path.join(runDir, 'report.md'), 'utf8');
  assert.match(html, /Delete sits on Save/);
  assert.match(html, /data:image\/png;base64,/);
  assert.match(html, /The 8px gap matches the screenshot\./);
  assert.match(markdown, /## Executive Summary/);
  assert.match(result.stdout, /accepted 1/);
  assert.doesNotMatch(html, /\shref="https?:/i);
  new vm.Script(html.match(/<script>([\s\S]*)<\/script>/)[1]);

  const invalid = path.join(dir, 'invalid');
  fs.mkdirSync(invalid);
  const bad = `${JSON.stringify({ observed: 'not a finding' })}\n`;
  fs.writeFileSync(path.join(invalid, 'findings.jsonl'), bad);
  const failed = spawnSync(process.execPath, [
    cli,
    'report',
    '--config',
    path.join(dir, 'autoqa.config.mjs'),
    '--run-dir',
    invalid,
    '--findings',
  ], { encoding: 'utf8' });
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /invalid finding/);
  assert.equal(fs.existsSync(path.join(invalid, 'report.html')), false);
  assert.equal(fs.readFileSync(path.join(invalid, 'findings.jsonl'), 'utf8'), bad);

  const empty = path.join(dir, 'empty');
  fs.mkdirSync(empty);
  const blank = spawnSync(process.execPath, [
    cli,
    'report',
    '--config',
    path.join(dir, 'autoqa.config.mjs'),
    '--run-dir',
    empty,
    '--findings',
  ], { encoding: 'utf8' });
  assert.equal(blank.status, 0, `${blank.stdout}\n${blank.stderr}`);
  const emptyHtml = fs.readFileSync(path.join(empty, 'report.html'), 'utf8');
  assert.match(emptyHtml, /No actionable findings/);
  assert.match(emptyHtml, /Rejected/);
  assert.match(emptyHtml, /Deferred to human/);
  assert.match(emptyHtml, /Previously decided/);
  assert.match(emptyHtml, /Filtered out/);
  assert.match(emptyHtml, /<p class="empty">None\.<\/p>/);
});

test('the report sorts, filters, expands, and opens the lightbox', { timeout: 30_000 }, async () => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(String(err)));
    await page.goto(pathToFileURL(snapshotPath).href);
    const titles = () => page.locator('#findings tbody.finding:visible .finding-title').allInnerTexts();
    assert.deepEqual(await titles(), [
      'Delete sits on Save',
      'Empty cart has no recovery',
      'Title sits too high',
      'Raw error markup',
    ]);
    await page.locator('#findings button.sort[data-sort="title"]').click();
    assert.deepEqual(await titles(), [
      'Delete sits on Save',
      'Empty cart has no recovery',
      'Raw error markup',
      'Title sits too high',
    ]);
    await page.locator('#filter-severity').selectOption('P0');
    assert.deepEqual(await titles(), ['Delete sits on Save', 'Empty cart has no recovery']);
    assert.equal(await page.locator('#filter-count').innerText(), 'Showing 2 of 8');
    await page.locator('#filter-severity').selectOption('all');
    await page.locator('#filter-q').fill('brand rubric');
    assert.deepEqual(await page.locator('tbody.finding:visible .finding-title').allInnerTexts(), ['Title sits too high']);
    await page.locator('#filter-q').fill('');
    const row = page.locator('#findings tbody.finding[data-id="F-0001"]');
    await row.locator('button.expander').click();
    assert.match(await row.locator('.repro').innerText(), /open \/settings/);
    assert.match(await row.locator('.advocate-case').innerText(), /8px gap/);
    assert.match(await row.locator('.judge-rationale').innerText(), /matches the screenshot/);
    await row.locator('button.shot').click();
    assert.equal(await page.locator('#lightbox').isVisible(), true);
    assert.match(await page.locator('#lightbox-img').getAttribute('src'), /^data:image\/png;base64,/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#lightbox').isHidden(), true);
    assert.deepEqual(await page.locator('#previously-decided .finding-title').allInnerTexts(), ['Offline banner copy']);
    assert.deepEqual(await page.locator('#filtered .decision').allInnerTexts(), ['by-design']);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('report help and the skill describe the drill-down', () => {
  const help = spawnSync(process.execPath, [cli, 'report', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--findings/);
  assert.match(help.stdout, /--review/);
  assert.match(help.stdout, /contested/);
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/SKILL.md'), 'utf8');
  const docs = fs.readFileSync(path.join(repoRoot, 'docs/cli.md'), 'utf8');
  for (const text of [skill, docs]) {
    assert.match(text, /contested/);
    assert.match(text, /sortable/);
    assert.match(text, /previously decided/i);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./findings-report'], './src/findings-report.mjs');
});
