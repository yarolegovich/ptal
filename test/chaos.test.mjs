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

test('chaos start validates flags synchronously and respawnBackend aborts if harness stopped (F-0007, F-0008)', async () => {
  const { cmdChaos } = await import('../src/chaos.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-chaos-guard-'));
  const workDir = path.join(dir, 'work');
  const runDir = path.join(workDir, 'run-1');
  fs.mkdirSync(runDir, { recursive: true });
  const configPath = path.join(dir, 'ptal.config.mjs');
  fs.writeFileSync(
    configPath,
    `export default { name: 'chaos-guard', workDir: ${JSON.stringify(workDir)}, target: { kind: 'cli' } };\n`,
  );

  try {
    // Invalid flags fail synchronously before writing chaos-config.json
    await assert.rejects(
      () => cmdChaos(['start', '--config', configPath, '--run-dir', runDir, '--interval', 'bad']),
      /Invalid range/i,
    );
    await assert.rejects(
      () => cmdChaos(['start', '--config', configPath, '--run-dir', runDir, '--hold', '30:5']),
      /Invalid range/i,
    );
    await assert.rejects(
      () => cmdChaos(['start', '--config', configPath, '--run-dir', runDir, '--minutes', '0']),
      /Invalid --minutes/i,
    );
    await assert.rejects(
      () => cmdChaos(['start', '--config', configPath, '--run-dir', runDir, '--faults', 'bogus-fault']),
      /Unknown process chaos fault/i,
    );
    assert.equal(fs.existsSync(path.join(runDir, 'chaos-config.json')), false);

    // Respawn aborts when state.json is removed during server-kill hold window (F-0007)
    const { spawn } = await import('node:child_process');
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    sleeper.unref();
    const stateFile = path.join(workDir, 'state.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        runDir,
        backendPid: sleeper.pid,
        backendSpec: { cmd: `${process.execPath} -e "setInterval(() => {}, 1000)"`, cwd: dir, env: {} },
      }),
    );

    const killPromise = injectProcessFault({
      fault: 'server-kill',
      stateFile,
      runDir,
      seed: 1,
      holdSec: 0.3,
    });
    // Simulate `ptal stop` deleting state.json while server-kill is sleeping before respawn
    await new Promise((r) => setTimeout(r, 80));
    fs.rmSync(stateFile, { force: true });
    const result = await killPromise;
    assert.equal(result.outcome, 'stopped');
    assert.equal(result.detail, 'harness stopped');
    assert.equal(result.pid, null);
    assert.equal(fs.existsSync(stateFile), false);

    // SIGINT during `ptal chaos once server-freeze` resumes SIGSTOP'd backend before exit (F-0007)
    const { fileURLToPath } = await import('node:url');
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const bin = path.join(repoRoot, 'bin/ptal.mjs');
    const http = await import('node:http');
    const [pingPort] = await reservePorts(1);
    const pingScript = path.join(dir, 'ping.mjs');
    fs.writeFileSync(
      pingScript,
      `import http from 'node:http';
http.createServer((_req, res) => { res.writeHead(200); res.end('pong'); }).listen(${pingPort}, '127.0.0.1');
`,
    );
    const pingChild = spawn(process.execPath, [pingScript], { detached: true, stdio: 'ignore' });
    pingChild.unref();
    try {
      for (let i = 0; i < 30; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${pingPort}/`);
          if (r.ok) break;
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      fs.writeFileSync(stateFile, JSON.stringify({ runDir, backendPid: pingChild.pid }));
      const chaosLog = path.join(runDir, 'chaos.jsonl');
      const onceChild = spawn(
        process.execPath,
        [bin, 'chaos', 'once', 'server-freeze', '--hold', '10', '--config', configPath, '--run-dir', runDir],
        { cwd: dir, stdio: 'ignore' },
      );
      // Wait for SIGSTOP to be recorded
      for (let i = 0; i < 40; i++) {
        if (fs.existsSync(chaosLog) && fs.readFileSync(chaosLog, 'utf8').includes('"outcome":"started"')) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      onceChild.kill('SIGINT');
      await new Promise((resolve) => onceChild.once('exit', resolve));

      // Backend must now respond (was SIGCONT'd on SIGINT)
      const pongRes = await fetch(`http://127.0.0.1:${pingPort}/`, { signal: AbortSignal.timeout(2000) });
      assert.equal(pongRes.status, 200);
      assert.equal(await pongRes.text(), 'pong');
    } finally {
      try {
        process.kill(-pingChild.pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pingChild.pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
