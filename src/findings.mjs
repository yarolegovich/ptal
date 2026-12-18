/**
 * Permissive JSON/JSONL reader & writer for `<runDir>/findings.jsonl`.
 *
 * No programmatic enforcement of generated IDs, required fields, or extra keys.
 * Trust the LLM; preserve whatever structure it writes.
 */

import fs from 'node:fs';
import path from 'node:path';

export const FINDINGS_FILE = 'findings.jsonl';
export const FINGERPRINT_FIELDS = ['kind', 'screen', 'component', 'lens', 'claim', 'direction'];

export class FindingValidationError extends Error {
  constructor(issues) {
    const list = Array.isArray(issues) ? issues.filter(Boolean) : [String(issues)];
    super(`invalid finding: ${list.join('; ')}`);
    this.name = 'FindingValidationError';
    this.issues = list;
  }
}

export function findingsFile(runDir) {
  return path.join(path.resolve(runDir), FINDINGS_FILE);
}

export function normalizeFingerprint(fp = {}) {
  if (!fp || typeof fp !== 'object') return {};
  return { ...fp };
}

export function fingerprintKey(fp = {}) {
  if (!fp || typeof fp !== 'object') return '';
  return FINGERPRINT_FIELDS
    .map((key) => String(fp[key] ?? '').trim().toLowerCase())
    .join('|');
}

export function normalizeFinding(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { note: String(input ?? '') };
  }
  return { ...input };
}

export function prepareCandidate(input, { slot } = {}) {
  const base = normalizeFinding(input);
  if (slot && !base.slot) base.slot = slot;
  if (!base.status) base.status = 'candidate';
  return base;
}

export function parseFindingJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new FindingValidationError(['empty finding input']);
  try {
    const parsed = JSON.parse(raw);
    return normalizeFinding(parsed);
  } catch (err) {
    throw new FindingValidationError([`not valid JSON: ${err.message}`]);
  }
}

/**
 * Parse a JSON array, single JSON object, `{ items/findings }`, or JSONL file.
 */
export function parseFindingsText(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed.map(normalizeFinding) : [];
  }
  if (trimmed.startsWith('{') && !trimmed.includes('\n')) {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed.items)) return parsed.items.map(normalizeFinding);
    if (Array.isArray(parsed.findings)) return parsed.findings.map(normalizeFinding);
    return [normalizeFinding(parsed)];
  }
  // Try full JSON object (e.g. pretty-printed `{ title, items: [...] }`) before JSONL.
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed.items)) return parsed.items.map(normalizeFinding);
      if (Array.isArray(parsed.findings)) return parsed.findings.map(normalizeFinding);
      return [normalizeFinding(parsed)];
    } catch {
      // Fall through to JSONL.
    }
  }
  const out = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      out.push(normalizeFinding(JSON.parse(s)));
    } catch {
      out.push({ note: s });
    }
  }
  return out;
}

export function readFindings(runDir) {
  const file = findingsFile(runDir);
  if (!fs.existsSync(file)) return [];
  return parseFindingsText(fs.readFileSync(file, 'utf8'));
}

export function appendFinding(runDir, input, { slot } = {}) {
  const dir = path.resolve(runDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = findingsFile(dir);
  const existing = readFindings(dir);
  const entry = prepareCandidate(input, { slot });
  if (!entry.id) {
    entry.id = `F-${String(existing.length + 1).padStart(4, '0')}`;
  }
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

export function replaceFindings(runDir, list) {
  const dir = path.resolve(runDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = findingsFile(dir);
  const items = Array.isArray(list) ? list : [];
  const body = items.length ? `${items.map((item) => JSON.stringify(item)).join('\n')}\n` : '';
  fs.writeFileSync(file, body, 'utf8');
  return file;
}
