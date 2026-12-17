import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { normalizeBudget } from './budget.mjs';

/** Product name. Expands to "Please Take Agentic Look". */
export const BRAND_NAME = 'PTAL';
export const BRAND_EXPANSION = 'Please Take Agentic Look';
export const CLI_NAME = 'ptal';

export const DEFAULT_CONFIG_FILE = 'ptal.config.mjs';
/** Pre-rename config filename. Still loaded with a deprecation warning. */
export const LEGACY_CONFIG_FILE = 'autoqa.config.mjs';

export const DOCS_DIR = '.ptal';
/** Pre-rename docs/ledger directory. Still read with a deprecation warning. */
export const LEGACY_DOCS_DIR = '.autoqa';

export const CONTROL_API_PREFIX = '/_ptal';
/** Pre-rename control API prefix. Proxy still accepts it. */
export const LEGACY_CONTROL_API_PREFIX = '/_autoqa';

const warnedLegacy = new Set();

/** Emit each legacy-compat warning at most once per process. */
export function warnLegacy(key, message) {
  if (warnedLegacy.has(key)) return;
  warnedLegacy.add(key);
  console.warn(`[ptal] deprecation: ${message}`);
}

/** Test helper: clear the once-per-process deprecation gate. */
export function resetLegacyWarnings() {
  warnedLegacy.clear();
}

/**
 * Prefer PTAL_* env vars; fall back to AUTOQA_* with a warning.
 * Returns undefined when neither is set (or both are empty).
 */
export function envWithLegacyFallback(primaryKey, legacyKey) {
  const primary = process.env[primaryKey];
  if (primary != null && String(primary) !== '') return primary;
  const legacy = process.env[legacyKey];
  if (legacy != null && String(legacy) !== '') {
    warnLegacy(
      `env:${legacyKey}`,
      `${legacyKey} is deprecated; use ${primaryKey} instead.`,
    );
    return legacy;
  }
  return undefined;
}

/**
 * Resolve the project config path. When `configPath` is omitted (or points at
 * the default name and that file is missing), fall back to the legacy
 * `autoqa.config.mjs` name with a deprecation warning.
 */
export function resolveConfigPath(configPath, cwd = process.cwd()) {
  if (configPath) {
    const resolved = path.resolve(cwd, configPath);
    if (
      fs.existsSync(resolved) ||
      path.basename(resolved) !== DEFAULT_CONFIG_FILE
    ) {
      return resolved;
    }
    const legacy = path.join(path.dirname(resolved), LEGACY_CONFIG_FILE);
    if (fs.existsSync(legacy)) {
      warnLegacy(
        'config-file',
        `${LEGACY_CONFIG_FILE} is deprecated; rename it to ${DEFAULT_CONFIG_FILE}.`,
      );
      return legacy;
    }
    return resolved;
  }

  const preferred = path.resolve(cwd, DEFAULT_CONFIG_FILE);
  if (fs.existsSync(preferred)) return preferred;
  const legacy = path.resolve(cwd, LEGACY_CONFIG_FILE);
  if (fs.existsSync(legacy)) {
    warnLegacy(
      'config-file',
      `${LEGACY_CONFIG_FILE} is deprecated; rename it to ${DEFAULT_CONFIG_FILE}.`,
    );
    return legacy;
  }
  return preferred;
}

/**
 * Prefer `.ptal/` when present (or when nothing exists yet for new writes).
 * Fall back to `.autoqa/` with a deprecation warning.
 */
export function resolveDocsDir(baseDir) {
  const root = path.resolve(baseDir);
  const preferred = path.join(root, DOCS_DIR);
  if (fs.existsSync(preferred)) return preferred;
  const legacy = path.join(root, LEGACY_DOCS_DIR);
  if (fs.existsSync(legacy)) {
    warnLegacy(
      'docs-dir',
      `${LEGACY_DOCS_DIR}/ is deprecated; migrate files to ${DOCS_DIR}/.`,
    );
    return legacy;
  }
  return preferred;
}

/** Join under the resolved docs directory (`.ptal` or legacy `.autoqa`). */
export function docsPath(baseDir, ...parts) {
  return path.join(resolveDocsDir(baseDir), ...parts);
}

