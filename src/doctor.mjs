/**
 * `ptal doctor` preflight.
 *
 * Checks Node.js, a real Playwright Chromium launch (browser binary and host
 * libraries), free control/slot/driver ports, config, backend and frontend
 * reachability, and docs files. `start` runs the same checks before booting a
 * new run. Targets that `start` itself will spawn (backend/frontend `cmd`, or a
 * static `buildCmd`) may be down; attach-mode URLs must already respond.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { DEFAULT_CONFIG_FILE, docsPath, loadConfig, resolveSlots } from './config.mjs';
import { getArg } from './utils.mjs';

export const PLAYWRIGHT_INSTALL_COMMAND = 'npx playwright install --with-deps chromium';

const CHECK_NAMES = ['node', 'playwright', 'config', 'ports', 'backend', 'frontend', 'docs'];

function firstLine(value) {
  const line = String(value ?? '')
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean);
  return line || 'unknown error';
}

function check(name, status, detail) {
  return { name, status, detail };
}

function skipBecauseConfig(name) {
  return check(name, 'skip', 'skipped because config is invalid');
}

function parseVersion(input) {
  const match = String(input ?? '').trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)];
}

function compareVersion(left, right) {
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

/**
 * @returns {true | false | null} null when `range` is not a supported engines.node expression
 */
export function satisfiesNodeVersion(version, range) {
  const match = String(range ?? '').trim().match(/^(>=|>|<=|<|=|\^|~)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
  if (!match) return null;
  const have = parseVersion(version);
  if (!have) return false;
  const op = match[1] || '=';
  const want = [Number(match[2]), Number(match[3] || 0), Number(match[4] || 0)];
  const cmp = compareVersion(have, want);
  switch (op) {
    case '>=':
      return cmp >= 0;
    case '>':
      return cmp > 0;
    case '<=':
      return cmp <= 0;
    case '<':
      return cmp < 0;
    case '=':
      return cmp === 0;
    case '^':
      return have[0] === want[0] && cmp >= 0;
    case '~':
      return have[0] === want[0] && have[1] === want[1] && cmp >= 0;
    default:
      return null;
  }
}

export function readRequiredNodeRange() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return pkg.engines?.node || '>=22.0.0';
  } catch {
    return '>=22.0.0';
  }
}

function checkNodeVersion(version = process.versions.node, range = readRequiredNodeRange()) {
  const display = String(version).replace(/^v/, '');
  const result = satisfiesNodeVersion(version, range);
  if (result === null) {
    return check('node', 'fail', `unsupported engines.node range "${range}"`);
  }
  if (!result) {
    return check('node', 'fail', `Node.js v${display} does not satisfy ${range}`);
  }
  return check('node', 'pass', `Node.js v${display} satisfies ${range}`);
}

async function defaultLaunchChromium() {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch (err) {
    throw new Error(`could not load the playwright package (${firstLine(err?.message || err)})`);
  }
  if (typeof playwright.chromium?.launch !== 'function') {
    throw new Error('playwright did not export chromium.launch');
  }
  return playwright.chromium.launch({ headless: true, timeout: 20_000 });
}

