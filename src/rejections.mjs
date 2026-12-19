/**
 * Human-readable Markdown rejection baseline (`.ptal/rejections.md`).
 *
 * Reconciled with the canonical `.ptal/decisions.jsonl` ledger: UI rejections
 * (`recordHumanRejection`) append to both `.ptal/rejections.md` (for quick
 * diffs and baseline reading) and `.ptal/decisions.jsonl` (`decided_by: "human:ui"`,
 * `verdict: "reject"` so mind-map and future rounds see them as final human decisions).
 */

import fs from 'node:fs';
import path from 'node:path';

import { docsPath } from './config.mjs';
import {
  actionOf,
  appendRejectionDecision,
  currentDecisions,
  ledgerPathFromRejections,
  readDecisions,
} from './decisions.mjs';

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

/**
 * Record a human rejection in both `.ptal/rejections.md` (baseline summary)
 * and the canonical `.ptal/decisions.jsonl` ledger (`decided_by: "human:ui"`).
 */
export function recordHumanRejection(file, payload = {}, { ledgerFile } = {}) {
  const md = appendRejection(file, payload);
  if (ledgerFile === false) {
    return { ...md, ledgerFile: '', ledgerAppended: false, decisionId: null };
  }
  const targetLedger = ledgerFile ? path.resolve(ledgerFile) : ledgerPathFromRejections(file);
  const ledger = appendRejectionDecision(targetLedger, payload);
  return {
    ...md,
    ledgerFile: ledger.file,
    ledgerAppended: ledger.appended,
    decisionId: ledger.entry?.id || null,
  };
}

/**
 * Mirror any active `reject` decisions from `.ptal/decisions.jsonl` into
 * `.ptal/rejections.md` so the Markdown baseline never drifts behind the ledger.
 */
export function syncRejectionsFromDecisions(ledgerFile, rejFile) {
  const entries = currentDecisions(readDecisions(ledgerFile));
  let added = 0;
  for (const entry of entries) {
    if (entry?.verdict !== 'reject' || actionOf(entry) === 'reopen') continue;
    const title = entry?.fingerprint?.claim || entry?.title || '';
    if (!title) continue;
    const res = appendRejection(rejFile, {
      title,
      severity: entry?.severity || '',
      reason: entry?.rationale || entry?.reason || '',
      date: entry?.date,
    });
    if (res.appended) added += 1;
  }
  return { file: path.resolve(rejFile), added };
}
