import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { normalizeDecision, readDecisions } from '../src/decisions.mjs';
import { readFindings, replaceFindings } from '../src/findings.mjs';
import {
  claimsSimilar,
  codeRefsChanged,
  directionsOpposite,
  evidenceKinds,
  hasNewEvidence,
  matchKey,
  reopenTriggers,
  runLedgerMatch,
  severityMeets,
} from '../src/ledger-match.mjs';
import { buildFindingsReport } from '../src/findings-report.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(repoRoot, 'bin/autoqa.mjs');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-ledger-match-'));
}

function finding(overrides = {}) {
  const category = overrides.category || 'ux';
  return {
    id: overrides.id || 'F-0001',
    slot: 'user-primary',
    scenario: overrides.scenario || 'settings',
    step: overrides.step || 'review',
    category,
    severity: overrides.severity || 'P1',
    observed: overrides.observed || 'Delete sits too close to Save.',
    expected: overrides.expected || 'Destructive actions are separated.',
    why_it_matters: overrides.why_it_matters || 'A mis-tap can delete the account.',
    suggested_fix: overrides.suggested_fix || 'Increase separation.',
    risk: overrides.risk || 'Delete becomes hard to reach.',
    evidence: overrides.evidence || {
      screenshots: ['shots/user-primary/01-settings.png'],
      netlog_ids: [],
      log_refs: [],
    },
    fingerprint: {
      kind: category,
      screen: overrides.screen || '/settings',
      component: overrides.component || 'button.delete-account',
      lens: overrides.lens || 'ergonomics',
      claim: overrides.claim || 'destructive CTA too close to primary',
      direction: overrides.direction || 'increase-separation',
    },
    status: overrides.status || 'candidate',
    decision_ref: overrides.decision_ref === undefined ? null : overrides.decision_ref,
    advocate: overrides.advocate === undefined ? null : overrides.advocate,
  };
}

function decision(overrides = {}) {
  return normalizeDecision({
    id: 'D-0001',
    fingerprint: {
      kind: 'ux',
      screen: '/settings',
      component: 'button.delete-account',
      lens: 'ergonomics',
      claim: 'destructive CTA too close to primary',
      direction: 'increase-separation',
    },
    verdict: 'reject',
    reason: 'fix-regresses',
    rationale: 'Moving delete hides the primary action on a narrow viewport.',
    evidence: ['shots/user-primary/01-settings.png'],
    advocate_position: 'fix-regresses',
    decided_by: 'judge',
    run_id: 'run-prior',
    commit: 'abc123',
    code_refs: ['public/app.js:10'],
    reopen_if: ['code_refs_changed', 'new_evidence_kind:user_report', 'severity>=P1'],
    date: '2026-12-17',
    ...overrides,
  });
}

function fixture(decisions, findings) {
  const dir = tempDir();
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir);
  const ledgerPath = path.join(dir, 'decisions.jsonl');
  fs.writeFileSync(
    ledgerPath,
    decisions.length ? `${decisions.map((entry) => JSON.stringify(entry)).join('\n')}\n` : '',
  );
  replaceFindings(runDir, findings);
  return { dir, runDir, ledgerPath };
}

test('match helpers cover identity, opposites, severity, and evidence kinds', () => {
  const a = finding();
  const b = finding({ observed: 'HTTP 500 ERROR_CODE_FAIL' });
  assert.equal(matchKey(a), matchKey(finding({ id: 'F-0009' })));
  assert.notEqual(matchKey(a), matchKey(b));
  assert.notEqual(matchKey(a), matchKey(finding({ claim: 'totally different claim text' })));
  assert.equal(directionsOpposite('increase-separation', 'decrease-separation'), true);
  assert.equal(directionsOpposite('enlarge-target', 'enlarge-target'), false);
  assert.equal(severityMeets('P0', 'severity>=P1'), true);
  assert.equal(severityMeets('P2', 'severity>=P1'), false);
  assert.ok(evidenceKinds(finding()).has('screenshot'));
  assert.equal(hasNewEvidence(finding({
    evidence: {
      screenshots: ['shots/user-primary/01-settings.png'],
      netlog_ids: ['#9'],
      log_refs: [],
    },
  }), decision()), true);
  assert.equal(claimsSimilar('destructive CTA too close to primary', 'destructive cta too close to primary'), true);
});

