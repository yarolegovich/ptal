import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DIRECT_MODE_PRODUCTION_WARNING,
  directModeAdvisory,
  materializeStorageState,
  normalizeConfig,
  normalizeDirectUrl,
} from '../src/config.mjs';
import { cmdFaults, cmdInit, cmdLogs, cmdStart, cmdStatus, cmdStop } from '../src/harness.mjs';

const PUBLIC_HTTPS = 'https://example.com';

function storageStateFor(user, token) {
  return {
    cookies: [
      {
        name: 'ptal_session',
        value: token,
        domain: 'example.com',
        path: '/',
        expires: -1,
        httpOnly: false,
        secure: true,
        sameSite: 'Lax',
      },
    ],
    origins: [
      {
        origin: 'https://example.com',
        localStorage: [{ name: 'ptalUser', value: user }],
      },
    ],
  };
}

function writeDirectConfig(dir, { workDir, driverBasePort, controlPort, slots, targetUrl = PUBLIC_HTTPS }) {
  const docsDir = path.join(dir, '.ptal');
  fs.mkdirSync(docsDir, { recursive: true });
  fs.writeFileSync(path.join(docsDir, 'journeys.md'), '# journeys\n', 'utf8');
  fs.writeFileSync(path.join(docsDir, 'by-design.md'), '# by design\n', 'utf8');
  const configPath = path.join(dir, 'ptal.config.mjs');
  const body = `export default {
  name: 'direct-public',
  workDir: ${JSON.stringify(workDir)},
  target: { url: ${JSON.stringify(targetUrl)} },
  proxy: { driverBasePort: ${driverBasePort}, controlPort: ${controlPort} },
  slots: ${JSON.stringify(slots)},
};
`;
  fs.writeFileSync(configPath, body, 'utf8');
  return configPath;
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
  for (let attempt = 0; attempt < 30; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 20000);
    if ((await canBind(base)) && (await canBind(base + 1))) return base;
  }
  throw new Error('could not reserve two consecutive driver ports');
}

async function captureLogs(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...args) => {
    lines.push(args.map((part) => String(part)).join(' '));
  };
  try {
    await fn();
    return lines;
  } finally {
    console.log = orig;
  }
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

test('normalizeDirectUrl accepts deployed http(s) bases and rejects other schemes', () => {
  assert.equal(normalizeDirectUrl('https://staging.example.com/'), 'https://staging.example.com');
  assert.equal(normalizeDirectUrl('https://staging.example.com/app/'), 'https://staging.example.com/app');
  assert.equal(
    normalizeDirectUrl('https://staging.example.com/app/index.html?x=1#top'),
    'https://staging.example.com/app/index.html?x=1',
  );
  assert.throws(() => normalizeDirectUrl('not a url'), /not a valid URL/);
  assert.throws(() => normalizeDirectUrl('ftp://files.example.com/app'), /http or https/);
});

test('normalizeConfig selects direct mode from target.url and keeps local mode otherwise', () => {
  const direct = normalizeConfig(
    { name: 'Staging', target: { url: 'https://staging.example.com/' }, driver: { viewport: 'desktop-1440' } },
    '/tmp/staging',
  );
  assert.equal(direct.target.mode, 'direct');
  assert.equal(direct.target.url, 'https://staging.example.com');
  assert.equal(direct.target.backend, null);
  assert.equal(direct.target.frontend, null);
  assert.equal(direct.driver.viewport, 'desktop-1440');

  assert.throws(
    () =>
      normalizeConfig(
        {
          target: {
            url: 'https://staging.example.com',
            frontend: { mode: 'proxy', url: 'http://127.0.0.1:3000' },
          },
        },
        '/tmp/mixed',
      ),
    /cannot be combined/,
  );
  assert.throws(() => normalizeConfig({ target: { url: 42 } }, '/tmp/bad'), /must be a string/);

  const local = normalizeConfig(
    { target: { backend: { url: 'http://127.0.0.1:8080' }, frontend: { mode: 'static', dir: './dist' } } },
    '/tmp/local-app',
  );
  assert.equal(local.target.mode, 'local');
  assert.equal(local.target.backend.url, 'http://127.0.0.1:8080');
  assert.equal(local.target.frontend.mode, 'static');
  assert.equal(local.target.frontend.dir, path.resolve('/tmp/local-app', './dist'));
});

test('directModeAdvisory always warns about production writes', () => {
  const staging = directModeAdvisory('https://staging.example.com');
  assert.match(staging.join('\n'), new RegExp(DIRECT_MODE_PRODUCTION_WARNING));
  assert.equal(staging.some((line) => /does not look like staging/.test(line)), false);

  const prod = directModeAdvisory('https://example.com');
  assert.match(prod.join('\n'), /does not look like staging or local/);
  assert.equal(DIRECT_MODE_PRODUCTION_WARNING, 'Do not run writes against production.');
});

