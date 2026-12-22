/**
 * Interactive design review page.
 *
 * `ptal report --design` reads design findings and renders an editorial
 * side-by-side comparison page:
 * - Sticky top bar with Side-by-side / Compare slider toggle and "Copy feedback"
 * - Scrollable section pill nav jumping to assessment and each change
 * - Side-by-side Current vs. Suggested preview (images and standalone HTML mockups)
 * - Per-change decision selector (accept / file issue / reject) + optional comment
 *   persisted in localStorage and associated with each change in "Copy feedback"
 * - 100% offline-capable (inline CSS, single inline script, no remote assets)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { docsPath, loadConfig, resolveOptionalConfigPath, resolveRunDir } from './config.mjs';
import { serveReport, uniqueReportPath } from './findings-report.mjs';
import { VERDICTS } from './constants.mjs';
import {
  IMAGE_MIME,
  STUDIO_DARK_TOKENS_CSS,
  STUDIO_LIGHT_TOKENS_CSS,
  buildThemeToggleJs,
  buildToastJs,
  renderInlineMarkdown,
  renderReportMetaTags,
} from './ui-shared.mjs';
import { escapeHtml, getArg, hasFlag, safeJson } from './utils.mjs';

export const DESIGN_REVIEW_HTML_FILENAME = 'design-review.html';
export const DESIGN_FINDINGS_FILENAME = 'design-findings.json';
export const DESIGN_ASSESSMENT_FILENAME = 'design-assessment.md';
export const DESIGN_TIERS = ['tactical', 'radical'];
export const DESIGN_DIMENSIONS = ['hierarchy', 'typography', 'layout', 'affordance', 'flow', 'accessibility'];

function readDesignJson(filePath, label = 'json') {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`failed to parse ${label} at ${filePath}: ${err.message}`);
  }
}

function assertDesignFindings(doc) {
  if (!doc || (typeof doc !== 'object' && !Array.isArray(doc))) {
    throw new Error('design findings must be a JSON array or object with a findings array');
  }
}

function renderDesignAssessment(doc) {
  if (!doc || typeof doc !== 'object') return '';
  const summary = doc.summary || doc.assessment || '';
  return summary ? String(summary) : '';
}

const IMAGE_RE = /\.(png|jpe?g|webp|gif|svg)$/i;
const HTML_RE = /\.(html?|htm)$/i;

const VERDICT_LABELS = {
  accept: 'accept',
  'accept-modified': 'accept-modified',
  reject: 'reject',
  'defer-human': 'defer-human',
  'needs-evidence': 'needs-evidence',
  undecided: 'undecided',
};

function isInside(root, file) {
  const rel = path.relative(root, file);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function encodeRelative(fromDir, abs) {
  const rel = path.relative(fromDir, abs).split(path.sep).join('/');
  if (!rel) return null;
  return rel.split('/').map((part) => encodeURIComponent(part)).join('/');
}

function realRootIfExists(dir) {
  const abs = path.resolve(dir);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function lstatSafe(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Resolve a safe local asset path inside `runDir` or `htmlDir`.
 * Resolves symlinks against realpath'd allowed roots before reading or linking,
 * and drops non-existent files when `runDir` exists on disk.
 * Returns `{ abs, href, kind: 'image' | 'html', srcdoc }` or `null`.
 */
function resolveAsset(file, { runDir, htmlDir, extraDirs = [], served = false, inlineOutsideRun = false } = {}) {
  if (!runDir || !htmlDir || file == null) return null;
  const trimmed = String(file).trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) return null;
  if (trimmed.includes('\\') || trimmed.includes('\0')) return null;

  const absRunDir = path.resolve(runDir);
  const absHtmlDir = path.resolve(htmlDir);
  const realRunDir = realRootIfExists(absRunDir);
  const realHtmlDir = realRootIfExists(absHtmlDir);
  const outsideRun = !isInside(realRunDir, realHtmlDir);

  const allowedRoots = [absRunDir, ...extraDirs, ...(outsideRun ? [] : [absHtmlDir])]
    .filter((d) => typeof d === 'string' && d.trim())
    .map((d) => path.resolve(d));
  const rootPairs = allowedRoots.map((root) => ({ root, realRoot: realRootIfExists(root) }));

  const candidates = [];
  const seen = new Set();
  const addCandidate = (abs, owner) => {
    const resolved = path.resolve(abs);
    if (seen.has(resolved)) return;
    if (isInside(owner.root, resolved)) {
      seen.add(resolved);
      candidates.push({ abs: resolved, owner });
    }
  };
  if (path.isAbsolute(trimmed)) {
    const resolved = path.resolve(trimmed);
    const owner = rootPairs.find((p) => isInside(p.root, resolved));
    if (owner) addCandidate(resolved, owner);
  } else {
    for (const pair of rootPairs) addCandidate(path.resolve(pair.root, trimmed), pair);
  }
  if (!candidates.length) return null;

  let chosen = null;
  let realChosen = null;
  let exists = false;
  let rejectedExisting = false;

  for (const { abs, owner } of candidates) {
    const lst = lstatSafe(abs);
    if (!lst) continue;
    let realPath;
    try {
      realPath = fs.realpathSync(abs);
    } catch {
      rejectedExisting = true;
      continue;
    }
    if (!isInside(owner.realRoot, realPath)) {
      rejectedExisting = true;
      continue;
    }
    try {
      if (!fs.statSync(realPath).isFile()) {
        rejectedExisting = true;
        continue;
      }
    } catch {
      rejectedExisting = true;
      continue;
    }
    chosen = abs;
    realChosen = realPath;
    exists = true;
    break;
  }

  if (!exists) {
    if (rejectedExisting || fs.existsSync(absRunDir)) return null;
    chosen = candidates[0].abs;
    realChosen = chosen;
  }

  const ext = path.extname(trimmed.split('?')[0].split('#')[0]).toLowerCase();
  const kind = HTML_RE.test(ext) ? 'html' : 'image';

  if (inlineOutsideRun && outsideRun && exists) {
    const size = fs.statSync(realChosen).size;
    if (kind === 'html' && size <= 1024 * 1024) {
      return {
        abs: realChosen,
        href: null,
        kind,
        srcdoc: fs.readFileSync(realChosen, 'utf8'),
        label: trimmed,
      };
    }
    if (kind === 'image' && IMAGE_MIME[ext] && size <= 5 * 1024 * 1024) {
      return {
        abs: realChosen,
        href: `data:${IMAGE_MIME[ext]};base64,${fs.readFileSync(realChosen).toString('base64')}`,
        kind,
        srcdoc: null,
        label: trimmed,
      };
    }
  }

  if (served && isInside(exists ? realRunDir : absRunDir, exists ? realChosen : chosen)) {
    const rel = path.relative(exists ? realRunDir : absRunDir, exists ? realChosen : chosen)
      .split(path.sep)
      .join('/');
    const href = `/files/${rel.split('/').map((p) => encodeURIComponent(p)).join('/')}`;
    return { abs: realChosen, href, kind, srcdoc: null, label: trimmed };
  }

  return { abs: realChosen, href: encodeRelative(absHtmlDir, chosen), kind, srcdoc: null, label: trimmed };
}

/**
 * Relative URL for a screenshot inside the run directory or the HTML directory.
 * Remote URLs, path traversal, and symlinks escaping allowed roots are dropped.
 */
export function reviewImageHref(file, { runDir, htmlDir }) {
  if (!runDir || !htmlDir) return null;
  if (file == null) return null;
  const trimmed = String(file).trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) return null;
  if (trimmed.includes('\\') || trimmed.includes('\0')) return null;

  const absRunDir = path.resolve(runDir);
  const absHtmlDir = path.resolve(htmlDir);
  const rootPairs = [
    { root: absRunDir, realRoot: realRootIfExists(absRunDir) },
    ...(isInside(absRunDir, absHtmlDir)
      ? [{ root: absHtmlDir, realRoot: realRootIfExists(absHtmlDir) }]
      : []),
  ];
  const candidates = [];
  if (path.isAbsolute(trimmed)) {
    const resolved = path.resolve(trimmed);
    const owner = rootPairs.find((p) => isInside(p.root, resolved));
    if (owner) candidates.push({ abs: resolved, owner });
  } else {
    for (const pair of rootPairs) {
      const resolved = path.resolve(pair.root, trimmed);
      if (isInside(pair.root, resolved)) candidates.push({ abs: resolved, owner: pair });
    }
  }
  let fallback = null;
  let rejectedExisting = false;
  for (const { abs, owner } of candidates) {
    const lst = lstatSafe(abs);
    if (lst) {
      let realPath;
      try {
        realPath = fs.realpathSync(abs);
      } catch {
        rejectedExisting = true;
        continue;
      }
      if (!isInside(owner.realRoot, realPath)) {
        rejectedExisting = true;
        continue;
      }
      return encodeRelative(absHtmlDir, abs);
    }
    if (!fallback) fallback = encodeRelative(absHtmlDir, abs);
  }
  if (rejectedExisting) return null;
  return fallback;
}

function edgeKey(edge) {
  if (!edge || typeof edge !== 'object') return '';
  if (edge.id) return String(edge.id);
  if (!edge.from || !edge.to) return '';
  const action = edge.action || '';
  return action ? `${edge.from} -> ${edge.to} | ${action}` : '';
}

function nodeById(graph) {
  return new Map((Array.isArray(graph?.nodes) ? graph.nodes : []).map((node) => [node.id, node]));
}

function endpointIds(finding, graph) {
  const ids = new Set(Array.isArray(finding?.nodes) ? finding.nodes : []);
  const wanted = new Set(Array.isArray(finding?.edges) ? finding.edges : []);
  for (const edge of Array.isArray(graph?.edges) ? graph.edges : []) {
    if (!wanted.has(edgeKey(edge))) continue;
    if (edge.from) ids.add(String(edge.from));
    if (edge.to) ids.add(String(edge.to));
  }
  return ids;
}

function routesFor(ids, graph) {
  const nodes = nodeById(graph);
  const routes = new Set();
  for (const id of ids) {
    const route = nodes.get(id)?.route;
    if (typeof route === 'string' && route) routes.add(route);
  }
  return routes;
}

