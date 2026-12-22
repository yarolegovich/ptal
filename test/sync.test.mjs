import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { cmdStart, cmdStop } from '../src/harness.mjs';
import { startDirectFaultControl, startProxyCluster } from '../src/proxy.mjs';
import {
  DEFAULT_SYNC_TIMEOUT_MS,
  MAX_SYNC_TIMEOUT_MS,
  createSyncHub,
  parseSyncTimeout,
} from '../src/sync.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-sync-'));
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
        const pending = postJson(`${control.controlUrl}/_ptal/sync/wait`, {
          slot: 'user-b',
          name,
          timeoutMs: 2000,
        });
        await until(async () => {
          const snap = await (await fetch(`${control.controlUrl}/_ptal/sync`)).json();
          return snap.waiting.some((item) => item.name === name && item.slots.includes('user-b'));
        });
        const published = await postJson(`${control.controlUrl}/_ptal/sync/signal`, { slot: 'user-a', name });
        assert.equal(published.status, 200);
        const result = await (await pending).json();
        assert.equal(result.ok, true);
        assert.equal(result.signaledBy, 'user-a');
      } else {
        const published = await postJson(`${control.controlUrl}/_ptal/sync/signal`, { slot: 'user-a', name });
        assert.equal((await published.json()).already, false);
        const result = await (await postJson(`${control.controlUrl}/_ptal/sync/wait`, {
          slot: 'user-b',
          name,
          timeoutMs: 2000,
        })).json();
        assert.equal(result.ok, true);
        assert.equal(result.waitedMs, 0);
        assert.equal(result.signaledBy, 'user-a');
      }
    }

    const late = await postJson(`${control.controlUrl}/_ptal/sync/wait`, {
      slot: 'user-b',
      name: 'late',
      timeoutMs: 40,
    });
    assert.equal(late.status, 408);
    const lateBody = await late.json();
    assert.match(lateBody.error, /timed out waiting for signal "late"/);

    const unknown = await postJson(`${control.controlUrl}/_ptal/sync/signal`, { slot: 'nope', name: 'invited' });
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
  const docs = path.join(dir, '.ptal');
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'journeys.md'), '# journeys\n');
  fs.writeFileSync(path.join(docs, 'by-design.md'), '# by design\n');
  const workDir = path.join(dir, 'work');
  const target = await listen((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  const configPath = path.join(dir, 'ptal.config.mjs');
  const controlPort = await reservePort();
  fs.writeFileSync(
    configPath,
    `export default {\n  name: 'sync-direct',\n  workDir: ${JSON.stringify(workDir)},\n  target: { url: ${JSON.stringify(`http://127.0.0.1:${target.address().port}`)} },\n  proxy: { controlPort: ${controlPort} },\n  slots: [{ id: 'user-a' }, { id: 'user-b' }],\n};\n`,
  );

  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>Inbox</title>\n');
  const localDir = path.join(dir, 'local');
  const localDocs = path.join(localDir, '.ptal');
  fs.mkdirSync(localDocs, { recursive: true });
  fs.writeFileSync(path.join(localDocs, 'journeys.md'), '# journeys\n');
  fs.writeFileSync(path.join(localDocs, 'by-design.md'), '# by design\n');
  const localWork = path.join(localDir, 'work');
  const localConfig = path.join(localDir, 'ptal.config.mjs');
  const [localControl, slotA, slotB] = await Promise.all([
    reservePort(),
    reservePort(),
    reservePort(),
  ]);
  fs.writeFileSync(
    localConfig,
    `export default {\n  name: 'sync-local',\n  workDir: ${JSON.stringify(localWork)},\n  target: { frontend: { mode: 'static', dir: ${JSON.stringify(publicDir)} } },\n  proxy: { controlPort: ${localControl} },\n  slots: [{ id: 'user-a', port: ${slotA} }, { id: 'user-b', port: ${slotB} }],\n};\n`,
  );

  try {
    const logs = await captureLogs(() => cmdStart(['--config', configPath]));
    assert.match(logs.join('\n'), /scenario\.log/);
    const state = JSON.parse(fs.readFileSync(path.join(workDir, 'state.json'), 'utf8'));
    const scenarioLog = path.join(state.runDir, 'scenario.log');
    assert.equal(fs.existsSync(scenarioLog), true);
    const published = await postJson(`${state.controlUrl}/_ptal/sync/signal`, { slot: 'user-a', name: 'invited' });
    assert.equal(published.status, 200);
    const waited = await (await postJson(`${state.controlUrl}/_ptal/sync/wait`, {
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

    const proxyLogs = await captureLogs(() => cmdStart(['--config', localConfig, '--skip-seed']));
    assert.match(proxyLogs.join('\n'), /scenario\.log/);
    const localState = JSON.parse(fs.readFileSync(path.join(localWork, 'state.json'), 'utf8'));
    const proxyConfig = JSON.parse(fs.readFileSync(path.join(localState.runDir, 'proxy-config.json'), 'utf8'));
    assert.equal(proxyConfig.scenarioLogPath, path.join(localState.runDir, 'scenario.log'));
    const localLog = proxyConfig.scenarioLogPath;
    assert.equal(fs.existsSync(localLog), true);
    const localSignal = await postJson(`${localState.controlUrl}/_ptal/sync/signal`, { slot: 'user-a', name: 'invited' });
    assert.equal(localSignal.status, 200);
    assert.equal(readLog(localLog)[0].slot, 'user-a');
    const cluster = await startProxyCluster({
      slots: [{ id: 'user-a', port: 0, faultInjected: false }],
      frontend: { mode: 'static', dir: publicDir },
      controlPort: 0,
      scenarioLogPath: path.join(dir, 'cluster.log'),
    });
    try {
      const clusterSignal = await postJson(`${cluster.controlUrl}/_ptal/sync/signal`, { slot: 'user-a', name: 'invited' });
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

test('sync endpoint returns 413 on oversized body and ephemeral --url direct mode allows any slot id (F-0018)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-sync-edge-'));
  let target = null;
  let ctrl = null;
  let targetUrl = '';
  const prevWorkDir = process.env.PTAL_WORK_DIR;
  const prevControlPort = process.env.PTAL_CONTROL_PORT;

  try {
    target = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
    targetUrl = `http://127.0.0.1:${target.address().port}`;
    ctrl = await startDirectFaultControl({
      slots: [{ id: 'only-slot' }],
      controlPort: 0,
      scenarioLogPath: path.join(dir, 'scenario.log'),
    });
    const ctrlUrl = ctrl.controlUrl;
    const ephemeralPort = await reservePort();

    // Configured control server enforces strict slot validation
    const unknownRes = await postJson(`${ctrlUrl}/_ptal/sync/signal`, { slot: 'other-slot', name: 'ready' });
    assert.equal(unknownRes.status, 400);
    const unknownBody = await unknownRes.json();
    assert.match(unknownBody.error, /unknown slot/);

    // Oversized body returns 413 + Connection: close
    const oversized = await new Promise((resolve, reject) => {
      const u = new URL(`${ctrlUrl}/_ptal/sync/signal`);
      const req = http.request({
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ slot: 'only-slot', name: 'big', pad: 'x'.repeat(1_200_000) }));
    });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.headers.connection, 'close');

    // Ephemeral --url direct mode passes allowAnySyncSlot so arbitrary slot ids work
    process.env.PTAL_WORK_DIR = path.join(dir, 'ephemeral-work');
    process.env.PTAL_CONTROL_PORT = String(ephemeralPort);
    await cmdStart(['--url', targetUrl, '--skip-seed']);
    const ephemeralRes = await postJson(`http://127.0.0.1:${ephemeralPort}/_ptal/sync/signal`, {
      slot: 'custom-agent-slot',
      name: 'ready',
    });
    assert.equal(ephemeralRes.status, 200);
    const ephemeralBody = await ephemeralRes.json();
    assert.equal(ephemeralBody.ok, true);
  } finally {
    if (targetUrl) await cmdStop(['--url', targetUrl]).catch(() => undefined);
    if (prevWorkDir === undefined) delete process.env.PTAL_WORK_DIR;
    else process.env.PTAL_WORK_DIR = prevWorkDir;
    if (prevControlPort === undefined) delete process.env.PTAL_CONTROL_PORT;
    else process.env.PTAL_CONTROL_PORT = prevControlPort;
    if (ctrl) await ctrl.close();
    if (target) {
      target.closeAllConnections?.();
      await closeServer(target);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
