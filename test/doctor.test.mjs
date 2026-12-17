import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { cmdStart } from '../src/harness.mjs';
import {
  PLAYWRIGHT_INSTALL_COMMAND,
  formatDoctorReport,
  probePortFree,
  readRequiredNodeRange,
  runDoctor,
  satisfiesNodeVersion,
} from '../src/doctor.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'bin/autoqa.mjs');

function statusOf(report, name) {
  const check = report.checks.find((item) => item.name === name);
  assert.ok(check, `missing ${name} check`);
  return check;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

async function reservePorts(count) {
  const servers = [];
  const ports = [];
  for (let i = 0; i < count; i++) {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    ports.push(server.address().port);
  }
  await Promise.all(servers.map((server) => closeServer(server)));
  return ports;
}

async function capture(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => {
    lines.push(args.map((arg) => String(arg)).join(' '));
  };
  try {
    try {
      const result = await fn();
      return { lines, result, error: null };
    } catch (error) {
      return { lines, result: null, error };
    }
  } finally {
    console.log = original;
  }
}

function writeProject(dir, config, fileName = 'autoqa.config.mjs') {
  fs.mkdirSync(dir, { recursive: true });
  const journeys = path.join(dir, 'journeys.md');
  const byDesign = path.join(dir, 'by-design.md');
  if (!fs.existsSync(journeys)) fs.writeFileSync(journeys, '# journeys\n');
  if (!fs.existsSync(byDesign)) fs.writeFileSync(byDesign, '# by design\n');
  const configPath = path.join(dir, fileName);
  fs.writeFileSync(configPath, `export default ${JSON.stringify(config, null, 2)};\n`);
  return configPath;
}

function baseConfig(dir, ports, patch = {}) {
  const config = {
    name: 'demo',
    workDir: path.join(dir, 'work'),
    target: {
      backend: {
        url: 'http://127.0.0.1:9',
        health: '/healthz',
        cmd: 'echo backend',
      },
      frontend: {
        mode: 'proxy',
        url: 'http://127.0.0.1:9',
        health: '/',
        cmd: 'echo frontend',
      },
    },
    proxy: {
      controlPort: ports.control,
      driverBasePort: ports.driver,
    },
    slots: [{ id: 'user-primary', port: ports.slot }],
    docs: {
      journeys: path.join(dir, 'journeys.md'),
      byDesign: path.join(dir, 'by-design.md'),
    },
  };
  if (patch.target) config.target = { ...config.target, ...patch.target };
  if (patch.proxy) config.proxy = { ...config.proxy, ...patch.proxy };
  if (patch.docs) config.docs = { ...config.docs, ...patch.docs };
  if (patch.slots) config.slots = patch.slots;
  if (patch.seed !== undefined) config.seed = patch.seed;
  if (patch.omitDocs) delete config.docs;
  return config;
}

function doctorOptions(extra = {}) {
  return {
    nodeVersion: '22.24.0',
    launchChromium: async () => ({ async close() {} }),
    probeTimeoutMs: 500,
    ...extra,
  };
}

test('satisfiesNodeVersion honors the package engines range', () => {
  const range = readRequiredNodeRange();
  assert.equal(range, '>=22.0.0');
  assert.equal(satisfiesNodeVersion('22.0.0', range), true);
  assert.equal(satisfiesNodeVersion('v22.24.0', range), true);
  assert.equal(satisfiesNodeVersion(process.versions.node, range), true);
  assert.equal(satisfiesNodeVersion('21.9.9', range), false);
  assert.equal(satisfiesNodeVersion('18.20.0', range), false);
  assert.equal(satisfiesNodeVersion('22.24.0', 'not-a-range'), null);
});

test('probePortFree reports a listening port as in use and a closed port as free', async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const busy = await probePortFree(port);
    assert.equal(busy.free, false);
    assert.equal(busy.error, 'EADDRINUSE');
  } finally {
    await closeServer(server);
  }
  const free = await probePortFree(port);
  assert.equal(free.free, true);
});