async function checkPlaywright(launchChromium) {
  let browser;
  try {
    browser = await launchChromium();
    if (!browser || typeof browser.close !== 'function') {
      throw new Error('test launch did not return a browser');
    }
    await browser.close();
    browser = null;
    return check('playwright', 'pass', 'Chromium launched successfully');
  } catch (err) {
    const reason = firstLine(err?.message || err);
    return check(
      'playwright',
      'fail',
      `Chromium is not ready (${reason}).\nInstall the browser and system libraries: ${PLAYWRIGHT_INSTALL_COMMAND}`,
    );
  } finally {
    if (browser && typeof browser.close === 'function') {
      try {
        await browser.close();
      } catch {
        // Launch or close already failed; the check detail reports that.
      }
    }
  }
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function hasCommand(cmd) {
  return typeof cmd === 'string' && cmd.trim() !== '';
}

function targetKindOf(config) {
  return config?.target?.kind || 'web';
}

function needsSlotPorts(config) {
  const kind = targetKindOf(config);
  if (kind === 'cli') return Boolean(config.target?.upstreamProxy);
  return config.target?.mode !== 'direct';
}

function needsDriverPorts(config) {
  return targetKindOf(config) === 'web';
}

function validateStructure(config, slots) {
  const problems = [];
  const kind = targetKindOf(config);
  const slotPortsNeeded = needsSlotPorts(config);
  const driverPortsNeeded = needsDriverPorts(config);

  if (!Array.isArray(slots) || slots.length === 0) {
    problems.push('at least one slot is required');
  } else {
    const ids = new Set();
    for (const slot of slots) {
      if (!slot || typeof slot !== 'object' || typeof slot.id !== 'string' || !slot.id.trim()) {
        problems.push('every slot needs a non-empty id');
        continue;
      }
      if (ids.has(slot.id)) problems.push(`duplicate slot id "${slot.id}"`);
      ids.add(slot.id);
      if (!slotPortsNeeded) continue;
      const port = Number(slot.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        problems.push(`slot "${slot.id}" has invalid port ${slot.port}`);
      }
    }
  }

  const portFields = [['control', config.proxy.controlPort]];
  if (driverPortsNeeded) portFields.push(['driver base', config.proxy.driverBasePort]);
  for (const [label, port] of portFields) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      problems.push(`${label} port ${port} is invalid`);
    }
  }

  if (driverPortsNeeded && Array.isArray(slots) && slots.length > 0 && Number.isInteger(config.proxy.driverBasePort)) {
    const lastDriver = config.proxy.driverBasePort + slots.length - 1;
    if (lastDriver > 65535) {
      problems.push(
        `driver ports exceed 65535 (base ${config.proxy.driverBasePort}, ${slots.length} slots)`,
      );
    }
  }

  if (kind === 'cli') {
    if (config.target.backend && !isHttpUrl(config.target.backend.url)) {
      problems.push(`backend url is invalid: ${config.target.backend?.url}`);
    }
    if (config.target.binDir && !hasCommand(config.target.buildCmd) && !fs.existsSync(config.target.binDir)) {
      problems.push(`cli binDir not found at ${config.target.binDir}`);
    }
    return problems;
  }

  if (config.target?.mode === 'direct') {
    if (!isHttpUrl(config.target.url)) problems.push(`target.url is invalid: ${config.target?.url}`);
    return problems;
  }

  const backend = config.target.backend;
  if (kind === 'api') {
    if (!backend) {
      problems.push('api target requires target.backend (or target.url for direct mode)');
    } else if (!isHttpUrl(backend.url)) {
      problems.push(`backend url is invalid: ${backend?.url}`);
    }
    return problems;
  }

  if (backend && !isHttpUrl(backend.url)) {
    problems.push(`backend url is invalid: ${backend?.url}`);
  }

  const frontend = config.target.frontend;
  if (frontend?.mode === 'static') {
    if (!frontend.dir) problems.push('static frontend dir is required');
  } else if (frontend?.mode === 'proxy') {
    if (!isHttpUrl(frontend.url)) problems.push(`frontend url is invalid: ${frontend?.url}`);
  } else {
    problems.push(`unsupported frontend mode "${frontend?.mode}"`);
  }

  return problems;
}

function validateSeed(config) {
  if (config.seed == null) return [];
  if (typeof config.seed === 'function') return [];
  if (typeof config.seed !== 'string') return ['config.seed must be a function or module path'];
  const seedPath = path.resolve(config.baseDir, config.seed);
  if (!isFile(seedPath)) return [`seed module not found at ${seedPath}`];
  return [];
}

function portBindings(config, slots) {
  const slotPortsNeeded = needsSlotPorts(config);
  const driverPortsNeeded = needsDriverPorts(config);
  const bindings = [{ port: config.proxy.controlPort, label: 'control' }];
  slots.forEach((slot, index) => {
    if (slotPortsNeeded) bindings.push({ port: Number(slot.port), label: `slot:${slot.id}` });
    if (driverPortsNeeded) {
      bindings.push({
        port: config.proxy.driverBasePort + index,
        label: `driver:${slot.id}`,
      });
    }
  });
  return bindings;
}

