/**
 * Plain-Markdown rejection log (`.ptal/rejections.md`).
 *
 * Records issues a user rejected so PTAL skills treat them as a baseline of
 * what is NOT an issue on future runs. No strict IDs or schema enforcement.
 */

import fs from 'node:fs';
import path from 'node:path';

import { docsPath } from './config.mjs';

export const REJECTIONS_HEADER = `# Rejected findings

Baseline of items explicitly rejected during PTAL reviews. PTAL skills read this
file so the same non-issues are not raised again unless something changes.

`;

export function rejectionsFile(root = process.cwd()) {
  return docsPath(root, 'rejections.md');
}

export function scaffoldRejections(root = process.cwd()) {
  const file = rejectionsFile(root);
  if (fs.existsSync(file)) return { file, created: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, REJECTIONS_HEADER, 'utf8');
  return { file, created: true };
}

export function readRejections(file) {
  if (!file || !fs.existsSync(file)) return '';
  return fs.readFileSync(file, 'utf8');
}

/**
 * Append a rejected finding bullet to `.ptal/rejections.md` (idempotent on the
 * exact title+reason line so clicking reject twice does not spam the file).
 */
export function appendRejection(file, { title, severity = '', reason = '', date } = {}) {
  const resolved = path.resolve(file);
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();
  if (!cleanTitle) return { file: resolved, appended: false };
  const cleanSeverity = String(severity || '').trim();
  const cleanReason = String(reason || '').replace(/\s+/g, ' ').trim();
  const stamp = date || new Date().toISOString().slice(0, 10);

  const prefix = cleanSeverity ? `[${cleanSeverity}] ` : '';
  const suffix = cleanReason ? ` — ${cleanReason}` : '';
  const line = `- ${prefix}${cleanTitle}${suffix} _(${stamp})_`;

  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const existing = fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : REJECTIONS_HEADER;
  if (existing.includes(`- ${prefix}${cleanTitle}${suffix}`)) {
    if (!fs.existsSync(resolved)) fs.writeFileSync(resolved, existing, 'utf8');
    return { file: resolved, appended: false, line };
  }
  const base = existing.endsWith('\n') || existing === '' ? existing : `${existing}\n`;
  fs.writeFileSync(resolved, `${base}${line}\n`, 'utf8');
  return { file: resolved, appended: true, line };
}
