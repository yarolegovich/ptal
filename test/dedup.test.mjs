import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { chromium } from 'playwright';

import { computeImageFingerprint, curateScreenshots, hammingSimilarity } from '../src/dedup.mjs';
import { browserActiveLayerText, browserVisibleAlerts } from '../src/driver.mjs';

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
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rawRows = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    rawRows[rowStart] = 0;
    for (let x = 0; x < width; x++) {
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

test('curateScreenshots keeps an error banner and different alert or audit state', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-dedup-banner-'));
  const slotDir = path.join(runDir, 'shots', 'user-primary');
  fs.mkdirSync(slotDir, { recursive: true });

  const width = 64;
  const height = 96;
  const scene = (x, y) => [Math.min(255, x * 4), Math.min(255, y * 2), 140, 255];
  const basePng = makeTestPng(width, height, scene);
  const bannerPng = makeTestPng(width, height, (x, y) => (y < 4 ? [186, 26, 26, 255] : scene(x, y)));
  const shiftPng = makeTestPng(width, height, (x, y) => scene(Math.min(width - 1, x + 1), y));

  const baseFp = computeImageFingerprint(basePng);
  const bannerFp = computeImageFingerprint(bannerPng);
  const shiftFp = computeImageFingerprint(shiftPng);
  // The coarse hash misses this banner and this one-pixel shift. Region
  // comparison and the state key decide which of them collapse.
  assert.ok(hammingSimilarity(baseFp.bits, bannerFp.bits) >= 0.98);
  assert.ok(hammingSimilarity(baseFp.bits, shiftFp.bits) >= 0.98);

  const alerts = [
    { role: 'status', text: 'Saved' },
    { role: 'alert', text: 'Payment failed' },
  ];
  const audit = [
    { rule: 'mid-word-wrap', severity: 'error', message: 'Single word "PREMIUM" wrapped across 2 lines' },
    { rule: 'small-tap-target', severity: 'warn', message: 'Interactive target "Pay" is 20x20px' },
  ];
  const baseMeta = {
    slot: 'user-primary',
    route: '/checkout',
    viewport: { name: 'iphone-15' },
    activeFaultPreset: 'off',
    alerts,
    layoutAudit: audit,
    visibleText: 'Checkout\nPay now',
  };

  const shots = [
    ['01-base.png', basePng, baseMeta],
    [
      '02-base-dup.png',
      Buffer.from(basePng),
      {
        ...baseMeta,
        alerts: [...alerts].reverse(),
        layoutAudit: [...audit].reverse(),
      },
    ],
    ['03-banner.png', bannerPng, baseMeta],
    [
      '04-alerts.png',
      Buffer.from(basePng),
      { ...baseMeta, alerts: [{ role: 'alert', text: 'Could not reach the server' }] },
    ],
    [
      '05-audit.png',
      Buffer.from(basePng),
      {
        ...baseMeta,
        layoutAudit: [
          { rule: 'offscreen-alert', severity: 'error', message: 'Live alert "Payment failed" mounted offscreen' },
        ],
      },
    ],
    ['06-fault.png', Buffer.from(basePng), { ...baseMeta, activeFaultPreset: 'write-500' }],
    ['07-text.png', Buffer.from(basePng), { ...baseMeta, visibleText: 'Checkout\nPay now\nPayment failed' }],
    ['08-route.png', Buffer.from(basePng), { ...baseMeta, route: '/checkout/retry' }],
    ['09-shift.png', shiftPng, baseMeta],
  ];

  for (const [name, png, meta] of shots) {
    fs.writeFileSync(path.join(slotDir, name), png);
    fs.writeFileSync(path.join(slotDir, name.replace(/\.png$/, '.meta.json')), JSON.stringify(meta));
  }

  try {
    const manifest = curateScreenshots({ inputDir: runDir });
    const kept = manifest.kept.map((item) => path.basename(item.source)).sort();
    const collapsed = manifest.duplicates.map((item) => path.basename(item.source)).sort();

    assert.equal(manifest.totalScanned, shots.length);
    assert.deepEqual(kept, [
      '01-base.png',
      '03-banner.png',
      '04-alerts.png',
      '05-audit.png',
      '06-fault.png',
      '07-text.png',
      '08-route.png',
    ]);
    assert.deepEqual(collapsed, ['02-base-dup.png', '09-shift.png']);
    assert.equal(manifest.uniqueCount, kept.length);
    assert.equal(manifest.duplicateCount, collapsed.length);

    const indexMd = fs.readFileSync(manifest.indexPath, 'utf8');
    const collapsedSection = indexMd.split('## Collapsed Duplicates')[1] || '';
    assert.match(collapsedSection, /02-base-dup\.png/);
    assert.match(collapsedSection, /09-shift\.png/);
    assert.doesNotMatch(collapsedSection, /03-banner\.png/);
    assert.doesNotMatch(collapsedSection, /04-alerts\.png/);
    assert.doesNotMatch(collapsedSection, /05-audit\.png/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('curateScreenshots skips after shots and radical mockups', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-dedup-proposal-'));
  const slotDir = path.join(runDir, 'shots', 'user-primary');
  fs.mkdirSync(slotDir, { recursive: true });
  const png = makeTestPng(8, 8, () => [20, 40, 60, 255]);
  fs.writeFileSync(path.join(slotDir, 'before.png'), png);
  fs.writeFileSync(path.join(slotDir, 'before.meta.json'), JSON.stringify({
    route: '/cart',
    slot: 'user-primary',
    capture: 'before',
    viewport: { name: 'iphone-15' },
  }));
  fs.writeFileSync(path.join(slotDir, 'after.png'), Buffer.from([137, 80, 78, 71]));
  fs.writeFileSync(path.join(slotDir, 'after.meta.json'), JSON.stringify({
    route: '/cart',
    slot: 'user-primary',
    capture: 'after',
    viewport: { name: 'iphone-15' },
  }));
  fs.writeFileSync(path.join(slotDir, 'mockup.png'), Buffer.from([137, 80, 78, 71]));
  fs.writeFileSync(path.join(slotDir, 'mockup.meta.json'), JSON.stringify({
    route: '/cart',
    slot: 'user-primary',
    capture: 'mockup',
  }));
  try {
    const manifest = curateScreenshots({ inputDir: runDir });
    assert.equal(manifest.totalScanned, 1);
    assert.equal(manifest.uniqueCount, 1);
    const names = fs.readdirSync(manifest.outputDir).filter((name) => name.endsWith('.png'));
    assert.equal(names.length, 1);
    assert.match(names[0], /before/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('browserVisibleAlerts records on-screen banners and skips hidden ones', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.setContent(`<!doctype html><html><body>
    <div role="alert">Payment failed</div>
    <div role="status">Saved</div>
    <div role="alert" hidden>Secret</div>
    <p>Checkout</p>
  </body></html>`);

  const alerts = await page.evaluate(browserVisibleAlerts);
  const text = await page.evaluate(browserActiveLayerText);
  assert.deepEqual(alerts, [
    { role: 'alert', text: 'Payment failed' },
    { role: 'status', text: 'Saved' },
  ]);
  assert.match(text, /Payment failed/);
  assert.match(text, /Checkout/);
  assert.doesNotMatch(text, /Secret/);
});