function duplicatePorts(bindings) {
  const labelsByPort = new Map();
  for (const binding of bindings) {
    const labels = labelsByPort.get(binding.port) ?? [];
    labels.push(binding.label);
    labelsByPort.set(binding.port, labels);
  }
  return [...labelsByPort.entries()]
    .filter(([, labels]) => labels.length > 1)
    .map(([port, labels]) => ({ port, labels }));
}

export function probePortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      done({ free: false, error: 'invalid port' });
      return;
    }

    const server = net.createServer();
    server.once('error', (err) => done({ free: false, error: err.code || err.message }));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => done({ free: true }));
    });
  });
}

async function checkPorts(config, slots, probePort) {
  const bindings = portBindings(config, slots);
  const duplicates = duplicatePorts(bindings);
  if (duplicates.length > 0) {
    const detail = duplicates
      .map((entry) => `port ${entry.port} is assigned to ${entry.labels.join(', ')}`)
      .join('; ');
    return check('ports', 'fail', detail);
  }

  const probed = await Promise.all(
    bindings.map(async (binding) => {
      try {
        const result = await probePort(binding.port);
        return { ...binding, free: Boolean(result?.free), error: result?.error || '' };
      } catch (err) {
        return { ...binding, free: false, error: firstLine(err?.message || err) };
      }
    }),
  );
  const busy = probed.filter((binding) => !binding.free);
  if (busy.length > 0) {
    const detail = busy
      .map((binding) => `port ${binding.port} (${binding.label}) is in use${binding.error ? ` (${binding.error})` : ''}`)
      .join('; ');
    return check('ports', 'fail', detail);
  }

  const parts = [`control ${config.proxy.controlPort}`];
  if (needsSlotPorts(config)) {
    parts.push(`slots ${slots.map((slot) => slot.port).join(', ')}`);
  }
  if (needsDriverPorts(config)) {
    const driverStart = config.proxy.driverBasePort;
    const driverEnd = driverStart + slots.length - 1;
    const drivers = slots.length === 1 ? String(driverStart) : `${driverStart}-${driverEnd}`;
    parts.push(`drivers ${drivers}`);
  }
  return check('ports', 'pass', `${parts.join(', ')} are free`);
}

function joinHealth(base, healthPath) {
  const health = healthPath ?? '';
  if (/^https?:\/\//i.test(health)) return health;
  const root = String(base || '').replace(/\/+$/, '');
  if (!health) return root;
  return `${root}${health.startsWith('/') ? health : `/${health}`}`;
}

async function probeHttp(url, { timeoutMs, acceptAnyStatus, fetchImpl }) {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    try {
      await response.body?.cancel?.();
    } catch {
      // Ignore body cancellation failures; status is what the check needs.
    }
    if (acceptAnyStatus || response.ok) {
      return { reachable: true, status: response.status };
    }
    return { reachable: false, status: response.status, error: `HTTP ${response.status}` };
  } catch (err) {
    const reason = err?.cause?.code || err?.cause?.message || err?.message || err;
    return { reachable: false, error: firstLine(reason) };
  }
}

async function checkBackend(config, options) {
  const backend = config.target.backend;
  if (!backend) {
    if (targetKindOf(config) === 'cli') {
      return check('backend', 'skip', 'skipped (not configured for cli target)');
    }
    return check('backend', 'pass', 'not configured');
  }

  const url = joinHealth(backend.url, backend.health);
  const probe = await probeHttp(url, { ...options, acceptAnyStatus: false });
  if (probe.reachable) {
    return check('backend', 'pass', `reachable at ${url} (${probe.status})`);
  }
  if (hasCommand(backend.cmd)) {
    return check('backend', 'pass', `not reachable yet at ${url}; start will launch: ${backend.cmd}`);
  }
  return check('backend', 'fail', `unreachable at ${url}${probe.error ? ` (${probe.error})` : ''}`);
}

