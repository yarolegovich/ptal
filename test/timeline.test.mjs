import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { startDriverServer } from '../src/driver.mjs';
import { appendFinding, normalizeFinding, readFindings } from '../src/findings.mjs';
import {
  SLOW_ACTION_MS,
  analyzeTimeline,
  buildTimeline,
  recordTimelineFindings,
} from '../src/timeline.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(repoRoot, 'bin/autoqa.mjs');
const T0 = Date.parse('2026-12-17T12:00:00.000Z');

function at(ms) {
  return new Date(T0 + ms).toISOString();
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-timeline-'));
}

function runCli(args) {
  return spawnSync(process.execPath, [binPath, ...args], {
    encoding: 'utf8',
    cwd: repoRoot,
  });
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = rows.map((row) => JSON.stringify(row)).join('\n');
  fs.writeFileSync(file, body ? `${body}\n` : '');
}

function readJsonl(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function steps(events, options) {
  return analyzeTimeline(events, options).map((item) => item.finding.step);
}

function action(overrides = {}) {
  return {
    kind: 'action',
    slot: 'user-primary',
    source: 'driver',
    action: 'click',
    args: ['@1'],
    ok: true,
    durationMs: 40,
    ts: at(0),
    urlBefore: 'http://127.0.0.1/cart',
    url: 'http://127.0.0.1/cart',
    ref: 'slots/user-primary/trace.jsonl:1',
    ...overrides,
  };
}

function request(overrides = {}) {
  return {
    kind: 'request',
    slot: 'user-primary',
    source: 'netlog',
    id: 1,
    method: 'POST',
    url: 'http://127.0.0.1/api/save',
    status: 200,
    durationMs: 30,
    injected: false,
    ts: at(30),
    ...overrides,
  };
}

const CANDIDATE = {
  id: 'F-0001',
  slot: 'user-primary',
  scenario: 'checkout',
  step: 'pay',
  category: 'ux',
  severity: 'P2',
  observed: 'Pay sits against the edge of the cart.',
  expected: 'Pay is inset from the screen edge.',
  why_it_matters: 'The label can be clipped.',
  suggested_fix: 'Inset the button.',
  risk: 'A larger inset can push the total below the fold.',
  evidence: {
    screenshots: ['shots/user-primary/cart.png'],
    netlog_ids: [],
    log_refs: [],
  },
  fingerprint: {
    kind: 'ux',
    screen: '/cart',
    component: 'button.pay',
    lens: 'ergonomics',
    claim: 'pay button clipped',
    direction: 'inset-pay',
  },
  status: 'candidate',
  decision_ref: null,
  advocate: null,
};

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function createEmitPage() {
  const listeners = new Map();
  let current = 'about:blank';
  return {
    setDefaultTimeout() {},
    on(event, fn) {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
    },
    url() {
      return current;
    },
    async title() {
      return '';
    },
    async goto(target) {
      current = String(target);
      await emitRoundTrip(listeners, 'GET', current);
    },
    async waitForLoadState() {},
    async evaluate() {
      return [];
    },
  };
}

async function emitRoundTrip(listeners, method, url) {
  const req = {
    method: () => method,
    url: () => url,
    failure: () => null,
  };
  for (const fn of listeners.get('request') || []) fn(req);
  const response = await fetch(url);
  const body = await response.text();
  const headers = {};
  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const res = {
    request: () => req,
    url: () => url,
    status: () => response.status,
    headers: () => headers,
    text: async () => body,
  };
  for (const fn of listeners.get('response') || []) await fn(res);
}

async function postCmd(port, token, argv) {
  const res = await fetch(`http://127.0.0.1:${port}/cmd`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-AutoQA-Token': token },
    body: JSON.stringify({ argv }),
    signal: AbortSignal.timeout(10000),
  });
  return res.json();
}

async function startSlot(runDir, id, origin) {
  return startDriverServer(
    [
      '--slot', id,
      '--origin', origin,
      '--port', '0',
      '--token', `token-${id}`,
      '--shots', path.join(runDir, 'shots', id),
      '--run-dir', runDir,
    ],
    { page: createEmitPage() },
  );
}

