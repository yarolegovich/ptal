import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DEFAULT_FILTER_CONFIG, normalizeConfig, normalizeFilter } from '../src/config.mjs';
import {
  clusterKey,
  errorSignature,
  evaluateFilter,
  matchByDesign,
  mergeFilteredAudit,
  parseConfirm,
  planMerge,
} from '../src/findings-merge.mjs';
import {
  FINDING_FIELDS,
  appendFinding,
  findingsFile,
  normalizeFinding,
  prepareCandidate,
  readFindings,
} from '../src/findings.mjs';
import { cmdInit } from '../src/harness.mjs';
import { validateDecision } from '../src/report.mjs';
import { FILTER_ACTOR, FILTER_REASONS, phasesFor } from '../src/workflow.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(repoRoot, 'bin/autoqa.mjs');

const BASE = {
  id: 'F-0001',
  slot: 'user-primary',
  scenario: 'checkout',
  step: 'place-order',
  category: 'network',
  severity: 'P1',
  observed: 'POST /api/orders returned 500',
  expected: 'The order is saved and the shopper sees a confirmation.',
  why_it_matters: 'The shopper cannot complete checkout.',
  suggested_fix: 'Return a retryable error and keep the cart.',
  risk: 'A retry could submit the order twice.',
  evidence: {
    screenshots: [],
    netlog_ids: ['#12'],
    log_refs: ['server.log:40'],
  },
  fingerprint: {
    kind: 'network',
    screen: '/checkout',
    component: 'button.place-order',
    lens: 'resilience',
    claim: 'place order returns 500',
    direction: 'surface-retry',
  },
  status: 'candidate',
  decision_ref: null,
  advocate: null,
};

function finding(overrides = {}) {
  return normalizeFinding({
    ...BASE,
    ...overrides,
    evidence: { ...BASE.evidence, ...(overrides.evidence || {}) },
    fingerprint: { ...BASE.fingerprint, ...(overrides.fingerprint || {}) },
  });
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-merge-'));
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [binPath, ...args], {
    cwd: options.cwd ?? repoRoot,
    encoding: 'utf8',
    input: options.input,
  });
}

function plan(findings, options = {}) {
  return planMerge(findings, { date: '2026-12-17', runId: 'run-test', ...options });
}

test('error signature clusters on route, component, and the observed error', () => {
  const primary = finding();
  const otherSlot = finding({
    id: 'F-0002',
    slot: 'user-power',
    observed: 'Save failed with HTTP 500',
    fingerprint: { claim: 'checkout save failed with 500' },
  });
  assert.equal(errorSignature(primary), '500');
  assert.equal(errorSignature(finding({ observed: 'saw 404 and then 500' })), '404+500');
  assert.equal(errorSignature(finding({ observed: 'raised INTERNAL_SERVER_ERROR' })), 'INTERNAL_SERVER_ERROR');
  assert.equal(
    errorSignature(finding({ observed: 'The label is confusing.', fingerprint: { claim: 'Save button label' } })),
    'save-button-label',
  );
  assert.equal(clusterKey(primary), clusterKey(otherSlot));
  assert.equal(clusterKey(primary), clusterKey(finding({ fingerprint: { screen: '/checkout/' } })));
  assert.notEqual(clusterKey(primary), clusterKey(finding({ observed: 'POST /api/orders returned 404' })));
  assert.notEqual(clusterKey(primary), clusterKey(finding({ fingerprint: { screen: '/cart' } })));
  assert.notEqual(clusterKey(primary), clusterKey(finding({ fingerprint: { component: 'button.cancel' } })));
  assert.notEqual(
    clusterKey(primary),
    clusterKey(finding({ fingerprint: { component: 'Button.place-order' } })),
  );
});

