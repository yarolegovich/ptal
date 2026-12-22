/**
 * Product Book & mind map compiler for a target repo.
 *
 * Compiles `.ptal/product-book.json` (authored by the LLM via `/ptal-mind-map`)
 * and `.ptal/decisions.jsonl` (the canonical append-only decision ledger) into:
 *   - `.ptal/product-map.json`    (structured graph + embedded book spec)
 *   - `.ptal/product-map.md`      (markdown outline)
 *   - `.ptal/product-summary.md`  (concise get-up-to-speed context)
 *   - `.ptal/product-map.html`    (self-contained offline editorial Product Book)
 *
 * On-demand only (`npx ptal mind-map`). Never runs automatically.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_CONFIG_FILE,
  DOCS_DIR,
  docsPath,
  resolveDocsDir,
} from './config.mjs';
import {
  STUDIO_DARK_TOKENS_CSS,
  STUDIO_LIGHT_TOKENS_CSS,
  buildThemeToggleJs,
} from './ui-shared.mjs';
import { escapeHtml, resolveContainedFile } from './utils.mjs';
import {
  currentDecisions,
  decisionHistory,
  decisionsFile,
  isFinalDecision,
  readDecisions,
} from './decisions.mjs';

export const PRODUCT_MAP_VERSION = 1;
export const PRODUCT_MAP_KIND = 'ptal.product-map';
export const NODE_TYPES = ['feature', 'screen', 'loop', 'mechanic', 'decision'];
export const EDGE_TYPES = ['depends-on', 'part-of', 'decided-by', 'affects'];
export const LOOP_KINDS = ['core', 'retention', 'multi-user'];

export const PRODUCT_MAP_FILES = {
  json: 'product-map.json',
  markdown: 'product-map.md',
  html: 'product-map.html',
  summary: 'product-summary.md',
  book: 'product-book.json',
};

const NODE_W = 204;
const NODE_H = 60;
const COL_W = 248;
const ROW_H = 82;
const PAD = 32;

const IMAGE_MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const PRODUCT_MAP_HELP = `ptal mind-map — compile the Product Book & mind map (on-demand only)

Usage:
  ptal mind-map [build] [--dir <path>] [--run-dir <path>] [--ledger <file>] [--book <file>]
  ptal mind-map summary [--dir <path>] [--run-dir <path>]

Reads .ptal/product-book.json (authored by /ptal-mind-map) and
.ptal/decisions.jsonl, and writes:
  .ptal/product-map.json
  .ptal/product-map.md
  .ptal/product-map.html
  .ptal/product-summary.md

Never runs automatically during QA or design reviews.
`;

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function slug(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'item';
}

function shotList(values) {
  const out = [];
  const seen = new Set();
  for (const item of values || []) {
    const clean = String(item || '').replace(/\\/g, '/').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function normalizeLoopKind(raw) {
  const value = String(raw || '').toLowerCase();
  if (value === 'retention' || value === 'free') return 'retention';
  if (value === 'multi-user' || value === 'peer') return 'multi-user';
  return 'core';
}

function publicNode(node) {
  const out = {
    id: node.id,
    type: node.type,
    title: node.title,
    summary: oneLine(node.summary || ''),
  };
  if (node.screen) out.screen = node.screen;
  if (node.loopKind) out.loopKind = node.loopKind;
  if (node.decisionId) out.decisionId = node.decisionId;
  if (node.verdict) out.verdict = node.verdict;
  if (node.final !== undefined) out.final = Boolean(node.final);
  if (node.screenshots?.length) out.screenshots = shotList(node.screenshots);
  return out;
}

function publicEdge(edge) {
  const out = { from: edge.from, to: edge.to, type: edge.type };
  if (edge.label) out.label = edge.label;
  return out;
}

export function buildProductMap({
  productName = 'product',
  book = null,
  decisions = [],
  questions = null,
  sources = {},
  warnings = [],
} = {}) {
  const safeBook = book && typeof book === 'object' ? book : null;
  const resolvedProduct = oneLine(safeBook?.product || productName) || 'product';
  const nodes = new Map();
  const edges = [];
  const edgeKeys = new Set();

  function putNode(node) {
    if (!node?.id || !NODE_TYPES.includes(node.type)) return null;
    if (!nodes.has(node.id)) {
      nodes.set(node.id, {
        id: node.id,
        type: node.type,
        title: oneLine(node.title || node.id),
        summary: oneLine(node.summary || ''),
        screen: node.screen || '',
        loopKind: node.loopKind || '',
        decisionId: node.decisionId || '',
        verdict: node.verdict || '',
        final: node.final,
        screenshots: shotList(node.screenshots),
      });
    }
    return nodes.get(node.id);
  }

  function addEdge(from, to, type, label = '') {
    if (!from || !to || from === to || !EDGE_TYPES.includes(type)) return;
    const key = `${from}|${type}|${to}|${label}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ from, to, type, ...(label ? { label } : {}) });
  }

  const rootNode = putNode({
    id: 'feature:product',
    type: 'feature',
    title: resolvedProduct,
    summary: oneLine(safeBook?.lede || safeBook?.headline || ''),
  });

  // 1. Features from explicit book.features (when non-empty) or conceptFlow columns
  const explicitFeatures = Array.isArray(safeBook?.features)
    ? safeBook.features.filter((item) => item && (typeof item === 'string' || typeof item === 'object'))
    : [];
  if (explicitFeatures.length > 0) {
    for (const item of explicitFeatures) {
      const title = typeof item === 'string' ? item : item?.title || item?.name;
      if (!title) continue;
      const node = putNode({
        id: `feature:${slug(title)}`,
        type: 'feature',
        title,
        summary: typeof item === 'object' ? item.summary || item.sub || '' : '',
      });
      if (node && node.id !== rootNode.id) addEdge(node.id, rootNode.id, 'part-of');
    }
  } else if (Array.isArray(safeBook?.conceptFlow?.columns)) {
    for (const col of safeBook.conceptFlow.columns) {
      if (!col || typeof col !== 'object') continue;
      const colHeading = oneLine(col.heading || col.title || col.name || '');
      for (const item of Array.isArray(col.nodes) ? col.nodes : []) {
        if (!item || (typeof item !== 'string' && typeof item !== 'object')) continue;
        const title = oneLine(typeof item === 'string' ? item : item.title || item.t || item.name || item.label || '');
        if (!title) continue;
        const sub = typeof item === 'object' ? oneLine(item.sub || item.s || item.detail || item.subtitle || '') : '';
        const node = putNode({
          id: `feature:${slug(title)}`,
          type: 'feature',
          title,
          summary: [colHeading, sub].filter(Boolean).join(' — '),
        });
        if (node && node.id !== rootNode.id) addEdge(node.id, rootNode.id, 'part-of');
      }
    }
  }

  // 2. Screens / surfaces from book.surfaces + book.firstRun
  const screenByRoute = new Map();
  const screenByTitle = new Map();
  let surfaceCounter = 0;
  for (const group of Array.isArray(safeBook?.surfaces) ? safeBook.surfaces : []) {
    if (!group || typeof group !== 'object') continue;
    for (const item of Array.isArray(group.items) ? group.items : []) {
      if (!item || typeof item !== 'object') continue;
      const route = oneLine(item.route || item.cmd || '');
      const title = oneLine(item.title || route || `Surface ${++surfaceCounter}`);
      const id = route ? `screen:${route}` : `screen:${slug(`${group.group || 'area'}-${title}`)}`;
      const node = putNode({
        id,
        type: 'screen',
        title,
        screen: route || `/${slug(title)}`,
        summary: oneLine(item.caption || group.subtitle || group.group || ''),
        screenshots: item.shot ? [item.shot] : [],
      });
      if (node) {
        addEdge(node.id, rootNode.id, 'part-of');
        if (route) screenByRoute.set(route.toLowerCase(), node.id);
        screenByTitle.set(title.toLowerCase(), node.id);
      }
    }
  }

  let prevFirstRunId = '';
  for (const item of Array.isArray(safeBook?.firstRun) ? safeBook.firstRun : []) {
    if (!item || typeof item !== 'object') continue;
    const route = oneLine(item.route || item.cmd || '');
    const title = oneLine(item.title || route);
    if (!title) continue;
    const existingId =
      (route && screenByRoute.get(route.toLowerCase())) ||
      screenByTitle.get(title.toLowerCase()) ||
      '';
    const node = existingId
      ? nodes.get(existingId)
      : putNode({
          id: route ? `screen:${route}` : `screen:first-run-${slug(title)}`,
          type: 'screen',
          title,
          screen: route || `/${slug(title)}`,
          summary: oneLine(item.caption || 'First-run step'),
          screenshots: item.shot ? [item.shot] : [],
        });
    if (node) {
      if (item.shot && !node.screenshots.includes(item.shot)) node.screenshots.push(item.shot);
      addEdge(node.id, rootNode.id, 'part-of');
      if (prevFirstRunId && prevFirstRunId !== node.id) {
        addEdge(prevFirstRunId, node.id, 'depends-on', 'first-run');
      }
      prevFirstRunId = node.id;
    }
  }

  // 3. Loops from book.loops
  for (const item of Array.isArray(safeBook?.loops) ? safeBook.loops : []) {
    if (!item || typeof item !== 'object') continue;
    const title = oneLine(item.name || item.title);
    if (!title) continue;
    const stepLabels = (Array.isArray(item.steps) ? item.steps : [])
      .filter((s) => s != null)
      .map((s) => (typeof s === 'string' ? s : s?.t || s?.text || ''))
      .filter(Boolean);
    const node = putNode({
      id: `loop:${slug(title)}`,
      type: 'loop',
      title,
      loopKind: normalizeLoopKind(item.loopKind || item.tier || item.plan),
      summary: oneLine(item.note || stepLabels.join(' -> ')),
    });
    if (node) addEdge(node.id, rootNode.id, 'part-of');
  }

  // 4. Mechanics from book.mechanics
  const mech = safeBook?.mechanics && typeof safeBook.mechanics === 'object' ? safeBook.mechanics : null;
  if (mech) {
    const mechItems = [
      ...(Array.isArray(mech.invariants?.items) ? mech.invariants.items : [])
        .filter((text) => text != null)
        .map((text) => ({ title: text, kind: mech.invariants?.title || 'Invariant' })),
      ...(Array.isArray(mech.neverDoes?.items) ? mech.neverDoes.items : [])
        .filter((text) => text != null)
        .map((text) => ({ title: text, kind: mech.neverDoes?.title || 'Guardrail' })),
      ...(Array.isArray(mech.limits) ? mech.limits : [])
        .filter((g) => g && typeof g === 'object')
        .map((g) => ({ title: `${g.value ?? ''} ${g.label ?? ''}`.trim(), kind: 'Limit' })),
    ];
    for (const entry of mechItems) {
      const title = oneLine(entry.title);
      if (!title) continue;
      const node = putNode({
        id: `mechanic:${slug(title).slice(0, 48)}`,
        type: 'mechanic',
        title,
        summary: entry.kind,
      });
      if (node) addEdge(node.id, rootNode.id, 'part-of');
    }
  }

  // 5. Decisions from .ptal/decisions.jsonl (keyed by D-xxxx ledger IDs)
  const current = currentDecisions(decisions);
  for (const entry of current) {
    const id = `decision:${entry.id}`;
    const fp = entry.fingerprint || {};
    const title = oneLine(fp.claim || entry.rationale || entry.id);
    const linesCount = decisionHistory(decisions, entry.id).length;
    const summaryParts = [
      `${entry.verdict}${entry.reason ? ` (${entry.reason})` : ''}`,
      oneLine(entry.rationale || ''),
      linesCount > 1 ? `History has ${linesCount} lines.` : '',
    ].filter(Boolean);
    const decNode = putNode({
      id,
      type: 'decision',
      title,
      decisionId: entry.id,
      verdict: entry.verdict,
      final: isFinalDecision(entry),
      summary: summaryParts.join(' — '),
      screenshots: Array.isArray(entry.evidence) ? entry.evidence : [],
    });
    if (!decNode) continue;

    const screenKey = oneLine(fp.screen || '').toLowerCase();
    const targetId = (screenKey && screenByRoute.get(screenKey)) || rootNode.id;
    addEdge(decNode.id, targetId, 'affects');
    addEdge(targetId, decNode.id, 'decided-by');
  }

  // 6. Optional explicit questions (book.questions or product-questions.json)
  const rawQuestions = Array.isArray(safeBook?.questions)
    ? safeBook.questions
    : Array.isArray(questions)
      ? questions
      : [];
  const normalizedQuestions = rawQuestions
    .filter((q) => q && typeof q.question === 'string' && typeof q.answer === 'string')
    .map((q, idx) => ({
      id: q.id || `Q-${String(idx + 1).padStart(2, '0')}`,
      question: oneLine(q.question),
      answer: oneLine(q.answer),
    }));

  const validEdges = edges.filter((e) => nodes.has(e.from) && nodes.has(e.to));

  return {
    version: PRODUCT_MAP_VERSION,
    kind: PRODUCT_MAP_KIND,
    product: resolvedProduct,
    generatedFrom: {
      book: sources.book || null,
      ledger: sources.ledger || null,
      questions: sources.questions || null,
    },
    book: safeBook,
    nodes: [...nodes.values()].map(publicNode),
    edges: validEdges.map(publicEdge),
    questions: normalizedQuestions,
    warnings: [...warnings],
  };
}

export function assertProductMap(map) {
  const issues = [];
  if (map?.kind !== PRODUCT_MAP_KIND) issues.push('kind must be ptal.product-map');
  if (map?.version !== PRODUCT_MAP_VERSION) issues.push(`version must be ${PRODUCT_MAP_VERSION}`);
  if (!Array.isArray(map?.nodes) || map.nodes.length === 0) issues.push('nodes must be a non-empty array');
  if (!Array.isArray(map?.edges)) issues.push('edges must be an array');
  const ids = new Set();
  for (const node of map?.nodes || []) {
    if (!node?.id) issues.push('every node needs an id');
    else if (ids.has(node.id)) issues.push(`duplicate node id: ${node.id}`);
    else ids.add(node.id);
    if (!NODE_TYPES.includes(node?.type)) issues.push(`invalid node type: ${node?.type}`);
  }
  for (const edge of map?.edges || []) {
    if (!EDGE_TYPES.includes(edge?.type)) issues.push(`invalid edge type: ${edge?.type}`);
    if (!ids.has(edge?.from) || !ids.has(edge?.to)) issues.push(`dangling edge: ${edge?.from} -> ${edge?.to}`);
    if (edge?.from === edge?.to) issues.push(`self edge not allowed: ${edge?.from}`);
  }
  if (issues.length) {
    throw new Error(`Invalid product map:\n- ${issues.join('\n- ')}`);
  }
  return map;
}

export function renderProductSummary(map) {
  const book = map.book && typeof map.book === 'object' ? map.book : null;
  const lines = [`# Product summary — ${map.product}`, ''];
  if (book?.headline) lines.push(`**${oneLine(book.headline)}**`, '');
  if (book?.lede) lines.push(oneLine(book.lede), '');
  if (!book) {
    lines.push('No `.ptal/product-book.json` authored yet. Run `/ptal-mind-map` in your coding agent to build the Product Book.', '');
  }

  const summaryStats = Array.isArray(book?.stats) ? book.stats.filter((s) => s && typeof s === 'object') : [];
  if (summaryStats.length) {
    lines.push('## At a glance', '');
    for (const s of summaryStats) lines.push(`- **${oneLine(s.value)}** — ${oneLine(s.label)}`);
    lines.push('');
  }

  const summarySurfaces = Array.isArray(book?.surfaces) ? book.surfaces.filter((grp) => grp && typeof grp === 'object') : [];
  if (summarySurfaces.length) {
    lines.push('## Surfaces', '');
    for (const grp of summarySurfaces) {
      const items = (Array.isArray(grp.items) ? grp.items : [])
        .filter((i) => i && typeof i === 'object')
        .map((i) => oneLine(i.title || i.route || i.cmd))
        .filter(Boolean);
      lines.push(`- **${oneLine(grp.group)}**: ${items.join(', ') || oneLine(grp.subtitle)}`);
    }
    lines.push('');
  }

  const summaryLoops = Array.isArray(book?.loops) ? book.loops.filter((l) => l && typeof l === 'object') : [];
  if (summaryLoops.length) {
    lines.push('## Loops', '');
    for (const l of summaryLoops) {
      lines.push(`- **${oneLine(l.name || l.title)}** (${oneLine(l.when || l.tier || 'core')}): ${oneLine(l.note)}`);
    }
    lines.push('');
  }

  const decisions = (map.nodes || []).filter((n) => n.type === 'decision');
  if (decisions.length) {
    lines.push('## Recorded decisions', '');
    for (const d of decisions) {
      lines.push(`- \`${d.decisionId}\` [${d.verdict}] ${d.title}${d.summary ? ` — ${d.summary}` : ''}`);
    }
    lines.push('');
  }

  if (Array.isArray(map.questions) && map.questions.length) {
    lines.push('## Questions', '');
    map.questions.forEach((q, idx) => {
      lines.push(`${idx + 1}. ${q.question}`);
      lines.push(`   ${q.answer}`, '');
    });
  }

  return `${lines.join('\n').trim()}\n`;
}

export function renderProductMapMarkdown(map) {
  const lines = [
    `# Product mind map — ${map.product}`,
    '',
    'Open `.ptal/product-map.html` offline to explore the full Product Book and interactive graph.',
    '',
  ];
  for (const type of NODE_TYPES) {
    const group = (map.nodes || []).filter((n) => n.type === type);
    if (!group.length) continue;
    lines.push(`## ${type[0].toUpperCase()}${type.slice(1)}s`, '');
    for (const node of group) {
      const prefix = node.decisionId ? `\`${node.decisionId}\` (${node.verdict}) ` : node.screen ? `\`${node.screen}\` ` : '';
      lines.push(`- ${prefix}**${node.title}**${node.summary ? ` — ${node.summary}` : ''}`);
    }
    lines.push('');
  }
  if (map.edges?.length) {
    lines.push('## Edges', '');
    for (const edge of map.edges) {
      lines.push(`- \`${edge.from}\` —${edge.type}${edge.label ? ` (${edge.label})` : ''}→ \`${edge.to}\``);
    }
    lines.push('');
  }
  return `${lines.join('\n').trim()}\n`;
}

function collectShots(map) {
  const shots = new Set();
  for (const node of map.nodes || []) {
    for (const shot of node.screenshots || []) shots.add(shot);
  }
  const book = map.book;
  if (book && typeof book === 'object') {
    for (const item of Array.isArray(book.firstRun) ? book.firstRun : []) {
      if (item && typeof item === 'object' && typeof item.shot === 'string' && item.shot.trim()) {
        shots.add(item.shot.trim());
      }
    }
    for (const group of Array.isArray(book.surfaces) ? book.surfaces : []) {
      if (!group || typeof group !== 'object') continue;
      for (const item of Array.isArray(group.items) ? group.items : []) {
        if (item && typeof item === 'object' && typeof item.shot === 'string' && item.shot.trim()) {
          shots.add(item.shot.trim());
        }
      }
    }
  }
  return [...shots];
}

export function shotHref(repoRelative) {
  const clean = String(repoRelative || '').replace(/\\/g, '/').trim();
  if (!clean || clean.startsWith('/') || clean.includes('..')) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return '';
  const rel = path.posix.relative(DOCS_DIR, clean);
  if (rel && rel.split('/').filter((part) => part === '..').length <= 1) {
    return encodeURI(rel);
  }
  return '';
}

function resolveShotSrc(shot, rootDir = '', runDir = '') {
  const clean = String(shot || '').replace(/\\/g, '/').trim();
  if (!clean) return '';
  const searchRoots = [rootDir, runDir].filter((d) => typeof d === 'string' && d.trim());
  const existingRoots = searchRoots.filter((d) => fs.existsSync(d));
  if (existingRoots.length > 0) {
    const ext = path.extname(clean).toLowerCase();
    const mime = IMAGE_MIME_MAP[ext];
    for (const dir of existingRoots) {
      const candidate = resolveContainedFile(dir, clean);
      if (!candidate) continue;
      if (mime) {
        try {
          const stat = fs.statSync(candidate);
          if (stat.size <= 2 * 1024 * 1024) {
            return `data:${mime};base64,${fs.readFileSync(candidate).toString('base64')}`;
          }
        } catch {
          return '';
        }
      }
      if (rootDir && path.resolve(dir) === path.resolve(rootDir)) {
        return shotHref(clean);
      }
    }
    return '';
  }
  return shotHref(clean);
}

function layoutNodes(nodes) {
  const columns = ['loop', 'feature', 'screen', 'mechanic', 'decision'];
  const groups = Object.fromEntries(columns.map((type) => [type, []]));
  for (const node of nodes) {
    if (node.id === 'feature:product') continue;
    if (groups[node.type]) groups[node.type].push(node);
  }
  const width = PAD * 2 + columns.length * COL_W;
  const positions = new Map();
  const product = nodes.find((node) => node.id === 'feature:product');
  const colHeaderY = product ? PAD + NODE_H + 34 : PAD + 14;
  if (product) positions.set(product.id, { x: Math.round(width / 2 - NODE_W / 2), y: PAD });
  const startY = colHeaderY + 18;
  let rows = 0;
  const columnMeta = columns.map((type, index) => {
    const x = PAD + index * COL_W;
    groups[type].forEach((node, row) => {
      positions.set(node.id, { x, y: startY + row * ROW_H });
      rows = Math.max(rows, row + 1);
    });
    return { type, x, count: groups[type].length };
  });
  return { positions, width, height: Math.max(startY + rows * ROW_H + PAD, 220), columnMeta, colHeaderY };
}

function pillClassForTier(tier) {
  const t = String(tier || '').toLowerCase();
  if (t === 'free' || t === 'basic' || t === 'public') return 'free';
  if (t === 'prem' || t === 'premium' || t === 'paid' || t === 'pro' || t === 'lock' || t === 'core') return 'prem';
  if (t === 'gap' || t === 'warn') return 'gap';
  if (t === 'multi-user' || t === 'peer') return 'blue';
  return '';
}

function renderConceptFlowSvg(flow) {
  const cols = (Array.isArray(flow?.columns) ? flow.columns : [])
    .filter((c) => c && typeof c === 'object')
    .slice(0, 4);
  if (!cols.length) return '';
  const colW = 216;
  const colGap = 54;
  const startX = 20;
  const headerY = 28;
  const topY = 50;
  const nodeH = 52;
  const nodeGap = 14;
  const maxRows = Math.max(
    1,
    ...cols.map((c) => {
      const count = (Array.isArray(c.nodes) ? c.nodes : []).filter((n) => n && (typeof n === 'string' || typeof n === 'object')).length;
      return count + (c.rails && typeof c.rails === 'object' ? 1 : 0);
    }),
  );
  const bodyH = topY + maxRows * (nodeH + nodeGap) + (flow.feedback ? 74 : 24);
  const svgW = Math.max(880, startX * 2 + cols.length * colW + (cols.length - 1) * colGap);

  const colPositions = cols.map((col, ci) => {
    const x = startX + ci * (colW + colGap);
    const items = (Array.isArray(col.nodes) ? col.nodes : [])
      .filter((raw) => raw && (typeof raw === 'string' || typeof raw === 'object'))
      .map((raw, ri) => {
        const n = typeof raw === 'string' ? { title: raw } : raw;
        return {
          ...n,
          title: oneLine(n.title || n.t || n.name || n.label || ''),
          sub: oneLine(n.sub || n.s || n.detail || n.subtitle || ''),
          x,
          y: topY + ri * (nodeH + nodeGap),
          w: colW,
          h: nodeH,
        };
      });
    const rails = col.rails && typeof col.rails === 'object'
      ? {
          ...col.rails,
          title: oneLine(col.rails.title || col.rails.t || col.rails.name || 'Safety rails'),
          sub: oneLine(col.rails.sub || col.rails.s || col.rails.detail || ''),
          x,
          y: topY + items.length * (nodeH + nodeGap) + 6,
          w: colW,
          h: 58,
        }
      : null;
    return { heading: oneLine(col.heading || col.title || col.name || ''), x, items, rails };
  });

  const parts = [
    `<svg class="cmap" viewBox="0 0 ${svgW} ${bodyH}" role="img" aria-label="${escapeHtml(flow.title || 'Concept map')}">`,
    `<defs>
      <marker id="cf-ah" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L8 4 L0 8 z" fill="#949494"/></marker>
      <marker id="cf-ahg" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L8 4 L0 8 z" fill="#737373"/></marker>
      <marker id="cf-ahf" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L8 4 L0 8 z" fill="#737373"/></marker>
    </defs>`,
  ];

  for (const col of colPositions) {
    parts.push(`<text class="col" x="${col.x}" y="${headerY}">${escapeHtml(String(col.heading).toUpperCase())}</text>`);
  }

  for (let ci = 0; ci < colPositions.length - 1; ci += 1) {
    const left = colPositions[ci].items;
    const right = colPositions[ci + 1].items;
    if (!left.length || !right.length) continue;
    const isGold = ci === 1;
    const cls = isGold ? 'e g' : 'e';
    const marker = isGold ? 'url(#cf-ahg)' : 'url(#cf-ah)';
    if (left.length <= right.length) {
      right.forEach((dst, di) => {
        const src = left[Math.min(di, left.length - 1)];
        const x1 = src.x + src.w;
        const y1 = src.y + src.h / 2;
        const x2 = dst.x - 2;
        const y2 = dst.y + dst.h / 2;
        const mx = Math.round((x1 + x2) / 2);
        parts.push(`<path class="${cls}" d="M${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" marker-end="${marker}"/>`);
      });
    } else {
      left.forEach((src, si) => {
        const dst = right[Math.min(si, right.length - 1)];
        const x1 = src.x + src.w;
        const y1 = src.y + src.h / 2;
        const x2 = dst.x - 2;
        const y2 = dst.y + dst.h / 2;
        const mx = Math.round((x1 + x2) / 2);
        parts.push(`<path class="${cls}" d="M${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" marker-end="${marker}"/>`);
      });
    }
  }

  if (flow.feedback && colPositions.length >= 2) {
    const first = colPositions[0];
    const last = colPositions[colPositions.length - 1];
    const lastBottom = last.items.length ? last.items[last.items.length - 1].y + nodeH : topY + nodeH;
    const firstBottom = first.items.length ? first.items[first.items.length - 1].y + nodeH : topY + nodeH;
    const yLoop = bodyH - 36;
    const xStart = last.x + Math.round(colW / 2);
    const xEnd = first.x + Math.round(colW / 2);
    parts.push(`<path class="fb" d="M${xStart} ${lastBottom + 4} L${xStart} ${yLoop} L${xEnd} ${yLoop} L${xEnd} ${firstBottom + 6}" marker-end="url(#cf-ahf)"/>`);
    parts.push(`<text class="fbt" x="${Math.round((xStart + xEnd) / 2)}" y="${bodyH - 14}" text-anchor="middle">${escapeHtml(flow.feedback)}</text>`);
  }

  for (const col of colPositions) {
    for (const item of col.items) {
      const tierCls = item.tier ? ` ${escapeHtml(item.tier)}` : '';
      const subRaw = String(item.sub || '');
      const subClip = subRaw.length > 34 ? `${subRaw.slice(0, 33)}…` : subRaw;
      const subText = subClip ? `<text class="s" x="${item.x + 12}" y="${item.y + 39}">${escapeHtml(subClip)}</text>` : '';
      const titleRaw = String(item.title || '');
      const titleClip = titleRaw.length > 29 ? `${titleRaw.slice(0, 28)}…` : titleRaw;
      const titleY = subClip ? item.y + 22 : item.y + 30;
      parts.push(
        `<g class="cf-node${tierCls}"><rect x="${item.x}" y="${item.y}" width="${item.w}" height="${item.h}" rx="2"/><text class="t" x="${item.x + 12}" y="${titleY}">${escapeHtml(titleClip)}</text>${subText}</g>`,
      );
    }
    if (col.rails) {
      const r = col.rails;
      const lastItem = col.items[col.items.length - 1];
      if (lastItem) {
        parts.push(`<path class="e" d="M${r.x + Math.round(r.w / 2)} ${r.y} L${r.x + Math.round(r.w / 2)} ${lastItem.y + lastItem.h + 2}" style="stroke-dasharray:3 3"/>`);
      }
      parts.push(
        `<g class="cf-node rails"><rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="2" style="stroke-dasharray:4 3"/><text class="t" x="${r.x + 12}" y="${r.y + 22}">${escapeHtml(String(r.title || 'Safety rails').slice(0, 28))}</text><text class="s" x="${r.x + 12}" y="${r.y + 40}">${escapeHtml(String(r.sub || '').slice(0, 34))}</text></g>`,
      );
    }
  }

  parts.push('</svg>');
  return parts.join('');
}

function renderBookPhoneCard(item, hrefs) {
  if (!item || typeof item !== 'object') return '';
  const href = item.shot && hrefs[item.shot] ? hrefs[item.shot] : '';
  const media = href
    ? `<button type="button" class="phone-shot-btn" aria-label="${escapeHtml(`Inspect ${item.title || 'screenshot'}`)}"><img src="${escapeHtml(href)}" alt="${escapeHtml(item.title || '')}" loading="lazy"></button>`
    : item.cmd
      ? `<div class="phone-wire cmd-wire"><span>$ ${escapeHtml(item.cmd)}</span><small>${escapeHtml(item.caption || '')}</small></div>`
      : `<div class="phone-wire"><span>${escapeHtml(item.route || item.caption || '/')}</span><small>${escapeHtml(item.title || '')}</small></div>`;
  const pillCls = pillClassForTier(item.tier);
  const badgeLabel = item.badge || (item.tier === 'prem' ? 'Premium' : item.tier === 'free' ? 'Free' : item.tier === 'lock' ? 'Lock' : '');
  const badgeHtml = badgeLabel ? `<span class="pill ${pillCls}">${escapeHtml(badgeLabel)}</span>` : '';
  const jumpAttr = item.nodeId ? ` data-jump-node="${escapeHtml(item.nodeId)}"` : '';
  return `<div class="phone"${jumpAttr}>${media}${badgeHtml}<div class="cap"><b>${escapeHtml(item.title || '')}</b><span>${escapeHtml(item.caption || item.route || '')}</span></div></div>`;
}

function renderBookMechanicsHtml(mech) {
  if (!mech || typeof mech !== 'object') return '';
  const topBlocks = [];
  const planRows = Array.isArray(mech.plans?.rows) ? mech.plans.rows.filter((r) => r && typeof r === 'object') : [];
  if (mech.plans && planRows.length) {
    const tiers = Array.isArray(mech.plans.tiers) && mech.plans.tiers.length ? mech.plans.tiers : ['Free', 'Paid'];
    const rows = planRows
      .map((r) => {
        const label = r.feature || r.label || r.name || '';
        const list = Array.isArray(r.values) ? r.values : Array.isArray(r.vals) ? r.vals : [];
        const vals = list
          .map((v, idx) => {
            const str = String(v ?? '');
            const cls = /lock|no|—|-/i.test(str) ? 'no' : idx === 0 ? 'yes' : 'yesp';
            return `<td class="c ${cls}">${escapeHtml(str)}</td>`;
          })
          .join('');
        return `<tr><td>${escapeHtml(label)}</td>${vals}</tr>`;
      })
      .join('');
    topBlocks.push(
      `<div class="panel">
        <h3 style="margin-bottom:12px">${escapeHtml(mech.plans.title || 'Plans & access')}</h3>
        <table><thead><tr><th>Feature</th>${tiers.map((t) => `<th class="c">${escapeHtml(t)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>
        ${mech.plans.footnote ? `<p class="muted" style="font-size:0.8rem;margin-top:10px">${escapeHtml(mech.plans.footnote)}</p>` : ''}
      </div>`,
    );
  }

  const sideStack = [];
  const pipeStages = Array.isArray(mech.pipeline?.stages)
    ? mech.pipeline.stages.filter((s) => s != null && (typeof s === 'string' || typeof s === 'object'))
    : [];
  if (mech.pipeline && pipeStages.length) {
    const stages = pipeStages
      .map((raw) => {
        const st = typeof raw === 'string' ? { title: raw, detail: '' } : raw;
        const title = st.title || st.t || st.label || st.name || '';
        const detail = st.detail || st.s || st.sub || st.description || '';
        return `<div><b>${escapeHtml(title)}</b>${detail ? `<span>${escapeHtml(detail)}</span>` : ''}</div>`;
      })
      .join('<i>→</i>');
    sideStack.push(
      `<div class="panel">
        <h3 style="margin-bottom:12px">${escapeHtml(mech.pipeline.title || 'How a result gets made')}</h3>
        <div class="pipe">${stages}</div>
        ${mech.pipeline.footnote ? `<p class="muted" style="font-size:0.8rem;margin-top:10px">${escapeHtml(mech.pipeline.footnote)}</p>` : ''}
      </div>`,
    );
  }
  const invItems = Array.isArray(mech.invariants?.items) ? mech.invariants.items.filter((it) => it != null) : [];
  if (mech.invariants && invItems.length) {
    sideStack.push(
      `<div class="panel">
        <h3 style="margin-bottom:12px">${escapeHtml(mech.invariants.title || 'Invariants & efficiency')}</h3>
        <ul class="rails">${invItems.map((it) => `<li>${escapeHtml(it)}</li>`).join('')}</ul>
      </div>`,
    );
  }

  const out = [];
  if (topBlocks.length || sideStack.length) {
    out.push(`<div class="mech" style="margin-bottom:14px">${topBlocks.join('')}${sideStack.length ? `<div class="stack">${sideStack.join('')}</div>` : ''}</div>`);
  }
  const limitItems = Array.isArray(mech.limits) ? mech.limits.filter((g) => g && typeof g === 'object') : [];
  if (limitItems.length) {
    out.push(
      `<div class="panel" style="margin-bottom:14px">
        <h3 style="margin-bottom:12px">Limits &amp; rate guards</h3>
        <div class="guards">${limitItems.map((g) => `<div class="guard"><b>${escapeHtml(String(g.value ?? ''))}</b><span>${escapeHtml(g.label || '')}</span></div>`).join('')}</div>
      </div>`,
    );
  }
  const neverItems = Array.isArray(mech.neverDoes?.items) ? mech.neverDoes.items.filter((it) => it != null) : [];
  if (mech.neverDoes && neverItems.length) {
    out.push(
      `<div class="panel" style="margin-bottom:14px">
        <h3 style="margin-bottom:12px">${escapeHtml(mech.neverDoes.title || 'Hard guardrails')}</h3>
        <ul class="rails">${neverItems.map((it) => `<li>${escapeHtml(it)}</li>`).join('')}</ul>
      </div>`,
    );
  }
  return out.join('');
}

function renderCadenceHtml(cadence) {
  const safeCols = Array.isArray(cadence) ? cadence.filter((c) => c && typeof c === 'object') : [];
  if (!safeCols.length) return '';
  const cols = safeCols.map((col) => {
    const chips = (Array.isArray(col.chips) ? col.chips : [])
      .filter((chip) => chip != null && (typeof chip === 'string' || typeof chip === 'object'))
      .map((chip) => {
        const obj = typeof chip === 'string' ? { text: chip } : chip;
        const cls = obj.gap ? 'gap' : pillClassForTier(obj.tier);
        return `<div class="chip${cls ? ` ${cls}` : ''}">${escapeHtml(obj.text || '')}</div>`;
      })
      .join('');
    return `<div class="cad"><span class="when">${escapeHtml(col.when || '')}</span><span class="dot"></span>${chips}</div>`;
  }).join('');
  return `
  <section id="cadence">
    <div class="sec-head">
      <span class="eyebrow">04 · Cadence</span>
      <h2>Return triggers on one timeline</h2>
    </div>
    <div class="panel scroll-x">
      <div class="cadence" style="grid-template-columns:repeat(${safeCols.length},minmax(150px,1fr))">${cols}</div>
    </div>
  </section>`;
}

export function renderProductMapHtml(map, options = {}) {
  const { positions, width, height, columnMeta, colHeaderY } = layoutNodes(map.nodes || []);
  const rootDir = options?.rootDir ? path.resolve(options.rootDir) : '';
  const runDir = options?.runDir ? path.resolve(options.runDir) : '';
  const hrefs = {};
  for (const shot of collectShots(map)) {
    const href = resolveShotSrc(shot, rootDir, runDir);
    if (href) hrefs[shot] = href;
  }
  const book = map.book && typeof map.book === 'object' ? map.book : null;
  const colHeaders = columnMeta.map((col) => (
    `<text class="col-hdr" x="${col.x + 2}" y="${colHeaderY}">${escapeHtml(col.type.toUpperCase())}S · ${col.count}</text>`
  )).join('');

  const edgeMarkup = (map.edges || []).map((edge) => {
    const from = positions.get(edge.from);
    const to = positions.get(edge.to);
    if (!from || !to) return '';
    const sameCol = Math.abs(from.x - to.x) < 4;
    let d;
    if (sameCol) {
      const x = from.x + NODE_W;
      const y1 = from.y + NODE_H / 2;
      const y2 = to.y + NODE_H / 2;
      d = `M${x} ${y1} C ${x + 26} ${y1}, ${x + 26} ${y2}, ${x} ${y2}`;
    } else {
      const goingRight = to.x > from.x;
      const x1 = goingRight ? from.x + NODE_W : from.x;
      const x2 = goingRight ? to.x : to.x + NODE_W;
      const y1 = from.y + NODE_H / 2;
      const y2 = to.y + NODE_H / 2;
      const mx = Math.round((x1 + x2) / 2);
      d = `M${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
    }
    return `<path class="edge edge-${escapeHtml(edge.type)}" d="${d}" data-from="${escapeHtml(edge.from)}" data-to="${escapeHtml(edge.to)}" marker-end="url(#ah-${escapeHtml(edge.type)})"></path>`;
  }).join('');

  const nodeMarkup = (map.nodes || []).map((node) => {
    const pos = positions.get(node.id);
    if (!pos) return '';
    const label = node.type === 'screen' ? `${node.screen} ${node.title}` : node.title;
    const isCore = node.id === 'feature:product';
    return `<button type="button" class="node${isCore ? ' is-core' : ''}" data-type="${escapeHtml(node.type)}" data-node-id="${escapeHtml(node.id)}" style="left:${pos.x}px;top:${pos.y}px"><span class="node-type" aria-hidden="true">${escapeHtml(node.decisionId || node.type)}</span><span class="node-title">${escapeHtml(label)}</span></button>`;
  }).join('');

  const productName = map.product || 'Product';
  const headlineHtml = book?.headline
    ? escapeHtml(book.headline).replace(/\n/g, '<br>')
    : escapeHtml(productName);
  const lede = book?.lede
    || 'No .ptal/product-book.json authored yet. Run /ptal-mind-map in your coding agent to compile the Product Book.';

  const features = (map.nodes || []).filter((n) => n.type === 'feature' && n.id !== 'feature:product');
  const screens = (map.nodes || []).filter((n) => n.type === 'screen');
  const bookLoops = Array.isArray(book?.loops) ? book.loops.filter((l) => l && typeof l === 'object') : [];
  const hasBookLoops = bookLoops.length > 0;
  const mechanics = (map.nodes || []).filter((n) => n.type === 'mechanic');
  const decisions = (map.nodes || []).filter((n) => n.type === 'decision');
  const questions = Array.isArray(map.questions) ? map.questions : [];
  const hasCadence = Array.isArray(book?.cadence) && book.cadence.some((c) => c && typeof c === 'object');
  const conceptFlowSvg = book?.conceptFlow ? renderConceptFlowSvg(book.conceptFlow) : '';

  const safeStats = Array.isArray(book?.stats) ? book.stats.filter((s) => s && typeof s === 'object') : [];
  const heroStats = safeStats.length
    ? safeStats.map((s) => `<div><b>${escapeHtml(String(s.value ?? ''))}</b><span>${escapeHtml(s.label || '')}</span></div>`).join('')
    : [
        `<div><b>${features.length}</b><span>features</span></div>`,
        `<div><b>${screens.length}</b><span>surfaces</span></div>`,
        `<div><b>${bookLoops.length}</b><span>user loops</span></div>`,
        `<div><b>${mechanics.length}</b><span>mechanics &amp; rules</span></div>`,
        `<div><b>${decisions.length}</b><span>recorded decisions</span></div>`,
      ].join('');

  const firstRunItems = Array.isArray(book?.firstRun) ? book.firstRun.filter((it) => it && typeof it === 'object') : [];
  const firstRunHtml = firstRunItems.length
    ? `<div class="panel" style="margin-bottom:16px">
        <div class="tab-head" style="margin-bottom:12px"><h3>${escapeHtml(book?.firstRunTitle || 'First run')}</h3><small>${escapeHtml(book?.firstRunSubtitle || 'entry flow from first interaction')}</small></div>
        <div class="scroll-x"><div class="flow">${firstRunItems.map((it) => renderBookPhoneCard(it, hrefs)).join('<span class="arrow">→</span>')}</div></div>
      </div>`
    : '';

  const safeSurfaces = Array.isArray(book?.surfaces) ? book.surfaces.filter((grp) => grp && typeof grp === 'object') : [];
  const screenTabsHtml = safeSurfaces.length
    ? safeSurfaces
        .map((grp) => {
          const items = Array.isArray(grp.items) ? grp.items.filter((it) => it && typeof it === 'object') : [];
          return `<div class="tab"><div class="tab-head"><h3>${escapeHtml(grp.group || 'Area')}</h3><small>${escapeHtml(grp.subtitle || `${items.length} surface${items.length === 1 ? '' : 's'}`)}</small></div><div class="grid">${items.map((it) => renderBookPhoneCard(it, hrefs)).join('')}</div></div>`;
        })
        .join('')
    : '';

  const cadenceHtml = renderCadenceHtml(book?.cadence);
  const bookMechanicsHtml = renderBookMechanicsHtml(book?.mechanics);
  const mechNum = hasCadence ? '05' : '04';

  const decisionRows = decisions.map((dec) => {
    const v = String(dec.verdict || 'undecided').toLowerCase();
    const cls = v.startsWith('accept') ? 'free' : v === 'reject' ? '' : 'gap';
    const rawSummary = String(dec.summary || '');
    const cleanSummary = rawSummary.replace(/^[a-z-]+(?:\s*\([^)]*\))?\s*[—-]\s*/i, '').trim() || rawSummary;
    return `<tr><td class="nowrap"><code>${escapeHtml(dec.decisionId || dec.id)}</code></td><td><b>${escapeHtml(dec.title)}</b></td><td class="nowrap"><span class="pill ${cls}">${escapeHtml(dec.verdict || 'undecided')}</span></td><td class="muted">${escapeHtml(cleanSummary)}</td></tr>`;
  }).join('');

  const data = JSON.stringify({ ...map, hrefs }).replace(/</g, '\\u003c');
  const themeInitJs = buildThemeToggleJs({ storageKey: 'ptal.theme', buttonId: 'theme-toggle', preferSystem: true });
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Product mind map</title>
<style>
  :root {
    ${STUDIO_LIGHT_TOKENS_CSS}
  }
  :root[data-theme="dark"] {
    ${STUDIO_DARK_TOKENS_CSS}
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      ${STUDIO_DARK_TOKENS_CSS}
    }
  }
  * { box-sizing: border-box; }
  :is(button, a, summary, input):focus-visible { outline: 1.5px solid var(--rule-strong); outline-offset: 2px; }
  html { scroll-behavior: smooth; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.6 var(--body); padding: 0 48px 88px; -webkit-font-smoothing: antialiased; }
  .wrap { max-width: 1040px; }
  h1, h2, h3 { font-family: var(--display); font-weight: 600; margin: 0; }
  h1 { font-size: clamp(2rem, 3.8vw, 2.75rem); line-height: 1.06; letter-spacing: -0.035em; }
  h2 { font-size: clamp(1.35rem, 2.2vw, 1.75rem); line-height: 1.15; letter-spacing: -0.025em; }
  h3 { font-size: 1rem; letter-spacing: -0.015em; }
  p { margin: 0; }
  code { font-family: var(--mono); font-size: 0.92em; letter-spacing: -0.01em; color: inherit; background: transparent; padding: 0; }
  table code { background: transparent; padding: 0; color: var(--ink); font-size: 12px; white-space: nowrap; }
  .nowrap { white-space: nowrap; }
  .eyebrow { font: 500 10.5px/1 var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--faint); }
  .muted { color: var(--muted); }

  nav.toc {
    position: sticky; top: 0; z-index: 10;
    background: var(--bg);
    border-bottom: 1px solid var(--border);
    margin: 0 -48px; padding: 11px 48px;
  }
  nav.toc .wrap { display: flex; gap: 8px 22px; align-items: baseline; flex-wrap: wrap; }
  nav.toc b { font: 700 13.5px/1 var(--display); letter-spacing: -0.02em; margin-right: 8px; color: var(--ink); }
  :root.is-embedded nav.toc b,
  :root.is-embedded #theme-toggle,
  :root.is-embedded .hero .eyebrow { display: none; }
  :root.is-embedded header.hero { padding-top: 28px; }
  nav.toc a { color: var(--faint); text-decoration: none; font: 500 11px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.08em; padding-bottom: 2px; border-bottom: 1px solid transparent; }
  nav.toc a:hover { color: var(--ink); border-bottom-color: var(--rule-strong); }
  #theme-toggle {
    margin-left: auto; border: 0; border-bottom: 1px solid transparent; background: transparent;
    color: var(--muted); padding: 2px 0; font: 500 11px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.08em; cursor: pointer;
  }
  #theme-toggle:hover { color: var(--ink); border-bottom-color: var(--rule-strong); }

  header.hero { padding: 36px 0 24px; display: grid; gap: 14px; }
  .hero p.lede { font-size: 14.5px; color: var(--muted); max-width: 66ch; line-height: 1.62; }
  .stats {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    border-top: 1px solid var(--rule-strong); border-bottom: 1px solid var(--border);
    margin-top: 10px;
  }
  .stats div { padding: 16px 18px 16px 0; border-right: 1px solid var(--border); }
  .stats div:not(:first-child) { padding-left: 18px; }
  .stats div:last-child { border-right: 0; }
  .stats b { display: block; font: 600 1.65rem/1.05 var(--display); letter-spacing: -0.03em; color: var(--ink); font-variant-numeric: tabular-nums; }
  .stats span { display: block; margin-top: 5px; font: 400 12px/1.42 var(--body); color: var(--muted); overflow-wrap: break-word; }

  section { padding: 44px 0 8px; border-top: 1px solid var(--rule-strong); margin-top: 36px; scroll-margin-top: 48px; }
  .sec-head { display: grid; gap: 6px; margin-bottom: 22px; }
  .pill {
    display: inline-flex; align-items: center; gap: 4px;
    font: 600 10px/1 var(--mono); letter-spacing: 0.08em; text-transform: uppercase;
    padding: 0; border: 0; color: var(--faint); white-space: nowrap;
  }
  .pill.free { color: var(--ok); }
  .pill.prem { color: var(--ink); }
  .pill.gap { color: var(--signal); }
  .pill.blue { color: var(--info); }

  .panel { background: transparent; border: 0; padding: 0; }
  .panel-bordered { background: var(--surface-2); border: 1px solid var(--border); padding: 18px 20px; }
  .scroll-x { overflow-x: auto; -webkit-overflow-scrolling: touch; }
  .legend { display: flex; flex-wrap: wrap; gap: 8px 18px; font: 500 10.5px/1 var(--mono); color: var(--faint); align-items: center; margin-top: 4px; }

  .cmap { min-width: 860px; display: block; width: 100%; height: auto; }
  .cmap .cf-node rect { fill: var(--bg); stroke: var(--border-strong); stroke-width: 1; }
  .cmap .cf-node.prem rect, .cmap .cf-node.paid rect, .cmap .cf-node.pro rect { stroke: var(--rule-strong); fill: var(--surface-2); }
  .cmap .cf-node.free rect { stroke: var(--border-strong); }
  .cmap .cf-node.core rect { fill: var(--surface-2); stroke: var(--rule-strong); stroke-width: 1.4; }
  .cmap .t { fill: var(--ink); font-size: 12px; font-weight: 600; font-family: var(--body); }
  .cmap .s { fill: var(--muted); font-size: 10.5px; font-family: var(--body); }
  .cmap .col { fill: var(--faint); font-size: 10px; font-weight: 500; letter-spacing: 0.12em; font-family: var(--mono); }
  .cmap .e { fill: none; stroke: var(--border-strong); stroke-width: 1.1; }
  .cmap .e.g { stroke: var(--rule-strong); }
  .cmap .fb { fill: none; stroke: var(--muted); stroke-width: 1.2; stroke-dasharray: 4 4; }
  .cmap .fbt { fill: var(--muted); font-size: 11px; font-family: var(--mono); }

  .flow { display: flex; align-items: flex-start; gap: 0; padding: 4px 2px 12px; min-width: max-content; }
  .flow .phone { width: 146px; flex: 0 0 auto; }
  .arrow { align-self: center; color: var(--faint); font-size: 1rem; padding: 0 10px; margin-top: -36px; }
  .cmd-wire { aspect-ratio: 390 / 320; text-align: left; align-items: flex-start; justify-content: flex-start; }

  .cadence { display: grid; min-width: 720px; position: relative; padding-top: 4px; }
  .cadence::before { content: ""; position: absolute; left: 0; right: 0; top: 34px; height: 1px; background: var(--border-strong); }
  .cad { display: grid; gap: 8px; align-content: start; padding-right: 16px; }
  .cad .when { font: 600 13px/1 var(--display); letter-spacing: -0.01em; }
  .cad .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--bg); border: 1.5px solid var(--rule-strong); margin: 4px 0 6px; position: relative; z-index: 1; }
  .chip { font-size: 12.5px; line-height: 1.4; padding: 7px 10px; border-radius: 0; background: var(--surface-2); border: 1px solid var(--border); color: var(--ink); }
  .chip.prem { border-color: var(--border-strong); }
  .chip.free { border-color: var(--border); }
  .chip.gap { border: 1px dashed var(--signal); background: var(--signal-soft); color: var(--signal); }

  td.c, th.c { text-align: center; width: 88px; }
  .yes { color: var(--ink); font-weight: 600; }
  .yesp { color: var(--ink); font-weight: 600; }
  .no { color: var(--faint); }
  .pipe { display: flex; flex-wrap: wrap; align-items: stretch; gap: 8px; }
  .pipe div { flex: 1 1 120px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 0; padding: 10px 12px; font-size: 12.5px; }
  .pipe div b { display: block; font-weight: 600; color: var(--ink); }
  .pipe div span { display: block; color: var(--muted); margin-top: 2px; font-size: 12px; }
  .pipe i { align-self: center; color: var(--faint); font-style: normal; }
  .guards { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); }
  .guard { padding: 12px 14px 12px 0; border-right: 1px solid var(--border); min-width: 0; }
  .guard:not(:first-child) { padding-left: 14px; }
  .guard:last-child { border-right: 0; }
  .guard b { display: block; font: 600 1.35rem/1.1 var(--display); letter-spacing: -0.025em; color: var(--ink); font-variant-numeric: tabular-nums; }
  .guard span { display: block; margin-top: 4px; font: 400 12px/1.42 var(--body); color: var(--muted); overflow-wrap: break-word; }

  #toolbar { display: flex; flex-wrap: wrap; gap: 10px 18px; align-items: center; margin: 18px 0 12px; }
  #toolbar button {
    font: 500 11px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted);
    background: transparent; border: 0; border-bottom: 1px solid transparent; padding: 3px 0; cursor: pointer;
  }
  #toolbar button:hover { color: var(--ink); border-bottom-color: var(--rule-strong); }
  #filters {
    border: 0; display: inline-flex; gap: 14px; flex-wrap: wrap; align-items: center;
    padding: 0; margin: 0 0 0 auto; background: transparent;
    font: 400 12px/1 var(--mono); color: var(--muted);
  }
  #filters legend { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  #filters label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
  #filters input { accent-color: var(--ink); }
  #layout {
    display: grid; grid-template-columns: minmax(0, 1fr) 300px;
    border: 1px solid var(--border); border-radius: 0; overflow: hidden;
    background: var(--bg); min-height: 440px;
  }
  #viewport { overflow: auto; height: 58vh; min-height: 420px; background: var(--surface-2); cursor: grab; }
  #viewport:active { cursor: grabbing; }
  #stage { position: relative; transform-origin: 0 0; }
  #edges { position: absolute; inset: 0; pointer-events: none; }
  .col-hdr { fill: var(--faint); font: 500 10px/1 var(--mono); letter-spacing: 0.12em; }
  .edge { fill: none; stroke: var(--border-strong); stroke-width: 1.1; opacity: 0.9; }
  .edge-decided-by { stroke: var(--signal); opacity: 0.7; }
  .edge-affects { stroke: var(--rule-strong); opacity: 0.6; }
  .edge-part-of { stroke: var(--border-strong); opacity: 0.7; }
  .edge-depends-on { stroke: var(--ok); opacity: 0.7; }
  .edge[hidden] { display: none; }
  .node {
    position: absolute; z-index: 1; width: ${NODE_W}px; height: ${NODE_H}px;
    padding: 8px 11px; border-radius: 0; border: 1px solid var(--border-strong);
    background: var(--bg); color: var(--ink); text-align: left; cursor: pointer;
    display: flex; flex-direction: column; justify-content: center; gap: 3px;
  }
  .node:hover { border-color: var(--rule-strong); }
  .node.is-core { background: var(--bg); border: 1.5px solid var(--rule-strong); }
  .node.is-selected { outline: 2px solid var(--rule-strong); outline-offset: -1px; }
  .node[hidden] { display: none; }
  .node-type { display: block; font: 500 9.5px/1 var(--mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--faint); }
  .node-title { display: block; font-size: 12.5px; font-weight: 500; line-height: 1.25; overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
  .node[data-type="decision"] { border-color: var(--signal-bd); }
  .node[data-type="decision"] .node-type { color: var(--signal); }

  #detail {
    border-left: 1px solid var(--border); padding: 18px; overflow: auto;
    max-height: 58vh; background: var(--bg);
    display: flex; flex-direction: column; gap: 10px;
  }
  #detail h2 { font-size: 1.1rem; line-height: 1.2; }
  #detail h3 { font: 500 10px/1 var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--faint); margin-top: 8px; }
  #detail p { font-size: 13px; color: var(--muted); }
  #detail-decision { color: var(--signal); font-family: var(--mono); font-size: 12px; }
  #detail ul { margin: 0; padding-left: 16px; display: grid; gap: 5px; font-size: 13px; color: var(--ink); }
  #detail ul:empty::after { content: "None"; color: var(--faint); font-style: italic; }
  #detail img { display: block; max-width: 100%; margin-top: 6px; border: 1px solid var(--border); cursor: zoom-in; }

  .tabs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 28px 32px; }
  .tab { border-top: 1px solid var(--border); padding-top: 16px; display: grid; gap: 14px; align-content: start; }
  .tab-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .tab-head small { color: var(--faint); font: 400 11px/1 var(--mono); }
  .tab .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 16px 12px; }
  .phone { display: grid; gap: 6px; align-content: start; }
  .phone-shot-btn, .detail-shot-btn { display: block; width: 100%; padding: 0; border: 0; background: transparent; cursor: zoom-in; text-align: left; }
  .phone img { width: 100%; aspect-ratio: 390 / 760; object-fit: cover; object-position: top; border: 1px solid var(--border); background: var(--surface-2); cursor: zoom-in; display: block; }
  .phone-wire {
    width: 100%; aspect-ratio: 390 / 520; border: 1px solid var(--border);
    background: var(--surface-2); padding: 12px; display: flex; flex-direction: column;
    justify-content: center; align-items: center; text-align: center; gap: 4px;
  }
  .phone-wire span { font-family: var(--mono); font-size: 11px; color: var(--ink); word-break: break-all; }
  .phone-wire small { font-size: 11px; color: var(--muted); }
  .phone .cap { font-size: 12px; line-height: 1.38; }
  .phone[data-jump-node] .cap, .phone[data-jump-node] .phone-wire { cursor: pointer; }
  .phone .cap b { font-weight: 600; display: block; color: var(--ink); }
  .phone .cap span { color: var(--faint); font-family: var(--mono); font-size: 10.5px; word-break: break-word; }
  .phone .pill { justify-self: start; }

  /* Vignelli Monograph 2-column horizontal loops — pure typography + hairlines, zero boxes */
  .loops { display: grid; gap: 0; }
  .loop {
    display: grid; grid-template-columns: 240px minmax(0, 1fr); gap: 16px 32px;
    padding: 24px 0; border-bottom: 1px solid var(--border); align-items: start;
  }
  .loop:first-child { padding-top: 4px; }
  .loop-meta { display: grid; gap: 6px; min-width: 0; }
  .loop-kicker { display: flex; align-items: baseline; gap: 8px; font: 500 10px/1 var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--faint); }
  .loop-meta h3 { font-size: 16.5px; line-height: 1.25; font-weight: 600; letter-spacing: -0.015em; }
  .loop-meta .note { font-size: 12.5px; line-height: 1.52; color: var(--faint); margin-top: 2px; }
  .loop-meta .note em { color: var(--signal); font-style: normal; font-weight: 600; }
  .loop-steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 0; }
  .loop-step {
    display: flex; align-items: baseline; gap: 14px;
    padding: 10px 0; border-bottom: 1px solid var(--border); min-width: 0;
  }
  .loop-step:first-child { padding-top: 0; }
  .loop-step:last-child { border-bottom: 0; padding-bottom: 0; }
  .loop-num { flex: none; font: 500 10.5px/1 var(--mono); color: var(--faint); font-variant-numeric: tabular-nums; }
  .loop-text { flex: 1; min-width: 0; font-size: 13.5px; line-height: 1.48; color: var(--ink); overflow-wrap: break-word; }
  .loop-step.gap .loop-num { color: var(--signal); font-weight: 700; }
  .loop-step.gap .loop-text { color: var(--signal); font-weight: 600; }
  .loop-gap-tag { flex: none; font: 700 10px/1 var(--mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--signal); }

  .mech { display: grid; grid-template-columns: 1.25fr 0.75fr; gap: 32px; margin-bottom: 28px; }
  .mech > .stack { border-left: 1px solid var(--border); padding-left: 28px; }
  .stack { display: grid; gap: 28px; align-content: start; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { padding: 10px 14px 10px 0; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
  th + th, td + td { border-left: 1px solid var(--border); padding-left: 14px; }
  thead th { font: 500 10px/1 var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--faint); padding-top: 0; border-bottom: 1px solid var(--border-strong); white-space: nowrap; }
  .fold-list { margin-top: 24px; border-top: 1px solid var(--border); padding-top: 12px; }
  .fold-list > summary { cursor: pointer; font: 500 10.5px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.08em; color: var(--faint); }
  .fold-list > summary:hover { color: var(--ink); }
  .fold-list > ul { margin-top: 12px; padding-left: 14px; border-left: 1px solid var(--border-strong); }
  ul.rails { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
  ul.rails li { display: flex; gap: 10px; font-size: 13px; color: var(--ink); line-height: 1.5; }
  ul.rails li::before { content: "—"; color: var(--faint); flex: none; font-family: var(--mono); }
  .qa-list { display: grid; gap: 0; }
  .qa-item { padding: 12px 0; border-bottom: 1px solid var(--border); }
  .qa-item b { display: block; font-size: 13.5px; font-weight: 600; margin-bottom: 3px; }
  .qa-item span { font-size: 13px; color: var(--muted); }

  footer { margin-top: 56px; padding-top: 16px; border-top: 1px solid var(--border); font: 400 11px/1.4 var(--mono); color: var(--faint); }
  dialog { background: transparent; border: 0; padding: 0; max-height: 94vh; position: relative; }
  dialog::backdrop { background: rgba(0, 0, 0, 0.84); }
  dialog img { max-height: 90vh; max-width: 92vw; display: block; cursor: zoom-out; }
  #zoom-close {
    position: fixed; top: 16px; right: 20px; z-index: 2;
    background: var(--bg); color: var(--ink); border: 1px solid var(--border-strong);
    padding: 5px 11px; font: 500 11px/1 var(--mono); text-transform: uppercase; cursor: pointer;
  }

  @media (max-width: 860px) {
    body { padding: 0 18px 64px; }
    nav.toc { margin: 0 -18px; padding: 10px 18px; }
    #layout { grid-template-columns: 1fr; }
    #detail { border-left: 0; border-top: 1px solid var(--border); max-height: none; }
    .tabs, .mech, .loop { grid-template-columns: 1fr; }
    .mech > .stack { border-left: 0; padding-left: 0; }
  }
</style>
</head>
<body>
<nav class="toc"><div class="wrap">
  <b>${escapeHtml(productName)}</b>
  <a href="#concept">Concept map</a>
  <a href="#screens">Screens</a>
  <a href="#loops">Loops</a>
  ${hasCadence ? '<a href="#cadence">Cadence</a>' : ''}
  <a href="#mechanics">Mechanics &amp; decisions</a>
  <button type="button" id="theme-toggle">Dark</button>
</div></nav>

<div class="wrap">
  <header class="hero">
    <span class="eyebrow">Product Book</span>
    <h1>${headlineHtml}</h1>
    <p class="lede">${escapeHtml(lede)}</p>
    <div class="stats">${heroStats}</div>
  </header>

  <section id="concept">
    <div class="sec-head">
      <span class="eyebrow">01 · Concept map</span>
      <h2>${escapeHtml(book?.conceptFlow?.title || 'How everything connects')}</h2>
    </div>
    ${conceptFlowSvg ? `<div class="panel scroll-x" style="margin-bottom:16px">${conceptFlowSvg}</div>` : ''}
    <div id="toolbar">
      <button type="button" id="zoom-out">Zoom out</button>
      <button type="button" id="zoom-reset">Reset</button>
      <button type="button" id="zoom-in">Zoom in</button>
      <fieldset id="filters">
        <legend>Show</legend>
        <label><input type="checkbox" data-filter="feature" checked> Features</label>
        <label><input type="checkbox" data-filter="screen" checked> Screens</label>
        <label><input type="checkbox" data-filter="loop" checked> Loops</label>
        <label><input type="checkbox" data-filter="mechanic" checked> Mechanics</label>
        <label><input type="checkbox" data-filter="decision" checked> Decisions</label>
      </fieldset>
    </div>
    <div id="layout">
      <div id="viewport">
        <div id="stage" data-scale="1" data-x="0" data-y="0" style="width:${width}px;height:${height}px">
          <svg id="edges" width="${width}" height="${height}">
            <defs>
              <marker id="ah-depends-on" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L8 4 L0 8 z" fill="#15803d"/></marker>
              <marker id="ah-part-of" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L8 4 L0 8 z" fill="#949494"/></marker>
              <marker id="ah-affects" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L8 4 L0 8 z" fill="#737373"/></marker>
              <marker id="ah-decided-by" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L8 4 L0 8 z" fill="#dc2626"/></marker>
            </defs>
            ${colHeaders}
            ${edgeMarkup}
          </svg>
          ${nodeMarkup}
        </div>
      </div>
      <aside id="detail"><p id="detail-empty">Select a node to inspect.</p></aside>
    </div>
  </section>

  <section id="screens">
    <div class="sec-head">
      <span class="eyebrow">02 · Screen map</span>
      <h2>${escapeHtml(book?.surfacesTitle || 'Captured surfaces by area')}</h2>
    </div>
    ${firstRunHtml}
    ${screenTabsHtml ? `<div class="tabs">${screenTabsHtml}</div>` : '<div class="panel"><p class="muted">No surfaces authored yet. Run <code>/ptal-mind-map</code> to populate <code>.ptal/product-book.json</code>.</p></div>'}
  </section>

  <section id="loops">
    <div class="sec-head">
      <span class="eyebrow">03 · Loops</span>
      <h2>${escapeHtml(book?.loopsTitle || 'Core & retention loops')}</h2>
      <div class="legend"><span class="pill free">Core / Free</span><span class="pill prem">Shared / Pro</span><span class="pill gap">Gap today</span></div>
    </div>
    ${hasBookLoops ? '<div class="loops" id="loopGrid"></div>' : '<div class="panel"><p class="muted">No loops authored yet in <code>.ptal/product-book.json</code>.</p></div>'}
  </section>
  ${cadenceHtml}
  <section id="mechanics">
    <div class="sec-head">
      <span class="eyebrow">${mechNum} · Mechanics &amp; decisions</span>
      <h2>${escapeHtml(book?.mechanicsTitle || 'Rules, guardrails & decisions')}</h2>
    </div>
    ${bookMechanicsHtml}
    ${bookMechanicsHtml
      ? `<div class="panel" style="margin-top:24px">
          <h3 style="margin-bottom:12px">Recorded decisions</h3>
          ${decisionRows
            ? `<table><thead><tr><th>ID</th><th>Decision</th><th>Verdict</th><th>Summary</th></tr></thead><tbody>${decisionRows}</tbody></table>`
            : '<p class="muted">No ledger decisions recorded yet.</p>'}
        </div>
        ${features.length ? `<details class="fold-list"><summary>All features (${features.length})</summary><ul class="rails">${features.map((f) => `<li>${escapeHtml(f.title)}</li>`).join('')}</ul></details>` : ''}`
      : `<div class="mech">
          <div class="panel">
            <h3 style="margin-bottom:12px">Recorded decisions</h3>
            ${decisionRows
              ? `<table><thead><tr><th>ID</th><th>Decision</th><th>Verdict</th><th>Summary</th></tr></thead><tbody>${decisionRows}</tbody></table>`
              : '<p class="muted">No ledger decisions recorded yet.</p>'}
          </div>
          <div class="stack">
            <div class="panel">
              <h3 style="margin-bottom:12px">Mechanics &amp; guardrails</h3>
              ${mechanics.length
                ? `<ul class="rails purple">${mechanics.map((m) => `<li>${escapeHtml(m.title)}</li>`).join('')}</ul>`
                : '<p class="muted">No mechanics listed yet.</p>'}
            </div>
            <div class="panel">
              <h3 style="margin-bottom:12px">Features</h3>
              ${features.length
                ? `<ul class="rails">${features.map((f) => `<li>${escapeHtml(f.title)}</li>`).join('')}</ul>`
                : '<p class="muted">No features listed yet.</p>'}
            </div>
          </div>
        </div>`}
    ${questions.length ? `<div class="panel" style="margin-top:24px"><h3 style="margin-bottom:12px">Key questions</h3><div class="qa-list">${questions.map((q) => `<div class="qa-item"><b>${escapeHtml(q.question)}</b><span>${escapeHtml(q.answer)}</span></div>`).join('')}</div></div>` : ''}
  </section>

  <footer>PTAL Product Book · offline · <code>.ptal/product-map.html</code></footer>
</div>

<dialog id="zoom"><button type="button" id="zoom-close">Close</button><img alt=""></dialog>
<script type="application/json" id="product-map-data">${data}</script>
<script>
${themeInitJs}
${CLIENT_JS}
</script>
</body>
</html>
`;
}

const CLIENT_JS = `
"use strict";
(function () {
  if (window.self !== window.top) document.documentElement.classList.add("is-embedded");
  var map = JSON.parse(document.getElementById("product-map-data").textContent);
  var byId = {};
  for (var i = 0; i < map.nodes.length; i += 1) byId[map.nodes[i].id] = map.nodes[i];
  var stage = document.getElementById("stage");
  var viewport = document.getElementById("viewport");
  var detail = document.getElementById("detail");
  var scale = 1;
  var panX = 0;
  var panY = 0;
  var drag = null;

  function applyTransform() {
    stage.dataset.scale = String(scale);
    stage.dataset.x = String(panX);
    stage.dataset.y = String(panY);
    stage.style.transform = "translate(" + panX + "px," + panY + "px) scale(" + scale + ")";
  }

  function zoomBy(delta) {
    scale = Math.round((scale + delta) * 100) / 100;
    if (scale < 0.4) scale = 0.4;
    if (scale > 2.4) scale = 2.4;
    applyTransform();
  }

  document.getElementById("zoom-in").addEventListener("click", function () { zoomBy(0.2); });
  document.getElementById("zoom-out").addEventListener("click", function () { zoomBy(-0.2); });
  document.getElementById("zoom-reset").addEventListener("click", function () {
    scale = 1;
    panX = 0;
    panY = 0;
    applyTransform();
  });
  viewport.addEventListener("wheel", function (event) {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    zoomBy(event.deltaY < 0 ? 0.2 : -0.2);
  }, { passive: false });
  viewport.addEventListener("pointerdown", function (event) {
    if (event.target.closest && event.target.closest(".node")) return;
    drag = { x: event.clientX, y: event.clientY, panX: panX, panY: panY };
    if (viewport.setPointerCapture) {
      try { viewport.setPointerCapture(event.pointerId); } catch (e) {}
    }
  });
  viewport.addEventListener("pointermove", function (event) {
    if (!drag) return;
    panX = drag.panX + event.clientX - drag.x;
    panY = drag.panY + event.clientY - drag.y;
    applyTransform();
  });
  viewport.addEventListener("pointerup", function () { drag = null; });
  viewport.addEventListener("pointercancel", function () { drag = null; });

  function nodeEl(id) {
    var nodes = document.querySelectorAll(".node");
    for (var n = 0; n < nodes.length; n += 1) {
      if (nodes[n].getAttribute("data-node-id") === id) return nodes[n];
    }
    return null;
  }

  function applyFilter() {
    var on = {};
    var inputs = document.querySelectorAll("[data-filter]");
    for (var i = 0; i < inputs.length; i += 1) on[inputs[i].getAttribute("data-filter")] = inputs[i].checked;
    var nodes = document.querySelectorAll(".node");
    for (var n = 0; n < nodes.length; n += 1) {
      nodes[n].hidden = on[nodes[n].getAttribute("data-type")] === false;
    }
    var edges = document.querySelectorAll(".edge");
    for (var e = 0; e < edges.length; e += 1) {
      var from = nodeEl(edges[e].getAttribute("data-from"));
      var to = nodeEl(edges[e].getAttribute("data-to"));
      var hide = !from || !to || from.hidden || to.hidden;
      if (hide) edges[e].setAttribute("hidden", "");
      else edges[e].removeAttribute("hidden");
    }
  }

  function el(tag, text) {
    var node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }

  function show(id) {
    var node = byId[id];
    if (!node) return;
    var allBtns = document.querySelectorAll(".node");
    for (var x = 0; x < allBtns.length; x += 1) {
      allBtns[x].classList.toggle("is-selected", allBtns[x].getAttribute("data-node-id") === id);
    }
    detail.textContent = "";
    var title = el("h2", node.title);
    title.id = "detail-title";
    detail.appendChild(title);
    if (node.decisionId) {
      var ident = el("p", node.decisionId + " " + (node.verdict || ""));
      ident.id = "detail-decision";
      detail.appendChild(ident);
    }
    if (node.summary) {
      var summary = el("p", node.summary);
      summary.id = "detail-summary";
      detail.appendChild(summary);
    }
    var decisionIds = {};
    if (node.type === "decision") decisionIds[node.id] = true;
    for (var i = 0; i < map.edges.length; i += 1) {
      var edge = map.edges[i];
      if (edge.type !== "decided-by" && edge.type !== "affects") continue;
      var other = edge.from === node.id ? edge.to : edge.to === node.id ? edge.from : "";
      if (other && byId[other] && byId[other].type === "decision") decisionIds[other] = true;
    }
    var decisions = el("ul");
    decisions.id = "detail-decisions";
    for (var key in decisionIds) {
      var dec = byId[key];
      if (!dec) continue;
      var item = el("li", [dec.decisionId, dec.verdict, dec.title].filter(Boolean).join(" "));
      item.setAttribute("data-decision", dec.decisionId || "");
      decisions.appendChild(item);
    }
    detail.appendChild(el("h3", "Decisions"));
    detail.appendChild(decisions);

    var shots = (node.screenshots || []).slice();
    var shotListEl = el("ul");
    shotListEl.id = "detail-shots";
    for (var p = 0; p < shots.length; p += 1) {
      var shot = shots[p];
      var shotItem = el("li", shot);
      shotItem.setAttribute("data-shot", shot);
      var src = map.hrefs && map.hrefs[shot];
      if (src) {
        var shotBtn = document.createElement("button");
        shotBtn.type = "button";
        shotBtn.className = "detail-shot-btn";
        shotBtn.setAttribute("aria-label", "Inspect " + shot);
        var img = document.createElement("img");
        img.alt = shot;
        img.src = src;
        shotBtn.appendChild(img);
        shotItem.appendChild(shotBtn);
      }
      shotListEl.appendChild(shotItem);
    }
    detail.appendChild(el("h3", "Screenshots"));
    detail.appendChild(shotListEl);
  }

  var buttons = document.querySelectorAll(".node");
  for (var b = 0; b < buttons.length; b += 1) {
    buttons[b].addEventListener("click", function (event) {
      show(event.currentTarget.getAttribute("data-node-id"));
    });
  }
  var filters = document.querySelectorAll("[data-filter]");
  for (var c = 0; c < filters.length; c += 1) filters[c].addEventListener("change", applyFilter);

  var loopGrid = document.getElementById("loopGrid");
  var bookLoops = map.book && Array.isArray(map.book.loops) && map.book.loops.length ? map.book.loops : null;
  if (loopGrid && bookLoops) {
    function appendNote(card, text) {
      if (!text) return;
      var note = el("p");
      note.className = "note";
      var idx = String(text).indexOf("Gap:");
      if (idx >= 0) {
        note.appendChild(document.createTextNode(text.slice(0, idx)));
        note.appendChild(el("em", "Gap:"));
        note.appendChild(document.createTextNode(text.slice(idx + 4)));
      } else {
        note.textContent = text;
      }
      card.appendChild(note);
    }
    for (var bl = 0; bl < bookLoops.length; bl += 1) {
      var item = bookLoops[bl];
      if (!item || typeof item !== "object") continue;
      var bcard = el("div");
      bcard.className = "loop";
      var t = String(item.tier || item.plan || item.loopKind || "core").toLowerCase();
      var tone = (t === "free" || t === "retention") ? "free" : t === "multi-user" ? "blue" : "prem";

      var meta = el("div");
      meta.className = "loop-meta";
      var kicker = el("div");
      kicker.className = "loop-kicker";
      var idxStr = (bl + 1 < 10 ? "0" : "") + (bl + 1);
      kicker.appendChild(el("span", idxStr + (item.when ? " · " + item.when : "")));
      meta.appendChild(kicker);
      meta.appendChild(el("h3", item.name || item.title || "Loop"));
      appendNote(meta, item.note || "");
      bcard.appendChild(meta);

      var stepsList = el("ol");
      stepsList.className = "loop-steps";
      var rawSteps = Array.isArray(item.steps) ? item.steps : [];
      for (var si = 0; si < rawSteps.length; si += 1) {
        var raw = rawSteps[si];
        if (raw == null) continue;
        var stepObj = (raw && typeof raw === "object") ? raw : { t: String(raw || "") };
        var li = el("li");
        li.className = "loop-step " + (stepObj.gap ? "gap" : tone);
        var num = el("span", (si + 1 < 10 ? "0" : "") + (si + 1));
        num.className = "loop-num";
        li.appendChild(num);
        var txt = el("span", String(stepObj.t || stepObj.text || "").replace(/\\n/g, " "));
        txt.className = "loop-text";
        li.appendChild(txt);
        if (stepObj.gap) {
          var gtag = el("span", "GAP");
          gtag.className = "loop-gap-tag";
          li.appendChild(gtag);
        }
        stepsList.appendChild(li);
      }
      bcard.appendChild(stepsList);
      loopGrid.appendChild(bcard);
    }
  }

  var zoom = document.getElementById("zoom");
  var lastZoomTrigger = null;
  if (zoom) {
    zoom.addEventListener("close", function () {
      if (lastZoomTrigger && typeof lastZoomTrigger.focus === "function") {
        try { lastZoomTrigger.focus(); } catch (e) {}
        lastZoomTrigger = null;
      }
    });
  }
  document.addEventListener("click", function (event) {
    var shotBtn = event.target.closest && event.target.closest(".phone-shot-btn, .detail-shot-btn");
    var img = shotBtn ? shotBtn.querySelector("img") : (event.target.closest && event.target.closest(".phone img, #detail img"));
    if (img && zoom && typeof zoom.showModal === "function") {
      lastZoomTrigger = shotBtn || document.activeElement;
      var zimg = zoom.querySelector("img");
      zimg.src = img.src;
      zimg.alt = img.alt || "";
      zoom.showModal();
      var zClose = document.getElementById("zoom-close");
      if (zClose && typeof zClose.focus === "function") zClose.focus();
      return;
    }
    if (zoom && (event.target === zoom || event.target.id === "zoom-close" || (event.target.tagName === "IMG" && event.target.closest && event.target.closest("#zoom"))) && typeof zoom.close === "function") {
      zoom.close();
      return;
    }
    var jump = event.target.closest && event.target.closest("[data-jump-node] .cap, [data-jump-node] .phone-wire");
    if (jump) {
      var selText = window.getSelection ? window.getSelection().toString().trim() : "";
      if (selText) return;
      var card = jump.closest("[data-jump-node]");
      var nid = card && card.getAttribute("data-jump-node");
      if (nid) {
        show(nid);
        var concept = document.getElementById("concept");
        if (concept && concept.scrollIntoView) concept.scrollIntoView({ behavior: "smooth" });
      }
    }
  });
})();
`;

function relToRoot(root, file) {
  if (!file) return null;
  const rel = path.relative(root, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

export function findProjectRoot(start) {
  let dir = path.resolve(start || process.cwd());
  const stop = path.parse(dir).root;
  for (let i = 0; i < 8; i += 1) {
    if (
      fs.existsSync(path.join(dir, DEFAULT_CONFIG_FILE)) ||
      fs.existsSync(path.join(dir, DOCS_DIR))
    ) {
      return dir;
    }
    if (dir === stop) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

export function loadProductSources(root, options = {}) {
  const dir = path.resolve(root);
  const warnings = [];
  const ledgerPath = options.ledgerFile ? path.resolve(options.ledgerFile) : decisionsFile(dir);
  let decisions = [];
  if (fs.existsSync(ledgerPath)) {
    try {
      decisions = readDecisions(ledgerPath);
    } catch (err) {
      warnings.push(`ledger was not read (${err.message})`);
    }
  } else if (options.ledgerFile) {
    warnings.push(`ledger not found: ${ledgerPath}`);
  }
  const bookFile = options.bookFile ? path.resolve(options.bookFile) : docsPath(dir, PRODUCT_MAP_FILES.book);
  let book = null;
  let bookError = null;
  if (bookFile && fs.existsSync(bookFile)) {
    try {
      book = JSON.parse(fs.readFileSync(bookFile, 'utf8'));
      if (book !== null && (typeof book !== 'object' || Array.isArray(book))) {
        bookError = `product-book.json must be a JSON object (${bookFile})`;
        warnings.push(bookError);
        book = null;
      }
    } catch (err) {
      bookError = `product-book.json is not valid JSON (${err.message})`;
      warnings.push(bookError);
      book = null;
    }
  }
  return {
    productName: path.basename(dir),
    book,
    bookError,
    decisions,
    sources: {
      book: fs.existsSync(bookFile) ? relToRoot(dir, bookFile) : null,
      ledger: fs.existsSync(ledgerPath) ? relToRoot(dir, ledgerPath) : null,
    },
    warnings,
  };
}

function writeIfChanged(file, text) {
  const next = text.endsWith('\n') ? text : `${text}\n`;
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === next) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, next);
  return true;
}

export function writeProductMap(root, options = {}) {
  const dir = path.resolve(root);
  const runDir = options.runDir ? path.resolve(options.runDir) : '';
  const loaded = loadProductSources(dir, options);
  if (loaded.bookError && !options.allowInvalidBook) {
    throw new Error(loaded.bookError);
  }
  const map = buildProductMap(loaded);
  const docs = resolveDocsDir(dir);
  const jsonPath = path.join(docs, PRODUCT_MAP_FILES.json);
  const markdownPath = path.join(docs, PRODUCT_MAP_FILES.markdown);
  const htmlPath = path.join(docs, PRODUCT_MAP_FILES.html);
  const summaryPath = path.join(docs, PRODUCT_MAP_FILES.summary);
  const changed = [
    writeIfChanged(jsonPath, `${JSON.stringify(map, null, 2)}\n`),
    writeIfChanged(markdownPath, renderProductMapMarkdown(map)),
    writeIfChanged(htmlPath, renderProductMapHtml(map, { rootDir: dir, runDir })),
    writeIfChanged(summaryPath, renderProductSummary(map)),
  ].some(Boolean);
  return { map, jsonPath, markdownPath, htmlPath, summaryPath, changed };
}

export function productSummaryText(root) {
  const file = docsPath(root, PRODUCT_MAP_FILES.summary);
  if (!fs.existsSync(file)) return '';
  return fs.readFileSync(file, 'utf8');
}

function parseArgs(args) {
  const valueFlags = new Set(['dir', 'ledger', 'book', 'run-dir']);
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`unexpected argument "${arg}"`);
    const key = arg.slice(2);
    if (!valueFlags.has(key)) throw new Error(`unknown flag --${key}`);
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`--${key} requires a value`);
    if (flags[key] !== undefined) throw new Error(`duplicate --${key}`);
    flags[key] = next;
    i += 1;
  }
  return flags;
}

export async function cmdProductMap(args = []) {
  const [first, ...rest] = args;
  let sub = 'build';
  let flagArgs = args;
  if (first && !first.startsWith('-')) {
    sub = first;
    flagArgs = rest;
  }
  const flags = parseArgs(flagArgs);
  if (flags.help || sub === 'help') {
    console.log(PRODUCT_MAP_HELP);
    return;
  }
  const root = path.resolve(flags.dir || process.cwd());
  if (sub !== 'build' && sub !== 'summary') {
    throw new Error(`unknown mind-map command "${sub}". Try: ptal mind-map --help`);
  }
  const written = writeProductMap(root, {
    ledgerFile: flags.ledger || '',
    bookFile: flags.book || '',
    runDir: flags['run-dir'] || '',
  });
  if (sub === 'summary') {
    process.stdout.write(fs.readFileSync(written.summaryPath, 'utf8'));
    return;
  }
  console.log(`[ptal] product map ${written.jsonPath}`);
  console.log(`[ptal] markdown ${written.markdownPath}`);
  console.log(`[ptal] html ${written.htmlPath}`);
  console.log(`[ptal] summary ${written.summaryPath}`);
  return written;
}
