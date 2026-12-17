import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { NAV_GRAPH_FILENAME, NAV_GRAPH_KIND } from '../src/graph.mjs';
import {
  CAPTURE_KIND,
  capture,
  cmdCapture,
  parseScenarioScript,
  planCaptureMatrix,
} from '../src/capture.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(repoRoot, 'bin', 'autoqa.mjs');
const catalogRoot = path.join(repoRoot, 'examples', 'catalog');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}

function makeTestPng(width, height, pixelFn) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rawRows = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    rawRows[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a = 255] = pixelFn(x, y);
      const p = rowStart + 1 + x * 4;
      rawRows[p] = r;
      rawRows[p + 1] = g;
      rawRows[p + 2] = b;
      rawRows[p + 3] = a;
    }
  }
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(rawRows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function paint(input) {
  const dark = input.colorScheme === 'dark';
  const wide = String(input.viewport).includes('desktop');
  const width = wide ? 32 : 16;
  const height = 16;
  const routeBit = input.route === '/' ? 40 : 170;
  return makeTestPng(width, height, (x) => [
    dark ? 12 + x : 230,
    routeBit,
    wide ? 30 : 210,
    255,
  ]);
}

function memoryFetch(pages, calls) {
  return async (url, init) => {
    const method = String(init?.method || 'GET').toUpperCase();
    const pathname = new URL(url).pathname.replace(/\/$/, '') || '/';
    const pathKey = pathname === '' ? '/' : pathname;
    calls.push({ method, path: pathKey });
    if (method !== 'GET') throw new Error(`refusing ${method}`);
    const body = pages[pathKey];
    return {
      status: body == null ? 404 : 200,
      headers: { get() { return null; } },
      async text() {
        return body ?? 'not found';
      },
    };
  };
}

function sessionFor(calls) {
  return {
    async shoot(input) {
      calls.push({
        viewport: input.viewport,
        colorScheme: input.colorScheme,
        fontScale: input.fontScale,
        state: input.state,
        preset: input.preset,
        route: input.route,
      });
      return {
        png: paint(input),
        visibleText: input.title || input.route,
        alerts: [],
        layoutAudit: [],
      };
    },
  };
}

function readMetas(runDir) {
  const root = path.join(runDir, 'shots');
  const metas = [];
  for (const slot of fs.readdirSync(root)) {
    const dir = path.join(root, slot);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.meta.json')) continue;
      metas.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
    }
  }
  return metas;
}

const CRAWL_PAGES = {
  '/': '<title>Home</title><a href="/items">Items</a><a href="/items">Again</a><form action="/api/save" method="post"><button>Save</button></form>',
  '/items': '<title>Items</title><a href="/">Home</a>',
};

test('default matrix is two viewports, two themes, two font scales, and the fault states', () => {
  const cells = planCaptureMatrix();
  assert.deepEqual([...new Set(cells.map((cell) => cell.viewport))], ['iphone-15', 'desktop-1440']);
  assert.deepEqual([...new Set(cells.map((cell) => cell.colorScheme))], ['light', 'dark']);
  assert.deepEqual([...new Set(cells.map((cell) => cell.fontScale))], [1, 1.25]);
  assert.deepEqual(
    cells
      .filter((cell) => cell.viewport === 'iphone-15' && cell.colorScheme === 'light' && cell.fontScale === 1)
      .map((cell) => [cell.state, cell.preset]),
    [
      ['ready', 'off'],
      ['empty', 'offline'],
      ['loading', 'slow'],
      ['error', 'html-502'],
    ],
  );
  assert.equal(cells.length, 2 * 2 * 2 * 4);
});

test('scenario parser accepts open and GET clicks and refuses writes', () => {
  assert.deepEqual(parseScenarioScript('# note\n- open /\n- click "Sign in"\nPlease ignore this prose.\n'), [
    { command: 'open', path: '/' },
    { command: 'click', target: 'Sign in' },
  ]);
  assert.deepEqual(parseScenarioScript(JSON.stringify(['open /items', { command: 'click', target: 'Next' }])), [
    { command: 'open', path: '/items' },
    { command: 'click', target: 'Next' },
  ]);
  assert.throws(() => parseScenarioScript('open /\nfill @1 hello\n'), /does not run "fill"/);
  assert.throws(() => parseScenarioScript('open /\nsubmit\n'), /does not run "submit"/);
  assert.throws(() => parseScenarioScript('Just a paragraph.\n'), /no open or click/);
});

