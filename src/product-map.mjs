/**
 * Product mind map for a target repo.
 *
 * `.ptal/product-map.json` is the committed model: features, screens, loops,
 * mechanics, and decision nodes linked to ledger ids (`D-0001`, not a line
 * number). Edges are `depends-on`, `part-of`, `decided-by`, and `affects`.
 * The map is seeded from `app-model.md` (understand) and `nav-graph.json`,
 * and rebuilt when a line is appended to `.ptal/decisions.jsonl`.
 *
 * `product-map.md` is the generated map. `product-summary.md` is the short
 * get-up-to-speed text. `product-map.html` opens offline: zoom, pan, filter,
 * and select a node for its decisions, findings, and screenshots.
 * Reviewers, the solution advocate, and the judge read the summary as context.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_CONFIG_FILE,
  DOCS_DIR,
  LEGACY_CONFIG_FILE,
  LEGACY_DOCS_DIR,
  docsPath,
  resolveDocsDir,
} from './config.mjs';
import {
  actionOf,
  currentDecisions,
  decisionHistory,
  decisionsFile,
  isFinalDecision,
  onDecisionsAppended,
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
  questions: 'product-questions.json',
};

const TYPE_ORDER = { feature: 0, screen: 1, loop: 2, mechanic: 3, decision: 4 };
const EDGE_ORDER = { 'depends-on': 0, 'part-of': 1, 'decided-by': 2, affects: 3 };
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
const STOP = new Set('the and for are was not but you its via after when with that this from they have does into over under only stay stays than then them your their been were will what which where while about there here also such other some more most very just like each both once upon can may all any our out off per how who why did don the'.split(' '));

const NODE_W = 200;
const NODE_H = 72;
const COL_W = 236;
const ROW_H = 88;
const PAD = 28;

const PRODUCT_MAP_HELP = `ptal product-map — mind map of features, loops, mechanics, and decisions

Usage:
  ptal product-map [build] [--dir <path>] [--run-dir <path>]
        [--nav-graph <path>] [--ledger <path>] [--app-model <path>]
  ptal product-map summary [--dir <path>] [--run-dir <path>]
  ptal product-map answer --question <text> [--dir <path>]

Writes .ptal/product-map.json, product-map.md, product-map.html, and
product-summary.md. Nodes are features, screens, loops (core, retention,
multi-user), mechanics, and decisions. A decision node uses the ledger id
(D-0001), not a line number. Edges are depends-on, part-of, decided-by, and
affects.

Seeded from .ptal/app-model.md and design-review-shots/nav-graph.json.
Journeys, scenarios, by-design.md, and findings are included when present.
Appending to .ptal/decisions.jsonl refreshes the map. summary prints the
get-up-to-speed text. answer reads only that summary file.

product-map.html opens offline. Zoom, pan, filter by node type, and select a
node to see its decisions, findings, and screenshots.

Optional .ptal/product-questions.json seeds questions. Each answer is copied
into the summary only when the summary's prose already contains it.
`;

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function slug(text) {
  const value = oneLine(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
  return value || 'item';
}

function tokens(text) {
  const out = new Set();
  for (const raw of oneLine(text).toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || STOP.has(raw)) continue;
    if (raw.length >= 3 || /^\d{2,}$/.test(raw)) out.add(raw);
  }
  return out;
}

function overlap(left, right) {
  let score = 0;
  let longest = 0;
  for (const token of left) {
    if (!right.has(token)) continue;
    score += 1;
    if (token.length > longest) longest = token.length;
  }
  return { score, longest };
}

function componentPhrase(component) {
  return String(component || '').replace(/^[#.]/, '').replace(/[-_.]+/g, ' ').trim().toLowerCase();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentionsScreen(text, screenPath) {
  if (!screenPath) return false;
  const pattern = new RegExp(`${escapeRegExp(screenPath)}(?=$|[\\s\`'".,);])`);
  if (pattern.test(text)) return true;
  const query = screenPath.includes('=') ? screenPath.slice(screenPath.indexOf('=') + 1) : '';
  return query.length >= 3 && text.includes(query);
}

function titleFrom(text) {
  const line = oneLine(text);
  const sentence = line.split(/(?<=\.)\s/)[0] || line;
  const bare = sentence.replace(/\.$/, '');
  if (bare.length <= 80) return bare;
  return `${bare.slice(0, 77).trimEnd()}...`;
}

function h2Sections(markdown) {
  const sections = [];
  let heading = '';
  let body = [];
  const flush = () => sections.push({ heading, body: body.join('\n') });
  for (const line of String(markdown || '').replace(/\r\n/g, '\n').split('\n')) {
    const match = /^## (.+)$/.exec(line);
    if (match) {
      flush();
      heading = match[1].trim();
      body = [];
    } else {
      body.push(line);
    }
  }
  flush();
  return sections;
}

function sectionBody(markdown, name) {
  const found = h2Sections(markdown).find((section) => section.heading.toLowerCase() === name.toLowerCase());
  return found ? found.body.trim() : '';
}

function namedItems(section) {
  const items = [];
  for (const line of String(section || '').split('\n')) {
    const match = /^- \*\*([^*]+)\*\*(?:\s+[—–-]\s+(.*))?$/.exec(line.trim());
    if (match) items.push({ name: match[1].trim(), note: (match[2] || '').trim() });
  }
  return items;
}

function productTitle(paragraph) {
  const named = /^(.{2,60}?) is\b/.exec(paragraph);
  if (named) return named[1].trim();
  return paragraph.slice(0, 60);
}

function addSentence(node, sentence) {
  const bit = oneLine(sentence);
  if (!bit || (node.summary && node.summary.includes(bit))) return;
  const next = node.summary ? `${node.summary} ${bit}` : bit;
  node.summary = next.length > 800 ? `${next.slice(0, 797).trimEnd()}...` : next;
}

function shotList(values) {
  const out = [];
  const seen = new Set();
  for (const value of values || []) {
    if (typeof value !== 'string' || !IMAGE_RE.test(value)) continue;
    const shot = value.replace(/\\/g, '/');
    if (seen.has(shot)) continue;
    seen.add(shot);
    out.push(shot);
  }
  return out;
}

function parseScreens(section) {
  const screens = [];
  for (const chunk of String(section || '').split(/^### /m).slice(1)) {
    const lines = chunk.split('\n');
    const header = /^`([^`]+)`\s+[—–-]\s+(.*)$/.exec(lines[0].trim());
    if (!header) continue;
    let mode = '';
    const screen = {
      path: header[1],
      title: header[2].trim() || header[1],
      roles: [],
      states: [],
      controls: [],
      links: [],
      forms: [],
    };
    for (const raw of lines.slice(1)) {
      const line = raw.trim();
      if (line === '- Controls:') {
        mode = 'controls';
        continue;
      }
      if (line === '- Links:') {
        mode = 'links';
        continue;
      }
      if (line === '- Forms not sent:') {
        mode = 'forms';
        continue;
      }
      if (line.startsWith('- Roles:')) {
        mode = '';
        for (const role of line.slice('- Roles:'.length).split(',')) {
          const name = role.trim();
          if (name && name !== '(none recorded)') screen.roles.push(name);
        }
        continue;
      }
      if (line.startsWith('- Key states:')) {
        mode = '';
        for (const state of line.slice('- Key states:'.length).split(',')) {
          const name = state.trim();
          if (name && name !== '(none recorded)') screen.states.push(name);
        }
        continue;
      }
      if (mode === 'controls') {
        const control = /^- @\S+\s+(\S+)(?:\s+"([^"]*)")?/.exec(line);
        if (control) screen.controls.push({ role: control[1], text: control[2] || '' });
        continue;
      }
      if (mode === 'links') {
        const link = /^- (GET|not sent \(([^)]+)\)) (\S+)/.exec(line);
        if (link) {
          screen.links.push({
            method: link[1] === 'GET' ? 'GET' : link[2],
            target: link[3],
            sent: link[1] === 'GET',
          });
        }
        continue;
      }
      if (mode === 'forms') {
        const form = /^- (POST|PUT|PATCH|DELETE) (\S+)/.exec(line);
        if (form) screen.forms.push({ method: form[1], target: form[2] });
      }
    }
    screens.push(screen);
  }
  return screens;
}

function parseJourneyFile(markdown) {
  const loops = [];
  const features = [];
  for (const section of h2Sections(markdown)) {
    const heading = section.heading.toLowerCase();
    const featureSection = /planted|features?/.test(heading);
    const loopSection = !featureSection && (heading === '' || /charter|journeys?|loops?/.test(heading));
    if (!featureSection && !loopSection) continue;
    for (const line of section.body.split('\n')) {
      const trimmed = line.trim();
      const numbered = /^\d+\.\s+\*\*([^*]+)\*\*(?:\s*\([^)]*\))?\s*:\s*(.+)$/.exec(trimmed);
      const dashed = /^[-*]\s+\*\*([^*]+)\*\*(?:\s*\([^)]*\))?\s*:\s*(.+)$/.exec(trimmed);
      const match = numbered || dashed;
      if (match && loopSection) {
        loops.push({ name: match[1].trim(), text: match[2].trim() });
        continue;
      }
      if (!featureSection) continue;
      const bullet = /^[-*]\s+(.+)$/.exec(trimmed);
      if (bullet) features.push(bullet[1].trim());
    }
  }
  return { loops, features };
}

function parseMechanics(markdown) {
  const mechanics = [];
  for (const section of h2Sections(markdown)) {
    if (/limitation|headless|local/.test(section.heading.toLowerCase())) continue;
    for (const line of section.body.split('\n')) {
      const bullet = /^[-*]\s+(.+)$/.exec(line.trim());
      if (bullet) mechanics.push(bullet[1].trim());
    }
  }
  return mechanics;
}

function parseScenarioLoops(markdown) {
  const loops = [];
  for (const part of String(markdown || '').replace(/\r\n/g, '\n').split(/^## /m).slice(1)) {
    const lines = part.split('\n');
    const heading = lines[0].trim();
    let id = '';
    let interaction = false;
    const actors = [];
    const effects = [];
    let inEffects = false;
    for (const line of lines.slice(1)) {
      const trimmed = line.trim();
      const idMatch = /^- Id:\s*`([^`]+)`/.exec(trimmed);
      if (idMatch) id = idMatch[1];
      if (/^- Interaction:\s*yes\b/.test(trimmed)) interaction = true;
      const actorMatch = /^- Actors:\s*(.+)$/.exec(trimmed);
      if (actorMatch) {
        for (const actor of actorMatch[1].split(',')) {
          const name = actor.trim();
          if (name) actors.push(name);
        }
      }
      if (/^### Expected effects\b/.test(trimmed)) {
        inEffects = true;
        continue;
      }
      if (inEffects && /^### /.test(trimmed)) break;
      if (inEffects) {
        const bullet = /^[-*]\s+(.+)$/.exec(trimmed);
        if (bullet) effects.push(bullet[1].trim());
      }
    }
    if (!interaction && actors.length < 2) continue;
    loops.push({
      name: id || heading.replace(/^\d+\.\s*/, ''),
      text: effects.join(' ') || heading,
      interaction: true,
    });
  }
  return loops;
}

