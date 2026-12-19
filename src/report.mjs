/**
 * Deterministic example-run report.
 *
 * Reads shot sidecars and `.ptal/review.json`, appends new verdicts to the
 * repo ledger, and writes report.md / report.html. A second call with the same
 * fingerprints raises nothing already decided.
 *
 * This is the example CI's judge: evidence in, one verdict out. It does not
 * dispatch the advocate or judge subagents.
 */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig, resolveOptionalConfigPath } from './config.mjs';
import { appendDecisions, normalizeDecision } from './decisions.mjs';
import { reportMode, serveReport, stopReportServers, writeFindingsReport } from './findings-report.mjs';
import { FINGERPRINT_FIELDS, fingerprintKey, normalizeFingerprint } from './findings.mjs';
import { DECISION_FIELDS, DECISIONS_ARTIFACT } from './constants.mjs';
import { escapeHtml, getArg, hasFlag } from './utils.mjs';

export { fingerprintKey };
export const FINGERPRINT_KEYS = FINGERPRINT_FIELDS;

const REVIEW_SPEC = path.join('.ptal', 'review.json');

function fingerprintFromItem(item) {
  try {
    return normalizeFingerprint({
      kind: item?.kind,
      screen: item?.screen,
      component: item?.component,
      lens: item?.lens,
      claim: item?.claim,
      direction: item?.direction,
    });
  } catch (err) {
    const detail = err?.issues?.join('; ') || err.message;
    throw new Error(`review item ${item?.id || '(unnamed)'} has an invalid fingerprint (${detail})`);
  }
}

function requireText(item, fields, label) {
  for (const field of fields) {
    if (item?.[field] == null || String(item[field]).trim() === '') {
      throw new Error(`${label} is missing ${field}`);
    }
  }
}

export function loadReviewSpec(file) {
  const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
  const accept = Array.isArray(spec.accept) ? spec.accept : [];
  const reject = Array.isArray(spec.reject) ? spec.reject : [];
  const seen = new Set();
  for (const item of [...accept, ...reject]) {
    requireText(item, ['id', ...FINGERPRINT_KEYS], `review item ${item?.id || '(unnamed)'}`);
    const fingerprint = fingerprintFromItem(item);
    const key = fingerprintKey(fingerprint);
    if (seen.has(key)) throw new Error(`review item ${item.id} repeats a fingerprint`);
    seen.add(key);
    item.fingerprint = fingerprint;
  }
  for (const item of accept) {
    if (!item.detect || typeof item.detect !== 'object') {
      throw new Error(`review item ${item.id} is missing detect`);
    }
  }
  for (const item of reject) {
    if (item.reason !== 'intentional' && item.reason !== 'fix-regresses') {
      throw new Error(`review item ${item.id} has unsupported reason ${item.reason}`);
    }
    if (!item.marker || !Array.isArray(item.code_refs) || item.code_refs.length === 0) {
      throw new Error(`review item ${item.id} needs a marker and code_refs`);
    }
  }
  return {
    accept,
    reject,
    dedupRules: Array.isArray(spec.dedupRules) ? spec.dedupRules : [],
    dedupEvidence: Array.isArray(spec.dedupEvidence) ? spec.dedupEvidence : [],
  };
}

function readJsonMetas(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue;
      const data = JSON.parse(fs.readFileSync(full, 'utf8'));
      data._file = full;
      out.push(data);
    }
  }
  return out;
}

export function readShotMetas(runDir) {
  const shots = path.join(runDir, 'shots');
  if (!fs.existsSync(shots)) return [];
  return readJsonMetas(shots);
}

function readOptionalMetas(dir) {
  if (!fs.existsSync(dir)) return null;
  return readJsonMetas(dir);
}

function viewportName(meta) {
  if (meta?.viewport && typeof meta.viewport === 'object') return String(meta.viewport.name || '');
  return String(meta?.viewport || '');
}

function routeOf(meta) {
  return String(meta?.route || '');
}

