#!/usr/bin/env node
/**
 * Screenshot curator & deduplicator for Visual QA and Principal Design Review.
 *
 * Scans a run directory (or shots folder) for PNG screenshots and optional
 * paired `<name>.meta.json` sidecars, computes both exact SHA-256 hashes and
 * pure-Node perceptual image fingerprints (16x16 grayscale difference hash
 * plus a 16x16 regional luminance grid, decoded directly from PNG IDAT
 * chunks). Near-duplicate frames collapse only when route, fault preset,
 * alerts, audit warnings, and visible text also match. A localized change
 * such as an error banner is kept even when the coarse hash matches.
 * Writes a clean `design-review-shots/` bundle + `INDEX.md` + `manifest.json`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Regional mean luminance. The 16x16 difference hash stays at 1.0 when a flat
// error banner sits on a strong horizontal gradient; a region that shifts by
// more than this many 0-255 luminance points is a different visual state.
const REGION_GRID = 16;
const REGION_DELTA_LIMIT = 24;

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes non-interlaced 8-bit PNG buffers (grayscale, RGB, RGBA, grayscale+alpha)
 * into raw pixel rows using only Node built-ins. Returns null for unsupported PNG variants.
 */
export function parsePngRaw(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    return null;
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;

    if (type === 'IHDR' && length >= 13) {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  const channelsByType = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const bpp = channelsByType[colorType];
  if (!width || !height || bitDepth !== 8 || !bpp || interlace !== 0 || idatChunks.length === 0) {
    return null;
  }

  let inflated;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }

  const stride = width * bpp;
  if (inflated.length < height * (stride + 1)) return null;

  const pixels = Buffer.alloc(height * stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[src++];
    const rowStart = y * stride;
    const prevRow = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const raw = inflated[src++];
      const left = x >= bpp ? pixels[rowStart + x - bpp] : 0;
      const up = y > 0 ? pixels[prevRow + x] : 0;
      const upLeft = y > 0 && x >= bpp ? pixels[prevRow + x - bpp] : 0;
      let val = raw;
      if (filter === 1) val = (raw + left) & 0xff;
      else if (filter === 2) val = (raw + up) & 0xff;
      else if (filter === 3) val = (raw + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (raw + paeth(left, up, upLeft)) & 0xff;
      pixels[rowStart + x] = val;
    }
  }

  return { width, height, bpp, colorType, pixels };
}

function meanLuminanceGrid(raw, cols, rows) {
  const { width, height, bpp, pixels } = raw;
  const grid = new Float64Array(cols * rows);
  const counts = new Uint32Array(cols * rows);
  for (let y = 0; y < height; y++) {
    const gy = Math.min(rows - 1, Math.floor((y * rows) / height));
    const rowOff = y * width * bpp;
    for (let x = 0; x < width; x++) {
      const gx = Math.min(cols - 1, Math.floor((x * cols) / width));
      const idx = rowOff + x * bpp;
      const r = pixels[idx];
      const g = bpp >= 3 ? pixels[idx + 1] : r;
      const b = bpp >= 3 ? pixels[idx + 2] : r;
      const cell = gy * cols + gx;
      grid[cell] += 0.299 * r + 0.587 * g + 0.114 * b;
      counts[cell] += 1;
    }
  }
  for (let i = 0; i < grid.length; i++) {
    if (counts[i]) grid[i] /= counts[i];
  }
  return grid;
}

/**
 * Computes an exact SHA-256 hash, a 256-bit perceptual fingerprint (16x16
 * grayscale luminance grid compared against mean + horizontal neighbors), and
 * a 16x16 mean-luminance region grid for localized changes.
 */
