/**
 * Optional open-issue recheck discovery and slot mapping (`ptal recheck`).
 *
 * Opt-in only: discovers open GitHub issues filed by earlier PTAL rounds so
 * slots can re-run their repros first and report fixed vs still-reproducing.
 * Gracefully degrades (never fails a run) when `gh` is unavailable or the
 * repository has no GitHub remote.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig } from './config.mjs';
import { getArg } from './utils.mjs';

export const DEFAULT_RECHECK_QUERY = '"Found by PTAL" in:body';

function defaultExecGh(args, cwd) {
  return execFileSync('gh', args, {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function extractCommitFromBody(body) {
  const m = String(body || '').match(/Found by PTAL(?:[^\n]*?)at\s+`?([0-9a-f]{6,40}(?:-dirty)?)`?/i);
  return m ? m[1] : '';
}

function extractKeywords(issue) {
  const text = `${issue.title || ''} ${issue.body || ''}`.toLowerCase();
  const tokens = text.match(/[a-z0-9][a-z0-9/_-]{2,}/g) || [];
  return new Set(tokens);
}

/**
 * Query open GitHub issues matching `query` / `label`.
 * Never throws when `gh` is missing or unauthenticated; returns `{ available: false, reason, issues: [] }`.
 */
export function discoverOpenIssues({
  cwd = process.cwd(),
  query = DEFAULT_RECHECK_QUERY,
  label = '',
  limit = 50,
  execGh = defaultExecGh,
} = {}) {
  const ghArgs = ['issue', 'list', '--state', 'open', '--limit', String(limit), '--json', 'number,title,url,labels,body,createdAt'];
  if (label) ghArgs.push('--label', label);
  if (query) ghArgs.push('--search', query);

  try {
    const raw = execGh(ghArgs, cwd);
    const parsed = JSON.parse(raw || '[]');
    const issues = (Array.isArray(parsed) ? parsed : []).map((item) => ({
      number: item.number,
      title: String(item.title || '').trim(),
      url: String(item.url || '').trim(),
      labels: Array.isArray(item.labels) ? item.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean) : [],
      foundAtCommit: extractCommitFromBody(item.body),
      body: String(item.body || '').slice(0, 4000),
      createdAt: item.createdAt || '',
    }));
    return { available: true, reason: '', query, label, issues };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || err).split('\n').map((s) => s.trim()).find(Boolean) || 'gh unavailable';
    return { available: false, reason: msg, query, label, issues: [] };
  }
}

/**
 * Assign each open issue to the best matching non-chaos slot (falling back to
 * the first non-chaos slot, or the first slot overall).
 */
export function assignRechecksToSlots(issues = [], slots = []) {
  const assignments = {};
  if (!issues.length || !slots.length) return assignments;

  const cleanSlots = slots.filter((s) => !s.faultInjected);
  const candidates = cleanSlots.length ? cleanSlots : slots;

  for (const issue of issues) {
    const issueTokens = extractKeywords(issue);
    let bestSlot = candidates[0];
    let bestScore = -1;

    for (const slot of candidates) {
      const slotText = `${slot.id || ''} ${slot.role || ''} ${slot.journey || ''}`.toLowerCase();
      const slotTokens = slotText.match(/[a-z0-9][a-z0-9/_-]{2,}/g) || [];
      let score = 0;
      for (const tok of slotTokens) {
        if (issueTokens.has(tok)) score++;
      }
      if (score > bestScore) {
        bestScore = score;
        bestSlot = slot;
      }
    }

    const id = bestSlot.id;
    if (!assignments[id]) assignments[id] = [];
    assignments[id].push({
      number: issue.number,
      title: issue.title,
      url: issue.url,
      foundAtCommit: issue.foundAtCommit,
    });
  }

  return assignments;
}

export function renderRechecksMarkdown(discovery, assignments = {}) {
  const lines = ['# Open-Issue Rechecks', ''];
  if (!discovery.available) {
    lines.push(`Recheck skipped: ${discovery.reason}`, '');
    return lines.join('\n');
  }
  if (!discovery.issues.length) {
    lines.push(`No open issues matched query \`${discovery.query}\`.`, '');
    return lines.join('\n');
  }
  lines.push(
    'Re-run each assigned issue repro **first** (before chaos) and report `still-reproduces`, `fixed`, or `blocked` with fresh evidence.',
    'Do not auto-close issues without user confirmation.',
    '',
  );
  for (const [slotId, items] of Object.entries(assignments)) {
    lines.push(`## Slot: \`${slotId}\``, '');
    for (const item of items) {
      const link = item.url ? `[#${item.number}](${item.url})` : `#${item.number}`;
      const sha = item.foundAtCommit ? ` (found at \`${item.foundAtCommit}\`)` : '';
      lines.push(`- ${link} — ${item.title}${sha}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function writeRecheckArtifacts(runDir, discovery, assignments = {}) {
  fs.mkdirSync(runDir, { recursive: true });
  const jsonPath = path.join(runDir, 'rechecks.json');
  const mdPath = path.join(runDir, 'rechecks.md');
  fs.writeFileSync(
    jsonPath,
    JSON.stringify({ ...discovery, assignments, generatedAt: new Date().toISOString() }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(mdPath, renderRechecksMarkdown(discovery, assignments), 'utf8');
  return { jsonPath, mdPath };
}

export async function cmdRecheck(args = []) {
  const sub = args[0] || 'list';
  if (sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(`ptal recheck — optional open-issue discovery for regression rechecking

Usage:
  ptal recheck list [--config <path>] [--run-dir <dir>] [--query <search>] [--label <name>]
`);
    return;
  }
  if (sub !== 'list') {
    throw new Error(`Unknown recheck subcommand "${sub}". Run "ptal recheck --help".`);
  }

  let config = null;
  try {
    config = await loadConfig(getArg(args, '--config', '') || undefined);
  } catch {
    config = { baseDir: process.cwd(), recheck: { query: DEFAULT_RECHECK_QUERY, label: '', limit: 50 } };
  }

  const query = getArg(args, '--query', '') || config.recheck?.query || DEFAULT_RECHECK_QUERY;
  const label = getArg(args, '--label', '') || config.recheck?.label || '';
  const limit = Number(getArg(args, '--limit', '')) || config.recheck?.limit || 50;
  const runDir = getArg(args, '--run-dir', '');

  const discovery = discoverOpenIssues({ cwd: config.baseDir, query, label, limit });
  if (runDir) {
    const manifestPath = path.join(runDir, 'manifest.json');
    const slots = fs.existsSync(manifestPath)
      ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')).slots || []
      : [];
    const assignments = assignRechecksToSlots(discovery.issues, slots);
    writeRecheckArtifacts(runDir, discovery, assignments);
  }
  console.log(JSON.stringify(discovery, null, 2));
}
