/**
 * `ptal capture` — design-only sweep.
 *
 * Crawls the app, or replays `open` / GET `click` steps from a scenario file.
 * It does not start QA testers and it does not submit forms. Each screen is
 * shot on a matrix of viewports, light/dark themes, and font scales, including
 * empty (`offline`), loading (`slow`), and error (`html-502`) fault presets.
 *
 * Writes `<runDir>/shots/`, then a deduplicated `design-review-shots/` bundle
 * and `nav-graph.json`. Document fetches are GET only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_CONFIG_FILE, DEFAULT_PROXY_CONFIG, loadConfig } from './config.mjs';
import {
  crawl,
  isWriteMethod,
  normalizeCrawlPath,
  startReadOnlyStaticServer,
} from './crawl.mjs';
import {
  applyBrowserFaultResult,
  browserActiveLayerText,
  browserAuditLayout,
  browserVisibleAlerts,
  resolveViewport,
} from './driver.mjs';
import { buildNavGraph } from './graph.mjs';
import { buildFaultHttpResult, createFaultEngine, isProxyApiPath } from './proxy.mjs';

export const CAPTURE_VERSION = 1;
export const CAPTURE_KIND = 'ptal.capture';

export const DEFAULT_CAPTURE_VIEWPORTS = ['iphone-15', 'desktop-1440'];
export const DEFAULT_CAPTURE_THEMES = ['light', 'dark'];
export const DEFAULT_CAPTURE_FONT_SCALES = [1, 1.25];

/** Fault presets that surface the three design states, plus the unfaulted baseline. */
export const CAPTURE_STATES = [
  { id: 'ready', preset: 'off' },
  { id: 'empty', preset: 'offline' },
  { id: 'loading', preset: 'slow' },
  { id: 'error', preset: 'html-502' },
];

const WRITE_COMMANDS = new Set(['fill', 'submit', 'type', 'press', 'delete', 'post', 'put', 'patch']);

export const CAPTURE_HELP = `ptal capture — design sweep without QA testers

Usage:
  ptal capture [--config <path>] [--dir <path>] [--url <url>] [--run-dir <path>]
                 [--out <dir>] [--scenarios <path>] [--replay] [--crawl]
                 [--viewports iphone-15,desktop-1440] [--themes light,dark]
                 [--font-scales 1,1.25] [--states ready,empty,loading,error]
                 [--depth N] [--max-pages N] [--threshold 0.98]

Crawls from / (or replays open / GET click steps) and screenshots every screen
on a matrix of viewports, light/dark, and font scales. Empty, loading, and
error states use the fault presets offline, slow, and html-502. ready is the
unfaulted baseline. The command sends GET only. It does not click submit, fill
forms, or run QA testers.

Writes <runDir>/shots/, a deduplicated design-review-shots/ bundle (INDEX.md),
and design-review-shots/nav-graph.json. Crawl edges are the GET link that first
reached each page. Replay edges follow the scenario steps.

  --config <path>       ptal.config.mjs. Default: <dir>/ptal.config.mjs.
  --dir <path>          Project root. A loaded config's directory wins.
  --url <url>           Sweep this origin instead of the config target.
  --run-dir <path>      Where shots, the bundle, and capture.json are written.
  --out <dir>           Dedup bundle directory. Default: <runDir>/design-review-shots.
  --scenarios <path>    Replay this file instead of crawling. Implies --replay.
  --replay              Replay --scenarios, or <runDir>/scenarios.md.
  --crawl               Crawl even when a scenario file is present. The default.
  --viewports <list>    Comma-separated presets or WxH. Default: iphone-15,desktop-1440.
  --themes <list>       light and/or dark. Default: light,dark.
  --font-scales <list>  Root font scale (1 is 16px, 1.25 is 20px). Default: 1,1.25.
  --states <list>       ready, empty, loading, error. Default: all four.
  --depth <n>           Crawl link depth. The start page is depth 0. Default: 4.
  --max-pages <n>       Maximum documents to crawl. Default: 50.
  --threshold <n>       Dedup similarity threshold. Default: the config, or 0.98.
`;

