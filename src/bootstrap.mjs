/**
 * First-time repository analyzer for PTAL bootstrapping (`ptal init --inspect`).
 *
 * Inspects manifests, scripts, routes/endpoints/commands, auth/plan/guardrail
 * signals, and existing `.ptal/` files so the coding agent can propose tailored
 * slot personas, journeys, and by-design rules to the user before running QA.
 */

import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_CONFIG_FILE, docsPath } from './config.mjs';

export const UNBOOTSTRAPPED_MARKER = '// ptal:unbootstrapped';

const IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'coverage',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.ptal',
]);

function readJsonSafe(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function walkSample(root, maxFiles = 400, maxDepth = 4) {
  const files = [];
  function walk(dir, depth) {
    if (depth > maxDepth || files.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (IGNORE_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
  }
  walk(root, 0);
  return files;
}

function detectFrameworks(pkg, files) {
  const deps = {
    ...(pkg?.dependencies || {}),
    ...(pkg?.devDependencies || {}),
  };
  const found = [];
  const checkDep = (name, label) => {
    if (deps[name]) found.push(label);
  };
  checkDep('next', 'Next.js');
  checkDep('vite', 'Vite');
  checkDep('expo', 'Expo / React Native');
  checkDep('react-native', 'React Native');
  checkDep('react', 'React');
  checkDep('vue', 'Vue');
  checkDep('svelte', 'Svelte');
  checkDep('@sveltejs/kit', 'SvelteKit');
  checkDep('astro', 'Astro');
  checkDep('express', 'Express');
  checkDep('fastify', 'Fastify');
  checkDep('hono', 'Hono');
  checkDep('koa', 'Koa');
  checkDep('commander', 'CLI (commander)');
  checkDep('yargs', 'CLI (yargs)');

  if (files.some((f) => f === 'go.mod' || f.endsWith('/go.mod'))) found.push('Go');
  if (files.some((f) => f === 'Cargo.toml' || f.endsWith('/Cargo.toml'))) found.push('Rust');
  if (files.some((f) => f === 'pyproject.toml' || f === 'setup.py')) found.push('Python');
  if (files.some((f) => f === 'Gemfile')) found.push('Ruby');
  return [...new Set(found)];
}

function detectSignals(files) {
  const joined = files.join('\n').toLowerCase();
  return {
    hasWebUi:
      /\.(tsx|jsx|vue|svelte|html)$/i.test(joined) ||
      files.some((f) => /(^|\/)(pages|app|public|frontend|web)\//.test(f)),
    hasApi:
      files.some((f) => /(^|\/)(api|httpapi|routes|handlers|controllers|server)\//.test(f)) ||
      /openapi|swagger|graphql/i.test(joined),
    hasCliBin:
      files.some((f) => /(^|\/)(bin|cmd)\//.test(f)),
    hasAuth: /auth|login|signin|signup|session|oauth|jwt|token/i.test(joined),
    hasPlansOrBilling: /billing|stripe|subscription|paywall|plan|tier|premium|checkout|revenuecat/i.test(joined),
    hasMultiUser: /team|org|invite|member|share|collab|workspace|role|pair|multiuser/i.test(joined),
    hasLimitsOrQuotas: /limit|quota|rate.?limit|throttle/i.test(joined),
    hasGuardrails: /guard|safety|consent|policy|moderation|compliance|privacy/i.test(joined),
    hasAsyncJobs: /worker|queue|job|cron|schedule|webhook|stream/i.test(joined),
  };
}

function inferTargetKind(pkg, signals) {
  if (signals.hasWebUi) return 'web';
  if (signals.hasApi && !signals.hasCliBin) return 'api';
  if (pkg?.bin || signals.hasCliBin) return 'cli';
  if (signals.hasApi) return 'api';
  return 'web';
}

function extractSurfaces(pkg, files) {
  const routes = files
    .filter((f) => /(^|\/)(app|pages|routes)\/.+\.(tsx|jsx|ts|js|vue|svelte)$/i.test(f))
    .filter((f) => !/\.(test|spec)\./i.test(f))
    .slice(0, 25);
  const endpoints = files
    .filter((f) => /(^|\/)(api|httpapi|handlers|controllers)\/.+\.(ts|js|mjs|go|py|rb|rs)$/i.test(f))
    .filter((f) => !/(_test|\.test|\.spec)\./i.test(f))
    .slice(0, 25);
  const commands = [];
  if (typeof pkg?.bin === 'string') {
    commands.push(pkg.name || pkg.bin);
  } else if (pkg?.bin && typeof pkg.bin === 'object') {
    commands.push(...Object.keys(pkg.bin));
  }
  for (const f of files) {
    if (/^cmd\/[^/]+\/main\.go$/.test(f)) commands.push(f.split('/')[1]);
    if (/^bin\/[^/]+$/.test(f)) commands.push(path.basename(f));
  }
  return {
    routes,
    endpoints,
    commands: [...new Set(commands)].slice(0, 20),
  };
}

function suggestPersonas(kind, signals) {
  const list = [];
  if (kind === 'web') {
    list.push({
      id: signals.hasPlansOrBilling ? 'fresh-free' : 'fresh-user',
      seeded: false,
      faultInjected: false,
      why: 'Cold-start onboarding, first-run value, and empty states',
    });
    if (signals.hasPlansOrBilling) {
      list.push({
        id: 'paid-active',
        seeded: true,
        faultInjected: false,
        why: 'Seeded paid/premium user exercising unlocked features and recurring workflows',
      });
    } else {
      list.push({
        id: 'returning-power',
        seeded: true,
        faultInjected: false,
        why: 'Seeded user with rich history exercising edits, filtering, settings, and edge cases',
      });
    }
    if (signals.hasMultiUser) {
      list.push({
        id: 'peer-collaborator',
        seeded: true,
        faultInjected: false,
        why: 'Second actor for invites, shared state, and cross-user permission boundaries',
      });
    }
    if (signals.hasGuardrails || signals.hasLimitsOrQuotas) {
      list.push({
        id: 'guardrail-limits',
        seeded: false,
        faultInjected: false,
        why: 'Safety branches, consent/policy gates, and quota/limit boundaries',
      });
    }
    list.push({
      id: 'chaos-network',
      seeded: false,
      faultInjected: true,
      why: 'Network resilience under flaky, write-500, html-502, and offline recovery',
    });
  } else if (kind === 'api') {
    list.push({
      id: 'client-primary',
      seeded: false,
      faultInjected: false,
      why: 'Core CRUD endpoints, schema/status checks, and validation paths',
    });
    if (signals.hasMultiUser || signals.hasAuth) {
      list.push({
        id: 'client-peer',
        seeded: false,
        faultInjected: false,
        why: 'Cross-user authorization boundaries, expired tokens, and shared-state races',
      });
    }
    list.push({
      id: 'chaos-api',
      seeded: false,
      faultInjected: true,
      why: 'Retry idempotency, rate limits, upstream failures, and server restarts',
    });
  } else {
    list.push({
      id: 'cli-owner',
      seeded: false,
      faultInjected: false,
      why: 'Getting-started docs verbatim, happy paths, lifecycle, and help output',
    });
    list.push({
      id: 'cli-stress',
      seeded: false,
      faultInjected: false,
      why: 'Invalid flags, exit codes, concurrent invocations (race), and Ctrl-C / signal cleanup',
    });
    if (signals.hasMultiUser) {
      list.push({
        id: 'cli-peer',
        seeded: false,
        faultInjected: false,
        why: 'Multi-user pairing, permissions, and shared daemon access',
      });
    }
  }
  return list;
}

export function checkBootstrapState(rootDir) {
  const dir = path.resolve(rootDir);
  const configFile = path.join(dir, DEFAULT_CONFIG_FILE);
  const personasFile = docsPath(dir, 'personas.mjs');
  const hasConfig = fs.existsSync(configFile);
  const hasPersonas = fs.existsSync(personasFile);
  const personasContent = hasPersonas ? fs.readFileSync(personasFile, 'utf8') : '';
  const hasUnbootstrappedMarker = personasContent.includes(UNBOOTSTRAPPED_MARKER);
  return {
    hasConfig,
    hasPersonas,
    hasUnbootstrappedMarker,
    needsBootstrap: !hasConfig || hasUnbootstrappedMarker,
  };
}

/**
 * Analyze a repository and return a structured bootstrap summary for the agent
 * to review with the user before writing final config and personas.
 */
export function inspectProject(rootDir = process.cwd()) {
  const dir = path.resolve(rootDir);
  const pkg = readJsonSafe(path.join(dir, 'package.json'));
  const files = walkSample(dir);
  const frameworks = detectFrameworks(pkg, files);
  const signals = detectSignals(files);
  const suggestedKind = inferTargetKind(pkg, signals);
  const surfaces = extractSurfaces(pkg, files);
  const suggestedPersonas = suggestPersonas(suggestedKind, signals);
  const bootstrap = checkBootstrapState(dir);
  const readmeFile = ['README.md', 'readme.md'].find((f) => fs.existsSync(path.join(dir, f))) || null;

  return {
    dir,
    name: pkg?.name || path.basename(dir),
    description: pkg?.description || '',
    readmeFile,
    scripts: pkg?.scripts || {},
    frameworks,
    suggestedKind,
    signals,
    surfaces,
    suggestedPersonas,
    bootstrap,
  };
}
