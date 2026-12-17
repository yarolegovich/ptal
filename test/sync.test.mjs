import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { startDriverServer } from '../src/driver.mjs';
import { cmdStart, cmdStop } from '../src/harness.mjs';
import { startDirectFaultControl, startProxyCluster } from '../src/proxy.mjs';
import {
  DEFAULT_SYNC_TIMEOUT_MS,
  MAX_SYNC_TIMEOUT_MS,
  createSyncHub,
  parseSyncTimeout,
} from '../src/sync.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const driverPath = path.join(repoRoot, 'src/driver.mjs');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-sync-'));
}

function readLog(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function canBind(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true));
    });
  });
}

async function reserveDriverBase() {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const base = 20000 + Math.floor(Math.random() * 20000);
    if ((await canBind(base)) && (await canBind(base + 1))) return base;
  }
  throw new Error('could not reserve two consecutive driver ports');
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function until(fn, ms = 5000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < ms) {
    last = await fn();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`condition was not met: ${JSON.stringify(last)}`);
}

function postJson(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('sync timeout parsing rejects bad values and caps the wait', () => {
  assert.equal(parseSyncTimeout(undefined), DEFAULT_SYNC_TIMEOUT_MS);
  assert.equal(parseSyncTimeout('0'), 0);
  assert.equal(parseSyncTimeout(1500), 1500);
  assert.throws(() => parseSyncTimeout(true), /--timeout requires/);
  assert.throws(() => parseSyncTimeout('-1'), /non-negative integer/);
  assert.throws(() => parseSyncTimeout('1.5'), /non-negative integer/);
  assert.throws(() => parseSyncTimeout(MAX_SYNC_TIMEOUT_MS + 1), /cannot exceed/);
});

test('signal and wait meet in either order and share one scenario log', async () => {
  const dir = tempDir();
  const logPath = path.join(dir, 'scenario.log');
  const hub = createSyncHub({ scenarioLogPath: logPath, slots: ['user-a', 'user-b', 'user-c'] });
  try {
    assert.equal(fs.readFileSync(logPath, 'utf8'), '');
    for (let i = 0; i < 40; i += 1) {
      const name = i === 0 ? 'invited' : `race-${i}`;
      const signalFirst = i % 2 === 0;
      let opened = false;
      if (signalFirst) {
        const published = hub.signal({ name, slot: 'user-a' });
        assert.equal(published.already, false);
        assert.equal(opened, false);
        const result = await hub.wait({ name, slot: 'user-b', timeoutMs: 1000 });
        assert.equal(result.ok, true);
        assert.equal(result.signaledBy, 'user-a');
        assert.equal(result.waitedMs, 0);
        assert.equal(opened, false);
        opened = true;
      } else {
        const pending = hub.wait({ name, slot: 'user-b', timeoutMs: 1000 }).then((result) => {
          assert.equal(opened, false);
          opened = true;
          return result;
        });
        assert.equal(opened, false);
        hub.signal({ name, slot: 'user-a' });
        const result = await pending;
        assert.equal(result.ok, true);
        assert.equal(result.signaledBy, 'user-a');
        assert.equal(opened, true);
      }
      const again = hub.signal({ name, slot: 'user-c' });
      assert.equal(again.already, true);
      assert.equal(again.signaledBy, 'user-a');
      const events = readLog(logPath).filter((event) => event.name === name);
      const signalAt = events.findIndex((event) => event.event === 'signal' && event.slot === 'user-a');
      const waitedAt = events.findIndex((event) => event.event === 'wait' && event.slot === 'user-b' && event.status === 'signaled');
      assert.ok(signalAt >= 0 && waitedAt > signalAt, `log order for ${name}`);
    }

    const both = Promise.all([
      hub.wait({ name: 'ready', slot: 'user-b', timeoutMs: 1000 }),
      hub.wait({ name: 'ready', slot: 'user-c', timeoutMs: 1000 }),
    ]);
    hub.signal({ name: 'ready', slot: 'user-a' });
    const released = await both;
    assert.deepEqual(released.map((item) => item.signaledBy), ['user-a', 'user-a']);

    const timed = await hub.wait({ name: 'missing', slot: 'user-b', timeoutMs: 30 });
    assert.equal(timed.ok, false);
    assert.equal(timed.status, 'timeout');
    assert.match(timed.error, /timed out waiting for signal "missing" after 30ms/);
    assert.throws(() => hub.signal({ name: '../invited', slot: 'user-a' }), /signal name must be/);
    assert.throws(() => hub.signal({ name: 'invited', slot: 'stranger' }), /unknown slot "stranger"/);
  } finally {
    hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the control server parks a wait until the other slot signals', async () => {
  const dir = tempDir();
  const logPath = path.join(dir, 'scenario.log');
  const control = await startDirectFaultControl({
    slots: [
      { id: 'user-a', faultInjected: false },
      { id: 'user-b', faultInjected: false },
    ],
    controlPort: 0,
    scenarioLogPath: logPath,
  });
  try {
    assert.equal(fs.readFileSync(logPath, 'utf8'), '');
    for (let i = 0; i < 20; i += 1) {
      const name = i === 7 ? 'invited' : `http-${i}`;
      if (i % 2 === 0) {
        const pending = postJson(`${control.controlUrl}/_autoqa/sync/wait`, {
          slot: 'user-b',
          name,
          timeoutMs: 2000,
        });
        await until(async () => {
          const snap = await (await fetch(`${control.controlUrl}/_autoqa/sync`)).json();
          return snap.waiting.some((item) => item.name === name && item.slots.includes('user-b'));
        });
        const published = await postJson(`${control.controlUrl}/_autoqa/sync/signal`, { slot: 'user-a', name });
        assert.equal(published.status, 200);
        const result = await (await pending).json();
        assert.equal(result.ok, true);
        assert.equal(result.signaledBy, 'user-a');
      } else {
        const published = await postJson(`${control.controlUrl}/_autoqa/sync/signal`, { slot: 'user-a', name });
        assert.equal((await published.json()).already, false);
        const result = await (await postJson(`${control.controlUrl}/_autoqa/sync/wait`, {
          slot: 'user-b',
          name,
          timeoutMs: 2000,
        })).json();
        assert.equal(result.ok, true);
        assert.equal(result.waitedMs, 0);
        assert.equal(result.signaledBy, 'user-a');
      }
    }

    const late = await postJson(`${control.controlUrl}/_autoqa/sync/wait`, {
      slot: 'user-b',
      name: 'late',
      timeoutMs: 40,
    });
    assert.equal(late.status, 408);
    const lateBody = await late.json();
    assert.match(lateBody.error, /timed out waiting for signal "late"/);

    const unknown = await postJson(`${control.controlUrl}/_autoqa/sync/signal`, { slot: 'nope', name: 'invited' });
    assert.equal(unknown.status, 400);
    assert.match((await unknown.json()).error, /unknown slot "nope"/);

    const lines = readLog(logPath);
    assert.ok(lines.some((line) => line.event === 'signal' && line.name === 'invited' && line.slot === 'user-a'));
    assert.ok(lines.some((line) => line.event === 'wait' && line.name === 'invited' && line.slot === 'user-b' && line.status === 'signaled'));
  } finally {
    await control.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fakePage(onGoto) {
  let current = 'about:blank';
  return {
    setDefaultTimeout() {},
    on() {},
    url() {
      return current;
    },
    async goto(url) {
      const response = await fetch(url);
      const text = await response.text();
      current = url;
      onGoto({ url, status: response.status, text, at: Date.now() });
    },
    waitForLoadState() {
      return Promise.resolve();
    },
    async evaluate() {
      return [];
    },
  };
}

function startInbox() {
  let invited = false;
  const opens = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/inbox') {
      opens.push({ at: Date.now(), invited });
      const body = invited
        ? '<!doctype html><title>Inbox</title><p>You have an invite</p>'
        : '<!doctype html><title>Inbox</title><p>Inbox is empty</p>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Home</title>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        opens,
        origin: `http://127.0.0.1:${server.address().port}`,
        invite() {
          invited = true;
        },
      });
    });
  });
}