function uniqueBy(items, keyFn) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = keyFn(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function relPosix(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function cloneStates(states) {
  return states.map((state) => ({ id: state.id, preset: state.preset }));
}

export function resolveCaptureState(name) {
  const key = String(name ?? '').trim().toLowerCase();
  const found = CAPTURE_STATES.find((state) => state.id === key || state.preset === key);
  if (!found) {
    throw new Error(`unknown capture state "${name}". Use ready, empty, loading, or error.`);
  }
  return { ...found };
}

function normalizeStates(states) {
  const list = states == null ? cloneStates(CAPTURE_STATES) : states;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('capture states must be a non-empty list');
  }
  const resolved = list.map((state) => {
    if (typeof state === 'string') return resolveCaptureState(state);
    if (state && CAPTURE_STATES.some((item) => item.id === state.id && item.preset === state.preset)) {
      return { id: state.id, preset: state.preset };
    }
    throw new Error('capture state must be ready, empty, loading, or error');
  });
  if (new Set(resolved.map((state) => state.id)).size !== resolved.length) {
    throw new Error('capture states must be unique');
  }
  return resolved;
}

function normalizeThemes(themes) {
  const list = themes == null ? [...DEFAULT_CAPTURE_THEMES] : themes;
  if (!Array.isArray(list) || list.length === 0) throw new Error('capture themes must be a non-empty list');
  const resolved = list.map((theme) => {
    const name = String(theme).trim().toLowerCase();
    if (name !== 'light' && name !== 'dark') {
      throw new Error(`unknown theme "${theme}". Use light or dark.`);
    }
    return name;
  });
  if (new Set(resolved).size !== resolved.length) throw new Error('capture themes must be unique');
  return resolved;
}

function normalizeFontScales(fontScales) {
  const list = fontScales == null ? [...DEFAULT_CAPTURE_FONT_SCALES] : fontScales;
  if (!Array.isArray(list) || list.length === 0) throw new Error('capture font scales must be a non-empty list');
  const resolved = list.map((value) => {
    const scale = Number(value);
    if (!Number.isFinite(scale) || scale <= 0) {
      throw new Error(`capture font scale must be a positive number (got ${value})`);
    }
    return scale;
  });
  if (new Set(resolved).size !== resolved.length) throw new Error('capture font scales must be unique');
  return resolved;
}

function normalizeViewports(viewports) {
  const list = viewports == null ? [...DEFAULT_CAPTURE_VIEWPORTS] : viewports;
  if (!Array.isArray(list) || list.length === 0) throw new Error('capture viewports must be a non-empty list');
  const resolved = list.map((spec) => resolveViewport(spec).name);
  if (new Set(resolved).size !== resolved.length) throw new Error('capture viewports must be unique');
  return resolved;
}

/**
 * Cartesian product the sweep will shoot. Defaults are two viewports
 * (iphone-15, desktop-1440), two themes (light, dark), font scales 1 and 1.25,
 * and ready / empty / loading / error.
 */
export function planCaptureMatrix({
  viewports,
  themes,
  fontScales,
  states,
} = {}) {
  const viewportNames = normalizeViewports(viewports);
  const themeNames = normalizeThemes(themes);
  const scales = normalizeFontScales(fontScales);
  const stateList = normalizeStates(states);
  const cells = [];
  for (const viewport of viewportNames) {
    for (const colorScheme of themeNames) {
      for (const fontScale of scales) {
        for (const state of stateList) {
          cells.push({
            viewport,
            colorScheme,
            fontScale,
            state: state.id,
            preset: state.preset,
          });
        }
      }
    }
  }
  return cells;
}

function stepFromWords(words) {
  const command = String(words[0] || '').toLowerCase();
  if (command === 'open') {
    const rawPath = words.slice(1).join(' ').trim();
    const pathname = normalizeCrawlPath(rawPath);
    if (!pathname) throw new Error(`capture scenario open path is invalid: ${rawPath}`);
    return { command: 'open', path: pathname };
  }
  if (command === 'click') {
    const target = words.slice(1).join(' ').trim().replace(/^["']|["']$/g, '');
    if (!target) throw new Error('capture scenario click needs a label');
    return { command: 'click', target };
  }
  if (WRITE_COMMANDS.has(command)) {
    throw new Error(`capture replay does not run "${command}". It only opens pages and follows GET links.`);
  }
  return null;
}

function stepsFromMarkdown(text) {
  const steps = [];
  for (const line of String(text).split(/\r?\n/)) {
    let stripped = line.trim();
    if (!stripped || stripped.startsWith('#') || stripped.startsWith('```')) continue;
    stripped = stripped.replace(/^(?:[-*]|\d+[.)])\s+/, '');
    const words = stripped.split(/\s+/).filter(Boolean);
    const command = words[0]?.toLowerCase();
    if (!command) continue;
    if (command !== 'open' && command !== 'click' && !WRITE_COMMANDS.has(command)) continue;
    const step = stepFromWords(words);
    if (step) steps.push(step);
  }
  return steps;
}

function asWordList(value) {
  if (typeof value === 'string') return value.trim().split(/\s+/).filter(Boolean);
  if (Array.isArray(value)) return value.map((part) => String(part));
  return null;
}

function stepsFromJson(value) {
  const list = Array.isArray(value) ? value : value?.steps;
  if (!Array.isArray(list)) throw new Error('capture scenario JSON must be a list or { "steps": [...] }');
  const steps = [];
  for (const entry of list) {
    if (typeof entry === 'string' || Array.isArray(entry)) {
      const words = asWordList(entry);
      const step = stepFromWords(words || []);
      if (!step) {
        throw new Error(`capture scenario step is not open or click: ${JSON.stringify(entry)}`);
      }
      steps.push(step);
      continue;
    }
    if (entry && typeof entry === 'object') {
      const command = String(entry.command || entry.cmd || '').toLowerCase();
      if (command === 'open') {
        const step = stepFromWords(['open', entry.path || (entry.args || [])[0] || '']);
        if (step) steps.push(step);
        continue;
      }
      if (command === 'click') {
        const target = entry.target || entry.label || (entry.args || []).join(' ');
        const step = stepFromWords(['click', target]);
        if (step) steps.push(step);
        continue;
      }
      if (WRITE_COMMANDS.has(command)) {
        throw new Error(`capture replay does not run "${command}". It only opens pages and follows GET links.`);
      }
    }
    throw new Error(`capture scenario step is not open or click: ${JSON.stringify(entry)}`);
  }
  return steps;
}

/** Parse a scenario file. Prose is ignored. fill/submit/press and other writes throw. */
export function parseScenarioScript(text) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new Error('capture scenario is empty');
  let steps;
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      steps = stepsFromJson(JSON.parse(raw));
    } catch (err) {
      if (err instanceof SyntaxError) throw new Error(`capture scenario is not valid JSON (${err.message})`);
      throw err;
    }
  } else {
    steps = stepsFromMarkdown(raw);
  }
  if (!steps.length) throw new Error('capture scenario has no open or click steps');
  return steps;
}

