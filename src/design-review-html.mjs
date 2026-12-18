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
  assertDesignFindings,
  readDesignJson,
  renderDesignAssessment,
} from './design-review.mjs';
import { NAV_GRAPH_FILENAME } from './graph.mjs';
import { VERDICTS } from './constants.mjs';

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

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

function safeJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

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
    const beforeAsset = resolveAsset(finding.before, scope);
    const afterAsset = resolveAsset(finding.after, scope);
    const mockupAsset = resolveAsset(finding.mockup, scope);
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
  if (!asset || (!asset.href && !asset.srcdoc)) {
    return `<figure class="pane ${className}">${head}<div class="frame-shell${isAfter ? ' after-shell' : ''} is-empty"><p class="missing">${escapeHtml(emptyText)}</p></div></figure>`;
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
  if (!bothImages) {
    const left = paneMarkup(
      'before',
      'Current · Before',
      item.beforeAsset || item.currentAsset,
      `Current: ${item.title}`,
      'No current screenshot captured yet.',
    );
    const right = paneMarkup(
      'after',
      'Suggested · After',
      item.afterAsset || item.mockupAsset,
      `Suggested: ${item.title}`,
      'No suggested preview yet — see proposed change below.',
      { isAfter: true },
    );
    return `<div class="compare" data-mode="side">${left}${right}</div>`;
  }
  return `<div class="compare has-slider" data-mode="side" style="--pos: 50%">
    <div class="before-clip">
      <div class="col-head side-only"><span class="col-label"><span class="dot"></span>Current · Before</span></div>
      <div class="frame-shell"><img class="shot before" alt="${escapeHtml(`Before: ${item.title}`)}" src="${escapeHtml(item.beforeAsset.href)}"></div>
    </div>
    <div class="after-wrap">
      <div class="col-head side-only"><span class="col-label after"><span class="dot"></span>Suggested · After</span></div>
      <div class="frame-shell after-shell"><img class="shot after" alt="${escapeHtml(`After: ${item.title}`)}" src="${escapeHtml(item.afterAsset.href)}"></div>
    </div>
    <div class="handles" aria-hidden="true"><span>Current</span><span>Suggested</span></div>
    <input class="slider" type="range" min="0" max="100" value="50" aria-label="${escapeHtml(`Before and after slider for ${item.title}`)}">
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
  return `<div class="compare radical" data-mode="side">${left}${right}</div>`;
}

function counterColumn(item) {
  if (!item.showCounter) return '';
  const shots = item.counter.map((shot) => (
    `<figure class="pane counter-shot"><figcaption>Counter-case</figcaption><img class="shot counter-shot" alt="${escapeHtml(`Counter-case: ${item.title}`)}" src="${escapeHtml(shot.href)}" loading="lazy"></figure>`
  )).join('');
  const position = item.advocatePosition ? `<p class="position">${escapeHtml(item.advocatePosition)}</p>` : '';
  const argument = item.advocateArgument ? `<p class="argument">${escapeHtml(item.advocateArgument)}</p>` : '';
  return `<aside class="counter"><h4>Counter-case</h4>${position}${shots}${argument}</aside>`;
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

function graphSvg(graph) {
  const edges = graph.edges.map((edge) => (
    `<g class="edge" data-edge="${escapeHtml(edge.id)}" data-from="${escapeHtml(edge.from)}" data-to="${escapeHtml(edge.to)}" role="button" tabindex="0" aria-label="${escapeHtml(`Flow ${edge.action}`)}">
      <title>${escapeHtml(edge.action)}</title>
      <path class="hit" d="${edge.d}"></path>
      <path class="line" d="${edge.d}"></path>
      <text class="edge-label" x="${edge.lx}" y="${edge.ly}">${escapeHtml(shortLabel(edge.action, 28))}</text>
    </g>`
  )).join('');
  const nodes = graph.nodes.map((node) => (
    `<g class="node" data-node="${escapeHtml(node.id)}" data-route="${escapeHtml(node.route)}" data-label="${escapeHtml(node.label)}" role="button" tabindex="0" aria-pressed="false" aria-label="${escapeHtml(`Screen ${node.label}`)}" transform="translate(${node.x} ${node.y})">
      <title>${escapeHtml(node.label)}</title>
      <rect width="${NODE_W}" height="${NODE_H}" rx="12"></rect>
      <text class="route" x="12" y="28">${escapeHtml(shortLabel(node.label, 20))}</text>
      <text class="meta" x="12" y="48">${escapeHtml(node.meta)}</text>
    </g>`
  )).join('');
  const empty = graph.empty ? '<text class="empty-graph" x="28" y="56">No screens in the navigation graph.</text>' : '';
  return `<svg id="graph" viewBox="0 0 ${graph.width} ${graph.height}" width="${graph.width}" height="${graph.height}" role="group" aria-label="Navigation graph">
    <defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto"><path d="M0,0 L8,3 L0,6 Z"></path></marker></defs>
    ${edges}${nodes}${empty}
  </svg>`;
}

function buildClientScript(clientData) {
  return `
(function () {
  var DATA = ${safeJson(clientData)};
  var storageKey = 'ptal.designFeedback.' + DATA.reportId;
  var saved = {};
  try { saved = JSON.parse(localStorage.getItem(storageKey) || '{}') || {}; } catch (e) { saved = {}; }

  var state = { tier: 'all', dimension: 'all', verdict: 'all', node: null, edge: null, compare: 'side' };
  var findings = Array.prototype.slice.call(document.querySelectorAll('.finding'));
  var nodes = Array.prototype.slice.call(document.querySelectorAll('.node'));
  var edges = Array.prototype.slice.call(document.querySelectorAll('.edge'));
  var title = document.getElementById('screen-title');
  var empty = document.getElementById('empty');
  var showAll = document.getElementById('show-all');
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

  function idList(el, name) {
    var raw = el.getAttribute(name);
    if (!raw) return [];
    try {
      var parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(function (item) { return String(item); }) : [];
    } catch (err) {
      return [];
    }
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
    var id = card.id;
    var item = itemById[id];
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
    if (state.node && idList(card, 'data-nodes').indexOf(state.node) === -1) return false;
    if (state.edge && idList(card, 'data-edges').indexOf(state.edge) === -1) return false;
    return true;
  }

  function apply() {
    var visible = 0;
    var visibleNodes = {};
    findings.forEach(function (card) {
      var show = matches(card);
      card.hidden = !show;
      if (!show) return;
      visible += 1;
      idList(card, 'data-nodes').forEach(function (id) { visibleNodes[id] = true; });
    });
    var filtering = state.tier !== 'all' || state.dimension !== 'all' || state.verdict !== 'all' || state.node || state.edge;
    nodes.forEach(function (node) {
      var id = node.getAttribute('data-node');
      var selected = state.node === id;
      node.classList.toggle('is-selected', selected);
      node.setAttribute('aria-pressed', selected ? 'true' : 'false');
      var linked = findings.some(function (card) { return idList(card, 'data-nodes').indexOf(id) !== -1; });
      node.classList.toggle('is-dimmed', Boolean(filtering && linked && !selected && !visibleNodes[id]));
    });
    edges.forEach(function (edge) {
      edge.classList.toggle('is-selected', state.edge === edge.getAttribute('data-edge'));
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
      box.setAttribute('data-mode', state.compare);
    });
    if (title) {
      if (state.node) {
        var selectedNode = nodes.filter(function (node) { return node.getAttribute('data-node') === state.node; })[0];
        title.textContent = selectedNode ? (selectedNode.getAttribute('data-label') || state.node) : state.node;
      } else if (state.edge) {
        title.textContent = state.edge;
      } else {
        title.textContent = 'All screens';
      }
    }
    if (empty) {
      empty.hidden = visible !== 0;
      empty.textContent = state.node || state.edge
        ? 'No findings on this screen match these filters.'
        : 'No findings match these filters.';
    }
    if (showAll) showAll.hidden = !state.node && !state.edge;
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
    if (event.target.closest && event.target.closest('#show-all')) {
      state.node = null;
      state.edge = null;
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
      return;
    }
    var node = event.target.closest && event.target.closest('.node');
    if (node) {
      var nodeId = node.getAttribute('data-node');
      state.node = state.node === nodeId ? null : nodeId;
      state.edge = null;
      apply();
      return;
    }
    var edge = event.target.closest && event.target.closest('.edge');
    if (edge) {
      var edgeId = edge.getAttribute('data-edge');
      state.edge = state.edge === edgeId ? null : edgeId;
      state.node = null;
      apply();
    }
  });

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      if (copyModal) copyModal.hidden = true;
      if (lightbox) lightbox.hidden = true;
      return;
    }
    if (event.key !== 'Enter' && event.key !== ' ') return;
    var target = event.target.closest && event.target.closest('.node, .edge');
    if (!target) return;
    event.preventDefault();
    target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

  Array.prototype.forEach.call(document.querySelectorAll('.slider'), function (input) {
    var sync = function () {
      var box = input.closest('.compare');
      if (box) box.style.setProperty('--pos', input.value + '%');
    };
    input.addEventListener('input', sync);
    sync();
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
  color-scheme: dark;
  --bg: #050505;
  --surface-1: #0e0e0e;
  --surface-2: #171717;
  --surface-3: #222222;
  --ink: #f5f5f0;
  --muted: #a3a3a3;
  --stone: #8a8a8a;
  --hairline: rgba(255, 255, 255, 0.09);
  --hairline-inner: rgba(255, 255, 255, 0.06);
  --hairline-strong: rgba(255, 255, 255, 0.18);
  --gold: #d4c3a3;
  --gold-bg: rgba(212, 195, 163, 0.08);
  --gold-border: rgba(212, 195, 163, 0.36);
  --sage: #34d399;
  --sage-bg: rgba(52, 211, 153, 0.10);
  --sage-border: rgba(52, 211, 153, 0.30);
  --amber: #fbbf24;
  --amber-bg: rgba(251, 191, 36, 0.10);
  --amber-border: rgba(251, 191, 36, 0.30);
  --clay: #f87171;
  --clay-bg: rgba(248, 113, 113, 0.10);
  --clay-border: rgba(248, 113, 113, 0.30);
  --blue: #93b4d4;
  --blue-bg: rgba(147, 180, 212, 0.12);
  --blue-border: rgba(147, 180, 212, 0.32);
  --serif: Georgia, "Iowan Old Style", "Palatino Linotype", "Times New Roman", serif;
  --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font: 400 15px/1.6 var(--sans);
  -webkit-font-smoothing: antialiased;
  padding-bottom: 96px;
}
a { color: inherit; }
button, select, textarea { font-family: inherit; }
img { display: block; max-width: 100%; }
[hidden] { display: none !important; }

.wrap { max-width: 1260px; margin: 0 auto; padding: 0 24px; }

/* Sticky top bar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 60;
  background: rgba(5, 5, 5, 0.88);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--hairline);
}
.topbar-inner {
  max-width: 1260px;
  margin: 0 auto;
  padding: 10px 24px;
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.brand-lockup {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  text-decoration: none;
}
.brand-wordmark {
  font: 500 16px/1 var(--serif);
  letter-spacing: 0.22em;
  color: var(--ink);
}
.brand-tag {
  font: 600 11px/1 var(--sans);
  letter-spacing: 0.06em;
  color: var(--gold);
  background: var(--gold-bg);
  border: 1px solid var(--gold-border);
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
  background: var(--surface-1);
  border: 1px solid var(--hairline);
  border-radius: 999px;
  padding: 3px;
  gap: 2px;
}
.ctrl-btn {
  border: 0;
  background: transparent;
  color: var(--muted);
  font: 500 12px/1 var(--sans);
  padding: 6px 11px;
  border-radius: 999px;
  cursor: pointer;
  transition: background 140ms, color 140ms;
}
.ctrl-btn:hover { color: var(--ink); }
.ctrl-btn.active, .ctrl-btn[aria-pressed="true"] {
  background: var(--ink);
  color: #050505;
  font-weight: 600;
}
.copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  border: 1px solid var(--gold-border);
  background: var(--gold);
  color: #050505;
  font: 600 12.5px/1 var(--sans);
  padding: 8px 14px;
  border-radius: 999px;
  cursor: pointer;
  transition: opacity 140ms;
}
.copy-btn:hover { opacity: 0.9; }
.copy-btn .badge {
  background: rgba(5, 5, 5, 0.16);
  color: #050505;
  font: 700 11px/1 var(--sans);
  padding: 2px 6px;
  border-radius: 999px;
}

/* Section pill nav */
.section-nav {
  border-top: 1px solid rgba(255, 255, 255, 0.05);
  background: rgba(5, 5, 5, 0.72);
}
.section-nav-inner {
  max-width: 1260px;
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
.sec-pill:hover { color: var(--ink); background: rgba(255, 255, 255, 0.05); }
.sec-pill.active { color: var(--ink); background: var(--surface-3); border-color: var(--hairline-strong); }

/* Hero */
.hero { padding: 48px 0 32px; }
.eyebrow {
  margin: 0 0 8px;
  font: 600 11px/1.2 var(--sans);
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--stone);
}
.hero h1 {
  font: 400 clamp(2rem, 4.4vw, 3.2rem)/1.08 var(--serif);
  letter-spacing: -0.015em;
  margin: 0 0 12px;
}
.hero-sub {
  margin: 0 0 22px;
  color: var(--muted);
  font-size: 14.5px;
  max-width: 68ch;
}
.counts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 1px;
  background: var(--hairline);
  border: 1px solid var(--hairline);
  border-radius: 16px;
  overflow: hidden;
}
.count { background: var(--surface-1); padding: 16px 18px; }
.count b { display: block; font: 400 28px/1.1 var(--serif); color: var(--gold); }
.count span { color: var(--muted); font-size: 12.5px; }

/* Sections */
.section {
  padding-top: 40px;
  margin-top: 32px;
  border-top: 1px solid var(--hairline);
  scroll-margin-top: 108px;
}
h2.sec-title {
  font: 400 clamp(1.35rem, 2.4vw, 1.8rem)/1.15 var(--serif);
  margin: 4px 0 14px;
}
#assessment {
  background: var(--surface-1);
  border: 1px solid var(--hairline);
  border-radius: 18px;
  padding: 20px 24px;
  scroll-margin-top: 108px;
}
#assessment h2 { font: 400 1.4rem/1.2 var(--serif); margin: 0 0 10px; }
#assessment h3 { font: 600 14.5px/1.3 var(--sans); margin: 16px 0 6px; color: var(--gold); }
#assessment p, #assessment li { color: var(--muted); font-size: 14px; }
#assessment p strong, #assessment li strong { color: var(--ink); }
#assessment code, .callout code {
  font-family: var(--mono);
  font-size: 12px;
  background: var(--surface-2);
  border: 1px solid var(--hairline-inner);
  border-radius: 5px;
  padding: 1px 5px;
  color: var(--ink);
}