test('second run with no code changes suppresses already-decided findings under Previously decided', () => {
  const prior = [
    decision({ id: 'D-0001', reopen_if: ['code_refs_changed'] }),
    decision({
      id: 'D-0002',
      fingerprint: {
        kind: 'correctness',
        screen: '/',
        component: '#cart-line',
        lens: 'correctness',
        claim: 'cart count stays 0 after a successful add',
        direction: 'show-server-count',
      },
      verdict: 'reject',
      reason: 'intentional',
      code_refs: [],
      reopen_if: ['code_refs_changed'],
    }),
  ];
  const findings = [
    finding({ id: 'F-0001' }),
    finding({
      id: 'F-0002',
      category: 'correctness',
      screen: '/',
      component: '#cart-line',
      lens: 'correctness',
      claim: 'cart count stays 0 after a successful add',
      direction: 'show-server-count',
      observed: 'Cart count stays 0.',
    }),
  ];
  const { runDir, ledgerPath } = fixture(prior, findings);
  const first = runLedgerMatch({ runDir, ledgerPath, appDir: runDir, gitDiff: () => false });
  assert.equal(first.suppressed.length, 2);
  assert.equal(first.reopened.length, 0);
  assert.equal(first.open.length, 0);

  const after = readFindings(runDir);
  assert.equal(after.every((item) => item.status === 'suppressed'), true);
  assert.deepEqual(after.map((item) => item.decision_ref).sort(), ['D-0001', 'D-0002']);

  const report = buildFindingsReport({
    findings: after,
    decisions: readDecisions(ledgerPath),
    meta: { runId: 'run-second' },
  });
  assert.equal(report.counts.previouslyDecided, 2);
  assert.equal(report.sections.actionable.length, 0);
  assert.equal(report.sections.previouslyDecided.length, 2);
});

test('changing a cited file reopens exactly that decision', () => {
  const prior = [
    decision({ id: 'D-0001', code_refs: ['public/app.js:10'], reopen_if: ['code_refs_changed'] }),
    decision({
      id: 'D-0002',
      fingerprint: {
        kind: 'ux',
        screen: '/cart',
        component: '#checkout',
        lens: 'ergonomics',
        claim: 'checkout is hard to tap',
        direction: 'enlarge-target',
      },
      code_refs: ['public/cart.js:4'],
      reopen_if: ['code_refs_changed'],
    }),
  ];
  const findings = [
    finding({ id: 'F-0001' }),
    finding({
      id: 'F-0002',
      screen: '/cart',
      component: '#checkout',
      claim: 'checkout is hard to tap',
      direction: 'enlarge-target',
    }),
  ];
  const { runDir, ledgerPath } = fixture(prior, findings);
  const result = runLedgerMatch({
    runDir,
    ledgerPath,
    appDir: runDir,
    gitDiff: (commit, paths) => paths.some((file) => file.includes('public/app.js')),
  });
  assert.equal(result.reopened.length, 1);
  assert.equal(result.reopened[0].finding_id, 'F-0001');
  assert.deepEqual(result.reopened[0].triggers, ['code_refs_changed']);
  assert.equal(result.suppressed.length, 1);
  assert.equal(result.suppressed[0].finding_id, 'F-0002');
  const after = readFindings(runDir);
  assert.equal(after.find((item) => item.id === 'F-0001').status, 'candidate');
  assert.equal(after.find((item) => item.id === 'F-0002').status, 'suppressed');
});

test('opposite-direction proposal is flagged and rejected without new evidence', () => {
  const prior = [
    decision({
      id: 'D-0001',
      verdict: 'accept',
      reason: 'reproduced',
      advocate_position: 'concede',
      reopen_if: ['code_refs_changed'],
    }),
  ];
  const findings = [
    finding({
      id: 'F-0009',
      direction: 'decrease-separation',
      claim: 'destructive CTA too close to primary',
      evidence: {
        screenshots: ['shots/user-primary/01-settings.png'],
        netlog_ids: [],
        log_refs: [],
      },
    }),
  ];
  const { runDir, ledgerPath } = fixture(prior, findings);
  const result = runLedgerMatch({ runDir, ledgerPath, appDir: runDir, gitDiff: () => false });
  assert.equal(result.flipFlops.length, 1);
  assert.equal(result.flipFlops[0].reason, 'flip-flop');
  const after = readFindings(runDir);
  assert.equal(after[0].status, 'rejected');
  assert.match(after[0].decision_ref, /^D-0002$/);
  const ledger = readDecisions(ledgerPath);
  const flip = ledger.find((entry) => entry.id === 'D-0002');
  assert.equal(flip.verdict, 'reject');
  assert.equal(flip.reason, 'flip-flop');
  assert.equal(flip.fingerprint.direction, 'decrease-separation');
});

test('reintroducing a fixed bug is reported as a regression of its original id', () => {
  const prior = [
    decision({
      id: 'D-0042',
      verdict: 'accept',
      reason: 'reproduced',
      advocate_position: 'concede',
      reopen_if: [],
      code_refs: [],
    }),
  ];
  const findings = [finding({ id: 'F-0042' })];
  const { runDir, ledgerPath } = fixture(prior, findings);
  const result = runLedgerMatch({ runDir, ledgerPath, appDir: runDir, gitDiff: () => false });
  assert.equal(result.regressions.length, 1);
  assert.equal(result.regressions[0].regression_of, 'D-0042');
  assert.equal(result.suppressed.length, 0);
  const after = readFindings(runDir);
  assert.equal(after[0].status, 'candidate');
  assert.equal(after[0].decision_ref, null);
  const audit = fs.readFileSync(path.join(runDir, 'ledger-match.jsonl'), 'utf8');
  assert.match(audit, /"regression_of":"D-0042"/);
});