async function checkFrontend(config, options) {
  const kind = targetKindOf(config);
  if (kind === 'cli') {
    return check('frontend', 'skip', 'skipped (not used for cli target)');
  }
  if (kind === 'api') {
    if (config.target?.mode === 'direct') {
      const url = config.target.url;
      const probe = await probeHttp(url, { ...options, acceptAnyStatus: true });
      if (probe.reachable) {
        return check('frontend', 'pass', `direct api target reachable at ${url} (${probe.status})`);
      }
      return check('frontend', 'fail', `direct api target unreachable at ${url}${probe.error ? ` (${probe.error})` : ''}`);
    }
    return check('frontend', 'skip', 'skipped (not used for api target)');
  }

  if (config.target?.mode === 'direct') {
    const url = config.target.url;
    const probe = await probeHttp(url, { ...options, acceptAnyStatus: true });
    if (probe.reachable) {
      return check('frontend', 'pass', `direct target reachable at ${url} (${probe.status})`);
    }
    return check('frontend', 'fail', `direct target unreachable at ${url}${probe.error ? ` (${probe.error})` : ''}`);
  }

  const frontend = config.target.frontend;
  if (frontend.mode === 'static') {
    const indexHtml = path.join(frontend.dir, 'index.html');
    if (isFile(indexHtml)) {
      return check('frontend', 'pass', `static index.html found at ${indexHtml}`);
    }
    if (hasCommand(frontend.buildCmd)) {
      return check(
        'frontend',
        'pass',
        `index.html not built yet at ${indexHtml}; start will run: ${frontend.buildCmd}`,
      );
    }
    return check('frontend', 'fail', `static frontend index.html not found at ${indexHtml}`);
  }

  const url = joinHealth(frontend.url, frontend.health);
  const probe = await probeHttp(url, { ...options, acceptAnyStatus: true });
  if (probe.reachable) {
    return check('frontend', 'pass', `reachable at ${url} (${probe.status})`);
  }
  if (hasCommand(frontend.cmd)) {
    return check('frontend', 'pass', `not reachable yet at ${url}; start will launch: ${frontend.cmd}`);
  }
  return check('frontend', 'fail', `unreachable at ${url}${probe.error ? ` (${probe.error})` : ''}`);
}

function requiredDocs(config) {
  const docs = [];
  const defaults = {
    journeys: docsPath(config.baseDir, 'journeys.md'),
    byDesign: docsPath(config.baseDir, 'by-design.md'),
  };
  for (const key of ['journeys', 'byDesign', 'brandRubric']) {
    const configured = config.docs?.[key];
    if (configured) docs.push({ key, file: configured });
    else if (defaults[key]) docs.push({ key, file: defaults[key] });
  }
  return docs;
}

function checkDocs(config) {
  const docs = requiredDocs(config);
  const missing = docs.filter((doc) => !isFile(doc.file));
  if (missing.length > 0) {
    return check('docs', 'fail', `missing ${missing.map((doc) => doc.file).join(', ')}`);
  }
  return check('docs', 'pass', `found ${docs.map((doc) => path.basename(doc.file)).join(', ')}`);
}

function resolvedConfigPath(configPath, cwd) {
  return configPath ? path.resolve(cwd, configPath) : path.resolve(cwd, DEFAULT_CONFIG_FILE);
}

async function loadAndValidate(configPath, cwd) {
  const resolved = resolvedConfigPath(configPath, cwd);
  try {
    const config = await loadConfig(configPath, cwd);
    const slots = await resolveSlots(config);
    const structure = validateStructure(config, slots);
    const seed = validateSeed(config);
    const problems = [...structure, ...seed];
    if (problems.length > 0) {
      // Structural problems make port and reachability checks meaningless.
      // A missing seed module is still a config failure, but the rest can run.
      return {
        config: structure.length > 0 ? null : config,
        slots: structure.length > 0 ? null : slots,
        check: check('config', 'fail', problems.join('; ')),
      };
    }
    const slotLabel = `${slots.length} slot${slots.length === 1 ? '' : 's'}`;
    return {
      config,
      slots,
      check: check('config', 'pass', `valid (${resolved}, ${slotLabel})`),
    };
  } catch (err) {
    return { config: null, slots: null, check: check('config', 'fail', err.message) };
  }
}

