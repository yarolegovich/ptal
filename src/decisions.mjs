/**
 * Minimal permissive reader/writer for `.ptal/decisions.jsonl`.
 *
 * Kept only for optional reading by `product-map.mjs` and the example CI's
 * `report --review` check. No strict ID, actor, or lock enforcement.
 * For everyday reviews, PTAL uses `.ptal/rejections.md` (see `src/rejections.mjs`).
 */

import fs from 'node:fs';
import path from 'node:path';

import { docsPath } from './config.mjs';

export function decisionsFile(root) {
  return docsPath(root, 'decisions.jsonl');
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
