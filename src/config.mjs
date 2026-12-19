import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { normalizeBudget } from './budget.mjs';
import { getArg } from './utils.mjs';

/** Product name. Expands to "Please Take Agentic Look". */
export const BRAND_NAME = 'PTAL';
export const BRAND_EXPANSION = 'Please Take Agentic Look';
export const CLI_NAME = 'ptal';

export const DEFAULT_CONFIG_FILE = 'ptal.config.mjs';
export const DOCS_DIR = '.ptal';
export const CONTROL_API_PREFIX = '/_ptal';
export const VALID_TARGET_KINDS = new Set(['web', 'api', 'cli']);

/** Resolve the project config path (defaults to `ptal.config.mjs` under `cwd`). */
export function resolveConfigPath(configPath, cwd = process.cwd()) {
  return configPath ? path.resolve(cwd, configPath) : path.resolve(cwd, DEFAULT_CONFIG_FILE);
}

/** Return the resolved config path when explicitly provided or present on disk, else `null`. */
export function resolveOptionalConfigPath(configPath, cwd = process.cwd()) {
  if (configPath) return path.resolve(cwd, configPath);
  const preferred = path.resolve(cwd, DEFAULT_CONFIG_FILE);
  return fs.existsSync(preferred) ? preferred : null;
}

/** Return the `.ptal/` directory under `baseDir`. */
export function resolveDocsDir(baseDir) {
  return path.join(path.resolve(baseDir), DOCS_DIR);
}

/** Join under `.ptal/`. */
export function docsPath(baseDir, ...parts) {
  return path.join(resolveDocsDir(baseDir), ...parts);
}

/** True when a path is under the PTAL control API prefix. */
export function isControlApiPath(urlPath, suffix) {
  const clean = suffix.startsWith('/') ? suffix : `/${suffix}`;
  return urlPath === `${CONTROL_API_PREFIX}${clean}`;
}

export const DEFAULT_SLOTS = [
  {
    id: 'user-primary',
    port: 8101,
    email: 'user1@ptal.local',
    role: 'standard',
    seeded: false,
    faultInjected: false,
    journey: 'Primary end-to-end happy path and edge-case exploration.',
  },
  {
    id: 'chaos-network',
    port: 8199,
    email: 'chaos@ptal.local',
    role: 'standard',
    seeded: false,
    faultInjected: true,
    journey: 'Multi-phase network fault resilience (flaky -> write-500 -> offline -> off).',
  },
];

export const DEFAULT_PROXY_CONFIG = {
  apiPrefixes: ['/api/', '/v1/'],
  healthPaths: ['/healthz', '/health'],
  authPaths: ['/api/auth', '/v1/auth'],
  writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
  rewriteOriginPrefixes: [],
  bootstrapStorage: {},
  errorEnvelope: (status, code, message) => ({ error: { code, message } }),
};

export const DEFAULT_DRIVER_CONFIG = {
  viewport: 'iphone-15',
  locale: 'en-US',
  colorScheme: 'light',
  autoAuditOnShot: true,
  dedupThreshold: 0.98,
};

/** Shown at start and in the docs. Direct mode mutates whatever host `target.url` names. */
export const DIRECT_MODE_PRODUCTION_WARNING = 'Do not run writes against production.';

const NON_PROD_HOST =
  /(^|\.)(localhost|local|staging|stage|stg|dev|development|test|testing|qa|preview|sandbox)(\.|$)|^127\.0\.0\.1$|^0\.0\.0\.0$/i;

/**
 * Canonical base URL for direct mode. Drops the hash and a trailing slash so
 * `open /path` joins cleanly, including when the deployed app is not at `/`.
 */
export function normalizeDirectUrl(raw) {
  const value = String(raw ?? '').trim();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`target.url is not a valid URL: ${value || raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`target.url must use http or https (got ${parsed.protocol}//)`);
  }
  if (!parsed.hostname) {
    throw new Error(`target.url is missing a host: ${value}`);
  }
  let pathname = parsed.pathname || '/';
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  const base = pathname === '/' ? parsed.origin : `${parsed.origin}${pathname}`;
  return `${base}${parsed.search}`;
}

