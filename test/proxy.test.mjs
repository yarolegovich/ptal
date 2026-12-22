import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DEFAULT_PROXY_CONFIG, normalizeConfig } from '../src/config.mjs';
import {
  DEFAULT_PROXY_OPTIONS,
  VALID_PRESETS,
  buildInjectedHtml,
  createFaultEngine,
  describeSlotFaults,
  startProxyCluster,
} from '../src/proxy.mjs';

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('config and proxy defaults are app-agnostic with expected presets', () => {
  assert.deepEqual(DEFAULT_PROXY_OPTIONS.apiPrefixes, ['/api/', '/v1/']);
  assert.deepEqual(DEFAULT_PROXY_CONFIG.writeMethods, ['POST', 'PUT', 'PATCH', 'DELETE']);
  for (const preset of [
    'off',
    'flaky',
    'transient-503',
    'write-500',
    'rate-limit-429',
    'offline',
    'slow',
    'hang',
    'html-502',
    'auth-401',
    'custom',
  ]) {
    assert.equal(VALID_PRESETS.has(preset), true, `missing preset ${preset}`);
  }

  const cfg = normalizeConfig({ name: 'Demo App' }, '/tmp/demo');
  assert.equal(cfg.slug, 'demo-app');
  assert.equal(cfg.target.mode, 'local');
  assert.equal(cfg.target.backend, null);
  assert.equal(cfg.target.frontend.mode, 'proxy');
  assert.equal(cfg.target.frontend.url, 'http://127.0.0.1:3000');
  assert.equal(cfg.proxy.controlPort, 8100);
  assert.deepEqual(cfg.proxy.apiPrefixes, ['/api/', '/v1/']);
  assert.equal(cfg.driver, undefined);
  assert.equal(cfg.smoke, undefined);
  assert.equal(cfg.recheck, undefined);
});

test('buildInjectedHtml injects bootstrapStorage template values and __PTAL_SLOT__', () => {
  const html = '<!doctype html><html><head><title>App</title></head><body>ok</body></html>';
  const out = buildInjectedHtml(html, {
    slot: { id: 'chaos-1', email: 'chaos@test.local', role: 'admin', faultInjected: true },
    origin: 'http://127.0.0.1:8199',
    runId: 'run-42',
    bootstrapStorage: {
      'app.endpoint': '{{slot.origin}}',
      'app.meta': { slot: '{{slot.id}}', email: '{{slot.email}}' },
    },
  });
  assert.match(out, /ptal\.runId/);
  assert.match(out, /window\.__PTAL_SLOT__/);
  assert.match(out, /http:\/\/127\.0\.0\.1:8199/);
  assert.match(out, /chaos@test\.local/);
  assert.doesNotMatch(out, /cou\.debug\.backend/);
});

test('describeSlotFaults records the preset and pending fail-next rules only for fault-injected slots', () => {
  const status = {
    config: { preset: 'html-502', delayMs: 0 },
    pendingRules: [
      {
        id: 3,
        method: 'PUT',
        path: '/api/profile',
        outcome: 'drop',
        remaining: 2,
        decision: { action: 'drop', reason: 'fail-next-drop' },
      },
    ],
  };

  assert.deepEqual(describeSlotFaults({ id: 'user-primary', faultInjected: false }, status), {
    slot: 'user-primary',
    faultInjected: false,
    activeFaultPreset: null,
    pendingFailNextRules: null,
  });

  assert.deepEqual(describeSlotFaults({ id: 'chaos', faultInjected: true }, status), {
    slot: 'chaos',
    faultInjected: true,
    activeFaultPreset: 'html-502',
    pendingFailNextRules: [{ id: 3, method: 'PUT', path: '/api/profile', outcome: 'drop', remaining: 2 }],
  });

  const idle = describeSlotFaults({ id: 'chaos', faultInjected: true }, { config: { preset: 'off' } });
  assert.equal(idle.activeFaultPreset, 'off');
  assert.deepEqual(idle.pendingFailNextRules, []);
  assert.equal(describeSlotFaults({ id: 'chaos', faultInjected: true }, null).activeFaultPreset, null);
});