/** True when a path is under the PTAL or legacy control API prefix. */
export function isControlApiPath(urlPath, suffix) {
  const clean = suffix.startsWith('/') ? suffix : `/${suffix}`;
  return (
    urlPath === `${CONTROL_API_PREFIX}${clean}` ||
    urlPath === `${LEGACY_CONTROL_API_PREFIX}${clean}`
  );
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

/** Ceilings for `ptal findings merge`. P0 is the most severe, P2 the mildest. */
export const DEFAULT_FILTER_CONFIG = Object.freeze({
  minEvidence: 1,
  nitpickMaxSeverity: 'P2',
  edgeCaseMaxSeverity: 'P2',
  checkEvidenceFiles: true,
});

const FILTER_FIELDS = ['minEvidence', 'nitpickMaxSeverity', 'edgeCaseMaxSeverity', 'checkEvidenceFiles'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeSeverityCeiling(value, label) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (value === 'P0' || value === 'P1' || value === 'P2') return value;
  throw new Error(`filter.${label} must be P0, P1, P2, or null`);
}

export function normalizeFilter(raw) {
  const source = raw === undefined || raw === null ? {} : raw;
  if (!isPlainObject(source)) throw new Error('filter must be an object');
  for (const key of Object.keys(source)) {
    if (!FILTER_FIELDS.includes(key)) throw new Error(`unknown filter field "${key}"`);
  }
  const minEvidence = source.minEvidence === undefined ? DEFAULT_FILTER_CONFIG.minEvidence : source.minEvidence;
  if (!Number.isInteger(minEvidence) || minEvidence < 0 || minEvidence > 20) {
    throw new Error('filter.minEvidence must be an integer from 0 to 20');
  }
  const nitpick = normalizeSeverityCeiling(source.nitpickMaxSeverity, 'nitpickMaxSeverity');
  const edge = normalizeSeverityCeiling(source.edgeCaseMaxSeverity, 'edgeCaseMaxSeverity');
  if (source.checkEvidenceFiles !== undefined && typeof source.checkEvidenceFiles !== 'boolean') {
    throw new Error('filter.checkEvidenceFiles must be a boolean');
  }
  return {
    minEvidence,
    nitpickMaxSeverity: nitpick === undefined ? DEFAULT_FILTER_CONFIG.nitpickMaxSeverity : nitpick,
    edgeCaseMaxSeverity: edge === undefined ? DEFAULT_FILTER_CONFIG.edgeCaseMaxSeverity : edge,
    checkEvidenceFiles: source.checkEvidenceFiles === undefined
      ? DEFAULT_FILTER_CONFIG.checkEvidenceFiles
      : source.checkEvidenceFiles,
  };
}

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

function normalizeTarget(rawTarget, baseDir) {
  const directUrl = rawTarget.url;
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
        mode: 'direct',
        url: normalizeDirectUrl(directUrl),
        readyTimeoutMs: Number(rawTarget.readyTimeoutMs) || 20_000,
        backend: null,
        frontend: null,
      };
    }
  }

  const backend = rawTarget.backend
    ? {
        url: rawTarget.backend.url || 'http://127.0.0.1:18080',
        health: rawTarget.backend.health ?? '/healthz',
        cmd: rawTarget.backend.cmd || '',
        cwd: rawTarget.backend.cwd ? path.resolve(baseDir, rawTarget.backend.cwd) : baseDir,
        env: rawTarget.backend.env || {},
        logFile: rawTarget.backend.logFile || 'server.log',
        readyTimeoutMs: Number(rawTarget.backend.readyTimeoutMs) || 30_000,
      }
    : null;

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

  return { mode: 'local', backend, frontend };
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
    : envWithLegacyFallback('PTAL_WORK_DIR', 'AUTOQA_WORK_DIR') ||
      path.join(os.tmpdir(), `ptal-${slug}`);

  const target = normalizeTarget(raw.target || {}, baseDir);

  const proxy = {
    controlPort: Number(
      raw.proxy?.controlPort ||
        envWithLegacyFallback('PTAL_CONTROL_PORT', 'AUTOQA_CONTROL_PORT') ||
        8100,
    ),
    driverBasePort: Number(
      raw.proxy?.driverBasePort ||
        envWithLegacyFallback('PTAL_DRIVER_BASE_PORT', 'AUTOQA_DRIVER_BASE_PORT') ||
        9701,
    ),
    apiPrefixes: Array.isArray(raw.proxy?.apiPrefixes)
      ? raw.proxy.apiPrefixes
      : DEFAULT_PROXY_CONFIG.apiPrefixes,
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
    filter: normalizeFilter(raw.filter),
    slots: raw.slots ?? null,
    seed: raw.seed ?? null,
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