function finishReport(checks, config, slots) {
  const ordered = CHECK_NAMES.map((name) => checks.find((item) => item.name === name)).filter(Boolean);
  return {
    ok: ordered.every((item) => item.status !== 'fail'),
    checks: ordered,
    config,
    slots,
  };
}

/**
 * Run every preflight check.
 *
 * `withBrowsers: false` skips the Chromium launch (`start --no-browsers`).
 * `launchChromium`, `probePort`, and `fetchImpl` are injection points for tests.
 */
export async function runDoctor(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const withBrowsers = options.withBrowsers !== false;
  const launchChromium = options.launchChromium ?? defaultLaunchChromium;
  const probePort = options.probePort ?? probePortFree;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const probeTimeoutMs = options.probeTimeoutMs ?? 2000;
  const httpOptions = { timeoutMs: probeTimeoutMs, fetchImpl };

  const [nodeCheck, loaded] = await Promise.all([
    Promise.resolve(checkNodeVersion(options.nodeVersion, options.nodeRange)),
    options.config
      ? Promise.resolve({
          config: options.config,
          slots: Array.isArray(options.slots) ? options.slots : [],
          check: check('config', 'pass', `inline (--url ${options.config.target?.url || ''}, ${(options.slots || []).length} slot(s))`),
        })
      : loadAndValidate(options.configPath, cwd),
  ]);

  const kind = loaded.config ? targetKindOf(loaded.config) : 'web';
  const playwrightCheck = !withBrowsers
    ? check('playwright', 'skip', 'skipped (--no-browsers)')
    : kind !== 'web'
      ? check('playwright', 'skip', `skipped (not required for ${kind} target)`)
      : await checkPlaywright(launchChromium);

  if (!loaded.config) {
    return finishReport(
      [
        nodeCheck,
        playwrightCheck,
        loaded.check,
        skipBecauseConfig('ports'),
        skipBecauseConfig('backend'),
        skipBecauseConfig('frontend'),
        skipBecauseConfig('docs'),
      ],
      null,
      null,
    );
  }

  const [portsCheck, backendCheck, frontendCheck] = await Promise.all([
    checkPorts(loaded.config, loaded.slots, probePort),
    checkBackend(loaded.config, httpOptions),
    checkFrontend(loaded.config, httpOptions),
  ]);

  return finishReport(
    [nodeCheck, playwrightCheck, loaded.check, portsCheck, backendCheck, frontendCheck, checkDocs(loaded.config)],
    loaded.config,
    loaded.slots,
  );
}

export function formatDoctorReport(report) {
  const lines = ['[ptal] doctor'];
  for (const item of report.checks) {
    const label = item.status === 'pass' ? 'ok' : item.status === 'skip' ? 'skip' : 'fail';
    const prefix = `  ${label.padEnd(4)} ${item.name.padEnd(11)} `;
    const detailLines = String(item.detail).split('\n');
    lines.push(
      detailLines
        .map((line, index) => (index === 0 ? `${prefix}${line}` : `${' '.repeat(prefix.length)}${line}`))
        .join('\n'),
    );
  }
  if (report.ok) {
    lines.push('[ptal] all checks passed');
  } else {
    const failed = report.checks.filter((item) => item.status === 'fail').length;
    lines.push(`[ptal] ${failed} check(s) failed`);
  }
  return lines.join('\n');
}

export async function cmdDoctor(args = []) {
  const configPath = getArg(args, '--config', '') || undefined;
  const report = await runDoctor({ configPath });
  console.log(formatDoctorReport(report));
  return report;
}