test('playwright check names npx playwright install --with-deps chromium when launch fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-doctor-'));
  try {
    const [control, slot, driver] = await reservePorts(3);
    const configPath = writeProject(dir, baseConfig(dir, { control, slot, driver }));
    const failures = [
      new Error("browserType.launch: Executable doesn't exist at /ms-playwright/chromium/chrome"),
      new Error('Host system is missing dependencies to run browsers.\nPlease install them with the following command:'),
    ];
    for (const error of failures) {
      const report = await runDoctor({
        ...doctorOptions({
          launchChromium: async () => {
            throw error;
          },
        }),
        configPath,
      });
      const playwright = statusOf(report, 'playwright');
      assert.equal(playwright.status, 'fail');
      assert.equal(report.ok, false);
      const text = formatDoctorReport(report);
      assert.match(text, /npx playwright install --with-deps chromium/);
      assert.equal(text.includes(PLAYWRIGHT_INSTALL_COMMAND), true);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor passes when node, chromium, ports, config, servers, and docs are ready', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-doctor-'));
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/healthz')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('missing');
  });
  try {
    const origin = await listen(server);
    const [control, slot, driver] = await reservePorts(3);
    const config = baseConfig(dir, { control, slot, driver }, {
      target: {
        backend: { url: origin, health: '/healthz' },
        frontend: { mode: 'proxy', url: origin, health: '/' },
      },
    });
    const configPath = writeProject(dir, config);
    const report = await runDoctor({ ...doctorOptions(), configPath });
    assert.equal(report.ok, true, formatDoctorReport(report));
    assert.equal(statusOf(report, 'node').status, 'pass');
    assert.equal(statusOf(report, 'playwright').status, 'pass');
    assert.match(statusOf(report, 'ports').detail, /control \d+, slots \d+, drivers \d+ are free/);
    assert.equal(statusOf(report, 'backend').status, 'pass');
    assert.match(statusOf(report, 'backend').detail, /reachable at/);
    assert.equal(statusOf(report, 'frontend').status, 'pass');
    assert.match(statusOf(report, 'frontend').detail, /\(404\)/);
    assert.match(statusOf(report, 'docs').detail, /journeys\.md/);
    assert.match(formatDoctorReport(report), /\[autoqa\] all checks passed/);
  } finally {
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor fails closed ports, duplicate assignments, old node, and missing docs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-doctor-'));
  const holder = net.createServer();
  try {
    await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
    const busy = holder.address().port;
    const [control, driver] = await reservePorts(2);
    const configPath = writeProject(
      dir,
      baseConfig(dir, { control, slot: busy, driver }, { omitDocs: true }),
    );
    fs.rmSync(path.join(dir, '.autoqa'), { recursive: true, force: true });
    const report = await runDoctor({
      ...doctorOptions({ nodeVersion: '20.11.0' }),
      configPath,
    });
    assert.equal(report.ok, false);
    assert.match(statusOf(report, 'node').detail, /does not satisfy >=22\.0\.0/);
    assert.match(statusOf(report, 'ports').detail, new RegExp(`port ${busy} \\(slot:user-primary\\) is in use \\(EADDRINUSE\\)`));
    assert.match(statusOf(report, 'docs').detail, /journeys\.md/);
    assert.match(statusOf(report, 'docs').detail, /by-design\.md/);
    const text = formatDoctorReport(report);
    assert.match(text, /\[autoqa\] \d+ check\(s\) failed/);

    const dupPath = writeProject(
      dir,
      baseConfig(dir, { control: 43111, slot: 43111, driver: 43111 }),
      'dup.config.mjs',
    );
    const dup = await runDoctor({ ...doctorOptions(), configPath: dupPath });
    assert.match(statusOf(dup, 'ports').detail, /port 43111 is assigned to control, slot:user-primary, driver:user-primary/);
    assert.equal(dup.ok, false);
  } finally {
    await closeServer(holder);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('attach-mode servers must be reachable; spawned and static targets may be down', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-doctor-'));
  const server = http.createServer((req, res) => {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('boom');
  });
  try {
    const origin = await listen(server);
    const [control, slot, driver, closed] = await reservePorts(4);
    const ports = { control, slot, driver };
    const unhealthyPath = writeProject(
      dir,
      baseConfig(dir, ports, {
        target: {
          backend: { url: origin, health: '/healthz' },
          frontend: { mode: 'proxy', url: `http://127.0.0.1:${closed}`, health: '/' },
        },
      }),
      'unhealthy.config.mjs',
    );
    const unhealthy = await runDoctor({ ...doctorOptions(), configPath: unhealthyPath });
    assert.match(statusOf(unhealthy, 'backend').detail, /HTTP 500/);
    assert.equal(statusOf(unhealthy, 'backend').status, 'fail');
    assert.match(statusOf(unhealthy, 'frontend').detail, /unreachable/);
    assert.equal(statusOf(unhealthy, 'frontend').status, 'fail');

    const spawnedPath = writeProject(
      dir,
      baseConfig(dir, ports, {
        target: {
          backend: { url: `http://127.0.0.1:${closed}`, health: '/healthz', cmd: 'npm run dev:api' },
          frontend: { mode: 'proxy', url: `http://127.0.0.1:${closed}`, health: '/', cmd: 'npm run dev' },
        },
      }),
      'spawned.config.mjs',
    );
    const spawned = await runDoctor({ ...doctorOptions(), configPath: spawnedPath });
    assert.equal(statusOf(spawned, 'backend').status, 'pass');
    assert.match(statusOf(spawned, 'backend').detail, /start will launch: npm run dev:api/);
    assert.equal(statusOf(spawned, 'frontend').status, 'pass');
    assert.match(statusOf(spawned, 'frontend').detail, /start will launch: npm run dev/);

    const dist = path.join(dir, 'dist');
    fs.mkdirSync(dist, { recursive: true });
    const missingStatic = writeProject(
      dir,
      baseConfig(dir, ports, {
        target: {
          backend: { url: origin, health: '/healthz', cmd: 'npm run dev:api' },
          frontend: { mode: 'static', dir: dist },
        },
      }),
      'missing-static.config.mjs',
    );
    const missing = await runDoctor({ ...doctorOptions(), configPath: missingStatic });
    assert.match(statusOf(missing, 'frontend').detail, /index\.html not found/);
    assert.equal(statusOf(missing, 'frontend').status, 'fail');

    const buildable = writeProject(
      dir,
      baseConfig(dir, ports, {
        target: {
          backend: { url: origin, health: '/healthz', cmd: 'npm run dev:api' },
          frontend: { mode: 'static', dir: dist, buildCmd: 'npm run build' },
        },
      }),
      'buildable.config.mjs',
    );
    const builtLater = await runDoctor({ ...doctorOptions(), configPath: buildable });
    assert.equal(statusOf(builtLater, 'frontend').status, 'pass');
    assert.match(statusOf(builtLater, 'frontend').detail, /start will run: npm run build/);

    fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html>');
    const present = await runDoctor({ ...doctorOptions(), configPath: buildable });
    assert.match(statusOf(present, 'frontend').detail, /index\.html found/);
  } finally {
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid config fails the run; a missing seed still checks docs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-doctor-'));
  try {
    const missingPath = path.join(dir, 'no-such-config.mjs');
    const missing = await runDoctor({ ...doctorOptions(), configPath: missingPath });
    assert.equal(missing.ok, false);
    assert.match(statusOf(missing, 'config').detail, /Config file not found/);
    assert.equal(statusOf(missing, 'ports').status, 'skip');
    assert.equal(statusOf(missing, 'backend').status, 'skip');
    assert.equal(statusOf(missing, 'docs').status, 'skip');

    const brokenPath = path.join(dir, 'broken.mjs');
    fs.writeFileSync(brokenPath, 'export default {\n');
    const broken = await runDoctor({ ...doctorOptions(), configPath: brokenPath });
    assert.equal(statusOf(broken, 'config').status, 'fail');
    assert.equal(broken.ok, false);

    const [control, slot, driver] = await reservePorts(3);
    const rubric = path.join(dir, 'brand-rubric.md');
    const seeded = baseConfig(dir, { control, slot, driver }, {
      seed: './missing-seed.mjs',
      docs: {
        journeys: path.join(dir, 'journeys.md'),
        byDesign: path.join(dir, 'by-design.md'),
        brandRubric: rubric,
      },
    });
    const configPath = writeProject(dir, seeded);
    const report = await runDoctor({ ...doctorOptions(), configPath });
    assert.match(statusOf(report, 'config').detail, /seed module not found/);
    assert.equal(statusOf(report, 'docs').status, 'fail');
    assert.match(statusOf(report, 'docs').detail, /brand-rubric\.md/);
    assert.equal(statusOf(report, 'ports').status, 'pass');
    assert.equal(report.ok, false);

    fs.writeFileSync(rubric, '# brand\n');
    fs.writeFileSync(path.join(dir, 'missing-seed.mjs'), 'export default async function seed() {}\n');
    const fixed = await runDoctor({ ...doctorOptions(), configPath });
    assert.equal(statusOf(fixed, 'config').status, 'pass');
    assert.equal(statusOf(fixed, 'docs').status, 'pass');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--no-browsers skips the chromium launch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-doctor-'));
  try {
    const [control, slot, driver] = await reservePorts(3);
    const configPath = writeProject(dir, baseConfig(dir, { control, slot, driver }));
    let launched = false;
    const report = await runDoctor({
      ...doctorOptions({
        launchChromium: async () => {
          launched = true;
          throw new Error('should not launch');
        },
      }),
      configPath,
      withBrowsers: false,
    });
    assert.equal(launched, false);
    assert.equal(statusOf(report, 'playwright').status, 'skip');
    assert.equal(report.ok, true, formatDoctorReport(report));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('start runs doctor and stops before creating a run when a check fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-doctor-'));
  try {
    const [control, slot, driver] = await reservePorts(3);
    const configPath = writeProject(dir, baseConfig(dir, { control, slot, driver }));
    let launched = false;
    const failed = await capture(() =>
      cmdStart([`--config`, configPath], {
        launchChromium: async () => {
          launched = true;
          throw new Error("Executable doesn't exist");
        },
        nodeVersion: '22.24.0',
        probeTimeoutMs: 500,
      }),
    );
    assert.equal(launched, true);
    assert.match(failed.error.message, /preflight checks failed/);
    assert.match(failed.lines.join('\n'), /npx playwright install --with-deps chromium/);
    assert.equal(fs.existsSync(path.join(dir, 'work')), false);

    let skippedLaunch = false;
    const missing = path.join(dir, 'missing.config.mjs');
    const skipped = await capture(() =>
      cmdStart(['--config', missing, '--no-browsers'], {
        launchChromium: async () => {
          skippedLaunch = true;
          return { async close() {} };
        },
      }),
    );
    assert.equal(skippedLaunch, false);
    assert.match(skipped.error.message, /preflight checks failed/);
    assert.match(skipped.lines.join('\n'), /\[autoqa\] doctor/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('example basic-web config and docs pass doctor structural checks', async () => {
  const report = await runDoctor({
    ...doctorOptions(),
    configPath: path.join(root, 'examples/basic-web/autoqa.config.mjs'),
  });
  assert.equal(statusOf(report, 'config').status, 'pass');
  assert.equal(statusOf(report, 'docs').status, 'pass');
  assert.notEqual(statusOf(report, 'ports').status, 'skip');
  if (statusOf(report, 'ports').status === 'pass') {
    assert.match(statusOf(report, 'ports').detail, /control 8100, slots 8101, 8102, 8199, drivers 9701-9703 are free/);
  }
});

test('doctor CLI exits non-zero when a check fails', () => {
  const missing = path.join(os.tmpdir(), `autoqa-missing-${process.pid}.mjs`);
  const result = spawnSync(process.execPath, [cli, 'doctor', '--config', missing], {
    cwd: root,
    encoding: 'utf8',
    timeout: 40_000,
  });
  assert.equal(result.status, 1);
  assert.match(`${result.stdout}`, /\[autoqa\] doctor/);
  assert.match(`${result.stdout}`, /check\(s\) failed/);
});

test('start CLI runs doctor and exits non-zero when preflight fails', () => {
  const missing = path.join(os.tmpdir(), `autoqa-missing-start-${process.pid}.mjs`);
  const result = spawnSync(process.execPath, [cli, 'start', '--config', missing, '--no-browsers'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.status, 1);
  assert.match(`${result.stdout}`, /\[autoqa\] doctor/);
  assert.match(`${result.stderr}`, /preflight checks failed/);
});

test('help lists doctor', () => {
  const result = spawnSync(process.execPath, [cli, 'help'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /doctor \[--config <path>\]/);
});

test('default chromium probe launches or names the install command', { timeout: 40_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-doctor-'));
  try {
    const missing = path.join(dir, 'missing.mjs');
    const report = await runDoctor({ configPath: missing, nodeVersion: '22.24.0' });
    const playwright = statusOf(report, 'playwright');
    if (playwright.status === 'pass') {
      assert.match(playwright.detail, /Chromium launched successfully/);
    } else {
      assert.equal(playwright.status, 'fail');
      const text = formatDoctorReport(report);
      assert.match(text, /npx playwright install --with-deps chromium/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