function hasRule(meta, rule) {
  const warnings = Array.isArray(meta?.layoutAudit) ? meta.layoutAudit : [];
  return warnings.some((warning) => warning?.rule === rule);
}

function metaSatisfies(meta, detect) {
  if (!detect) return false;
  if (detect.name && meta?.name !== detect.name) return false;
  const text = String(meta?.visibleText || '');
  if (detect.visibleTextIncludes && !text.includes(detect.visibleTextIncludes)) return false;
  if (detect.visibleTextPattern && !new RegExp(detect.visibleTextPattern).test(text)) return false;
  if (detect.request) {
    const recent = Array.isArray(meta?.recentNetwork) ? meta.recentNetwork : [];
    const matched = recent.some((entry) => {
      if (detect.request.method && String(entry?.method || '').toUpperCase() !== String(detect.request.method).toUpperCase()) {
        return false;
      }
      if (detect.request.path && !String(entry?.url || '').includes(detect.request.path)) return false;
      if (detect.request.status != null && Number(entry?.status) !== Number(detect.request.status)) return false;
      return true;
    });
    if (!matched) return false;
  }
  if (detect.auditRule || detect.elementIncludes) {
    const warnings = Array.isArray(meta?.layoutAudit) ? meta.layoutAudit : [];
    const matched = warnings.some((warning) => {
      if (detect.auditRule && warning?.rule !== detect.auditRule) return false;
      if (detect.elementIncludes) {
        const hay = `${warning?.element || ''} ${warning?.message || ''}`;
        if (!hay.includes(detect.elementIncludes)) return false;
      }
      return true;
    });
    if (!matched) return false;
  }
  return true;
}

function selectMetas(metas, { viewport, routeIncludes, routeExcludes }) {
  return metas.filter((meta) => {
    if (viewport && viewportName(meta) !== viewport) return false;
    const route = routeOf(meta);
    if (routeIncludes && !route.includes(routeIncludes)) return false;
    if (routeExcludes && route.includes(routeExcludes)) return false;
    return true;
  });
}

function resolveInside(appDir, rel) {
  const abs = path.resolve(appDir, rel);
  const root = path.resolve(appDir) + path.sep;
  if (abs !== path.resolve(appDir) && !abs.startsWith(root)) {
    throw new Error(`code ref escapes the app directory: ${rel}`);
  }
  return abs;
}

function isCommentLine(line) {
  const trimmed = line.trim();
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('<!--')
  );
}

export function findMarker(appDir, codeRefs, marker) {
  for (const rel of codeRefs || []) {
    const abs = resolveInside(appDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes(marker) || !isCommentLine(lines[i])) continue;
      return {
        file: rel.split(path.sep).join('/'),
        line: i + 1,
        text: lines[i].trim(),
      };
    }
  }
  return null;
}

function relPath(runDir, file) {
  if (!file) return '';
  const rel = path.relative(runDir, file);
  if (rel.startsWith('..')) return file;
  return rel.split(path.sep).join('/');
}

function codeRefsFor(appDir, item) {
  if (item.marker) {
    const found = findMarker(appDir, item.code_refs || [], item.marker);
    if (found) return [`${found.file}:${found.line}`];
  }
  return Array.isArray(item.code_refs) ? [...item.code_refs] : [];
}

function advocatePosition(reason) {
  if (reason === 'intentional' || reason === 'fix-regresses') return reason;
  return 'concede';
}

function buildFinding(item, { verdict, reason, rationale, evidence, codeRefs }) {
  return {
    id: item.id,
    fingerprint: item.fingerprint,
    claim: item.claim,
    verdict,
    reason,
    rationale,
    evidence,
    codeRefs,
    advocatePosition: advocatePosition(reason),
  };
}

