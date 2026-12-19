import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { cmdStart, cmdStop } from '../src/harness.mjs';

const WORKER_SOURCE = `const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');

const marker = process.env.MARKER || 'ptal-stop-grandchild';
const grandchild = spawn(process.execPath, ['-e', \`
process.on('SIGTERM', () => {});
process.on('SIGHUP', () => {});
process.on('SIGINT', () => {});
setInterval(() => {}, 1000);
\`, marker], { stdio: 'ignore' });

fs.writeFileSync(process.env.PIDFILE, JSON.stringify({
  worker: process.pid,
  grandchild: grandchild.pid,
  ppid: process.ppid,
}));

if (process.env.NO_LISTEN === '1') {
  setInterval(() => {}, 1000);
} else {
  http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  }).listen(Number(process.env.PORT), '127.0.0.1');
}
`;

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function procCommand(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\u0000', ' ').trim();
  } catch {
    return '';
  }
}

function isAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/)[0];
    return state !== 'Z' && state !== 'X';
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  }
}

function stillRunning(pid, marker) {
  if (!isAlive(pid)) return false;
  const command = procCommand(pid);
  if (!command) return false;
  return command.includes(marker);
}

function pgrp(pid) {
  const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/)[2]);
}

function safePgrp(pid) {
  try {
    return String(pgrp(pid));
  } catch {
    return 'gone';
  }
}

function readPidFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function forceKillRecorded(info) {
  if (!info) return;
  for (const pid of [info.ppid, info.worker, info.grandchild]) {
    if (!pid || pid <= 1) continue;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already gone, or not a group leader
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

async function makeFixture({ noListenBackend = false, noListenFrontend = false, backendTimeout = 10_000, frontendTimeout = 10_000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-stop-'));
  const workerPath = path.join(dir, 'worker.cjs');
  fs.writeFileSync(workerPath, WORKER_SOURCE);
  const journeys = path.join(dir, 'journeys.md');
  const byDesign = path.join(dir, 'by-design.md');
  fs.writeFileSync(journeys, '# journeys\n');
  fs.writeFileSync(byDesign, '# by design\n');
  const workDir = path.join(dir, 'work');
  const backendPidFile = path.join(dir, 'backend-pids.json');
  const frontendPidFile = path.join(dir, 'frontend-pids.json');
  const [backendPort, frontendPort, controlPort, slotPort, driverPort] = await Promise.all([
    reservePort(),
    reservePort(),
    reservePort(),
    reservePort(),
    reservePort(),
  ]);
  const command = `node ${shellQuote(workerPath)}`;
  const configPath = path.join(dir, 'ptal.config.mjs');
  const config = {
    name: 'stop-group',
    workDir,
    docs: { journeys, byDesign },
    target: {
      backend: {
        cmd: command,
        url: `http://127.0.0.1:${backendPort}`,
        health: '/healthz',
        env: {
          PORT: String(backendPort),
          PIDFILE: backendPidFile,
          MARKER: `backend:${dir}`,
          ...(noListenBackend ? { NO_LISTEN: '1' } : {}),
        },
        readyTimeoutMs: backendTimeout,
      },
      frontend: {
        mode: 'proxy',
        cmd: command,
        url: `http://127.0.0.1:${frontendPort}`,
        health: '/healthz',
        env: {
          PORT: String(frontendPort),
          PIDFILE: frontendPidFile,
          MARKER: `frontend:${dir}`,
          ...(noListenFrontend ? { NO_LISTEN: '1' } : {}),
        },
        readyTimeoutMs: frontendTimeout,
      },
    },
    proxy: { controlPort, driverBasePort: driverPort },
    slots: [{ id: 'user-primary', port: slotPort, role: 'standard', faultInjected: false }],
  };
  fs.writeFileSync(configPath, `export default ${JSON.stringify(config, null, 2)};\n`);
  return { dir, workDir, configPath, backendPidFile, frontendPidFile };
}

async function cleanup(fixture, started) {
  if (!fixture) return;
  if (started) {
    try {
      await cmdStop(['--config', fixture.configPath]);
    } catch {
      // The assertions already ran; last-resort kills follow.
    }
  }
  for (const file of [fixture.backendPidFile, fixture.frontendPidFile]) {
    try {
      forceKillRecorded(readPidFile(file));
    } catch {
      // pid file was never written
    }
  }
  fs.rmSync(fixture.dir, { recursive: true, force: true });
}

// Linux process groups: the grandchild ignores SIGTERM, so only `kill(-pid, SIGKILL)`
// reaps it. A shell-only kill leaves it running.
test('stop kills backend and frontend process groups, not only shell wrappers', {
  timeout: 30_000,
  skip: process.platform !== 'linux',
}, async () => {
  const fixture = await makeFixture();
  let started = false;
  try {
    await cmdStart(['--config', fixture.configPath, '--no-browsers', '--skip-seed']);
    started = true;

    const state = JSON.parse(fs.readFileSync(path.join(fixture.workDir, 'state.json'), 'utf8'));
    const backend = readPidFile(fixture.backendPidFile);
    const frontend = readPidFile(fixture.frontendPidFile);

    assert.notEqual(state.backendPid, backend.worker);
    assert.notEqual(state.frontendPid, frontend.worker);
    assert.equal(backend.ppid, state.backendPid);
    assert.equal(frontend.ppid, state.frontendPid);
    assert.equal(pgrp(backend.worker), state.backendPid);
    assert.equal(pgrp(backend.grandchild), state.backendPid);
    assert.equal(pgrp(frontend.worker), state.frontendPid);
    assert.equal(pgrp(frontend.grandchild), state.frontendPid);

    for (const [label, group, info, leader] of [
      ['backend', state.backendGroupPids, backend, state.backendPid],
      ['frontend', state.frontendGroupPids, frontend, state.frontendPid],
    ]) {
      assert.ok(Array.isArray(group), `${label} group pids should be recorded`);
      assert.ok(group.includes(leader), `${label} group missing shell leader ${leader}: ${group}`);
      assert.ok(group.includes(info.worker), `${label} group missing worker ${info.worker}: ${group}`);
      assert.ok(group.includes(info.grandchild), `${label} group missing grandchild ${info.grandchild}: ${group}`);
    }
    assert.ok(state.proxyGroupPids.includes(state.proxyPid));

    const workerPath = path.join(fixture.dir, 'worker.cjs');
    assert.equal(stillRunning(backend.worker, workerPath), true);
    assert.equal(stillRunning(backend.grandchild, `backend:${fixture.dir}`), true);
    assert.equal(stillRunning(frontend.worker, workerPath), true);
    assert.equal(stillRunning(frontend.grandchild, `frontend:${fixture.dir}`), true);

    await cmdStop(['--config', fixture.configPath]);
    started = false;

    const survivors = [
      ['backend shell', state.backendPid, workerPath],
      ['backend worker', backend.worker, workerPath],
      ['backend grandchild', backend.grandchild, `backend:${fixture.dir}`],
      ['frontend shell', state.frontendPid, workerPath],
      ['frontend worker', frontend.worker, workerPath],
      ['frontend grandchild', frontend.grandchild, `frontend:${fixture.dir}`],
      ['proxy', state.proxyPid, fixture.dir],
    ].flatMap(([label, pid, marker]) =>
      stillRunning(pid, marker) ? [`${label} ${pid}: ${procCommand(pid)}`] : [],
    );
    assert.deepEqual(survivors, []);
    assert.equal(fs.existsSync(path.join(fixture.workDir, 'state.json')), false);
    assert.equal(fs.existsSync(state.runDir), true);
    assert.equal(fs.existsSync(state.serverLogPath), true);
  } finally {
    await cleanup(fixture, started);
  }
});

test('startup failure kills backend and frontend process groups', {
  timeout: 30_000,
  skip: process.platform !== 'linux',
}, async () => {
  const fixture = await makeFixture({
    noListenFrontend: true,
    frontendTimeout: 1000,
  });
  let started = false;
  try {
    await assert.rejects(
      () => cmdStart(['--config', fixture.configPath, '--no-browsers', '--skip-seed']),
      /frontend dev server not reachable/i,
    );

    const workerPath = path.join(fixture.dir, 'worker.cjs');
    const backend = readPidFile(fixture.backendPidFile);
    const frontend = readPidFile(fixture.frontendPidFile);
    const survivors = [
      ['backend shell', backend.ppid, workerPath],
      ['backend worker', backend.worker, workerPath],
      ['backend grandchild', backend.grandchild, `backend:${fixture.dir}`],
      ['frontend shell', frontend.ppid, workerPath],
      ['frontend worker', frontend.worker, workerPath],
      ['frontend grandchild', frontend.grandchild, `frontend:${fixture.dir}`],
    ].flatMap(([label, pid, marker]) =>
      stillRunning(pid, marker) ? [`${label} ${pid} pgrp=${safePgrp(pid)}: ${procCommand(pid)}`] : [],
    );
    assert.deepEqual(survivors, []);
    assert.equal(fs.existsSync(path.join(fixture.workDir, 'state.json')), false);
  } finally {
    await cleanup(fixture, started);
  }
});