test('materializeStorageState resolves a file path and writes an object without putting it on argv', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-storage-'));
  try {
    const file = path.join(dir, 'user-a.json');
    fs.writeFileSync(file, JSON.stringify(storageStateFor('alice', 'alice-token')), 'utf8');
    const fromFile = materializeStorageState({ id: 'user-a', storageState: 'user-a.json' }, dir, path.join(dir, 'unused.json'));
    assert.equal(fromFile, file);

    const dest = path.join(dir, 'run', 'slots', 'user-b', 'storage-state.json');
    const fromObject = materializeStorageState(
      { id: 'user-b', storageState: storageStateFor('bob', 'bob-token') },
      dir,
      dest,
    );
    assert.equal(fromObject, dest);
    assert.equal(fs.statSync(dest).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(dest, 'utf8')).origins[0].localStorage[0].value, 'bob');
    assert.equal(materializeStorageState({ id: 'anon' }, dir, dest), null);
    assert.throws(
      () => materializeStorageState({ id: 'missing', storageState: './nope.json' }, dir, dest),
      /not found/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('docs warn about running writes against production in direct mode', () => {
  const direct = fs.readFileSync(new URL('../docs/direct-mode.md', import.meta.url), 'utf8');
  const architecture = fs.readFileSync(
    new URL('../docs/history/SURVEY-AND-ARCHITECTURE.md', import.meta.url),
    'utf8',
  );
  const skill = fs.readFileSync(new URL('../skills/ptal-cuj/SKILL.md', import.meta.url), 'utf8');
  for (const text of [direct, architecture, skill]) {
    assert.match(text, /Do not run writes against production/);
    assert.match(text, /storageState/);
  }
  assert.match(direct, /target: \{ url: 'https:\/\/staging\.example\.com' \}/);
});

test('init scaffold mentions direct mode and the production write warning', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-init-direct-'));
  try {
    await cmdInit(['--dir', dir]);
    const cfg = fs.readFileSync(path.join(dir, 'ptal.config.mjs'), 'utf8');
    assert.match(cfg, /target: \{ url: 'https:\/\/staging\.example\.com' \}/);
    assert.match(cfg, /storageState/);
    assert.match(cfg, /Do not run writes against production/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('direct mode starts fault control without a proxy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-direct-npx-'));
  const workDir = path.join(dir, 'work');
  const configPath = writeDirectConfig(dir, {
    workDir,
    driverBasePort: await reserveDriverBase(),
    controlPort: await reservePort(),
    slots: [
      { id: 'slot-a', journey: 'anonymous A' },
      { id: 'slot-b', journey: 'anonymous B' },
    ],
  });
  try {
    const logs = await captureLogs(() =>
      cmdStart(['--config', configPath, '--no-browsers', '--fault-preset', 'write-500']),
    );
    const text = logs.join('\n');
    assert.match(text, /Do not run writes against production/);
    assert.match(text, /not applied to browsers/);
    assert.doesNotMatch(text, /--fault-preset is ignored/);
    assert.match(text, /example\.com/);

    const state = JSON.parse(fs.readFileSync(path.join(workDir, 'state.json'), 'utf8'));
    assert.equal(state.mode, 'direct');
    assert.equal(state.proxyPid, null);
    assert.equal(state.faultPreset, 'write-500');
    assert.match(state.controlUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(state.withBrowsers, false);
    assert.equal(state.faultsActive, false);
    assert.equal(fs.existsSync(path.join(state.runDir, 'proxy.log')), false);
    assert.equal(fs.existsSync(state.faultsLogPath), true);

    const manifest = JSON.parse(fs.readFileSync(state.manifestPath, 'utf8'));
    assert.equal(manifest.slots.length, 2);
    assert.deepEqual(
      manifest.slots.map((slot) => slot.url),
      [PUBLIC_HTTPS, PUBLIC_HTTPS],
    );
    assert.deepEqual(
      manifest.slots.map((slot) => slot.id),
      ['slot-a', 'slot-b'],
    );
    assert.equal(manifest.slots.every((slot) => slot.faultsActive === false), true);

    const armed = await (await fetch(`${state.controlUrl}/_ptal/faults`)).json();
    assert.equal(armed.config.preset, 'write-500');

    const queued = await captureLogs(() => cmdFaults(['--config', configPath, 'fail-next', 'POST', '/api/orders', '--count', '2']));
    assert.match(queued.join('\n'), /pending=1/);

    const switched = await captureLogs(() => cmdFaults(['--config', configPath, 'off', '--json']));
    const switchedBody = JSON.parse(switched.join('\n'));
    assert.equal(switchedBody.ok, true);
    assert.equal(switchedBody.config.preset, 'off');
    assert.equal(switchedBody.faults.pendingRules[0].outcome, '503');

    const logLines = await captureLogs(() => cmdLogs(['--config', configPath]));
    assert.match(logLines.join('\n'), /no backend log and no fault proxy log/);
    assert.match(logLines.join('\n'), /faults\.jsonl/);
  } finally {
    await cmdStop(['--config', configPath]).catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('start against a public HTTPS site works with 2 isolated slots', { timeout: 180_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-direct-https-'));
  const workDir = path.join(dir, 'work');
  const slotBFile = path.join(dir, 'slot-b.json');
  fs.writeFileSync(slotBFile, JSON.stringify(storageStateFor('bob', 'bob-token')), 'utf8');
  const configPath = writeDirectConfig(dir, {
    workDir,
    driverBasePort: await reserveDriverBase(),
    controlPort: await reservePort(),
    slots: [
      { id: 'slot-a', storageState: storageStateFor('alice', 'alice-token'), journey: 'Account A' },
      { id: 'slot-b', storageState: 'slot-b.json', journey: 'Account B' },
    ],
  });

  const stop = async () => {
    await cmdStop(['--config', configPath]).catch(() => undefined);
  };

  try {
    const logs = await captureLogs(() => cmdStart(['--config', configPath]));
    assert.match(logs.join('\n'), /Do not run writes against production/);
    assert.match(logs.join('\n'), /isolated browser context/);

    const state = JSON.parse(fs.readFileSync(path.join(workDir, 'state.json'), 'utf8'));
    assert.equal(state.mode, 'direct');
    assert.equal(state.targetUrl, PUBLIC_HTTPS);
    assert.equal(state.proxyPid, null);
    assert.match(state.controlUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(state.faultsActive, false);
    assert.equal(fs.existsSync(path.join(state.runDir, 'proxy.log')), false);
    assert.equal(state.drivers.length, 2);
    assert.notEqual(state.drivers[0].pid, state.drivers[1].pid);

    const manifest = JSON.parse(fs.readFileSync(state.manifestPath, 'utf8'));
    assert.equal(manifest.slots.length, 2);
    assert.equal(manifest.slots.every((slot) => slot.hasStorageState && slot.faultsActive === false), true);
    assert.equal(fs.statSync(path.join(state.runDir, 'slots', 'slot-a', 'storage-state.json')).mode & 0o777, 0o600);

    for (const driver of state.drivers) {
      const health = await fetch(`http://127.0.0.1:${driver.port}/health`);
      assert.equal(health.status, 200);
      const body = await health.json();
      assert.equal(body.ok, true);
      assert.equal(body.origin, PUBLIC_HTTPS);
      assert.equal(body.storageState, true);
      assert.equal(body.slot, driver.id);
    }

    const scriptA = state.drivers.find((driver) => driver.id === 'slot-a').script;
    const scriptB = state.drivers.find((driver) => driver.id === 'slot-b').script;
    assert.match(await drive(scriptA, ['open', '/']), /^https:\/\/example\.com\/?$/);
    assert.match(await drive(scriptB, ['open', '/']), /^https:\/\/example\.com\/?$/);

    assert.equal(await drive(scriptA, ['eval', 'localStorage.getItem("ptalUser")']), 'alice');
    assert.equal(await drive(scriptB, ['eval', 'localStorage.getItem("ptalUser")']), 'bob');
    assert.match(await drive(scriptA, ['eval', 'document.cookie']), /ptal_session=alice-token/);
    const cookieB = await drive(scriptB, ['eval', 'document.cookie']);
    assert.match(cookieB, /ptal_session=bob-token/);
    assert.doesNotMatch(cookieB, /alice-token/);

    assert.equal(
      await drive(scriptA, [
        'eval',
        '(() => { localStorage.setItem("ptalProbe", "only-a"); return localStorage.getItem("ptalProbe"); })()',
      ]),
      'only-a',
    );
    assert.equal(await drive(scriptB, ['eval', 'localStorage.getItem("ptalProbe")']), 'null');
    assert.equal(await drive(scriptB, ['reload']), 'https://example.com/');
    assert.equal(await drive(scriptB, ['eval', 'localStorage.getItem("ptalUser")']), 'bob');
    assert.equal(await drive(scriptB, ['eval', 'localStorage.getItem("ptalProbe")']), 'null');

    const statusLines = await captureLogs(() => cmdStatus(['--config', configPath]));
    const status = JSON.parse(statusLines.join('\n'));
    assert.equal(status.running, true);
    assert.equal(status.mode, 'direct');
    assert.equal(status.proxyAlive, false);
    assert.equal(status.controlAlive, true);
    assert.equal(status.faultsActive, false);
    assert.equal(status.targetUrl, PUBLIC_HTTPS);
    assert.equal(status.browsers.length, 2);
    assert.equal(status.browsers.every((browser) => browser.alive), true);

    const controlUrl = state.controlUrl;
    await stop();
    assert.equal(fs.existsSync(path.join(workDir, 'state.json')), false);
    await assert.rejects(fetch(`${controlUrl}/_ptal/status`));
    await assert.rejects(fetch(`http://127.0.0.1:${state.drivers[0].port}/health`));
    await assert.rejects(fetch(`http://127.0.0.1:${state.drivers[1].port}/health`));
  } finally {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