/** Lines printed by `ptal start` in direct mode. Always includes the production warning. */
export function directModeAdvisory(url) {
  let host = String(url || '');
  try {
    host = new URL(url).hostname;
  } catch {
    // Keep the raw text when the URL is not parseable yet.
  }
  const lines = [
    'Direct mode drives this deployed site with no fault-injection proxy.',
    'Fault-injected slots apply the same presets and fail-next rules in the browser, including cross-origin APIs.',
    'Writes (form submits, deletes, seed hooks, and POST/PUT/PATCH/DELETE) change data on that host when they are not faulted.',
    `${DIRECT_MODE_PRODUCTION_WARNING} Prefer a staging URL and read-only journeys.`,
  ];
  if (!NON_PROD_HOST.test(host)) {
    lines.push(
      `Host "${host}" does not look like staging or local. Confirm it is not production before any write.`,
    );
  }
  return lines;
}

/**
 * Resolve a slot's Playwright `storageState` to an absolute file path.
 * Strings are existing files (relative to the config directory). Objects are
 * written into the run directory so the driver can load them without putting
 * secrets on the command line.
 */
export function materializeStorageState(slot, baseDir, destPath) {
  const raw = slot?.storageState;
  if (raw == null || raw === '') return null;
  const slotId = slot?.id || '(unknown slot)';
  if (typeof raw === 'string') {
    const abs = path.resolve(baseDir, raw);
    if (!fs.existsSync(abs)) {
      throw new Error(`storageState for slot "${slotId}" not found at ${abs}`);
    }
    return abs;
  }
  if (typeof raw === 'object') {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
    return destPath;
  }
  throw new Error(
    `storageState for slot "${slotId}" must be a file path or a Playwright storage state object`,
  );
}

function normalizeCommandHook(raw, baseDir, defaultTimeoutMs = 30_000) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const cmd = raw.trim();
    return cmd ? { cmd, cwd: baseDir, env: {}, timeoutMs: defaultTimeoutMs } : null;
  }
  if (typeof raw === 'object' && typeof raw.cmd === 'string' && raw.cmd.trim()) {
    return {
      cmd: raw.cmd.trim(),
      cwd: raw.cwd ? path.resolve(baseDir, raw.cwd) : baseDir,
      env: raw.env && typeof raw.env === 'object' ? { ...raw.env } : {},
      timeoutMs: Number(raw.timeoutMs) || defaultTimeoutMs,
    };
  }
  return null;
}

function normalizeBackend(rawBackend, baseDir) {
  if (!rawBackend) return null;
  return {
    url: rawBackend.url || 'http://127.0.0.1:18080',
    health: rawBackend.health ?? '/healthz',
    cmd: rawBackend.cmd || '',
    cwd: rawBackend.cwd ? path.resolve(baseDir, rawBackend.cwd) : baseDir,
    env: rawBackend.env || {},
    logFile: rawBackend.logFile || 'server.log',
    readyTimeoutMs: Number(rawBackend.readyTimeoutMs) || 30_000,
  };
}

function normalizeTargetKind(rawKind) {
  if (rawKind == null || rawKind === '') return 'web';
  const kind = String(rawKind).trim().toLowerCase();
  if (!VALID_TARGET_KINDS.has(kind)) {
    throw new Error(`Unsupported target.kind "${rawKind}". Expected one of: web, api, cli`);
  }
  return kind;
}

