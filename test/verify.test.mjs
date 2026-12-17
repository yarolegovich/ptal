import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { startShopServer } from '../examples/buggy-shop/server.mjs';
import { startDriverServer } from '../src/driver.mjs';
import { findingsFile, readFindings } from '../src/findings.mjs';
import { scenariosFromMarkdown, verifyRun } from '../src/verify.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(repoRoot, 'bin/autoqa.mjs');

function tempRun() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-verify-'));
}

function runCli(args) {
  return spawnSync(process.execPath, [binPath, ...args], { encoding: 'utf8' });
}

function writeShot(runDir, slot, name, meta = {}) {
  const dir = path.join(runDir, 'shots', slot);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(path.join(dir, `${name}.meta.json`), JSON.stringify({
    name,
    slot,
    route: '/',
    ts: '2026-12-17T00:00:00.000Z',
    visibleText: '',
    recentNetwork: [],
    ...meta,
    name,
    slot,
  }));
}

function writeScenarios(runDir, scenarios) {
  const body = scenarios.map((scenario) => `\`\`\`autoqa-scenario\n${JSON.stringify(scenario, null, 2)}\n\`\`\`\n`).join('\n');
  fs.writeFileSync(path.join(runDir, 'scenarios.md'), `# Scenarios\n\n${body}`);
}

const addMug = {
  id: 'add-trail-mug',
  steps: [
    {
      id: 'catalog',
      slot: 'user-primary',
      shot: '01-catalog',
      expect: { content: ['Trail Mug', 'Cart count: 0'], errors: 'none' },
    },
    {
      id: 'after-add',
      slot: 'user-primary',
      shot: '02-after-add',
      expect: {
        content: ['Added Trail Mug'],
        reflects: {
          request: { method: 'POST', path: '/api/cart', status: 200 },
          field: 'count',
          visiblePattern: 'Cart count:\\s*(\\d+)',
        },
      },
    },
  ],
};

function writeAddMug(runDir, { shown = '0', returned = 1, catalogTs = '2026-12-17T00:00:01.000Z', addTs = '2026-12-17T00:00:02.000Z' } = {}) {
  writeShot(runDir, 'user-primary', '01-catalog', {
    ts: catalogTs,
    visibleText: 'Trail Mug\nCart count: 0',
    recentNetwork: [],
  });
  writeShot(runDir, 'user-primary', '02-after-add', {
    ts: addTs,
    visibleText: `Trail Mug\nCart count: ${shown}\nAdded Trail Mug`,
    recentNetwork: [{
      id: 4,
      method: 'POST',
      url: 'http://127.0.0.1:18101/api/cart',
      status: 200,
      json: { count: returned, sku: 'mug' },
    }],
  });
  writeScenarios(runDir, [addMug]);
}

test('the verifier skill publishes checkable scenario examples and stays a candidate step', () => {
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/autoqa-verify/SKILL.md'), 'utf8');
  const scenarios = scenariosFromMarkdown(skill);
  assert.deepEqual(scenarios.map((scenario) => scenario.id), ['add-trail-mug', 'invite']);
  assert.equal(scenarios[0].steps[1].expect.reflects[0].request.path, '/api/cart');
  assert.equal(scenarios[0].steps[1].expect.reflects[0].field, 'count');
  assert.equal(scenarios[0].steps[0].expect.errors, 'none');
  assert.equal(scenarios[1].steps[1].expect.fromOtherUser.actor, 'user-a');
  assert.match(skill, /candidate/);
  assert.match(skill, /does not adjudicate/i);
  assert.match(skill, /do not merge/i);
  assert.match(skill, /\.autoqa\/decisions\.jsonl/);
  assert.match(skill, /status: "candidate"/);
});