test('one crawl writes a deduplicated bundle and graph across 2 viewports and 2 themes', async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-capture-crawl-'));
  const fetches = [];
  const shots = [];
  try {
    const result = await capture({
      url: 'http://127.0.0.1:9/',
      runDir,
      fetchImpl: memoryFetch(CRAWL_PAGES, fetches),
      session: sessionFor(shots),
    });

    assert.equal(result.kind, CAPTURE_KIND);
    assert.equal(result.mode, 'crawl');
    assert.deepEqual(result.pages, ['/', '/items']);
    assert.deepEqual(fetches.map((call) => `${call.method} ${call.path}`), ['GET /', 'GET /items']);
    assert.ok(fetches.every((call) => call.method === 'GET'));
    assert.deepEqual(result.skippedWrites, [{ method: 'POST', path: '/api/save' }]);
    assert.equal(result.requests.some((request) => request.path === '/api/save'), false);

    const viewports = new Set(result.coverage.viewports);
    const themes = new Set(result.coverage.themes);
    assert.equal(viewports.size, 2);
    assert.equal(themes.has('light') && themes.has('dark'), true);
    assert.deepEqual(result.coverage.fontScales, [1, 1.25]);
    assert.deepEqual(result.coverage.states, ['ready', 'empty', 'loading', 'error']);

    const cells = 2 * 2 * 2 * 4;
    assert.equal(result.shots.length, 2 * cells);
    assert.equal(result.graph.totalScanned, result.shots.length);
    // Font-scale pairs are the same pixels, so dedup keeps one of each pair.
    assert.ok(result.graph.duplicateCount >= result.shots.length / 2);
    assert.ok(result.graph.uniqueCount < result.graph.totalScanned);
    assert.equal(result.graph.kind, NAV_GRAPH_KIND);
    assert.equal(fs.existsSync(result.indexPath), true);
    assert.equal(fs.existsSync(result.graphPath), true);
    assert.equal(path.basename(result.graphPath), NAV_GRAPH_FILENAME);

    const index = fs.readFileSync(result.indexPath, 'utf8');
    assert.match(index, /iphone-15/);
    assert.match(index, /desktop-1440/);
    const bundled = fs.readdirSync(result.outputDir).filter((name) => name.endsWith('.meta.json'));
    const schemes = new Set(bundled.map((name) => {
      const meta = JSON.parse(fs.readFileSync(path.join(result.outputDir, name), 'utf8'));
      return meta.colorScheme;
    }));
    assert.equal(schemes.has('light') && schemes.has('dark'), true);

    const onDisk = JSON.parse(fs.readFileSync(result.capturePath, 'utf8'));
    assert.deepEqual(onDisk.coverage.viewports, result.coverage.viewports);
    assert.deepEqual(onDisk.coverage.themes, ['light', 'dark']);

    const metas = readMetas(runDir);
    assert.equal(metas.length, result.shots.length);
    assert.ok(metas.some((meta) => meta.fontScale === 1.25 && meta.viewport.name === 'desktop-1440'));
    assert.ok(metas.some((meta) => meta.captureState === 'ready' && meta.activeFaultPreset === null));
    assert.ok(metas.some((meta) => meta.captureState === 'empty' && meta.activeFaultPreset === 'offline'));
    assert.ok(metas.some((meta) => meta.captureState === 'loading' && meta.activeFaultPreset === 'slow'));
    assert.ok(metas.some((meta) => meta.captureState === 'error' && meta.activeFaultPreset === 'html-502'));
    const home = metas.find((meta) => meta.route === '/' && meta.colorScheme === 'light');
    assert.equal(home.prevShot, null);
    assert.equal(home.transition, null);
    const items = metas.find((meta) => meta.route === '/items' && meta.slot === home.slot);
    assert.equal(items.prevShot, home.name);
    assert.equal(items.transition.label, 'open /items');

    const opens = result.graph.edges.filter((edge) => edge.action === 'open /items');
    assert.ok(opens.length >= 1);
    assert.ok(opens.every((edge) => edge.count >= 2));
    const entryRoutes = result.graph.entryPoints.map((id) => result.graph.nodes.find((node) => node.id === id).route);
    const deadRoutes = result.graph.deadEnds.map((id) => result.graph.nodes.find((node) => node.id === id).route);
    assert.ok(entryRoutes.length >= 1 && entryRoutes.every((route) => route === '/'));
    assert.ok(deadRoutes.length >= 1 && deadRoutes.every((route) => route === '/items'));
    const slots = result.graph.nodes.flatMap((node) => node.slots);
    assert.ok(slots.some((slot) => slot.includes('iphone-15') && slot.includes('-light-')));
    assert.ok(slots.some((slot) => slot.includes('desktop-1440') && slot.includes('-dark-')));
    assert.equal(shots.length, result.shots.length);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('replay follows GET clicks, skips writes, and does not crawl other links', async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-capture-replay-'));
  const scenario = path.join(runDir, 'scenario.md');
  const fetches = [];
  const pages = {
    '/': `${CRAWL_PAGES['/']}<a href="/secret">Secret</a><a href="/nope" data-method="POST">Create</a>`,
    '/items': '<title>Items</title>',
    '/secret': '<title>Secret</title>',
  };
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(scenario, ['open /', 'click Create', 'click Save', 'click Items', ''].join('\n'));
  try {
    const result = await capture({
      url: 'http://127.0.0.1:9/',
      runDir,
      scenarios: scenario,
      fetchImpl: memoryFetch(pages, fetches),
      session: sessionFor([]),
      viewports: ['iphone-15', 'desktop-1440'],
      themes: ['light', 'dark'],
      fontScales: [1],
      states: ['ready'],
    });
    assert.equal(result.mode, 'replay');
    assert.deepEqual(result.pages, ['/', '/items']);
    assert.deepEqual(fetches.map((call) => `${call.method} ${call.path}`), ['GET /', 'GET /items']);
    assert.equal(fetches.some((call) => call.path === '/secret' || call.path === '/nope' || call.path === '/api/save'), false);
    assert.deepEqual(
      result.skippedClicks.map((click) => `${click.target} ${click.reason}`),
      ['Create write', 'Save not-navigation'],
    );
    assert.equal(new Set(result.coverage.viewports).size, 2);
    assert.equal(new Set(result.coverage.themes).size, 2);
    assert.equal(result.graph.edges.some((edge) => edge.action === 'click Items'), true);
    assert.equal(fs.existsSync(path.join(result.outputDir, NAV_GRAPH_FILENAME)), true);
    const items = readMetas(runDir).find((meta) => meta.route === '/items');
    assert.equal(items.transition.action, 'click');
    assert.equal(items.prevShot.endsWith('root') || items.prevShot.includes('root'), true);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('fault presets change the captured empty, loading, and error states', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-capture-fault-'));
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(path.join(dir, 'public'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'public', 'index.html'),
    `<!doctype html><html><head><title>Fault</title></head><body>
<p id="out">loading</p>
<script>
fetch('/api/items').then((response) => response.text()).then((text) => {
  document.getElementById('out').textContent = text.slice(0, 180);
}).catch(() => { document.getElementById('out').textContent = 'dropped'; });
</script>
</body></html>`,
  );
  fs.writeFileSync(
    path.join(dir, 'autoqa.config.mjs'),
    `export default {\n  name: 'fault-capture',\n  target: { frontend: { mode: 'static', dir: './public' } },\n  proxy: { apiPrefixes: ['/api/'] },\n};\n`,
  );
  try {
    const result = await capture({
      configPath: path.join(dir, 'autoqa.config.mjs'),
      runDir,
      maxPages: 1,
      viewports: ['iphone-15'],
      themes: ['light'],
      fontScales: [1],
      states: ['ready', 'empty', 'loading', 'error'],
    });
    assert.ok(result.requests.every((request) => request.method === 'GET'));
    const byState = Object.fromEntries(readMetas(runDir).map((meta) => [meta.captureState, meta]));
    assert.equal(byState.ready.activeFaultPreset, null);
    assert.match(byState.ready.visibleText, /not found/);
    assert.equal(byState.empty.activeFaultPreset, 'offline');
    assert.match(byState.empty.visibleText, /dropped/);
    assert.equal(byState.loading.activeFaultPreset, 'slow');
    assert.match(byState.loading.visibleText, /loading/);
    assert.doesNotMatch(byState.loading.visibleText, /not found/);
    assert.equal(byState.error.activeFaultPreset, 'html-502');
    assert.match(byState.error.visibleText, /502/);
    assert.equal(byState.ready.fontScale, 1);
    assert.equal(byState.ready.colorScheme, 'light');
    assert.equal(fs.existsSync(result.graphPath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('capture CLI writes the catalog bundle across 2 viewports and 2 themes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-capture-cli-'));
  fs.cpSync(catalogRoot, dir, { recursive: true });
  const runDir = path.join(dir, 'run');
  try {
    const help = spawnSync(process.execPath, [binPath, 'capture', '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /without QA testers/);
    assert.match(help.stdout, /iphone-15,desktop-1440/);
    assert.match(help.stdout, /font scales/);

    const listed = spawnSync(process.execPath, [binPath, 'help'], { encoding: 'utf8' });
    assert.match(listed.stdout, /capture \[--config <path>\]/);
    assert.match(listed.stdout, /nav-graph\.json/);

    const bad = spawnSync(process.execPath, [binPath, 'capture', '--themes', 'sepia'], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /unknown theme "sepia"/);

    const both = spawnSync(process.execPath, [binPath, 'capture', '--crawl', '--replay'], { encoding: 'utf8' });
    assert.equal(both.status, 1);
    assert.match(both.stderr, /cannot both crawl and replay/);

    const run = spawnSync(
      process.execPath,
      [
        binPath,
        'capture',
        '--config',
        path.join(dir, 'autoqa.config.mjs'),
        '--run-dir',
        runDir,
        '--max-pages',
        '1',
        '--font-scales',
        '1',
        '--states',
        'ready',
        '--viewports',
        'iphone-15,desktop-1440',
        '--themes',
        'light,dark',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /2 viewports, 2 themes/);
    assert.match(run.stdout, /Writes:\s+0/);

    const report = JSON.parse(fs.readFileSync(path.join(runDir, 'capture.json'), 'utf8'));
    assert.deepEqual(report.coverage.viewports, ['iphone-15', 'desktop-1440']);
    assert.deepEqual(report.coverage.themes, ['light', 'dark']);
    assert.deepEqual(report.coverage.fontScales, [1]);
    assert.equal(report.mode, 'crawl');
    assert.equal(report.shotCount, 4);
    assert.ok(report.requests.every((request) => request.method === 'GET'));
    assert.equal(report.requests.some((request) => request.method !== 'GET'), false);
    assert.ok(report.skippedWrites.some((item) => item.method === 'POST'));
    assert.equal(fs.existsSync(path.join(runDir, 'design-review-shots', 'INDEX.md')), true);
    assert.equal(fs.existsSync(path.join(runDir, 'design-review-shots', NAV_GRAPH_FILENAME)), true);
    const graph = JSON.parse(fs.readFileSync(path.join(runDir, 'design-review-shots', NAV_GRAPH_FILENAME), 'utf8'));
    assert.equal(graph.kind, NAV_GRAPH_KIND);
    assert.equal(graph.totalScanned, 4);
    const slots = graph.nodes.flatMap((node) => node.slots);
    assert.ok(slots.some((slot) => slot.includes('iphone-15')));
    assert.ok(slots.some((slot) => slot.includes('desktop-1440')));
    assert.ok(slots.some((slot) => slot.includes('-light-')));
    assert.ok(slots.some((slot) => slot.includes('-dark-')));

    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    assert.equal(pkg.exports['./capture'], './src/capture.mjs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cmdCapture help does not crawl', async () => {
  const previous = [];
  const log = console.log;
  console.log = (...args) => previous.push(args.join(' '));
  try {
    const result = await cmdCapture(['--help']);
    assert.equal(result, null);
    assert.match(previous.join('\n'), /GET only/);
  } finally {
    console.log = log;
  }
});