test('duplicates across slots collapse to one finding that lists every slot', () => {
  const primary = finding({ id: 'F-0001', severity: 'P1', evidence: { netlog_ids: ['#12'], log_refs: ['server.log:40'] } });
  const power = finding({
    id: 'F-0002',
    slot: 'user-power',
    severity: 'P0',
    observed: 'Save failed with HTTP 500',
    fingerprint: { claim: 'checkout save failed with 500' },
    evidence: { netlog_ids: ['#4'], log_refs: ['server.log:41'] },
  });
  const notFound = finding({ id: 'F-0003', observed: 'POST /api/orders returned 404', fingerprint: { claim: 'place order returns 404' } });
  const otherRoute = finding({ id: 'F-0004', fingerprint: { screen: '/cart', claim: 'cart save returns 500' } });
  const otherComponent = finding({
    id: 'F-0005',
    fingerprint: { component: 'button.cancel', claim: 'cancel returns 500' },
  });
  const accepted = finding({
    id: 'F-0009',
    status: 'accepted',
    decision_ref: 'D-0100',
    observed: 'POST /api/orders returned 500',
  });

  const result = plan([primary, power, notFound, otherRoute, otherComponent, accepted]);
  assert.deepEqual(result.findings.map((item) => item.id), ['F-0002', 'F-0003', 'F-0004', 'F-0005', 'F-0009']);
  const merged = result.findings[0];
  assert.equal(merged.slot, 'user-power');
  assert.deepEqual(merged.slots, ['user-power', 'user-primary']);
  assert.deepEqual(merged.merged_from, ['F-0001']);
  assert.equal(merged.severity, 'P0');
  assert.deepEqual(merged.evidence.netlog_ids, ['#4', '#12']);
  assert.deepEqual(merged.evidence.log_refs, ['server.log:41', 'server.log:40']);
  assert.equal(merged.status, 'candidate');
  assert.equal(merged.decision_ref, null);
  assert.equal(result.findings[1].slots[0], 'user-primary');
  assert.equal(result.findings[1].merged_from, undefined);
  assert.equal(result.findings.at(-1).status, 'accepted');
  assert.equal(result.findings.at(-1).decision_ref, 'D-0100');
  assert.equal(Object.hasOwn(result.findings.at(-1), 'slots'), false);

  const again = plan(result.findings);
  const kept = again.findings.find((item) => item.id === 'F-0002');
  assert.deepEqual(kept.slots, ['user-power', 'user-primary']);
  assert.deepEqual(kept.merged_from, ['F-0001']);
  assert.equal(again.appended.length, 0);
});