function adjudicateItem(item, { appDir, runDir, metas }) {
  if (item.reason === 'intentional') {
    const marker = findMarker(appDir, item.code_refs, item.marker);
    const shown = (item.visibleTextIncludes
      ? metas.find((meta) => String(meta.visibleText || '').includes(item.visibleTextIncludes))
      : metas[0]) || null;
    if (!marker || (item.visibleTextIncludes && !shown)) return null;
    const evidence = [`${marker.file}:${marker.line}`];
    if (shown?._file) evidence.push(relPath(runDir, shown._file));
    return buildFinding(item, {
      verdict: 'reject',
      reason: 'intentional',
      rationale: `${marker.file}:${marker.line} marks ${item.id} as intentional, so "${item.claim}" is rejected.`,
      evidence,
      codeRefs: [`${marker.file}:${marker.line}`],
    });
  }

  if (item.reason === 'fix-regresses') {
    const marker = findMarker(appDir, item.code_refs, item.marker);
    const fix = selectMetas(metas, {
      viewport: item.viewport,
      routeIncludes: item.routeIncludes,
    }).find((meta) => hasRule(meta, item.regressionRule));
    const baseline = item.baseline
      ? selectMetas(metas, {
          viewport: item.baseline.viewport,
          routeExcludes: item.baseline.routeExcludes,
        }).find((meta) => {
          if (item.baseline.auditRule && !hasRule(meta, item.baseline.auditRule)) return false;
          if (item.baseline.lacksRule && hasRule(meta, item.baseline.lacksRule)) return false;
          return true;
        })
      : true;
    const control = item.control
      ? selectMetas(metas, {
          viewport: item.control.viewport,
          routeIncludes: item.control.routeIncludes,
        }).find((meta) => !hasRule(meta, item.control.lacksRule || item.regressionRule))
      : true;
    if (!marker || !fix || !baseline || !control) return null;
    const evidence = [relPath(runDir, fix._file)];
    if (baseline?._file) evidence.push(relPath(runDir, baseline._file));
    if (control?._file) evidence.push(relPath(runDir, control._file));
    evidence.push(`${marker.file}:${marker.line}`);
    return buildFinding(item, {
      verdict: 'reject',
      reason: 'fix-regresses',
      rationale: `${item.id} overflows on ${item.viewport} (${item.regressionRule}) and does not on ${item.control?.viewport || 'the control viewport'}.`,
      evidence,
      codeRefs: [`${marker.file}:${marker.line}`],
    });
  }

  const meta = metas.find((candidate) => metaSatisfies(candidate, item.detect));
  if (!meta) return null;
  const cited = codeRefsFor(appDir, item);
  return buildFinding(item, {
    verdict: 'accept',
    reason: 'reproduced',
    rationale: `Reproduced on ${meta.name || relPath(runDir, meta._file)}: ${item.claim}.`,
    evidence: [relPath(runDir, meta._file)],
    codeRefs: cited,
  });
}

function dedupProblems(spec, { indexText, dedupMetas }) {
  const problems = [];
  if (spec.dedupRules.length) {
    if (indexText == null) problems.push('design-review-shots/INDEX.md is missing');
    else {
      for (const rule of spec.dedupRules) {
        if (!indexText.includes(rule)) problems.push(`dedup index is missing ${rule}`);
      }
    }
  }
  if (spec.dedupEvidence.length) {
    if (!dedupMetas) problems.push('design-review-shots sidecars are missing');
    else {
      for (const detect of spec.dedupEvidence) {
        if (!dedupMetas.some((meta) => metaSatisfies(meta, detect))) {
          const label = detect.request?.path || detect.visibleTextPattern || detect.auditRule || 'evidence';
          problems.push(`dedup bundle is missing ${label}`);
        }
      }
    }
  }
  return problems;
}

export function validateDecision(entry) {
  normalizeDecision(entry);
  return true;
}

function orderDecision(entry) {
  const ordered = {};
  for (const field of DECISION_FIELDS) ordered[field] = entry[field];
  return ordered;
}

