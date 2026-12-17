import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import {
  computeImageFingerprint,
  curateScreenshots,
  hammingSimilarity,
  parsePngRaw,
} from '../src/dedup.mjs';
import {
  VIEWPORT_PRESETS,
  commandReadsStdin,
  createErrorLog,
  createNetlogBuffer,
  fetchScreenshotFaultMetadata,
  formatBatchReport,
  formatInspectLine,
  formatStaleRefMessage,
  parseBatchSteps,
  parseCommand,
  parseRefToken,
  resolveBatchInput,
  resolveViewport,
  screenshotFaultMetadata,
  startDriverServer,
} from '../src/driver.mjs';

const driverPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/driver.mjs');

// Minimal pure-Node valid RGBA PNG generator for deterministic dedup tests.
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rawRows = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    rawRows[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = pixelFn(x, y);
      const p = rowStart + 1 + x * 4;
      rawRows[p] = r;
      rawRows[p + 1] = g;
      rawRows[p + 2] = b;
      rawRows[p + 3] = a;
    }
  }

  const idat = zlib.deflateSync(rawRows);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

test('parseCommand and parseRefToken handle @refs, boolean flags, and value flags', () => {
  const c1 = parseCommand(['click', '@3', '--exact']);
  assert.equal(c1.action, 'click');
  assert.deepEqual(c1.words, ['@3']);
  assert.equal(c1.flags.exact, true);
  assert.equal(parseRefToken(c1.words[0]), 3);

  const c2 = parseCommand(['fill', '@12', 'hello world']);
  assert.equal(c2.action, 'fill');
  assert.equal(parseRefToken(c2.words[0]), 12);
  assert.equal(c2.words[1], 'hello world');

  const c3 = parseCommand(['click', 'Save', '--nth', '1', '--role=button']);
  assert.equal(c3.flags.nth, '1');
  assert.equal(c3.flags.role, 'button');
  assert.equal(parseRefToken('Save'), null);

  const c4 = parseCommand(['errors', '--all']);
  assert.equal(c4.flags.all, true);
});

test('resolveViewport resolves all built-in presets and custom WxH strings', () => {
  for (const name of ['iphone-se', 'iphone-15', 'pixel-8', 'desktop-1440']) {
    const vp = resolveViewport(name);
    assert.equal(vp.width, VIEWPORT_PRESETS[name].width);
    assert.equal(vp.height, VIEWPORT_PRESETS[name].height);
  }
  const custom = resolveViewport('1280x800');
  assert.equal(custom.width, 1280);
  assert.equal(custom.height, 800);
  assert.equal(custom.isMobile, false);

  assert.throws(() => resolveViewport('not-a-viewport'), /Unknown viewport/);
});

test('formatInspectLine renders ref, role, text, placeholder, state, and rect cleanly', () => {
  const line = formatInspectLine({
    ref: 4,
    role: 'textarea',
    ariaLabel: 'Notes',
    placeholder: 'Add details',
    value: 'Draft',
    disabled: true,
    rect: { x: 16, y: 240, width: 358, height: 88 },
  });
  assert.match(line, /^@4\s+textarea/);
  assert.match(line, /label="Notes"/);
  assert.match(line, /ph="Add details"/);
  assert.match(line, /value="Draft"/);
  assert.match(line, /\[disabled\]/);
  assert.match(line, /\(16,240 358x88\)/);
});

test('createNetlogBuffer tracks bounded ring buffer and X-AutoQA-Fault attribution', () => {
  const buf = createNetlogBuffer(3);
  buf.push({ method: 'GET', url: 'http://127.0.0.1:8199/api/a', status: 200, durationMs: 12 });
  buf.push({
    method: 'POST',
    url: 'http://127.0.0.1:8199/api/b',
    status: 500,
    durationMs: 5,
    injected: true,
    faultReason: 'write-500',
    errorPreview: '{"error":{"code":"internal"}}',
  });
  buf.push({ method: 'GET', url: 'http://127.0.0.1:8199/api/c', status: 404, durationMs: 8 });
  buf.push({ method: 'GET', url: 'http://127.0.0.1:8199/api/d', status: 200, durationMs: 4 });

  assert.equal(buf.size(), 3); // evicted /api/a
  const errors = buf.list({ errorsOnly: true });
  assert.equal(errors.length, 2);
  assert.equal(errors[0].injected, true);
  assert.equal(errors[0].faultReason, 'write-500');
  assert.equal(errors[1].injected, false);
});

