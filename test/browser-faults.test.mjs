import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { cmdFaults, cmdStart, cmdStop } from '../src/harness.mjs';
import { applyBrowserFaultResult, shouldInterceptForFault } from '../src/driver.mjs';
import { buildFaultHttpResult, startDirectFaultControl } from '../src/proxy.mjs';

const PAGE_ORIGIN = 'https://app.example';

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
  for (let attempt = 0; attempt < 30; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 20000);
    if ((await canBind(base)) && (await canBind(base + 1))) return base;
  }
  throw new Error('could not reserve two consecutive driver ports');
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function drive(script, args) {
  return new Promise((resolve, reject) => {
    execFile(script, args, { timeout: 45_000 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${err.message}\n${stderr || ''}\n${stdout || ''}`));
        return;
      }
      resolve(String(stdout).trim());
    });
  });
}

test('browser fault routing matches API paths and cross-origin api.example calls', () => {
  const match = { origin: PAGE_ORIGIN };
  assert.equal(shouldInterceptForFault('https://api.example/orders', 'fetch', match), true);
  assert.equal(shouldInterceptForFault('https://api.example/v1/items', 'xhr', match), true);
  assert.equal(shouldInterceptForFault('https://api.staging.example.com/orders', 'fetch', match), true);
  assert.equal(shouldInterceptForFault('https://api.example/app.js', 'script', match), false);
  assert.equal(shouldInterceptForFault('https://api.example/logo.png', 'image', match), false);
  assert.equal(shouldInterceptForFault('https://cdn.example/collect', 'fetch', match), false);
  assert.equal(shouldInterceptForFault(`${PAGE_ORIGIN}/`, 'document', match), false);
  assert.equal(shouldInterceptForFault(`${PAGE_ORIGIN}/api/items`, 'fetch', match), true);
  assert.equal(shouldInterceptForFault(`${PAGE_ORIGIN}/healthz`, 'document', match), true);
  assert.equal(shouldInterceptForFault('https://other.example/v1/orders', 'fetch', match), true);
});

test('fault HTTP results keep X-AutoQA-Fault and the error envelope', () => {
  const result = buildFaultHttpResult(
    {
      action: 'status',
      status: 500,
      code: 'internal',
      message: 'Simulated server error while saving.',
      reason: 'write-500',
    },
    (status, code, message) => ({ error: { status, code, message } }),
  );
  assert.equal(result.action, 'status');
  assert.equal(result.status, 500);
  assert.equal(result.headers['X-AutoQA-Fault'], 'write-500');
  assert.equal(JSON.parse(result.body).error.code, 'internal');
});

test('applyBrowserFaultResult fulfills the fault body and exposes X-AutoQA-Fault cross-origin', async () => {
  const calls = [];
  const route = {
    request() {
      return { headers: () => ({ origin: 'http://127.0.0.1:9' }) };
    },
    async fulfill(opts) {
      calls.push(opts);
    },
    async continue() {
      throw new Error('continued');
    },
    async abort() {
      throw new Error('aborted');
    },
  };
  await applyBrowserFaultResult(route, {
    apply: true,
    action: 'status',
    status: 500,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-AutoQA-Fault': 'write-500',
    },
    body: '{"error":{"code":"internal"}}',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].status, 500);
  assert.equal(calls[0].headers['X-AutoQA-Fault'], 'write-500');
  assert.equal(calls[0].headers['access-control-allow-origin'], 'http://127.0.0.1:9');
  assert.match(calls[0].headers['access-control-expose-headers'], /X-AutoQA-Fault/);
  assert.match(calls[0].body, /internal/);
});

test('direct fault control evaluates write-500 and fail-next only for fault-injected slots', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-fault-control-'));
  const faultsLogPath = path.join(dir, 'faults.jsonl');
  fs.writeFileSync(faultsLogPath, '', 'utf8');
  const control = await startDirectFaultControl({
    slots: [
      { id: 'normal', faultInjected: false, url: 'http://127.0.0.1:9' },
      { id: 'chaos', faultInjected: true, url: 'http://127.0.0.1:9' },
    ],
    controlPort: 0,
    faultPreset: 'off',
    faultsLogPath,
    targetUrl: 'http://127.0.0.1:9',
  });
  try {
    const setWrite = await fetch(`${control.controlUrl}/_autoqa/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'write-500' }),
    });
    assert.equal(setWrite.status, 200);

    const normal = await fetch(`${control.controlUrl}/_autoqa/faults/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slot: 'normal', method: 'POST', path: '/orders' }),
    });
    assert.equal((await normal.json()).apply, false);

    const chaosGet = await fetch(`${control.controlUrl}/_autoqa/faults/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slot: 'chaos', method: 'GET', path: '/orders' }),
    });
    assert.equal((await chaosGet.json()).apply, false);

    const chaosPost = await (
      await fetch(`${control.controlUrl}/_autoqa/faults/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'chaos', method: 'POST', path: '/orders' }),
      })
    ).json();
    assert.equal(chaosPost.apply, true);
    assert.equal(chaosPost.status, 500);
    assert.equal(chaosPost.headers['X-AutoQA-Fault'], 'write-500');
    assert.match(chaosPost.body, /Simulated server error while saving/);

    await fetch(`${control.controlUrl}/_autoqa/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'off' }),
    });
    await fetch(`${control.controlUrl}/_autoqa/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'fail-next', method: 'POST', path: '/orders', outcome: '503' }),
    });
    const once = await (
      await fetch(`${control.controlUrl}/_autoqa/faults/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'chaos', method: 'POST', path: '/orders' }),
      })
    ).json();
    assert.equal(once.status, 503);
    assert.equal(once.headers['X-AutoQA-Fault'], 'fail-next-503');
    const again = await (
      await fetch(`${control.controlUrl}/_autoqa/faults/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'chaos', method: 'POST', path: '/orders' }),
      })
    ).json();
    assert.equal(again.apply, false);

    const lines = fs.readFileSync(faultsLogPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.some((line) => line.reason === 'write-500' && line.path === '/orders' && line.slot === 'chaos'), true);
    assert.equal(lines.some((line) => line.reason === 'fail-next-503' && line.slot === 'chaos'), true);
    assert.equal(lines.some((line) => line.slot === 'normal'), false);
  } finally {
    await control.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('faults write-500 affects a cross-origin api.example call in direct mode', { timeout: 180_000 }, async () => {
  const seen = [];
  const pageServer = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if ((req.url || '').startsWith('/api/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>direct</title><p>ready</p>');
  });
  const targetUrl = await listen(pageServer);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-browser-faults-'));
  const workDir = path.join(dir, 'work');
  const docsDir = path.join(dir, '.autoqa');
  fs.mkdirSync(docsDir, { recursive: true });
  fs.writeFileSync(path.join(docsDir, 'journeys.md'), '# journeys\n', 'utf8');
  fs.writeFileSync(path.join(docsDir, 'by-design.md'), '# by design\n', 'utf8');
  const configPath = path.join(dir, 'autoqa.config.mjs');
  const driverBasePort = await reserveDriverBase();
  const controlPort = await reservePort();
  fs.writeFileSync(
    configPath,
    `export default {
  name: 'browser-faults',
  workDir: ${JSON.stringify(workDir)},
  target: { url: ${JSON.stringify(targetUrl)} },
  proxy: { driverBasePort: ${driverBasePort}, controlPort: ${controlPort} },
  slots: [
    { id: 'chaos', faultInjected: true, journey: 'Cross-origin faults' },
    { id: 'normal', faultInjected: false, journey: 'Unaffected' },
  ],
};
`,
    'utf8',
  );

  const stop = async () => {
    await cmdStop(['--config', configPath]).catch(() => undefined);
  };

  const postJson = (url) =>
    `(async () => { try { const res = await fetch(${JSON.stringify(url)}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); return { status: res.status, fault: res.headers.get('x-autoqa-fault'), body: await res.text() }; } catch (err) { return { error: String(err && err.message || err) }; } })()`;

  try {
    await cmdStart(['--config', configPath]);
    const state = JSON.parse(fs.readFileSync(path.join(workDir, 'state.json'), 'utf8'));
    assert.equal(state.mode, 'direct');
    assert.equal(state.proxyPid, null);
    assert.equal(state.faultsActive, true);
    assert.equal(fs.existsSync(path.join(state.runDir, 'proxy.log')), false);

    const chaos = state.drivers.find((driver) => driver.id === 'chaos');
    const normal = state.drivers.find((driver) => driver.id === 'normal');
    assert.match(await drive(chaos.script, ['open', '/']), new RegExp(targetUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await drive(normal.script, ['open', '/']);

    await cmdFaults(['--config', configPath, 'write-500']);

    const chaosGet = JSON.parse(
      await drive(
        chaos.script,
        ['eval', `(async () => { const res = await fetch('/api/items'); return { status: res.status, fault: res.headers.get('x-autoqa-fault') }; })()`],
      ),
    );
    assert.equal(chaosGet.status, 200);
    assert.equal(chaosGet.fault, null);
    assert.equal(seen.includes('GET /api/items'), true);

    const beforeSamePost = seen.filter((line) => line === 'POST /api/items').length;
    const chaosSamePost = JSON.parse(
      await drive(
        chaos.script,
        ['eval', `(async () => { const res = await fetch('/api/items', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); return { status: res.status, fault: res.headers.get('x-autoqa-fault'), body: await res.text() }; })()`],
      ),
    );
    assert.equal(chaosSamePost.status, 500);
    assert.equal(chaosSamePost.fault, 'write-500');
    assert.match(chaosSamePost.body, /Simulated server error while saving/);
    assert.equal(seen.filter((line) => line === 'POST /api/items').length, beforeSamePost);

    const cross = JSON.parse(await drive(chaos.script, ['eval', postJson('https://api.example/orders')]));
    assert.equal(cross.error, undefined, JSON.stringify(cross));
    assert.equal(cross.status, 500);
    assert.equal(cross.fault, 'write-500');
    assert.match(cross.body, /Simulated server error while saving/);

    const crossGet = JSON.parse(
      await drive(
        chaos.script,
        [
          'eval',
          `(async () => { try { const res = await fetch('https://api.example/orders', { signal: AbortSignal.timeout(2000) }); return { status: res.status, fault: res.headers.get('x-autoqa-fault') }; } catch (err) { return { error: String(err && err.message || err) }; } })()`,
        ],
      ),
    );
    assert.notEqual(crossGet.fault, 'write-500');

    let net = [];
    for (let attempt = 0; attempt < 10; attempt++) {
      net = JSON.parse(await drive(chaos.script, ['netlog', '30', '--json']));
      if (net.some((entry) => entry.url.includes('https://api.example/orders') && entry.faultReason === 'write-500')) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const injected = net.find((entry) => entry.method === 'POST' && entry.url.includes('https://api.example/orders') && entry.status === 500);
    assert.ok(injected, `netlog missing injected api.example call: ${JSON.stringify(net)}`);
    assert.equal(injected.injected, true);
    assert.equal(injected.faultReason, 'write-500');

    const ledger = fs
      .readFileSync(state.faultsLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(
      ledger.some((line) => line.slot === 'chaos' && line.method === 'POST' && line.path === '/orders' && line.reason === 'write-500'),
      true,
    );

    await drive(chaos.script, ['shot', 'chaos-write']);
    const chaosMeta = JSON.parse(fs.readFileSync(path.join(chaos.shotsDir, 'chaos-write.meta.json'), 'utf8'));
    assert.equal(chaosMeta.activeFaultPreset, 'write-500');

    const normalPost = JSON.parse(
      await drive(
        normal.script,
        ['eval', `(async () => { const res = await fetch('/api/items', { method: 'POST', body: '{}' }); return { status: res.status, fault: res.headers.get('x-autoqa-fault') }; })()`],
      ),
    );
    assert.equal(normalPost.status, 200);
    assert.equal(normalPost.fault, null);
    await drive(normal.script, ['shot', 'normal']);
    const normalMeta = JSON.parse(fs.readFileSync(path.join(normal.shotsDir, 'normal.meta.json'), 'utf8'));
    assert.equal(normalMeta.activeFaultPreset, null);
    assert.equal(normalMeta.pendingFailNextRules, null);

    await cmdFaults(['--config', configPath, 'off']);
    await cmdFaults(['--config', configPath, 'fail-next', 'POST', '/orders', '503']);
    const failedOnce = JSON.parse(await drive(chaos.script, ['eval', postJson('https://api.example/orders')]));
    assert.equal(failedOnce.status, 503);
    assert.equal(failedOnce.fault, 'fail-next-503');
    const afterRule = JSON.parse(
      await drive(
        chaos.script,
        [
          'eval',
          `(async () => { try { const res = await fetch('https://api.example/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(2000) }); return { status: res.status, fault: res.headers.get('x-autoqa-fault') }; } catch (err) { return { error: String(err && err.message || err) }; } })()`,
        ],
      ),
    );
    assert.notEqual(afterRule.fault, 'fail-next-503');
  } finally {
    await stop();
    await closeServer(pageServer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