function nextDecisionNumber(ledger) {
  let max = 0;
  for (const entry of ledger) {
    const match = String(entry?.id || '').match(/^D-(\d+)$/);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max;
}

export function applyLedger(findings, ledger, { runId, date, commit }) {
  const prior = new Map();
  for (const entry of ledger) {
    if (entry?.fingerprint) prior.set(fingerprintKey(entry.fingerprint), entry);
  }
  let seq = nextDecisionNumber(ledger);
  const raised = [];
  const previouslyDecided = [];
  const appended = [];
  for (const finding of findings) {
    const key = fingerprintKey(finding.fingerprint);
    const existing = prior.get(key);
    if (existing) {
      previouslyDecided.push(existing);
      continue;
    }
    seq += 1;
    const decision = orderDecision({
      id: `D-${String(seq).padStart(4, '0')}`,
      fingerprint: { ...finding.fingerprint },
      verdict: finding.verdict,
      reason: finding.reason,
      rationale: finding.rationale,
      evidence: [...finding.evidence],
      advocate_position: finding.advocatePosition,
      decided_by: 'judge',
      run_id: runId,
      commit: commit || '',
      code_refs: [...finding.codeRefs],
      reopen_if: ['code_refs_changed'],
      date,
    });
    validateDecision(decision);
    raised.push(finding);
    appended.push(decision);
    prior.set(key, decision);
  }
  const raisedKeys = new Set(raised.map((finding) => fingerprintKey(finding.fingerprint)));
  const raisedAlreadyDecided = previouslyDecided.filter((entry) =>
    raisedKeys.has(fingerprintKey(entry.fingerprint)),
  ).length;
  return {
    raised,
    previouslyDecided,
    appended,
    accepted: raised.filter((finding) => finding.verdict === 'accept'),
    rejected: raised.filter((finding) => finding.verdict === 'reject'),
    raisedAlreadyDecided,
  };
}

function expectationProblems(spec, result, { missing, expectNoNew }) {
  const problems = [];
  if (result.raisedAlreadyDecided > 0) {
    problems.push(`raised ${result.raisedAlreadyDecided} already-decided items`);
  }
  const expectVerdict = (item) => (item.reason ? 'reject' : 'accept');
  const priorFor = (item) => result.previouslyDecided.find(
    (entry) => fingerprintKey(entry.fingerprint) === fingerprintKey(item.fingerprint),
  );
  if (expectNoNew) {
    if (result.raised.length > 0) {
      problems.push(`second run raised ${result.raised.map((finding) => finding.id).join(', ')}`);
    }
    for (const item of [...spec.accept, ...spec.reject]) {
      const prior = priorFor(item);
      if (!prior) {
        problems.push(`second run did not list ${item.id} under previously decided`);
        continue;
      }
      const expected = expectVerdict(item);
      if (prior.verdict !== expected) problems.push(`${item.id} ledger verdict is ${prior.verdict}, expected ${expected}`);
    }
  } else {
    for (const item of [...spec.accept, ...spec.reject]) {
      const expected = expectVerdict(item);
      const found = result.raised.find((finding) => finding.id === item.id);
      const prior = priorFor(item);
      if (!found && !prior && !missing.includes(item.id)) problems.push(`missing ${item.id}`);
      if (found && found.verdict !== expected) problems.push(`${item.id} verdict is ${found.verdict}, expected ${expected}`);
      if (prior && prior.verdict !== expected) {
        problems.push(`${item.id} ledger verdict is ${prior.verdict}, expected ${expected}`);
      }
    }
  }
  for (const id of missing) problems.push(`missing evidence for ${id}`);
  return problems;
}

function bullet(finding, extra = '') {
  const evidence = (finding.evidence || []).map((item) => `\`${item}\``).join(', ') || 'none';
  return [
    `- **${finding.id}** — ${finding.claim || finding.fingerprint?.claim || finding.id}`,
    `  - verdict: \`${finding.verdict}\` (\`${finding.reason}\`)${extra}`,
    `  - ${finding.rationale || ''}`,
    `  - evidence: ${evidence}`,
  ].join('\n');
}

function ledgerBullet(entry) {
  return bullet(
    {
      id: entry.finding_id || entry.id,
      claim: entry.fingerprint?.claim || entry.id,
      verdict: entry.verdict,
      reason: entry.reason,
      rationale: entry.rationale,
      evidence: entry.evidence,
    },
    `, ${entry.id}`,
  );
}

export function formatReportMd(result) {
  const accepted = result.accepted.length
    ? result.accepted.map((finding) => bullet(finding)).join('\n')
    : 'None.';
  const rejected = result.rejected.length
    ? result.rejected.map((finding) => bullet(finding)).join('\n')
    : 'None.';
  const prior = result.previouslyDecided.length
    ? result.previouslyDecided.map((entry) => ledgerBullet(entry)).join('\n')
    : 'None.';
  return [
    '# PTAL report',
    '',
    `Run: \`${result.runId}\``,
    '',
    '## Accepted',
    '',
    accepted,
    '',
    '## Audit trail',
    '',
    '### Rejected',
    '',
    rejected,
    '',
    `### Previously decided (${result.previouslyDecided.length})`,
    '',
    prior,
    '',
    `Raised already-decided items: ${result.raisedAlreadyDecided}`,
    '',
  ].join('\n');
}

function htmlList(title, body) {
  return `<section><h2>${escapeHtml(title)}</h2>${body}</section>`;
}

function htmlItems(items, render) {
  if (!items.length) return '<p>None.</p>';
  return `<ul>${items.map((item) => `<li>${render(item)}</li>`).join('')}</ul>`;
}

export function formatReportHtml(result) {
  const itemHtml = (finding) =>
    `<strong>${escapeHtml(finding.id)}</strong> — ${escapeHtml(finding.claim)} ` +
    `(${escapeHtml(finding.verdict)} / ${escapeHtml(finding.reason)}). ${escapeHtml(finding.rationale)}`;
  const priorHtml = (entry) =>
    `<strong>${escapeHtml(entry.id)}</strong> — ${escapeHtml(entry.fingerprint?.claim || '')} ` +
    `(${escapeHtml(entry.verdict)} / ${escapeHtml(entry.reason)}).`;
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><title>PTAL report</title></head><body>',
    '<h1>PTAL report</h1>',
    `<p>Run: ${escapeHtml(result.runId)}</p>`,
    htmlList('Accepted', htmlItems(result.accepted, itemHtml)),
    '<h2>Audit trail</h2>',
    htmlList('Rejected', htmlItems(result.rejected, itemHtml)),
    htmlList(
      `Previously decided (${result.previouslyDecided.length})`,
      htmlItems(result.previouslyDecided, priorHtml),
    ),
    `<p>Raised already-decided items: ${result.raisedAlreadyDecided}</p>`,
    '</body></html>',
    '',
  ].join('\n');
}

