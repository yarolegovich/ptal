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
import { createContext, runInContext } from 'node:vm';

import {
  VIEWPORT_PRESETS,
  browserApplyLivePatch,
  browserClearLivePatch,
  commandReadsStdin,
  composeMockupHtml,
  createErrorLog,
  createNetlogBuffer,
  fetchScreenshotFaultMetadata,
  formatBatchReport,
  formatInspectLine,
  formatStaleRefMessage,
  normalizeDomOperations,
  parseBatchSteps,
  parseCommand,
  parsePatchDocument,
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
  assert.equal(commandReadsStdin(['patch']), true);
  assert.equal(commandReadsStdin(['patch', '--clear']), false);
  assert.equal(commandReadsStdin(['patch', '--css', 'a.css']), false);
  assert.equal(commandReadsStdin(['patch', 'a.json']), false);
  assert.equal(commandReadsStdin(['inject-css', 'a.css']), false);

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

test('driver help lists batch, double-click, click-then, patch, and mockup', async () => {
  const result = await spawnDriver(['send']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /double-click/);
  assert.match(result.stdout, /click-then/);
  assert.match(result.stdout, /\bbatch\b/);
  assert.match(result.stdout, /stale @N/);
  assert.match(result.stdout, /note --json/);
  assert.match(result.stdout, /inject-css/);
  assert.match(result.stdout, /\bpatch\b/);
  assert.match(result.stdout, /viewport/);
  assert.match(result.stdout, /mockup/);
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
  const patches = [];
  const viewports = [];
  const contents = [];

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
    patches,
    viewports,
    contents,
    setDefaultTimeout() {},
    on() {},
    async setViewportSize(size) {
      viewports.push(size);
    },
    async setContent(html) {
      contents.push(html);
      currentPath = '/__mockup__';
      stamped = false;
    },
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
    async evaluate(fn, arg) {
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
      if (name === 'browserApplyLivePatch') {
        patches.push(arg);
        return {
          cssBytes: String(arg?.css || '').length,
          applied: (arg?.operations || []).map((op) => ({ selector: op.selector, count: 1 })),
          missing: [],
        };
      }
      if (name === 'browserClearLivePatch') {
        patches.push(null);
        return { cleared: true };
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

async function postCmd(port, token, argv, extra = {}, timeoutMs = 4000) {
  const res = await fetch(`http://127.0.0.1:${port}/cmd`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-AutoQA-Token': token },
    body: JSON.stringify({ argv, ...extra }),
    signal: AbortSignal.timeout(timeoutMs),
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

function fakePatchDocument() {
  function element(tag) {
    return {
      tag,
      id: '',
      textContent: '',
      attrs: {},
      style: {},
      children: [],
      parentNode: null,
      setAttribute(key, value) {
        this.attrs[key] = value;
      },
      removeAttribute(key) {
        delete this.attrs[key];
      },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        this.children = this.children.filter((item) => item !== child);
        child.parentNode = null;
        return child;
      },
    };
  }
  const head = element('head');
  const button = element('button');
  const body = element('body');
  body.appendChild(button);
  const root = element('html');
  root.appendChild(head);
  root.appendChild(body);
  const walk = (node, id) => {
    if (!node) return null;
    if (node.id === id) return node;
    for (const child of node.children || []) {
      const hit = walk(child, id);
      if (hit) return hit;
    }
    return null;
  };
  return {
    head,
    documentElement: root,
    button,
    getElementById(id) {
      return walk(root, id);
    },
    createElement(tag) {
      return element(tag);
    },
    querySelectorAll(selector) {
      return selector === 'button.pay' ? [button] : [];
    },
  };
}

function runInDocument(fn, doc, payload) {
  const context = createContext({ document: doc });
  const source = payload === undefined
    ? `(${fn.toString()})()`
    : `(${fn.toString()})(${JSON.stringify(payload)})`;
  return JSON.parse(JSON.stringify(runInContext(source, context)));
}

test('normalizeDomOperations, composeMockupHtml, and the live patch apply text and CSS', () => {
  const ops = normalizeDomOperations([
    { selector: 'button.pay', text: 'Pay now', style: { minHeight: '44px' }, hidden: false },
  ]);
  assert.equal(ops[0].text, 'Pay now');
  assert.throws(() => normalizeDomOperations([{ selector: 'button.pay', click: true }]), /unknown fields/);
  assert.throws(() => parsePatchDocument('{'), /JSON parse error/);

  const fragment = composeMockupHtml('<h1>Move deletion</h1>', 'h1 { color: #040; }');
  assert.match(fragment, /autoqa-mockup-css/);
  assert.match(fragment, /<body><h1>Move deletion<\/h1><\/body>/);
  const wrapped = composeMockupHtml('<html><head><title>Mock</title></head><body></body></html>', 'h1{}');
  assert.match(wrapped, /<style id="autoqa-mockup-css">/);
  assert.match(wrapped, /<\/style><\/head>/);
  assert.equal(composeMockupHtml('<h1>Same</h1>', '  '), '<h1>Same</h1>');

  const doc = fakePatchDocument();
  const applied = runInDocument(browserApplyLivePatch, doc, {
    css: 'button.pay { min-height: 44px; }',
    operations: [{ selector: 'button.pay', text: 'Pay now', style: { minHeight: '44px' } }],
  });
  assert.equal(doc.button.textContent, 'Pay now');
  assert.equal(doc.button.style.minHeight, '44px');
  assert.equal(doc.getElementById('autoqa-patch-css').textContent, 'button.pay { min-height: 44px; }');
  assert.equal(applied.applied[0].count, 1);
  assert.deepEqual(applied.missing, []);

  const replaced = runInDocument(browserApplyLivePatch, doc, {
    css: 'button.pay { color: red; }',
    operations: [{ selector: '.missing', text: 'x' }],
  });
  assert.equal(doc.getElementById('autoqa-patch-css').textContent, 'button.pay { color: red; }');
  assert.deepEqual(replaced.missing, ['.missing']);

  const cleared = runInDocument(browserClearLivePatch, doc);
  assert.equal(cleared.cleared, true);
  assert.equal(doc.getElementById('autoqa-patch-css'), null);
});

test('after shots keep the before metadata, and a mockup restores the page', async () => {
  await withDriver(async ({ port, token, page, shots }) => {
    const readMeta = (name) => JSON.parse(fs.readFileSync(path.join(shots, `${name}.meta.json`), 'utf8'));
    const cssFile = path.join(shots, 'pay.css');
    fs.writeFileSync(cssFile, 'button.pay { min-height: 44px; }\n');
    const htmlFile = path.join(shots, 'move.html');
    fs.writeFileSync(htmlFile, '<h1>Move deletion</h1>');
    const cssMock = path.join(shots, 'move.css');
    fs.writeFileSync(cssMock, 'h1 { color: #040; }');

    assert.equal((await postCmd(port, token, ['open', '/'])).ok, true);
    const before = await postCmd(port, token, ['shot', 'cart-before', '--finding', 'DF-0001']);
    assert.equal(before.ok, true, before.error);

    const injected = await postCmd(port, token, ['inject-css', cssFile, '--finding', 'DF-0001']);
    assert.equal(injected.ok, true, injected.error);
    assert.match(injected.result, /injected css/);
    assert.match(injected.result, /DF-0001/);
    assert.equal(page.patches.length, 1);
    assert.match(page.patches[0].css, /min-height: 44px/);

    const patched = await postCmd(port, token, ['patch', '--finding', 'DF-0001'], {
      stdin: JSON.stringify({
        css: 'button.pay { min-height: 44px; }',
        dom: [{ selector: 'button.pay', text: 'Pay now', style: { minHeight: '44px' } }],
      }),
    });
    assert.equal(patched.ok, true, patched.error);
    assert.match(patched.result, /css\+dom/);
    assert.equal(page.patches.at(-1).operations[0].text, 'Pay now');

    const after = await postCmd(port, token, ['shot', 'cart-after']);
    assert.equal(after.ok, true, after.error);
    const beforeMeta = readMeta('cart-before');
    const afterMeta = readMeta('cart-after');
    assert.equal(beforeMeta.capture, 'before');
    assert.equal(beforeMeta.finding, 'DF-0001');
    assert.equal(beforeMeta.patch, null);
    assert.equal(afterMeta.capture, 'after');
    assert.equal(afterMeta.finding, 'DF-0001');
    assert.equal(afterMeta.patch.finding, 'DF-0001');
    assert.equal(afterMeta.patch.kind, 'css+dom');
    assert.equal(afterMeta.patch.domOperations, 1);
    assert.equal(afterMeta.route, beforeMeta.route);
    assert.equal(afterMeta.slot, beforeMeta.slot);
    assert.equal(afterMeta.locale, beforeMeta.locale);
    assert.equal(afterMeta.colorScheme, beforeMeta.colorScheme);
    assert.equal(afterMeta.viewport.name, beforeMeta.viewport.name);
    assert.equal(afterMeta.viewport.width, beforeMeta.viewport.width);
    assert.equal(afterMeta.viewport.height, beforeMeta.viewport.height);
    assert.equal(afterMeta.prevShot, 'cart-before');
    assert.equal(afterMeta.transition, null);
    for (const key of Object.keys(beforeMeta)) assert.ok(Object.hasOwn(afterMeta, key), key);

    const resized = await postCmd(port, token, ['viewport', 'iphone-se']);
    assert.equal(resized.ok, true, resized.error);
    assert.deepEqual(page.viewports.at(-1), { width: 375, height: 667 });
    assert.equal((await postCmd(port, token, ['shot', 'cart-narrow'])).ok, true);
    const narrowMeta = readMeta('cart-narrow');
    assert.equal(narrowMeta.capture, 'after');
    assert.equal(narrowMeta.viewport.name, 'iphone-se');
    assert.equal(narrowMeta.viewport.width, 375);
    assert.equal(narrowMeta.finding, 'DF-0001');
    assert.equal(narrowMeta.route, beforeMeta.route);

    const moved = await postCmd(port, token, ['open', '/home']);
    assert.equal(moved.ok, true, moved.error);
    assert.ok(page.patches.length >= 3);
    assert.equal((await postCmd(port, token, ['shot', 'home-after'])).ok, true);
    const otherMeta = readMeta('home-after');
    assert.equal(otherMeta.route, '/home');
    assert.equal(otherMeta.capture, 'after');
    assert.equal(otherMeta.finding, 'DF-0001');
    assert.equal(otherMeta.patch.kind, 'css+dom');

    const cleared = await postCmd(port, token, ['patch', '--clear']);
    assert.equal(cleared.ok, true, cleared.error);
    assert.match(cleared.result, /cleared patch and reloaded/);
    assert.equal((await postCmd(port, token, ['shot', 'home-plain'])).ok, true);
    const plainMeta = readMeta('home-plain');
    assert.equal(plainMeta.capture, 'before');
    assert.equal(plainMeta.patch, null);
    assert.equal(plainMeta.prevShot, 'cart-before');

    const mocked = await postCmd(port, token, [
      'mockup',
      htmlFile,
      '--css',
      cssMock,
      '--finding',
      'DF-0002',
      '--shot',
      'settings-mockup',
    ]);
    assert.equal(mocked.ok, true, mocked.error);
    const mockMeta = readMeta('settings-mockup');
    assert.equal(mockMeta.capture, 'mockup');
    assert.equal(mockMeta.finding, 'DF-0002');
    assert.equal(mockMeta.patch, null);
    assert.equal(mockMeta.mockup.html, htmlFile);
    assert.equal(mockMeta.mockup.css, cssMock);
    assert.equal(mockMeta.route, '/home');
    assert.match(page.contents[0], /autoqa-mockup-css/);
    assert.match(page.contents[0], /Move deletion/);
    const where = await postCmd(port, token, ['where']);
    assert.equal(where.ok, true, where.error);
    assert.match(where.result, /\/home/);

    const bad = await postCmd(port, token, ['inject-css', cssFile, '--finding', 'nope']);
    assert.equal(bad.ok, false);
    assert.match(bad.error, /DF-0001/);
    const empty = await postCmd(port, token, ['patch'], { stdin: '{}' });
    assert.equal(empty.ok, false);
    assert.match(empty.error, /CSS or at least one DOM/);
  });
});

test('a live CSS and DOM patch changes the real page and survives another screen', { timeout: 120_000 }, async () => {
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-live-patch-'));
  const html = `<!doctype html><html><head><title>Cart</title>
    <style>button.pay { width: 8px; height: 8px; }</style>
  </head><body>
    <button class="pay" id="pay">Pay</button>
  </body></html>`;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cssFile = path.join(shots, 'pay.css');
  fs.writeFileSync(cssFile, 'button.pay { width: 120px; height: 48px; background: #c00000; }\n');
  const patchFile = path.join(shots, 'pay.json');
  fs.writeFileSync(patchFile, JSON.stringify({
    css: 'button.pay { width: 120px; height: 48px; background: #c00000; }',
    dom: [{ selector: 'button.pay', text: 'Pay now', style: { minHeight: '44px' } }],
  }));
  const mockHtml = path.join(shots, 'radical.html');
  fs.writeFileSync(
    mockHtml,
    '<!doctype html><html><head><title>Mock</title></head><body><h1>MOCKUP-RADICAL</h1></body></html>',
  );
  let handle;
  const readMeta = (name) => JSON.parse(fs.readFileSync(path.join(shots, `${name}.meta.json`), 'utf8'));
  try {
    handle = await startDriverServer(
      [
        '--slot', 'user-primary',
        '--origin', origin,
        '--port', '0',
        '--token', 'live-token',
        '--shots', shots,
        '--viewport', 'iphone-15',
        '--no-auto-audit',
      ],
    );
    const send = (argv, extra) => postCmd(handle.port, 'live-token', argv, extra, 20_000);
    const evalText = async (expression) => {
      const result = await send(['eval', expression]);
      assert.equal(result.ok, true, result.error);
      return result.result;
    };

    assert.equal((await send(['open', '/cart'])).ok, true);
    assert.equal((await send(['shot', 'before', '--finding', 'DF-0001'])).ok, true);
    const injected = await send(['inject-css', cssFile, '--finding', 'DF-0001']);
    assert.equal(injected.ok, true, injected.error);
    const widened = JSON.parse(await evalText(
      'JSON.stringify({ text: document.querySelector("button.pay").textContent, width: document.querySelector("button.pay").getBoundingClientRect().width, css: document.getElementById("autoqa-patch-css").textContent })',
    ));
    assert.equal(widened.text, 'Pay');
    assert.ok(widened.width >= 100, `expected the patched button to widen, got ${widened.width}`);
    assert.match(widened.css, /width: 120px/);

    assert.equal((await send(['shot', 'after'])).ok, true);
    const beforeMeta = readMeta('before');
    const afterMeta = readMeta('after');
    assert.equal(afterMeta.capture, 'after');
    assert.equal(afterMeta.route, beforeMeta.route);
    assert.equal(afterMeta.route, '/cart');
    assert.equal(afterMeta.slot, beforeMeta.slot);
    assert.equal(afterMeta.locale, beforeMeta.locale);
    assert.equal(afterMeta.colorScheme, beforeMeta.colorScheme);
    assert.equal(afterMeta.viewport.name, 'iphone-15');
    assert.equal(afterMeta.finding, 'DF-0001');
    const beforePng = fs.readFileSync(path.join(shots, 'before.png'));
    const afterPng = fs.readFileSync(path.join(shots, 'after.png'));
    assert.equal(beforePng.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(afterPng.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.notEqual(beforePng.toString('base64'), afterPng.toString('base64'));

    const patched = await send(['patch', patchFile, '--finding', 'DF-0001']);
    assert.equal(patched.ok, true, patched.error);
    assert.equal(await evalText('document.querySelector("button.pay").textContent'), 'Pay now');

    assert.equal((await send(['open', '/other'])).ok, true);
    const survived = JSON.parse(await evalText(
      'JSON.stringify({ text: document.querySelector("button.pay").textContent, css: document.getElementById("autoqa-patch-css").textContent, route: location.pathname })',
    ));
    assert.equal(survived.route, '/other');
    assert.equal(survived.text, 'Pay now');
    assert.match(survived.css, /width: 120px/);

    assert.equal((await send(['viewport', 'desktop-1440'])).ok, true);
    assert.equal((await send(['shot', 'other-desktop'])).ok, true);
    const desktop = readMeta('other-desktop');
    assert.equal(desktop.capture, 'after');
    assert.equal(desktop.route, '/other');
    assert.equal(desktop.viewport.name, 'desktop-1440');
    assert.equal(desktop.viewport.width, 1440);
    assert.equal(desktop.finding, 'DF-0001');

    const mocked = await send(['mockup', mockHtml, '--finding', 'DF-0002', '--shot', 'radical']);
    assert.equal(mocked.ok, true, mocked.error);
    const mockMeta = readMeta('radical');
    assert.equal(mockMeta.capture, 'mockup');
    assert.equal(mockMeta.finding, 'DF-0002');
    assert.equal(mockMeta.route, '/other');
    assert.equal(fs.readFileSync(path.join(shots, 'radical.png')).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const restored = await evalText('document.body.innerText');
    assert.equal(restored.includes('MOCKUP-RADICAL'), false);
    assert.match(restored, /Pay now/);

    const cleared = await send(['patch', '--clear']);
    assert.equal(cleared.ok, true, cleared.error);
    const back = JSON.parse(await evalText(
      'JSON.stringify({ text: document.querySelector("button.pay").textContent, css: document.getElementById("autoqa-patch-css") })',
    ));
    assert.equal(back.text, 'Pay');
    assert.equal(back.css, null);
  } finally {
    if (handle) await handle.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(shots, { recursive: true, force: true });
  }
});