test('a screenshot that shows the write response records no finding', () => {
  const runDir = tempRun();
  try {
    writeAddMug(runDir, { shown: '1', returned: 1 });
    const result = verifyRun({ runDir });
    assert.equal(result.steps, 2);
    assert.equal(result.findings.length, 0);
    assert.equal(fs.existsSync(findingsFile(runDir)), false);
    assert.equal(fs.existsSync(path.join(runDir, '.autoqa', 'decisions.jsonl')), false);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('a stale count after a write is a candidate cited to that screenshot', () => {
  const runDir = tempRun();
  try {
    writeAddMug(runDir, { shown: '0', returned: 1 });
    const ledger = path.join(runDir, '.autoqa', 'decisions.jsonl');
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
    fs.writeFileSync(ledger, 'keep\n');

    const cli = runCli(['verify', '--run-dir', runDir, '--json']);
    assert.equal(cli.status, 0, cli.stderr);
    const result = JSON.parse(cli.stdout);
    assert.equal(result.scenarios, 1);
    assert.equal(result.steps, 2);
    assert.equal(result.findings.length, 1);
    const finding = result.findings[0];
    assert.equal(finding.status, 'candidate');
    assert.equal(finding.decision_ref, null);
    assert.equal(finding.advocate, null);
    assert.equal(finding.verdict, undefined);
    assert.equal(finding.category, 'correctness');
    assert.equal(finding.severity, 'P1');
    assert.equal(finding.slot, 'user-primary');
    assert.equal(finding.scenario, 'add-trail-mug');
    assert.equal(finding.step, 'after-add');
    assert.deepEqual(finding.evidence.screenshots, ['shots/user-primary/02-after-add.png']);
    assert.deepEqual(finding.evidence.netlog_ids, ['#4']);
    assert.equal(finding.fingerprint.screen, '/');
    assert.equal(finding.fingerprint.component, 'count');
    assert.equal(finding.fingerprint.direction, 'show-response-value');
    assert.match(finding.fingerprint.claim, /count stays 0 after POST \/api\/cart returned 1/);
    assert.match(finding.observed, /Cart count: 0/);
    assert.equal(fs.existsSync(path.join(runDir, finding.evidence.screenshots[0])), true);
    assert.equal(fs.readFileSync(ledger, 'utf8'), 'keep\n');

    const stored = readFindings(runDir);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].id, 'F-0001');
    const raw = JSON.parse(fs.readFileSync(findingsFile(runDir), 'utf8'));
    assert.equal(Object.hasOwn(raw, 'verdict'), false);

    const again = runCli(['verify', '--run-dir', runDir]);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /recorded 0 candidate findings/);
    assert.doesNotMatch(again.stdout, /verdict|accepted|rejected/);
    assert.equal(readFindings(runDir).length, 1);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('checks stay on the named step, and a later run keeps the next finding id', () => {
  const runDir = tempRun();
  try {
    writeAddMug(runDir);
    fs.writeFileSync(findingsFile(runDir), `${JSON.stringify({
      id: 'F-0007',
      slot: 'user-primary',
      scenario: 'notes',
      step: 'earlier',
      category: 'ux',
      severity: 'P2',
      observed: 'A note.',
      expected: 'No note.',
      why_it_matters: 'Noise.',
      suggested_fix: 'Remove it.',
      risk: 'None.',
      evidence: { screenshots: ['shots/user-primary/01-catalog.png'], netlog_ids: [], log_refs: [] },
      fingerprint: {
        kind: 'ux',
        screen: '/notes',
        component: 'note',
        lens: 'clarity',
        claim: 'a leftover note',
        direction: 'remove-note',
      },
      status: 'candidate',
      decision_ref: null,
      advocate: null,
    })}\n`);
    const result = verifyRun({ runDir });
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].id, 'F-0008');
    assert.equal(result.findings[0].step, 'after-add');
    assert.equal(readFindings(runDir).length, 2);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('out-of-order screenshots and a missing shot write nothing', () => {
  const ordered = tempRun();
  try {
    writeAddMug(ordered, { catalogTs: '2026-12-17T00:00:05.000Z', addTs: '2026-12-17T00:00:01.000Z' });
    assert.throws(() => verifyRun({ runDir: ordered }), /earlier than 01-catalog/);
    assert.equal(fs.existsSync(findingsFile(ordered)), false);
  } finally {
    fs.rmSync(ordered, { recursive: true, force: true });
  }

  const missing = tempRun();
  try {
    writeShot(missing, 'user-primary', '01-catalog', { visibleText: 'Trail Mug\nCart count: 0' });
    writeScenarios(missing, [{
      id: 'add-trail-mug',
      steps: [{
        id: 'after-add',
        slot: 'user-primary',
        shot: '02-after-add',
        expect: addMug.steps[1].expect,
      }],
    }]);
    assert.throws(() => verifyRun({ runDir: missing }), /missing screenshot shots\/user-primary\/02-after-add\.png/);
    assert.equal(fs.existsSync(findingsFile(missing)), false);
  } finally {
    fs.rmSync(missing, { recursive: true, force: true });
  }

  const broken = tempRun();
  try {
    fs.writeFileSync(path.join(broken, 'scenarios.md'), '```autoqa-scenario\n{\n```\n');
    assert.throws(() => verifyRun({ runDir: broken }), /not JSON/);
    assert.equal(fs.existsSync(findingsFile(broken)), false);
  } finally {
    fs.rmSync(broken, { recursive: true, force: true });
  }
});

test('content, unexpected text, and raw error states each produce a candidate', () => {
  const runDir = tempRun();
  try {
    writeShot(runDir, 'user-primary', '01-draft', {
      ts: '2026-12-17T00:00:01.000Z',
      visibleText: 'Draft only',
    });
    writeShot(runDir, 'user-primary', '02-secret', {
      ts: '2026-12-17T00:00:02.000Z',
      visibleText: 'Order 1001 is secret',
    });
    writeShot(runDir, 'chaos-network', '03-crash', {
      ts: '2026-12-17T00:00:03.000Z',
      route: '/checkout',
      visibleText: 'JSON parse crash: Unexpected token <',
    });
    writeScenarios(runDir, [{
      id: 'states',
      steps: [
        {
          id: 'draft',
          slot: 'user-primary',
          shot: '01-draft',
          expect: { content: ['Saved'] },
        },
        {
          id: 'secret',
          slot: 'user-primary',
          shot: '02-secret',
          expect: { absent: ['secret'] },
        },
        {
          id: 'crash',
          slot: 'chaos-network',
          shot: '03-crash',
          expect: { errors: 'none' },
        },
      ],
    }]);
    const result = verifyRun({ runDir });
    assert.deepEqual(result.findings.map((finding) => finding.step), ['draft', 'secret', 'crash']);
    assert.equal(result.findings[0].severity, 'P1');
    assert.match(result.findings[0].fingerprint.claim, /missing Saved/);
    assert.equal(result.findings[1].severity, 'P2');
    assert.match(result.findings[1].fingerprint.claim, /unexpected secret/);
    assert.equal(result.findings[2].severity, 'P0');
    assert.equal(result.findings[2].fingerprint.screen, '/checkout');
    assert.match(result.findings[2].observed, /JSON parse crash/);
    assert.deepEqual(result.findings[2].evidence.screenshots, ['shots/chaos-network/03-crash.png']);
    for (const finding of result.findings) {
      assert.equal(finding.status, 'candidate');
      assert.equal(finding.decision_ref, null);
      assert.equal(finding.advocate, null);
    }
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('data another user should see is reported with both screenshots', () => {
  const runDir = tempRun();
  try {
    writeShot(runDir, 'user-a', '03-sent', {
      ts: '2026-12-17T00:00:01.000Z',
      visibleText: 'Invite sent',
    });
    writeShot(runDir, 'user-b', '04-inbox', {
      ts: '2026-12-17T00:00:02.000Z',
      visibleText: 'Inbox is empty',
    });
    writeScenarios(runDir, [{
      id: 'invite',
      steps: [
        {
          id: 'alice-sends',
          slot: 'user-a',
          shot: '03-sent',
          expect: { content: ['Invite sent'] },
        },
        {
          id: 'bob-sees',
          slot: 'user-b',
          shot: '04-inbox',
          expect: {
            fromOtherUser: {
              actor: 'user-a',
              sourceShot: '03-sent',
              content: ['Invite from Alice'],
            },
          },
        },
      ],
    }]);
    const missing = verifyRun({ runDir });
    assert.equal(missing.findings.length, 1);
    assert.equal(missing.findings[0].slot, 'user-b');
    assert.equal(missing.findings[0].fingerprint.direction, 'show-other-user-data');
    assert.deepEqual(missing.findings[0].evidence.screenshots, [
      'shots/user-b/04-inbox.png',
      'shots/user-a/03-sent.png',
    ]);
    assert.match(missing.findings[0].observed, /user-a/);

    writeShot(runDir, 'user-b', '04-inbox', {
      ts: '2026-12-17T00:00:02.000Z',
      visibleText: 'Invite from Alice',
    });
    fs.rmSync(findingsFile(runDir));
    const shown = verifyRun({ runDir });
    assert.equal(shown.findings.length, 0);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('verify CLI rejects a missing scenario and prints help', () => {
  const help = runCli(['verify', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /candidate/);
  assert.match(help.stdout, /decisions\.jsonl/);
  assert.match(help.stdout, /content, data from other users, and error states|content, data another user/);

  const top = runCli(['--help']);
  assert.match(top.stdout, /verify \[--run-dir <dir>\]/);

  const unknown = runCli(['verify', '--nope']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown flag --nope/);

  const empty = tempRun();
  try {
    const missing = runCli(['verify', '--run-dir', empty]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /no scenarios/);
    assert.equal(fs.existsSync(findingsFile(empty)), false);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('the example app stale cart count is reported with screenshot evidence', { timeout: 60_000 }, async () => {
  const shop = await startShopServer();
  const runDir = tempRun();
  const shots = path.join(runDir, 'shots', 'user-primary');
  let handle;
  try {
    handle = await startDriverServer([
      '--slot', 'user-primary',
      '--origin', shop.url,
      '--port', '0',
      '--token', 'tok',
      '--shots', shots,
      '--run-dir', runDir,
      '--viewport', 'iphone-15',
    ]);

    async function drive(argv) {
      const res = await fetch(`http://127.0.0.1:${handle.port}/cmd`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-AutoQA-Token': 'tok' },
        body: JSON.stringify({ argv }),
        signal: AbortSignal.timeout(30_000),
      });
      const body = await res.json();
      assert.equal(body.ok, true, `${argv.join(' ')}: ${body.error || JSON.stringify(body)}`);
      return body;
    }

    await drive(['open', '/']);
    await drive(['shot', '01-catalog']);
    await drive(['click', 'Add to cart']);
    await drive(['wait', '--text', 'Added Trail Mug']);
    await drive(['shot', '02-after-add']);

    const meta = JSON.parse(fs.readFileSync(path.join(shots, '02-after-add.meta.json'), 'utf8'));
    assert.match(meta.visibleText, /Cart count:\s*0/);
    assert.match(meta.visibleText, /Added Trail Mug/);
    const post = meta.recentNetwork.find((entry) => entry.method === 'POST' && String(entry.url).includes('/api/cart'));
    assert.ok(post, JSON.stringify(meta.recentNetwork));
    assert.equal(post.status, 200);
    assert.equal(post.json?.count, 1);

    writeScenarios(runDir, [addMug]);
    const cli = runCli(['verify', '--run-dir', runDir, '--json']);
    assert.equal(cli.status, 0, cli.stderr);
    const result = JSON.parse(cli.stdout);
    assert.equal(result.findings.length, 1);
    const finding = result.findings[0];
    assert.equal(finding.step, 'after-add');
    assert.equal(finding.status, 'candidate');
    assert.equal(finding.decision_ref, null);
    assert.equal(finding.advocate, null);
    assert.equal(finding.evidence.screenshots[0], 'shots/user-primary/02-after-add.png');
    assert.match(finding.fingerprint.claim, /count stays 0 after POST \/api\/cart returned 1/);
    const png = fs.readFileSync(path.join(runDir, finding.evidence.screenshots[0]));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(fs.existsSync(path.join(runDir, '.autoqa', 'decisions.jsonl')), false);
    assert.equal(readFindings(runDir).length, 1);
  } finally {
    if (handle) await handle.close();
    await shop.close();
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