async function postCommand(port, token, argv) {
  const response = await fetch(`http://127.0.0.1:${port}/cmd`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-AutoQA-Token': token },
    body: JSON.stringify({ argv }),
    signal: AbortSignal.timeout(10_000),
  });
  return response.json();
}

async function startSlot(slot, origin, controlUrl, runDir) {
  const shots = path.join(runDir, 'shots', slot);
  const opens = [];
  const handle = await startDriverServer(
    [
      '--slot', slot,
      '--origin', origin,
      '--port', '0',
      '--token', `token-${slot}`,
      '--shots', shots,
      '--control-url', controlUrl,
      '--run-dir', runDir,
    ],
    { page: fakePage((event) => opens.push(event)) },
  );
  return { handle, opens, token: `token-${slot}` };
}

test('slot B waits for A\'s invited signal before opening its inbox', { timeout: 20_000 }, async () => {
  const dir = tempDir();
  const logPath = path.join(dir, 'scenario.log');
  const inbox = await startInbox();
  const control = await startDirectFaultControl({
    slots: [
      { id: 'user-a', faultInjected: false },
      { id: 'user-b', faultInjected: false },
    ],
    controlPort: 0,
    scenarioLogPath: logPath,
  });
  const slotA = await startSlot('user-a', inbox.origin, control.controlUrl, dir);
  const slotB = await startSlot('user-b', inbox.origin, control.controlUrl, dir);
  const batch = postCommand(slotB.handle.port, slotB.token, [
    'batch',
    JSON.stringify([
      ['sync', 'wait', 'invited', '--timeout', '3000'],
      ['open', '/inbox'],
    ]),
  ]).catch((err) => ({ ok: false, error: String(err) }));

  try {
    await until(async () => {
      const snap = await (await fetch(`${control.controlUrl}/_autoqa/sync`)).json();
      return snap.waiting.some((item) => item.name === 'invited' && item.slots.includes('user-b'));
    });
    assert.equal(inbox.opens.length, 0);
    assert.equal(slotB.opens.length, 0);

    inbox.invite();
    const signaled = await postCommand(slotA.handle.port, slotA.token, ['sync', 'signal', 'invited']);
    assert.equal(signaled.ok, true, signaled.error);
    assert.equal(signaled.result, 'signaled invited');

    const opened = await batch;
    assert.equal(opened.ok, true, opened.error);
    assert.match(opened.result, /invited signaled by user-a/);
    assert.match(opened.result, /\/inbox/);
    assert.equal(inbox.opens.length, 1);
    assert.equal(inbox.opens[0].invited, true);
    assert.match(slotB.opens[0].text, /You have an invite/);

    const lines = readLog(logPath);
    const waitingAt = lines.findIndex((line) => line.event === 'wait' && line.name === 'invited' && line.status === 'waiting' && line.slot === 'user-b');
    const signalLine = lines.find((line) => line.event === 'signal' && line.name === 'invited' && line.slot === 'user-a' && line.status === 'signaled');
    const waitedAt = lines.findIndex((line) => line.event === 'wait' && line.name === 'invited' && line.status === 'signaled' && line.slot === 'user-b');
    const signalAt = lines.indexOf(signalLine);
    assert.ok(waitingAt >= 0 && signalAt > waitingAt && waitedAt > signalAt);
    assert.equal(signalLine.signaledBy, 'user-a');
    assert.ok(inbox.opens[0].at >= Date.parse(signalLine.at));

    const duplicate = await postCommand(slotA.handle.port, slotA.token, ['sync', 'signal', 'invited']);
    assert.equal(duplicate.ok, true, duplicate.error);
    assert.match(duplicate.result, /already signaled by user-a/);
    assert.equal(inbox.opens.length, 1);
  } finally {
    await Promise.race([
      batch,
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
    await slotA.handle.close();
    await slotB.handle.close();
    await control.close();
    await closeServer(inbox.server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('slot B opens the inbox when invited is already signaled, and a timeout does not open it', { timeout: 20_000 }, async () => {
  const dir = tempDir();
  const logPath = path.join(dir, 'scenario.log');
  const inbox = await startInbox();
  const control = await startDirectFaultControl({
    slots: [
      { id: 'user-a', faultInjected: false },
      { id: 'user-b', faultInjected: false },
    ],
    controlPort: 0,
    scenarioLogPath: logPath,
  });
  const slotA = await startSlot('user-a', inbox.origin, control.controlUrl, dir);
  const slotB = await startSlot('user-b', inbox.origin, control.controlUrl, dir);
  const bare = await startDriverServer(
    ['--slot', 'user-b', '--origin', inbox.origin, '--port', '0', '--token', 'bare', '--shots', path.join(dir, 'bare')],
    { page: fakePage(() => {}) },
  );
  try {
    inbox.invite();
    const signaled = await postCommand(slotA.handle.port, slotA.token, ['sync', 'signal', 'invited']);
    assert.equal(signaled.result, 'signaled invited');
    assert.equal(inbox.opens.length, 0);

    const opened = await postCommand(slotB.handle.port, slotB.token, [
      'batch',
      JSON.stringify([
        ['sync', 'wait', 'invited', '--timeout', '1000'],
        ['open', '/inbox'],
      ]),
    ]);
    assert.equal(opened.ok, true, opened.error);
    assert.match(opened.result, /waited 0ms/);
    assert.equal(inbox.opens.length, 1);
    assert.equal(inbox.opens[0].invited, true);
    assert.match(slotB.opens[0].text, /You have an invite/);

    const before = inbox.opens.length;
    const timed = await postCommand(slotB.handle.port, slotB.token, [
      'batch',
      JSON.stringify([
        ['sync', 'wait', 'late', '--timeout', '50'],
        ['open', '/inbox'],
      ]),
    ]);
    assert.equal(timed.ok, false);
    assert.match(timed.error, /timed out waiting for signal "late"/);
    assert.match(timed.error, /0\/2 steps/);
    assert.equal(inbox.opens.length, before);

    const bad = await postCommand(slotA.handle.port, slotA.token, ['sync', 'signal', '../invited']);
    assert.equal(bad.ok, false);
    assert.match(bad.error, /signal name must be/);
    const missing = await postCommand(bare.port, 'bare', ['sync', 'wait', 'invited']);
    assert.equal(missing.ok, false);
    assert.match(missing.error, /--control-url/);
    const timeoutFlag = await postCommand(slotB.handle.port, slotB.token, ['sync', 'wait', 'invited', '--timeout']);
    assert.equal(timeoutFlag.ok, false);
    assert.match(timeoutFlag.error, /--timeout requires/);
  } finally {
    await bare.close();
    await slotA.handle.close();
    await slotB.handle.close();
    await control.close();
    await closeServer(inbox.server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('drive help, the CLI reference, and the skills describe sync', async () => {
  const help = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [driverPath, 'send'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(out).toString('utf8') }));
  });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /sync signal <name>/);
  assert.match(help.stdout, /sync wait <name>/);
  assert.match(help.stdout, /scenario\.log/);

  const cli = fs.readFileSync(path.join(repoRoot, 'docs/cli.md'), 'utf8');
  const cuj = fs.readFileSync(path.join(repoRoot, 'skills/autoqa-cuj/SKILL.md'), 'utf8');
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/SKILL.md'), 'utf8');
  for (const text of [cli, cuj, skill]) {
    assert.match(text, /sync signal/);
    assert.match(text, /sync wait/);
    assert.match(text, /scenario\.log/);
    assert.match(text, /invited/);
  }
});

async function captureLogs(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => {
    lines.push(args.map((part) => String(part)).join(' '));
  };
  try {
    await fn();
    return lines;
  } finally {
    console.log = original;
  }
}

test('start wires scenario.log through direct mode and the proxy cluster', { timeout: 30_000 }, async () => {
  const dir = tempDir();
  const docs = path.join(dir, '.autoqa');
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'journeys.md'), '# journeys\n');
  fs.writeFileSync(path.join(docs, 'by-design.md'), '# by design\n');
  const workDir = path.join(dir, 'work');
  const target = await listen((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  const configPath = path.join(dir, 'autoqa.config.mjs');
  const driverBasePort = await reserveDriverBase();
  const controlPort = await reservePort();
  fs.writeFileSync(
    configPath,
    `export default {\n  name: 'sync-direct',\n  workDir: ${JSON.stringify(workDir)},\n  target: { url: ${JSON.stringify(`http://127.0.0.1:${target.address().port}`)} },\n  proxy: { controlPort: ${controlPort}, driverBasePort: ${driverBasePort} },\n  slots: [{ id: 'user-a' }, { id: 'user-b' }],\n};\n`,
  );

  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>Inbox</title>\n');
  const localDir = path.join(dir, 'local');
  const localDocs = path.join(localDir, '.autoqa');
  fs.mkdirSync(localDocs, { recursive: true });
  fs.writeFileSync(path.join(localDocs, 'journeys.md'), '# journeys\n');
  fs.writeFileSync(path.join(localDocs, 'by-design.md'), '# by design\n');
  const localWork = path.join(localDir, 'work');
  const localConfig = path.join(localDir, 'autoqa.config.mjs');
  const [localControl, slotA, slotB, localDriver] = await Promise.all([
    reservePort(),
    reservePort(),
    reservePort(),
    reserveDriverBase(),
  ]);
  fs.writeFileSync(
    localConfig,
    `export default {\n  name: 'sync-local',\n  workDir: ${JSON.stringify(localWork)},\n  target: { frontend: { mode: 'static', dir: ${JSON.stringify(publicDir)} } },\n  proxy: { controlPort: ${localControl}, driverBasePort: ${localDriver} },\n  slots: [{ id: 'user-a', port: ${slotA} }, { id: 'user-b', port: ${slotB} }],\n};\n`,
  );

  try {
    const logs = await captureLogs(() => cmdStart(['--config', configPath, '--no-browsers']));
    assert.match(logs.join('\n'), /scenario\.log/);
    const state = JSON.parse(fs.readFileSync(path.join(workDir, 'state.json'), 'utf8'));
    const scenarioLog = path.join(state.runDir, 'scenario.log');
    assert.equal(fs.existsSync(scenarioLog), true);
    const published = await postJson(`${state.controlUrl}/_autoqa/sync/signal`, { slot: 'user-a', name: 'invited' });
    assert.equal(published.status, 200);
    const waited = await (await postJson(`${state.controlUrl}/_autoqa/sync/wait`, {
      slot: 'user-b',
      name: 'invited',
      timeoutMs: 1000,
    })).json();
    assert.equal(waited.ok, true);
    assert.equal(waited.signaledBy, 'user-a');
    const lines = readLog(scenarioLog);
    assert.equal(lines[0].event, 'signal');
    assert.equal(lines[0].name, 'invited');
    assert.equal(lines[0].slot, 'user-a');
    await cmdStop(['--config', configPath]);

    const proxyLogs = await captureLogs(() => cmdStart(['--config', localConfig, '--no-browsers', '--skip-seed']));
    assert.match(proxyLogs.join('\n'), /scenario\.log/);
    const localState = JSON.parse(fs.readFileSync(path.join(localWork, 'state.json'), 'utf8'));
    const proxyConfig = JSON.parse(fs.readFileSync(path.join(localState.runDir, 'proxy-config.json'), 'utf8'));
    assert.equal(proxyConfig.scenarioLogPath, path.join(localState.runDir, 'scenario.log'));
    const localLog = proxyConfig.scenarioLogPath;
    assert.equal(fs.existsSync(localLog), true);
    const localSignal = await postJson(`${localState.controlUrl}/_autoqa/sync/signal`, { slot: 'user-a', name: 'invited' });
    assert.equal(localSignal.status, 200);
    assert.equal(readLog(localLog)[0].slot, 'user-a');
    const cluster = await startProxyCluster({
      slots: [{ id: 'user-a', port: 0, faultInjected: false }],
      frontend: { mode: 'static', dir: publicDir },
      controlPort: 0,
      scenarioLogPath: path.join(dir, 'cluster.log'),
    });
    try {
      const clusterSignal = await postJson(`${cluster.controlUrl}/_autoqa/sync/signal`, { slot: 'user-a', name: 'invited' });
      assert.equal(clusterSignal.status, 200);
      assert.equal(readLog(path.join(dir, 'cluster.log'))[0].name, 'invited');
    } finally {
      await cluster.close();
    }
  } finally {
    await cmdStop(['--config', configPath]).catch(() => undefined);
    await cmdStop(['--config', localConfig]).catch(() => undefined);
    await closeServer(target);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