function normalizeTarget(rawTarget, baseDir) {
  const kind = normalizeTargetKind(rawTarget.kind);
  const directUrl = rawTarget.url;

  if (kind === 'cli') {
    const backend = normalizeBackend(rawTarget.backend, baseDir);
    return {
      kind: 'cli',
      mode: 'cli',
      buildCmd: rawTarget.buildCmd || '',
      buildCwd: rawTarget.buildCwd ? path.resolve(baseDir, rawTarget.buildCwd) : baseDir,
      buildEnv: rawTarget.buildEnv || {},
      binDir: rawTarget.binDir ? path.resolve(baseDir, rawTarget.binDir) : '',
      cwd: rawTarget.cwd ? path.resolve(baseDir, rawTarget.cwd) : baseDir,
      env: rawTarget.env && typeof rawTarget.env === 'object' ? { ...rawTarget.env } : {},
      stubBrowser: rawTarget.stubBrowser !== false,
      upstreamProxy: Boolean(rawTarget.upstreamProxy),
      backend,
      frontend: null,
    };
  }

  if (directUrl != null && directUrl !== '') {
    if (typeof directUrl !== 'string') {
      throw new Error('target.url must be a string');
    }
    if (directUrl.trim()) {
      if (rawTarget.backend || rawTarget.frontend) {
        throw new Error(
          'target.url starts direct mode and cannot be combined with target.backend or target.frontend. Use target.url alone for a deployed site.',
        );
      }
      return {
        kind,
        mode: 'direct',
        url: normalizeDirectUrl(directUrl),
        readyTimeoutMs: Number(rawTarget.readyTimeoutMs) || 20_000,
        backend: null,
        frontend: null,
      };
    }
  }

  const backend = normalizeBackend(rawTarget.backend, baseDir);

  if (kind === 'api') {
    return {
      kind: 'api',
      mode: 'local',
      backend,
      frontend: null,
    };
  }

  const rawFrontend = rawTarget.frontend || { mode: 'proxy', url: 'http://127.0.0.1:3000' };
  const frontend =
    rawFrontend.mode === 'static'
      ? {
          mode: 'static',
          dir: path.resolve(baseDir, rawFrontend.dir || './dist'),
          buildCmd: rawFrontend.buildCmd || '',
          buildCwd: rawFrontend.buildCwd ? path.resolve(baseDir, rawFrontend.buildCwd) : baseDir,
          buildEnv: rawFrontend.buildEnv || {},
        }
      : {
          mode: 'proxy',
          url: rawFrontend.url || 'http://127.0.0.1:3000',
          cmd: rawFrontend.cmd || '',
          cwd: rawFrontend.cwd ? path.resolve(baseDir, rawFrontend.cwd) : baseDir,
          env: rawFrontend.env || {},
          health: rawFrontend.health ?? '/',
          logFile: rawFrontend.logFile || 'frontend.log',
          readyTimeoutMs: Number(rawFrontend.readyTimeoutMs) || 30_000,
        };

  return { kind: 'web', mode: 'local', backend, frontend };
}

function sanitizeName(name) {
  return String(name || 'app')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'app';
}