test('human final decisions are never reopened even when code refs change', () => {
  const prior = [
    decision({
      id: 'D-0001',
      decided_by: 'human:yarolegovich',
      action: 'override',
      reopen_if: ['code_refs_changed'],
    }),
  ];
  const { runDir, ledgerPath } = fixture(prior, [finding()]);
  const result = runLedgerMatch({
    runDir,
    ledgerPath,
    appDir: runDir,
    gitDiff: () => true,
  });
  assert.equal(result.suppressed.length, 1);
  assert.equal(result.reopened.length, 0);
  assert.equal(result.suppressed[0].reason, 'human-final');
});

test('reopen_if severity and new evidence kind fire', () => {
  const prior = decision({
    reopen_if: ['new_evidence_kind:user_report', 'severity>=P0'],
    evidence: ['shots/user-primary/01-settings.png'],
  });
  const findingP0 = finding({
    id: 'F-0001',
    severity: 'P0',
    evidence: {
      screenshots: ['shots/user-primary/01-settings.png'],
      netlog_ids: [],
      log_refs: [],
    },
  });
  assert.deepEqual(
    reopenTriggers(prior, findingP0, { gitDiff: () => false }),
    ['severity>=P0'],
  );
  const withReport = finding({
    id: 'F-0002',
    severity: 'P2',
    evidence: {
      screenshots: ['shots/user-primary/01-settings.png'],
      netlog_ids: [],
      log_refs: ['user_report:ticket-9'],
    },
  });
  // log_refs alone do not create user_report kind unless the ref names it;
  // put user_report into decision-style evidence list through hasNewEvidence path.
  const decisionWithShotOnly = prior;
  assert.equal(
    reopenTriggers(
      decisionWithShotOnly,
      {
        ...withReport,
        evidence: {
          screenshots: ['shots/user-primary/02-new.png'],
          netlog_ids: [],
          log_refs: ['user_report:ticket-9'],
        },
      },
      { gitDiff: () => false },
    ).includes('new_evidence_kind:user_report'),
    true,
  );
});

test('codeRefsChanged uses git diff against cited paths', () => {
  const entry = decision({ commit: 'deadbeef', code_refs: ['src/app.js:3', 'src/other.js:1'] });
  assert.equal(
    codeRefsChanged(entry, { gitDiff: (commit, paths) => commit === 'deadbeef' && paths.includes('src/app.js') }),
    true,
  );
  assert.equal(codeRefsChanged(entry, { gitDiff: () => false }), false);
  assert.equal(codeRefsChanged(decision({ commit: '', code_refs: ['src/app.js:1'] }), { gitDiff: () => true }), false);
});

test('semantic confirm matches a same-screen candidate the fingerprint miss', () => {
  const prior = [
    decision({
      id: 'D-0007',
      reopen_if: ['code_refs_changed'],
      fingerprint: {
        kind: 'ux',
        screen: '/settings',
        component: 'button.delete-account',
        lens: 'ergonomics',
        claim: 'delete is dangerously close to save',
        direction: 'increase-separation',
      },
    }),
  ];
  // Different component breaks deterministic identity; confirm forces the match.
  const findings = [
    finding({
      id: 'F-0007',
      component: 'button.save',
      claim: 'delete is dangerously close to save',
    }),
  ];
  const { runDir, ledgerPath } = fixture(prior, findings);
  const result = runLedgerMatch({
    runDir,
    ledgerPath,
    appDir: runDir,
    confirm: { matches: [{ finding_id: 'F-0007', decision_id: 'D-0007' }] },
    gitDiff: () => false,
  });
  assert.equal(result.suppressed.length, 1);
  assert.equal(result.suppressed[0].via, 'semantic');
});

test('CLI ledger-match writes the audit file and updates findings', () => {
  const { runDir, ledgerPath, dir } = fixture(
    [decision({ reopen_if: ['code_refs_changed'] })],
    [finding()],
  );
  const result = spawnSync(
    process.execPath,
    [cli, 'ledger-match', '--run-dir', runDir, '--ledger', ledgerPath, '--app-dir', dir, '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.suppressed.length, 1);
  assert.ok(fs.existsSync(path.join(runDir, 'ledger-match.jsonl')));
  assert.equal(readFindings(runDir)[0].status, 'suppressed');
});

test('package exports and docs mention ledger-match', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./ledger-match'], './src/ledger-match.mjs');
  const cliHelp = spawnSync(process.execPath, [cli, 'help'], { encoding: 'utf8' });
  assert.match(cliHelp.stdout, /ledger-match/);
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/SKILL.md'), 'utf8');
  assert.match(skill, /autoqa ledger-match/);
  assert.match(skill, /flip-flop/);
  assert.match(skill, /regression/);
  const docs = fs.readFileSync(path.join(repoRoot, 'docs/cli.md'), 'utf8');
  assert.match(docs, /autoqa ledger-match/);
});