/* Filters */
.filters {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 22px 0 18px;
  background: var(--surface-1);
  border: 1px solid var(--hairline);
  border-radius: 16px;
  padding: 14px 16px;
}
.filter { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.filter-label {
  width: 88px;
  color: var(--stone);
  font: 600 11px/1 var(--sans);
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.filter button, #show-all {
  font: 500 12px/1 var(--sans);
  color: var(--muted);
  background: var(--surface-2);
  border: 1px solid var(--hairline);
  border-radius: 999px;
  padding: 6px 11px;
  cursor: pointer;
}
.filter button:hover, #show-all:hover { color: var(--ink); border-color: var(--hairline-strong); }
.filter button[aria-pressed="true"] { background: var(--ink); color: #050505; border-color: var(--ink); font-weight: 600; }
button:focus-visible, .node:focus-visible, .edge:focus-visible, select:focus-visible, textarea:focus-visible {
  outline: 2px solid var(--gold);
  outline-offset: 2px;
}
.n { opacity: 0.7; font-size: 11px; margin-left: 2px; }

/* Navigation graph */
.graph-wrap {
  overflow-x: auto;
  background: var(--surface-1);
  border: 1px solid var(--hairline);
  border-radius: 18px;
  padding: 8px;
}
#graph { display: block; font-family: var(--sans); }
.node, .edge { cursor: pointer; }
.node rect { fill: var(--surface-2); stroke: var(--hairline-strong); stroke-width: 1.2; }
.node:hover rect { stroke: var(--gold); }
.node.is-selected rect { stroke: var(--gold); stroke-width: 2; fill: #1d1a14; }
.node.is-dimmed { opacity: 0.32; }
.route { fill: var(--ink); font-size: 12.5px; font-weight: 500; }
.meta, .edge-label, .empty-graph { fill: var(--muted); font-size: 10.5px; }
.edge .line { fill: none; stroke: #5a574e; stroke-width: 1.4; marker-end: url(#arrow); }
.edge .hit { fill: none; stroke: transparent; stroke-width: 16; }
.edge.is-selected .line { stroke: var(--gold); stroke-width: 2.2; }
#arrow path { fill: #7a766c; }

.screen-bar { display: flex; justify-content: space-between; gap: 12px; align-items: center; margin: 28px 0 14px; }
#screen-title { margin: 0; font: 400 1.4rem/1.2 var(--serif); }
#empty { color: var(--muted); padding: 24px 0; }

/* Comparison cards */
#findings { display: grid; gap: 28px; }
.compare-card {
  background: var(--surface-1);
  border: 1px solid var(--hairline);
  border-radius: 22px;
  padding: 26px;
  display: flex;
  flex-direction: column;
  gap: 20px;
  scroll-margin-top: 112px;
  transition: border-color 160ms;
}
.compare-card[data-decision="accept"] { border-color: var(--sage-border); }
.compare-card[data-decision="file issue"] { border-color: var(--blue-border); }
.compare-card[data-decision="reject"] { border-color: var(--clay-border); }
.compare-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.compare-title-block { display: grid; gap: 5px; max-width: 72ch; }
.compare-num {
  font: 600 11px/1 var(--sans);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--stone);
}
.compare-title-block h3 {
  font: 400 clamp(1.3rem, 2.3vw, 1.75rem)/1.18 var(--serif);
  margin: 0;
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
  letter-spacing: 0.05em;
  text-transform: uppercase;
  border: 1px solid var(--hairline);
  background: var(--surface-2);
  color: var(--muted);
}
.pill.tactical { color: var(--sage); border-color: var(--sage-border); background: var(--sage-bg); }
.pill.radical { color: var(--gold); border-color: var(--gold-border); background: var(--gold-bg); }
.pill.verdict.accept, .pill.verdict.accept-modified { color: var(--sage); border-color: var(--sage-border); background: var(--sage-bg); }
.pill.verdict.reject { color: var(--clay); border-color: var(--clay-border); background: var(--clay-bg); }
.pill.verdict.defer-human, .pill.verdict.needs-evidence { color: var(--amber); border-color: var(--amber-border); background: var(--amber-bg); }

/* Side-by-side & slider stage */
.views { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; align-items: start; }
.views.has-counter { grid-template-columns: minmax(0, 1fr) minmax(220px, 290px); }
.compare {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 20px;
  align-items: start;
}
.pane { margin: 0; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.col-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 20px; }
.col-label {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font: 600 11px/1 var(--sans);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--stone);
}
.col-label .dot { width: 7px; height: 7px; border-radius: 50%; background: #666; }
.col-label.after { color: var(--gold); }
.col-label.after .dot { background: var(--gold); }
.open-link {
  font: 500 11.5px/1 var(--sans);
  color: var(--gold);
  text-decoration: none;
  border: 1px solid var(--gold-border);
  border-radius: 999px;
  padding: 4px 9px;
}
.open-link:hover { background: var(--gold-bg); }

.frame-shell {
  border-radius: 18px;
  overflow: hidden;
  border: 1px solid var(--hairline-strong);
  background: #000;
  box-shadow: 0 18px 46px rgba(0, 0, 0, 0.52);
  min-height: 240px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.frame-shell.after-shell { border-color: var(--gold-border); }
.frame-shell.is-empty {
  background: var(--surface-2);
  border-style: dashed;
  box-shadow: none;
  padding: 28px 20px;
  text-align: center;
}
.frame-shell.is-mockup { background: #0a0a0a; height: 640px; display: block; }
.mockup-frame { width: 100%; height: 100%; border: 0; display: block; background: #fff; }
.shot { width: 100%; max-height: 680px; object-fit: contain; object-position: top center; cursor: zoom-in; }
.missing { margin: 0; color: var(--stone); font-size: 13px; max-width: 34ch; }

/* Slider mode for tactical before/after pairs */
.compare.has-slider[data-mode="side"] .before-clip,
.compare.has-slider[data-mode="side"] .after-wrap { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.compare.has-slider[data-mode="side"] .slider,
.compare.has-slider[data-mode="side"] .handles { display: none; }

.compare.has-slider[data-mode="slider"] {
  display: block;
  position: relative;
  max-width: 440px;
  margin: 0 auto;
  width: 100%;
  aspect-ratio: 390 / 700;
  border-radius: 18px;
  overflow: hidden;
  border: 1px solid var(--gold-border);
  background: #000;
  container-type: size;
}
.compare.has-slider[data-mode="slider"] .side-only { display: none; }
.compare.has-slider[data-mode="slider"] .frame-shell { border: 0; border-radius: 0; box-shadow: none; height: 100%; min-height: 0; }
.compare.has-slider[data-mode="slider"] .after-wrap { position: absolute; inset: 0; }
.compare.has-slider[data-mode="slider"] .before-clip {
  position: absolute; top: 0; left: 0; bottom: 0;
  width: var(--pos, 50%);
  overflow: hidden;
  border-right: 2px solid var(--gold);
  z-index: 2;
}
.compare.has-slider[data-mode="slider"] .before-clip .shot { width: 100cqi; height: 100cqb; max-width: none; max-height: none; object-fit: contain; }
.compare.has-slider[data-mode="slider"] .after-wrap .shot { width: 100%; height: 100%; max-height: none; object-fit: contain; }
.handles {
  position: absolute; left: 12px; right: 12px; top: 10px;
  display: flex; justify-content: space-between;
  z-index: 3; font: 600 10.5px/1 var(--sans); letter-spacing: 0.08em; text-transform: uppercase;
  color: var(--ink); text-shadow: 0 1px 4px rgba(0,0,0,0.9);
  pointer-events: none;
}
.handles span:last-child { color: var(--gold); }
.slider {
  position: absolute; left: 14px; right: 14px; bottom: 14px;
  width: calc(100% - 28px); z-index: 4; margin: 0;
  accent-color: var(--gold); cursor: ew-resize;
}

/* Counter-case aside */
.counter {
  background: var(--clay-bg);
  border: 1px solid var(--clay-border);
  border-radius: 16px;
  padding: 14px;
  display: grid;
  gap: 10px;
}
.counter h4 { margin: 0; font: 600 12px/1 var(--sans); letter-spacing: 0.08em; text-transform: uppercase; color: var(--clay); }
.counter .position { margin: 0; font: 600 12px/1 var(--sans); color: var(--ink); text-transform: capitalize; }
.counter .argument { margin: 0; font-size: 13px; color: var(--muted); }
.counter figcaption { font-size: 11px; color: var(--stone); margin-bottom: 4px; }
.counter .shot { border-radius: 10px; border: 1px solid var(--hairline); }

/* Callouts */
.callouts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}
.callout {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  background: var(--surface-2);
  border: 1px solid var(--hairline);
  border-radius: 14px;
  padding: 13px 15px;
}
.callout-num {
  flex: 0 0 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--gold-bg);
  border: 1px solid var(--gold-border);
  color: var(--gold);
  font: 700 11px/1 var(--sans);
  display: grid;
  place-items: center;
  margin-top: 2px;
}
.callout b { display: block; font: 600 12.5px/1.3 var(--sans); color: var(--ink); margin-bottom: 4px; }
.callout p { margin: 0; font-size: 13px; line-height: 1.5; color: var(--muted); }
.trace-details {
  background: var(--surface-2);
  border: 1px solid var(--hairline);
  border-radius: 14px;
  padding: 11px 15px;
}
.trace-details summary {
  cursor: pointer;
  font: 600 11.5px/1 var(--sans);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--gold);
}
.trace-list { margin: 10px 0 0; padding-left: 18px; display: grid; gap: 5px; font-size: 13px; color: var(--muted); }
.trace-list code, .trace-caveat code {
  font-family: var(--mono); font-size: 12px; background: var(--surface-3);
  border: 1px solid var(--hairline-inner); border-radius: 4px; padding: 1px 4px; color: var(--ink);
}
.trace-caveat { margin: 8px 0 0; font-size: 12.5px; font-style: italic; color: var(--stone); }

/* Per-change decision & comment bar */
.feedback-bar {
  display: grid;
  grid-template-columns: 200px minmax(0, 1fr);
  gap: 14px;
  align-items: start;
  padding-top: 16px;
  border-top: 1px solid var(--hairline-inner);
}
.feedback-dec, .feedback-note { display: flex; flex-direction: column; gap: 6px; }
.feedback-dec > span, .feedback-note > span {
  font: 600 11px/1 var(--sans);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--stone);
}
.feedback-note small { text-transform: none; letter-spacing: 0; font-weight: 400; }
.decision-select {
  width: 100%;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--hairline-strong);
  background: var(--surface-2);
  color: var(--ink);
  font: 600 13px/1.2 var(--sans);
  cursor: pointer;
}
.compare-card[data-decision="accept"] .decision-select { border-color: var(--sage-border); background: var(--sage-bg); color: var(--sage); }
.compare-card[data-decision="file issue"] .decision-select { border-color: var(--blue-border); background: var(--blue-bg); color: var(--blue); }
.compare-card[data-decision="reject"] .decision-select { border-color: var(--clay-border); background: var(--clay-bg); color: var(--clay); }
.change-comment {
  width: 100%;
  min-height: 44px;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--hairline-strong);
  background: var(--surface-2);
  color: var(--ink);
  font: 400 13.5px/1.45 var(--sans);
  resize: vertical;
}
.change-comment::placeholder { color: #6e6e6e; }

footer {
  margin-top: 48px;
  padding-top: 18px;
  border-top: 1px solid var(--hairline);
  color: var(--stone);
  font-size: 12.5px;
}

/* Toast & modals */
.toast {
  position: fixed; bottom: 24px; right: 24px; z-index: 90;
  background: var(--gold); color: #050505;
  font: 600 13px/1 var(--sans);
  padding: 11px 16px; border-radius: 999px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
}
.modal-bg {
  position: fixed; inset: 0; z-index: 100;
  background: rgba(0, 0, 0, 0.8);
  display: grid; place-items: center; padding: 24px;
}
.modal-card {
  background: var(--surface-1);
  border: 1px solid var(--hairline-strong);
  border-radius: 18px;
  padding: 18px;
  width: min(680px, 94vw);
  max-height: 90vh;
  display: flex; flex-direction: column; gap: 12px;
}
.modal-card.wide { width: min(1080px, 94vw); }
.modal-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; font: 600 13px/1 var(--sans); }
.modal-head button {
  background: var(--surface-2); color: var(--ink); border: 1px solid var(--hairline-strong);
  border-radius: 999px; padding: 6px 12px; cursor: pointer; font-size: 12px;
}
#copy-text {
  width: 100%; height: 320px; background: var(--bg); color: var(--ink);
  border: 1px solid var(--hairline); border-radius: 10px; padding: 12px;
  font: 12.5px/1.5 var(--mono); resize: vertical;
}
#lb-img { max-height: 78vh; max-width: 100%; object-fit: contain; margin: 0 auto; border-radius: 12px; }

