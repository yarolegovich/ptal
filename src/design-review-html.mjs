/**
 * Interactive design review page.
 *
 * `ptal report --design` reads design findings and renders an editorial
 * side-by-side comparison page (inspired by a dark before/after showcase):
 * - Sticky top bar with Side-by-side / Compare slider toggle and "Copy feedback"
 * - Scrollable section pill nav jumping to assessment, graph, and each change
 * - Side-by-side Current vs. Suggested preview (images and standalone HTML mockups)
 * - Per-change decision selector (accept / file issue / reject) + optional comment
 *   persisted in localStorage and associated with each change in "Copy feedback"
 * - 100% offline-capable (inline CSS, single inline script, no remote assets)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  DESIGN_ASSESSMENT_FILENAME,
  DESIGN_DIMENSIONS,
  DESIGN_FINDINGS_FILENAME,
  DESIGN_TIERS,
  applyDesignCaptures,
  assertDesignFindings,
  readDesignJson,
  readShotSidecars,
  renderDesignAssessment,
} from './design-review.mjs';
import { docsPath, loadConfig, resolveOptionalConfigPath, resolveRunDir } from './config.mjs';
import { serveReport, uniqueReportPath } from './findings-report.mjs';
import { NAV_GRAPH_FILENAME } from './graph.mjs';
import { VERDICTS } from './constants.mjs';
import { escapeHtml, getArg, hasFlag, safeJson } from './utils.mjs';

export const DESIGN_REVIEW_HTML_FILENAME = 'design-review.html';

const IMAGE_RE = /\.(png|jpe?g|webp|gif|svg)$/i;
const HTML_RE = /\.(html?|htm)$/i;
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};
const NODE_W = 176;
const NODE_H = 66;
const GAP_X = 88;
const GAP_Y = 28;
const PAD = 28;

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

/**
 * Resolve a safe local asset path inside `runDir` or `htmlDir`.
 * Returns `{ abs, href, kind: 'image' | 'html', srcdoc }` or `null`.
 */
function resolveAsset(file, { runDir, htmlDir, extraDirs = [], served = false, inlineOutsideRun = false } = {}) {
  if (!runDir || !htmlDir || file == null) return null;
  const trimmed = String(file).trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) return null;
  if (trimmed.includes('\\') || trimmed.includes('\0')) return null;

  const allowedRoots = [runDir, ...extraDirs, htmlDir]
    .filter((d) => typeof d === 'string' && d.trim())
    .map((d) => path.resolve(d));
  const candidates = [];
  const seen = new Set();
  const addCandidate = (abs) => {
    const resolved = path.resolve(abs);
    if (seen.has(resolved)) return;
    if (allowedRoots.some((root) => isInside(root, resolved))) {
      seen.add(resolved);
      candidates.push(resolved);
    }
  };
  if (path.isAbsolute(trimmed)) {
    addCandidate(trimmed);
  } else {
    for (const root of allowedRoots) addCandidate(path.resolve(root, trimmed));
  }
  if (!candidates.length) return null;
  const chosen = candidates.find((abs) => fs.existsSync(abs) && fs.statSync(abs).isFile()) || candidates[0];

  const ext = path.extname(trimmed.split('?')[0].split('#')[0]).toLowerCase();
  const kind = HTML_RE.test(ext) ? 'html' : 'image';
  const exists = fs.existsSync(chosen) && fs.statSync(chosen).isFile();

  if (served && isInside(runDir, chosen)) {
    const rel = path.relative(runDir, chosen).split(path.sep).join('/');
    const href = `/files/${rel.split('/').map((p) => encodeURIComponent(p)).join('/')}`;
    return { abs: chosen, href, kind, srcdoc: null, label: trimmed };
  }

  const outsideRun = !isInside(runDir, htmlDir);
  if (inlineOutsideRun && outsideRun && exists) {
    const size = fs.statSync(chosen).size;
    if (kind === 'html' && size <= 1024 * 1024) {
      return {
        abs: chosen,
        href: null,
        kind,
        srcdoc: fs.readFileSync(chosen, 'utf8'),
        label: trimmed,
      };
    }
    if (kind === 'image' && IMAGE_MIME[ext] && size <= 5 * 1024 * 1024) {
      return {
        abs: chosen,
        href: `data:${IMAGE_MIME[ext]};base64,${fs.readFileSync(chosen).toString('base64')}`,
        kind,
        srcdoc: null,
        label: trimmed,
      };
    }
  }

  return { abs: chosen, href: encodeRelative(htmlDir, chosen), kind, srcdoc: null, label: trimmed };
}

/**
 * Relative URL for a screenshot inside the run directory or the HTML directory.
 * Remote URLs and paths that leave those directories are dropped.
 */
export function reviewImageHref(file, { runDir, htmlDir }) {
  if (!runDir || !htmlDir) return null;
  if (file == null) return null;
  const trimmed = String(file).trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) return null;
  if (trimmed.includes('\\') || trimmed.includes('\0')) return null;

  const candidates = [path.resolve(runDir, trimmed)];
  if (!path.isAbsolute(trimmed)) candidates.push(path.resolve(htmlDir, trimmed));
  for (const abs of candidates) {
    if (isInside(runDir, abs) || isInside(htmlDir, abs)) return encodeRelative(htmlDir, abs);
  }
  return null;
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

