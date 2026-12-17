/**
 * Interactive design review page.
 *
 * `autoqa design-review --html` reads the findings already on disk and writes
 * `design-review-shots/design-review.html`. The structural pass and the
 * captures check do not write this file.
 *
 * The page opens offline from the run directory: CSS and script are inline,
 * and screenshots are relative files. The assessment sits at the top. The
 * navigation graph is clickable. A tactical finding shows a before/after
 * slider (or side by side). A radical finding shows the current screen beside
 * the rendered mockup. Advocate counter-case screenshots — regressions and
 * the advocate's or the ledger's image evidence — sit next to those views.
 * Filters cover tier, dimension, and verdict.
 */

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
import { VERDICTS } from './workflow.mjs';

export const DESIGN_REVIEW_HTML_FILENAME = 'design-review.html';

const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
const NODE_W = 168;
const NODE_H = 64;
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

function advocateCase(candidate, ledgerEntry) {
  const fromCandidate = candidate?.advocate;
  const position = textOrNull(fromCandidate?.position) || textOrNull(ledgerEntry?.advocate_position);
  const argument = textOrNull(fromCandidate?.argument) || textOrNull(ledgerEntry?.rationale);
  const evidence = [];
  if (Array.isArray(fromCandidate?.evidence)) evidence.push(...fromCandidate.evidence);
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
    if (typeof file !== 'string') return;
    const trimmed = file.trim();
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
  graph,
  doc,
  assessment = '',
  candidates = [],
  ledger = [],
  runDir,
  htmlDir,
} = {}) {
  if (!runDir || !htmlDir) throw new Error('design review html requires a run directory');
  assertDesignFindings(doc, graph);
  const scope = { runDir, htmlDir };
  const findings = Array.isArray(doc.findings) ? doc.findings : [];
  const assigned = assignCandidates(findings, Array.isArray(candidates) ? candidates : [], graph);
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const labels = labelsFor(nodes);
  const layout = layoutGraph(graph);
  const byNode = nodeById(graph);

  const items = findings.map((finding, index) => {
    const candidate = assigned.get(index) || null;
    const ledgerEntry = latestLedger(finding, candidate, Array.isArray(ledger) ? ledger : [], graph);
    const advocate = advocateCase(candidate, ledgerEntry);
    const reopened = ledgerEntry?.action === 'reopen';
    let verdict = !reopened && ledgerEntry ? ledgerEntry.verdict : null;
    let verdictSource = verdict ? 'ledger' : null;
    if (reopened) {
      verdict = 'undecided';
      verdictSource = 'reopened';
    } else if (!verdict && VERDICTS.includes(finding.defaultVerdict)) {
      verdict = finding.defaultVerdict;
      verdictSource = 'default';
    }
    if (!verdict) {
      verdict = 'undecided';
      verdictSource = 'none';
    }
    const hrefs = counterFiles(finding, advocate)
      .map((file) => ({ file, href: reviewImageHref(file, scope) }))
      .filter((item) => item.href);
    const linked = endpointIds(finding, graph);
    const firstNode = [...(finding.nodes || []), ...linked][0];
    const currentHref = nodeImage(byNode.get(firstNode), scope);
    const showCounter = hrefs.length > 0 || Boolean(advocate.argument && advocate.position && advocate.position !== 'concede');
    return {
      id: finding.id,
      tier: finding.tier,
      dimension: finding.dimension || 'unset',
      lens: finding.lens,
      direction: finding.direction,
      title: finding.title,
      proposal: finding.proposal,
      rationale: textOrNull(finding.rationale),
      risk: textOrNull(finding.risk),
      verdict,
      verdictSource,
      decisionId: textOrNull(ledgerEntry?.id),
      decidedBy: textOrNull(ledgerEntry?.decided_by),
      reopened,
      nodes: [...linked],
      edges: Array.isArray(finding.edges) ? [...finding.edges] : [],
      beforeHref: reviewImageHref(finding.before, scope),
      afterHref: reviewImageHref(finding.after, scope),
      mockupHref: reviewImageHref(finding.mockup, scope),
      currentHref,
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
  for (const edge of Array.isArray(graph.edges) ? graph.edges : []) {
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
    assessmentHtml: assessment && String(assessment).trim()
      ? renderMarkdown(assessment)
      : '<p>No assessment.</p>',
    counts: {
      screens: nodes.length,
      flows: Array.isArray(graph.edges) ? graph.edges.length : 0,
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

function shotFigure(className, caption, href, alt) {
  if (!href) {
    return `<figure class="pane ${className}"><figcaption>${escapeHtml(caption)}</figcaption><p class="missing">No ${escapeHtml(caption.toLowerCase())} screenshot yet.</p></figure>`;
  }
  return `<figure class="pane ${className}"><figcaption>${escapeHtml(caption)}</figcaption><img class="shot ${className}" alt="${escapeHtml(alt)}" src="${escapeHtml(href)}"></figure>`;
}

function tacticalCompare(item) {
  const ready = item.beforeHref && item.afterHref;
  if (!ready) {
    return `<div class="compare" data-mode="slider">${shotFigure('before', 'Before', item.beforeHref, `Before: ${item.title}`)}${shotFigure('after', 'After', item.afterHref, `After: ${item.title}`)}</div>`;
  }
  return `<div class="compare" data-mode="slider" style="--pos: 50%">
    <img class="shot after" alt="${escapeHtml(`After: ${item.title}`)}" src="${escapeHtml(item.afterHref)}">
    <div class="before-clip"><img class="shot before" alt="${escapeHtml(`Before: ${item.title}`)}" src="${escapeHtml(item.beforeHref)}"></div>
    <div class="handles" aria-hidden="true"><span>Before</span><span>After</span></div>
    <input class="slider" type="range" min="0" max="100" value="50" aria-label="${escapeHtml(`Before and after slider for ${item.title}`)}">
  </div>`;
}

function radicalCompare(item) {
  return `<div class="compare radical" data-mode="side">${shotFigure('current', 'Current', item.currentHref, `Current screen: ${item.title}`)}${shotFigure('mockup', 'Mockup', item.mockupHref, `Radical mockup: ${item.title}`)}</div>`;
}

function counterColumn(item) {
  if (!item.showCounter) return '';
  const shots = item.counter.map((shot) => (
    `<figure class="pane counter-shot"><figcaption>Counter-case</figcaption><img class="shot counter-shot" alt="${escapeHtml(`Counter-case: ${item.title}`)}" src="${escapeHtml(shot.href)}"></figure>`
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
  if (item.verdictSource === 'default') {
    return '<p class="verdict-note">Taste-only default. The ledger has no line yet.</p>';
  }
  return '<p class="verdict-note">No verdict yet.</p>';
}

function findingArticle(item) {
  const compare = item.tier === 'radical' ? radicalCompare(item) : tacticalCompare(item);
  const rationale = item.rationale ? `<p class="rationale">${escapeHtml(item.rationale)}</p>` : '';
  const risk = item.risk ? `<p class="risk">Risk: ${escapeHtml(item.risk)}</p>` : '';
  const conceded = item.conceded ? '<p class="advocate-note">Advocate conceded.</p>' : '';
  const dimension = item.dimension === 'unset' ? '' : pill('dimension', item.dimension);
  return `<article class="finding" id="${escapeHtml(item.id)}" data-tier="${escapeHtml(item.tier)}" data-dimension="${escapeHtml(item.dimension)}" data-verdict="${escapeHtml(item.verdict)}" data-verdict-source="${escapeHtml(item.verdictSource)}" data-nodes="${escapeHtml(JSON.stringify(item.nodes))}" data-edges="${escapeHtml(JSON.stringify(item.edges))}">
    <header class="finding-head">
      <p class="pills">${pill(item.tier, item.tier)}${dimension}${pill('lens', item.lens)}${pill('direction', item.direction)}${pill(`verdict ${item.verdict}`, item.verdict)}</p>
      <h3>${escapeHtml(item.title)}</h3>
    </header>
    <p class="proposal">${escapeHtml(item.proposal)}</p>
    ${rationale}
    ${risk}
    ${verdictNote(item)}
    ${conceded}
    <div class="views">${compare}${counterColumn(item)}</div>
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

const CLIENT_SCRIPT = `
(function () {
  var state = { tier: 'all', dimension: 'all', verdict: 'all', node: null, edge: null, compare: 'slider' };
  var findings = Array.prototype.slice.call(document.querySelectorAll('.finding'));
  var nodes = Array.prototype.slice.call(document.querySelectorAll('.node'));
  var edges = Array.prototype.slice.call(document.querySelectorAll('.edge'));
  var title = document.getElementById('screen-title');
  var empty = document.getElementById('empty');
  var showAll = document.getElementById('show-all');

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
      button.setAttribute('aria-pressed', state.compare === button.getAttribute('data-compare') ? 'true' : 'false');
    });
    Array.prototype.forEach.call(document.querySelectorAll('.compare:not(.radical)'), function (box) {
      if (box.querySelector('.slider')) box.setAttribute('data-mode', state.compare);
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

  apply();
})();
`;

const PAGE_STYLE = `
:root {
  color-scheme: light;
  --paper: #f3efe6;
  --ink: #1c1915;
  --muted: #5c564c;
  --line: #e2d9cc;
  --card: #fffdf8;
  --accept: #1f6b4a;
  --accept-bg: #e5f4ec;
  --reject: #9a3412;
  --reject-bg: #fde8df;
  --defer: #854d0e;
  --defer-bg: #fbf3d5;
  --prior: #44403c;
  --prior-bg: #ece7df;
  --radical: #5b3d8a;
  --radical-bg: #efe7f7;
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--paper); color: var(--ink); }
body { font: 15px/1.45 "Segoe UI", Helvetica, Arial, sans-serif; padding: 28px 32px 48px; }
header.page { display: flex; justify-content: space-between; gap: 24px; align-items: flex-start; }
.eyebrow { margin: 0 0 4px; font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
h1 { margin: 0; font-size: 28px; letter-spacing: -0.03em; }
h2 { margin: 28px 0 12px; font-size: 18px; }
h3 { margin: 8px 0; font-size: 18px; }
h4 { margin: 0 0 8px; font-size: 14px; }
.offline { border: 1px solid #c4b8a4; background: #fff; border-radius: 999px; padding: 6px 12px; font-size: 12px; color: var(--muted); white-space: nowrap; }
.counts { display: flex; gap: 8px; margin: 16px 0; flex-wrap: wrap; }
.count { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 8px 12px; min-width: 108px; }
.count b { display: block; font-size: 20px; letter-spacing: -0.03em; }
.count span { color: var(--muted); font-size: 12px; }
#assessment { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 8px 18px 4px; }
#assessment h1 { font-size: 22px; margin: 12px 0; }
#assessment h2 { margin: 16px 0 8px; font-size: 16px; }
#assessment p, #assessment li { color: var(--ink); }
#assessment code, .proposal code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
.filters { display: flex; flex-direction: column; gap: 10px; margin: 18px 0; }
.filter { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.filter-label { width: 92px; color: var(--muted); font-size: 12px; letter-spacing: 0.04em; text-transform: uppercase; }
button { font: inherit; color: var(--ink); background: var(--card); border: 1px solid var(--line); border-radius: 999px; padding: 4px 10px; cursor: pointer; }
button[aria-pressed="true"] { background: var(--ink); color: var(--paper); border-color: var(--ink); }
button:focus-visible, .node:focus-visible, .edge:focus-visible { outline: 2px solid var(--accept); outline-offset: 2px; }
.n { color: inherit; opacity: 0.7; font-size: 12px; }
.graph-wrap { overflow-x: auto; background: var(--card); border: 1px solid var(--line); border-radius: 14px; }
#graph { display: block; font-family: "Segoe UI", Helvetica, Arial, sans-serif; }
.node, .edge { cursor: pointer; }
.node rect { fill: var(--card); stroke: #c4b8a4; stroke-width: 1.5; }
.node.is-selected rect { stroke: var(--accept); stroke-width: 2.5; }
.node.is-dimmed { opacity: 0.38; }
.route { fill: var(--ink); font-size: 13px; }
.meta, .edge-label, .empty-graph { fill: var(--muted); font-size: 11px; }
.edge .line { fill: none; stroke: #8a8175; stroke-width: 1.5; marker-end: url(#arrow); }
.edge .hit { fill: none; stroke: transparent; stroke-width: 16; }
.edge.is-selected .line { stroke: var(--accept); stroke-width: 2.2; }
#arrow path { fill: #8a8175; }
.screen-bar { display: flex; justify-content: space-between; gap: 12px; align-items: center; }
#show-all[hidden], #empty[hidden], .finding[hidden] { display: none !important; }
#empty { color: var(--muted); }
.finding { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 16px 18px 18px; margin: 0 0 14px; }
.pills { margin: 0; display: flex; flex-wrap: wrap; gap: 6px; }
.pill { display: inline-block; border-radius: 999px; padding: 2px 8px; font-size: 12px; font-weight: 650; background: var(--prior-bg); color: var(--prior); }
.pill.tactical, .pill.verdict.accept, .pill.verdict.accept-modified { background: var(--accept-bg); color: var(--accept); }
.pill.radical { background: var(--radical-bg); color: var(--radical); }
.pill.verdict.reject { background: var(--reject-bg); color: var(--reject); }
.pill.verdict.defer-human, .pill.verdict.needs-evidence { background: var(--defer-bg); color: var(--defer); }
.proposal, .rationale, .risk, .verdict-note, .advocate-note, .argument, .position { margin: 8px 0 0; }
.verdict-note, .risk, .position { color: var(--muted); font-size: 13px; }
.views { display: grid; grid-template-columns: minmax(240px, 380px) minmax(180px, 280px); gap: 16px; align-items: start; margin-top: 14px; }
.views:not(:has(.counter)) { grid-template-columns: minmax(240px, 420px); }
.compare { position: relative; width: 100%; background: #16130f; border-radius: 12px; overflow: hidden; container-type: size; }
.compare:not(.radical) { aspect-ratio: 390 / 700; }
.compare.radical, .compare:not(.radical)[data-mode="side"] {
  display: grid; grid-template-columns: 1fr 1fr; gap: 8px; background: transparent; overflow: visible; aspect-ratio: auto; container-type: normal;
}
.compare .shot { width: 100%; height: 100%; object-fit: contain; background: #16130f; }
.compare:not(.radical) .before, .compare:not(.radical) .after { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
.compare:not(.radical) .before-clip { position: absolute; top: 0; left: 0; bottom: 0; width: var(--pos, 50%); overflow: hidden; border-right: 2px solid #fffdf8; z-index: 1; }
.compare:not(.radical) .before-clip .before { width: 100cqi; height: 100cqb; max-width: none; }
.compare:not(.radical)[data-mode="side"] .before,
.compare:not(.radical)[data-mode="side"] .after,
.compare:not(.radical)[data-mode="side"] .before-clip { position: static; width: auto; height: auto; overflow: visible; border-right: 0; z-index: auto; }
.compare:not(.radical)[data-mode="side"] .before-clip { order: 1; }
.compare:not(.radical)[data-mode="side"] .after { order: 2; }
.compare:not(.radical)[data-mode="side"] .shot { position: static; aspect-ratio: 390 / 700; border-radius: 12px; }
.compare:not(.radical)[data-mode="side"] .slider, .compare:not(.radical)[data-mode="side"] .handles { display: none; }
.handles { position: absolute; left: 10px; right: 10px; top: 8px; display: flex; justify-content: space-between; z-index: 2; color: #fffdf8; font-size: 11px; text-shadow: 0 1px 2px #16130f; }
.slider { position: absolute; left: 12px; right: 12px; bottom: 12px; width: calc(100% - 24px); z-index: 2; margin: 0; }
.pane figcaption, .counter figcaption { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
.missing { margin: 0; color: var(--muted); font-size: 13px; background: var(--prior-bg); border-radius: 12px; padding: 18px 12px; }
.counter { background: var(--reject-bg); border-radius: 12px; padding: 12px; }
.counter .shot { width: 100%; border-radius: 8px; background: #16130f; }
.counter figure { margin: 0 0 8px; }
footer { margin-top: 18px; color: var(--muted); font-size: 12px; }
@media (max-width: 720px) {
  body { padding: 18px 14px 32px; }
  .views { grid-template-columns: 1fr; }
  .filter-label { width: 100%; }
}
`;

/** One self-contained HTML document. Screenshot URLs are relative. */
export function renderDesignReviewHtml(model) {
  if (!model?.graph || !model?.filters || !Array.isArray(model.findings)) {
    throw new Error('design review html requires a review model');
  }
  const counts = model.counts || {};
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Design review</title>
  <style>${PAGE_STYLE}</style>
</head>
<body>
  <header class="page">
    <div>
      <p class="eyebrow">AutoQA · design review</p>
      <h1>design-review.html</h1>
    </div>
    <div class="offline">Opens offline · screenshots beside this file</div>
  </header>
  <div class="counts">
    <div class="count"><b>${counts.screens || 0}</b><span>Screens</span></div>
    <div class="count"><b>${counts.flows || 0}</b><span>Flows</span></div>
    <div class="count"><b>${counts.tactical || 0}</b><span>Tactical</span></div>
    <div class="count"><b>${counts.radical || 0}</b><span>Radical</span></div>
    <div class="count"><b>${counts.counterCases || 0}</b><span>Counter-cases</span></div>
  </div>
  <section id="assessment">${model.assessmentHtml || ''}</section>
  <div class="filters" role="toolbar" aria-label="Filters">
    <div class="filter" data-filter-group="tier"><span class="filter-label">Tier</span>${filterButtons('tier', model.filters.tiers)}</div>
    <div class="filter" data-filter-group="dimension"><span class="filter-label">Dimension</span>${filterButtons('dimension', model.filters.dimensions)}</div>
    <div class="filter" data-filter-group="verdict"><span class="filter-label">Verdict</span>${filterButtons('verdict', model.filters.verdicts)}</div>
    <div class="filter" data-filter-group="compare"><span class="filter-label">Compare</span><button type="button" data-compare="slider" aria-pressed="true">Slider</button><button type="button" data-compare="side" aria-pressed="false">Side by side</button></div>
  </div>
  <h2>Navigation graph</h2>
  <div class="graph-wrap">${graphSvg(model.graph)}</div>
  <div class="screen-bar">
    <h2 id="screen-title">All screens</h2>
    <button type="button" id="show-all" hidden>Show all screens</button>
  </div>
  <p id="empty" hidden>No findings match these filters.</p>
  <div id="findings">${model.findings.map(findingArticle).join('\n')}</div>
  <footer>Open this file from the run directory. Tactical fixes compare before and after. Radical redesigns compare the current screen with the mockup. Counter-case screenshots are the advocate's evidence, including a fix shot on another viewport or screen. The ledger file is <code>.autoqa/decisions.jsonl</code>.</footer>
  <script>${CLIENT_SCRIPT}</script>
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
  findingsPath,
  ledgerPath = null,
  candidatesPath = null,
} = {}) {
  if (!runDir) throw new Error('design review html requires a run directory');
  if (!outputDir) throw new Error('design review html requires an output directory');
  const findingsFile = findingsPath || path.join(outputDir, DESIGN_FINDINGS_FILENAME);
  const graphFile = path.join(outputDir, NAV_GRAPH_FILENAME);
  if (!fs.existsSync(findingsFile)) throw new Error(`design findings not found: ${findingsFile}`);
  if (!fs.existsSync(graphFile)) {
    throw new Error(`navigation graph not found: ${graphFile}. Run autoqa graph first.`);
  }
  const doc = readDesignJson(findingsFile, 'design findings');
  const graph = readDesignJson(graphFile, 'navigation graph');
  graph.outputDir = outputDir;
  const assessmentFile = path.join(outputDir, DESIGN_ASSESSMENT_FILENAME);
  let assessment = '';
  if (fs.existsSync(assessmentFile)) {
    try {
      assessment = fs.readFileSync(assessmentFile, 'utf8');
    } catch {
      assessment = '';
    }
  }
  if (!assessment.trim()) assessment = renderDesignAssessment(doc);
  const model = buildDesignReviewModel({
    graph,
    doc,
    assessment,
    candidates: candidatesPath ? readJsonl(candidatesPath) : [],
    ledger: ledgerPath ? readJsonl(ledgerPath) : [],
    runDir,
    htmlDir: outputDir,
  });
  const html = renderDesignReviewHtml(model);
  fs.mkdirSync(outputDir, { recursive: true });
  const htmlPath = path.join(outputDir, DESIGN_REVIEW_HTML_FILENAME);
  fs.writeFileSync(htmlPath, html);
  return { htmlPath, html, model };
}
