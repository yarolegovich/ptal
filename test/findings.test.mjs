import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { startDriverServer } from '../src/driver.mjs';
import {
  ADVOCATE_FIELDS,
  EVIDENCE_FIELDS,
  FINDING_CATEGORIES,
  FINDING_FIELDS,
  FINDING_SEVERITIES,
  FINDING_STATUSES,
  FINGERPRINT_FIELDS,
  FindingValidationError,
  appendFinding,
  findingsFile,
  fingerprintKey,
  normalizeFinding,
  prepareCandidate,
  readFindings,
} from '../src/findings.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(repoRoot, 'bin/autoqa.mjs');

const BASE = {
  id: 'F-0001',
  slot: 'user-primary',
  scenario: 'delete-account',
  step: 'confirm-dialog',
  category: 'ux',
  severity: 'P1',
  observed: 'Delete sits 8px from Save on /settings.',
  expected: 'The destructive action is separated from the primary action.',
  why_it_matters: 'A mis-tap can delete the account.',
  suggested_fix: 'Move delete into a secondary menu.',
  risk: 'The only delete path can become hard to reach on a narrow viewport.',
  evidence: {
    screenshots: ['shots/user-primary/01-settings.png'],
    netlog_ids: [12],
    log_refs: ['server.log:40'],
  },
  fingerprint: {
    claim: 'destructive CTA too close to primary',
    direction: 'increase-separation',
    lens: 'ergonomics',
    component: 'button.delete-account',
    screen: '/settings',
    kind: 'ux',
  },
  status: 'candidate',
  decision_ref: null,
  advocate: null,
};

function candidate(overrides = {}) {
  return {
    ...structuredClone(BASE),
    ...overrides,
  };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-findings-'));
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [binPath, ...args], {
    encoding: 'utf8',
    cwd: options.cwd ?? repoRoot,
    input: options.input,
  });
}

function schemaExamples() {
  const doc = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/findings-schema.md'), 'utf8');
  return [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => JSON.parse(match[1]));
}

