import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  computeImageFingerprint,
  curateScreenshots,
  hammingSimilarity,
  parsePngRaw,
} from '../src/dedup.mjs';
import {
  VIEWPORT_PRESETS,
  createErrorLog,
  createNetlogBuffer,
  fetchScreenshotFaultMetadata,
  formatInspectLine,
  parseCommand,
  parseRefToken,
  resolveViewport,
  screenshotFaultMetadata,
} from '../src/driver.mjs';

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
  fs.writeFileSync(
    path.join(slotDir, '02-home-dup.meta.json'),
    JSON.stringify({ slot: 'user-primary', route: '/home', viewport: { name: 'iphone-15' }, layoutAudit: [] }),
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