test('timeline help names the stream and the candidate pass', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/SKILL.md'), 'utf8');
  const reference = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/timeline.md'), 'utf8');
  const cli = fs.readFileSync(path.join(repoRoot, 'docs/cli.md'), 'utf8');

  assert.equal(pkg.exports['./timeline'], './src/timeline.mjs');
  assert.equal(SLOW_ACTION_MS, 1000);
  assert.match(skill, /autoqa timeline analyze/);
  assert.match(skill, /candidate/);
  assert.match(skill, /does not verdict|are not a verdict/);
  assert.match(reference, /more than 1s|more than 1000ms/);
  assert.match(reference, /not injected/);
  assert.match(cli, /autoqa timeline analyze/);

  const help = runCli(['timeline', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--slot/);
  assert.match(help.stdout, /--json/);
  assert.match(help.stdout, /analyze/);
  assert.match(help.stdout, /more than 1s/);
  const top = runCli(['help']);
  assert.match(top.stdout, /timeline analyze/);
  const unknown = runCli(['timeline', 'publish']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown timeline command/);
});

test('one slot stream interleaves its actions, requests, console, server log, and faults', () => {
  const dir = tempDir();
  try {
    writeJsonl(path.join(dir, 'slots/user-primary/trace.jsonl'), [
      {
        ts: at(0),
        seq: 1,
        kind: 'action',
        source: 'driver',
        action: 'click',
        args: ['@2'],
        ok: true,
        durationMs: 30,
        urlBefore: 'http://127.0.0.1/cart',
        url: 'http://127.0.0.1/cart',
      },
      {
        ts: at(20),
        seq: 2,
        kind: 'request',
        source: 'netlog',
        id: 7,
        method: 'POST',
        url: 'http://127.0.0.1/api/cart',
        status: 200,
        durationMs: 15,
        injected: false,
        faultReason: null,
      },
      {
        ts: at(25),
        seq: 3,
        kind: 'console',
        source: 'console',
        message: 'console: cart refreshed',
      },
    ]);
    writeJsonl(path.join(dir, 'slots/user-power/trace.jsonl'), [
      {
        ts: at(10),
        seq: 1,
        kind: 'action',
        source: 'driver',
        action: 'open',
        args: ['/other'],
        ok: true,
        durationMs: 10,
        urlBefore: 'about:blank',
        url: 'http://127.0.0.1/other',
      },
    ]);
    fs.writeFileSync(path.join(dir, 'server.log'), `[${at(15)}] listening on 8080\n`);
    writeJsonl(path.join(dir, 'faults.jsonl'), [
      {
        ts: at(30),
        slot: 'user-primary',
        method: 'POST',
        path: '/api/cart',
        action: 'delay',
        status: 0,
        delayMs: 0,
        reason: 'slow',
      },
    ]);
    appendFinding(dir, CANDIDATE);

    const view = buildTimeline(dir).filter((event) => event.slot === 'user-primary' || event.slot == null);
    assert.deepEqual(view.map((event) => event.kind), ['action', 'server', 'request', 'console', 'fault', 'finding']);
    assert.equal(view[0].action, 'click');
    assert.equal(view[0].args[0], '@2');
    assert.equal(view[2].id, 7);
    assert.match(view[2].url, /\/api\/cart$/);
    assert.ok(Date.parse(view[0].ts) < Date.parse(view[2].ts));
    assert.equal(view[3].message, 'console: cart refreshed');
    assert.equal(view[4].reason, 'slow');
    assert.equal(view[5].id, 'F-0001');
    assert.equal(view.some((event) => event.slot === 'user-power'), false);

    const full = buildTimeline(dir);
    const powerAt = full.findIndex((event) => event.slot === 'user-power');
    const primaryRequestAt = full.findIndex((event) => event.kind === 'request');
    assert.ok(powerAt > 0 && powerAt < primaryRequestAt);

    const listed = runCli(['timeline', '--run-dir', dir, '--slot', 'user-primary', '--json']);
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout).map((event) => event.kind), view.map((event) => event.kind));
    const onDisk = readJsonl(path.join(dir, 'timeline.jsonl'));
    assert.equal(onDisk.some((event) => event.slot === 'user-power'), true);

    const human = runCli(['timeline', '--run-dir', dir, '--slot', 'user-primary']);
    assert.equal(human.status, 0, human.stderr);
    const actionAt = human.stdout.indexOf('action  click @2');
    const requestAt = human.stdout.indexOf('request  #7');
    assert.ok(actionAt >= 0 && requestAt > actionAt);

    const analyzed = runCli(['timeline', 'analyze', '--run-dir', dir, '--json']);
    assert.equal(analyzed.status, 0, analyzed.stderr);
    assert.deepEqual(JSON.parse(analyzed.stdout), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('timeline checks slow actions, silent failures, retry storms, real backend errors, and redirects', () => {
  assert.deepEqual(
    steps([
      action({ durationMs: SLOW_ACTION_MS, ts: at(0) }),
      request({ durationMs: SLOW_ACTION_MS, ts: at(SLOW_ACTION_MS), id: 4 }),
    ]),
    [],
  );

  const slow = analyzeTimeline([
    action({ durationMs: SLOW_ACTION_MS + 1, ts: at(0) }),
    request({
      durationMs: SLOW_ACTION_MS + 1,
      ts: at(SLOW_ACTION_MS + 1),
      id: 4,
      method: 'GET',
      url: 'http://127.0.0.1/api/slow',
    }),
  ]);
  assert.deepEqual(slow.map((item) => item.finding.step), ['slow-action']);
  assert.equal(slow[0].finding.category, 'ux');
  assert.equal(slow[0].finding.status, 'candidate');
  assert.equal(slow[0].finding.decision_ref, null);
  assert.equal(slow[0].finding.advocate, null);
  assert.equal(slow[0].finding.id, 'F-0001');
  assert.match(slow[0].finding.observed, /no feedback/);
  assert.match(slow[0].finding.observed, /\/api\/slow/);
  assert.deepEqual(slow[0].finding.evidence.netlog_ids, ['#4']);

  assert.deepEqual(
    steps([
      action({ durationMs: 1500, ts: at(0) }),
      request({ durationMs: 1500, ts: at(1500), id: 4 }),
      { kind: 'console', slot: 'user-primary', message: 'console: still working', ts: at(200) },
    ]),
    [],
  );

  assert.deepEqual(
    steps([
      action({ durationMs: 1500, ts: at(0) }),
      request({ durationMs: 40, ts: at(40), id: 4 }),
    ]),
    [],
  );

  const silent = analyzeTimeline([
    action({ durationMs: 80, ts: at(0) }),
    request({ status: 500, durationMs: 20, ts: at(20), id: 8, injected: false }),
  ]);
  assert.deepEqual(silent.map((item) => item.finding.step).sort(), ['backend-error', 'silent-failure']);
  const silentFinding = silent.find((item) => item.finding.step === 'silent-failure').finding;
  assert.equal(silentFinding.category, 'ux');
  assert.equal(silentFinding.status, 'candidate');
  assert.equal(silentFinding.decision_ref, null);
  assert.equal(normalizeFinding(silentFinding).advocate, null);

  const injected = analyzeTimeline([
    action({ durationMs: 80, ts: at(0) }),
    request({ status: 500, durationMs: 20, ts: at(20), id: 9, injected: true, faultReason: 'write-500' }),
  ]);
  assert.deepEqual(injected.map((item) => item.finding.step), ['silent-failure']);
  assert.match(injected[0].finding.observed, /injected/);
  assert.equal(injected.some((item) => item.finding.category === 'network'), false);

  assert.deepEqual(
    steps([
      action({ durationMs: 80, ts: at(0) }),
      request({ status: 500, durationMs: 20, ts: at(20), id: 8 }),
      { kind: 'console', slot: 'user-primary', message: 'console: save failed', ts: at(30) },
    ]),
    ['backend-error'],
  );

  assert.deepEqual(
    steps([
      action({ durationMs: 40, ts: at(0) }),
      request({ status: 0, durationMs: 5, ts: at(5), id: 2, errorPreview: 'net::ERR_ABORTED' }),
    ]),
    [],
  );

  const retried = [
    request({ id: 1, method: 'GET', url: 'http://127.0.0.1/api/items', ts: at(0), durationMs: 10 }),
    request({ id: 2, method: 'GET', url: 'http://127.0.0.1/api/items', ts: at(100), durationMs: 10 }),
  ];
  assert.deepEqual(steps(retried), []);
  const storm = analyzeTimeline([
    ...retried,
    request({ id: 3, method: 'GET', url: 'http://127.0.0.1/api/items', ts: at(200), durationMs: 10 }),
  ]);
  assert.deepEqual(storm.map((item) => item.finding.step), ['retry-storm']);
  assert.equal(storm[0].finding.category, 'ux');
  assert.deepEqual(storm[0].finding.evidence.netlog_ids, ['#1', '#2', '#3']);
  assert.deepEqual(
    steps([
      request({ id: 1, method: 'GET', url: 'http://127.0.0.1/app.js', ts: at(0), durationMs: 10 }),
      request({ id: 2, method: 'GET', url: 'http://127.0.0.1/app.js', ts: at(10), durationMs: 10 }),
      request({ id: 3, method: 'GET', url: 'http://127.0.0.1/app.js', ts: at(20), durationMs: 10 }),
    ]),
    [],
  );

  const redirect = analyzeTimeline([
    action({
      action: 'open',
      args: ['/dashboard'],
      urlBefore: 'http://127.0.0.1/',
      url: 'http://127.0.0.1/login',
      ref: 'slots/user-primary/trace.jsonl:4',
    }),
  ]);
  assert.deepEqual(redirect.map((item) => item.finding.step), ['surprising-redirect']);
  assert.match(redirect[0].finding.observed, /\/dashboard/);
  assert.match(redirect[0].finding.observed, /\/login/);
  assert.equal(redirect[0].finding.evidence.log_refs[0], 'slots/user-primary/trace.jsonl:4');
  assert.deepEqual(
    steps([
      action({
        action: 'open',
        args: ['/dashboard'],
        urlBefore: 'http://127.0.0.1/',
        url: 'http://127.0.0.1/dashboard/',
      }),
    ]),
    [],
  );
});

test('server errors that match an injected fault are not backend findings', () => {
  const dir = tempDir();
  try {
    writeJsonl(path.join(dir, 'faults.jsonl'), [
      {
        ts: at(1000),
        slot: 'user-primary',
        method: 'POST',
        path: '/api/save',
        action: 'status',
        status: 500,
        delayMs: 0,
        reason: 'write-500',
      },
    ]);
    fs.writeFileSync(
      path.join(dir, 'server.log'),
      [
        `[${at(1000)}] ERROR POST /api/save 500 write-500`,
        `[${at(3000)}] ERROR POST /api/export 500 database down`,
        `[${at(12000)}] ERROR POST /api/save 500 still broken`,
        '',
      ].join('\n'),
    );

    const { findings } = recordTimelineFindings(dir);
    assert.equal(findings.length, 2);
    assert.equal(findings.every((finding) => finding.category === 'network' && finding.status === 'candidate'), true);
    assert.equal(findings.every((finding) => finding.decision_ref === null && finding.advocate === null), true);
    const observed = findings.map((finding) => finding.observed).join('\n');
    assert.match(observed, /database down/);
    assert.match(observed, /still broken/);
    assert.doesNotMatch(observed, /write-500/);
    assert.equal(fs.existsSync(path.join(dir, 'decisions.jsonl')), false);
    assert.equal(fs.existsSync(path.join(dir, '.autoqa/decisions.jsonl')), false);

    const again = recordTimelineFindings(dir);
    assert.deepEqual(again.findings, []);
    assert.equal(readFindings(dir).length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt trace is rejected and a missing run directory is an error', () => {
  const dir = tempDir();
  try {
    writeJsonl(path.join(dir, 'slots/user-primary/trace.jsonl'), []);
    fs.writeFileSync(path.join(dir, 'slots/user-primary/trace.jsonl'), '{nope}\n');
    assert.throws(() => buildTimeline(dir), /slots\/user-primary\/trace\.jsonl:1 is not JSON/);
    const missing = runCli(['timeline', '--run-dir', path.join(dir, 'missing'), '--json']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /run directory does not exist/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the timeline for one slot interleaves that slot\'s actions with the requests they caused', async () => {
  const runDir = tempDir();
  const server = http.createServer((req, res) => {
    req.resume();
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '2', Connection: 'close' });
      res.end('ok');
    }, 40);
  });
  const origin = await listen(server);
  let primary;
  let power;
  try {
    primary = await startSlot(runDir, 'user-primary', origin);
    power = await startSlot(runDir, 'user-power', origin);
    const first = await postCmd(primary.port, 'token-user-primary', ['open', '/a']);
    assert.equal(first.ok, true, first.error);
    const second = await postCmd(primary.port, 'token-user-primary', ['open', '/b']);
    assert.equal(second.ok, true, second.error);
    const other = await postCmd(power.port, 'token-user-power', ['open', '/c']);
    assert.equal(other.ok, true, other.error);

    const listed = runCli(['timeline', '--run-dir', runDir, '--slot', 'user-primary', '--json']);
    assert.equal(listed.status, 0, listed.stderr);
    const view = JSON.parse(listed.stdout);
    const pairs = view.filter((event) => event.kind === 'action' || event.kind === 'request');
    assert.deepEqual(pairs.map((event) => event.kind), ['action', 'request', 'action', 'request']);
    assert.deepEqual(pairs.filter((event) => event.kind === 'action').map((event) => event.args[0]), ['/a', '/b']);
    assert.deepEqual(pairs.filter((event) => event.kind === 'request').map((event) => new URL(event.url).pathname), ['/a', '/b']);
    assert.equal(pairs.every((event) => event.slot === 'user-primary'), true);
    assert.ok(Date.parse(pairs[0].ts) <= Date.parse(pairs[1].ts));
    assert.ok(Date.parse(pairs[1].ts) <= Date.parse(pairs[2].ts));
    assert.ok(Date.parse(pairs[2].ts) <= Date.parse(pairs[3].ts));
    assert.equal(view.some((event) => event.slot === 'user-power'), false);
    assert.equal(readJsonl(path.join(runDir, 'timeline.jsonl')).some((event) => event.slot === 'user-power'), true);

    const analyzed = runCli(['timeline', 'analyze', '--run-dir', runDir, '--json']);
    assert.equal(analyzed.status, 0, analyzed.stderr);
    assert.deepEqual(JSON.parse(analyzed.stdout), []);
  } finally {
    if (primary) await primary.close();
    if (power) await power.close();
    await closeServer(server);
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('a planted slow endpoint produces a candidate UX finding', async () => {
  const runDir = tempDir();
  const server = http.createServer((req, res) => {
    req.resume();
    const delay = new URL(req.url || '/', 'http://127.0.0.1').pathname === '/api/slow' ? 1300 : 20;
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '2', Connection: 'close' });
      res.end('ok');
    }, delay);
  });
  const origin = await listen(server);
  let handle;
  try {
    handle = await startSlot(runDir, 'user-primary', origin);
    const opened = await postCmd(handle.port, 'token-user-primary', ['open', '/api/slow']);
    assert.equal(opened.ok, true, opened.error);

    const listed = runCli(['timeline', '--run-dir', runDir, '--slot', 'user-primary', '--json']);
    assert.equal(listed.status, 0, listed.stderr);
    const view = JSON.parse(listed.stdout);
    const pairs = view.filter((event) => event.kind === 'action' || event.kind === 'request');
    assert.deepEqual(pairs.map((event) => event.kind), ['action', 'request']);
    const slowRequest = pairs.find((event) => event.kind === 'request');
    assert.equal(slowRequest.injected, false);
    assert.match(slowRequest.url, /\/api\/slow$/);
    assert.ok(slowRequest.durationMs > SLOW_ACTION_MS, `slow endpoint took ${slowRequest.durationMs}ms`);
    assert.ok(pairs[0].durationMs > SLOW_ACTION_MS, `open took ${pairs[0].durationMs}ms`);

    const analyzed = runCli(['timeline', 'analyze', '--run-dir', runDir, '--json']);
    assert.equal(analyzed.status, 0, analyzed.stderr);
    const findings = JSON.parse(analyzed.stdout);
    assert.equal(findings.length, 1);
    const finding = findings[0];
    assert.equal(finding.category, 'ux');
    assert.equal(finding.severity, 'P2');
    assert.equal(finding.status, 'candidate');
    assert.equal(finding.decision_ref, null);
    assert.equal(finding.advocate, null);
    assert.equal(finding.slot, 'user-primary');
    assert.equal(finding.step, 'slow-action');
    assert.match(finding.observed, /no feedback/);
    assert.match(finding.observed, /\/api\/slow/);
    assert.equal(finding.fingerprint.kind, 'ux');
    assert.equal(finding.fingerprint.direction, 'show-pending-state');
    assert.ok(finding.evidence.netlog_ids.length > 0);
    assert.deepEqual(normalizeFinding(finding), finding);
    assert.equal(readFindings(runDir).length, 1);
    assert.equal(fs.existsSync(path.join(runDir, 'decisions.jsonl')), false);
    assert.equal(fs.existsSync(path.join(runDir, '.autoqa/decisions.jsonl')), false);

    const again = runCli(['timeline', 'analyze', '--run-dir', runDir, '--json']);
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(JSON.parse(again.stdout), []);
    assert.equal(readFindings(runDir).length, 1);
  } finally {
    if (handle) await handle.close();
    await closeServer(server);
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
