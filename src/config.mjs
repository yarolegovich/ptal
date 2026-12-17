import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_CONFIG_FILE = 'autoqa.config.mjs';

export const DEFAULT_SLOTS = [
  {
    id: 'user-primary',
    port: 8101,
    email: 'user1@autoqa.local',
    role: 'standard',
    seeded: false,
    faultInjected: false,
    journey: 'Primary end-to-end happy path and edge-case exploration.',
  },
  {
    id: 'chaos-network',
    port: 8199,
    email: 'chaos@autoqa.local',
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
    : process.env.AUTOQA_WORK_DIR || path.join(os.tmpdir(), `autoqa-${slug}`);

  const target = raw.target || {};
  const backend = target.backend
    ? {
        url: target.backend.url || 'http://127.0.0.1:18080',
        health: target.backend.health ?? '/healthz',
        cmd: target.backend.cmd || '',
        cwd: target.backend.cwd ? path.resolve(baseDir, target.backend.cwd) : baseDir,
        env: target.backend.env || {},
        logFile: target.backend.logFile || 'server.log',
        readyTimeoutMs: Number(target.backend.readyTimeoutMs) || 30_000,
      }
    : null;

  const rawFrontend = target.frontend || { mode: 'proxy', url: 'http://127.0.0.1:3000' };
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

  const proxy = {
    controlPort: Number(raw.proxy?.controlPort || process.env.AUTOQA_CONTROL_PORT || 8100),
    driverBasePort: Number(raw.proxy?.driverBasePort || process.env.AUTOQA_DRIVER_BASE_PORT || 9701),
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
    target: { backend, frontend },
    proxy,
    driver,
    slots: raw.slots ?? null,
    seed: raw.seed ?? null,
    docs,
  };
}

export async function loadConfig(configPath, cwd = process.cwd()) {
  const resolved = configPath
    ? path.resolve(cwd, configPath)
    : path.resolve(cwd, DEFAULT_CONFIG_FILE);

  if (!fs.existsSync(resolved)) {
    throw new Error(`Config file not found at ${resolved}. Run "autoqa init" to create one.`);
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
