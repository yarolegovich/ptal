import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

function runAsync(cmd, args, options = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', ...options }, (err, stdout, stderr) => {
      resolve({ status: err ? (err.code ?? 1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

import { runDoctor } from '../src/doctor.mjs';
import { cmdStart, cmdStop } from '../src/harness.mjs';
import { writeFindingsReport } from '../src/findings-report.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function reservePorts(count) {
  const servers = [];
  const ports = [];
  for (let i = 0; i < count; i++) {
    const s = net.createServer();
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    servers.push(s);
    ports.push(s.address().port);
  }
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  return ports;
}

test('api target skips Playwright in doctor, starts proxy + drive scripts, records traces/faults/sync/race, and renders in HTML report', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-api-test-'));
  let apiServer;
  const configPath = path.join(dir, 'ptal.config.mjs');

  try {
    let orderSeq = 0;
    const seenAuth = [];
    apiServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.pathname === '/api/orders' && req.method === 'POST') {
        seenAuth.push(req.headers.authorization || '');
        orderSeq++;
        res.writeHead(201, {
          'Content-Type': 'application/json',
          'Set-Cookie': 'sid=cookie-secret-999; Path=/',
        });
        res.end(JSON.stringify({ id: orderSeq, tokenEcho: 'sk-super-secret-value-1234' }));
        return;
      }
      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: hello\n\ndata: world\n\n');
        res.end();
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
    const apiPort = apiServer.address().port;
    const [controlPort, slotAPort, slotChaosPort] = await reservePorts(3);

    fs.mkdirSync(path.join(dir, '.ptal'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ptal/journeys.md'), '# journeys\n');
    fs.writeFileSync(path.join(dir, '.ptal/by-design.md'), '# by-design\n');
    fs.writeFileSync(
      configPath,
      `export default ${JSON.stringify(
        {
          name: 'demo-api',
          workDir: path.join(dir, 'work'),
          target: {
            kind: 'api',
            backend: { url: `http://127.0.0.1:${apiPort}`, health: '/healthz' },
          },
          secrets: ['EXTRA_API_KEY'],
          proxy: { controlPort, apiPrefixes: ['/'] },
          slots: [
            { id: 'client-a', port: slotAPort, faultInjected: false },
            { id: 'chaos-a', port: slotChaosPort, faultInjected: true },
          ],
          docs: {
            journeys: path.join(dir, '.ptal/journeys.md'),
            byDesign: path.join(dir, '.ptal/by-design.md'),
          },
        },
        null,
        2,
      )};\n`,
    );

    // Doctor must skip Chromium completely (even if launchChromium throws!).
    const doc = await runDoctor({
      configPath,
      launchChromium: async () => {
        throw new Error('should never launch Chromium for api target');
      },
    });
    assert.equal(doc.ok, true, JSON.stringify(doc.checks));
    assert.equal(doc.checks.find((c) => c.name === 'playwright').status, 'skip');
    assert.equal(doc.checks.find((c) => c.name === 'frontend').status, 'skip');

    await cmdStart(['--config', configPath, '--fault-preset', 'write-500', '--fault-seed', '777'], {
      launchChromium: async () => {
        throw new Error('should never launch Chromium for api target');
      },
    });

    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'work/current/manifest.json'), 'utf8'));
    assert.equal(manifest.kind, 'api');
    assert.equal(manifest.faultSeed, 777);
    const slotA = manifest.slots.find((s) => s.id === 'client-a');
    const slotChaos = manifest.slots.find((s) => s.id === 'chaos-a');
    assert.ok(slotA.driveScript && fs.existsSync(slotA.driveScript));
    assert.ok(slotA.behavioralPersona);

    // Auth + POST request + secret scrubbing + cookie persistence
    const authRes = await runAsync(slotA.driveScript, ['auth', 'bearer', 'tok-secret-abc12345']);
    assert.equal(authRes.status, 0, authRes.stderr);

    const postRes = await runAsync(
      slotA.driveScript,
      ['req', 'POST', '/api/orders', '--json', '{"item":"book"}', '--save', 'create-order'],
      { env: { ...process.env, EXTRA_API_KEY: 'sk-super-secret-value-1234' } },
    );
    assert.equal(postRes.status, 0, postRes.stderr);
    assert.match(postRes.stdout, /^201 POST \/api\/orders/);
    assert.equal(seenAuth[0], 'Bearer tok-secret-abc12345');

    const traceFiles = fs.readdirSync(slotA.tracesDir).filter((f) => f.endsWith('.trace.json'));
    assert.equal(traceFiles.length, 1);
    const traceData = JSON.parse(fs.readFileSync(path.join(slotA.tracesDir, traceFiles[0]), 'utf8'));
    assert.equal(traceData.request.headers.Authorization, '[REDACTED]');
    assert.equal(traceData.response.headers['set-cookie'], '[REDACTED]');
    assert.equal(traceData.response.body.includes('sk-super-secret-value-1234'), false);
    assert.match(traceData.response.body, /\[REDACTED\]/);

    // Race primitive
    const raceRes = await runAsync(slotA.driveScript, ['race', '3', 'POST', '/api/orders', '--json', '{"item":"pen"}']);
    assert.equal(raceRes.status, 0, raceRes.stderr);
    assert.match(raceRes.stdout, /race 3x POST \/api\/orders: 201x3/);

    // Stream primitive
    const streamRes = await runAsync(slotA.driveScript, ['stream', 'GET', '/api/events', '--max-events', '2']);
    assert.equal(streamRes.status, 0, streamRes.stderr);
    assert.match(streamRes.stdout, /data: hello/);

    // Fault injection attribution on chaos slot
    const faultRes = await runAsync(slotChaos.driveScript, ['req', 'POST', '/api/orders', '--json', '{}']);
    assert.equal(faultRes.status, 0, faultRes.stderr);
    assert.match(faultRes.stdout, /^500 POST \/api\/orders.*\[injected:write-500\]/);

    // Note + HTML report embeds the .trace.json card
    const relTrace = path.relative(manifest.runDir, path.join(slotA.tracesDir, traceFiles[0]));
    const noteRes = await runAsync(slotA.driveScript, [
      'note',
      '--json',
      JSON.stringify({
        severity: 'P1',
        title: 'Concurrent POST creates duplicate orders',
        what: 'Three concurrent requests all created separate orders.',
        evidence: { traces: [relTrace] },
      }),
    ]);
    assert.equal(noteRes.status, 0, noteRes.stderr);

    const outHtml = path.join(dir, 'api-report.html');
    const rep = writeFindingsReport({ runDir: manifest.runDir, out: outHtml, title: 'Demo API QA' });
    const html = fs.readFileSync(rep.htmlPath, 'utf8');
    assert.match(html, /Transcripts &amp; Traces/);
    assert.match(html, /fault-seed: 777/);
    assert.match(html, /kind: api/);

    // Stop with --clean removes session.json while preserving traces
    await cmdStop(['--config', configPath, '--clean']);
    assert.equal(fs.existsSync(path.join(manifest.runDir, 'slots/client-a/session.json')), false);
    assert.equal(fs.existsSync(path.join(slotA.tracesDir, traceFiles[0])), true);
  } finally {
    await cmdStop(['--config', configPath]).catch(() => {});
    if (apiServer) await new Promise((r) => apiServer.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('examples/buggy-api config passes doctor structural checks without Chromium', async () => {
  const cfg = path.join(repoRoot, 'examples/buggy-api/ptal.config.mjs');
  const [c, s1, s2, s3] = await reservePorts(4);
  const report = await runDoctor({
    configPath: cfg,
    probePort: async () => ({ free: true }),
    launchChromium: async () => {
      throw new Error('should not launch');
    },
  });
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.equal(report.checks.find((x) => x.name === 'playwright').status, 'skip');
  void c; void s1; void s2; void s3;
});