test('createNetlogBuffer keeps a small JSON write body and drops anything else', () => {
  const buf = createNetlogBuffer();
  buf.push({ method: 'POST', url: 'http://127.0.0.1/api/cart', status: 200, json: { count: 1 } });
  assert.deepEqual(buf.recent(1)[0].json, { count: 1 });
  buf.push({ method: 'GET', url: 'http://127.0.0.1/api/cart', status: 200 });
  assert.equal(buf.recent(1)[0].json, null);
  buf.push({ method: 'POST', url: 'http://127.0.0.1/api/cart', status: 200, json: { blob: 'x'.repeat(3000) } });
  assert.equal(buf.recent(1)[0].json, null);
});

test('createErrorLog supports non-draining --all and cursor-based --since-last reads', () => {
  const log = createErrorLog();
  log.push('console: first');
  log.push('500 POST /api/save');

  // --all never drains
  assert.deepEqual(log.read({ all: true }), ['console: first', '500 POST /api/save']);
  assert.deepEqual(log.read({ all: true }), ['console: first', '500 POST /api/save']);

  // cursor-based read advances cursor without wiping history
  assert.deepEqual(log.read({ all: false }), ['console: first', '500 POST /api/save']);
  assert.deepEqual(log.read({ all: false }), []);
  log.push('console: third');
  assert.deepEqual(log.read({ all: false }), ['console: third']);
  assert.equal(log.read({ all: true }).length, 3);
});

