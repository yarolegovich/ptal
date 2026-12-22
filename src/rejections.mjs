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
  DEFAULT_HUMAN_REJECTION_RATIONALE,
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

function parseRejectionBullet(rawLine) {
  const trimmed = String(rawLine || '').trim();
  if (!trimmed.startsWith('- ')) return null;
  let body = trimmed.slice(2).trim();
  body = body.replace(/\s+_\([^)]+\)_\s*$/, '').trim();
  let severity = '';
  const sevMatch = /^\[([^\]]+)\]\s+(.*)$/.exec(body);
  if (sevMatch) {
    severity = sevMatch[1].replace(/\s+/g, ' ').trim();
    body = sevMatch[2].trim();
  }
  const dashIdx = body.indexOf(' — ');
  let title = body;
  let reason = '';
  if (dashIdx >= 0) {
    title = body.slice(0, dashIdx);
    reason = body.slice(dashIdx + 3);
  }
  return {
    severity,
    title: title.replace(/\s+/g, ' ').trim(),
    reason: reason.replace(/\s+/g, ' ').trim(),
  };
}

/**
 * Append a rejected finding bullet to `.ptal/rejections.md` (idempotent on
 * normalized whole lines / exact normalized title so distinct findings with
 * shared prefixes are never dropped, and adding a reason updates an existing
 * reasonless bullet in place).
 */
export function appendRejection(file, { title, severity = '', reason = '', date } = {}) {
  const resolved = path.resolve(file);
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();
  if (!cleanTitle) return { file: resolved, appended: false };
  const cleanSeverity = String(severity || '').replace(/\s+/g, ' ').trim();
  const cleanReason = String(reason || '').replace(/\s+/g, ' ').trim();
  const stamp = date || new Date().toISOString().slice(0, 10);

  const prefix = cleanSeverity ? `[${cleanSeverity}] ` : '';
  const suffix = cleanReason ? ` — ${cleanReason}` : '';
  const line = `- ${prefix}${cleanTitle}${suffix} _(${stamp})_`;

  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const existed = fs.existsSync(resolved);
  const existing = existed ? fs.readFileSync(resolved, 'utf8') : REJECTIONS_HEADER;
  const lines = existing.split(/\r?\n/);
  const titleLower = cleanTitle.toLowerCase();
  const reasonLower = cleanReason.toLowerCase();

  let sameTitleIdx = -1;
  let sameTitleParsed = null;
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseRejectionBullet(lines[i]);
    if (!parsed) continue;
    if (parsed.title.toLowerCase() !== titleLower) continue;
    if (cleanReason === '' || parsed.reason.toLowerCase() === reasonLower) {
      if (!existed) fs.writeFileSync(resolved, existing, 'utf8');
      return { file: resolved, appended: false, line };
    }
    if (sameTitleIdx === -1 || parsed.reason === '') {
      sameTitleIdx = i;
      sameTitleParsed = parsed;
    }
  }

  if (sameTitleIdx >= 0 && sameTitleParsed) {
    lines[sameTitleIdx] = line;
    const out = lines.join('\n');
    fs.writeFileSync(resolved, out.endsWith('\n') ? out : `${out}\n`, 'utf8');
    return { file: resolved, appended: true, updated: true, line };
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
    const rawRationale = String(entry?.rationale || '').replace(/\s+/g, ' ').trim();
    const rawReason = String(entry?.reason || '').replace(/\s+/g, ' ').trim();
    const effectiveReason =
      rawRationale && rawRationale !== DEFAULT_HUMAN_REJECTION_RATIONALE
        ? rawRationale
        : rawReason && rawReason !== 'human-rejected'
          ? rawReason
          : '';
    const res = appendRejection(rejFile, {
      title,
      severity: entry?.severity || '',
      reason: effectiveReason,
      date: entry?.date,
    });
    if (res.appended) added += 1;
  }
  return { file: path.resolve(rejFile), added };
}