export function normalizeConfig(raw = {}, baseDir = process.cwd()) {
  const name = raw.name || path.basename(baseDir) || 'app';
  const slug = sanitizeName(name);
  const workDir = raw.workDir
    ? path.resolve(baseDir, raw.workDir)
    : process.env.PTAL_WORK_DIR || path.join(os.tmpdir(), `ptal-${slug}`);

  const target = normalizeTarget(raw.target || {}, baseDir);

  const defaultApiPrefixes = target.kind === 'api' ? ['/'] : DEFAULT_PROXY_CONFIG.apiPrefixes;
  const proxy = {
    controlPort: Number(raw.proxy?.controlPort || process.env.PTAL_CONTROL_PORT || 8100),
    driverBasePort: Number(raw.proxy?.driverBasePort || process.env.PTAL_DRIVER_BASE_PORT || 9701),
    apiPrefixes: Array.isArray(raw.proxy?.apiPrefixes)
      ? raw.proxy.apiPrefixes
      : defaultApiPrefixes,
    healthPaths: Array.isArray(raw.proxy?.healthPaths)
      ? raw.proxy.healthPaths
      : DEFAULT_PROXY_CONFIG.healthPaths,
    authPaths: Array.isArray(raw.proxy?.authPaths)
      ? raw.proxy.authPaths
      : DEFAULT_PROXY_CONFIG.authPaths,
    writeMethods: Array.isArray(raw.proxy?.writeMethods)
      ? raw.proxy.writeMethods.map((m) => String(m).toUpperCase())
      : DEFAULT_PROXY_CONFIG.writeMethods,
    rewriteOriginPrefixes: Array.isArray(raw.proxy?.rewriteOriginPrefixes)
      ? raw.proxy.rewriteOriginPrefixes
      : DEFAULT_PROXY_CONFIG.rewriteOriginPrefixes,
    bootstrapStorage: raw.proxy?.bootstrapStorage ?? DEFAULT_PROXY_CONFIG.bootstrapStorage,
    errorEnvelope:
      typeof raw.proxy?.errorEnvelope === 'function'
        ? raw.proxy.errorEnvelope
        : DEFAULT_PROXY_CONFIG.errorEnvelope,
  };

  const driver = {
    viewport: raw.driver?.viewport || DEFAULT_DRIVER_CONFIG.viewport,
    locale: raw.driver?.locale || DEFAULT_DRIVER_CONFIG.locale,
    colorScheme: raw.driver?.colorScheme || DEFAULT_DRIVER_CONFIG.colorScheme,
    autoAuditOnShot: raw.driver?.autoAuditOnShot ?? DEFAULT_DRIVER_CONFIG.autoAuditOnShot,
    dedupThreshold: Number(raw.driver?.dedupThreshold ?? DEFAULT_DRIVER_CONFIG.dedupThreshold),
  };

  const docs = {
    journeys: raw.docs?.journeys ? path.resolve(baseDir, raw.docs.journeys) : null,
    byDesign: raw.docs?.byDesign ? path.resolve(baseDir, raw.docs.byDesign) : null,
    brandRubric: raw.docs?.brandRubric ? path.resolve(baseDir, raw.docs.brandRubric) : null,
    rounds: raw.docs?.rounds ? path.resolve(baseDir, raw.docs.rounds) : docsPath(baseDir, 'rounds.md'),
  };

  const smoke = normalizeCommandHook(raw.smoke, baseDir, 30_000);
  const teardown = normalizeCommandHook(raw.teardown, baseDir, 15_000);
  const secrets = Array.isArray(raw.secrets) ? raw.secrets.map((s) => String(s)).filter(Boolean) : [];
  const chaos = {
    enabled: Boolean(raw.chaos?.enabled),
    seed: raw.chaos?.seed != null ? Number(raw.chaos.seed) : null,
    interval: raw.chaos?.interval || '60:180',
    hold: raw.chaos?.hold || '5:30',
    faults: Array.isArray(raw.chaos?.faults) ? raw.chaos.faults : null,
    custom: raw.chaos?.custom && typeof raw.chaos.custom === 'object' ? raw.chaos.custom : {},
  };
  const recheck = {
    enabled: Boolean(raw.recheck?.enabled),
    provider: raw.recheck?.provider || 'gh',
    query: raw.recheck?.query || '"Found by PTAL" in:body',
    label: raw.recheck?.label || '',
    limit: Number(raw.recheck?.limit) || 50,
  };
  const rounds = {
    file: raw.rounds?.file ? path.resolve(baseDir, raw.rounds.file) : docs.rounds,
    wildcard: raw.rounds?.wildcard !== false,
    personas: raw.rounds?.personas !== false,
  };

  return {
    name,
    slug,
    baseDir,
    workDir,
    target,
    proxy,
    driver,
    budget: normalizeBudget(raw.budget),
    slots: raw.slots ?? null,
    seed: raw.seed ?? null,
    smoke,
    teardown,
    secrets,
    chaos,
    recheck,
    rounds,
    docs,
  };
}