test('published schema examples match the validator and name every status', () => {
  const doc = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/findings-schema.md'), 'utf8');
  const contract = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/artifact-contract.md'), 'utf8');
  const cuj = fs.readFileSync(path.join(repoRoot, 'skills/autoqa-cuj/SKILL.md'), 'utf8');
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/SKILL.md'), 'utf8');
  const cli = fs.readFileSync(path.join(repoRoot, 'docs/cli.md'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

  assert.equal(pkg.exports['./findings'], './src/findings.mjs');
  assert.deepEqual(FINDING_STATUSES, ['candidate', 'suppressed', 'contested', 'accepted', 'rejected', 'deferred']);
  assert.deepEqual(FINDING_SEVERITIES, ['P0', 'P1', 'P2']);
  assert.deepEqual(FINDING_CATEGORIES, ['correctness', 'network', 'ux', 'clarity', 'design']);
  for (const status of FINDING_STATUSES) assert.match(doc, new RegExp(`\\b${status}\\b`));
  for (const field of [...FINDING_FIELDS, ...EVIDENCE_FIELDS, ...FINGERPRINT_FIELDS, ...ADVOCATE_FIELDS]) {
    assert.match(doc, new RegExp(`\`${field}\``));
  }
  assert.match(contract, /findings-schema\.md/);
  for (const status of FINDING_STATUSES) assert.match(contract, new RegExp(`\\b${status}\\b`));
  assert.match(cuj, /drive note --json/);
  assert.match(cuj, /autoqa finding add/);
  assert.match(cuj, /findings-schema\.md/);
  assert.match(cuj, /free prose|free-prose/i);
  assert.match(skill, /drive note --json/);
  assert.match(skill, /autoqa finding add/);
  assert.match(skill, /findings-schema\.md/);
  assert.match(cli, /finding add/);
  assert.match(cli, /note --json/);

  const [candidateExample, decidedExample] = schemaExamples();
  assert.deepEqual(Object.keys(candidateExample), FINDING_FIELDS);
  assert.deepEqual(normalizeFinding(candidateExample), candidateExample);
  assert.deepEqual(prepareCandidate(candidateExample), candidateExample);
  assert.equal(candidateExample.fingerprint.direction, 'increase-separation');
  assert.equal(candidateExample.status, 'candidate');
  assert.equal(candidateExample.decision_ref, null);
  assert.equal(candidateExample.advocate, null);

  assert.deepEqual(normalizeFinding(decidedExample), decidedExample);
  assert.equal(decidedExample.status, 'accepted');
  assert.equal(decidedExample.decision_ref, 'D-0042');
  assert.deepEqual(Object.keys(decidedExample.advocate), ADVOCATE_FIELDS);
  assert.throws(() => prepareCandidate(decidedExample), /records candidates only/);
});

test('append stores a canonical candidate and rejects invalid entries in place', () => {
  const dir = tempDir();
  try {
    const stored = appendFinding(dir, candidate());
    assert.equal(stored.status, 'candidate');
    assert.equal(stored.decision_ref, null);
    assert.equal(stored.advocate, null);
    assert.deepEqual(stored.evidence.netlog_ids, ['#12']);
    assert.deepEqual(Object.keys(stored), FINDING_FIELDS);
    assert.deepEqual(Object.keys(stored.fingerprint), FINGERPRINT_FIELDS);

    const reordered = candidate();
    reordered.id = 'F-0002';
    reordered.fingerprint = {
      direction: 'increase-separation',
      claim: reordered.fingerprint.claim,
      kind: 'ux',
      screen: '/settings',
      lens: 'ergonomics',
      component: 'button.delete-account',
    };
    const second = appendFinding(dir, reordered);
    assert.equal(fingerprintKey(stored.fingerprint), fingerprintKey(second.fingerprint));
    const opposite = candidate({
      id: 'F-0003',
      fingerprint: { ...stored.fingerprint, direction: 'decrease-separation' },
    });
    appendFinding(dir, opposite);
    assert.notEqual(fingerprintKey(stored.fingerprint), fingerprintKey(opposite.fingerprint));

    const lines = fs.readFileSync(findingsFile(dir), 'utf8').trim().split('\n');
    assert.equal(lines.length, 3);
    assert.deepEqual(readFindings(dir).map((item) => item.id), ['F-0001', 'F-0002', 'F-0003']);

    const before = fs.readFileSync(findingsFile(dir), 'utf8');
    const rejected = [
      candidate({ severity: 'p1' }),
      candidate({ id: 'F-0004', category: 'nit' }),
      candidate({ id: 'F-0004', status: 'accepted' }),
      candidate({ id: 'F-0004', decision_ref: 'D-0001' }),
      candidate({
        id: 'F-0004',
        advocate: { position: 'concede', argument: 'seen', evidence: ['shots/a.png'] },
      }),
      candidate({ id: 'F-0004', evidence: ['shots/a.png'] }),
      candidate({ id: 'F-0004', fingerprint: { ...stored.fingerprint, direction: 'closer together' } }),
      candidate({ id: 'F-0004', extra: true }),
      candidate({ id: 'F-0001' }),
    ];
    for (const input of rejected) {
      assert.throws(() => appendFinding(dir, input), FindingValidationError);
    }
    assert.equal(fs.readFileSync(findingsFile(dir), 'utf8'), before);

    const missingDirection = candidate({ id: 'F-0009' });
    delete missingDirection.fingerprint.direction;
    assert.throws(() => appendFinding(dir, missingDirection), /fingerprint\.direction must be a slug/);

    const noEvidence = candidate({ id: 'F-0010', evidence: { screenshots: [], netlog_ids: [], log_refs: [] } });
    assert.throws(() => appendFinding(dir, noEvidence), /evidence needs a screenshot path, a netlog id, or a log ref/);
    assert.equal(fs.readFileSync(findingsFile(dir), 'utf8'), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt findings file blocks the next append', () => {
  const dir = tempDir();
  try {
    const file = findingsFile(dir);
    fs.writeFileSync(file, '{"id":"nope"}\n');
    assert.throws(() => appendFinding(dir, candidate()), /findings\.jsonl:1/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"id":"nope"}\n');
    assert.throws(() => readFindings(dir), /findings\.jsonl:1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('omitted candidate defaults and a missing run directory are distinct errors', () => {
  const dir = tempDir();
  try {
    const input = candidate();
    delete input.status;
    delete input.decision_ref;
    delete input.advocate;
    delete input.slot;
    const stored = appendFinding(dir, input, { slot: 'user-primary' });
    assert.equal(stored.slot, 'user-primary');
    assert.equal(stored.status, 'candidate');
    assert.throws(
      () => appendFinding(dir, candidate({ slot: 'user-power' }), { slot: 'user-primary' }),
      /slot must match the recording slot \(user-primary\)/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const parent = tempDir();
  try {
    const missing = path.join(parent, 'nope');
    assert.throws(() => appendFinding(missing, candidate()), /run directory does not exist/);
    assert.equal(fs.existsSync(missing), false);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('drive note --json appends for its own slot and rejects prose and invalid objects', async () => {
  const runDir = tempDir();
  const shots = path.join(runDir, 'shots');
  const page = {
    setDefaultTimeout() {},
    on() {},
    url() {
      return 'http://127.0.0.1:9/settings';
    },
  };
  const handle = await startDriverServer(
    [
      '--slot', 'user-primary',
      '--origin', 'http://127.0.0.1:9',
      '--port', '0',
      '--token', 'test-token',
      '--shots', shots,
      '--run-dir', runDir,
    ],
    { page },
  );
  const bare = await startDriverServer(
    ['--slot', 'user-primary', '--origin', 'http://127.0.0.1:9', '--port', '0', '--token', 'test-token', '--shots', shots],
    { page },
  );

  async function post(port, argv, stdin) {
    const res = await fetch(`http://127.0.0.1:${port}/cmd`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AutoQA-Token': 'test-token' },
      body: JSON.stringify({ argv, ...(stdin === undefined ? {} : { stdin }) }),
      signal: AbortSignal.timeout(4000),
    });
    return res.json();
  }

  try {
    const input = candidate();
    delete input.slot;
    const noted = await post(handle.port, ['note', '--json', JSON.stringify(input)]);
    assert.equal(noted.ok, true, noted.error);
    const stored = JSON.parse(noted.result);
    assert.equal(stored.slot, 'user-primary');
    assert.equal(stored.id, 'F-0001');
    assert.equal(readFindings(runDir).length, 1);

    const piped = candidate({ id: 'F-0002' });
    delete piped.slot;
    const fromStdin = await post(handle.port, ['note', '--json'], JSON.stringify(piped));
    assert.equal(fromStdin.ok, true, fromStdin.error);
    assert.equal(JSON.parse(fromStdin.result).id, 'F-0002');

    const before = fs.readFileSync(findingsFile(runDir), 'utf8');
    const prose = await post(handle.port, ['note', 'the button is too close']);
    assert.equal(prose.ok, false);
    assert.match(prose.error, /Free prose is rejected/);
    const invalid = await post(handle.port, ['note', '--json', JSON.stringify(candidate({ id: 'F-0003', severity: 'high' }))]);
    assert.equal(invalid.ok, false);
    assert.match(invalid.error, /severity must be one of P0, P1, P2/);
    const otherSlot = await post(handle.port, ['note', '--json', JSON.stringify(candidate({ id: 'F-0003', slot: 'user-power' }))]);
    assert.equal(otherSlot.ok, false);
    assert.match(otherSlot.error, /recording slot \(user-primary\)/);
    assert.equal(fs.readFileSync(findingsFile(runDir), 'utf8'), before);

    const noRun = await post(bare.port, ['note', '--json', JSON.stringify(candidate({ id: 'F-0004' }))]);
    assert.equal(noRun.ok, false);
    assert.match(noRun.error, /--run-dir/);
    assert.equal(fs.readdirSync(runDir).includes('findings.jsonl'), true);
    assert.equal(readFindings(runDir).length, 2);
  } finally {
    await handle.close();
    await bare.close();
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('autoqa finding add writes the current run and rejects prose', () => {
  const project = tempDir();
  const scratch = tempDir();
  try {
    const workDir = path.join(project, 'work');
    fs.writeFileSync(
      path.join(project, 'autoqa.config.mjs'),
      `export default {\n  name: 'findings',\n  workDir: ${JSON.stringify(workDir)},\n  target: { frontend: { mode: 'proxy', url: 'http://127.0.0.1:9' } },\n};\n`,
    );
    const opened = runCli(['workflow', 'open', '--dir', project], { cwd: project });
    assert.equal(opened.status, 0, opened.stderr);
    const runDir = opened.stdout.match(/run directory: (.+)/)[1].trim();

    const added = runCli(['finding', 'add', '--dir', project, '--json', JSON.stringify(candidate())], { cwd: project });
    assert.equal(added.status, 0, added.stderr);
    assert.equal(JSON.parse(added.stdout).id, 'F-0001');
    assert.equal(readFindings(runDir).length, 1);

    const piped = runCli(['finding', 'add', '--run-dir', runDir, '--slot', 'chaos-network'], {
      cwd: project,
      input: JSON.stringify(candidate({ id: 'F-0008', slot: undefined })),
    });
    assert.equal(piped.status, 0, piped.stderr);
    assert.equal(JSON.parse(piped.stdout).slot, 'chaos-network');

    const before = fs.readFileSync(findingsFile(runDir), 'utf8');
    const bad = runCli(['finding', 'add', '--run-dir', runDir, '--json', '{"severity":"P1"}'], { cwd: project });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /\[autoqa\] error: invalid finding:/);
    const prose = runCli(['finding', 'add', '--run-dir', scratch, 'the save button overlaps'], { cwd: project });
    assert.equal(prose.status, 1);
    assert.match(prose.stderr, /Free prose is rejected/);
    assert.equal(fs.existsSync(findingsFile(scratch)), false);
    assert.equal(fs.readFileSync(findingsFile(runDir), 'utf8'), before);

    const help = runCli(['finding', '--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /finding add/);
    assert.match(help.stdout, /findings-schema\.md/);
    const top = runCli(['--help']);
    assert.match(top.stdout, /finding add \[--run-dir <dir>\]/);
    const unknown = runCli(['finding', 'publish']);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown finding command/);
    const missing = runCli(['finding', 'add', '--json', JSON.stringify(candidate())], { cwd: scratch });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /no run directory/);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