export function computeImageFingerprint(buf) {
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const raw = parsePngRaw(buf);
  if (!raw) {
    return { sha256, bits: null, regions: null, width: 0, height: 0 };
  }

  const { width, height, bpp, pixels } = raw;
  const gridW = 17;
  const gridH = 16;
  const lum = new Float64Array(gridW * gridH);

  for (let gy = 0; gy < gridH; gy++) {
    const y0 = Math.floor((gy * height) / gridH);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / gridH));
    for (let gx = 0; gx < gridW; gx++) {
      const x0 = Math.floor((gx * width) / gridW);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / gridW));
      let sum = 0;
      let count = 0;
      const stepY = Math.max(1, Math.floor((y1 - y0) / 4));
      const stepX = Math.max(1, Math.floor((x1 - x0) / 4));
      for (let y = y0; y < y1; y += stepY) {
        const rowOff = y * width * bpp;
        for (let x = x0; x < x1; x += stepX) {
          const idx = rowOff + x * bpp;
          const r = pixels[idx];
          const g = bpp >= 3 ? pixels[idx + 1] : r;
          const b = bpp >= 3 ? pixels[idx + 2] : r;
          sum += 0.299 * r + 0.587 * g + 0.114 * b;
          count++;
        }
      }
      lum[gy * gridW + gx] = count > 0 ? sum / count : 0;
    }
  }

  // Combine average luminance threshold + horizontal gradient for 256-bit perceptual hash.
  let avg = 0;
  for (let i = 0; i < lum.length; i++) avg += lum[i];
  avg /= lum.length;

  const bits = new Uint8Array(256);
  let bi = 0;
  for (let gy = 0; gy < 16; gy++) {
    for (let gx = 0; gx < 16; gx++) {
      const cur = lum[gy * gridW + gx];
      const next = lum[gy * gridW + gx + 1];
      // Use dHash when gradient is non-trivial, else fall back to global mean comparison.
      bits[bi++] = Math.abs(cur - next) > 1.5 ? (cur > next ? 1 : 0) : cur >= avg ? 1 : 0;
    }
  }
  const regions = meanLuminanceGrid(raw, REGION_GRID, REGION_GRID);
  return { sha256, bits, regions, width, height };
}

export function hammingSimilarity(bitsA, bitsB) {
  if (!bitsA || !bitsB || bitsA.length !== bitsB.length || bitsA.length === 0) return 0;
  let same = 0;
  for (let i = 0; i < bitsA.length; i++) {
    if (bitsA[i] === bitsB[i]) same++;
  }
  return same / bitsA.length;
}

function maxRegionDelta(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return Number.POSITIVE_INFINITY;
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > max) max = d;
  }
  return max;
}

function canonicalSet(items) {
  return [...new Set(items.filter(Boolean))].sort().join('\n');
}

function alertSetKey(meta) {
  const raw = meta?.alerts;
  if (!Array.isArray(raw)) return '';
  const items = [];
  for (const alert of raw) {
    if (typeof alert === 'string') {
      const text = alert.replace(/\s+/g, ' ').trim();
      if (text) items.push(text);
      continue;
    }
    if (!alert || typeof alert !== 'object') continue;
    const text = String(alert.text ?? alert.message ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const role = String(alert.role ?? 'alert').trim() || 'alert';
    items.push(`${role}:${text}`);
  }
  return canonicalSet(items);
}

function auditSetKey(meta) {
  const raw = Array.isArray(meta?.layoutAudit) ? meta.layoutAudit : [];
  const items = [];
  for (const warning of raw) {
    if (typeof warning === 'string') {
      const text = warning.replace(/\s+/g, ' ').trim();
      if (text) items.push(text);
      continue;
    }
    if (!warning || typeof warning !== 'object') continue;
    const parts = [warning.rule, warning.severity, warning.element, warning.message].map((part) =>
      String(part ?? '').replace(/\s+/g, ' ').trim(),
    );
    if (parts.some(Boolean)) items.push(parts.join('|'));
  }
  return canonicalSet(items);
}

function visibleTextKey(meta) {
  if (meta?.visibleText == null) return '';
  const normalized = String(meta.visibleText).replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function faultPresetKey(meta) {
  if (meta?.activeFaultPreset == null || meta.activeFaultPreset === '') return '';
  return String(meta.activeFaultPreset);
}

function sameDedupState(a, b) {
  return (
    a.route === b.route &&
    a.faultKey === b.faultKey &&
    a.alertsKey === b.alertsKey &&
    a.auditKey === b.auditKey &&
    a.textKey === b.textKey
  );
}

function visualSimilarity(prev, fp, threshold) {
  if (prev.sha256 === fp.sha256) return 1;
  if (!prev.bits || !fp.bits) return 0;
  const sim = hammingSimilarity(prev.bits, fp.bits);
  if (sim < threshold) return 0;
  if (maxRegionDelta(prev.regions, fp.regions) > REGION_DELTA_LIMIT) return 0;
  return sim;
}

function walkPngs(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'design-review-shots' || entry.name === 'node_modules') continue;
      walkPngs(full, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.png')) {
      out.push(full);
    }
  }
  return out;
}