function loopKindFor(text, { interaction = false } = {}) {
  if (interaction || /another user|other user|multi-user|sees the invite|both users/i.test(text)) return 'multi-user';
  if (/come back|retention|every day|daily|return to|again later/i.test(text)) return 'retention';
  return 'core';
}

function publicFinding(finding) {
  const out = {
    id: finding.id,
    claim: oneLine(finding.claim || ''),
    status: finding.status || '',
  };
  if (finding.screenshots?.length) out.screenshots = finding.screenshots;
  return out;
}

function publicNode(node) {
  const out = {
    id: node.id,
    type: node.type,
    title: node.title,
    summary: node.summary || node.title,
  };
  if (node.screen) out.screen = node.screen;
  if (node.loopKind) out.loopKind = node.loopKind;
  if (node.steps?.length) out.steps = node.steps;
  if (node.decisionId) out.decisionId = node.decisionId;
  if (node.verdict) out.verdict = node.verdict;
  if (node.reason) out.reason = node.reason;
  if (node.decidedBy) out.decidedBy = node.decidedBy;
  if (node.date) out.date = node.date;
  if (node.type === 'decision') out.final = Boolean(node.final);
  if (node.direction) out.direction = node.direction;
  if (node.component) out.component = node.component;
  if (node.screenshots?.length) out.screenshots = [...node.screenshots].sort();
  if (node.findings?.length) {
    out.findings = [...node.findings].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }
  if (node.evidence?.length) out.evidence = [...node.evidence];
  if (node.codeRefs?.length) out.codeRefs = [...node.codeRefs];
  return out;
}

function publicEdge(edge) {
  const out = { id: edge.id, from: edge.from, to: edge.to, type: edge.type };
  if (edge.label) out.label = edge.label;
  if (edge.count) out.count = edge.count;
  return out;
}

/**
 * Build a product map from already loaded sources. File paths are not read.
 * `questions === null` synthesizes up to five questions from the map.
 * An array is the seeded question file.
 */
