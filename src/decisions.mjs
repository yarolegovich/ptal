/**
 * Canonical append-only reader/writer for `.ptal/decisions.jsonl`.
 *
 * Stores structured review verdicts (`accept`, `accept-modified`, `reject`,
 * `defer-human`) with `D-XXXX` IDs and `decided_by` attribution (`judge` or
 * `human:*`). Lines whose `decided_by` starts with `human:` are final unless
 * explicitly reopened (`action: 'reopen'`).
 *
 * Works alongside `.ptal/rejections.md` (the human-readable rejections
 * baseline): UI rejections record to both files via `recordHumanRejection()`.
 */

import fs from 'node:fs';
import path from 'node:path';

import { docsPath } from './config.mjs';

export function decisionsFile(root) {
  return docsPath(root, 'decisions.jsonl');
}

export function ledgerPathFromRejections(rejectionsPath) {
  if (!rejectionsPath) return '';
  return path.join(path.dirname(path.resolve(rejectionsPath)), 'decisions.jsonl');
}

export function nextDecisionId(entries = []) {
  let max = 0;
  for (const entry of entries) {
    const m = /^D-(\d+)$/.exec(String(entry?.id || ''));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `D-${String(max + 1).padStart(4, '0')}`;
}

export function actionOf(entry) {
  if (entry?.action === 'override' || entry?.action === 'reopen') return entry.action;
  return 'decide';
}

export function isHumanDecision(entry) {
  return typeof entry?.decided_by === 'string' && entry.decided_by.startsWith('human:');
}

export function isFinalDecision(entry) {
  return isHumanDecision(entry) && actionOf(entry) !== 'reopen';
}

export function normalizeDecision(input) {
  return input && typeof input === 'object' ? { ...input } : {};
}

export function readDecisions(ledgerFile) {
  if (!ledgerFile || !fs.existsSync(ledgerFile)) return [];
  const out = [];
  for (const line of fs.readFileSync(ledgerFile, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // Skip unreadable lines instead of failing the run.
    }
  }
  return out;
}

export function currentDecisions(entries = []) {
  const byId = new Map();
  for (const entry of entries) {
    if (entry?.id) byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

export function decisionHistory(entries = [], id) {
  return entries.filter((entry) => entry?.id === id);
}

export function appendDecisions(ledgerFile, inputs = []) {
  if (!Array.isArray(inputs) || inputs.length === 0) return [];
  const file = path.resolve(ledgerFile);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const written = inputs.map(normalizeDecision);
  const body = `${written.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
  fs.appendFileSync(file, body, 'utf8');
  return written;
}

export function appendDecision(ledgerFile, input) {
  return appendDecisions(ledgerFile, [input])[0];
}

export const DEFAULT_HUMAN_REJECTION_RATIONALE = 'Rejected during interactive PTAL report review.';

/**
 * Append a `human:ui` rejection decision to `.ptal/decisions.jsonl` (idempotent
 * on matching active rejection claim + rationale so repeated UI clicks do not
 * create duplicate ledger rows; updates an existing active `human:*` rejection
 * via `action: 'override'` with the same `id` when a new rationale is added).
 */
export function appendRejectionDecision(
  ledgerFile,
  {
    title = '',
    severity = '',
    reason = '',
    screen = '',
    component = '',
    kind = 'correctness',
    id = '',
    decidedBy = 'human:ui',
    date,
  } = {},
) {
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();
  if (!ledgerFile || !cleanTitle) return { file: ledgerFile || '', appended: false, entry: null };

  const file = path.resolve(ledgerFile);
  const existing = readDecisions(file);
  const current = currentDecisions(existing);
  const cleanReason = String(reason || '').replace(/\s+/g, ' ').trim();
  const cleanSeverity = String(severity || '').replace(/\s+/g, ' ').trim();
  const titleLower = cleanTitle.toLowerCase();
  const normalizeClaim = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();

  const existingMatch = current.find((entry) => {
    if (entry?.verdict !== 'reject' || actionOf(entry) === 'reopen') return false;
    return normalizeClaim(entry?.fingerprint?.claim || entry?.title) === titleLower;
  });
  if (existingMatch) {
    const existingRationale = String(existingMatch?.rationale || '').replace(/\s+/g, ' ').trim();
    const effectiveIncoming = cleanReason || DEFAULT_HUMAN_REJECTION_RATIONALE;
    if (cleanReason === '' || existingRationale === cleanReason || existingRationale === effectiveIncoming) {
      return { file, appended: false, entry: existingMatch };
    }
    if (isHumanDecision(existingMatch)) {
      const stamp = date || new Date().toISOString().slice(0, 10);
      const overrideEntry = {
        id: existingMatch.id,
        action: 'override',
        verdict: 'reject',
        reason: 'human-rejected',
        rationale: cleanReason,
        decided_by: decidedBy,
        date: stamp,
        ...(cleanSeverity || existingMatch.severity ? { severity: cleanSeverity || existingMatch.severity } : {}),
        fingerprint: {
          kind: String(kind || existingMatch?.fingerprint?.kind || 'correctness').trim(),
          screen: String(screen || existingMatch?.fingerprint?.screen || '').trim(),
          component: String(component || existingMatch?.fingerprint?.component || '').trim(),
          lens: String(kind || existingMatch?.fingerprint?.lens || 'correctness').trim(),
          claim: cleanTitle,
          direction: 'reject',
        },
      };
      appendDecision(file, overrideEntry);
      return { file, appended: true, entry: overrideEntry };
    }
  }

  const stamp = date || new Date().toISOString().slice(0, 10);
  const entry = {
    id: id && /^D-\d+$/.test(String(id)) ? String(id) : nextDecisionId(existing),
    action: 'decide',
    verdict: 'reject',
    reason: 'human-rejected',
    rationale: cleanReason || DEFAULT_HUMAN_REJECTION_RATIONALE,
    decided_by: decidedBy,
    date: stamp,
    ...(cleanSeverity ? { severity: cleanSeverity } : {}),
    fingerprint: {
      kind: String(kind || 'correctness').trim(),
      screen: String(screen || '').trim(),
      component: String(component || '').trim(),
      lens: String(kind || 'correctness').trim(),
      claim: cleanTitle,
      direction: 'reject',
    },
  };
  appendDecision(file, entry);
  return { file, appended: true, entry };
}