function textOrNull(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function isImageRef(value) {
  return typeof value === 'string' && IMAGE_RE.test(value.trim().split(/[?#]/, 1)[0]);
}

function screenshotSet(record) {
  const list = record?.evidence?.screenshots;
  if (!Array.isArray(list)) return new Set();
  return new Set(list.filter((item) => typeof item === 'string').map((item) => item.trim()));
}

function designShots(finding) {
  return [finding.before, finding.after, finding.mockup, ...(Array.isArray(finding.regressions) ? finding.regressions : [])]
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim());
}

/**
 * A candidate matches when its direction agrees and it is anchored to this
 * finding by route, node id, claim, or a shared screenshot.
 */
function candidateScore(finding, candidate, graph) {
  if (!candidate || typeof candidate !== 'object') return 0;
  if (candidate.category && candidate.category !== 'design') return 0;
  const fp = candidate.fingerprint;
  if (!fp || typeof fp !== 'object' || fp.direction !== finding.direction) return 0;
  const ids = endpointIds(finding, graph);
  const routes = routesFor(ids, graph);
  const screen = typeof fp.screen === 'string' ? fp.screen : '';
  const component = typeof fp.component === 'string' ? fp.component : '';
  const claim = typeof fp.claim === 'string' ? fp.claim : '';
  if (screen && routes.size && !routes.has(screen) && !ids.has(component)) return 0;
  const shots = screenshotSet(candidate);
  const shotHit = designShots(finding).some((shot) => shots.has(shot));
  const screenHit = Boolean(screen && routes.has(screen));
  const componentHit = Boolean(component && ids.has(component));
  const claimHit = Boolean(claim && (claim === finding.title || claim === finding.proposal));
  if (!screenHit && !componentHit && !claimHit && !shotHit) return 0;
  return 1 + (screenHit ? 4 : 0) + (componentHit ? 4 : 0) + (claimHit ? 2 : 0) + (shotHit ? 3 : 0);
}

function ledgerMatches(finding, entry, graph) {
  if (!entry || typeof entry !== 'object' || !VERDICTS.includes(entry.verdict)) return false;
  const fp = entry.fingerprint;
  if (!fp || typeof fp !== 'object' || fp.direction !== finding.direction) return false;
  const ids = endpointIds(finding, graph);
  const routes = routesFor(ids, graph);
  const screen = typeof fp.screen === 'string' ? fp.screen : '';
  const component = typeof fp.component === 'string' ? fp.component : '';
  const claim = typeof fp.claim === 'string' ? fp.claim : '';
  if (screen && routes.size && !routes.has(screen) && !ids.has(component)) return false;
  if (claim && claim !== finding.title && claim !== finding.proposal) return false;
  const screenHit = Boolean(screen && routes.has(screen));
  const componentHit = Boolean(component && ids.has(component));
  const claimHit = Boolean(claim && (claim === finding.title || claim === finding.proposal));
  return screenHit || componentHit || claimHit;
}

function assignCandidates(findings, candidates, graph) {
  const pairs = [];
  candidates.forEach((candidate, index) => {
    findings.forEach((finding, findingIndex) => {
      const score = candidateScore(finding, candidate, graph);
      if (score > 0) pairs.push({ score, index, findingIndex });
    });
  });
  pairs.sort((a, b) => b.score - a.score || b.index - a.index || a.findingIndex - b.findingIndex);
  const usedCandidates = new Set();
  const usedFindings = new Set();
  const assigned = new Map();
  for (const pair of pairs) {
    if (usedCandidates.has(pair.index) || usedFindings.has(pair.findingIndex)) continue;
    usedCandidates.add(pair.index);
    usedFindings.add(pair.findingIndex);
    assigned.set(pair.findingIndex, candidates[pair.index]);
  }
  return assigned;
}

function latestBy(ledger, pred) {
  let matched = null;
  for (const entry of ledger) {
    if (pred(entry)) matched = entry;
  }
  return matched;
}

/**
 * The current line is the last match. `finding_id` wins, then the fingerprint,
 * then `decision_ref`. A `reopen` line is current and not a settled verdict.
 */
function latestLedger(finding, candidate, ledger, graph) {
  const findingId = textOrNull(candidate?.id);
  if (findingId) {
    const byFinding = latestBy(
      ledger,
      (entry) => entry?.finding_id === findingId && VERDICTS.includes(entry.verdict),
    );
    if (byFinding) return byFinding;
  }
  const byFingerprint = latestBy(ledger, (entry) => ledgerMatches(finding, entry, graph));
  if (byFingerprint) return byFingerprint;
  const ref = textOrNull(candidate?.decision_ref);
  if (!ref) return null;
  return latestBy(ledger, (entry) => entry?.id === ref && VERDICTS.includes(entry.verdict));
}

function advocateCase(candidate, ledgerEntry, finding = null) {
  const fromCandidate = candidate?.advocate;
  const fromFinding = finding?.advocate && typeof finding.advocate === 'object' ? finding.advocate : null;
  const position = textOrNull(fromCandidate?.position) || textOrNull(fromFinding?.position) || textOrNull(ledgerEntry?.advocate_position);
  const argument = textOrNull(fromCandidate?.argument) || textOrNull(fromFinding?.argument) || textOrNull(ledgerEntry?.rationale);
  const evidence = [];
  if (Array.isArray(fromCandidate?.evidence)) evidence.push(...fromCandidate.evidence);
  if (Array.isArray(fromFinding?.evidence)) evidence.push(...fromFinding.evidence);
  if (Array.isArray(ledgerEntry?.evidence)) evidence.push(...ledgerEntry.evidence);
  return { position, argument, evidence };
}

function counterFiles(finding, advocate) {
  const primary = new Set(
    [finding.before, finding.after, finding.mockup]
      .filter((item) => typeof item === 'string')
      .map((item) => item.trim()),
  );
  const files = [];
  const seen = new Set();
  const push = (file) => {
    const raw = typeof file === 'string'
      ? file
      : (file && typeof file === 'object' ? (file.screenshot || file.file || file.path || file.src || '') : '');
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || primary.has(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    files.push(trimmed);
  };
  for (const file of Array.isArray(finding.regressions) ? finding.regressions : []) push(file);
  for (const file of advocate.evidence) {
    if (isImageRef(file)) push(file);
  }
  return files;
}

function nodeImage(node, scope) {
  if (!node) return null;
  if (node.shot) {
    const href = reviewImageHref(path.join(scope.htmlDir, String(node.shot)), scope);
    if (href) return href;
  }
  for (const source of Array.isArray(node.sources) ? node.sources : []) {
    const href = reviewImageHref(source, scope);
    if (href) return href;
  }
  return null;
}

function shortLabel(value, max = 22) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function inlineMarkdown(text) {
  return renderInlineMarkdown(text);
}

function renderMarkdown(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let list = [];
  const flush = () => {
    if (!list.length) return;
    out.push(`<ul>${list.map((item) => `<li>${inlineMarkdown(item)}</li>`).join('')}</ul>`);
    list = [];
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (heading) {
      flush();
      const level = Math.min(3, heading[1].length + 1);
      out.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
      continue;
    }
    if (trimmed.startsWith('- ')) {
      list.push(trimmed.slice(2));
      continue;
    }
    flush();
    out.push(`<p>${inlineMarkdown(trimmed)}</p>`);
  }
  flush();
  return out.join('\n');
}

function countBy(findings, valueOf) {
  const counts = new Map();
  for (const finding of findings) {
    const value = valueOf(finding);
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return counts;
}

/**
 * Join design findings with candidate advocate cases and ledger verdicts.
 * The latest ledger line wins: `finding_id` first, then the fingerprint, then
 * `decision_ref`. A `reopen` line is not a settled verdict. A taste-only
 * `defaultVerdict` is used only when the ledger has no current line.
 */
export function buildDesignReviewModel({
  graph = { nodes: [], edges: [] },
  doc,
  assessment = '',
  candidates = [],
  ledger = [],
  runDir,
  htmlDir,
  assetDirs = [],
  title = '',
  project = '',
  reportId = crypto.randomBytes(6).toString('hex'),
  rejectionsPath = '.ptal/rejections.md',
  served = false,
  inlineOutsideRun = false,
} = {}) {
  if (!runDir || !htmlDir) throw new Error('design review html requires a run directory');
  assertDesignFindings(doc);
  const safeGraph = graph && typeof graph === 'object' ? graph : { nodes: [], edges: [] };
  const extraDirs = [safeGraph.outputDir, ...assetDirs].filter(Boolean);
  const scope = { runDir, htmlDir, extraDirs, served, inlineOutsideRun };
  const findings = Array.isArray(doc) ? doc : (Array.isArray(doc?.findings) ? doc.findings : []);
  const assigned = assignCandidates(findings, Array.isArray(candidates) ? candidates : [], safeGraph);
  const nodes = Array.isArray(safeGraph.nodes) ? safeGraph.nodes : [];
  const byNode = nodeById(safeGraph);

  const items = findings.map((finding, index) => {
    const candidate = assigned.get(index) || null;
    const ledgerEntry = latestLedger(finding, candidate, Array.isArray(ledger) ? ledger : [], safeGraph);
    const advocate = advocateCase(candidate, ledgerEntry, finding);
    const reopened = ledgerEntry?.action === 'reopen';
    let verdict = !reopened && ledgerEntry ? ledgerEntry.verdict : null;
    let verdictSource = verdict ? 'ledger' : null;
    const inlineVerdict = textOrNull(finding.judge?.verdict);
    if (reopened) {
      verdict = 'undecided';
      verdictSource = 'reopened';
    } else if (!verdict && inlineVerdict && VERDICTS.includes(inlineVerdict)) {
      verdict = inlineVerdict;
      verdictSource = 'judge';
    } else if (!verdict && VERDICTS.includes(finding.defaultVerdict)) {
      verdict = finding.defaultVerdict;
      verdictSource = 'default';
    } else if (!verdict && finding.tasteOnly) {
      verdict = 'defer-human';
      verdictSource = 'default';
    }
    if (!verdict) {
      verdict = 'undecided';
      verdictSource = 'none';
    }
    const hrefs = counterFiles(finding, advocate)
      .map((file) => {
        const asset = resolveAsset(file, scope);
        return asset?.href ? { file, href: asset.href } : null;
      })
      .filter(Boolean);
    const linked = endpointIds(finding, safeGraph);
    const firstNode = [...(finding.nodes || []), ...linked][0];
    const currentAsset = nodeImage(byNode.get(firstNode), scope)
      ? resolveAsset(byNode.get(firstNode)?.shot, { runDir, htmlDir: safeGraph.outputDir || htmlDir, served, inlineOutsideRun }) || { href: nodeImage(byNode.get(firstNode), scope), kind: 'image', srcdoc: null }
      : null;
    const beforeAsset = resolveAsset(finding.before, scope)
      || (typeof finding.beforeText === 'string' && finding.beforeText.trim()
        ? { kind: 'text', text: finding.beforeText, href: null, srcdoc: null }
        : null);
    const afterAsset = resolveAsset(finding.after, scope)
      || (typeof finding.afterText === 'string' && finding.afterText.trim()
        ? { kind: 'text', text: finding.afterText, href: null, srcdoc: null }
        : null);
    const mockupAsset = resolveAsset(finding.mockup, scope)
      || (typeof finding.mockupText === 'string' && finding.mockupText.trim()
        ? { kind: 'text', text: finding.mockupText, href: null, srcdoc: null }
        : null);
    const showCounter = hrefs.length > 0 || Boolean(advocate.argument && advocate.position && advocate.position !== 'concede');
    const id = textOrNull(finding.id) || `DF-${String(index + 1).padStart(4, '0')}`;
    const tier = textOrNull(finding.tier) || (mockupAsset ? 'radical' : 'tactical');
    return {
      index,
      id,
      tier,
      dimension: textOrNull(finding.dimension) || 'unset',
      lens: textOrNull(finding.lens) || 'ergonomics',
      direction: textOrNull(finding.direction) || '',
      title: textOrNull(finding.title) || textOrNull(finding.summary) || `Change ${index + 1}`,
      proposal: textOrNull(finding.proposal) || textOrNull(finding.fix) || textOrNull(finding.recommendation) || '',
      rationale: textOrNull(finding.rationale) || textOrNull(finding.why) || textOrNull(finding.what),
      risk: textOrNull(finding.risk) || textOrNull(finding.risks),
      steps: Array.isArray(finding.steps)
        ? finding.steps.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)
        : [],
      caveat: textOrNull(finding.caveat),
      verdict,
      verdictSource,
      decisionId: textOrNull(ledgerEntry?.id),
      decidedBy: textOrNull(ledgerEntry?.decided_by),
      reopened,
      route: textOrNull(finding.route),
      nodes: [...linked],
      edges: Array.isArray(finding.edges) ? [...finding.edges] : [],
      beforeHref: beforeAsset?.href || null,
      afterHref: afterAsset?.href || null,
      mockupHref: mockupAsset?.href || null,
      currentHref: currentAsset?.href || null,
      beforeAsset,
      afterAsset,
      mockupAsset,
      currentAsset,
      counter: hrefs,
      advocatePosition: advocate.position,
      advocateArgument: advocate.argument,
      showCounter,
      conceded: advocate.position === 'concede' && !showCounter,
    };
  });

  const tierCounts = countBy(items, (item) => item.tier);
  const dimensionCounts = countBy(items, (item) => item.dimension);
  const verdictCounts = countBy(items, (item) => item.verdict);

  return {
    title: textOrNull(title) || textOrNull(doc?.title) || 'Design review',
    project: project || (rejectionsPath && path.basename(path.dirname(path.resolve(rejectionsPath))) === '.ptal'
      ? path.basename(path.dirname(path.dirname(path.resolve(rejectionsPath))))
      : ''),
    runDir: path.resolve(runDir),
    reportId,
    rejectionsPath,
    served,
    assessmentHtml: assessment && String(assessment).trim()
      ? renderMarkdown(assessment)
      : '<p>No assessment.</p>',
    counts: {
      screens: nodes.length,
      flows: Array.isArray(safeGraph.edges) ? safeGraph.edges.length : 0,
      findings: items.length,
      tactical: tierCounts.get('tactical') || 0,
      radical: tierCounts.get('radical') || 0,
      counterCases: items.filter((item) => item.counter.length > 0).length,
      ledgerVerdicts: items.filter((item) => item.verdictSource === 'ledger').length,
    },
    filters: {
      tiers: [
        { value: 'all', label: 'All', count: items.length },
        ...DESIGN_TIERS.map((tier) => ({
          value: tier,
          label: tier,
          count: tierCounts.get(tier) || 0,
        })),
      ],
      dimensions: [
        { value: 'all', label: 'All', count: items.length },
        ...DESIGN_DIMENSIONS.filter((dimension) => dimensionCounts.has(dimension)).map((dimension) => ({
          value: dimension,
          label: dimension,
          count: dimensionCounts.get(dimension),
        })),
        ...(dimensionCounts.has('unset')
          ? [{ value: 'unset', label: 'unset', count: dimensionCounts.get('unset') }]
          : []),
      ],
      verdicts: [
        { value: 'all', label: 'All', count: items.length },
        ...[...VERDICTS, 'undecided'].map((verdict) => ({
          value: verdict,
          label: VERDICT_LABELS[verdict] || verdict,
          count: verdictCounts.get(verdict) || 0,
        })),
      ],
    },
    findings: items,
  };
}

function filterButtons(group, options) {
  return options.map((option, index) => (
    `<button type="button" data-filter="${escapeHtml(group)}" data-value="${escapeHtml(option.value)}" aria-pressed="${index === 0 ? 'true' : 'false'}">${escapeHtml(option.label)} <span class="n">${option.count}</span></button>`
  )).join('');
}

function pill(className, text) {
  return `<span class="pill ${className}">${escapeHtml(text)}</span>`;
}

function paneMarkup(className, label, asset, alt, emptyText, { isAfter = false } = {}) {
  const openLink = asset && asset.kind === 'html' && asset.href
    ? `<a class="open-link" href="${escapeHtml(asset.href)}" target="_blank" rel="noopener">Open ↗</a>`
    : '';
  const head = `<div class="col-head"><span class="col-label${isAfter ? ' after' : ''}"><span class="dot"></span>${escapeHtml(label)}</span>${openLink}</div>`;
  if (!asset || (!asset.href && !asset.srcdoc && !asset.text)) {
    return `<figure class="pane ${className}">${head}<div class="frame-shell${isAfter ? ' after-shell' : ''} is-empty"><p class="missing">${escapeHtml(emptyText)}</p></div></figure>`;
  }
  if (asset.kind === 'text') {
    return `<figure class="pane ${className}">${head}<div class="frame-shell${isAfter ? ' after-shell' : ''} is-text"><pre class="text-preview">${escapeHtml(asset.text)}</pre></div></figure>`;
  }
  if (asset.kind === 'html') {
    const srcAttr = asset.srcdoc != null
      ? `srcdoc="${escapeHtml(asset.srcdoc)}"`
      : `src="${escapeHtml(asset.href)}"`;
    return `<figure class="pane ${className}">${head}<div class="frame-shell${isAfter ? ' after-shell' : ''} is-mockup"><iframe class="mockup-frame" sandbox="allow-scripts" loading="lazy" title="${escapeHtml(alt)}" ${srcAttr}></iframe></div></figure>`;
  }
  return `<figure class="pane ${className}">${head}<div class="frame-shell${isAfter ? ' after-shell' : ''}"><button type="button" class="shot-zoom-btn" aria-label="${escapeHtml(`Inspect ${alt}`)}"><img class="shot ${className}" alt="${escapeHtml(alt)}" src="${escapeHtml(asset.href)}" loading="lazy"></button></div></figure>`;
}

function shotFigure(className, caption, href, alt) {
  const asset = href ? { href, kind: HTML_RE.test(href) ? 'html' : 'image', srcdoc: null } : null;
  const isAfter = className === 'after' || className === 'mockup';
  return paneMarkup(className, caption, asset, alt, `No ${caption.toLowerCase()} preview yet.`, { isAfter });
}

function tacticalCompare(item) {
  const bothImages = Boolean(
    item.beforeAsset?.kind === 'image' && item.beforeAsset?.href
    && item.afterAsset?.kind === 'image' && item.afterAsset?.href,
  );
  const left = paneMarkup(
    'before',
    'Before · Current',
    item.beforeAsset || item.currentAsset,
    `Before: ${item.title}`,
    'No current screenshot captured yet.',
  );
  const right = paneMarkup(
    'after',
    'After · Suggested',
    item.afterAsset || item.mockupAsset,
    `After: ${item.title}`,
    'No suggested preview yet — see proposed change below.',
    { isAfter: true },
  );
  if (!bothImages) {
    return `<div class="compare" data-mode="side"><div class="side-stage">${left}${right}</div></div>`;
  }
  return `<div class="compare has-slider" data-mode="side" style="--pos: 50%">
    <div class="side-stage">${left}${right}</div>
    <div class="slider-stage">
      <div class="slider-frame">
        <img class="slider-img slider-after" alt="${escapeHtml(`After: ${item.title}`)}" draggable="false">
        <img class="slider-img slider-before" alt="${escapeHtml(`Before: ${item.title}`)}" draggable="false">
        <div class="slider-divider" aria-hidden="true"><div class="slider-knob">⇄</div></div>
        <span class="slider-badge slider-badge-left" aria-hidden="true">Before</span>
        <span class="slider-badge slider-badge-right" aria-hidden="true">After</span>
        <input class="slider" type="range" min="0" max="100" value="50" aria-label="${escapeHtml(`Drag to compare before and after for ${item.title}`)}">
      </div>
      <div class="slider-hint">Drag anywhere on the preview to compare before and after</div>
    </div>
  </div>`;
}

function radicalCompare(item) {
  const left = paneMarkup(
    'current',
    'Current · Screen',
    item.currentAsset || item.beforeAsset,
    `Current screen: ${item.title}`,
    'No current screenshot captured yet.',
  );
  const right = paneMarkup(
    'mockup',
    'Suggested · Mockup',
    item.mockupAsset || item.afterAsset,
    `Suggested mockup: ${item.title}`,
    'No mockup preview attached yet — see proposed change below.',
    { isAfter: true },
  );
  return `<div class="compare radical" data-mode="side"><div class="side-stage">${left}${right}</div></div>`;
}

function counterColumn(item) {
  if (!item.showCounter) return '';
  const shots = item.counter.map((shot) => (
    `<figure class="pane counter-shot"><figcaption>${escapeHtml(path.basename(shot.file || 'counter-case'))}</figcaption><div class="counter-frame"><button type="button" class="shot-zoom-btn" aria-label="${escapeHtml(`Inspect counter-case: ${item.title}`)}"><img class="shot counter-shot" alt="${escapeHtml(`Counter-case: ${item.title}`)}" src="${escapeHtml(shot.href)}" loading="lazy"></button></div></figure>`
  )).join('');
  const position = item.advocatePosition ? `<span class="counter-pos">${escapeHtml(item.advocatePosition)}</span>` : '';
  const argument = item.advocateArgument ? `<p class="argument">${inlineMarkdown(item.advocateArgument)}</p>` : '';
  return `<aside class="counter"><div class="counter-head"><h4>Counter-case / Advocate</h4>${position}</div>${argument}${shots ? `<div class="counter-grid">${shots}</div>` : ''}</aside>`;
}

function verdictNote(item) {
  if (item.verdictSource === 'reopened') {
    const id = item.decisionId ? ` ${item.decisionId}` : '';
    return `<p class="verdict-note">Reopened${escapeHtml(id)}. The ledger has no current verdict.</p>`;
  }
  if (item.verdictSource === 'ledger') {
    const who = item.decidedBy ? ` · ${item.decidedBy}` : '';
    const id = item.decisionId || 'ledger';
    return `<p class="verdict-note">Ledger ${escapeHtml(id)}${escapeHtml(who)}</p>`;
  }
  if (item.verdictSource === 'judge') {
    return `<p class="verdict-note">Judge: ${escapeHtml(item.verdict)}</p>`;
  }
  if (item.verdictSource === 'default') {
    return '<p class="verdict-note">Taste-only default. The ledger has no line yet.</p>';
  }
  return '<p class="verdict-note">No verdict yet.</p>';
}

function findingArticle(item, index = 0) {
  const num = String(index + 1).padStart(2, '0');
  const compare = item.tier === 'radical' ? radicalCompare(item) : tacticalCompare(item);
  const dimension = item.dimension === 'unset' ? '' : pill('dimension', item.dimension);
  const direction = item.direction ? pill('direction', item.direction) : '';
  const screenMeta = item.nodes.length
    ? ` · ${item.nodes.join(', ')}`
    : (item.route ? ` · ${item.route}` : '');
  const callouts = [];
  if (item.proposal) {
    callouts.push(`<div class="callout"><span class="callout-num">1</span><div><b>Proposed change</b><p class="proposal">${inlineMarkdown(item.proposal)}</p></div></div>`);
  }
  if (item.rationale) {
    callouts.push(`<div class="callout"><span class="callout-num">2</span><div><b>Why it matters</b><p class="rationale">${inlineMarkdown(item.rationale)}</p></div></div>`);
  }
  if (item.risk) {
    callouts.push(`<div class="callout"><span class="callout-num">3</span><div><b>Risks &amp; trade-offs</b><p class="risk">Risk: ${inlineMarkdown(item.risk)}</p></div></div>`);
  }
  const traceHtml = Array.isArray(item.steps) && item.steps.length
    ? `<details class="trace-details"><summary>Steps (${item.steps.length})</summary><ol class="trace-list">${item.steps.map((s) => `<li>${inlineMarkdown(s)}</li>`).join('')}</ol>${item.caveat ? `<p class="trace-caveat">(${inlineMarkdown(item.caveat)})</p>` : ''}</details>`
    : '';
  const conceded = item.conceded ? '<p class="advocate-note">Advocate conceded.</p>' : '';
  const initialDecision = item.verdict === 'accept' || item.verdict === 'accept-modified'
    ? 'accept'
    : item.verdict === 'reject'
      ? 'reject'
      : '';
  return `<article class="finding compare-card" id="${escapeHtml(item.id)}" data-index="${index}" data-tier="${escapeHtml(item.tier)}" data-dimension="${escapeHtml(item.dimension)}" data-verdict="${escapeHtml(item.verdict)}" data-verdict-source="${escapeHtml(item.verdictSource)}" data-decision="${escapeHtml(initialDecision)}" data-nodes="${escapeHtml(JSON.stringify(item.nodes))}" data-edges="${escapeHtml(JSON.stringify(item.edges))}">
    <header class="finding-head compare-top">
      <div class="compare-title-block">
        <span class="compare-num">Change ${num} · ${escapeHtml(item.id)}${escapeHtml(screenMeta)}</span>
        <h3>${escapeHtml(item.title)}</h3>
        ${verdictNote(item)}
        ${conceded}
      </div>
      <p class="pills">${pill(item.tier, item.tier)}${dimension}${pill('lens', item.lens)}${direction}${pill(`verdict ${item.verdict}`, item.verdict)}</p>
    </header>
    <div class="views${item.showCounter ? ' has-counter' : ''}">${compare}${counterColumn(item)}</div>
    ${callouts.length ? `<div class="callouts">${callouts.join('')}</div>` : ''}
    ${traceHtml}
    <div class="feedback-bar">
      <div class="feedback-dec">
        <span>Decision</span>
        <select class="decision-select" tabindex="-1" aria-hidden="true" data-finding-id="${escapeHtml(item.id)}" aria-label="Decision for ${escapeHtml(item.title)}">
          <option value=""${initialDecision === '' ? ' selected' : ''}>Undecided</option>
          <option value="accept"${initialDecision === 'accept' ? ' selected' : ''}>Accept / apply</option>
          <option value="file issue"${initialDecision === 'file issue' ? ' selected' : ''}>File issue</option>
          <option value="reject"${initialDecision === 'reject' ? ' selected' : ''}>Reject</option>
        </select>
        <div class="v-toggles" role="group" aria-label="Decision switches">
          <button type="button" class="v-tog${initialDecision === 'accept' ? ' on-accept' : ''}" data-set-dec="accept" aria-pressed="${initialDecision === 'accept' ? 'true' : 'false'}">Accept</button>
          <button type="button" class="v-tog${initialDecision === 'file issue' ? ' on-issue' : ''}" data-set-dec="file issue" aria-pressed="${initialDecision === 'file issue' ? 'true' : 'false'}">File issue</button>
          <button type="button" class="v-tog${initialDecision === 'reject' ? ' on-reject' : ''}" data-set-dec="reject" aria-pressed="${initialDecision === 'reject' ? 'true' : 'false'}">Reject</button>
        </div>
      </div>
      <label class="feedback-note">
        <span>Comment <small>(optional)</small></span>
        <textarea class="change-comment" rows="1" data-finding-id="${escapeHtml(item.id)}" placeholder="Add a comment or tweak…" aria-label="Comment for ${escapeHtml(item.title)}"></textarea>
      </label>
    </div>
  </article>`;
}

function buildClientScript(clientData) {
  return `
(function () {
  if (window.self !== window.top) document.documentElement.classList.add('is-embedded');
  var DATA = ${safeJson(clientData)};
  var storageKey = 'ptal.designFeedback.' + DATA.reportId;
  var saved = {};
  try { saved = JSON.parse(localStorage.getItem(storageKey) || '{}') || {}; } catch (e) { saved = {}; }
  ${buildThemeToggleJs({ storageKey: 'ptal.theme', buttonId: 'theme-toggle', preferSystem: true, useAriaPressed: true })}

  var state = { tier: 'all', dimension: 'all', verdict: 'all', compare: 'side' };
  var findings = Array.prototype.slice.call(document.querySelectorAll('.finding'));
  var empty = document.getElementById('empty');
  var feedbackCount = document.getElementById('feedback-count');
  ${buildToastJs({ toastId: 'toast', mode: 'attr', durationMs: 2400 })}

  function persistFeedback() {
    var out = {};
    DATA.items.forEach(function (item) {
      if (item.decision || item.comment) {
        out[item.id] = { decision: item.decision, comment: item.comment };
      }
    });
    try { localStorage.setItem(storageKey, JSON.stringify(out)); } catch (e) {}
  }

  function updateFeedbackCount() {
    if (!feedbackCount) return;
    var count = 0;
    DATA.items.forEach(function (item) {
      if (item.decision || (item.comment && item.comment.trim())) count += 1;
    });
    feedbackCount.textContent = String(count);
  }

  function logRejection(item) {
    var isHttp = window.location.protocol === 'http:' || window.location.protocol === 'https:';
    if (!isHttp || typeof fetch !== 'function') return;
    fetch('/api/reject', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: item.title,
        severity: item.tier || 'design',
        reason: item.comment || '',
        kind: 'design',
      }),
    }).then(function (res) {
      if (res && res.ok) {
        showToast('Saved rejection to ' + DATA.rejectionsPath);
        if (window.parent && window.parent !== window) {
          try { window.parent.postMessage({ type: 'ptal:rejection-saved' }, window.location.origin); } catch (e) {}
        }
      }
    }).catch(function () {});
  }

  var itemById = {};
  DATA.items.forEach(function (item) {
    itemById[item.id] = item;
    if (saved[item.id]) {
      if (typeof saved[item.id].decision === 'string') item.decision = saved[item.id].decision;
      if (typeof saved[item.id].comment === 'string') item.comment = saved[item.id].comment;
    }
  });

  findings.forEach(function (card) {
    var item = itemById[card.id];
    if (!item) return;
    var sel = card.querySelector('.decision-select');
    var note = card.querySelector('.change-comment');
    var syncToggles = function () {
      Array.prototype.forEach.call(card.querySelectorAll('.v-tog'), function (btn) {
        var v = btn.getAttribute('data-set-dec');
        var on = item.decision === v;
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        btn.classList.toggle('on-accept', on && v === 'accept');
        btn.classList.toggle('on-issue', on && v === 'file issue');
        btn.classList.toggle('on-reject', on && v === 'reject');
      });
    };
    var applyDecision = function (nextVal) {
      item.decision = nextVal;
      if (sel) sel.value = nextVal;
      card.setAttribute('data-decision', nextVal);
      syncToggles();
      if (note) {
        note.placeholder = item.decision === 'reject'
          ? 'Why reject this change? (optional, saved to rejections log)…'
          : 'Add a comment or tweak…';
      }
      persistFeedback();
      updateFeedbackCount();
      if (item.decision === 'reject') logRejection(item);
    };
    if (sel) {
      sel.value = item.decision || '';
      card.setAttribute('data-decision', item.decision || '');
      syncToggles();
      sel.addEventListener('change', function () { applyDecision(sel.value); });
    }
    Array.prototype.forEach.call(card.querySelectorAll('.v-tog'), function (btn) {
      btn.addEventListener('click', function () {
        var target = btn.getAttribute('data-set-dec');
        applyDecision(item.decision === target ? '' : target);
      });
    });
    if (note) {
      note.value = item.comment || '';
      note.addEventListener('input', function () {
        item.comment = note.value.trim();
        persistFeedback();
        updateFeedbackCount();
      });
      note.addEventListener('blur', function () {
        item.comment = note.value.trim();
        persistFeedback();
        updateFeedbackCount();
        if (item.decision === 'reject' && item.comment) logRejection(item);
      });
    }
  });
  updateFeedbackCount();

  function formatFeedbackMarkdown() {
    var groups = { accept: [], 'file issue': [], reject: [], commented: [] };
    DATA.items.forEach(function (item) {
      var hasComment = Boolean(item.comment && item.comment.trim());
      if (groups[item.decision]) groups[item.decision].push(item);
      else if (hasComment) groups.commented.push(item);
    });
    var lines = ['# Design review feedback — ' + DATA.title, ''];
    function appendGroup(heading, list, commentLabel) {
      if (!list.length) return;
      lines.push('## ' + heading + ' (' + list.length + ')');
      list.forEach(function (item) {
        var meta = [item.id, item.tier, item.dimension && item.dimension !== 'unset' ? item.dimension : '']
          .filter(Boolean).join(' · ');
        lines.push('- [' + meta + '] ' + item.title);
        if (item.comment && item.comment.trim()) {
          lines.push('  - ' + commentLabel + ': ' + item.comment.trim().replace(/\\s*\\n\\s*/g, ' '));
        }
      });
      lines.push('');
    }
    appendGroup('Accept / apply', groups.accept, 'Comment');
    appendGroup('File issue', groups['file issue'], 'Comment');
    appendGroup('Reject — record in ' + DATA.rejectionsPath, groups.reject, 'Reason');
    appendGroup('Comments (no decision yet)', groups.commented, 'Comment');
    if (lines.length === 2) lines.push('No decisions or comments entered yet.');
    return lines.join('\\n').trim() + '\\n';
  }

  var copyBtn = document.getElementById('copy-feedback');
  var copyModal = document.getElementById('copy-modal');
  var copyText = document.getElementById('copy-text');
  if (copyBtn) {
    copyBtn.addEventListener('click', function () {
      var text = formatFeedbackMarkdown();
      var lbl = copyBtn.querySelector('.copy-lbl');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          showToast('Copied feedback to clipboard');
          if (lbl) { lbl.textContent = 'Copied ✓'; setTimeout(function () { lbl.textContent = 'Copy feedback'; }, 1600); }
        }).catch(function () {
          if (copyText && copyModal) {
            copyText.value = text;
            copyModal.hidden = false;
            copyText.select();
          }
        });
      } else if (copyText && copyModal) {
        copyText.value = text;
        copyModal.hidden = false;
        copyText.select();
      }
    });
  }

  function matches(card) {
    if (state.tier !== 'all' && card.getAttribute('data-tier') !== state.tier) return false;
    if (state.dimension !== 'all' && card.getAttribute('data-dimension') !== state.dimension) return false;
    if (state.verdict === '__open') {
      var v = card.getAttribute('data-verdict');
      if (v !== 'defer-human' && v !== 'undecided' && v !== 'needs-evidence') return false;
    } else if (state.verdict !== 'all' && card.getAttribute('data-verdict') !== state.verdict) {
      return false;
    }
    return true;
  }

  function apply() {
    var visible = 0;
    findings.forEach(function (card) {
      var show = matches(card);
      card.hidden = !show;
      if (show) visible += 1;
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-filter]'), function (button) {
      var on = state[button.getAttribute('data-filter')] === button.getAttribute('data-value');
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-compare]'), function (button) {
      var on = state.compare === button.getAttribute('data-compare');
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
      button.classList.toggle('active', on);
    });
    Array.prototype.forEach.call(document.querySelectorAll('.compare.has-slider'), function (box) {
      if (state.compare === 'slider' && !box.dataset.sliderReady) {
        var b = box.querySelector('.side-stage img.before');
        var a = box.querySelector('.side-stage img.after');
        var sb = box.querySelector('.slider-before');
        var sa = box.querySelector('.slider-after');
        if (b && sb) sb.src = b.getAttribute('src') || '';
        if (a && sa) sa.src = a.getAttribute('src') || '';
        box.dataset.sliderReady = '1';
      }
      box.setAttribute('data-mode', state.compare);
    });
    if (empty) empty.hidden = visible !== 0;
  }

  var lightbox = document.getElementById('lightbox');
  var lbImg = document.getElementById('lb-img');
  var lbLabel = document.getElementById('lb-label');
  var lastModalFocus = null;

  function closeModal(modal) {
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    if (lastModalFocus && typeof lastModalFocus.focus === 'function') {
      try { lastModalFocus.focus(); } catch (e) {}
      lastModalFocus = null;
    }
  }

  document.addEventListener('click', function (event) {
    var filter = event.target.closest && event.target.closest('[data-filter]');
    if (filter) {
      state[filter.getAttribute('data-filter')] = filter.getAttribute('data-value');
      apply();
      return;
    }
    var compare = event.target.closest && event.target.closest('[data-compare]');
    if (compare) {
      state.compare = compare.getAttribute('data-compare');
      apply();
      return;
    }
    var closeBtn = event.target.closest && event.target.closest('[data-close]');
    if (closeBtn) {
      var target = document.getElementById(closeBtn.getAttribute('data-close'));
      closeModal(target);
      return;
    }
    if (event.target.classList && event.target.classList.contains('modal-bg')) {
      closeModal(event.target);
      return;
    }
    var zoomBtn = event.target.closest && event.target.closest('.shot-zoom-btn');
    var shot = zoomBtn ? zoomBtn.querySelector('img.shot') : (event.target.closest && event.target.closest('img.shot'));
    if (shot && lightbox && lbImg) {
      lastModalFocus = zoomBtn || document.activeElement;
      lbImg.src = shot.src;
      lbImg.alt = shot.alt || '';
      if (lbLabel) lbLabel.textContent = shot.alt || '';
      lightbox.hidden = false;
      var lbClose = lightbox.querySelector('[data-close="lightbox"]');
      if (lbClose && typeof lbClose.focus === 'function') lbClose.focus();
    }
  });

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      closeModal(copyModal);
      closeModal(lightbox);
    }
  });

  // Live draggable before/after compare slider (pointer events + keyboard range input)
  Array.prototype.forEach.call(document.querySelectorAll('.slider-frame'), function (frame) {
    var box = frame.closest('.compare');
    var input = frame.querySelector('.slider');
    if (!box || !input) return;
    var setPos = function (pct) {
      var v = Math.min(100, Math.max(0, Math.round(pct * 10) / 10));
      box.style.setProperty('--pos', v + '%');
      input.value = String(v);
    };
    var fromClientX = function (clientX) {
      var rect = frame.getBoundingClientRect();
      if (!rect.width) return;
      setPos(((clientX - rect.left) / rect.width) * 100);
    };
    var dragging = false;
    frame.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      dragging = true;
      if (frame.setPointerCapture) {
        try { frame.setPointerCapture(e.pointerId); } catch (err) {}
      }
      fromClientX(e.clientX);
      e.preventDefault();
    });
    frame.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      fromClientX(e.clientX);
    });
    var endDrag = function () { dragging = false; };
    frame.addEventListener('pointerup', endDrag);
    frame.addEventListener('pointercancel', endDrag);
    input.addEventListener('input', function () { setPos(Number(input.value) || 0); });
    input.addEventListener('change', function () { setPos(Number(input.value) || 0); });
    setPos(50);
  });

  // Scroll-spy for section pills
  if (typeof IntersectionObserver !== 'undefined') {
    var secPills = Array.prototype.slice.call(document.querySelectorAll('.sec-pill'));
    var targets = secPills.map(function (p) { return document.getElementById((p.getAttribute('href') || '').slice(1)); }).filter(Boolean);
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        var href = '#' + entry.target.id;
        secPills.forEach(function (p) { p.classList.toggle('active', p.getAttribute('href') === href); });
      });
    }, { rootMargin: '-18% 0px -70% 0px' });
    targets.forEach(function (t) { io.observe(t); });
  }

  // Progressive disclosure for verbose callouts & counter-case rationales
  Array.prototype.forEach.call(document.querySelectorAll('.callout p, .counter .argument'), function (p) {
    p.classList.add('is-clamped');
    if (p.scrollHeight > p.clientHeight + 3) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'more-btn';
      btn.textContent = 'More ▾';
      btn.addEventListener('click', function () {
        var c = p.classList.toggle('is-clamped');
        btn.textContent = c ? 'More ▾' : 'Less ▴';
      });
      p.parentNode.appendChild(btn);
    } else {
      p.classList.remove('is-clamped');
    }
  });

  apply();
})();
`;
}

const DESIGN_DARK_OVERRIDES = `
  ${STUDIO_DARK_TOKENS_CSS}
  --topbar-bg: rgba(11, 11, 12, 0.94);
  --nav-bg: rgba(11, 11, 12, 0.94);
  --shadow-card: none;
  --shadow-frame: none;
  --ok-border: var(--ok-bd);
  --warn: var(--signal); --warn-bg: var(--signal-soft); --warn-border: var(--signal-bd);
  --bad: var(--signal); --bad-bg: var(--signal-soft); --bad-border: var(--signal-bd);
  --info-border: var(--info-bd);
`;

const PAGE_STYLE = `
:root {
  ${STUDIO_LIGHT_TOKENS_CSS}
  --topbar-bg: rgba(255, 255, 255, 0.94);
  --nav-bg: rgba(255, 255, 255, 0.94);
  --shadow-card: none;
  --shadow-frame: none;
  --ok-border: var(--ok-bd);
  --warn: var(--signal); --warn-bg: var(--signal-soft); --warn-border: var(--signal-bd);
  --bad: var(--signal); --bad-bg: var(--signal-soft); --bad-border: var(--signal-bd);
  --info-border: var(--info-bd);
}
:root[data-theme="dark"] {
  ${DESIGN_DARK_OVERRIDES}
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    ${DESIGN_DARK_OVERRIDES}
  }
}

* { box-sizing: border-box; }
.decision-select, .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font: 400 14px/1.6 var(--sans);
  -webkit-font-smoothing: antialiased;
  padding-bottom: 96px;
}
a { color: inherit; }
button, select, textarea { font-family: inherit; }
img { display: block; max-width: 100%; }
[hidden] { display: none !important; }

.wrap { max-width: 1040px; padding: 0 48px; }

/* Minimal Vignelli sticky bar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 60;
  background: var(--topbar-bg);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border-bottom: 1px solid var(--border);
}
.topbar-inner {
  max-width: 1040px;
  padding: 12px 48px;
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
}
.brand-lockup { display: inline-flex; align-items: baseline; gap: 10px; text-decoration: none; }
.brand-wordmark { font: 700 14px/1 var(--display); letter-spacing: -0.02em; color: var(--ink); }
.brand-tag { font: 500 10.5px/1 var(--mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--faint); }
.topbar-controls { margin-left: auto; display: flex; align-items: center; gap: 18px; flex-wrap: wrap; }
.ctrl-group { display: inline-flex; align-items: center; gap: 14px; }
.ctrl-btn {
  border: 0; border-bottom: 1.5px solid transparent; background: transparent; color: var(--faint);
  font: 500 11px/1 var(--mono); letter-spacing: 0.06em; text-transform: uppercase;
  padding: 3px 0; cursor: pointer;
}
.ctrl-btn:hover:not(:disabled) { color: var(--ink); }
.ctrl-btn:disabled { opacity: 0.35; cursor: not-allowed; }
.ctrl-btn.active, .ctrl-btn[aria-pressed="true"] {
  color: var(--ink); font-weight: 700; border-bottom-color: var(--rule-strong);
}
.ghost-btn {
  border: 0; border-bottom: 1px solid transparent; background: transparent; color: var(--muted);
  font: 500 11px/1 var(--mono); letter-spacing: 0.06em; text-transform: uppercase;
  padding: 3px 0; cursor: pointer;
}
.ghost-btn:hover { color: var(--ink); border-bottom-color: var(--rule-strong); }
.copy-btn {
  display: inline-flex; align-items: center; gap: 8px;
  border: 0; background: var(--accent); color: var(--accent-ink);
  font: 600 12px/1 var(--sans); letter-spacing: 0.02em;
  padding: 9px 15px; border-radius: 0; cursor: pointer;
}
.copy-btn:hover { opacity: 0.86; }
.copy-btn .badge { font: 500 11px/1 var(--mono); opacity: 0.78; }

.section-nav { border-top: 1px solid var(--border); background: var(--nav-bg); }
.section-nav-inner {
  max-width: 1040px; padding: 8px 48px;
  display: flex; align-items: center; gap: 16px;
  overflow-x: auto; scrollbar-width: none;
}
.section-nav-inner::-webkit-scrollbar { display: none; }
.sec-pill {
  flex: 0 0 auto; text-decoration: none; display: inline-flex; align-items: center; gap: 5px;
  font: 500 11px/1 var(--mono); color: var(--faint);
  padding: 3px 0; border-bottom: 1.5px solid transparent;
  white-space: nowrap; max-width: 220px; overflow: hidden; text-overflow: ellipsis;
}
.sec-pill:hover { color: var(--ink); }
.sec-pill.active { color: var(--ink); font-weight: 600; border-bottom-color: var(--rule-strong); }
.sec-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--faint); flex: none; }
.sec-dot.is-open { background: var(--signal); }

:root.is-embedded .brand-lockup,
:root.is-embedded #theme-toggle { display: none; }
:root.is-embedded .topbar-inner { justify-content: flex-end; padding-top: 9px; padding-bottom: 9px; }

/* Hero */
.hero {
  padding: 28px 0 18px;
  border-bottom: 1px solid var(--rule-strong);
  display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 10px 24px;
}
.hero h1 {
  font: 600 30px/1.08 var(--display);
  letter-spacing: -0.035em;
  margin: 0;
}
.hero-meta {
  display: flex; flex-wrap: wrap; gap: 6px 16px; align-items: center;
  font: 400 11.5px/1.2 var(--mono); color: var(--faint); font-variant-numeric: tabular-nums;
}
.hero-meta b { color: var(--ink); font-weight: 600; }

/* Assessment — unboxed lead + collapsible full narrative so Change 01 sits above the fold */
#assessment {
  padding: 20px 0 18px;
  border-bottom: 1px solid var(--border);
  scroll-margin-top: 96px;
}
#assessment > * { max-width: 78ch; }
#assessment h2 { font: 600 16px/1.25 var(--display); letter-spacing: -0.015em; margin: 0 0 8px; }
#assessment h3 { font: 500 10px/1.2 var(--mono); text-transform: uppercase; letter-spacing: 0.1em; margin: 14px 0 6px; color: var(--faint); }
#assessment p, #assessment li { color: var(--muted); font-size: 13.5px; line-height: 1.6; }
#assessment p { margin: 0 0 8px; }
#assessment ul { margin: 0; padding-left: 16px; display: grid; gap: 6px; }
#assessment p:last-child, #assessment ul:last-child { margin-bottom: 0; }
#assessment strong { color: var(--ink); font-weight: 600; }
.assessment-more { margin-top: 10px; }
.assessment-more > summary {
  cursor: pointer; font: 500 10.5px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.08em;
  color: var(--faint); padding: 4px 0;
}
.assessment-more > summary:hover { color: var(--ink); }
.assessment-more-body { margin-top: 12px; padding-left: 16px; border-left: 2px solid var(--border-strong); }
#assessment code, .callout code, .counter code, .trace-list code, .trace-caveat code {
  font-family: var(--mono); font-size: 0.92em; letter-spacing: -0.01em;
  background: transparent; padding: 0; color: inherit;
}

/* Filters — pure underlined text switches with Swiss vertical divider */
.filters {
  display: flex; flex-wrap: wrap; gap: 10px 0; align-items: baseline;
  padding: 13px 0; border-bottom: 1px solid var(--border);
}
.filter { display: flex; flex-wrap: wrap; gap: 14px; align-items: baseline; padding-right: 22px; }
.filter + .filter { border-left: 1px solid var(--border); padding-left: 22px; }
.filter-label {
  color: var(--faint);
  font: 500 10px/1 var(--mono);
  letter-spacing: 0.1em;
  text-transform: uppercase;
}
.filter button {
  font: 500 11.5px/1 var(--mono);
  color: var(--faint);
  background: transparent;
  border: 0;
  border-bottom: 1.5px solid transparent;
  padding: 3px 0;
  cursor: pointer;
}
.filter button:hover { color: var(--ink); }
.filter button[aria-pressed="true"] { color: var(--ink); border-bottom-color: var(--rule-strong); font-weight: 700; }
:is(button, a, summary, select, textarea):focus-visible { outline: 1.5px solid var(--rule-strong); outline-offset: 2px; }
.n { opacity: 0.65; font-size: 10.5px; margin-left: 2px; }
#empty { color: var(--faint); padding: 36px 0; text-align: center; }

/* Comparison plates — unboxed gallery sections with crisp status guide rail */
#findings { display: grid; gap: 48px; margin-top: 28px; }
.compare-card {
  border-top: 1px solid var(--rule-strong);
  border-left: 2px solid var(--border);
  padding: 24px 0 0 20px;
  display: flex;
  flex-direction: column;
  gap: 22px;
  scroll-margin-top: 96px;
}
.compare-card[data-verdict="defer-human"],
.compare-card[data-verdict="undecided"],
.compare-card[data-verdict="needs-evidence"] { border-left-color: var(--signal); }
.compare-card[data-verdict="accept"],
.compare-card[data-verdict="accept-modified"] { border-left-color: var(--ok); }
.compare-card[data-decision="reject"] { opacity: 0.56; }
.compare-top {
  display: flex; align-items: flex-start; justify-content: space-between;
  gap: 16px; flex-wrap: wrap;
}
.compare-title-block { display: grid; gap: 5px; max-width: 72ch; }
.compare-num {
  font: 500 10.5px/1 var(--mono);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--faint);
}
.compare-title-block h3 {
  font: 600 22px/1.18 var(--display);
  letter-spacing: -0.025em;
  margin: 2px 0 0;
  color: var(--ink);
}
.verdict-note, .advocate-note { margin: 2px 0 0; color: var(--faint); font: 400 12px/1.4 var(--mono); }
.pills { margin: 0; display: flex; flex-wrap: wrap; gap: 12px; align-items: baseline; }
.pill {
  font: 500 10px/1 var(--mono);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--faint);
}
.pill.verdict.accept, .pill.verdict.accept-modified { color: var(--ok); font-weight: 700; }
.pill.verdict.reject { color: var(--faint); font-weight: 600; }
.pill.verdict.defer-human, .pill.verdict.needs-evidence { color: var(--signal); font-weight: 700; }

/* Exhibition plates: side-by-side vs draggable slider */
.views { display: flex; flex-direction: column; gap: 18px; }
.compare { padding: 0; }
.side-stage {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 24px;
  align-items: start;
}
.compare.has-slider[data-mode="side"] .slider-stage { display: none; }
.compare.has-slider[data-mode="slider"] .side-stage { display: none; }
.compare.has-slider[data-mode="slider"] .slider-stage { display: flex; flex-direction: column; align-items: center; gap: 10px; }

.pane { margin: 0; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.col-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 18px; }
.col-label {
  display: inline-flex; align-items: center; gap: 6px;
  font: 500 10px/1 var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--faint);
}
.col-label .dot { display: none; }
.col-label.after { color: var(--ink); font-weight: 600; }
.frame-shell {
  border-radius: 0;
  overflow: hidden;
  background: var(--surface-2);
  border: 1px solid var(--border);
  padding: 16px;
}
.frame-shell.after-shell { border-color: var(--border-strong); }
.frame-shell.is-text { padding: 16px; align-items: stretch; justify-content: flex-start; overflow: auto; }
.text-preview { margin: 0; font-family: var(--mono); font-size: 12px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; color: inherit; width: 100%; }
.open-link {
  font: 500 10px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.08em;
  color: var(--muted); text-decoration: none; border-bottom: 1px solid var(--border);
}
.open-link:hover { color: var(--ink); border-bottom-color: var(--rule-strong); }
.frame-shell.is-empty {
  background: var(--surface-2); border: 1px dashed var(--border-strong);
  padding: 40px 20px; text-align: center; min-height: 200px; display: grid; place-items: center;
}
.frame-shell.is-mockup { height: 640px; padding: 0; }
.mockup-frame { width: 100%; height: 100%; border: 0; display: block; background: #fff; }
.shot-zoom-btn { display: block; width: 100%; padding: 0; border: 0; background: transparent; cursor: zoom-in; text-align: left; }
.shot { width: 100%; height: auto; display: block; cursor: zoom-in; border: 1px solid var(--border); }
.missing { margin: 0; color: var(--faint); font-size: 12.5px; max-width: 32ch; }

/* Working 1:1 pixel-aligned draggable slider */
.slider-frame {
  position: relative; width: min(100%, 420px);
  border-radius: 0; overflow: hidden;
  border: 1px solid var(--border-strong); background: var(--surface-2);
  user-select: none; -webkit-user-select: none; touch-action: pan-y; cursor: ew-resize;
}
.slider-after { width: 100%; height: auto; display: block; pointer-events: none; }
.slider-before {
  position: absolute; inset: 0; width: 100%; height: 100%;
  object-fit: cover; object-position: top left;
  clip-path: inset(0 calc(100% - var(--pos, 50%)) 0 0);
  -webkit-clip-path: inset(0 calc(100% - var(--pos, 50%)) 0 0);
  pointer-events: none; z-index: 2;
}
.slider-divider {
  position: absolute; top: 0; bottom: 0; left: var(--pos, 50%);
  width: 1.5px; transform: translateX(-0.75px); background: var(--rule-strong);
  pointer-events: none; z-index: 4;
}
.slider-knob {
  position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);
  width: 30px; height: 30px; border-radius: 50%;
  background: var(--accent); color: var(--accent-ink); border: 1.5px solid var(--bg);
  display: grid; place-items: center; font: 700 12px/1 var(--sans);
}
.slider-badge {
  position: absolute; top: 10px; z-index: 3;
  font: 600 10px/1 var(--mono); letter-spacing: 0.08em; text-transform: uppercase;
  padding: 4px 8px; background: var(--accent); color: var(--accent-ink); pointer-events: none;
}
.slider-badge-left { left: 10px; opacity: 0.85; }
.slider-badge-right { right: 10px; }
.slider { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; pointer-events: none; z-index: 10; -webkit-appearance: none; appearance: none; }
.slider-hint { font: 400 11px/1 var(--mono); color: var(--faint); }

/* Counter-case strip */
.counter {
  border-top: 1px solid var(--signal-bd);
  border-bottom: 1px solid var(--border);
  padding: 16px 0;
  display: grid; gap: 10px;
}
.counter-head { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; }
.counter h4 { margin: 0; font: 600 10.5px/1 var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--signal); }
.counter-pos { font: 500 10px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.08em; color: var(--faint); }
.counter .argument { margin: 0; font-size: 13.5px; color: var(--ink); line-height: 1.6; max-width: 76ch; }
.counter-grid { display: flex; flex-wrap: wrap; gap: 14px; align-items: start; }
.counter-shot { width: 180px; flex: 0 0 auto; }
.counter-shot figcaption { font: 400 10.5px/1.2 var(--mono); color: var(--faint); margin-bottom: 5px; word-break: break-all; }
.counter-frame { border: 1px solid var(--border); background: var(--surface-2); }

/* Unboxed 3-column hairline callouts with Swiss vertical guides */
.callouts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 0;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}
.callout { display: flex; gap: 10px; align-items: baseline; padding: 4px 20px 4px 0; }
.callout:not(:first-child) { border-left: 1px solid var(--border); padding-left: 20px; }
.callout > div { min-width: 0; flex: 1; }
.callout-num { font: 500 10.5px/1 var(--mono); color: var(--faint); flex: none; }
.callout b { display: block; font: 600 12.5px/1.3 var(--sans); color: var(--ink); margin-bottom: 4px; }
.callout p { margin: 0; font-size: 13px; line-height: 1.55; color: var(--muted); }
.is-clamped { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.more-btn { margin-top: 5px; background: none; border: 0; padding: 0; font: 500 10.5px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--faint); cursor: pointer; }
.more-btn:hover { color: var(--ink); }

/* Collapsible causal trace */
.trace-details { padding-top: 10px; border-top: 1px solid var(--border); }
.trace-details summary {
  cursor: pointer; font: 500 10.5px/1 var(--mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--faint);
}
.trace-details summary:hover { color: var(--ink); }
.trace-list { margin: 10px 0 0; padding-left: 18px; display: grid; gap: 5px; font-size: 13px; color: var(--muted); }
.trace-caveat { margin: 8px 0 0; font-size: 12px; font-style: italic; color: var(--faint); }

/* Per-change decision & comment bar */
.feedback-bar {
  display: grid;
  grid-template-columns: 224px minmax(0, 1fr);
  gap: 0;
  align-items: start;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}
.feedback-dec { display: flex; flex-direction: column; gap: 8px; padding-right: 20px; }
.feedback-note { display: flex; flex-direction: column; gap: 8px; border-left: 1px solid var(--border); padding-left: 20px; }
.feedback-dec > span, .feedback-note > span {
  font: 500 10px/1 var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--faint);
}
.feedback-note small { text-transform: none; letter-spacing: 0; font-weight: 400; }
.v-toggles { display: flex; gap: 14px; align-items: center; }
.v-tog {
  background: none; border: 0; border-bottom: 1.5px solid transparent; padding: 2px 0;
  font: 500 11px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.06em;
  color: var(--faint); cursor: pointer;
}
.v-tog:hover { color: var(--ink); }
.v-tog.on-accept { color: var(--ink); font-weight: 700; border-bottom-color: var(--ink); }
.v-tog.on-issue { color: var(--info); font-weight: 700; border-bottom-color: var(--info); }
.v-tog.on-reject { color: var(--signal); font-weight: 700; border-bottom-color: var(--signal); }

.change-comment {
  width: 100%; min-height: 28px; padding: 3px 0;
  border-radius: 0; border: 0; border-bottom: 1px solid var(--border);
  background: transparent; color: var(--ink); font: 400 13px/1.45 var(--sans); resize: vertical;
}
.change-comment::placeholder { color: var(--faint); }
.change-comment:focus { outline: none; border-bottom-color: var(--rule-strong); }

footer {
  margin-top: 56px; padding-top: 16px; border-top: 1px solid var(--border);
  color: var(--faint); font: 400 11.5px/1.4 var(--mono);
}
footer code { overflow-wrap: anywhere; word-break: break-word; }

/* Toast & modals */
.toast {
  position: fixed; bottom: 20px; right: 20px; z-index: 90;
  background: var(--accent); color: var(--accent-ink);
  font: 600 12px/1 var(--sans); padding: 10px 15px; border-radius: 0;
}
.modal-bg {
  position: fixed; inset: 0; z-index: 100; background: rgba(0, 0, 0, 0.72);
  display: grid; place-items: center; padding: 24px;
}
.modal-card {
  background: var(--bg); border: 1px solid var(--border-strong); border-radius: 0;
  padding: 18px; width: min(680px, 94vw); max-height: 90vh;
  display: flex; flex-direction: column; gap: 12px;
}
.modal-card.wide { width: min(1080px, 94vw); }
.modal-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; font: 600 13px/1 var(--sans); }
.modal-head button {
  background: transparent; color: var(--ink); border: 1px solid var(--border-strong);
  border-radius: 0; padding: 5px 11px; cursor: pointer; font: 500 11px/1 var(--mono); text-transform: uppercase;
}
#copy-text {
  width: 100%; height: 320px; background: var(--surface-2); color: var(--ink);
  border: 1px solid var(--border); border-radius: 0; padding: 12px;
  font: 12px/1.5 var(--mono); resize: vertical;
}
#lb-img { max-height: 78vh; max-width: 100%; object-fit: contain; margin: 0 auto; }

@media (max-width: 820px) {
  .wrap, .topbar-inner, .section-nav-inner { padding-left: 18px; padding-right: 18px; }
  .side-stage { grid-template-columns: 1fr; }
  .callouts { grid-template-columns: 1fr; gap: 16px; }
  .callout:not(:first-child) { border-left: 0; padding-left: 0; border-top: 1px solid var(--border); padding-top: 14px; }
  .feedback-bar { grid-template-columns: 1fr; gap: 16px; }
  .feedback-note { border-left: 0; padding-left: 0; }
  .filter + .filter { border-left: 0; padding-left: 0; }
}
`;

function splitAssessmentHtml(html) {
  const raw = String(html || '').trim();
  if (!raw) return '';
  const blocks = raw.match(/<(?:h[1-6]|p|ul|ol)[^>]*>[\s\S]*?<\/(?:h[1-6]|p|ul|ol)>/gi);
  if (!blocks || blocks.length <= 2) return raw;
  const firstP = blocks.findIndex((b) => /^<p\b/i.test(b));
  const cut = firstP >= 0 ? firstP + 1 : 2;
  if (cut >= blocks.length) return raw;
  const lead = blocks.slice(0, cut).join('\n');
  const rest = blocks.slice(cut).join('\n');
  const extraCount = blocks.length - cut;
  return `${lead}\n<details class="assessment-more"><summary>Read full assessment (${extraCount} more block${extraCount === 1 ? '' : 's'})</summary><div class="assessment-more-body">${rest}</div></details>`;
}

function renderFilterGroup(group, label, options) {
  const active = (options || []).filter((opt, idx) => idx === 0 || opt.count > 0);
  if (active.length <= 2) return '';
  return `<div class="filter" data-filter-group="${escapeHtml(group)}"><span class="filter-label">${escapeHtml(label)}</span>${filterButtons(group, active)}</div>`;
}

/** One self-contained HTML document. */
export function renderDesignReviewHtml(model) {
  if (!model?.filters || !Array.isArray(model.findings)) {
    throw new Error('design review html requires a review model');
  }
  const counts = model.counts || {};
  const pageTitle = model.title || 'Design review';
  const hasAnySlider = model.findings.some((item) => item.beforeAsset?.kind === 'image' && item.beforeAsset?.href && item.afterAsset?.kind === 'image' && item.afterAsset?.href);
  const clientData = {
    title: pageTitle,
    reportId: model.reportId || 'design-review',
    rejectionsPath: model.rejectionsPath || '.ptal/rejections.md',
    served: Boolean(model.served),
    items: model.findings.map((item) => ({
      id: item.id,
      title: item.title,
      tier: item.tier,
      dimension: item.dimension,
      decision: item.verdict === 'accept' || item.verdict === 'accept-modified'
        ? 'accept'
        : item.verdict === 'reject'
          ? 'reject'
          : '',
      comment: '',
    })),
  };
  const openVerdictCount = model.findings.filter((item) => ['defer-human', 'undecided', 'needs-evidence'].includes(item.verdict)).length;
  const navPills = [
    '<a class="sec-pill active" href="#assessment">Assessment</a>',
    ...model.findings.map((item, idx) => {
      const isOpen = ['defer-human', 'undecided', 'needs-evidence'].includes(item.verdict);
      return `<a class="sec-pill" href="#${escapeHtml(item.id)}"><span class="sec-dot${isOpen ? ' is-open' : ''}"></span>${String(idx + 1).padStart(2, '0')} · ${escapeHtml(shortLabel(item.title, 30))}</a>`;
    }),
  ].join('\n      ');
  const verdictOptions = [
    model.filters.verdicts[0],
    ...(openVerdictCount > 0 && openVerdictCount < model.findings.length
      ? [{ value: '__open', label: 'Needs decision', count: openVerdictCount }]
      : []),
    ...model.filters.verdicts.slice(1),
  ];
  const filterGroups = [
    renderFilterGroup('tier', 'Tier', model.filters.tiers),
    renderFilterGroup('dimension', 'Dimension', model.filters.dimensions),
    renderFilterGroup('verdict', 'Verdict', verdictOptions),
  ].filter(Boolean).join('\n      ');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  ${renderReportMetaTags({ kind: 'design', project: model.project || '', runDir: model.runDir || '' })}
  <title>${escapeHtml(pageTitle)}</title>
  <style>${PAGE_STYLE}</style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand-lockup" href="#top">
        <span class="brand-wordmark">PTAL</span>
        <span class="brand-tag">Design Review</span>
      </a>
      <div class="topbar-controls">
        <div class="ctrl-group" role="group" aria-label="View mode">
          <button type="button" class="ctrl-btn active" data-compare="side" aria-pressed="true">Side-by-side</button>
          <button type="button" class="ctrl-btn" data-compare="slider" aria-pressed="false"${hasAnySlider ? '' : ' disabled title="Available for before/after image pairs"'}>Compare slider</button>
        </div>
        <button type="button" id="theme-toggle" class="ghost-btn" aria-pressed="false">Dark</button>
        <button type="button" id="copy-feedback" class="copy-btn">
          <span class="copy-lbl">Copy feedback</span>
          <span id="feedback-count" class="badge">0</span>
        </button>
      </div>
    </div>
    <nav class="section-nav" aria-label="Design review sections">
      <div class="section-nav-inner">
        ${navPills}
      </div>
    </nav>
  </header>

  <main class="wrap" id="top">
    <section class="hero">
      <h1>${escapeHtml(pageTitle)}</h1>
      <div class="hero-meta">
        <span><b>${counts.findings || 0}</b> changes</span>
        ${openVerdictCount ? `<span style="color:var(--signal)"><b>${openVerdictCount}</b> needs decision</span>` : ''}
        ${counts.tactical ? `<span><b>${counts.tactical}</b> tactical</span>` : ''}
        ${counts.radical ? `<span><b>${counts.radical}</b> radical</span>` : ''}
        ${counts.counterCases ? `<span><b>${counts.counterCases}</b> counter-cases</span>` : ''}
      </div>
    </section>

    <section id="assessment">${splitAssessmentHtml(model.assessmentHtml || '')}</section>

    ${filterGroups ? `<div class="filters" role="toolbar" aria-label="Filters">${filterGroups}</div>` : ''}

    <p id="empty" hidden>No changes match these filters.</p>
    <div id="findings">${model.findings.map((item, idx) => findingArticle(item, idx)).join('\n')}</div>

    <footer>PTAL Design Review · offline · rejections sync to <code>${escapeHtml(model.rejectionsPath || '.ptal/rejections.md')}</code></footer>
  </main>

  <div id="toast" class="toast" role="status" hidden></div>

  <div id="copy-modal" class="modal-bg" role="dialog" aria-modal="true" hidden>
    <div class="modal-card">
      <div class="modal-head"><span>Copy feedback for your model</span><button type="button" data-close="copy-modal">Close</button></div>
      <textarea id="copy-text" readonly></textarea>
    </div>
  </div>

  <div id="lightbox" class="modal-bg" role="dialog" aria-modal="true" hidden>
    <div class="modal-card wide">
      <div class="modal-head"><span id="lb-label"></span><button type="button" data-close="lightbox">Close</button></div>
      <img id="lb-img" alt="">
    </div>
  </div>

  <script>${buildClientScript(clientData)}</script>
</body>
</html>
`;
}

function readJsonl(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error(`not readable: ${file}`);
  }
  const rows = [];
  raw.split(/\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let value;
    try {
      value = JSON.parse(trimmed);
    } catch {
      throw new Error(`${file}:${index + 1} is not valid JSON`);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${file}:${index + 1} is not a JSON object`);
    }
    rows.push(value);
  });
  return rows;
}