function layoutGraph(graph) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const ids = nodes.map((node) => node.id).filter((id) => id != null).map((id) => String(id));
  const idSet = new Set(ids);
  const outgoing = new Map(ids.map((id) => [id, []]));
  for (const edge of edges) {
    const from = edge?.from != null ? String(edge.from) : '';
    const to = edge?.to != null ? String(edge.to) : '';
    if (!idSet.has(from) || !idSet.has(to) || from === to) continue;
    outgoing.get(from).push(to);
  }

  const depth = new Map();
  const queue = [];
  const roots = (Array.isArray(graph?.entryPoints) ? graph.entryPoints : [])
    .map((id) => String(id))
    .filter((id) => idSet.has(id));
  if (!roots.length) {
    const incoming = new Set();
    for (const edge of edges) {
      if (edge?.from !== edge?.to && idSet.has(String(edge?.to))) incoming.add(String(edge.to));
    }
    for (const id of ids) {
      if (!incoming.has(id)) roots.push(id);
    }
  }
  if (!roots.length && ids.length) roots.push(ids[0]);
  for (const id of roots) {
    if (depth.has(id)) continue;
    depth.set(id, 0);
    queue.push(id);
  }
  while (queue.length) {
    const id = queue.shift();
    for (const next of outgoing.get(id) || []) {
      if (depth.has(next)) continue;
      depth.set(next, depth.get(id) + 1);
      queue.push(next);
    }
  }
  let maxDepth = Math.max(-1, ...depth.values());
  for (const id of ids) {
    if (depth.has(id)) continue;
    maxDepth += 1;
    depth.set(id, maxDepth);
  }

  const columns = new Map();
  for (const id of ids) {
    const column = depth.get(id) || 0;
    if (!columns.has(column)) columns.set(column, []);
    columns.get(column).push(id);
  }
  const byId = nodeById(graph);
  for (const list of columns.values()) {
    list.sort((a, b) => {
      const routeA = byId.get(a)?.route || a;
      const routeB = byId.get(b)?.route || b;
      return String(routeA).localeCompare(String(routeB)) || a.localeCompare(b);
    });
  }
  const columnIndexes = [...columns.keys()].sort((a, b) => a - b);
  const positions = new Map();
  let maxRows = 1;
  columnIndexes.forEach((column, columnIndex) => {
    const list = columns.get(column);
    maxRows = Math.max(maxRows, list.length);
    list.forEach((id, row) => {
      positions.set(id, {
        x: PAD + columnIndex * (NODE_W + GAP_X),
        y: PAD + row * (NODE_H + GAP_Y),
      });
    });
  });
  const width = PAD + Math.max(columnIndexes.length, 1) * NODE_W
    + Math.max(0, columnIndexes.length - 1) * GAP_X + 64;
  const height = PAD + maxRows * NODE_H + Math.max(0, maxRows - 1) * GAP_Y + PAD;
  return { positions, width, height };
}

function edgeGeometry(from, to, index) {
  const y1 = from.y + NODE_H / 2;
  const y2 = to.y + NODE_H / 2;
  if (from.x === to.x && from.y === to.y) {
    const x = from.x + NODE_W;
    const y = from.y + 18;
    return {
      d: `M ${x} ${y} C ${x + 42} ${y - 28}, ${x + 42} ${y + 36}, ${x} ${y + 22}`,
      lx: x + 46,
      ly: y + 6,
    };
  }
  if (to.x > from.x) {
    const x1 = from.x + NODE_W;
    const x2 = to.x;
    const mid = Math.round((x1 + x2) / 2);
    return {
      d: `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`,
      lx: mid,
      ly: Math.round((y1 + y2) / 2) - 8 - index * 14,
    };
  }
  const x1 = from.x;
  const x2 = to.x + NODE_W;
  const drop = Math.max(from.y, to.y) + NODE_H + 22;
  return {
    d: `M ${x1} ${y1} C ${x1} ${drop}, ${x2} ${drop}, ${x2} ${y2}`,
    lx: Math.round((x1 + x2) / 2),
    ly: drop - 6 - index * 14,
  };
}

function labelsFor(nodes) {
  const counts = new Map();
  for (const node of nodes) {
    const route = node.route || node.id;
    counts.set(route, (counts.get(route) || 0) + 1);
  }
  return new Map(nodes.map((node) => {
    const route = node.route || node.id;
    const label = counts.get(route) > 1 ? `${route} (${node.id})` : String(route);
    return [node.id, label];
  }));
}