test('fault engine supports write-500, html-502, auth-401, and deterministic fail-next rules', () => {
  const engine = createFaultEngine('off');

  // One-shot fail-next works even while preset is off.
  engine.addFailNextRule({ method: 'POST', path: '/api/orders', outcome: '503' });
  assert.equal(engine.evaluate('GET', '/api/orders'), null);
  const firstPost = engine.evaluate('POST', '/api/orders');
  assert.equal(firstPost.action, 'status');
  assert.equal(firstPost.status, 503);
  assert.equal(firstPost.reason, 'fail-next-503');
  // Second POST passes through cleanly.
  assert.equal(engine.evaluate('POST', '/api/orders'), null);

  // write-500 affects writes but not GET or authPaths.
  engine.setConfig({ preset: 'write-500' });
  assert.equal(engine.evaluate('GET', '/api/items'), null);
  assert.equal(engine.evaluate('POST', '/api/auth/login'), null);
  const writeHit = engine.evaluate('POST', '/api/items');
  assert.equal(writeHit.status, 500);
  assert.equal(writeHit.reason, 'write-500');

  // html-502 returns HTML error response.
  engine.setConfig({ preset: 'html-502' });
  const htmlHit = engine.evaluate('GET', '/api/items');
  assert.equal(htmlHit.action, 'html');
  assert.equal(htmlHit.status, 502);
  assert.match(htmlHit.body, /502 Bad Gateway/);

  // auth-401 returns 401 on protected routes, passes authPaths through.
  engine.setConfig({ preset: 'auth-401' });
  assert.equal(engine.evaluate('POST', '/v1/auth/refresh'), null);
  const authHit = engine.evaluate('GET', '/v1/profile');
  assert.equal(authHit.status, 401);
  assert.equal(authHit.reason, 'auth-401');
});