/**
 * Read the design bundle, optional findings.jsonl, and optional ledger, then
 * write design-review.html. Does not rewrite design-findings.json.
 */
export function writeDesignReviewHtml({
  runDir,
  outputDir,
  outPath = '',
  findingsPath,
  ledgerPath = null,
  candidatesPath = null,
  title = '',
  project = '',
  rejectionsPath = '.ptal/rejections.md',
  served = false,
  inlineOutsideRun = false,
} = {}) {
  if (!runDir) throw new Error('design review html requires a run directory');
  const resolvedOutDir = outputDir || path.join(runDir, 'design-review-shots');
  const findingsFile = findingsPath || path.join(resolvedOutDir, DESIGN_FINDINGS_FILENAME);
  if (!fs.existsSync(findingsFile)) throw new Error(`design findings not found: ${findingsFile}`);
  const doc = readDesignJson(findingsFile, 'design findings');
  const graph = { nodes: [], edges: [], outputDir: resolvedOutDir };
  let assessment = '';
  for (const assessmentFile of [
    path.join(resolvedOutDir, DESIGN_ASSESSMENT_FILENAME),
    path.join(runDir, DESIGN_ASSESSMENT_FILENAME),
  ]) {
    if (fs.existsSync(assessmentFile)) {
      try {
        assessment = fs.readFileSync(assessmentFile, 'utf8');
        if (assessment.trim()) break;
      } catch {
        assessment = '';
      }
    }
  }
  if (!assessment.trim() && !Array.isArray(doc)) assessment = renderDesignAssessment(doc);
  const htmlPath = outPath ? path.resolve(outPath) : path.join(resolvedOutDir, DESIGN_REVIEW_HTML_FILENAME);
  const htmlDir = path.dirname(htmlPath);
  const model = buildDesignReviewModel({
    graph,
    doc,
    assessment,
    candidates: candidatesPath ? readJsonl(candidatesPath) : [],
    ledger: ledgerPath ? readJsonl(ledgerPath) : [],
    runDir,
    htmlDir,
    assetDirs: [path.dirname(findingsFile), resolvedOutDir],
    title,
    project,
    rejectionsPath,
    served,
    inlineOutsideRun,
  });
  const html = renderDesignReviewHtml(model);
  fs.mkdirSync(htmlDir, { recursive: true });
  fs.writeFileSync(htmlPath, html);
  return { htmlPath, html, model };
}