@media (max-width: 920px) {
  .views.has-counter { grid-template-columns: 1fr; }
  .compare { grid-template-columns: 1fr; }
}
@media (max-width: 680px) {
  .wrap, .topbar-inner, .section-nav-inner { padding-left: 14px; padding-right: 14px; }
  .compare-card { padding: 18px 14px; border-radius: 16px; }
  .feedback-bar { grid-template-columns: 1fr; }
  .filter-label { width: 100%; }
}
`;

/** One self-contained HTML document. */
export function renderDesignReviewHtml(model) {
  if (!model?.graph || !model?.filters || !Array.isArray(model.findings)) {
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
    ...(model.graph.empty ? [] : ['<a class="sec-pill" href="#graph-section">Navigation graph</a>']),
    ...model.findings.map((item, idx) => (
      `<a class="sec-pill" href="#${escapeHtml(item.id)}">${idx + 1} · ${escapeHtml(shortLabel(item.title, 34))}</a>`
    )),
  ].join('\n      ');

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
      <p class="eyebrow">PTAL · Design Review · Before &amp; After Preview</p>
      <h1>${escapeHtml(pageTitle)}</h1>
      <p class="hero-sub">Compare each current screen beside the suggested change. Pick a decision, add an optional comment, and click <strong>Copy feedback</strong> to paste your response back to the model.</p>
      <div class="counts">
        <div class="count"><b>${counts.findings || 0}</b><span>Changes</span></div>
        <div class="count"><b>${counts.tactical || 0}</b><span>Tactical</span></div>
        <div class="count"><b>${counts.radical || 0}</b><span>Radical</span></div>
        <div class="count"><b>${counts.screens || 0}</b><span>Screens</span></div>
        <div class="count"><b>${counts.flows || 0}</b><span>Flows</span></div>
        <div class="count"><b>${counts.counterCases || 0}</b><span>Counter-cases</span></div>
      </div>
    </section>

    <section id="assessment">${model.assessmentHtml || ''}</section>

    <section class="section" id="graph-section"${model.graph.empty ? ' hidden' : ''}>
      <p class="eyebrow">Navigation</p>
      <h2 class="sec-title">Navigation graph</h2>
      <div class="graph-wrap">${graphSvg(model.graph)}</div>
    </section>

    <div class="filters" role="toolbar" aria-label="Filters">
      <div class="filter" data-filter-group="tier"><span class="filter-label">Tier</span>${filterButtons('tier', model.filters.tiers)}</div>
      <div class="filter" data-filter-group="dimension"><span class="filter-label">Dimension</span>${filterButtons('dimension', model.filters.dimensions)}</div>
      <div class="filter" data-filter-group="verdict"><span class="filter-label">Verdict</span>${filterButtons('verdict', model.filters.verdicts)}</div>
    </div>

    <div class="screen-bar">
      <h2 id="screen-title">All screens</h2>
      <button type="button" id="show-all" hidden>Show all screens</button>
    </div>
    <p id="empty" hidden>No findings match these filters.</p>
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