test('proxy cluster handles write-500, html-502, fail-next, X-PTAL-Fault, and live dev proxy mode', async () => {
  // Ephemeral mock backend
  const backend = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }));
  });
  const backendUrl = await listenServer(backend);

  // Ephemeral mock frontend dev server (simulating Vite/Next/Expo)
  const devFrontend = http.createServer((req, res) => {
    if (req.url === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end('console.log("dev bundle");');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head></head><body><h1>Live Dev</h1></body></html>');
  });
  const frontendUrl = await listenServer(devFrontend);

  const cluster = await startProxyCluster({
    slots: [
      { id: 'normal', port: 0, email: 'norm@test.local', faultInjected: false },
      { id: 'chaos', port: 0, email: 'chaos@test.local', faultInjected: true },
    ],
    backendUrl,
    frontend: { mode: 'proxy', url: frontendUrl },
    controlPort: 0,
    faultPreset: 'off',
    runId: 'test-run-1',
    bootstrapStorage: { 'demo.api': '{{slot.origin}}' },
    errorEnvelope: (status, code, message) => ({ status, errCode: code, detail: message }),
  });

  try {
    const normalUrl = cluster.slots.find((s) => s.id === 'normal').url;
    const chaosUrl = cluster.slots.find((s) => s.id === 'chaos').url;

    // 1. Live dev server HTML gets bootstrapStorage injected with the slot's own origin.
    const htmlRes = await fetch(`${chaosUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Live Dev/);
    assert.match(html, new RegExp(chaosUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    // 2. Non-HTML dev asset passes straight through.
    const jsRes = await fetch(`${normalUrl}/app.js`);
    assert.equal(await jsRes.text(), 'console.log("dev bundle");');

    // 3. Switch chaos slot to write-500 via control endpoint.
    const setWrite500 = await fetch(`${cluster.controlUrl}/_ptal/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'write-500' }),
    });
    assert.equal(setWrite500.status, 200);

    // Per-slot fault view: normal screenshots stay null; chaos records the preset.
    const chaosPreset = await (await fetch(`${cluster.controlUrl}/_ptal/faults?slot=chaos`)).json();
    assert.equal(chaosPreset.faultInjected, true);
    assert.equal(chaosPreset.activeFaultPreset, 'write-500');
    assert.deepEqual(chaosPreset.pendingFailNextRules, []);
    const normalPreset = await (await fetch(`${cluster.controlUrl}/_ptal/faults?slot=normal`)).json();
    assert.equal(normalPreset.faultInjected, false);
    assert.equal(normalPreset.activeFaultPreset, null);
    assert.equal(normalPreset.pendingFailNextRules, null);

    // Normal slot is unaffected by faults.
    const normalPost = await fetch(`${normalUrl}/api/items`, { method: 'POST' });
    assert.equal(normalPost.status, 200);
    assert.equal(normalPost.headers.get('x-ptal-fault'), null);

    // Chaos slot GET passes; POST fails with 500 + custom errorEnvelope + X-PTAL-Fault.
    const chaosGet = await fetch(`${chaosUrl}/api/items`);
    assert.equal(chaosGet.status, 200);

    const chaosPost = await fetch(`${chaosUrl}/api/items`, { method: 'POST' });
    assert.equal(chaosPost.status, 500);
    assert.equal(chaosPost.headers.get('x-ptal-fault'), 'write-500');
    const errJson = await chaosPost.json();
    assert.equal(errJson.errCode, 'internal');

    // 4. Switch to html-502.
    await fetch(`${cluster.controlUrl}/_ptal/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'html-502' }),
    });
    const html502Res = await fetch(`${chaosUrl}/api/items`);
    assert.equal(html502Res.status, 502);
    assert.equal(html502Res.headers.get('x-ptal-fault'), 'html-502');
    assert.match(html502Res.headers.get('content-type') || '', /text\/html/);
    assert.match(await html502Res.text(), /502 Bad Gateway/);

    // 5. Switch preset off, queue deterministic one-shot fail-next 503.
    await fetch(`${cluster.controlUrl}/_ptal/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'off' }),
    });
    await fetch(`${cluster.controlUrl}/_ptal/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'fail-next', method: 'POST', path: '/api/orders', outcome: '503' }),
    });

    // Chaos slot screenshots include the preset and the still-pending rule.
    // Normal and unknown slots stay null, and the unscoped status shape is unchanged.
    const chaosQueued = await (await fetch(`${cluster.controlUrl}/_ptal/faults?slot=chaos`)).json();
    assert.equal(chaosQueued.activeFaultPreset, 'off');
    assert.equal(chaosQueued.pendingFailNextRules.length, 1);
    assert.equal(chaosQueued.pendingFailNextRules[0].method, 'POST');
    assert.equal(chaosQueued.pendingFailNextRules[0].path, '/api/orders');
    assert.equal(chaosQueued.pendingFailNextRules[0].outcome, '503');
    assert.equal(chaosQueued.pendingFailNextRules[0].remaining, 1);
    assert.equal(chaosQueued.pendingFailNextRules[0].decision, undefined);

    const normalQueued = await (await fetch(`${cluster.controlUrl}/_ptal/faults?slot=normal`)).json();
    assert.equal(normalQueued.activeFaultPreset, null);
    assert.equal(normalQueued.pendingFailNextRules, null);

    const missing = await (await fetch(`${cluster.controlUrl}/_ptal/faults?slot=missing`)).json();
    assert.equal(missing.activeFaultPreset, null);
    assert.equal(missing.pendingFailNextRules, null);

    const globalStatus = await (await fetch(`${cluster.controlUrl}/_ptal/faults`)).json();
    assert.equal(globalStatus.config.preset, 'off');
    assert.equal(globalStatus.pendingRules.length, 1);
    assert.equal(globalStatus.activeFaultPreset, undefined);

    const failOnce = await fetch(`${chaosUrl}/api/orders`, { method: 'POST' });
    assert.equal(failOnce.status, 503);
    assert.equal(failOnce.headers.get('x-ptal-fault'), 'fail-next-503');

    const retryOk = await fetch(`${chaosUrl}/api/orders`, { method: 'POST' });
    assert.equal(retryOk.status, 200);
    assert.equal(retryOk.headers.get('x-ptal-fault'), null);
  } finally {
    await cluster.close();
    await closeServer(backend);
    await closeServer(devFrontend);
  }
});

test('proxy cluster serves static bundle + SPA fallback cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-static-test-'));
  fs.writeFileSync(
    path.join(tmpDir, 'index.html'),
    '<!doctype html><html><head></head><body>SPA Root</body></html>',
    'utf8',
  );
  fs.writeFileSync(path.join(tmpDir, 'style.css'), 'body { color: black; }', 'utf8');

  const cluster = await startProxyCluster({
    slots: [{ id: 's1', port: 0, faultInjected: false }],
    frontend: { mode: 'static', dir: tmpDir },
    controlPort: 0,
    runId: 'static-run',
  });

  try {
    const slotUrl = cluster.slots[0].url;
    const cssRes = await fetch(`${slotUrl}/style.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/);

    // Unknown route falls back to SPA index.html with injected slot metadata.
    const spaRes = await fetch(`${slotUrl}/dashboard/settings`);
    assert.equal(spaRes.status, 200);
    const body = await spaRes.text();
    assert.match(body, /SPA Root/);
    assert.match(body, /window\.__PTAL_SLOT__/);
  } finally {
    await cluster.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('proxy rejects malformed static URIs, symlink escapes, and cross-origin control POSTs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-proxy-harden-'));
  const staticDir = path.join(dir, 'static');
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<html><body>ok</body></html>');
  const outside = path.join(dir, 'secret.txt');
  fs.writeFileSync(outside, 'nope');
  fs.symlinkSync(outside, path.join(staticDir, 'secret.txt'));

  const cluster = await startProxyCluster({
    slots: [{ id: 's1', port: 0, faultInjected: true }],
    frontend: { mode: 'static', dir: staticDir },
    controlPort: 0,
  });
  try {
    const slotUrl = cluster.slots[0].url;
    const badUri = await fetch(`${slotUrl}/%E0%A4%A`);
    assert.equal(badUri.status, 400);

    // Symlink outside staticDir must not be served; falls back to SPA index.html.
    const symlinkRes = await fetch(`${slotUrl}/secret.txt`);
    const symlinkBody = await symlinkRes.text();
    assert.doesNotMatch(symlinkBody, /nope/);
    assert.match(symlinkBody, /ok/);

    const crossOrigin = await fetch(`${cluster.controlUrl}/_ptal/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ preset: 'offline' }),
    });
    assert.equal(crossOrigin.status, 403);
  } finally {
    await cluster.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ptal start passes configPath to proxy daemon so function bootstrapStorage and errorEnvelope work', async () => {
  const { cmdStart, cmdStop } = await import('../src/harness.mjs');
  const net = await import('node:net');
  const reservePort = () =>
    new Promise((resolve, reject) => {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const { port } = s.address();
        s.close((err) => (err ? reject(err) : resolve(port)));
      });
    });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-proxy-fn-'));
  const staticDir = path.join(dir, 'public');
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<html><head></head><body>ok</body></html>');

  const backend = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;
  const [controlPort, slotPort] = await Promise.all([reservePort(), reservePort()]);

  const configPath = path.join(dir, 'ptal.config.mjs');
  fs.writeFileSync(
    configPath,
    `export default {
  name: 'fn-proxy-test',
  workDir: ${JSON.stringify(path.join(dir, 'work'))},
  target: {
    backend: { url: 'http://127.0.0.1:${backendPort}' },
    frontend: { mode: 'static', dir: './public' },
  },
  proxy: {
    controlPort: ${controlPort},
    bootstrapStorage: (slot) => ({ 'fn.slotEmail': slot.email || 'none' }),
    errorEnvelope: (status, code, message) => ({ customEnvelope: true, status, code, message }),
  },
  slots: [
    { id: 's1', port: ${slotPort}, email: 'fn@example.test', role: 'user', faultInjected: true },
  ],
};
`,
  );

  try {
    await cmdStart(['--config', configPath, '--fault-preset', 'write-500', '--skip-seed']);
    const html = await (await fetch(`http://127.0.0.1:${slotPort}/`)).text();
    assert.match(html, /"fn\.slotEmail":"fn@example\.test"/);

    const faultRes = await fetch(`http://127.0.0.1:${slotPort}/api/items`, { method: 'POST' });
    assert.equal(faultRes.status, 500);
    const faultJson = await faultRes.json();
    assert.equal(faultJson.customEnvelope, true);
  } finally {
    await cmdStop(['--config', configPath]).catch(() => {});
    await new Promise((resolve) => backend.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('proxy streams SSE without buffering, strips Transfer-Encoding on chunked POST, validates fail-next count, and emits null URL for portless CLI slots', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-proxy-sse-'));
  let sseUpstreamRes = null;
  let receivedHeaders = null;

  const backend = http.createServer((req, res) => {
    if (req.url === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      sseUpstreamRes = res;
      res.write('data: hello-1\n\n');
      return;
    }
    if (req.url === '/api/echo') {
      receivedHeaders = { ...req.headers };
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          body: Buffer.concat(chunks).toString('utf8'),
          hasTE: 'transfer-encoding' in req.headers,
          hasCL: 'content-length' in req.headers,
        }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;

  const cluster = await startProxyCluster({
    slots: [{ id: 's1', port: 0, faultInjected: true }],
    backendUrl: `http://127.0.0.1:${backendPort}`,
    frontend: { mode: 'none' },
    controlPort: 0,
    runDir: dir,
  });

  try {
    // 1. SSE streams chunks immediately before upstream ends (F-0003)
    const slotUrl = cluster.slots[0].url;
    const ac = new AbortController();
    const sseRes = await fetch(`${slotUrl}/api/events`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const first = await reader.read();
    const firstText = new TextDecoder().decode(first.value);
    assert.match(firstText, /data: hello-1/);
    sseUpstreamRes.write('data: hello-2\n\n');
    const second = await reader.read();
    assert.match(new TextDecoder().decode(second.value), /data: hello-2/);
    await reader.cancel().catch(() => {});
    ac.abort();
    sseUpstreamRes.end();

    // 2. Chunked request forwards Content-Length WITHOUT Transfer-Encoding (F-0004)
    const chunkedReply = await new Promise((resolve, reject) => {
      const u = new URL(`${slotUrl}/api/echo`);
      const req = http.request({
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      req.write('part-1-');
      req.write('part-2');
      req.end();
    });
    assert.equal(chunkedReply.status, 200);
    assert.equal(chunkedReply.json.body, 'part-1-part-2');
    assert.equal(chunkedReply.json.hasTE, false);
    assert.equal(chunkedReply.json.hasCL, true);
    assert.equal(receivedHeaders['transfer-encoding'], undefined);

    // 3. Invalid fail-next count rejected (F-0015)
    const badCount = await fetch(`${cluster.controlUrl}/_ptal/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'fail-next', method: 'GET', path: '/api', outcome: '503', count: 0 }),
    });
    assert.equal(badCount.status, 400);
    const badCountJson = await badCount.json();
    assert.equal(badCountJson.ok, false);
    assert.match(badCountJson.error, /positive integer/i);

    // 4. Status includes pid & runDir, and portless CLI slots emit url: null (F-0006, F-0018)
    const statusJson = await (await fetch(`${cluster.controlUrl}/_ptal/status`)).json();
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.pid, process.pid);
    assert.equal(statusJson.runDir, dir);

    const { startDirectFaultControl } = await import('../src/proxy.mjs');
    const cliCtrl = await startDirectFaultControl({
      slots: [{ id: 'cli-slot', role: 'user', faultInjected: false }],
      controlPort: 0,
    });
    try {
      const cliStatus = await (await fetch(`${cliCtrl.controlUrl}/_ptal/status`)).json();
      assert.equal(cliStatus.slots[0].url, null);
    } finally {
      await cliCtrl.close();
    }
  } finally {
    await cluster.close();
    backend.closeAllConnections?.();
    await new Promise((resolve) => backend.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ptal start fails and rolls back when control or backend port is already occupied (F-0006)', async () => {
  const { cmdStart, cmdStop } = await import('../src/harness.mjs');
  const net = await import('node:net');
  const reservePort = () =>
    new Promise((resolve, reject) => {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const { port } = s.address();
        s.close((err) => (err ? reject(err) : resolve(port)));
      });
    });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-port-conflict-'));
  const occupant = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('not ptal');
  });
  await new Promise((resolve) => occupant.listen(0, '127.0.0.1', resolve));
  const occupiedPort = occupant.address().port;
  const freeSlotPort = await reservePort();
  const configPath = path.join(dir, 'ptal.config.mjs');

  try {
    // Control port occupied by another HTTP server
    fs.writeFileSync(
      configPath,
      `export default {
  name: 'conflict-test',
  workDir: ${JSON.stringify(path.join(dir, 'work'))},
  target: { kind: 'cli' },
  proxy: { controlPort: ${occupiedPort} },
  slots: [{ id: 's1', port: ${freeSlotPort} }],
};
`,
    );
    await assert.rejects(
      () => cmdStart(['--config', configPath, '--skip-seed']),
      /already in use/i,
    );
    assert.equal(fs.existsSync(path.join(dir, 'work', 'state.json')), false);

    // Managed backend port occupied by another HTTP server
    const freeCtrlPort = await reservePort();
    const backendConfig = path.join(dir, 'ptal-backend.config.mjs');
    fs.writeFileSync(
      backendConfig,
      `export default {
  name: 'conflict-backend',
  workDir: ${JSON.stringify(path.join(dir, 'work2'))},
  target: {
    kind: 'api',
    backend: {
      url: 'http://127.0.0.1:${occupiedPort}',
      health: '/healthz',
      cmd: ${JSON.stringify(`${process.execPath} -e "setTimeout(()=>{}, 5000)"`)},
    },
  },
  proxy: { controlPort: ${freeCtrlPort} },
  slots: [{ id: 's1', port: ${freeSlotPort} }],
};
`,
    );
    await assert.rejects(
      () => cmdStart(['--config', backendConfig, '--skip-seed']),
      /already in use/i,
    );
    assert.equal(fs.existsSync(path.join(dir, 'work2', 'state.json')), false);
  } finally {
    await cmdStop(['--config', configPath]).catch(() => {});
    occupant.closeAllConnections?.();
    await new Promise((resolve) => occupant.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --help flags never execute stateful actions, init validates --kind, faults validates seed/count, logs validates --tail (F-0005, F-0013, F-0015, F-0018)', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const bin = path.join(repoRoot, 'bin/ptal.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-cli-flags-'));

  try {
    // 1. --help on every harness/chaos command exits 0 without creating files or throwing
    for (const argv of [
      ['init', '--help'],
      ['init', '-h'],
      ['start', '--help'],
      ['stop', '--help'],
      ['status', '--help'],
      ['logs', '--help'],
      ['faults', '--help'],
      ['chaos', 'start', '--help'],
      ['chaos', 'once', '--help'],
      ['chaos', 'stop', '-h'],
    ]) {
      const r = spawnSync(process.execPath, [bin, ...argv], { cwd: dir, encoding: 'utf8' });
      assert.equal(r.status, 0, `expected exit 0 for ptal ${argv.join(' ')}: ${r.stderr}`);
      assert.match(r.stdout, /Usage:/i, `expected Usage: for ptal ${argv.join(' ')}`);
    }
    assert.equal(fs.existsSync(path.join(dir, 'ptal.config.mjs')), false, 'init --help must not scaffold files');

    // 2. ptal init --kind invalid exits non-zero and scaffolds nothing
    const badKind = spawnSync(process.execPath, [bin, 'init', '--kind', 'mobile', '--dir', dir], { cwd: dir, encoding: 'utf8' });
    assert.equal(badKind.status, 1);
    assert.match(badKind.stderr, /web, api, cli/);
    assert.equal(fs.existsSync(path.join(dir, 'ptal.config.mjs')), false);

    // 3. ptal faults seed <non-numeric> & fail-next --count 0 fail cleanly
    const badSeed = spawnSync(process.execPath, [bin, 'faults', 'seed', 'not-a-number'], { cwd: dir, encoding: 'utf8' });
    assert.equal(badSeed.status, 1);
    assert.match(badSeed.stderr, /finite integer/i);

    const badCount = spawnSync(process.execPath, [bin, 'faults', 'fail-next', 'GET', '/api', '503', '--count', '0'], { cwd: dir, encoding: 'utf8' });
    assert.equal(badCount.status, 1);
    assert.match(badCount.stderr, /positive integer/i);

    // 4. ptal logs --tail 0 / -3 / abc fails cleanly
    for (const bad of ['0', '-3', 'abc']) {
      const badTail = spawnSync(process.execPath, [bin, 'logs', '--tail', bad], { cwd: dir, encoding: 'utf8' });
      assert.equal(badTail.status, 1);
      assert.match(badTail.stderr, /positive integer/i);
    }

    // 5. ptal faults prints server 4xx error to stderr (use async spawn so in-process ctrl server can respond)
    const { spawn } = await import('node:child_process');
    const ctrl = await (await import('../src/proxy.mjs')).startDirectFaultControl({
      slots: [{ id: 's1', faultInjected: true }],
      controlPort: 0,
    });
    try {
      const badPreset = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [bin, 'faults', 'nonexistent-preset'], {
          cwd: dir,
          env: { ...process.env, PTAL_CONTROL_URL: ctrl.controlUrl },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => { stdout += c; });
        child.stderr.on('data', (c) => { stderr += c; });
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(badPreset.status, 1);
      assert.match(badPreset.stderr, /faults error:/i);
      assert.match(badPreset.stderr, /Invalid fault preset/i);
    } finally {
      await ctrl.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