async function resolveDesignLedger(args) {
  const explicit = getArg(args, '--ledger', '');
  if (explicit) {
    const file = path.resolve(explicit);
    if (!fs.existsSync(file)) throw new Error(`decision ledger not found: ${file}`);
    return file;
  }
  const configArg = getArg(args, '--config', '');
  const configPath = resolveOptionalConfigPath(configArg || undefined);
  if (!configPath) return null;
  const config = await loadConfig(configArg || undefined);
  const candidate = docsPath(config.baseDir, 'decisions.jsonl');
  return fs.existsSync(candidate) ? candidate : null;
}

function resolveDesignCandidates(args, runDir) {
  const explicit = getArg(args, '--findings', '');
  if (explicit) {
    const file = path.resolve(explicit);
    if (!fs.existsSync(file)) throw new Error(`findings not found: ${file}`);
    return file;
  }
  const candidate = path.join(runDir, 'findings.jsonl');
  return fs.existsSync(candidate) ? candidate : null;
}

async function writeDesignReviewPage(args, runDir, outDir) {
  const explicitOut = getArg(args, '--out', '');
  const noServe = hasFlag(args, '--no-serve');
  const configArg = getArg(args, '--config', '');
  const configPath = resolveOptionalConfigPath(configArg || undefined);
  const config = configPath ? await loadConfig(configPath) : null;
  const explicitTitle = getArg(args, '--title', '');
  const slugTitle = explicitTitle || `${path.basename(runDir) || 'PTAL'} — Design Review`;
  const rejectionsPath = getArg(
    args,
    '--rejections',
    path.join(config?.baseDir || process.cwd(), '.ptal', 'rejections.md'),
  );
  const project = config?.slug || config?.name || path.basename(config?.baseDir || process.cwd());
  const findingsPath = getArg(args, '--file', '') || getArg(args, '--input', '') || path.join(outDir, DESIGN_FINDINGS_FILENAME);

  let outPath = '';
  let resolvedOutDir = outDir;
  if (explicitOut && /\.html?$/i.test(explicitOut)) {
    outPath = uniqueReportPath({ title: slugTitle, out: explicitOut });
  } else if (explicitOut) {
    resolvedOutDir = path.resolve(explicitOut);
    outPath = uniqueReportPath({
      title: slugTitle,
      out: path.join(resolvedOutDir, DESIGN_REVIEW_HTML_FILENAME),
    });
  } else {
    outPath = uniqueReportPath({ title: slugTitle });
  }

  const served = !noServe;
  const written = writeDesignReviewHtml({
    runDir,
    outputDir: resolvedOutDir,
    outPath,
    findingsPath,
    ledgerPath: await resolveDesignLedger(args),
    candidatesPath: resolveDesignCandidates(args, runDir),
    title: explicitTitle,
    project,
    rejectionsPath,
    served,
    inlineOutsideRun: true,
  });
  console.log('[ptal] design review html written');
  console.log(`  Page:          ${written.htmlPath}`);
  console.log(`  Screens:       ${written.model.counts.screens}`);
  console.log(`  Findings:      ${written.model.counts.findings}`);
  console.log(`  Counter-cases: ${written.model.counts.counterCases}`);
  if (noServe) return written;
  const { url } = await serveReport({
    htmlPath: written.htmlPath,
    runDir: path.resolve(runDir),
    rejectionsPath,
  });
  console.log(`[ptal] open in browser: ${url}`);
  console.log(`[ptal] rejections log:  ${path.resolve(rejectionsPath)}`);
  return { ...written, url };
}

export async function cmdDesignReview(args = []) {
  const inputFlag = getArg(args, '--file', '') || getArg(args, '--input', '');
  let runDir;
  if (!getArg(args, '--run-dir', '') && inputFlag) {
    const absInput = path.resolve(inputFlag);
    const parent = path.dirname(absInput);
    runDir = path.basename(parent) === 'design-review-shots' ? path.dirname(parent) : parent;
  } else {
    ({ runDir } = await resolveRunDir(args));
  }
  const explicitOut = getArg(args, '--out', '');
  const outDir = explicitOut && !/\.html?$/i.test(explicitOut)
    ? path.resolve(explicitOut)
    : path.join(runDir, 'design-review-shots');
  return await writeDesignReviewPage(args, runDir, outDir);
}