function readSidecarMeta(pngPath) {
  const metaPath = pngPath.replace(/\.png$/i, '.meta.json');
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

function inferSlotAndRoute(pngPath, rootDir, meta) {
  const rel = path.relative(rootDir, pngPath);
  const parts = rel.split(path.sep);
  const slot = meta?.slot || (parts.length > 1 ? parts[0] : 'default');
  const route = meta?.route || `/${path.basename(pngPath, '.png').replace(/^\d+[_-]?/, '')}`;
  return { slot, route };
}

/**
 * Curates and deduplicates screenshots from `inputDir` (a run directory or shots folder),
 * writing unique captures + sidecars to `outputDir` along with `INDEX.md` and `manifest.json`.
 */
export function curateScreenshots({
  inputDir,
  outputDir,
  threshold = 0.98,
}) {
  const absIn = path.resolve(inputDir);
  const shotsSource = fs.existsSync(path.join(absIn, 'shots'))
    ? path.join(absIn, 'shots')
    : absIn;
  const absOut = path.resolve(outputDir || path.join(absIn, 'design-review-shots'));

  // After screenshots and radical mockups are finding evidence, not app screens.
  const pngFiles = walkPngs(shotsSource)
    .filter((filePath) => {
      const meta = readSidecarMeta(filePath);
      return meta?.capture !== 'after' && meta?.capture !== 'mockup';
    })
    .sort((a, b) => a.localeCompare(b));
  fs.mkdirSync(absOut, { recursive: true });

  const kept = [];
  const duplicates = [];

  for (const filePath of pngFiles) {
    const buf = fs.readFileSync(filePath);
    const fp = computeImageFingerprint(buf);
    const meta = readSidecarMeta(filePath);
    const { slot, route } = inferSlotAndRoute(filePath, shotsSource, meta);
    const warnings = Array.isArray(meta?.layoutAudit) ? meta.layoutAudit : [];
    const state = {
      route,
      faultKey: faultPresetKey(meta),
      alertsKey: alertSetKey(meta),
      auditKey: auditSetKey(meta),
      textKey: visibleTextKey(meta),
    };

    // Same route, fault preset, alerts, audit warnings, and visible text, and
    // either identical pixels or a near-duplicate with no region shift.
    let duplicateOf = null;
    let bestSimilarity = 0;
    for (const prev of kept) {
      if (!sameDedupState(prev, state)) continue;
      const sim = visualSimilarity(prev, fp, threshold);
      if (sim > bestSimilarity) {
        bestSimilarity = sim;
        duplicateOf = prev.outName;
      }
      if (sim === 1) break;
    }

    if (duplicateOf) {
      duplicates.push({
        source: filePath,
        slot,
        route,
        duplicateOf,
        similarity: Number(bestSimilarity.toFixed(4)),
      });
      continue;
    }

    const idx = String(kept.length + 1).padStart(3, '0');
    const safeSlot = slot.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeBase = path.basename(filePath, '.png').replace(/[^a-zA-Z0-9_.-]/g, '_');
    const outName = `${idx}_${safeSlot}_${safeBase}.png`;
    const outPng = path.join(absOut, outName);
    fs.copyFileSync(filePath, outPng);

    const srcMetaPath = filePath.replace(/\.png$/i, '.meta.json');
    let outMetaName = null;
    if (fs.existsSync(srcMetaPath)) {
      outMetaName = outName.replace(/\.png$/, '.meta.json');
      fs.copyFileSync(srcMetaPath, path.join(absOut, outMetaName));
    }

    kept.push({
      index: kept.length + 1,
      outName,
      outPath: outPng,
      outMetaName,
      source: filePath,
      slot,
      route,
      sha256: fp.sha256,
      bits: fp.bits,
      regions: fp.regions,
      faultKey: state.faultKey,
      alertsKey: state.alertsKey,
      auditKey: state.auditKey,
      textKey: state.textKey,
      width: fp.width,
      height: fp.height,
      viewport: meta?.viewport?.name || (fp.width ? `${fp.width}x${fp.height}` : 'unknown'),
      activeFaultPreset: meta?.activeFaultPreset ?? null,
      scroll: meta?.scroll ?? null,
      lastAction: meta?.lastAction ?? null,
      warnings,
      ts: meta?.ts || null,
    });
  }

  // Group kept screenshots by route for clean review order.
  const byRoute = new Map();
  for (const item of kept) {
    if (!byRoute.has(item.route)) byRoute.set(item.route, []);
    byRoute.get(item.route).push(item);
  }

  const totalWarnings = kept.reduce((acc, k) => acc + k.warnings.length, 0);
  const lines = [
    '# PTAL Design Review & Visual QA Bundle',
    '',
    `- **Source**: \`${shotsSource}\``,
    `- **Total Captures Scanned**: ${pngFiles.length}`,
    `- **Unique Captures Kept**: ${kept.length}`,
    `- **Duplicates Collapsed**: ${duplicates.length} (threshold: ${(threshold * 100).toFixed(0)}%)`,
    `- **Unique Routes**: ${byRoute.size}`,
    `- **DOM Layout Audit Warnings**: ${totalWarnings} *(note: DOM rects cannot observe React Native \`hitSlop\`)*`,
    '',
    '## Route Overview',
    '',
    '| Route | Unique Shots | Audit Warnings | Slots |',
    '|---|---:|---:|---|',
  ];

  for (const [route, items] of byRoute.entries()) {
    const routeWarns = items.reduce((acc, i) => acc + i.warnings.length, 0);
    const routeSlots = [...new Set(items.map((i) => i.slot))].join(', ');
    lines.push(`| \`${route}\` | ${items.length} | ${routeWarns} | ${routeSlots} |`);
  }

  lines.push('', '## Curated Screenshots by Route', '');
  for (const [route, items] of byRoute.entries()) {
    lines.push(`### \`${route}\``, '');
    lines.push('| # | File | Slot | Viewport | Fault Preset | Layout Warnings |');
    lines.push('|---:|---|---|---|---|---|');
    for (const item of items) {
      let warnSummary = 'none';
      if (item.warnings.length > 0) {
        const byRule = new Map();
        for (const w of item.warnings) {
          const rule = w.rule || 'unknown';
          byRule.set(rule, (byRule.get(rule) || 0) + 1);
        }
        warnSummary = [...byRule.entries()]
          .map(([rule, count]) => (count > 1 ? `${count}× \`${rule}\`` : `\`${rule}\``))
          .join(', ');
      }
      const fault = item.activeFaultPreset || 'off';
      lines.push(
        `| ${item.index} | [${item.outName}](./${item.outName}) | \`${item.slot}\` | ${item.viewport} | \`${fault}\` | ${warnSummary} |`,
      );
    }
    lines.push('');
    for (const item of items) {
      if (item.warnings.length > 0) {
        lines.push(`**Audit warnings on \`${item.outName}\`:**`);
        const grouped = new Map();
        for (const w of item.warnings) {
          const key = `${w.severity}\0${w.rule}`;
          if (!grouped.has(key)) grouped.set(key, []);
          grouped.get(key).push(w.message);
        }
        for (const [key, messages] of grouped.entries()) {
          const [severity, rule] = key.split('\0');
          if (messages.length <= 3) {
            for (const msg of messages) lines.push(`- \`[${severity}] ${rule}\`: ${msg}`);
          } else {
            lines.push(`- \`[${severity}] ${rule}\` (×${messages.length}): e.g. ${messages[0]} — *(+${messages.length - 1} more in sidecar)*`);
          }
        }
        lines.push('');
      }
    }
  }

  if (duplicates.length > 0) {
    lines.push('## Collapsed Duplicates', '');
    lines.push('| Source | Slot | Route | Duplicate Of | Similarity |');
    lines.push('|---|---|---|---|---:|');
    for (const d of duplicates) {
      lines.push(
        `| \`${path.basename(d.source)}\` | \`${d.slot}\` | \`${d.route}\` | \`${d.duplicateOf}\` | ${(d.similarity * 100).toFixed(1)}% |`,
      );
    }
    lines.push('');
  }

  const indexPath = path.join(absOut, 'INDEX.md');
  fs.writeFileSync(indexPath, lines.join('\n'), 'utf8');

  const manifest = {
    inputDir: shotsSource,
    outputDir: absOut,
    indexPath,
    threshold,
    totalScanned: pngFiles.length,
    uniqueCount: kept.length,
    duplicateCount: duplicates.length,
    totalWarnings,
    routes: [...byRoute.keys()],
    kept: kept.map(({ bits, regions, faultKey, alertsKey, auditKey, textKey, ...rest }) => rest),
    duplicates,
  };
  const manifestPath = path.join(absOut, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  return manifest;
}