export function reviewRun({
  spec,
  appDir,
  runDir,
  metas,
  dedupMetas,
  indexText,
  ledger = [],
  runId = 'unknown',
  date = new Date().toISOString().slice(0, 10),
  commit = '',
  expectNoNew = false,
}) {
  const findings = [];
  const missing = [];
  for (const item of [...spec.accept, ...spec.reject]) {
    const finding = adjudicateItem(item, { appDir, runDir, metas });
    if (!finding) missing.push(item.id);
    else findings.push(finding);
  }
  const ledgerResult = applyLedger(findings, ledger, { runId, date, commit });
  const problems = [
    ...dedupProblems(spec, { indexText, dedupMetas }),
    ...expectationProblems(spec, ledgerResult, { missing, expectNoNew }),
  ];
  const result = {
    ...ledgerResult,
    runId,
    missing,
    problems,
    ok: problems.length === 0,
  };
  result.reportMd = formatReportMd(result);
  result.reportHtml = formatReportHtml(result);
  return result;
}

export function readLedger(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split(/\n/);
  const entries = [];
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      throw new Error(`${file}:${index + 1} is not valid JSON`);
    }
  });
  return entries;
}

export function appendLedger(file, entries) {
  appendDecisions(file, entries);
}

function gitCommit(cwd) {
  try {
    return execSync('git rev-parse HEAD', {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function readRunId(runDir) {
  const manifestPath = path.join(runDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest.runId) return String(manifest.runId);
      // Local-mode manifests record startedAt and name the directory run-<id>.
      if (manifest.startedAt) return String(manifest.startedAt);
    } catch {
      // Fall through to the directory name.
    }
  }
  return path.basename(runDir) || 'unknown';
}

function findingRecord(finding, status) {
  return {
    id: finding.id,
    fingerprint: finding.fingerprint,
    claim: finding.claim,
    verdict: finding.verdict,
    reason: finding.reason,
    status,
    evidence: finding.evidence,
    advocate_position: finding.advocatePosition,
  };
}

function writeArtifacts(runDir, result) {
  const lines = [];
  for (const finding of result.raised) {
    lines.push(findingRecord(finding, finding.verdict === 'reject' ? 'rejected' : 'accepted'));
  }
  for (const entry of result.previouslyDecided) {
    lines.push({
      id: entry.id,
      fingerprint: entry.fingerprint,
      claim: entry.fingerprint?.claim || '',
      verdict: entry.verdict,
      reason: entry.reason,
      status: 'previously-decided',
      evidence: entry.evidence,
      advocate_position: entry.advocate_position,
    });
  }
  fs.writeFileSync(
    path.join(runDir, 'findings.jsonl'),
    lines.map((line) => JSON.stringify(line)).join('\n') + (lines.length ? '\n' : ''),
  );
  fs.writeFileSync(path.join(runDir, 'report.md'), result.reportMd);
  fs.writeFileSync(path.join(runDir, 'report.html'), result.reportHtml);
  const summary = {
    ok: result.ok,
    runId: result.runId,
    accepted: result.accepted.map((finding) => finding.id),
    rejected: result.rejected.map((finding) => finding.id),
    previouslyDecided: result.previouslyDecided.map((entry) => entry.id),
    raisedAlreadyDecided: result.raisedAlreadyDecided,
    missing: result.missing,
    problems: result.problems,
  };
  fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(summary, null, 2) + '\n');
  return summary;
}

export async function cmdReport(args = []) {
  if (hasFlag(args, '--help') || hasFlag(args, '-h')) {
    console.log(`ptal report — render a compact interactive HTML report to /tmp and serve it.

Usage:
  ptal report [--input <file>] [--run-dir <dir>] [--title <text>] [--note <text>]
              [--out <file.html>] [--rejections <path>] [--no-serve]
  ptal report --design [--check|--captures] [--run-dir <dir>]
  ptal report --review [--config <path>] [--expect-no-new]
  ptal report --stop

Options:
  --input <file>        JSON array, JSONL, or { title, items } (no strict schema)
  --run-dir <path>      run directory (default: current run)
  --title <text>        report heading
  --note <text>         optional top banner note (e.g. code-only pass)
  --out <file.html>     output path (default: unique file under /tmp/ptal-reports/;
                        never overwrites an existing file)
  --rejections <path>   rejection log updated when selecting "reject" (default: .ptal/rejections.md)
  --no-serve            write the HTML file and exit without starting the HTTP server
  --stop                stop any background report servers tracked under <tmpdir>/ptal-reports
  --design              render (or --check / --captures) design-review.html
  --review              judge the example run against .ptal/review.json
`);
    return { ok: true };
  }

  if (hasFlag(args, '--stop')) {
    const res = stopReportServers();
    console.log(`[ptal] stopped ${res.stopped} report server(s) (pruned ${res.pruned} stale)`);
    return { ok: true, ...res };
  }

  if (hasFlag(args, '--design')) {
    const { cmdDesignReview } = await import('./design-review-html.mjs');
    const passthrough = args.filter((arg) => arg !== '--design');
    const hasCheckOrCaptures = hasFlag(passthrough, '--check') || hasFlag(passthrough, '--captures');
    return await cmdDesignReview(hasCheckOrCaptures ? passthrough : ['--html', ...passthrough]);
  }

  const inputArg = getArg(args, '--input', '');
  const runDirArg = getArg(args, '--run-dir', '');
  const configArg = getArg(args, '--config', '');
  const configPath = resolveOptionalConfigPath(configArg || undefined);
  const config = configPath ? await loadConfig(configPath) : null;

  let resolvedRun = runDirArg ? path.resolve(runDirArg) : '';
  if (!resolvedRun && config?.workDir) {
    const stateFile = path.join(config.workDir, 'state.json');
    if (fs.existsSync(stateFile)) {
      try {
        resolvedRun = JSON.parse(fs.readFileSync(stateFile, 'utf8')).runDir || '';
      } catch {
        resolvedRun = '';
      }
    }
    if (!resolvedRun) {
      const current = path.join(config.workDir, 'current');
      if (fs.existsSync(current)) resolvedRun = fs.realpathSync(current);
    }
  }

  if (reportMode(args, resolvedRun) === 'findings') {
    const noServe = hasFlag(args, '--no-serve');
    const rejectionsPath = getArg(
      args,
      '--rejections',
      path.join(config?.baseDir || process.cwd(), '.ptal', 'rejections.md'),
    );
    const written = writeFindingsReport({
      inputFile: inputArg,
      runDir: resolvedRun,
      title: getArg(args, '--title', '') || (config?.name ? `${config.name} report` : ''),
      project: config?.slug || config?.name || path.basename(config?.baseDir || process.cwd()),
      note: getArg(args, '--note', ''),
      out: getArg(args, '--out', ''),
      rejectionsPath,
      served: !noServe,
    });
    console.log(`[ptal] report saved: ${written.htmlPath} (${written.count} findings)`);
    if (noServe) return written;
    const { url } = await serveReport({
      htmlPath: written.htmlPath,
      runDir: written.runDir,
      rejectionsPath,
    });
    console.log(`[ptal] open in browser: ${url}`);
    console.log(`[ptal] rejections log:  ${path.resolve(rejectionsPath)}`);
    return { ...written, url };
  }

  if (!config) {
    throw new Error('Config file not found. Pass --input <file> or --config <path>.');
  }
  if (!resolvedRun || !fs.existsSync(resolvedRun)) {
    throw new Error('No run directory found. Pass --run-dir <path>.');
  }

  const ledgerFile = path.resolve(getArg(args, '--ledger', path.join(config.baseDir, DECISIONS_ARTIFACT.file)));

  const specFile = path.join(config.baseDir, REVIEW_SPEC);
  if (!fs.existsSync(specFile)) {
    throw new Error(`Review spec not found at ${specFile}`);
  }
  const spec = loadReviewSpec(specFile);
  const dedupDir = path.join(resolvedRun, 'design-review-shots');
  const indexPath = path.join(dedupDir, 'INDEX.md');
  const result = reviewRun({
    spec,
    appDir: config.baseDir,
    runDir: resolvedRun,
    metas: readShotMetas(resolvedRun),
    dedupMetas: readOptionalMetas(dedupDir),
    indexText: fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : null,
    ledger: readLedger(ledgerFile),
    runId: readRunId(resolvedRun),
    commit: gitCommit(config.baseDir),
    expectNoNew: hasFlag(args, '--expect-no-new'),
  });
  if (result.ok) appendLedger(ledgerFile, result.appended);
  const summary = writeArtifacts(resolvedRun, result);
  console.log(result.reportMd);
  if (!result.ok) throw new Error(`report failed: ${result.problems.join('; ')}`);
  console.log(
    `[ptal] report ok: accepted ${summary.accepted.length}, rejected ${summary.rejected.length}, previously decided ${summary.previouslyDecided.length}, raised already-decided ${summary.raisedAlreadyDecided}`,
  );
  console.log(`[ptal] ledger: ${ledgerFile}`);
  return summary;
}