export function buildProductMap({
  productName = '',
  appModel = '',
  navGraph = null,
  decisions = [],
  journeys = '',
  byDesign = '',
  scenarios = '',
  findings = [],
  designFindings = [],
  questions = null,
  sources = null,
  warnings = [],
} = {}) {
  const nodes = new Map();
  const edgeList = [];
  const edgeIds = new Set();
  const notes = [...warnings];

  function addEdge(from, to, type, extra = {}) {
    if (!from || !to || from === to || !EDGE_TYPES.includes(type)) return;
    const label = extra.label ? oneLine(extra.label) : '';
    const id = label ? `${type}|${from}|${to}|${label}` : `${type}|${from}|${to}`;
    if (edgeIds.has(id)) return;
    edgeIds.add(id);
    const edge = { id, from, to, type };
    if (label) edge.label = label;
    if (Number.isFinite(extra.count) && extra.count > 0) edge.count = extra.count;
    edgeList.push(edge);
  }

  function putNode(node) {
    let id = node.id;
    if (nodes.has(id)) {
      let n = 2;
      while (nodes.has(`${node.id}-${n}`)) n += 1;
      id = `${node.id}-${n}`;
    }
    const stored = { ...node, id, summary: node.summary || node.title };
    nodes.set(id, stored);
    return stored;
  }

  const paragraph = oneLine(sectionBody(appModel, 'Product'));
  const described = paragraph && !paragraph.startsWith('(No README');
  const product = putNode({
    id: 'feature:product',
    type: 'feature',
    title: described ? productTitle(paragraph) : (productName || 'Product'),
    summary: described ? paragraph : (productName || 'Product'),
  });

  function ensureScreen(screenPath, title) {
    const id = `screen:${screenPath}`;
    const existing = nodes.get(id);
    if (existing) {
      if (title && title !== screenPath && (existing.title === screenPath || existing.title === id)) existing.title = title;
      return existing;
    }
    const screen = putNode({
      id,
      type: 'screen',
      title: title || screenPath,
      summary: title || screenPath,
      screen: screenPath,
      screenshots: [],
      findings: [],
      _roles: [],
    });
    addEdge(screen.id, product.id, 'part-of');
    return screen;
  }

  function addFeature(title, summary, parentId) {
    const feature = putNode({
      id: `feature:${slug(title)}`,
      type: 'feature',
      title: titleFrom(title),
      summary: oneLine(summary || title),
      screenshots: [],
      findings: [],
    });
    addEdge(feature.id, parentId || product.id, 'part-of');
    return feature;
  }

  function addMechanic(id, title, summary, parentId) {
    const existing = nodes.get(id);
    if (existing) {
      addEdge(existing.id, parentId || product.id, 'part-of');
      return existing;
    }
    const mechanic = putNode({
      id,
      type: 'mechanic',
      title,
      summary: oneLine(summary || title),
    });
    addEdge(mechanic.id, parentId || product.id, 'part-of');
    return mechanic;
  }

  function addLoop(name, text, loopKind, screenIds = []) {
    const steps = oneLine(text).split(/\.\s+/).map((step) => step.replace(/\.$/, '').trim()).filter(Boolean);
    const loop = putNode({
      id: `loop:${slug(name)}`,
      type: 'loop',
      title: name,
      summary: oneLine(text),
      loopKind: LOOP_KINDS.includes(loopKind) ? loopKind : 'core',
      steps: steps.length ? steps : [oneLine(text)],
    });
    addEdge(loop.id, product.id, 'part-of');
    for (const screenId of screenIds) addEdge(loop.id, screenId, 'depends-on');
    return loop;
  }

  function homeId() {
    if (nodes.has('screen:/')) return 'screen:/';
    for (const node of nodes.values()) {
      if (node.type === 'screen') return node.id;
    }
    return product.id;
  }

  for (const parsed of parseScreens(sectionBody(appModel, 'Screens'))) {
    const screen = ensureScreen(parsed.path, parsed.title);
    screen._roles = parsed.roles;
    const bits = [];
    if (parsed.roles.length) bits.push(`Roles: ${parsed.roles.join(', ')}.`);
    if (parsed.states.length) bits.push(`Key states: ${parsed.states.join(', ')}.`);
    const labels = parsed.controls.map((control) => control.text || control.role).filter(Boolean);
    if (labels.length) bits.push(`Controls: ${labels.join(', ')}.`);
    if (bits.length) screen.summary = bits.join(' ');
    for (const control of parsed.controls) {
      if (control.role === 'link' || !control.text) continue;
      addFeature(control.text, `${control.text} on ${parsed.path}.`, screen.id);
    }
    for (const link of parsed.links) {
      if (!link.target.startsWith('/')) continue;
      if (link.sent) {
        const target = ensureScreen(link.target, link.target);
        addEdge(screen.id, target.id, 'depends-on', { label: 'link' });
      } else if (WRITE_METHODS.has(link.method)) {
        addMechanic(
          `mechanic:${slug(`${link.method}-${link.target}`)}`,
          `${link.method} ${link.target} is not sent`,
          `${link.method} ${link.target} is recorded on ${parsed.path} and discover does not send it.`,
          screen.id,
        );
      }
    }
    for (const form of parsed.forms) {
      addMechanic(
        `mechanic:${slug(`${form.method}-${form.target}`)}`,
        `${form.method} ${form.target} is not sent`,
        `${form.method} ${form.target} is a form on ${parsed.path} and discover does not send it.`,
        screen.id,
      );
    }
  }

  for (const entity of namedItems(sectionBody(appModel, 'Entities'))) {
    if (!entity.name || entity.name.startsWith('(')) continue;
    addFeature(
      entity.name,
      entity.note ? `${entity.name} — ${entity.note}` : entity.name,
      product.id,
    );
  }

  for (const permission of namedItems(sectionBody(appModel, 'Permissions'))) {
    if (!permission.name) continue;
    const mechanic = addMechanic(
      `mechanic:${slug(`${permission.name}-${permission.note || 'allows'}`)}`,
      `${permission.name} permissions`,
      permission.note ? `${permission.name} — ${permission.note}` : `${permission.name} permissions`,
      product.id,
    );
    mechanic._role = permission.name.toLowerCase();
  }

  for (const line of sectionBody(appModel, 'API').split('\n')) {
    const match = /^- (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE) (\S+)(?:\s+[—–-]\s+(.*))?$/.exec(line.trim());
    if (!match) continue;
    const note = match[3] ? match[3].trim() : '';
    addMechanic(
      `mechanic:${slug(`${match[1]}-${match[2]}`)}`,
      `${match[1]} ${match[2]}`,
      note
        ? `${match[1]} ${match[2]} — ${note}`
        : `${match[1]} ${match[2]} is declared. Discover does not call it.`,
      product.id,
    );
  }

  const journey = parseJourneyFile(journeys);
  for (const featureText of journey.features) {
    const mentioned = [...nodes.values()].find((node) => node.type === 'screen' && mentionsScreen(featureText, node.screen));
    addFeature(featureText, featureText, mentioned?.id || homeId());
  }
  for (const loop of journey.loops) {
    addLoop(loop.name, loop.text, loopKindFor(loop.text));
  }
  for (const rule of parseMechanics(byDesign)) {
    addMechanic(`mechanic:${slug(rule)}`, titleFrom(rule), rule, product.id);
  }
  for (const loop of parseScenarioLoops(scenarios)) {
    addLoop(loop.name, loop.text, 'multi-user');
  }

  const nav = navGraph && typeof navGraph === 'object' ? navGraph : null;
  const routeByNavId = new Map();
  const navNodes = Array.isArray(nav?.nodes) ? nav.nodes : [];
  const navEdges = Array.isArray(nav?.edges) ? nav.edges : [];
  for (const node of navNodes) {
    const route = typeof node?.route === 'string' ? node.route : '';
    if (node?.id) routeByNavId.set(node.id, route);
    if (!route) continue;
    const screen = ensureScreen(route, route);
    if (node.entry) addSentence(screen, 'Entry point.');
    if (node.deadEnd) addSentence(screen, 'Dead end.');
    for (const shot of shotList([node.shot])) {
      screen.screenshots = screen.screenshots || [];
      if (!screen.screenshots.includes(shot)) screen.screenshots.push(shot);
    }
  }
  for (const edge of navEdges) {
    const fromRoute = routeByNavId.get(edge?.from);
    const toRoute = routeByNavId.get(edge?.to);
    if (!fromRoute || !toRoute || !edge?.action) continue;
    const from = ensureScreen(fromRoute, fromRoute);
    const to = ensureScreen(toRoute, toRoute);
    if (from.id === to.id) {
      addLoop(`Return to ${fromRoute}`, `Returns to ${fromRoute} via ${edge.action}.`, 'retention', [from.id]);
      continue;
    }
    addEdge(from.id, to.id, 'depends-on', { label: edge.action, count: Number(edge.count) || 0 });
  }

  const screenByRoute = new Map();
  for (const node of nodes.values()) {
    if (node.type === 'screen') screenByRoute.set(node.screen, node.id);
  }
  const simpleEdges = navEdges
    .filter((edge) => edge?.from && edge?.to && edge.from !== edge.to && routeByNavId.get(edge.from) && routeByNavId.get(edge.to))
    .map((edge) => ({ from: edge.from, to: edge.to, action: edge.action || '', count: Number(edge.count) || 0 }));
  const cycles = findCycles([...routeByNavId.keys()], simpleEdges);
  for (const cycle of cycles.slice(0, 12)) {
    const routes = cycle.map((id) => routeByNavId.get(id)).filter(Boolean);
    const entry = cycle.some((id) => navNodes.find((node) => node.id === id)?.entry);
    const steps = [];
    for (let i = 0; i < cycle.length; i += 1) {
      const next = cycle[(i + 1) % cycle.length];
      const hop = simpleEdges.find((edge) => edge.from === cycle[i] && edge.to === next);
      steps.push(`${routeByNavId.get(cycle[i])} → ${routeByNavId.get(next)} via ${hop?.action || 'a transition'}`);
    }
    addLoop(routes.join(' → '), steps.join('. ') + '.', entry ? 'core' : 'retention', routes.map((route) => screenByRoute.get(route)).filter(Boolean));
  }

  // Entry → path core loops even when side cycles exist (browse → checkout while
  // a retention cycle lives elsewhere in the graph).
  const outgoing = new Map();
  for (const edge of simpleEdges) {
    if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
    outgoing.get(edge.from).push(edge);
  }
  for (const list of outgoing.values()) list.sort((a, b) => a.to.localeCompare(b.to) || a.action.localeCompare(b.action));
  const entries = navNodes.filter((node) => node.entry && routeByNavId.get(node.id)).map((node) => node.id).sort();
  for (const start of entries) {
    const pathIds = [start];
    const seen = new Set([start]);
    let cursor = start;
    while (pathIds.length < 8) {
      const next = (outgoing.get(cursor) || []).find((edge) => !seen.has(edge.to));
      if (!next) break;
      pathIds.push(next.to);
      seen.add(next.to);
      cursor = next.to;
    }
    if (pathIds.length < 2) continue;
    const routes = pathIds.map((id) => routeByNavId.get(id));
    const steps = [];
    for (let i = 0; i < pathIds.length - 1; i += 1) {
      const hop = simpleEdges.find((edge) => edge.from === pathIds[i] && edge.to === pathIds[i + 1]);
      steps.push(`${routes[i]} → ${routes[i + 1]} via ${hop?.action || 'a transition'}`);
    }
    addLoop(routes.join(' → '), steps.join('. ') + '.', 'core', routes.map((route) => screenByRoute.get(route)).filter(Boolean));
  }

  if (!described) {
    const opening = nodes.get('screen:/') || [...nodes.values()].find((node) => node.type === 'screen');
    if (opening) addSentence(product, `Opening screen: ${opening.title}.`);
  }

  for (const mechanic of nodes.values()) {
    if (!mechanic._role) continue;
    for (const screen of nodes.values()) {
      if (screen.type !== 'screen') continue;
      if ((screen._roles || []).some((role) => role.toLowerCase() === mechanic._role)) {
        addEdge(mechanic.id, screen.id, 'affects');
      }
    }
  }

  for (const loop of [...nodes.values()].filter((node) => node.type === 'loop')) {
    const text = `${loop.title} ${loop.summary}`;
    const loopTokens = tokens(text);
    const scored = [];
    for (const node of nodes.values()) {
      if (node.type !== 'feature' || node.id === product.id) continue;
      const result = overlap(loopTokens, tokens(`${node.title} ${node.summary}`));
      const phrase = componentPhrase(node.title);
      let score = result.score;
      if (phrase.length >= 4 && text.toLowerCase().includes(phrase)) score += 3;
      if (score >= 2 || result.longest >= 8) scored.push({ id: node.id, score });
    }
    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    for (const item of scored.slice(0, 6)) addEdge(loop.id, item.id, 'depends-on');
    for (const screen of nodes.values()) {
      if (screen.type !== 'screen') continue;
      const titled = screen.title && !screen.title.startsWith('/') && screen.title.length >= 4
        && text.toLowerCase().includes(screen.title.toLowerCase());
      if (mentionsScreen(text, screen.screen) || titled) addEdge(loop.id, screen.id, 'depends-on');
    }
  }

  const historyEntries = Array.isArray(decisions) ? decisions : [];
  for (const entry of currentDecisions(historyEntries)) {
    const fingerprint = entry?.fingerprint;
    if (!entry?.id || !fingerprint?.claim || !fingerprint?.screen) {
      notes.push('skipped a decision without an id, claim, or screen');
      continue;
    }
    const history = decisionHistory(historyEntries, entry.id);
    const summaryBits = [
      `${entry.verdict} (${entry.reason}) by ${entry.decided_by} on ${entry.date}.`,
      entry.rationale,
    ];
    if (isFinalDecision(entry)) summaryBits.push('Final human decision.');
    if (actionOf(entry) === 'reopen') summaryBits.push('Reopened.');
    if (history.length > 1) summaryBits.push(`History has ${history.length} lines. The current line is the last.`);
    const decision = putNode({
      id: `decision:${entry.id}`,
      type: 'decision',
      title: oneLine(fingerprint.claim),
      summary: summaryBits.filter(Boolean).join(' '),
      decisionId: entry.id,
      verdict: entry.verdict,
      reason: entry.reason,
      decidedBy: entry.decided_by,
      date: entry.date,
      final: isFinalDecision(entry),
      direction: fingerprint.direction || '',
      component: fingerprint.component || '',
      screen: fingerprint.screen,
      screenshots: shotList(entry.evidence),
      findings: [],
      evidence: Array.isArray(entry.evidence) ? entry.evidence.map((item) => String(item)) : [],
      codeRefs: Array.isArray(entry.code_refs) ? entry.code_refs.map((item) => String(item)) : [],
    });
    const screen = ensureScreen(fingerprint.screen, fingerprint.screen);
    addEdge(decision.id, screen.id, 'affects');
    const claimTokens = tokens(`${fingerprint.claim} ${fingerprint.component || ''}`);
    const phrase = componentPhrase(fingerprint.component);
    const scored = [];
    for (const node of nodes.values()) {
      if (node.id === product.id) continue;
      if (node.type !== 'feature' && node.type !== 'mechanic') continue;
      const result = overlap(claimTokens, tokens(`${node.title} ${node.summary}`));
      let score = result.score;
      if (phrase.length >= 4 && `${node.title} ${node.summary}`.toLowerCase().includes(phrase)) score += 3;
      if (score >= 2 || result.longest >= 8) scored.push({ id: node.id, score });
    }
    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    for (const item of scored.slice(0, 3)) addEdge(item.id, decision.id, 'decided-by');
  }

  const normalizedFindings = [];
  for (const raw of findings || []) normalizedFindings.push(...normalizeFinding(raw));
  const designList = Array.isArray(designFindings) ? designFindings : (designFindings?.findings || []);
  for (const raw of designList) normalizedFindings.push(...normalizeDesignFinding(raw, routeByNavId));
  for (const finding of normalizedFindings) {
    if (!finding.id && !finding.claim) continue;
    if (finding.screen && nodes.has(`screen:${finding.screen}`)) attachFinding(nodes.get(`screen:${finding.screen}`), finding);
    if (finding.decisionRef && nodes.has(`decision:${finding.decisionRef}`)) {
      attachFinding(nodes.get(`decision:${finding.decisionRef}`), finding);
    }
  }

  const publicNodes = [...nodes.values()]
    .map(publicNode)
    .sort((a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || a.id.localeCompare(b.id));
  const nodeIds = new Set(publicNodes.map((node) => node.id));
  const publicEdges = edgeList
    .filter((edge) => nodeIds.has(edge.from) && nodeIds.has(edge.to))
    .map(publicEdge)
    .sort((a, b) => EDGE_ORDER[a.type] - EDGE_ORDER[b.type]
      || a.from.localeCompare(b.from)
      || a.to.localeCompare(b.to)
      || (a.label || '').localeCompare(b.label || ''));

  const map = {
    version: PRODUCT_MAP_VERSION,
    kind: PRODUCT_MAP_KIND,
    sources: {
      appModel: sources?.appModel || null,
      navGraph: sources?.navGraph || null,
      ledger: sources?.ledger || null,
      journeys: sources?.journeys || null,
      byDesign: sources?.byDesign || null,
      scenarios: sources?.scenarios || null,
      findings: sources?.findings || null,
      questions: sources?.questions || null,
    },
    nodes: publicNodes,
    edges: publicEdges,
    questions: [],
    warnings: [...new Set(notes.filter(Boolean))].sort(),
  };
  const narrative = renderNarrative(map);
  map.questions = Array.isArray(questions)
    ? questions.map((item, index) => ({
      id: oneLine(item.id) || `q-${index + 1}`,
      question: oneLine(item.question),
      answer: oneLine(item.answer),
      supported: Boolean(item.answer) && narrative.includes(oneLine(item.answer)),
    })).filter((item) => item.question && item.answer)
    : synthesizeQuestions(map, narrative);
  assertProductMap(map);
  return map;
}

function attachFinding(node, finding) {
  node.findings = node.findings || [];
  if (node.findings.some((item) => item.id === finding.id && item.claim === finding.claim)) return;
  node.findings.push(publicFinding(finding));
  node.screenshots = node.screenshots || [];
  for (const shot of finding.screenshots || []) {
    if (!node.screenshots.includes(shot)) node.screenshots.push(shot);
  }
}

function normalizeFinding(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const fingerprint = raw.fingerprint || {};
  const shots = [
    ...(Array.isArray(raw.evidence?.screenshots) ? raw.evidence.screenshots : []),
    ...(Array.isArray(raw.screenshots) ? raw.screenshots : []),
  ];
  return [{
    id: String(raw.id || ''),
    claim: oneLine(fingerprint.claim || raw.claim || raw.observed || raw.title || ''),
    status: String(raw.status || ''),
    screen: typeof fingerprint.screen === 'string' ? fingerprint.screen : (typeof raw.screen === 'string' ? raw.screen : ''),
    decisionRef: typeof raw.decision_ref === 'string' ? raw.decision_ref : '',
    screenshots: shotList(shots),
  }];
}

function normalizeDesignFinding(raw, routeByNavId) {
  if (!raw || typeof raw !== 'object') return [];
  const routes = [];
  for (const id of raw.nodes || []) {
    const route = routeByNavId.get(id) || (String(id).startsWith('/') ? String(id) : '');
    if (route && !routes.includes(route)) routes.push(route);
  }
  const shots = shotList([raw.before, raw.after, raw.mockup]);
  return routes.map((route) => ({
    id: String(raw.id || raw.title || route),
    claim: oneLine(raw.title || raw.proposal || ''),
    status: String(raw.tier || ''),
    screen: route,
    decisionRef: '',
    screenshots: shots,
  }));
}

function findCycles(nodeIds, edges) {
  const adjacency = new Map();
  for (const id of nodeIds) adjacency.set(id, []);
  for (const edge of edges) {
    if (!adjacency.has(edge.from)) continue;
    adjacency.get(edge.from).push(edge.to);
  }
  for (const list of adjacency.values()) list.sort();
  const cycles = [];
  const seen = new Set();

  function record(path) {
    const body = path.slice(0, -1);
    if (body.length < 2 || body.length > 8) return;
    let startAt = 0;
    for (let i = 1; i < body.length; i += 1) {
      if (body[i] < body[startAt]) startAt = i;
    }
    const rotated = body.slice(startAt).concat(body.slice(0, startAt));
    const reversed = [rotated[0], ...rotated.slice(1).reverse()];
    const keyA = rotated.join('\0');
    const keyB = reversed.join('\0');
    const key = keyA < keyB ? keyA : keyB;
    if (seen.has(key)) return;
    seen.add(key);
    cycles.push(key === keyA ? rotated : reversed);
  }

  function walk(start, current, path, stack) {
    for (const next of adjacency.get(current) || []) {
      if (next === start && path.length >= 2) {
        record([...path, start]);
        continue;
      }
      if (stack.has(next) || path.length >= 8) continue;
      stack.add(next);
      path.push(next);
      walk(start, next, path, stack);
      path.pop();
      stack.delete(next);
    }
  }

  for (const start of [...nodeIds].sort()) {
    walk(start, start, [start], new Set([start]));
    if (cycles.length >= 12) break;
  }
  return cycles;
}

function synthesizeQuestions(map, narrative) {
  const picks = [];
  function add(id, question, answer) {
    const value = oneLine(answer);
    if (!value || picks.length >= 5 || !narrative.includes(value)) return;
    if (picks.some((item) => item.question === question || item.answer === value)) return;
    picks.push({ id, question, answer: value, supported: true });
  }
  const loop = map.nodes.find((node) => node.type === 'loop');
  if (loop) add(`loop-${loop.id}`, `What happens in the ${loop.title} loop?`, loop.summary);
  const mechanic = map.nodes.find((node) => node.type === 'mechanic');
  if (mechanic) add(`mechanic-${mechanic.id}`, `What rule is ${mechanic.title}?`, mechanic.title);
  const decision = map.nodes.find((node) => node.type === 'decision');
  if (decision) add(`decision-${decision.id}`, `What was the verdict on ${decision.decisionId}?`, decision.verdict);
  const screen = map.nodes.find((node) => node.type === 'screen');
  if (screen) add(`screen-${screen.id}`, `Which path is ${screen.title}?`, screen.screen);
  for (const feature of map.nodes) {
    if (feature.type !== 'feature' || feature.id === 'feature:product') continue;
    add(`feature-${feature.id}`, `What is the ${feature.title} feature?`, feature.title);
    if (picks.length >= 5) break;
  }
  return picks;
}

export function assertProductMap(map) {
  const issues = [];
  if (map?.kind !== PRODUCT_MAP_KIND) issues.push('kind must be ptal.product-map');
  if (map?.version !== PRODUCT_MAP_VERSION) issues.push('version must be 1');
  const ids = new Set();
  for (const node of map?.nodes || []) {
    if (!NODE_TYPES.includes(node.type)) issues.push(`bad node type ${node.type}`);
    if (!node.id || ids.has(node.id)) issues.push(`bad node id ${node.id}`);
    ids.add(node.id);
    if (!node.title || !node.summary) issues.push(`node ${node.id} needs a title and summary`);
    if (node.type === 'loop' && !LOOP_KINDS.includes(node.loopKind)) issues.push(`loop ${node.id} needs a loopKind`);
    if (node.type === 'decision' && !/^D-\d{4,8}$/.test(node.decisionId || '')) {
      issues.push(`decision ${node.id} needs a ledger id`);
    }
  }
  for (const edge of map?.edges || []) {
    if (!EDGE_TYPES.includes(edge.type)) issues.push(`bad edge type ${edge.type}`);
    if (!ids.has(edge.from) || !ids.has(edge.to)) issues.push(`edge ${edge.id} is dangling`);
    if (edge.from === edge.to) issues.push(`edge ${edge.id} is a self loop`);
  }
  if (!map?.nodes?.some((node) => node.id === 'feature:product')) issues.push('missing feature:product');
  if (issues.length) throw new Error(`invalid product map: ${issues.join('; ')}`);
  return true;
}

export function renderNarrative(map) {
  const lines = ['# Product summary', ''];
  const product = map.nodes.find((node) => node.id === 'feature:product');
  lines.push(product?.summary || product?.title || 'This product map has no description yet.', '');
  const sections = [
    ['Features', map.nodes.filter((node) => node.type === 'feature' && node.id !== 'feature:product')],
    ['Screens', map.nodes.filter((node) => node.type === 'screen')],
    ['Loops', map.nodes.filter((node) => node.type === 'loop')],
    ['Mechanics', map.nodes.filter((node) => node.type === 'mechanic')],
    ['Decisions', map.nodes.filter((node) => node.type === 'decision')],
  ];
  for (const [heading, items] of sections) {
    lines.push(`## ${heading}`, '');
    if (!items.length) {
      lines.push('- None yet.', '');
      continue;
    }
    for (const node of items) {
      if (node.type === 'decision') {
        const final = node.final ? ' final' : '';
        lines.push(`- **${node.decisionId}** ${node.verdict} (${node.reason})${final} — ${node.title}`);
      } else if (node.type === 'loop') {
        lines.push(`- **${node.title}** (${node.loopKind}) — ${node.summary}`);
      } else if (node.type === 'screen') {
        lines.push(`- \`${node.screen}\` **${node.title}** — ${node.summary}`);
      } else {
        lines.push(`- **${node.title}** — ${node.summary}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function renderProductSummary(map) {
  const lines = [renderNarrative(map).trimEnd(), '', '## Questions', ''];
  (map.questions || []).forEach((item, index) => {
    lines.push(`${index + 1}. ${item.question}`);
    if (item.supported !== false && item.answer) lines.push(`   ${item.answer}`);
    lines.push('');
  });
  return `${lines.join('\n').trim()}\n`;
}

/** Answer one seeded question using only the summary text. */
export function answerFromSummaryOnly(summary, question) {
  const text = String(summary || '').replace(/\r\n/g, '\n');
  const parts = text.split(/^## Questions\s*$/m);
  if (parts.length < 2) return '';
  const needle = oneLine(question);
  if (!needle) return '';
  const lines = parts[1].split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].includes(needle)) continue;
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j].trim();
      if (!line) continue;
      if (/^#{1,6}\s/.test(line) || /^\d+\.\s/.test(line)) return '';
      return line;
    }
  }
  return '';
}

export function renderProductMapMarkdown(map) {
  const lines = [
    '# Product map',
    '',
    'Generated by `ptal product-map` from the app model, the navigation graph, and the decision ledger.',
    'Open `product-map.html` offline to zoom, filter, and select a node.',
    '',
    renderNarrative(map).replace(/^# Product summary/, '## Summary').trimEnd(),
    '',
    '## Edges',
    '',
  ];
  if (!map.edges.length) lines.push('- None yet.');
  for (const edge of map.edges) {
    const label = edge.label ? ` (${edge.label})` : '';
    lines.push(`- \`${edge.from}\` ${edge.type}${label} \`${edge.to}\``);
  }
  lines.push('');
  return `${lines.join('\n').trim()}\n`;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

function collectShots(map) {
  const shots = new Set();
  for (const node of map.nodes) {
    for (const shot of node.screenshots || []) shots.add(shot);
    for (const finding of node.findings || []) {
      for (const shot of finding.screenshots || []) shots.add(shot);
    }
  }
  return [...shots];
}

export function shotHref(repoRelative) {
  const clean = String(repoRelative || '').replace(/\\/g, '/').trim();
  if (!clean || clean.startsWith('/') || clean.includes('..')) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return '';
  for (const docs of [DOCS_DIR, LEGACY_DOCS_DIR]) {
    const rel = path.posix.relative(docs, clean);
    if (rel && rel.split('/').filter((part) => part === '..').length <= 1) {
      return encodeURI(rel);
    }
  }
  return '';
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
  if (product) positions.set(product.id, { x: Math.round(width / 2 - NODE_W / 2), y: PAD });
  const startY = product ? PAD + NODE_H + 56 : PAD;
  let rows = 0;
  columns.forEach((type, index) => {
    groups[type].forEach((node, row) => {
      positions.set(node.id, { x: PAD + index * COL_W, y: startY + row * ROW_H });
      rows = Math.max(rows, row + 1);
    });
  });
  return { positions, width, height: startY + rows * ROW_H + PAD };
}

export function renderProductMapHtml(map) {
  const { positions, width, height } = layoutNodes(map.nodes);
  const hrefs = {};
  for (const shot of collectShots(map)) {
    const href = shotHref(shot);
    if (href) hrefs[shot] = href;
  }
  const edgeMarkup = map.edges.map((edge) => {
    const from = positions.get(edge.from);
    const to = positions.get(edge.to);
    if (!from || !to) return '';
    const x1 = from.x + NODE_W / 2;
    const y1 = from.y + NODE_H / 2;
    const x2 = to.x + NODE_W / 2;
    const y2 = to.y + NODE_H / 2;
    return `<line class="edge edge-${edge.type}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" data-from="${escapeHtml(edge.from)}" data-to="${escapeHtml(edge.to)}"></line>`;
  }).join('');
  const nodeMarkup = map.nodes.map((node) => {
    const pos = positions.get(node.id);
    if (!pos) return '';
    const label = node.type === 'screen' ? `${node.screen} ${node.title}` : node.title;
    return `<button type="button" class="node" data-type="${node.type}" data-node-id="${escapeHtml(node.id)}" style="left:${pos.x}px;top:${pos.y}px"><span class="node-type" aria-hidden="true">${node.type}</span><span class="node-title">${escapeHtml(label)}</span></button>`;
  }).join('');
  const data = JSON.stringify({ ...map, hrefs }).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Product mind map</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; font: 15px/1.4 system-ui, sans-serif; color: #1c1917; background: #fafaf9; }
  header { padding: 16px 20px 8px; }
  h1 { margin: 0 0 4px; font-size: 22px; }
  #toolbar { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
  button { font: inherit; }
  #filters { border: 1px solid #d6d3d1; border-radius: 8px; display: flex; gap: 10px; flex-wrap: wrap; }
  #layout { display: grid; grid-template-columns: minmax(0, 1fr) 320px; min-height: 70vh; }
  #viewport { overflow: auto; height: 72vh; border-top: 1px solid #e7e5e4; background: #fff; }
  #stage { position: relative; transform-origin: 0 0; }
  #edges { position: absolute; inset: 0; }
  .edge { stroke: #a8a29e; stroke-width: 1.5; }
  .edge-decided-by { stroke: #8a2b2b; }
  .edge-affects { stroke: #8a4b08; }
  .edge-part-of { stroke: #1d4e89; }
  .edge-depends-on { stroke: #0f6b4c; }
  .edge[hidden] { display: none; }
  .node { position: absolute; z-index: 1; width: ${NODE_W}px; height: ${NODE_H}px; box-sizing: border-box; padding: 8px 10px; border-radius: 10px; border: 2px solid #44403c; background: #fff; text-align: left; cursor: pointer; }
  .node-type { display: block; font-size: 11px; letter-spacing: 0.04em; text-transform: uppercase; color: #57534e; }
  .node-title { display: block; overflow: hidden; }
  .node[data-type="feature"] { background: #e7f0fa; border-color: #1d4e89; }
  .node[data-type="screen"] { background: #e5f6ef; border-color: #0f6b4c; }
  .node[data-type="loop"] { background: #fff4e5; border-color: #8a4b08; }
  .node[data-type="mechanic"] { background: #f3eafa; border-color: #5c3d8a; }
  .node[data-type="decision"] { background: #fdecec; border-color: #8a2b2b; }
  #detail { border-top: 1px solid #e7e5e4; border-left: 1px solid #e7e5e4; padding: 16px; overflow: auto; }
  #detail img { display: block; max-width: 100%; margin-top: 6px; }
  @media (max-width: 800px) { #layout { grid-template-columns: 1fr; } #detail { border-left: 0; } }
</style>
</head>
<body>
<header>
  <h1>Product mind map</h1>
  <p>Zoom, pan, filter, and select a node. Decisions use ledger ids.</p>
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
</header>
<div id="layout">
  <div id="viewport">
    <div id="stage" data-scale="1" data-x="0" data-y="0" style="width:${width}px;height:${height}px">
      <svg id="edges" width="${width}" height="${height}">${edgeMarkup}</svg>
      ${nodeMarkup}
    </div>
  </div>
  <aside id="detail"><p id="detail-empty">Select a node to see its decisions, findings, and screenshots.</p></aside>
</div>
<script type="application/json" id="product-map-data">${data}</script>
<script>
${CLIENT_JS}
</script>
</body>
</html>
`;
}

const CLIENT_JS = `
"use strict";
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
  event.preventDefault();
  zoomBy(event.deltaY < 0 ? 0.2 : -0.2);
}, { passive: false });
viewport.addEventListener("pointerdown", function (event) {
  if (event.target.closest && event.target.closest(".node")) return;
  drag = { x: event.clientX, y: event.clientY, panX: panX, panY: panY };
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
  var findings = node.findings || [];
  var findingList = el("ul");
  findingList.id = "detail-findings";
  var shots = (node.screenshots || []).slice();
  for (var f = 0; f < findings.length; f += 1) {
    var finding = findings[f];
    var row = el("li", [finding.id, finding.status, finding.claim].filter(Boolean).join(" "));
    row.setAttribute("data-finding", finding.id || "");
    findingList.appendChild(row);
    var extra = finding.screenshots || [];
    for (var s = 0; s < extra.length; s += 1) {
      if (shots.indexOf(extra[s]) === -1) shots.push(extra[s]);
    }
  }
  detail.appendChild(el("h3", "Findings"));
  detail.appendChild(findingList);
  var shotList = el("ul");
  shotList.id = "detail-shots";
  for (var p = 0; p < shots.length; p += 1) {
    var shot = shots[p];
    var shotItem = el("li", shot);
    shotItem.setAttribute("data-shot", shot);
    var src = map.hrefs && map.hrefs[shot];
    if (src) {
      var img = document.createElement("img");
      img.alt = shot;
      img.src = src;
      shotItem.appendChild(img);
    }
    shotList.appendChild(shotItem);
  }
  detail.appendChild(el("h3", "Screenshots"));
  detail.appendChild(shotList);
}

var buttons = document.querySelectorAll(".node");
for (var b = 0; b < buttons.length; b += 1) {
  buttons[b].addEventListener("click", function (event) {
    show(event.currentTarget.getAttribute("data-node-id"));
  });
}
var filters = document.querySelectorAll("[data-filter]");
for (var c = 0; c < filters.length; c += 1) filters[c].addEventListener("change", applyFilter);
`;

function relToRoot(root, file) {
  if (!file) return null;
  const rel = path.relative(root, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function newestExisting(files) {
  const found = [];
  const seen = new Set();
  for (const file of files) {
    if (!file || seen.has(file)) continue;
    seen.add(file);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) found.push(file);
  }
  found.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs || a.localeCompare(b));
  return found[0] || '';
}

function preferExisting(files) {
  for (const file of files) {
    if (file && fs.existsSync(file) && fs.statSync(file).isFile()) return file;
  }
  return '';
}

function runCandidates(root, tail) {
  const files = [];
  for (const docs of [DOCS_DIR, LEGACY_DOCS_DIR]) {
    files.push(path.join(root, docs, 'runs', 'current', tail));
    const runs = path.join(root, docs, 'runs');
    if (fs.existsSync(runs)) {
      for (const name of fs.readdirSync(runs)) files.push(path.join(runs, name, tail));
    }
  }
  return files;
}

function readJsonFile(file, warnings, label) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    warnings.push(`${label} is not JSON (${err.message})`);
    return null;
  }
}

function readJsonlFile(file, warnings, label) {
  if (!file || !fs.existsSync(file)) return [];
  const out = [];
  fs.readFileSync(file, 'utf8').split(/\n/).forEach((line, index) => {
    if (!line.trim()) return;
    try {
      out.push(JSON.parse(line));
    } catch (err) {
      warnings.push(`${label}:${index + 1} is not JSON (${err.message})`);
    }
  });
  return out;
}

function readQuestionFile(file, warnings) {
  if (!file || !fs.existsSync(file)) return null;
  const data = readJsonFile(file, warnings, 'product-questions.json');
  if (!data) return [];
  const list = Array.isArray(data) ? data : data.questions;
  if (!Array.isArray(list)) {
    warnings.push('product-questions.json needs a questions array');
    return [];
  }
  return list.filter((item) => item && typeof item.question === 'string' && typeof item.answer === 'string');
}

function withRepoShots(nav, navFile, root) {
  if (!nav || !navFile) return nav;
  const dir = path.dirname(navFile);
  const nodes = (nav.nodes || []).map((node) => {
    if (!node?.shot || String(node.shot).includes('/')) return node;
    const rel = relToRoot(root, path.join(dir, node.shot));
    return rel ? { ...node, shot: rel } : node;
  });
  return { ...nav, nodes };
}

export function findProjectRoot(start) {
  let dir = path.resolve(start || process.cwd());
  const stop = path.parse(dir).root;
  for (let i = 0; i < 8; i += 1) {
    if (
      fs.existsSync(path.join(dir, DEFAULT_CONFIG_FILE)) ||
      fs.existsSync(path.join(dir, LEGACY_CONFIG_FILE)) ||
      fs.existsSync(path.join(dir, DOCS_DIR)) ||
      fs.existsSync(path.join(dir, LEGACY_DOCS_DIR))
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

function rootFromLedger(ledgerFile) {
  const file = path.resolve(String(ledgerFile || ''));
  if (path.basename(file) !== 'decisions.jsonl') return null;
  const parent = path.dirname(file);
  const base = path.basename(parent);
  if (base !== DOCS_DIR && base !== LEGACY_DOCS_DIR) return null;
  return path.dirname(parent);
}

export function loadProductSources(root, options = {}) {
  const dir = path.resolve(root);
  const warnings = [];
  const runDir = options.runDir ? path.resolve(options.runDir) : '';
  let navFile = '';
  if (options.navGraph) {
    const requested = path.resolve(options.navGraph);
    if (fs.existsSync(requested)) navFile = requested;
    else warnings.push(`nav graph not found: ${requested}`);
  } else {
    navFile = preferExisting([
      runDir ? path.join(runDir, 'design-review-shots', 'nav-graph.json') : '',
      ...runCandidates(dir, path.join('design-review-shots', 'nav-graph.json')),
      path.join(dir, 'design-review-shots', 'nav-graph.json'),
    ]) || newestExisting(runCandidates(dir, path.join('design-review-shots', 'nav-graph.json')));
  }
  const appModelFile = options.appModel
    ? path.resolve(options.appModel)
    : preferExisting([
      docsPath(dir, 'app-model.md'),
      runDir ? path.join(runDir, 'app-model.md') : '',
    ]);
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
  const findingsFile = preferExisting([
    navFile ? path.join(path.dirname(path.dirname(navFile)), 'findings.jsonl') : '',
    runDir ? path.join(runDir, 'findings.jsonl') : '',
    ...runCandidates(dir, 'findings.jsonl'),
  ]);
  const designFile = navFile ? path.join(path.dirname(navFile), 'design-findings.json') : '';
  const journeysFile = docsPath(dir, 'journeys.md');
  const byDesignFile = docsPath(dir, 'by-design.md');
  const scenarioFile = preferExisting([
    runDir ? path.join(runDir, 'scenarios.md') : '',
    docsPath(dir, 'scenarios.md'),
    ...runCandidates(dir, 'scenarios.md'),
  ]);
  const questionFile = docsPath(dir, PRODUCT_MAP_FILES.questions);
  const nav = withRepoShots(readJsonFile(navFile, warnings, 'nav graph'), navFile, dir);
  return {
    productName: path.basename(dir),
    appModel: appModelFile && fs.existsSync(appModelFile) ? fs.readFileSync(appModelFile, 'utf8') : '',
    navGraph: nav,
    decisions,
    journeys: fs.existsSync(journeysFile) ? fs.readFileSync(journeysFile, 'utf8') : '',
    byDesign: fs.existsSync(byDesignFile) ? fs.readFileSync(byDesignFile, 'utf8') : '',
    scenarios: scenarioFile ? fs.readFileSync(scenarioFile, 'utf8') : '',
    findings: readJsonlFile(findingsFile, warnings, 'findings'),
    designFindings: readJsonFile(designFile, warnings, 'design findings'),
    questions: readQuestionFile(questionFile, warnings),
    sources: {
      appModel: relToRoot(dir, appModelFile),
      navGraph: relToRoot(dir, navFile),
      ledger: fs.existsSync(ledgerPath) ? relToRoot(dir, ledgerPath) : null,
      journeys: fs.existsSync(journeysFile) ? relToRoot(dir, journeysFile) : null,
      byDesign: fs.existsSync(byDesignFile) ? relToRoot(dir, byDesignFile) : null,
      scenarios: relToRoot(dir, scenarioFile),
      findings: relToRoot(dir, findingsFile),
      questions: fs.existsSync(questionFile) ? relToRoot(dir, questionFile) : null,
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
  const loaded = loadProductSources(dir, options);
  const map = buildProductMap(loaded);
  const docs = resolveDocsDir(dir);
  const jsonPath = path.join(docs, PRODUCT_MAP_FILES.json);
  const markdownPath = path.join(docs, PRODUCT_MAP_FILES.markdown);
  const htmlPath = path.join(docs, PRODUCT_MAP_FILES.html);
  const summaryPath = path.join(docs, PRODUCT_MAP_FILES.summary);
  const changed = [
    writeIfChanged(jsonPath, `${JSON.stringify(map, null, 2)}\n`),
    writeIfChanged(markdownPath, renderProductMapMarkdown(map)),
    writeIfChanged(htmlPath, renderProductMapHtml(map)),
    writeIfChanged(summaryPath, renderProductSummary(map)),
  ].some(Boolean);
  return { map, jsonPath, markdownPath, htmlPath, summaryPath, changed };
}

export function refreshProductMapNear(startDir, options = {}) {
  const root = findProjectRoot(startDir);
  if (!root) return null;
  return writeProductMap(root, options);
}

export function productSummaryText(root) {
  const file = docsPath(root, PRODUCT_MAP_FILES.summary);
  if (!fs.existsSync(file)) return '';
  return fs.readFileSync(file, 'utf8');
}

function parseArgs(args) {
  const valueFlags = new Set(['dir', 'run-dir', 'nav-graph', 'ledger', 'app-model', 'question']);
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
  if (sub === 'answer') {
    if (!flags.question) throw new Error('product-map answer requires --question <text>');
    const summary = productSummaryText(root);
    if (!summary) {
      throw new Error(`product summary not found at ${docsPath(root, PRODUCT_MAP_FILES.summary)}. Run ptal product-map first.`);
    }
    const answer = answerFromSummaryOnly(summary, flags.question);
    if (!answer) throw new Error('the summary does not answer that question');
    console.log(answer);
    return;
  }
  if (sub !== 'build' && sub !== 'summary') {
    throw new Error(`unknown product-map command "${sub}". Try: ptal product-map --help`);
  }
  const written = writeProductMap(root, {
    runDir: flags['run-dir'] || '',
    navGraph: flags['nav-graph'] || '',
    ledgerFile: flags.ledger || '',
    appModel: flags['app-model'] || '',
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

onDecisionsAppended((ledgerFile) => {
  const root = rootFromLedger(ledgerFile);
  if (!root) return;
  writeProductMap(root);
});