test('the filter gate records reason codes and appends lightweight ledger rejects', () => {
  const byDesign = `# Intentional\n- Guest prices stay in USD. autoqa-intentional: currency-switcher\n- The public catalog shows a \`sign-in-wall\` before saving.\n`;
  const designed = finding({
    id: 'F-0010',
    category: 'clarity',
    severity: 'P1',
    observed: 'Guests hit the currency-switcher and cannot change the price.',
    fingerprint: {
      kind: 'clarity',
      component: 'text.price',
      lens: 'copy',
      claim: 'guest currency switcher is hidden',
      direction: 'keep-usd',
    },
  });
  const quoted = finding({
    id: 'F-0011',
    observed: 'The sign-in-wall blocks nothing; it is the documented gate.',
    fingerprint: { component: 'form.save', claim: 'sign in wall before save', direction: 'keep-sign-in' },
  });
  assert.equal(matchByDesign([designed], byDesign).bullet.includes('currency-switcher'), true);
  assert.equal(matchByDesign([quoted], byDesign).bullet.includes('sign-in-wall'), true);

  const graceful = finding({
    id: 'F-0012',
    slot: 'chaos-network',
    observed: 'The fault returned 503 and the app showed a toast and recovered.',
    expected: 'A handled toast names the fault and the cart is intact.',
    fingerprint: { claim: 'write failure shows a toast', direction: 'keep-toast' },
  });
  const mishandled = finding({
    id: 'F-0013',
    slot: 'chaos-network',
    observed: 'The fault returned 503 and a stuck spinner never recovered.',
    fingerprint: { component: 'spinner.status', claim: 'spinner stuck after fault', direction: 'clear-spinner' },
  });
  const normalToast = finding({
    id: 'F-0014',
    observed: 'The app showed a toast and recovered after a 503.',
    fingerprint: { component: 'banner.toast', claim: 'toast after 503', direction: 'keep-toast' },
  });
  const nit = finding({
    id: 'F-0015',
    category: 'design',
    severity: 'P2',
    observed: 'The save label uses a lighter shade than the rubric.',
    expected: 'The shade matches the rubric.',
    why_it_matters: 'The screen looks slightly uneven.',
    fingerprint: { kind: 'design', component: 'label.save', lens: 'visual', claim: 'save label shade', direction: 'match-shade' },
  });
  const severeNit = finding({
    id: 'F-0016',
    category: 'design',
    severity: 'P1',
    observed: 'The title uses a lighter shade than the rubric.',
    expected: 'The shade matches the rubric.',
    why_it_matters: 'The screen looks slightly uneven.',
    fingerprint: { kind: 'design', component: 'text.title', lens: 'visual', claim: 'title shade', direction: 'match-shade' },
  });
  const blocks = finding({
    id: 'F-0017',
    category: 'design',
    severity: 'P2',
    observed: 'The extra padding overlap blocks the save control.',
    fingerprint: { kind: 'design', component: 'button.save', lens: 'visual', claim: 'padding blocks save', direction: 'reduce-padding' },
  });
  const edge = finding({
    id: 'F-0018',
    category: 'ux',
    severity: 'P2',
    observed: 'The empty state is a rare path for a single character name.',
    why_it_matters: 'A one-letter name is easy to miss in the list.',
    fingerprint: { kind: 'ux', component: 'list.names', lens: 'edge', claim: 'single character empty state', direction: 'allow-short-names' },
  });
  const edgeBlocker = finding({
    id: 'F-0019',
    severity: 'P0',
    observed: 'The empty state is a rare path and checkout is impossible.',
    fingerprint: { component: 'page.checkout', claim: 'empty checkout is impossible', direction: 'allow-empty' },
  });
  const thin = finding({
    id: 'F-0020',
    evidence: { screenshots: [], netlog_ids: [], log_refs: ['server.log:1'] },
  });

  const result = plan(
    [designed, quoted, graceful, mishandled, normalToast, nit, severeNit, blocks, edge, edgeBlocker, thin],
    {
      byDesignText: byDesign,
      faultSlots: ['chaos-network'],
      filter: { ...DEFAULT_FILTER_CONFIG, minEvidence: 2 },
    },
  );
  const byId = new Map(result.findings.map((item) => [item.id, item]));
  const reasons = new Map(result.filteredRecords.map((record) => [record.id, record.reason]));
  assert.equal(reasons.get('F-0010'), 'by-design');
  assert.equal(reasons.get('F-0011'), 'by-design');
  assert.equal(reasons.get('F-0012'), 'graceful-fault');
  assert.equal(reasons.get('F-0013'), undefined);
  assert.equal(byId.get('F-0013').status, 'candidate');
  assert.equal(reasons.get('F-0014'), undefined);
  assert.equal(reasons.get('F-0015'), 'nitpick');
  assert.equal(reasons.get('F-0016'), undefined);
  assert.equal(reasons.get('F-0017'), undefined);
  assert.equal(reasons.get('F-0018'), 'edge-case');
  assert.equal(reasons.get('F-0019'), undefined);
  assert.equal(reasons.get('F-0020'), 'no-evidence');
  assert.match(result.filteredRecords.find((record) => record.id === 'F-0020').rationale, /minEvidence is 2/);

  assert.equal(byId.get('F-0010').status, 'suppressed');
  assert.equal(byId.get('F-0012').slots[0], 'chaos-network');
  assert.deepEqual(result.appended.map((entry) => entry.reason), [
    'by-design',
    'by-design',
    'graceful-fault',
    'nitpick',
    'edge-case',
    'no-evidence',
  ]);
  assert.deepEqual(result.appended.map((entry) => entry.id), ['D-0001', 'D-0002', 'D-0003', 'D-0004', 'D-0005', 'D-0006']);
  for (const entry of result.appended) {
    assert.equal(validateDecision(entry), true);
    assert.equal(entry.verdict, 'reject');
    assert.equal(entry.decided_by, FILTER_ACTOR);
    assert.equal(entry.advocate_position, entry.reason);
    assert.ok(FILTER_REASONS.includes(entry.reason));
    assert.equal(entry.date, '2026-12-17');
    assert.deepEqual(entry.code_refs, []);
    assert.deepEqual(entry.reopen_if, []);
  }

  const retry = plan(
    [designed, quoted, graceful, mishandled, normalToast, nit, severeNit, blocks, edge, edgeBlocker, thin],
    {
      byDesignText: byDesign,
      faultSlots: ['chaos-network'],
      filter: { ...DEFAULT_FILTER_CONFIG, minEvidence: 2 },
      ledger: result.appended,
    },
  );
  assert.equal(retry.appended.length, 0);
  assert.equal(retry.findings.find((item) => item.id === 'F-0010').decision_ref, 'D-0001');

  const p1Ceiling = plan([severeNit], {
    filter: { ...DEFAULT_FILTER_CONFIG, nitpickMaxSeverity: 'P1' },
  });
  assert.equal(p1Ceiling.filteredRecords[0].reason, 'nitpick');
  const disabled = plan([nit, edge], {
    filter: { ...DEFAULT_FILTER_CONFIG, nitpickMaxSeverity: null, edgeCaseMaxSeverity: null },
  });
  assert.equal(disabled.filteredRecords.length, 0);

  const runDir = tempDir();
  try {
    const missing = finding({
      id: 'F-0021',
      observed: 'POST /api/orders returned 500',
      evidence: { screenshots: ['shots/missing.png'], netlog_ids: [], log_refs: [] },
    });
    const gap = plan([missing], { runDir });
    assert.equal(gap.filteredRecords[0].reason, 'no-evidence');
    assert.match(gap.filteredRecords[0].rationale, /not in the run directory/);
    fs.mkdirSync(path.join(runDir, 'shots'), { recursive: true });
    fs.writeFileSync(path.join(runDir, 'shots', 'missing.png'), 'png');
    const present = plan([missing], { runDir });
    assert.equal(present.filteredRecords.length, 0);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('a normal slot keeps a 500 even when a fault slot saw a handled response', () => {
  const chaos = finding({
    id: 'F-0030',
    slot: 'chaos-network',
    observed: 'POST /api/orders returned 500 and the app showed a toast and recovered.',
  });
  const primary = finding({
    id: 'F-0031',
    observed: 'POST /api/orders returned 500 and the app showed a toast and recovered.',
    evidence: { netlog_ids: ['#9'] },
  });
  const result = plan([chaos, primary], { faultSlots: ['chaos-network'] });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].status, 'candidate');
  assert.deepEqual(result.findings[0].slots, ['chaos-network', 'user-primary']);
  assert.equal(result.filteredRecords.length, 0);
});

test('a human ledger line is not overturned and confirm can replace the gate', () => {
  const designed = finding({
    id: 'F-0040',
    observed: 'Guests hit the currency-switcher.',
    fingerprint: { component: 'text.price', claim: 'guest currency switcher is hidden', direction: 'keep-usd' },
  });
  const human = {
    id: 'D-0009',
    fingerprint: designed.fingerprint,
    verdict: 'accept',
    reason: 'reproduced',
    rationale: 'A person accepted the currency note.',
    evidence: ['server.log:40'],
    advocate_position: 'concede',
    decided_by: 'human:yarolegovich',
    run_id: 'earlier',
    commit: 'abc',
    code_refs: [],
    reopen_if: ['code_refs_changed'],
    date: '2026-12-16',
  };
  assert.equal(validateDecision(human), true);
  const held = plan([designed], {
    byDesignText: '- autoqa-intentional: currency-switcher\n',
    ledger: [human],
  });
  assert.equal(held.findings[0].status, 'candidate');
  assert.equal(held.findings[0].decision_ref, null);
  assert.equal(held.appended.length, 0);
  assert.equal(held.heldForHuman[0].decision_ref, 'D-0009');

  const nit = finding({
    id: 'F-0041',
    category: 'design',
    severity: 'P2',
    observed: 'The save label uses a lighter shade than the rubric.',
    expected: 'The shade matches the rubric.',
    why_it_matters: 'The screen looks slightly uneven.',
    fingerprint: { kind: 'design', component: 'label.save', lens: 'visual', claim: 'save label shade', direction: 'match-shade' },
  });
  const kept = plan([nit], { confirm: parseConfirm({ filters: [] }) });
  assert.equal(kept.findings[0].status, 'candidate');
  assert.equal(kept.filteredRecords.length, 0);

  const forced = plan([finding({ id: 'F-0042' })], {
    confirm: parseConfirm({
      filters: [{ id: 'F-0042', reason: 'edge-case', rationale: 'Operator called this an edge.' }],
    }),
  });
  assert.equal(forced.filteredRecords[0].reason, 'edge-case');
  assert.equal(forced.filteredRecords[0].rationale, 'Operator called this an edge.');
  assert.equal(forced.appended[0].reason, 'edge-case');

  const different = finding({ id: 'F-0043', observed: 'POST /api/orders returned 404', fingerprint: { claim: 'missing order route' } });
  const joined = plan([finding({ id: 'F-0044', slot: 'user-power' }), different], {
    confirm: parseConfirm({ clusters: [['F-0044', 'F-0043']] }),
  });
  assert.equal(joined.findings.length, 1);
  assert.deepEqual(joined.findings[0].slots, ['user-power', 'user-primary']);
  assert.equal(joined.findings[0].status, 'candidate');

  assert.throws(
    () => plan([finding({ id: 'F-0045' }), finding({ id: 'F-0046', slot: 'user-power' })], {
      confirm: parseConfirm({
        clusters: [['F-0045', 'F-0046']],
        filters: [
          { id: 'F-0045', reason: 'nitpick' },
          { id: 'F-0046', reason: 'edge-case' },
        ],
      }),
    }),
    /conflicting filter reasons/,
  );
  assert.throws(
    () => plan([finding()], { confirm: parseConfirm({ clusters: [['F-0009']] }) }),
    /unknown candidate F-0009/,
  );
  assert.throws(() => parseConfirm({ filters: [{ id: 'F-0001', reason: 'taste' }] }), /reason must be one of/);
  assert.throws(() => parseConfirm({ note: true }), /unknown merge confirm field/);
});

test('candidates cannot set merge fields and the audit trail drops absorbed ids', () => {
  const dir = tempDir();
  try {
    assert.throws(() => prepareCandidate({ ...BASE, slots: ['user-primary'] }), /candidates cannot set slots/);
    assert.throws(() => appendFinding(dir, { ...BASE, merged_from: ['F-0002'] }), /candidates cannot set merged_from/);
    assert.equal(fs.existsSync(findingsFile(dir)), false);
    const stored = appendFinding(dir, BASE);
    assert.deepEqual(Object.keys(stored), FINDING_FIELDS);
    assert.throws(() => normalizeFinding({ ...BASE, slots: ['user-power'] }), /slots must include the finding slot/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const audit = mergeFilteredAudit(
    [
      { id: 'F-0001', reason: 'nitpick' },
      { id: 'F-0009', reason: 'by-design' },
    ],
    [{ id: 'F-0002', reason: 'by-design', source_ids: ['F-0001', 'F-0002'] }],
    { keepIds: [], liveIds: ['F-0002', 'F-0009'] },
  );
  assert.deepEqual(audit.map((record) => record.id), ['F-0002', 'F-0009']);
});

test('filter thresholds are part of config and the init scaffold', async () => {
  assert.deepEqual(normalizeConfig({}, '/tmp/merge-defaults').filter, { ...DEFAULT_FILTER_CONFIG });
  assert.equal(normalizeFilter({ nitpickMaxSeverity: null, minEvidence: 0 }).nitpickMaxSeverity, null);
  assert.throws(() => normalizeFilter({ nitpickMaxSeverity: 'P3' }), /nitpickMaxSeverity/);
  assert.throws(() => normalizeFilter({ extra: true }), /unknown filter field/);
  assert.throws(() => normalizeConfig({ filter: { checkEvidenceFiles: 'yes' } }, '/tmp/bad-filter'), /checkEvidenceFiles/);

  const dir = tempDir();
  try {
    await cmdInit(['--dir', dir]);
    const cfg = fs.readFileSync(path.join(dir, 'autoqa.config.mjs'), 'utf8');
    assert.match(cfg, /nitpickMaxSeverity: 'P2'/);
    assert.match(cfg, /edgeCaseMaxSeverity: 'P2'/);
    assert.match(cfg, /no-evidence/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('docs share the filter vocabulary with the ledger', () => {
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/SKILL.md'), 'utf8');
  const contract = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/artifact-contract.md'), 'utf8');
  const schema = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/findings-schema.md'), 'utf8');
  const cli = fs.readFileSync(path.join(repoRoot, 'docs/cli.md'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  for (const reason of FILTER_REASONS) {
    assert.ok(skill.includes(reason), reason);
    assert.ok(contract.includes(reason), reason);
  }
  assert.match(skill, /decided_by` `filter`/);
  assert.match(skill, /autoqa findings merge/);
  assert.match(skill, /filtered\.jsonl/);
  assert.match(skill, /Ledger match runs after/);
  assert.match(contract, /decided_by` is `judge`/);
  assert.match(contract, /`filter` for a/);
  assert.match(schema, /`slots`/);
  assert.match(schema, /`merged_from`/);
  assert.match(cli, /autoqa findings merge/);
  assert.equal(pkg.exports['./findings-merge'], './src/findings-merge.mjs');
  const qa = phasesFor('qa').map((phase) => phase.id);
  assert.ok(qa.indexOf('merge-filter') < qa.indexOf('ledger-match'));
  assert.match(phasesFor('qa').find((phase) => phase.id === 'merge-filter').summary, /Ledger match runs after/);
});

test('autoqa findings merge writes the audit trail and does not rewrite the ledger', () => {
  const project = tempDir();
  try {
    const runDir = path.join(project, 'run');
    const ledger = path.join(project, 'decisions.jsonl');
    const byDesign = path.join(project, 'by-design.md');
    fs.mkdirSync(runDir);
    fs.writeFileSync(byDesign, '# Intentional\n- autoqa-intentional: currency-switcher\n');
    const prior = {
      id: 'D-0007',
      fingerprint: finding({ id: 'F-0099', fingerprint: { claim: 'unrelated prior decision', direction: 'leave-it' } }).fingerprint,
      verdict: 'reject',
      reason: 'fix-regresses',
      rationale: 'Already decided.',
      evidence: ['server.log:1'],
      advocate_position: 'fix-regresses',
      decided_by: 'judge',
      run_id: 'old',
      commit: 'abc',
      code_refs: ['app.js:1'],
      reopen_if: ['code_refs_changed'],
      date: '2026-12-01',
    };
    assert.equal(validateDecision(prior), true);
    const priorText = `${JSON.stringify(prior)}\n`;
    fs.writeFileSync(ledger, priorText);

    appendFinding(runDir, finding({ id: 'F-0001', severity: 'P1' }));
    appendFinding(runDir, finding({
      id: 'F-0002',
      slot: 'user-power',
      severity: 'P0',
      observed: 'Save failed with HTTP 500',
      fingerprint: { claim: 'checkout save failed with 500' },
      evidence: { netlog_ids: ['#4'], log_refs: ['server.log:41'] },
    }));
    appendFinding(runDir, finding({
      id: 'F-0008',
      observed: 'Guests hit the currency-switcher.',
      fingerprint: {
        kind: 'clarity',
        component: 'text.price',
        lens: 'copy',
        claim: 'guest currency switcher is hidden',
        direction: 'keep-usd',
      },
    }));
    const before = fs.readFileSync(findingsFile(runDir), 'utf8');

    const dry = runCli([
      'findings', 'merge',
      '--run-dir', runDir,
      '--ledger', ledger,
      '--by-design', byDesign,
      '--dry-run',
      '--json',
    ], { cwd: project });
    assert.equal(dry.status, 0, dry.stderr);
    const preview = JSON.parse(dry.stdout);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.kept.length, 1);
    assert.deepEqual(preview.kept[0].slots, ['user-power', 'user-primary']);
    assert.equal(preview.filtered.length, 1);
    assert.equal(preview.filtered[0].reason, 'by-design');
    assert.equal(fs.readFileSync(findingsFile(runDir), 'utf8'), before);
    assert.equal(fs.readFileSync(ledger, 'utf8'), priorText);
    assert.equal(fs.existsSync(path.join(runDir, 'filtered.jsonl')), false);

    const merged = runCli([
      'findings', 'merge',
      '--run-dir', runDir,
      '--ledger', ledger,
      '--by-design', byDesign,
      '--json',
    ], { cwd: project });
    assert.equal(merged.status, 0, merged.stderr);
    const summary = JSON.parse(merged.stdout);
    assert.equal(summary.dryRun, false);
    assert.deepEqual(summary.appended, ['D-0008']);
    const findings = readFindings(runDir);
    const collapsed = findings.find((item) => item.id === 'F-0002');
    assert.deepEqual(collapsed.slots, ['user-power', 'user-primary']);
    assert.deepEqual(collapsed.merged_from, ['F-0001']);
    assert.equal(findings.find((item) => item.id === 'F-0001'), undefined);
    const suppressed = findings.find((item) => item.id === 'F-0008');
    assert.equal(suppressed.status, 'suppressed');
    assert.equal(suppressed.decision_ref, 'D-0008');
    const audit = fs.readFileSync(path.join(runDir, 'filtered.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(audit.length, 1);
    assert.equal(audit[0].reason, 'by-design');
    assert.deepEqual(audit[0].slots, ['user-primary']);
    assert.equal(audit[0].decision_ref, 'D-0008');
    const ledgerText = fs.readFileSync(ledger, 'utf8');
    assert.equal(ledgerText.startsWith(priorText), true);
    const lines = ledgerText.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[1].decided_by, 'filter');
    assert.equal(lines[1].verdict, 'reject');
    assert.equal(lines[1].reason, 'by-design');
    assert.equal(validateDecision(lines[1]), true);

    const second = runCli([
      'findings', 'merge',
      '--run-dir', runDir,
      '--ledger', ledger,
      '--by-design', byDesign,
      '--json',
    ], { cwd: project });
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(JSON.parse(second.stdout).appended, []);
    assert.equal(fs.readFileSync(ledger, 'utf8'), ledgerText);
    assert.deepEqual(readFindings(runDir).find((item) => item.id === 'F-0002').merged_from, ['F-0001']);

    const confirm = path.join(project, 'confirm.json');
    fs.writeFileSync(confirm, '{"filters":[{"id":"F-0002","reason":"taste"}]}');
    const bad = runCli([
      'findings', 'merge',
      '--run-dir', runDir,
      '--ledger', ledger,
      '--confirm', confirm,
    ], { cwd: project });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /reason must be one of/);
    assert.equal(fs.readFileSync(ledger, 'utf8'), ledgerText);

    const help = runCli(['findings', '--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /findings merge/);
    assert.match(help.stdout, /filtered\.jsonl/);
    const top = runCli(['--help']);
    assert.match(top.stdout, /findings merge \[--run-dir <dir>\]/);
    const missing = runCli(['findings', 'merge', '--run-dir', path.join(project, 'empty')]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /findings\.jsonl is missing/);
    assert.equal(evaluateFilter(finding(), { filter: DEFAULT_FILTER_CONFIG }), null);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});
