import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BUILTIN_PROCESS_FAULTS, injectProcessFault, planChaosSchedule } from '../src/chaos.mjs';
import { cmdStart, cmdStop } from '../src/harness.mjs';
import { createFaultEngine } from '../src/proxy.mjs';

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

test('createFaultEngine with identical seed reproduces exact probabilistic custom fault sequence', () => {
  const runSeq = (seed) => {
    const engine = createFaultEngine('off', { seed });
    engine.setConfig({ preset: 'custom', rate: 0.5, status: 503 });
    const out = [];
    for (let i = 0; i < 30; i++) {
      out.push(engine.evaluate('GET', `/api/item/${i}`) ? 1 : 0);
    }
    return { seed: engine.getStatus().seed, out };
  };

  const a = runSeq(123456);
  const b = runSeq(123456);
  const c = runSeq(999999);
  assert.equal(a.seed, 123456);
  assert.deepEqual(a.out, b.out);
  assert.notDeepEqual(a.out, c.out);
});

test('planChaosSchedule is deterministic for a given seed', () => {
  assert.deepEqual(BUILTIN_PROCESS_FAULTS, ['server-freeze', 'server-kill', 'server-restart']);
  const p1 = planChaosSchedule({ seed: 4242, count: 6, interval: '10:30', hold: '2:8' });
  const p2 = planChaosSchedule({ seed: 4242, count: 6, interval: '10:30', hold: '2:8' });
  const p3 = planChaosSchedule({ seed: 4243, count: 6, interval: '10:30', hold: '2:8' });
  assert.deepEqual(p1, p2);
  assert.notDeepEqual(p1.items, p3.items);
});

test('injectProcessFault freezes, restarts, and kills+respawns a managed backend and logs chaos.jsonl', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-chaos-test-'));
  const configPath = path.join(dir, 'ptal.config.mjs');
  const [backendPort, controlPort, slotPort] = await reservePorts(3);

  try {
    const serverScript = path.join(dir, 'srv.mjs');
    fs.writeFileSync(
      serverScript,
      `import http from 'node:http';
const s = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, pid: process.pid }));
});
s.listen(${backendPort}, '127.0.0.1');
`,
    );

    fs.mkdirSync(path.join(dir, '.ptal'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ptal/journeys.md'), '# journeys\n');
    fs.writeFileSync(path.join(dir, '.ptal/by-design.md'), '# by-design\n');
    fs.writeFileSync(
      configPath,
      `export default ${JSON.stringify(
        {
          name: 'chaos-api',
          workDir: path.join(dir, 'work'),
          target: {
            kind: 'api',
            backend: {
              url: `http://127.0.0.1:${backendPort}`,
              health: '/healthz',
              cmd: `${process.execPath} ${serverScript}`,
            },
          },
          proxy: { controlPort, apiPrefixes: ['/'] },
          slots: [{ id: 's1', port: slotPort, faultInjected: false }],
          docs: {
            journeys: path.join(dir, '.ptal/journeys.md'),
            byDesign: path.join(dir, '.ptal/by-design.md'),
          },
        },
        null,
        2,
      )};\n`,
    );

    await cmdStart(['--config', configPath]);
    const stateFile = path.join(dir, 'work/state.json');
    const stateBefore = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const runDir = stateBefore.runDir;
    const pid1 = stateBefore.backendPid;
    assert.ok(pid1 > 0);

    // 1. Freeze and resume
    const freezeRes = await injectProcessFault({
      fault: 'server-freeze',
      stateFile,
      runDir,
      seed: 55,
      holdSec: 0.2,
    });
    assert.equal(freezeRes.outcome, 'resumed');

    // 2. Kill and auto-respawn
    const killRes = await injectProcessFault({
      fault: 'server-kill',
      stateFile,
      runDir,
      seed: 55,
      holdSec: 0.2,
    });
    assert.equal(killRes.outcome, 'restarted');
    assert.ok(killRes.pid && killRes.pid !== pid1);

    // Wait briefly for respawned server to bind port
    let up = false;
    for (let i = 0; i < 20; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${backendPort}/healthz`);
        if (r.ok) {
          up = true;
          break;
        }
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.equal(up, true, 'respawned backend should respond');

    const logLines = fs
      .readFileSync(path.join(runDir, 'chaos.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.ok(logLines.some((l) => l.fault === 'server-freeze' && l.outcome === 'resumed' && l.seed === 55));
    assert.ok(logLines.some((l) => l.fault === 'server-kill' && l.outcome === 'restarted' && l.seed === 55));
  } finally {
    await cmdStop(['--config', configPath]).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