test('screenshot fault metadata is null on normal slots and includes preset plus fail-next rules on chaos slots', async () => {
  const pending = [{ id: 4, method: 'POST', path: '/api/orders', outcome: 'html-502', remaining: 1 }];

  assert.deepEqual(
    screenshotFaultMetadata({
      faultInjected: false,
      activeFaultPreset: 'write-500',
      pendingFailNextRules: pending,
    }),
    { activeFaultPreset: null, pendingFailNextRules: null },
  );

  // A global /_autoqa/faults body must not leak onto a slot screenshot.
  assert.deepEqual(screenshotFaultMetadata({ config: { preset: 'flaky' }, pendingRules: pending }), {
    activeFaultPreset: null,
    pendingFailNextRules: null,
  });
  assert.deepEqual(screenshotFaultMetadata(null), { activeFaultPreset: null, pendingFailNextRules: null });

  assert.deepEqual(
    screenshotFaultMetadata({
      faultInjected: true,
      activeFaultPreset: 'off',
      pendingFailNextRules: pending,
    }),
    { activeFaultPreset: 'off', pendingFailNextRules: pending },
  );
  assert.deepEqual(screenshotFaultMetadata({ faultInjected: true, activeFaultPreset: 'slow' }), {
    activeFaultPreset: 'slow',
    pendingFailNextRules: [],
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const slot = url.searchParams.get('slot');
    let body;
    if (slot === 'chaos') {
      body = { slot, faultInjected: true, activeFaultPreset: 'write-500', pendingFailNextRules: pending };
    } else if (slot === 'broken') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'nope' }));
      return;
    } else if (slot === 'legacy') {
      body = { config: { preset: 'flaky' }, pendingRules: pending };
    } else {
      body = { slot, faultInjected: false, activeFaultPreset: null, pendingFailNextRules: null };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const controlUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.deepEqual(await fetchScreenshotFaultMetadata(controlUrl, 'user-primary'), {
      activeFaultPreset: null,
      pendingFailNextRules: null,
    });
    assert.deepEqual(await fetchScreenshotFaultMetadata(controlUrl, 'chaos'), {
      activeFaultPreset: 'write-500',
      pendingFailNextRules: pending,
    });
    assert.deepEqual(await fetchScreenshotFaultMetadata(controlUrl, 'legacy'), {
      activeFaultPreset: null,
      pendingFailNextRules: null,
    });
    assert.deepEqual(await fetchScreenshotFaultMetadata(controlUrl, 'broken'), {
      activeFaultPreset: null,
      pendingFailNextRules: null,
    });
    assert.deepEqual(await fetchScreenshotFaultMetadata('', 'chaos'), {
      activeFaultPreset: null,
      pendingFailNextRules: null,
    });
    assert.deepEqual(await fetchScreenshotFaultMetadata('http://127.0.0.1', ''), {
      activeFaultPreset: null,
      pendingFailNextRules: null,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('curateScreenshots deduplicates identical/near-identical PNGs and generates INDEX.md', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-dedup-test-'));
  const slotDir = path.join(runDir, 'shots', 'user-primary');
  fs.mkdirSync(slotDir, { recursive: true });

  const homeImgA = makeTestPng(32, 32, (x, y) => [x * 8, y * 8, 120, 255]);
  const homeImgDup = Buffer.from(homeImgA);
  const settingsImg = makeTestPng(32, 32, (x, y) => (x < 16 ? [240, 240, 240, 255] : [20, 20, 20, 255]));

  // Verify PNG decoder + perceptual similarity directly
  const parsed = parsePngRaw(homeImgA);
  assert.equal(parsed.width, 32);
  assert.equal(parsed.height, 32);
  const fpA = computeImageFingerprint(homeImgA);
  const fpSettings = computeImageFingerprint(settingsImg);
  assert.equal(hammingSimilarity(fpA.bits, fpA.bits), 1);
  assert.ok(hammingSimilarity(fpA.bits, fpSettings.bits) < 0.85);

  fs.writeFileSync(path.join(slotDir, '01-home.png'), homeImgA);
  fs.writeFileSync(
    path.join(slotDir, '01-home.meta.json'),
    JSON.stringify({
      slot: 'user-primary',
      route: '/home',
      viewport: { name: 'iphone-15' },
      activeFaultPreset: 'off',
      layoutAudit: [
        { rule: 'mid-word-wrap', severity: 'error', message: 'Single word "PREMIUM" wrapped across 2 lines' },
      ],
    }),
  );

  fs.writeFileSync(path.join(slotDir, '02-home-dup.png'), homeImgDup);
  // Same route, fault preset, and audit warnings as 01-home: a real duplicate still collapses.
  fs.writeFileSync(
    path.join(slotDir, '02-home-dup.meta.json'),
    JSON.stringify({
      slot: 'user-primary',
      route: '/home',
      viewport: { name: 'iphone-15' },
      activeFaultPreset: 'off',
      layoutAudit: [
        { rule: 'mid-word-wrap', severity: 'error', message: 'Single word "PREMIUM" wrapped across 2 lines' },
      ],
    }),
  );

  fs.writeFileSync(path.join(slotDir, '03-settings.png'), settingsImg);
  fs.writeFileSync(
    path.join(slotDir, '03-settings.meta.json'),
    JSON.stringify({ slot: 'user-primary', route: '/settings', viewport: { name: 'iphone-15' }, layoutAudit: [] }),
  );

  try {
    const manifest = curateScreenshots({ inputDir: runDir });
    assert.equal(manifest.totalScanned, 3);
    assert.equal(manifest.uniqueCount, 2);
    assert.equal(manifest.duplicateCount, 1);
    assert.equal(manifest.totalWarnings, 1);
    assert.deepEqual(manifest.routes, ['/home', '/settings']);
    assert.equal(fs.existsSync(manifest.indexPath), true);

    const indexMd = fs.readFileSync(manifest.indexPath, 'utf8');
    assert.match(indexMd, /# AutoQA Design Review & Visual QA Bundle/);
    assert.match(indexMd, /`\/home`/);
    assert.match(indexMd, /`\/settings`/);
    assert.match(indexMd, /mid-word-wrap/);
    assert.match(indexMd, /Collapsed Duplicates/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('parseBatchSteps accepts JSON argv, command strings, objects, and stdin lines', () => {
  assert.deepEqual(parseBatchSteps('[["open","/"],["fill","@1","hi"]]'), [
    ['open', '/'],
    ['fill', '@1', 'hi'],
  ]);
  assert.deepEqual(parseBatchSteps('["open /", "fill @1 \\"hello world\\""]'), [
    ['open', '/'],
    ['fill', '@1', 'hello world'],
  ]);
  assert.deepEqual(
    parseBatchSteps(JSON.stringify({ steps: [{ cmd: 'press', args: ['Enter'] }] })),
    [['press', 'Enter']],
  );
  assert.deepEqual(parseBatchSteps(JSON.stringify({ commands: [{ argv: ['click', '@2'] }] })), [
    ['click', '@2'],
  ]);
  assert.deepEqual(parseBatchSteps('open /\r\nfill @1 "hello world"\r\n# comment\r\n\r\nwhere\r\n'), [
    ['open', '/'],
    ['fill', '@1', 'hello world'],
    ['where'],
  ]);

  const rejoined = resolveBatchInput({
    words: ['[["open",', '"/"]]'],
    flags: {},
    stdin: 'where\n',
  });
  assert.deepEqual(rejoined.steps, [['open', '/']]);
  assert.equal(rejoined.jsonOut, false);

  const fromFlag = resolveBatchInput({ words: [], flags: { json: '[["where"]]' }, stdin: '' });
  assert.equal(fromFlag.jsonOut, true);
  assert.deepEqual(fromFlag.steps, [['where']]);

  const fromStdin = resolveBatchInput({ words: [], flags: {}, stdin: 'where\ninspect\n' });
  assert.deepEqual(fromStdin.steps, [['where'], ['inspect']]);

  assert.equal(commandReadsStdin(['batch']), true);
  assert.equal(commandReadsStdin(['batch', '--json']), true);
  assert.equal(commandReadsStdin(['batch', '[["where"]]']), false);
  assert.equal(commandReadsStdin(['batch', '--json', '[["where"]]']), false);
  assert.equal(commandReadsStdin(['open', '/']), false);
  assert.equal(commandReadsStdin(['note', '--json']), true);
  assert.equal(commandReadsStdin(['note', '--json', '{"id":"F-0001"}']), false);
  assert.equal(commandReadsStdin(['note', 'the button is wrong']), false);

  const clickThen = parseCommand(['click-then', '@3', '--after-ms', '150', '@2']);
  assert.equal(clickThen.action, 'click-then');
  assert.deepEqual(clickThen.words, ['@3', '@2']);
  assert.equal(clickThen.flags['after-ms'], '150');
  const doubleClick = parseCommand(['double-click', '@3', '--gap-ms', '50']);
  assert.equal(doubleClick.action, 'double-click');
  assert.equal(doubleClick.flags['gap-ms'], '50');

  assert.throws(() => parseBatchSteps('fill @1 "oops'), /unclosed quote/);
  assert.throws(() => parseBatchSteps('[{]'), /JSON parse error/);
  assert.throws(() => parseBatchSteps('# nothing\n'), /no steps/);

  const stale = formatStaleRefMessage(4, [
    {
      ref: 1,
      role: 'button',
      text: 'Save',
      disabled: false,
      rect: { x: 1, y: 2, width: 30, height: 44 },
    },
  ]);
  assert.match(stale, /ref @4 is stale/);
  assert.match(stale, /Current elements:/);
  assert.match(stale, /@1\s+button/);
  assert.match(stale, /"Save"/);

  const report = formatBatchReport(
    [
      { ok: true, command: ['where'], result: 'http://127.0.0.1/\nHome' },
      { ok: false, command: ['fill', '@9', 'x'], error: 'ref @9 is stale' },
    ],
    12,
    { planned: 5 },
  );
  assert.match(report, /batch: 1\/5 steps in 12ms/);
  const jsonReport = JSON.parse(
    formatBatchReport([{ ok: true, command: ['where'], result: 'ok' }], 4, { json: true, planned: 1 }),
  );
  assert.equal(jsonReport.ok, true);
  assert.equal(jsonReport.elapsedMs, 4);
});

function spawnDriver(args, stdinText) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [driverPath, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    const timer = setTimeout(() => child.kill(), 4000);
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
    if (stdinText === undefined) child.stdin.end();
    else child.stdin.end(stdinText);
  });
}

test('driver help lists batch, double-click, click-then, and stale refs', async () => {
  const result = await spawnDriver(['send']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /double-click/);
  assert.match(result.stdout, /click-then/);
  assert.match(result.stdout, /\bbatch\b/);
  assert.match(result.stdout, /stale @N/);
  assert.match(result.stdout, /note --json/);
});

function createFixturePage() {
  const origin = 'http://127.0.0.1:9';
  const routes = {
    '/': {
      title: 'Login',
      controls: [
        { id: 'email', role: 'email', text: '', ariaLabel: 'Email', placeholder: 'you@example.com', value: '' },
        { id: 'save', role: 'button', text: 'Save', value: '' },
        { id: 'back', role: 'button', text: 'Back', value: '' },
        { id: 'continue', role: 'button', text: 'Continue', value: '', navigatesTo: '/home' },
        { id: 'nope', role: 'button', text: 'Nope', value: '', disabled: true },
      ],
    },
    '/home': {
      title: 'Home',
      controls: [{ id: 'name', role: 'text', text: '', ariaLabel: 'Name', placeholder: 'Ada', value: '' }],
    },
  };
  let currentPath = '/';
  let stamped = false;
  const history = [];
  const clicks = [];
  const waits = [];
  const keys = [];

  function route() {
    return routes[currentPath] || { title: '', controls: [] };
  }

  function refLocator(n) {
    const api = {
      first() {
        return api;
      },
      async count() {
        if (!stamped) return 0;
        return n >= 1 && n <= route().controls.length ? 1 : 0;
      },
      async evaluate(fn) {
        const control = stamped ? route().controls[n - 1] : undefined;
        return fn({
          disabled: Boolean(control?.disabled),
          getAttribute(attr) {
            if (attr === 'aria-disabled') return control?.disabled ? 'true' : null;
            return null;
          },
        });
      },
      async click() {
        if (!stamped) throw new Error('detached');
        const control = route().controls[n - 1];
        if (!control) throw new Error('detached');
        clicks.push(control.id);
        if (control.navigatesTo) {
          history.push(currentPath);
          currentPath = control.navigatesTo;
          stamped = false;
        }
      },
      async fill(value) {
        if (!stamped) throw new Error('detached');
        const control = route().controls[n - 1];
        if (!control) throw new Error('detached');
        control.value = value;
      },
    };
    return api;
  }

  return {
    clicks,
    waits,
    keys,
    setDefaultTimeout() {},
    on() {},
    url() {
      return `${origin}${currentPath}`;
    },
    async title() {
      return route().title || '';
    },
    async goto(nextUrl) {
      const next = new URL(nextUrl).pathname || '/';
      if (next !== currentPath) history.push(currentPath);
      currentPath = next;
      stamped = false;
    },
    async goBack() {
      const prev = history.pop();
      if (prev !== undefined) currentPath = prev;
      stamped = false;
    },
    async reload() {
      stamped = false;
    },
    async waitForLoadState() {},
    async waitForTimeout(ms) {
      waits.push(ms);
    },
    async screenshot(options = {}) {
      if (options.path) {
        fs.mkdirSync(path.dirname(options.path), { recursive: true });
        fs.writeFileSync(options.path, Buffer.from([137, 80, 78, 71]));
      }
      return options.path ?? null;
    },
    keyboard: {
      async press(key) {
        keys.push(key);
      },
    },
    mouse: {
      async wheel() {},
    },
    async evaluate(fn) {
      if (typeof fn === 'string') return fn;
      const name = typeof fn === 'function' ? fn.name : '';
      const src = typeof fn === 'function' ? fn.toString() : '';
      if (name === 'browserInspectActiveLayer' || (src.includes('data-autoqa-ref') && src.includes('scopeRoot'))) {
        stamped = true;
        return route().controls.map((control, index) => ({
          ref: index + 1,
          role: control.role || 'element',
          text: control.text || '',
          ariaLabel: control.ariaLabel || '',
          placeholder: control.placeholder || '',
          value: control.value || '',
          testid: '',
          disabled: Boolean(control.disabled),
          selected: false,
          checked: false,
          rect: { x: 8, y: 40 + index * 48, width: 200, height: 44 },
        }));
      }
      if (name === 'browserActiveLayerText' || src.includes('SHOW_TEXT')) {
        return route()
          .controls.map((control) => control.ariaLabel || control.text)
          .filter(Boolean)
          .join('\n');
      }
      throw new Error(`unexpected page.evaluate ${name || src.slice(0, 80)}`);
    },
    locator(selector) {
      const match = String(selector).match(/data-autoqa-ref="(\d+)"/);
      if (!match) {
        const empty = {
          first() {
            return empty;
          },
          filter() {
            return empty;
          },
          async count() {
            return 0;
          },
        };
        return empty;
      }
      return refLocator(Number(match[1]));
    },
    _dropRefs() {
      stamped = false;
    },
    _value(id) {
      for (const entry of Object.values(routes)) {
        const hit = entry.controls.find((control) => control.id === id);
        if (hit) return hit.value;
      }
      return undefined;
    },
  };
}

async function postCmd(port, token, argv, extra = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/cmd`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-AutoQA-Token': token },
    body: JSON.stringify({ argv, ...extra }),
    signal: AbortSignal.timeout(4000),
  });
  return res.json();
}

async function withDriver(fn) {
  const page = createFixturePage();
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-driver-'));
  const token = 'test-token';
  let handle;
  try {
    handle = await startDriverServer(
      [
        '--slot',
        'user-primary',
        '--origin',
        'http://127.0.0.1:9',
        '--port',
        '0',
        '--token',
        token,
        '--shots',
        shots,
      ],
      { page },
    );
    await fn({ port: handle.port, token, page, shots });
  } finally {
    if (handle) await handle.close();
    fs.rmSync(shots, { recursive: true, force: true });
  }
}

function assertBatchElapsed(text, steps) {
  const match = String(text).match(new RegExp(`batch: ${steps}\\/${steps} steps in (\\d+)ms`));
  assert.ok(match, text);
  const elapsed = Number(match[1]);
  assert.ok(elapsed < 1500, `batch reported ${elapsed}ms`);
  return elapsed;
}

test('open then fill @1 uses refs refreshed for the current layer', async () => {
  await withDriver(async ({ port, token, page }) => {
    const opened = await postCmd(port, token, ['open', '/']);
    assert.equal(opened.ok, true, opened.error);
    assert.equal(opened.result, 'http://127.0.0.1:9/');
    assert.doesNotMatch(opened.result, /@1|Current elements/);

    const filled = await postCmd(port, token, ['fill', '@1', 'ada@example.com']);
    assert.equal(filled.ok, true, filled.error);
    assert.equal(filled.result, 'filled');
    assert.equal(page._value('email'), 'ada@example.com');

    const moved = await postCmd(port, token, ['click', '@4']);
    assert.equal(moved.ok, true, moved.error);
    const named = await postCmd(port, token, ['fill', '@1', 'Ada']);
    assert.equal(named.ok, true, named.error);
    assert.equal(page._value('name'), 'Ada');
    assert.equal(page._value('email'), 'ada@example.com');

    const backed = await postCmd(port, token, ['back']);
    assert.equal(backed.ok, true, backed.error);
    assert.match(backed.result, /\/$/);
    const afterBack = await postCmd(port, token, ['fill', '@1', 'back@example.com']);
    assert.equal(afterBack.ok, true, afterBack.error);
    assert.equal(page._value('email'), 'back@example.com');

    page._dropRefs();
    const reloaded = await postCmd(port, token, ['reload']);
    assert.equal(reloaded.ok, true, reloaded.error);
    const afterReload = await postCmd(port, token, ['fill', '@1', 'reloaded@example.com']);
    assert.equal(afterReload.ok, true, afterReload.error);
    assert.equal(page._value('email'), 'reloaded@example.com');
  });
});

test('a stale @ref prints the refreshed inspect list and does not act', async () => {
  await withDriver(async ({ port, token, page }) => {
    const opened = await postCmd(port, token, ['open', '/']);
    assert.equal(opened.ok, true, opened.error);
    page._dropRefs();

    const stale = await postCmd(port, token, ['fill', '@1', 'nope@example.com']);
    assert.equal(stale.ok, false);
    assert.match(stale.error, /ref @1 is stale/);
    assert.match(stale.error, /Current elements:/);
    assert.match(stale.error, /label="Email"/);
    assert.match(stale.inspect, /label="Email"/);
    assert.equal(page._value('email'), '');

    const retried = await postCmd(port, token, ['fill', '@1', 'yes@example.com']);
    assert.equal(retried.ok, true, retried.error);
    assert.equal(page._value('email'), 'yes@example.com');

    const missing = await postCmd(port, token, ['fill', '@9', 'x']);
    assert.equal(missing.ok, false);
    assert.match(missing.error, /ref @9 is stale/);
    assert.match(missing.error, /label="Email"/);
    assert.equal(page._value('email'), 'yes@example.com');

    const stopped = await postCmd(port, token, [
      'batch',
      JSON.stringify([
        ['fill', '@9', 'x'],
        ['fill', '@1', 'should-not'],
      ]),
    ]);
    assert.equal(stopped.ok, false);
    assert.match(stopped.error, /batch: 0\/2 steps in \d+ms/);
    assert.match(stopped.error, /ref @9 is stale/);
    assert.equal(page._value('email'), 'yes@example.com');
  });
});

test('double-click --gap-ms and click-then honor delays without the click settle', async () => {
  await withDriver(async ({ port, token, page }) => {
    const opened = await postCmd(port, token, ['open', '/']);
    assert.equal(opened.ok, true, opened.error);

    const doubled = await postCmd(port, token, ['double-click', '@2', '--gap-ms', '40']);
    assert.equal(doubled.ok, true, doubled.error);
    assert.equal(doubled.result, 'double-clicked (40ms gap)');
    assert.deepEqual(page.clicks, ['save', 'save']);
    assert.deepEqual(page.waits, [40]);

    const raced = await postCmd(port, token, ['click-then', '@2', '--after-ms', '30', '@3']);
    assert.equal(raced.ok, true, raced.error);
    assert.equal(raced.result, 'clicked @2 then @3 after 30ms');
    assert.deepEqual(page.clicks, ['save', 'save', 'save', 'back']);
    assert.deepEqual(page.waits, [40, 30]);

    const defaultDouble = await postCmd(port, token, ['double-click', '@2']);
    assert.equal(defaultDouble.ok, true, defaultDouble.error);
    assert.equal(defaultDouble.result, 'double-clicked (50ms gap)');
    const defaultThen = await postCmd(port, token, ['click-then', '@2', '@3']);
    assert.equal(defaultThen.ok, true, defaultThen.error);
    assert.equal(defaultThen.result, 'clicked @2 then @3 after 150ms');
    assert.deepEqual(page.waits, [40, 30, 50, 150]);

    const beforeDisabled = page.clicks.length;
    const disabled = await postCmd(port, token, ['double-click', '@5']);
    assert.equal(disabled.ok, false);
    assert.match(disabled.error, /disabled/);
    assert.equal(page.clicks.length, beforeDisabled);
    assert.equal(page.clicks.includes('nope'), false);

    const missingSecond = await postCmd(port, token, ['click-then', '@2', '--after-ms', '10', '@9']);
    assert.equal(missingSecond.ok, false);
    assert.match(missingSecond.error, /ref @9 is stale/);
    assert.match(missingSecond.error, /Current elements:/);
    assert.equal(page.clicks.length, beforeDisabled);
    assert.deepEqual(page.waits, [40, 30, 50, 150]);

    const badGap = await postCmd(port, token, ['double-click', '@2', '--gap-ms', '-5']);
    assert.equal(badGap.ok, false);
    assert.match(badGap.error, /gap-ms/);
    assert.equal(page.clicks.length, beforeDisabled);
  });
});

test('a 5-step batch finishes in under 1.5s from JSON and from stdin', async () => {
  await withDriver(async ({ port, token, page }) => {
    const jsonSteps = [
      ['open', '/'],
      ['fill', '@1', 'json@example.com'],
      ['where'],
      ['inspect'],
      ['text'],
    ];
    const jsonStarted = performance.now();
    const jsonCli = await spawnDriver(
      ['send', '--port', String(port), '--token', token, '--', 'batch', JSON.stringify(jsonSteps)],
    );
    const jsonWall = performance.now() - jsonStarted;
    assert.equal(jsonCli.code, 0, `${jsonCli.stderr}\n${jsonCli.stdout}`);
    assertBatchElapsed(jsonCli.stdout, 5);
    assert.ok(jsonWall < 1500, `JSON batch wall clock ${jsonWall}ms`);
    assert.match(jsonCli.stdout, /label="Email"/);
    assert.match(jsonCli.stdout, /Login/);
    assert.equal(page._value('email'), 'json@example.com');

    const script = ['open /', 'fill @1 ada@example.com', 'where', 'inspect', 'text'].join('\n');
    const stdinStarted = performance.now();
    const stdinCli = await spawnDriver(
      ['send', '--port', String(port), '--token', token, '--', 'batch'],
      `${script}\n`,
    );
    const stdinWall = performance.now() - stdinStarted;
    assert.equal(stdinCli.code, 0, `${stdinCli.stderr}\n${stdinCli.stdout}`);
    assertBatchElapsed(stdinCli.stdout, 5);
    assert.ok(stdinWall < 1500, `stdin batch wall clock ${stdinWall}ms`);
    assert.equal(page._value('email'), 'ada@example.com');

    const report = await postCmd(port, token, [
      'batch',
      JSON.stringify([['where'], ['inspect'], ['text'], ['press', 'Tab'], ['where']]),
      '--json',
    ]);
    assert.equal(report.ok, true, report.error);
    const parsed = JSON.parse(report.result);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.steps.length, 5);
    assert.ok(parsed.elapsedMs < 1500, `json report elapsed ${parsed.elapsedMs}ms`);
    assert.deepEqual(page.keys, ['Tab']);

    const empty = await postCmd(port, token, ['batch']);
    assert.equal(empty.ok, false);
    assert.match(empty.error, /batch needs/);
  });
});

test('shot metadata records prevShot and the transition action, not a later inspect or wait', async () => {
  await withDriver(async ({ port, token, shots }) => {
    const readMeta = (name) => JSON.parse(fs.readFileSync(path.join(shots, `${name}.meta.json`), 'utf8'));

    const first = await postCmd(port, token, ['shot', 'login']);
    assert.equal(first.ok, true, first.error);
    const login = readMeta('login');
    assert.equal(login.prevShot, null);
    assert.equal(login.transition, null);

    const opened = await postCmd(port, token, ['open', '/home']);
    assert.equal(opened.ok, true, opened.error);
    assert.equal((await postCmd(port, token, ['inspect'])).ok, true);
    assert.equal((await postCmd(port, token, ['wait', '10'])).ok, true);

    const second = await postCmd(port, token, ['shot', 'home']);
    assert.equal(second.ok, true, second.error);
    const home = readMeta('home');
    assert.equal(home.prevShot, 'login');
    assert.equal(home.lastAction.action, 'wait');
    assert.equal(home.transition.action, 'open');
    assert.equal(home.transition.label, 'open /home');
    assert.deepEqual(home.transition.args, ['/home']);
    assert.equal(home.transition.ok, true);

    const third = await postCmd(port, token, ['shot', 'home-again']);
    assert.equal(third.ok, true, third.error);
    const again = readMeta('home-again');
    assert.equal(again.prevShot, 'home');
    assert.equal(again.transition, null);
    assert.equal(again.lastAction.action, 'wait');

    const batched = await postCmd(port, token, [
      'batch',
      JSON.stringify([['click', '@1'], ['inspect'], ['shot', 'named']]),
    ]);
    assert.equal(batched.ok, true, batched.error);
    const named = readMeta('named');
    assert.equal(named.prevShot, 'home-again');
    assert.equal(named.lastAction.action, 'inspect');
    assert.equal(named.transition.action, 'click');
    assert.equal(named.transition.label, 'click @1');
  });
});