function inlineMarkdown(text) {
  return String(text).split(/(`[^`]+`)/g).map((part) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
    }
    return escapeHtml(part);
  }).join('');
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
  reportId = crypto.randomBytes(6).toString('hex'),
  rejectionsPath = '.ptal/rejections.md',
  served = false,
  inlineOutsideRun = false,
} = {}) {
  if (!runDir || !htmlDir) throw new Error('design review html requires a run directory');
  assertDesignFindings(doc, graph);
  const safeGraph = graph && typeof graph === 'object' ? graph : { nodes: [], edges: [] };
  const extraDirs = [safeGraph.outputDir, ...assetDirs].filter(Boolean);
  const scope = { runDir, htmlDir, extraDirs, served, inlineOutsideRun };
  const findings = Array.isArray(doc) ? doc : (Array.isArray(doc?.findings) ? doc.findings : []);
  const assigned = assignCandidates(findings, Array.isArray(candidates) ? candidates : [], safeGraph);
  const nodes = Array.isArray(safeGraph.nodes) ? safeGraph.nodes : [];
  const labels = labelsFor(nodes);
  const layout = layoutGraph(safeGraph);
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
  const routeCounts = new Map();
  for (const node of nodes) routeCounts.set(node.route || node.id, (routeCounts.get(node.route || node.id) || 0) + 1);

  const edgeGroups = new Map();
  const renderedEdges = [];
  for (const edge of Array.isArray(safeGraph.edges) ? safeGraph.edges : []) {
    const id = edgeKey(edge);
    const from = layout.positions.get(String(edge.from));
    const to = layout.positions.get(String(edge.to));
    if (!id || !from || !to) continue;
    const groupKey = `${edge.from}\0${edge.to}`;
    const index = edgeGroups.get(groupKey) || 0;
    edgeGroups.set(groupKey, index + 1);
    const geometry = edgeGeometry(from, to, index);
    renderedEdges.push({
      id,
      from: String(edge.from),
      to: String(edge.to),
      action: edge.action || id,
      ...geometry,
    });
  }

  return {
    title: textOrNull(title) || textOrNull(doc?.title) || 'Design review',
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
    graph: {
      width: layout.width,
      height: Math.max(layout.height, 120),
      empty: nodes.length === 0,
      nodes: nodes.map((node) => {
        const pos = layout.positions.get(String(node.id)) || { x: PAD, y: PAD };
        const bits = [];
        if (node.entry) bits.push('entry');
        if (node.deadEnd) bits.push('dead end');
        if (!bits.length) bits.push('screen');
        return {
          id: String(node.id),
          label: labels.get(node.id) || String(node.route || node.id),
          route: node.route || '',
          x: pos.x,
          y: pos.y,
          meta: bits.join(' · '),
        };
      }),
      edges: renderedEdges,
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
  return `<figure class="pane ${className}">${head}<div class="frame-shell${isAfter ? ' after-shell' : ''}"><img class="shot ${className}" alt="${escapeHtml(alt)}" src="${escapeHtml(asset.href)}" loading="lazy"></div></figure>`;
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
    `<figure class="pane counter-shot"><figcaption>${escapeHtml(path.basename(shot.file || 'counter-case'))}</figcaption><div class="counter-frame"><img class="shot counter-shot" alt="${escapeHtml(`Counter-case: ${item.title}`)}" src="${escapeHtml(shot.href)}" loading="lazy"></div></figure>`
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
      <label class="feedback-dec">
        <span>Decision</span>
        <select class="decision-select" data-finding-id="${escapeHtml(item.id)}" aria-label="Decision for ${escapeHtml(item.title)}">
          <option value=""${initialDecision === '' ? ' selected' : ''}>Undecided</option>
          <option value="accept"${initialDecision === 'accept' ? ' selected' : ''}>Accept / apply</option>
          <option value="file issue"${initialDecision === 'file issue' ? ' selected' : ''}>File issue</option>
          <option value="reject"${initialDecision === 'reject' ? ' selected' : ''}>Reject</option>
        </select>
      </label>
      <label class="feedback-note">
        <span>Comment <small>(optional)</small></span>
        <textarea class="change-comment" rows="2" data-finding-id="${escapeHtml(item.id)}" placeholder="Add a comment or tweak for this change…" aria-label="Comment for ${escapeHtml(item.title)}"></textarea>
      </label>
    </div>
  </article>`;
}

function buildClientScript(clientData) {
  return `
(function () {
  var DATA = ${safeJson(clientData)};
  var storageKey = 'ptal.designFeedback.' + DATA.reportId;
  var themeKey = 'ptal.theme';
  var saved = {};
  try { saved = JSON.parse(localStorage.getItem(storageKey) || '{}') || {}; } catch (e) { saved = {}; }

  // Theme toggle (light / dark), defaulting to OS prefers-color-scheme
  var root = document.documentElement;
  var themeBtn = document.getElementById('theme-toggle');
  function preferredTheme() {
    try {
      var stored = localStorage.getItem(themeKey);
      if (stored === 'light' || stored === 'dark') return stored;
    } catch (e) {}
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  function applyTheme(theme) {
    root.setAttribute('data-theme', theme);
    if (themeBtn) {
      themeBtn.setAttribute('aria-pressed', theme === 'dark' ? 'true' : 'false');
      themeBtn.textContent = theme === 'dark' ? 'Light mode' : 'Dark mode';
    }
  }
  applyTheme(preferredTheme());
  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      try { localStorage.setItem(themeKey, next); } catch (e) {}
    });
  }

  var state = { tier: 'all', dimension: 'all', verdict: 'all', compare: 'side' };
  var findings = Array.prototype.slice.call(document.querySelectorAll('.finding'));
  var empty = document.getElementById('empty');
  var feedbackCount = document.getElementById('feedback-count');
  var toast = document.getElementById('toast');
  var toastTimer = null;

  function showToast(msg) {
    if (!toast) return;
    toast.textContent = msg;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.hidden = true; }, 2400);
  }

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
    if (!DATA.served || typeof fetch !== 'function') return;
    fetch('/api/reject', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: item.title,
        severity: item.tier || 'design',
        reason: item.comment || '',
      }),
    }).then(function (res) {
      if (res && res.ok) showToast('Saved rejection to ' + DATA.rejectionsPath);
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
    if (sel) {
      sel.value = item.decision || '';
      card.setAttribute('data-decision', item.decision || '');
      sel.addEventListener('change', function () {
        item.decision = sel.value;
        card.setAttribute('data-decision', item.decision);
        if (note) {
          note.placeholder = item.decision === 'reject'
            ? 'Why reject this change? (optional, saved to rejections log)…'
            : 'Add a comment or tweak for this change…';
        }
        persistFeedback();
        updateFeedbackCount();
        if (item.decision === 'reject') logRejection(item);
      });
    }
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
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          showToast('Copied feedback to clipboard');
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
    if (state.verdict !== 'all' && card.getAttribute('data-verdict') !== state.verdict) return false;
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
      if (target) target.hidden = true;
      return;
    }
    if (event.target.classList && event.target.classList.contains('modal-bg')) {
      event.target.hidden = true;
      return;
    }
    var shot = event.target.closest && event.target.closest('img.shot');
    if (shot && lightbox && lbImg) {
      lbImg.src = shot.src;
      lbImg.alt = shot.alt || '';
      if (lbLabel) lbLabel.textContent = shot.alt || '';
      lightbox.hidden = false;
    }
  });

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      if (copyModal) copyModal.hidden = true;
      if (lightbox) lightbox.hidden = true;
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

  apply();
})();
`;
}

const PAGE_STYLE = `
:root {
  color-scheme: light;
  --bg: #f4f5f7;
  --surface: #ffffff;
  --surface-2: #f8f9fb;
  --surface-3: #eef0f4;
  --ink: #111827;
  --muted: #4b5563;
  --stone: #6b7280;
  --border: #e2e6ee;
  --border-strong: #cbd2df;
  --topbar-bg: rgba(255, 255, 255, 0.88);
  --nav-bg: rgba(248, 249, 251, 0.85);
  --shadow-card: 0 1px 3px rgba(15, 23, 42, 0.05), 0 8px 24px rgba(15, 23, 42, 0.04);
  --shadow-frame: 0 16px 40px rgba(15, 23, 42, 0.14), 0 0 0 1px rgba(15, 23, 42, 0.08);
  --accent: #0f766e;
  --accent-ink: #ffffff;
  --accent-bg: rgba(15, 118, 110, 0.08);
  --accent-border: rgba(15, 118, 110, 0.34);
  --ok: #15803d; --ok-bg: #dcfce7; --ok-border: #86efac;
  --warn: #b45309; --warn-bg: #fef3c7; --warn-border: #fcd34d;
  --bad: #be123c; --bad-bg: #ffe4e6; --bad-border: #fda4af;
  --info: #1d4ed8; --info-bg: #dbeafe; --info-border: #93c5fd;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --bg: #0b0e14;
  --surface: #12161f;
  --surface-2: #181d28;
  --surface-3: #222938;
  --ink: #f1f5f9;
  --muted: #94a3b8;
  --stone: #7c8aa0;
  --border: rgba(255, 255, 255, 0.09);
  --border-strong: rgba(255, 255, 255, 0.18);
  --topbar-bg: rgba(11, 14, 20, 0.88);
  --nav-bg: rgba(18, 22, 31, 0.78);
  --shadow-card: 0 1px 2px rgba(0, 0, 0, 0.35), 0 12px 32px rgba(0, 0, 0, 0.28);
  --shadow-frame: 0 20px 50px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.12);
  --accent: #2dd4bf;
  --accent-ink: #042f2e;
  --accent-bg: rgba(45, 212, 191, 0.11);
  --accent-border: rgba(45, 212, 191, 0.38);
  --ok: #4ade80; --ok-bg: rgba(34, 197, 94, 0.12); --ok-border: rgba(74, 222, 128, 0.32);
  --warn: #fbbf24; --warn-bg: rgba(245, 158, 11, 0.12); --warn-border: rgba(251, 191, 36, 0.32);
  --bad: #fb7185; --bad-bg: rgba(244, 63, 94, 0.12); --bad-border: rgba(251, 113, 133, 0.32);
  --info: #60a5fa; --info-bg: rgba(59, 130, 246, 0.14); --info-border: rgba(96, 165, 250, 0.34);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --bg: #0b0e14;
    --surface: #12161f;
    --surface-2: #181d28;
    --surface-3: #222938;
    --ink: #f1f5f9;
    --muted: #94a3b8;
    --stone: #7c8aa0;
    --border: rgba(255, 255, 255, 0.09);
    --border-strong: rgba(255, 255, 255, 0.18);
    --topbar-bg: rgba(11, 14, 20, 0.88);
    --nav-bg: rgba(18, 22, 31, 0.78);
    --shadow-card: 0 1px 2px rgba(0, 0, 0, 0.35), 0 12px 32px rgba(0, 0, 0, 0.28);
    --shadow-frame: 0 20px 50px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.12);
    --accent: #2dd4bf;
    --accent-ink: #042f2e;
    --accent-bg: rgba(45, 212, 191, 0.11);
    --accent-border: rgba(45, 212, 191, 0.38);
    --ok: #4ade80; --ok-bg: rgba(34, 197, 94, 0.12); --ok-border: rgba(74, 222, 128, 0.32);
    --warn: #fbbf24; --warn-bg: rgba(245, 158, 11, 0.12); --warn-border: rgba(251, 191, 36, 0.32);
    --bad: #fb7185; --bad-bg: rgba(244, 63, 94, 0.12); --bad-border: rgba(251, 113, 133, 0.32);
    --info: #60a5fa; --info-bg: rgba(59, 130, 246, 0.14); --info-border: rgba(96, 165, 250, 0.34);
  }
}

* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font: 400 14.5px/1.55 var(--sans);
  -webkit-font-smoothing: antialiased;
  padding-bottom: 96px;
}
a { color: inherit; }
button, select, textarea { font-family: inherit; }
img { display: block; max-width: 100%; }
[hidden] { display: none !important; }

.wrap { max-width: 1180px; margin: 0 auto; padding: 0 24px; }

/* Sticky top bar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 60;
  background: var(--topbar-bg);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--border);
}
.topbar-inner {
  max-width: 1180px;
  margin: 0 auto;
  padding: 10px 24px;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.brand-lockup {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  text-decoration: none;
}
.brand-wordmark {
  font: 800 14px/1 var(--sans);
  letter-spacing: 0.08em;
  color: var(--ink);
}
.brand-tag {
  font: 600 11px/1 var(--sans);
  color: var(--accent);
  background: var(--accent-bg);
  border: 1px solid var(--accent-border);
  border-radius: 999px;
  padding: 4px 9px;
}
.topbar-controls {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ctrl-group {
  display: inline-flex;
  align-items: center;
  background: var(--surface-3);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 3px;
  gap: 2px;
}
.ctrl-btn {
  border: 0;
  background: transparent;
  color: var(--muted);
  font: 500 12px/1 var(--sans);
  padding: 6px 12px;
  border-radius: 999px;
  cursor: pointer;
  transition: background 140ms, color 140ms;
}
.ctrl-btn:hover { color: var(--ink); }
.ctrl-btn.active, .ctrl-btn[aria-pressed="true"] {
  background: var(--surface);
  color: var(--ink);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.ghost-btn {
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--ink);
  font: 500 12px/1 var(--sans);
  padding: 7px 12px;
  border-radius: 999px;
  cursor: pointer;
}
.ghost-btn:hover { background: var(--surface-2); }
.copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  border: 0;
  background: var(--accent);
  color: var(--accent-ink);
  font: 600 12.5px/1 var(--sans);
  padding: 8px 14px;
  border-radius: 999px;
  cursor: pointer;
  transition: opacity 140ms;
}
.copy-btn:hover { opacity: 0.9; }
.copy-btn .badge {
  background: rgba(0, 0, 0, 0.18);
  color: inherit;
  font: 700 11px/1 var(--sans);
  padding: 2px 6px;
  border-radius: 999px;
}

/* Section pill nav */
.section-nav {
  border-top: 1px solid var(--border);
  background: var(--nav-bg);
}
.section-nav-inner {
  max-width: 1180px;
  margin: 0 auto;
  padding: 7px 24px;
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  scrollbar-width: none;
}
.section-nav-inner::-webkit-scrollbar { display: none; }
.sec-pill {
  flex: 0 0 auto;
  text-decoration: none;
  font: 500 12px/1 var(--sans);
  color: var(--muted);
  padding: 6px 11px;
  border-radius: 999px;
  border: 1px solid transparent;
  white-space: nowrap;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sec-pill:hover { color: var(--ink); background: var(--surface-3); }
.sec-pill.active { color: var(--ink); background: var(--surface); border-color: var(--border-strong); font-weight: 600; }

/* Hero */
.hero { padding: 40px 0 28px; }
.eyebrow {
  margin: 0 0 6px;
  font: 600 11px/1.2 var(--sans);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--stone);
}
.hero h1 {
  font: 700 clamp(1.75rem, 3.4vw, 2.5rem)/1.12 var(--sans);
  letter-spacing: -0.025em;
  margin: 0 0 10px;
}
.hero-sub {
  margin: 0 0 20px;
  color: var(--muted);
  font-size: 14.5px;
  max-width: 68ch;
}
.counts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
  gap: 1px;
  background: var(--border);
  border: 1px solid var(--border);
  border-radius: 14px;
  overflow: hidden;
}
.count { background: var(--surface); padding: 14px 18px; }
.count b { display: block; font: 700 24px/1.15 var(--sans); letter-spacing: -0.02em; color: var(--ink); }
.count span { color: var(--stone); font-size: 12px; font-weight: 500; }

/* Assessment */
#assessment {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 20px 24px;
  box-shadow: var(--shadow-card);
  scroll-margin-top: 108px;
}
#assessment h2 { font: 700 17px/1.25 var(--sans); letter-spacing: -0.015em; margin: 0 0 8px; }
#assessment h3 { font: 600 13.5px/1.3 var(--sans); margin: 14px 0 6px; color: var(--accent); }
#assessment p, #assessment li { color: var(--muted); font-size: 13.5px; }
#assessment p:last-child, #assessment ul:last-child { margin-bottom: 0; }
#assessment strong { color: var(--ink); }
#assessment code, .callout code, .counter code, .trace-list code, .trace-caveat code {
  font-family: var(--mono);
  font-size: 11.5px;
  background: var(--surface-3);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 1px 4px;
  color: var(--ink);
}

/* Filters */
.filters {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 20px;
  align-items: center;
  margin: 22px 0 20px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 12px 16px;
}
.filter { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
.filter-label {
  color: var(--stone);
  font: 600 11px/1 var(--sans);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  margin-right: 4px;
}
.filter button {
  font: 500 12px/1 var(--sans);
  color: var(--muted);
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 5px 10px;
  cursor: pointer;
}
.filter button:hover { color: var(--ink); border-color: var(--border-strong); }
.filter button[aria-pressed="true"] { background: var(--ink); color: var(--bg); border-color: var(--ink); font-weight: 600; }
button:focus-visible, select:focus-visible, textarea:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.n { opacity: 0.65; font-size: 11px; margin-left: 2px; }
#empty { color: var(--muted); padding: 28px 0; text-align: center; }

/* Comparison cards */
#findings { display: grid; gap: 28px; margin-top: 22px; }
.compare-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 20px;
  padding: 26px;
  box-shadow: var(--shadow-card);
  display: flex;
  flex-direction: column;
  gap: 22px;
  scroll-margin-top: 112px;
  transition: border-color 160ms;
}
.compare-card[data-decision="accept"] { border-color: var(--ok-border); }
.compare-card[data-decision="file issue"] { border-color: var(--info-border); }
.compare-card[data-decision="reject"] { border-color: var(--bad-border); }
.compare-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.compare-title-block { display: grid; gap: 4px; max-width: 72ch; }
.compare-num {
  font: 600 11px/1 var(--sans);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--stone);
}
.compare-title-block h3 {
  font: 700 clamp(1.18rem, 2vw, 1.48rem)/1.22 var(--sans);
  letter-spacing: -0.02em;
  margin: 2px 0 0;
  color: var(--ink);
}
.verdict-note, .advocate-note { margin: 2px 0 0; color: var(--stone); font-size: 12.5px; }
.pills { margin: 0; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.pill {
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  padding: 4px 9px;
  font: 600 10.5px/1 var(--sans);
  letter-spacing: 0.03em;
  text-transform: uppercase;
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--muted);
}
.pill.tactical { color: var(--accent); border-color: var(--accent-border); background: var(--accent-bg); }
.pill.radical { color: var(--info); border-color: var(--info-border); background: var(--info-bg); }
.pill.verdict.accept, .pill.verdict.accept-modified { color: var(--ok); border-color: var(--ok-border); background: var(--ok-bg); }
.pill.verdict.reject { color: var(--bad); border-color: var(--bad-border); background: var(--bad-bg); }
.pill.verdict.defer-human, .pill.verdict.needs-evidence { color: var(--warn); border-color: var(--warn-border); background: var(--warn-bg); }

/* Stage: side-by-side vs draggable slider */
.views { display: flex; flex-direction: column; gap: 18px; }
.compare {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 24px 20px;
}
.side-stage {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 390px));
  justify-content: center;
  gap: 28px;
  align-items: start;
}
.compare.has-slider[data-mode="side"] .slider-stage { display: none; }
.compare.has-slider[data-mode="slider"] .side-stage { display: none; }
.compare.has-slider[data-mode="slider"] .slider-stage { display: flex; flex-direction: column; align-items: center; gap: 12px; }

.pane { margin: 0; display: flex; flex-direction: column; gap: 9px; min-width: 0; }
.col-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 20px; padding: 0 2px; }
.col-label {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font: 600 11px/1 var(--sans);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--stone);
}
.col-label .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--stone); }
.col-label.after { color: var(--accent); }
.frame-shell.is-text { padding: 14px; align-items: stretch; justify-content: flex-start; overflow: auto; }
.text-preview { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; color: inherit; width: 100%; }
.col-label.after .dot { background: var(--accent); }
.open-link {
  font: 600 11px/1 var(--sans);
  color: var(--accent);
  text-decoration: none;
  border: 1px solid var(--accent-border);
  border-radius: 999px;
  padding: 4px 9px;
}
.open-link:hover { background: var(--accent-bg); }

.frame-shell {
  border-radius: 20px;
  overflow: hidden;
  background: var(--surface);
  box-shadow: var(--shadow-frame);
  border: 1px solid var(--border-strong);
}
.frame-shell.after-shell { border-color: var(--accent-border); }
.frame-shell.is-empty {
  background: var(--surface);
  border-style: dashed;
  box-shadow: none;
  padding: 40px 20px;
  text-align: center;
  min-height: 220px;
  display: grid;
  place-items: center;
}
.frame-shell.is-mockup { height: 640px; }
.mockup-frame { width: 100%; height: 100%; border: 0; display: block; background: #fff; }
.shot { width: 100%; height: auto; display: block; cursor: zoom-in; }
.missing { margin: 0; color: var(--stone); font-size: 13px; max-width: 30ch; }

/* Working 1:1 pixel-aligned draggable slider */
.slider-frame {
  position: relative;
  width: min(100%, 400px);
  border-radius: 20px;
  overflow: hidden;
  border: 1px solid var(--accent-border);
  box-shadow: var(--shadow-frame);
  background: #000;
  user-select: none;
  -webkit-user-select: none;
  touch-action: pan-y;
  cursor: ew-resize;
}
.slider-after {
  width: 100%;
  height: auto;
  display: block;
  pointer-events: none;
}
.slider-before {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: top left;
  clip-path: inset(0 calc(100% - var(--pos, 50%)) 0 0);
  -webkit-clip-path: inset(0 calc(100% - var(--pos, 50%)) 0 0);
  pointer-events: none;
  z-index: 2;
}
.slider-divider {
  position: absolute;
  top: 0;
  bottom: 0;
  left: var(--pos, 50%);
  width: 2px;
  transform: translateX(-1px);
  background: #ffffff;
  box-shadow: 0 0 10px rgba(0, 0, 0, 0.75);
  pointer-events: none;
  z-index: 4;
}
.slider-knob {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 38px;
  height: 38px;
  border-radius: 50%;
  background: var(--accent);
  color: var(--accent-ink);
  border: 2.5px solid #ffffff;
  display: grid;
  place-items: center;
  font: 700 14px/1 var(--sans);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
}
.slider-badge {
  position: absolute;
  top: 12px;
  z-index: 3;
  font: 600 10.5px/1 var(--sans);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  padding: 5px 9px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.72);
  color: #ffffff;
  backdrop-filter: blur(6px);
  pointer-events: none;
}
.slider-badge-left { left: 12px; }
.slider-badge-right { right: 12px; background: var(--accent); color: var(--accent-ink); }
.slider {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  pointer-events: none;
  z-index: 10;
  -webkit-appearance: none;
  appearance: none;
}
.slider-hint {
  font-size: 12px;
  color: var(--stone);
}

/* Counter-case strip (never squishes the 2-column stage) */
.counter {
  background: var(--bad-bg);
  border: 1px solid var(--bad-border);
  border-radius: 14px;
  padding: 14px 16px;
  display: grid;
  gap: 10px;
}
.counter-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.counter h4 { margin: 0; font: 700 11.5px/1 var(--sans); letter-spacing: 0.06em; text-transform: uppercase; color: var(--bad); }
.counter-pos {
  font: 600 10.5px/1 var(--sans); text-transform: uppercase; letter-spacing: 0.04em;
  padding: 3px 8px; border-radius: 999px; background: var(--surface); color: var(--bad); border: 1px solid var(--bad-border);
}
.counter .argument { margin: 0; font-size: 13px; color: var(--ink); line-height: 1.5; }
.counter-grid { display: flex; flex-wrap: wrap; gap: 14px; align-items: start; }
.counter-shot { width: 200px; flex: 0 0 auto; }
.counter-shot figcaption { font: 500 11px/1.2 var(--mono); color: var(--stone); margin-bottom: 5px; word-break: break-all; }
.counter-frame { border-radius: 12px; overflow: hidden; border: 1px solid var(--border-strong); background: var(--surface); }

/* Callouts */
.callouts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}
.callout {
  display: flex;
  gap: 11px;
  align-items: flex-start;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 13px 15px;
}
.callout-num {
  flex: 0 0 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--accent-bg);
  border: 1px solid var(--accent-border);
  color: var(--accent);
  font: 700 11px/1 var(--sans);
  display: grid;
  place-items: center;
  margin-top: 1px;
}
.callout b { display: block; font: 600 12.5px/1.3 var(--sans); color: var(--ink); margin-bottom: 3px; }
.callout p { margin: 0; font-size: 13px; line-height: 1.5; color: var(--muted); }

/* Collapsible causal trace */
.trace-details {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 11px 15px;
}
.trace-details summary {
  cursor: pointer;
  font: 600 11.5px/1 var(--sans);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--accent);
}
.trace-list { margin: 10px 0 0; padding-left: 18px; display: grid; gap: 5px; font-size: 13px; color: var(--muted); }
.trace-caveat { margin: 8px 0 0; font-size: 12.5px; font-style: italic; color: var(--stone); }

/* Per-change decision & comment bar */
.feedback-bar {
  display: grid;
  grid-template-columns: 200px minmax(0, 1fr);
  gap: 14px;
  align-items: start;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}
.feedback-dec, .feedback-note { display: flex; flex-direction: column; gap: 6px; }
.feedback-dec > span, .feedback-note > span {
  font: 600 11px/1 var(--sans);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--stone);
}
.feedback-note small { text-transform: none; letter-spacing: 0; font-weight: 400; }
.decision-select {
  width: 100%;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--border-strong);
  background: var(--surface-2);
  color: var(--ink);
  font: 600 13px/1.2 var(--sans);
  cursor: pointer;
}
.compare-card[data-decision="accept"] .decision-select { border-color: var(--ok-border); background: var(--ok-bg); color: var(--ok); }
.compare-card[data-decision="file issue"] .decision-select { border-color: var(--info-border); background: var(--info-bg); color: var(--info); }
.compare-card[data-decision="reject"] .decision-select { border-color: var(--bad-border); background: var(--bad-bg); color: var(--bad); }
.change-comment {
  width: 100%;
  min-height: 44px;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--border-strong);
  background: var(--surface-2);
  color: var(--ink);
  font: 400 13.5px/1.45 var(--sans);
  resize: vertical;
}

footer {
  margin-top: 44px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
  color: var(--stone);
  font-size: 12.5px;
}

/* Toast & modals */
.toast {
  position: fixed; bottom: 24px; right: 24px; z-index: 90;
  background: var(--ink); color: var(--bg);
  font: 600 13px/1 var(--sans);
  padding: 11px 16px; border-radius: 999px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.28);
}
.modal-bg {
  position: fixed; inset: 0; z-index: 100;
  background: rgba(15, 23, 42, 0.72);
  display: grid; place-items: center; padding: 24px;
}
.modal-card {
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: 16px;
  padding: 18px;
  width: min(680px, 94vw);
  max-height: 90vh;
  display: flex; flex-direction: column; gap: 12px;
}
.modal-card.wide { width: min(1080px, 94vw); }
.modal-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; font: 600 13px/1 var(--sans); }
.modal-head button {
  background: var(--surface-2); color: var(--ink); border: 1px solid var(--border-strong);
  border-radius: 999px; padding: 6px 12px; cursor: pointer; font-size: 12px;
}
#copy-text {
  width: 100%; height: 320px; background: var(--surface-2); color: var(--ink);
  border: 1px solid var(--border); border-radius: 10px; padding: 12px;
  font: 12.5px/1.5 var(--mono); resize: vertical;
}
#lb-img { max-height: 78vh; max-width: 100%; object-fit: contain; margin: 0 auto; border-radius: 12px; }

@media (max-width: 820px) {
  .side-stage { grid-template-columns: minmax(0, 390px); }
}
@media (max-width: 680px) {
  .wrap, .topbar-inner, .section-nav-inner { padding-left: 14px; padding-right: 14px; }
  .compare-card { padding: 18px 14px; border-radius: 16px; }
  .compare { padding: 14px 12px; }
  .feedback-bar { grid-template-columns: 1fr; }
}
`;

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
  const navPills = [
    '<a class="sec-pill active" href="#assessment">Assessment</a>',
    ...model.findings.map((item, idx) => (
      `<a class="sec-pill" href="#${escapeHtml(item.id)}">${idx + 1} · ${escapeHtml(shortLabel(item.title, 34))}</a>`
    )),
  ].join('\n      ');
  const filterGroups = [
    renderFilterGroup('tier', 'Tier', model.filters.tiers),
    renderFilterGroup('dimension', 'Dimension', model.filters.dimensions),
    renderFilterGroup('verdict', 'Verdict', model.filters.verdicts),
  ].filter(Boolean).join('\n      ');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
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
          <button type="button" class="ctrl-btn" data-compare="slider" aria-pressed="false"${hasAnySlider ? '' : ' title="Available for before/after image pairs"'}>Compare slider</button>
        </div>
        <button type="button" id="theme-toggle" class="ghost-btn" aria-pressed="false">Dark mode</button>
        <button type="button" id="copy-feedback" class="copy-btn">
          <span>Copy feedback</span>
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
      <p class="eyebrow">Design Review · Before &amp; After Preview</p>
      <h1>${escapeHtml(pageTitle)}</h1>
      <p class="hero-sub">Compare each current screen beside the suggested change. Switch to <strong>Compare slider</strong> to drag across before/after pairs, add comments, and click <strong>Copy feedback</strong> to paste back to the model.</p>
      <div class="counts">
        <div class="count"><b>${counts.findings || 0}</b><span>Changes</span></div>
        <div class="count"><b>${counts.tactical || 0}</b><span>Tactical</span></div>
        <div class="count"><b>${counts.radical || 0}</b><span>Radical</span></div>
        <div class="count"><b>${counts.counterCases || 0}</b><span>Counter-cases</span></div>
      </div>
    </section>

    <section id="assessment">${model.assessmentHtml || ''}</section>

    ${filterGroups ? `<div class="filters" role="toolbar" aria-label="Filters">${filterGroups}</div>` : ''}

    <p id="empty" hidden>No changes match these filters.</p>
    <div id="findings">${model.findings.map((item, idx) => findingArticle(item, idx)).join('\n')}</div>

    <footer>Self-contained PTAL design review. Click any screenshot to zoom. Decisions and comments are saved locally in this browser; selecting Reject also records to <code>${escapeHtml(model.rejectionsPath || '.ptal/rejections.md')}</code> when served locally.</footer>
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
  rejectionsPath = '.ptal/rejections.md',
  served = false,
  inlineOutsideRun = false,
} = {}) {
  if (!runDir) throw new Error('design review html requires a run directory');
  const resolvedOutDir = outputDir || path.join(runDir, 'design-review-shots');
  const findingsFile = findingsPath || path.join(resolvedOutDir, DESIGN_FINDINGS_FILENAME);
  const graphFile = path.join(resolvedOutDir, NAV_GRAPH_FILENAME);
  if (!fs.existsSync(findingsFile)) throw new Error(`design findings not found: ${findingsFile}`);
  const doc = readDesignJson(findingsFile, 'design findings');
  const graph = fs.existsSync(graphFile)
    ? readDesignJson(graphFile, 'navigation graph')
    : { nodes: [], edges: [] };
  graph.outputDir = resolvedOutDir;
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
  const title = getArg(args, '--title', '') || `${path.basename(runDir) || 'PTAL'} — Design Review`;
  const rejectionsPath = getArg(args, '--rejections', path.join(process.cwd(), '.ptal', 'rejections.md'));
  const findingsPath = getArg(args, '--file', '') || getArg(args, '--input', '') || path.join(outDir, DESIGN_FINDINGS_FILENAME);

  let outPath = '';
  let resolvedOutDir = outDir;
  if (explicitOut && /\.html?$/i.test(explicitOut)) {
    outPath = uniqueReportPath({ title, out: explicitOut });
  } else if (explicitOut) {
    resolvedOutDir = path.resolve(explicitOut);
  } else {
    outPath = uniqueReportPath({ title });
  }

  const served = !noServe;
  const written = writeDesignReviewHtml({
    runDir,
    outputDir: resolvedOutDir,
    outPath,
    findingsPath,
    ledgerPath: await resolveDesignLedger(args),
    candidatesPath: resolveDesignCandidates(args, runDir),
    title,
    rejectionsPath,
    served,
    inlineOutsideRun: !served,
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
  const wantHtml = hasFlag(args, '--html');
  const wantCheck = hasFlag(args, '--check');
  const wantCaptures = hasFlag(args, '--captures');
  const graphPath = path.join(outDir, NAV_GRAPH_FILENAME);

  if (wantCheck || wantCaptures) {
    const findingsPath = getArg(args, '--file', path.join(outDir, DESIGN_FINDINGS_FILENAME));
    if (!fs.existsSync(findingsPath)) {
      if (wantCaptures && !wantCheck) {
        const pngs = fs.existsSync(outDir)
          ? fs.readdirSync(outDir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort()
          : [];
        console.log(`[ptal] ${pngs.length} capture(s) in ${outDir} (no ${DESIGN_FINDINGS_FILENAME} yet)`);
        for (const f of pngs) console.log(`  ${f}`);
        return;
      }
      throw new Error(`design findings not found: ${findingsPath}`);
    }
    const doc = readDesignJson(findingsPath, 'design findings');
    assertDesignFindings(doc);
    if (wantCaptures) {
      if (!fs.existsSync(graphPath)) {
        throw new Error(`navigation graph not found: ${graphPath}. Run ptal capture --from-shots first.`);
      }
      const graph = readDesignJson(graphPath, 'navigation graph');
      graph.outputDir = outDir;
      const next = applyDesignCaptures(doc, graph, readShotSidecars(runDir), { runDir });
      fs.writeFileSync(findingsPath, `${JSON.stringify(next, null, 2)}\n`);
      const tactical = next.findings.filter((finding) => finding.tier === 'tactical').length;
      const radical = next.findings.filter((finding) => finding.tier === 'radical').length;
      const regressions = next.findings.reduce((sum, finding) => sum + (finding.regressions?.length || 0), 0);
      console.log(`[ptal] design captures ok (${tactical} before/after pairs, ${radical} mockups, ${regressions} regressions)`);
    } else {
      const count = Array.isArray(doc.findings) ? doc.findings.length : 0;
      console.log(`[ptal] design findings ok (${count} items)`);
    }
    if (wantHtml) await writeDesignReviewPage(args, runDir, outDir);
    return;
  }

  if (wantHtml) {
    await writeDesignReviewPage(args, runDir, outDir);
    return;
  }

  throw new Error('ptal report --design requires --check, --captures, or renders HTML when neither is passed');
}