export async function loadConfig(configPath, cwd = process.cwd()) {
  const resolved = resolveConfigPath(configPath, cwd);

  if (!fs.existsSync(resolved)) {
    throw new Error(`Config file not found at ${resolved}. Run "ptal init" to create one.`);
  }
  const mod = await import(pathToFileURL(resolved).href);
  const raw = mod.default ?? mod.config ?? mod;
  return normalizeConfig(raw, path.dirname(resolved));
}

export async function resolveSlots(config) {
  if (!config.slots) {
    return DEFAULT_SLOTS.map((s) => ({ ...s }));
  }
  if (Array.isArray(config.slots)) {
    return config.slots.map((s) => ({ ...s }));
  }
  if (typeof config.slots === 'function') {
    return await config.slots(config);
  }
  if (typeof config.slots === 'string') {
    const abs = path.resolve(config.baseDir, config.slots);
    if (!fs.existsSync(abs)) {
      throw new Error(`Slots module not found at ${abs}`);
    }
    const mod = await import(pathToFileURL(abs).href);
    const source = mod.defaultSlots ?? mod.slots ?? mod.default;
    return typeof source === 'function' ? await source(config) : [...source];
  }
  throw new Error('config.slots must be an array, function, or module path');
}

export async function resolveSeedFn(config) {
  if (!config.seed) return null;
  if (typeof config.seed === 'function') return config.seed;
  if (typeof config.seed === 'string') {
    const abs = path.resolve(config.baseDir, config.seed);
    if (!fs.existsSync(abs)) {
      throw new Error(`Seed module not found at ${abs}`);
    }
    const mod = await import(pathToFileURL(abs).href);
    const fn = mod.seedAll ?? mod.seed ?? mod.default;
    if (typeof fn !== 'function') {
      throw new Error(`Seed module ${abs} must export a function (default, seed, or seedAll)`);
    }
    return fn;
  }
  throw new Error('config.seed must be a function or module path');
}

/** Build an ephemeral direct-mode config when invoked with `--url <url>`. */
export function inlineDirectConfig(url, opts = {}) {
  const kind = normalizeTargetKind(opts.kind || 'web');
  let host = 'target';
  try {
    host = new URL(url).host.replace(/[^a-z0-9._-]+/gi, '-');
  } catch {
    // Keep fallback slug for unparseable URLs; normalizeConfig will validate.
  }
  const slots = [
    {
      id: 'user',
      port: 0,
      email: '',
      role: 'user',
      seeded: false,
      faultInjected: false,
      journey: 'Interactive QA and exploration against running server',
    },
  ];
  const config = normalizeConfig({
    name: `url-${host}`,
    target: { kind, url },
    slots,
  }, process.cwd());
  return { config, slots };
}

export async function resolveStateFile(args = []) {
  const urlArg = getArg(args, '--url', '');
  if (urlArg) {
    const { config } = inlineDirectConfig(urlArg);
    return { config, stateFile: path.join(config.workDir, 'state.json') };
  }
  const configPathArg = getArg(args, '--config', '');
  const config = await loadConfig(configPathArg || undefined);
  return { config, stateFile: path.join(config.workDir, 'state.json') };
}

export async function resolveRunDir(args = []) {
  let runDir = getArg(args, '--run-dir', '');
  let threshold = Number(getArg(args, '--threshold', '0.98'));
  if (!runDir) {
    const { config, stateFile } = await resolveStateFile(args);
    threshold = Number(getArg(args, '--threshold', String(config.driver.dedupThreshold)));
    runDir = fs.existsSync(stateFile)
      ? JSON.parse(fs.readFileSync(stateFile, 'utf8')).runDir
      : fs.existsSync(path.join(config.workDir, 'current'))
        ? fs.realpathSync(path.join(config.workDir, 'current'))
        : '';
  }
  if (!runDir) {
    throw new Error('No run directory found. Pass --run-dir <path>.');
  }
  return { runDir, threshold };
}