function shotName(index, route) {
  const slug = route === '/'
    ? 'root'
    : route.replace(/^\//, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '') || 'page';
  return `${String(index + 1).padStart(2, '0')}-${slug}`.slice(0, 80);
}

function slotId(cell) {
  const font = String(cell.fontScale).replace('.', '_');
  return `capture-${cell.viewport}-${cell.colorScheme}-f${font}-${cell.state}`;
}

function planCrawlVisits(pages) {
  const names = new Map(pages.map((page, index) => [page.path, shotName(index, page.path)]));
  const known = new Set(pages.map((page) => page.path));
  const startPath = pages[0]?.path;
  const parent = new Map();
  for (const page of pages) {
    for (const link of page.links || []) {
      if (!link.follow || !link.path || !known.has(link.path) || link.path === page.path) continue;
      if (link.path === startPath) continue;
      if (!parent.has(link.path)) parent.set(link.path, page.path);
    }
  }
  return pages.map((page) => {
    const from = parent.get(page.path) || null;
    return {
      path: page.path,
      url: page.url,
      title: page.title || '',
      name: names.get(page.path),
      prevShot: from ? names.get(from) : null,
      transition: from
        ? { action: 'open', args: [page.path], label: `open ${page.path}`, ok: true }
        : null,
    };
  });
}

function controlLabel(control) {
  return control?.text || control?.ariaLabel || control?.placeholder || control?.value || '';
}

function matchClick(page, target) {
  const needle = target.trim().toLowerCase();
  const labeled = (page.controls || [])
    .map((control) => ({ control, label: controlLabel(control) }))
    .filter((item) => item.label);
  const exact = labeled.filter((item) => item.label.toLowerCase() === needle);
  const partial = labeled.filter((item) => item.label.toLowerCase().includes(needle));
  const chosen = exact[0] || partial[0];
  if (!chosen) return { missing: true };
  const link = (page.links || []).find((item) => {
    const label = String(item.text || '').toLowerCase();
    return label === chosen.label.toLowerCase() || (label && label.includes(needle));
  });
  return { missing: false, control: chosen.control, link: link || null };
}

async function loadOne(url, { fetchImpl, writeMethods }) {
  const crawled = await crawl({
    baseUrl: url,
    depth: 0,
    maxPages: 1,
    writeMethods,
    fetchImpl,
  });
  const page = crawled.pages[0];
  if (!page) throw new Error(`capture could not open ${url}`);
  return { page, skippedWrites: crawled.skippedWrites };
}

async function resolveReplay(steps, origin, fetchOptions) {
  let current = null;
  const visits = [];
  const skippedClicks = [];
  const skippedWrites = [];
  for (const step of steps) {
    if (step.command === 'open') {
      const loaded = await loadOne(new URL(step.path, origin).href, fetchOptions);
      skippedWrites.push(...loaded.skippedWrites);
      visits.push({ page: loaded.page, step });
      current = loaded.page;
      continue;
    }
    if (!current) throw new Error(`capture replay click "${step.target}" happens before open`);
    const match = matchClick(current, step.target);
    if (match.missing) {
      throw new Error(`capture replay click "${step.target}" did not match a control on ${current.path}`);
    }
    const write = match.link && isWriteMethod(match.link.method, fetchOptions.writeMethods);
    if (!match.link || !match.link.follow || write) {
      skippedClicks.push({
        action: 'click',
        target: step.target,
        reason: write ? 'write' : 'not-navigation',
        method: match.link?.method || match.control?.method || null,
        path: match.link?.path || null,
      });
      continue;
    }
    const loaded = await loadOne(new URL(match.link.path, origin).href, fetchOptions);
    skippedWrites.push(...loaded.skippedWrites);
    visits.push({ page: loaded.page, step });
    current = loaded.page;
  }
  if (!visits.length) throw new Error('capture replay did not open a page');
  const planned = visits.map((visit, index) => ({
    path: visit.page.path,
    url: visit.page.url,
    title: visit.page.title || '',
    name: shotName(index, visit.page.path),
    prevShot: index === 0 ? null : shotName(index - 1, visits[index - 1].page.path),
    transition: index === 0
      ? null
      : visit.step.command === 'click'
        ? { action: 'click', args: [visit.step.target], label: `click ${visit.step.target}`, ok: true }
        : { action: 'open', args: [visit.page.path], label: `open ${visit.page.path}`, ok: true },
  }));
  return {
    visits: planned,
    skippedClicks,
    skippedWrites: uniqueBy(skippedWrites, (item) => `${item.method} ${item.path}`),
  };
}

function clearCaptureShots(runDir) {
  const shotsDir = path.join(runDir, 'shots');
  if (!fs.existsSync(shotsDir)) return;
  for (const entry of fs.readdirSync(shotsDir)) {
    if (!entry.startsWith('capture-')) continue;
    fs.rmSync(path.join(shotsDir, entry), { recursive: true, force: true });
  }
}

function writeShot(dir, name, png, meta) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.png`);
  fs.writeFileSync(file, png);
  fs.writeFileSync(path.join(dir, `${name}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`);
  return file;
}

async function defaultGet(url, init) {
  const method = String(init?.method || 'GET').toUpperCase();
  if (method !== 'GET') throw new Error(`capture refuses to send ${method} ${url}`);
  return fetch(url, {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
}

function recordingFetch(fetchImpl, requests) {
  return async (url, init) => {
    const method = String(init?.method || 'GET').toUpperCase();
    let pathname = '/';
    try {
      pathname = normalizeCrawlPath(new URL(url).pathname) || new URL(url).pathname;
    } catch {
      pathname = '/';
    }
    requests.push({ method, path: pathname, url: String(url) });
    if (method !== 'GET') throw new Error(`capture refuses to send ${method} ${url}`);
    return fetchImpl(url, { ...init, method: 'GET' });
  };
}

function resolveProject(options) {
  const hintedDir = path.resolve(options.dir || process.cwd());
  const configPath = options.configPath
    ? path.resolve(process.cwd(), options.configPath)
    : path.join(hintedDir, DEFAULT_CONFIG_FILE);
  return { hintedDir, configPath: fs.existsSync(configPath) ? configPath : null };
}

function targetUrl(config, urlOverride) {
  if (urlOverride) return urlOverride;
  if (!config) return null;
  if (config.target?.mode === 'direct') return config.target.url;
  if (config.target?.frontend?.mode === 'proxy') return config.target.frontend.url;
  return null;
}

async function createPlaywrightSession({ locale, proxyOptions, faultsLogPath }) {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch (err) {
    throw new Error(`capture needs playwright to take screenshots (${err.message})`);
  }
  const browser = await chromium.launch({ headless: true });
  return {
    async shoot(input) {
      const viewport = resolveViewport(input.viewport);
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        deviceScaleFactor: viewport.deviceScaleFactor,
        isMobile: viewport.isMobile,
        hasTouch: viewport.hasTouch,
        colorScheme: input.colorScheme,
        locale: locale || 'en-US',
      });
      let page;
      try {
        page = await context.newPage();
        await page.addInitScript((scale) => {
          const px = `${16 * Number(scale)}px`;
          const apply = () => {
            if (document.documentElement) document.documentElement.style.fontSize = px;
          };
          apply();
          document.addEventListener('DOMContentLoaded', apply);
        }, input.fontScale);
        if (input.preset && input.preset !== 'off') {
          const engine = createFaultEngine('off', { ...proxyOptions, faultsLogPath });
          // Keep `slow` long enough that the shot still shows loading, then let it finish
          // before the page closes so the delay timer does not outlive the command.
          const presetConfig = input.preset === 'slow' ? { preset: 'slow', delayMs: 400 } : { preset: input.preset };
          engine.setConfig(presetConfig);
          await page.route('**/*', async (route) => {
            try {
              const request = route.request();
              let pathname = '/';
              try {
                pathname = new URL(request.url()).pathname || '/';
              } catch {
                await route.continue();
                return;
              }
              if (!isProxyApiPath(pathname, proxyOptions)) {
                await route.continue();
                return;
              }
              const decision = engine.evaluate(request.method(), pathname);
              if (!decision) {
                await route.continue();
                return;
              }
              engine.recordFault({
                slot: input.slot,
                method: request.method(),
                path: pathname,
                action: decision.action,
                status: decision.status || 0,
                delayMs: decision.delayMs || 0,
                reason: decision.reason,
              });
              const faultHttp = buildFaultHttpResult(decision, proxyOptions.errorEnvelope);
              if (!faultHttp) {
                await route.continue();
                return;
              }
              await applyBrowserFaultResult(route, { apply: true, ...faultHttp });
            } catch {
              // The loading shot closes the page while `slow` is still delaying.
              try {
                await route.abort();
              } catch {
                // The page is already gone.
              }
            }
          });
        }
        await page.goto(input.url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        if (input.state === 'loading') {
          // slow delays API calls. Shoot while that response is still pending.
          await page.waitForTimeout(150);
        } else {
          await page.waitForLoadState('networkidle', { timeout: 2000 }).catch(() => undefined);
          await page.waitForTimeout(50);
        }
        const png = await page.screenshot();
        const visibleText = await page.evaluate(browserActiveLayerText).catch(() => '');
        const alerts = await page.evaluate(browserVisibleAlerts).catch(() => []);
        const audit = await page.evaluate(browserAuditLayout, viewport.isMobile).catch(() => ({
          warnings: [],
          scroll: null,
        }));
        if (input.state === 'loading') {
          await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => undefined);
        }
        return {
          png,
          visibleText: String(visibleText ?? ''),
          alerts: Array.isArray(alerts) ? alerts : [],
          layoutAudit: Array.isArray(audit?.warnings) ? audit.warnings : [],
          scroll: audit?.scroll ?? null,
        };
      } finally {
        if (page) await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined);
        await context.close();
      }
    },
    async close() {
      await browser.close();
    },
  };
}

function coverageOf(shots) {
  return {
    viewports: [...new Set(shots.map((shot) => shot.viewport))],
    themes: [...new Set(shots.map((shot) => shot.colorScheme))],
    fontScales: [...new Set(shots.map((shot) => shot.fontScale))],
    states: [...new Set(shots.map((shot) => shot.state))],
  };
}

/**
 * Run one design sweep and write the deduplicated bundle plus nav graph.
 * `fetchImpl` and `session` are for tests. The Playwright session is used
 * when `session` is omitted.
 */
export async function capture(options = {}) {
  const { hintedDir, configPath } = resolveProject(options);
  const config = configPath ? await loadConfig(configPath) : null;
  const baseDir = config?.baseDir || hintedDir;
  const writeMethods = config?.proxy?.writeMethods || DEFAULT_PROXY_CONFIG.writeMethods;
  const proxyOptions = config?.proxy || DEFAULT_PROXY_CONFIG;
  const locale = config?.driver?.locale || 'en-US';
  const threshold = options.threshold ?? config?.driver?.dedupThreshold ?? 0.98;
  const matrix = planCaptureMatrix({
    viewports: options.viewports,
    themes: options.themes,
    fontScales: options.fontScales,
    states: options.states,
  });

  let mode = 'crawl';
  if (options.replay || options.scenarios) mode = 'replay';
  if (options.crawl && mode === 'replay') throw new Error('capture cannot both crawl and replay');

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runDir = path.resolve(
    options.runDir
      || path.join(config?.workDir || path.join(os.tmpdir(), 'ptal-capture'), `capture-${stamp}`),
  );
  const outputDir = path.resolve(options.out || path.join(runDir, 'design-review-shots'));
  fs.mkdirSync(runDir, { recursive: true });

  let scenarioPath = options.scenarios ? path.resolve(options.scenarios) : '';
  if (mode === 'replay' && !scenarioPath) {
    const candidate = path.join(runDir, 'scenarios.md');
    if (fs.existsSync(candidate)) scenarioPath = candidate;
    else throw new Error('capture replay needs --scenarios <file> (or <runDir>/scenarios.md)');
  }

  const requests = [];
  const fetchImpl = recordingFetch(options.fetchImpl || defaultGet, requests);
  let server = null;
  let session = options.session || null;
  let openedSession = false;
  let baseUrl = targetUrl(config, options.url);

  try {
    if (!baseUrl && config?.target?.frontend?.mode === 'static') {
      const dir = config.target.frontend.dir;
      if (!dir || !fs.existsSync(dir)) throw new Error(`static frontend dir not found: ${dir}`);
      server = startReadOnlyStaticServer(dir);
      baseUrl = await server.listen();
    }
    if (!baseUrl) {
      throw new Error('capture needs --url, a direct target.url, a frontend url, or a static frontend dir');
    }
    let origin;
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      throw new Error(`capture url is not absolute: ${baseUrl}`);
    }

    let visits;
    let skippedWrites = [];
    let skippedClicks = [];
    if (mode === 'crawl') {
      const crawled = await crawl({
        baseUrl,
        depth: options.depth,
        maxPages: options.maxPages,
        writeMethods,
        fetchImpl,
      });
      if (!crawled.pages.length) throw new Error('capture crawl found no pages');
      visits = planCrawlVisits(crawled.pages);
      skippedWrites = crawled.skippedWrites;
    } else {
      const script = fs.readFileSync(scenarioPath, 'utf8');
      const steps = parseScenarioScript(script);
      const replayed = await resolveReplay(steps, origin, { fetchImpl, writeMethods });
      visits = replayed.visits;
      skippedWrites = replayed.skippedWrites;
      skippedClicks = replayed.skippedClicks;
    }

    if (requests.some((request) => request.method !== 'GET')) {
      throw new Error('capture sent a write method');
    }

    if (!session) {
      session = await createPlaywrightSession({
        locale,
        proxyOptions,
        faultsLogPath: path.join(runDir, 'faults.jsonl'),
      });
      openedSession = true;
    }

    clearCaptureShots(runDir);
    const shots = [];
    for (const cell of matrix) {
      const slot = slotId(cell);
      const slotDir = path.join(runDir, 'shots', slot);
      for (const visit of visits) {
        const shot = await session.shoot({
          url: visit.url,
          route: visit.path,
          title: visit.title,
          html: visit.html || '',
          viewport: cell.viewport,
          colorScheme: cell.colorScheme,
          fontScale: cell.fontScale,
          state: cell.state,
          preset: cell.preset,
          slot,
          locale,
        });
        const png = Buffer.isBuffer(shot?.png) ? shot.png : Buffer.from(shot?.png || []);
        if (!png.length) throw new Error(`capture screenshot returned no png for ${visit.path}`);
        const transition = visit.transition
          ? { ...visit.transition, ts: new Date().toISOString() }
          : null;
        const name = visit.name;
        const visibleText = String(shot.visibleText != null ? shot.visibleText : visit.title || visit.path).slice(0, 8000);
        const meta = {
          name,
          slot,
          url: visit.url,
          route: visit.path,
          viewport: resolveViewport(cell.viewport),
          locale,
          colorScheme: cell.colorScheme,
          fontScale: cell.fontScale,
          captureState: cell.state,
          activeFaultPreset: cell.preset === 'off' ? null : cell.preset,
          pendingFailNextRules: null,
          lastAction: transition,
          prevShot: visit.prevShot,
          transition,
          scroll: shot.scroll ?? null,
          recentNetwork: [],
          errorCount: 0,
          layoutAudit: Array.isArray(shot.layoutAudit) ? shot.layoutAudit : [],
          alerts: Array.isArray(shot.alerts) ? shot.alerts : [],
          visibleText,
        };
        const file = writeShot(slotDir, name, png, meta);
        shots.push({
          slot,
          name,
          route: visit.path,
          viewport: cell.viewport,
          colorScheme: cell.colorScheme,
          fontScale: cell.fontScale,
          state: cell.state,
          preset: cell.preset,
          file: relPosix(runDir, file),
        });
      }
    }

    fs.rmSync(outputDir, { recursive: true, force: true });
    const graph = buildNavGraph({ inputDir: runDir, outputDir, threshold });
    const coverage = coverageOf(shots);
    const capturePath = path.join(runDir, 'capture.json');
    const report = {
      version: CAPTURE_VERSION,
      kind: CAPTURE_KIND,
      mode,
      runDir,
      outputDir,
      indexPath: path.join(outputDir, 'INDEX.md'),
      graphPath: graph.graphPath,
      scenarioPath: scenarioPath || null,
      baseUrl,
      targetMode: config?.target?.mode || null,
      matrix,
      pages: visits.map((visit) => visit.path),
      skippedWrites,
      skippedClicks,
      requests,
      coverage,
      shotCount: shots.length,
      uniqueCount: graph.uniqueCount,
      duplicateCount: graph.duplicateCount,
      shots,
    };
    fs.writeFileSync(capturePath, `${JSON.stringify(report, null, 2)}\n`);
    return { ...report, capturePath, graph };
  } finally {
    if (openedSession && session) await session.close();
    if (server) await server.close();
  }
}

function takeValue(args, index, flag) {
  const value = args[index];
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

function integerArg(value, flag, min) {
  if (!/^\d+$/.test(String(value))) throw new Error(`${flag} expects an integer (got ${value})`);
  const number = Number(value);
  if (number < min) throw new Error(`${flag} must be >= ${min}`);
  return number;
}

function numberList(value, flag) {
  const parts = String(value).split(',').map((part) => part.trim()).filter(Boolean);
  if (!parts.length) throw new Error(`${flag} requires a value`);
  return parts.map((part) => {
    const number = Number(part);
    if (!Number.isFinite(number) || number <= 0) {
      throw new Error(`${flag} values must be positive numbers (got ${part})`);
    }
    return number;
  });
}

function stringList(value, flag) {
  const parts = String(value).split(',').map((part) => part.trim()).filter(Boolean);
  if (!parts.length) throw new Error(`${flag} requires a value`);
  return parts;
}

function thresholdArg(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > 1) {
    throw new Error(`--threshold must be a number between 0 and 1 (got ${value})`);
  }
  return number;
}

export function parseCaptureArgs(args = []) {
  const options = {
    help: false,
    dir: process.cwd(),
    configPath: '',
    url: '',
    runDir: '',
    out: '',
    scenarios: '',
    replay: false,
    crawl: false,
    fromShots: false,
    viewports: undefined,
    themes: undefined,
    fontScales: undefined,
    states: undefined,
    depth: undefined,
    maxPages: undefined,
    threshold: undefined,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--dir') options.dir = takeValue(args, ++i, '--dir');
    else if (arg === '--config') options.configPath = takeValue(args, ++i, '--config');
    else if (arg === '--url') options.url = takeValue(args, ++i, '--url');
    else if (arg === '--run-dir') options.runDir = takeValue(args, ++i, '--run-dir');
    else if (arg === '--out') options.out = takeValue(args, ++i, '--out');
    else if (arg === '--scenarios') options.scenarios = takeValue(args, ++i, '--scenarios');
    else if (arg === '--replay') options.replay = true;
    else if (arg === '--crawl') options.crawl = true;
    else if (arg === '--from-shots') options.fromShots = true;
    else if (arg === '--viewports') options.viewports = stringList(takeValue(args, ++i, '--viewports'), '--viewports');
    else if (arg === '--themes') options.themes = stringList(takeValue(args, ++i, '--themes'), '--themes');
    else if (arg === '--font-scales') {
      options.fontScales = numberList(takeValue(args, ++i, '--font-scales'), '--font-scales');
    } else if (arg === '--states') options.states = stringList(takeValue(args, ++i, '--states'), '--states');
    else if (arg === '--depth') options.depth = integerArg(takeValue(args, ++i, '--depth'), '--depth', 0);
    else if (arg === '--max-pages') options.maxPages = integerArg(takeValue(args, ++i, '--max-pages'), '--max-pages', 1);
    else if (arg === '--threshold') options.threshold = thresholdArg(takeValue(args, ++i, '--threshold'));
    else throw new Error(`unknown capture argument "${arg}"`);
  }
  if (options.crawl && (options.replay || options.scenarios)) {
    throw new Error('capture cannot both crawl and replay');
  }
  return options;
}

export async function cmdCapture(args = []) {
  const options = parseCaptureArgs(args);
  if (options.help) {
    console.log(CAPTURE_HELP);
    return null;
  }
  if (options.fromShots) {
    const { cmdGraph } = await import('./harness.mjs');
    const passthrough = args.filter((arg) => arg !== '--from-shots');
    return await cmdGraph(passthrough);
  }
  const result = await capture(options);
  const states = result.matrix
    .filter((cell, index, list) => list.findIndex((item) => item.state === cell.state) === index)
    .map((cell) => `${cell.state} (${cell.preset})`)
    .join(', ');
  console.log(`[ptal] capture ${result.mode} wrote ${result.shotCount} shots (${result.coverage.viewports.length} viewports, ${result.coverage.themes.length} themes)`);
  console.log(`  Run:        ${result.runDir}`);
  console.log(`  Viewports:  ${result.coverage.viewports.join(', ')}`);
  console.log(`  Themes:     ${result.coverage.themes.join(', ')}`);
  console.log(`  Font scales:${result.coverage.fontScales.map((scale) => ` ${scale}`).join(',')}`);
  console.log(`  States:     ${states}`);
  console.log(`  Pages:      ${result.pages.join(', ') || '(none)'}`);
  console.log(`  GET:        ${result.requests.length}`);
  console.log(`  Writes:     ${result.requests.filter((request) => request.method !== 'GET').length}`);
  console.log(`  Unique:     ${result.uniqueCount}`);
  console.log(`  Duplicates: ${result.duplicateCount}`);
  console.log(`  Index:      ${result.indexPath}`);
  console.log(`  Graph:      ${result.graphPath}`);
  if (result.targetMode === 'direct') {
    console.log('[ptal] capture sends GET only and does not submit forms');
  }
  return result;
}
