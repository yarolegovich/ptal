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
  docsPath,
  resolveDocsDir,
} from './config.mjs';
import { EDITORIAL_DARK_TOKENS_CSS } from './ui-shared.mjs';
import { escapeHtml, resolveContainedFile } from './utils.mjs';
import {
  actionOf,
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
  questions: 'product-questions.json',
  book: 'product-book.json',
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

const PRODUCT_MAP_HELP = `ptal mind-map — build or print the product mind map (on-demand only)

Usage:
  ptal mind-map [build] [--dir <path>] [--run-dir <path>]
        [--nav-graph <path>] [--ledger <path>] [--app-model <path>]
  ptal mind-map summary [--dir <path>] [--run-dir <path>]

Writes .ptal/product-map.json, product-map.md, product-map.html, and
product-summary.md. Nodes are features, screens, loops (core, retention,
multi-user), mechanics, and decisions (ledger id D-0001). Edges are
depends-on, part-of, decided-by, and affects.

Seeded from .ptal/app-model.md and design-review-shots/nav-graph.json when
present. Never runs automatically during qa, design, redesign, or decision
appends; invoke explicitly via /ptal-mind-map.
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
  book = null,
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
      book: sources?.book || null,
    },
    book: book && typeof book === 'object' && !Array.isArray(book) ? book : null,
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
    'Generated by `ptal mind-map` from the app model, the navigation graph, and the decision ledger.',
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

function collectShots(map) {
  const shots = new Set();
  for (const node of map.nodes) {
    for (const shot of node.screenshots || []) shots.add(shot);
    for (const finding of node.findings || []) {
      for (const shot of finding.screenshots || []) shots.add(shot);
    }
  }
  const book = map.book;
  if (book && typeof book === 'object') {
    for (const item of book.firstRun || []) {
      if (typeof item?.shot === 'string' && item.shot.trim()) shots.add(item.shot.trim());
    }
    for (const group of book.surfaces || []) {
      for (const item of group?.items || []) {
        if (typeof item?.shot === 'string' && item.shot.trim()) shots.add(item.shot.trim());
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

function routeGroupKey(route) {
  const clean = String(route || '/').split('?')[0].split('#')[0].trim();
  if (!clean || clean === '/') return 'Overview · /';
  const seg = clean.replace(/^\/+/, '').split('/')[0];
  return seg ? `/${seg}` : 'Overview · /';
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
  const cols = Array.isArray(flow?.columns) ? flow.columns.slice(0, 4) : [];
  if (!cols.length) return '';
  const colW = 196;
  const colGap = 62;
  const startX = 20;
  const headerY = 28;
  const topY = 50;
  const nodeH = 52;
  const nodeGap = 14;
  const maxRows = Math.max(
    1,
    ...cols.map((c) => (Array.isArray(c.nodes) ? c.nodes.length : 0) + (c.rails ? 1 : 0)),
  );
  const bodyH = topY + maxRows * (nodeH + nodeGap) + (flow.feedback ? 74 : 24);
  const svgW = Math.max(880, startX * 2 + cols.length * colW + (cols.length - 1) * colGap);

  const colPositions = cols.map((col, ci) => {
    const x = startX + ci * (colW + colGap);
    const items = (Array.isArray(col.nodes) ? col.nodes : []).map((n, ri) => ({
      ...n,
      x,
      y: topY + ri * (nodeH + nodeGap),
      w: colW,
      h: nodeH,
    }));
    const rails = col.rails
      ? {
          ...col.rails,
          x,
          y: topY + items.length * (nodeH + nodeGap) + 6,
          w: colW,
          h: 58,
        }
      : null;
    return { heading: col.heading || '', x, items, rails };
  });

  const parts = [];
  parts.push(`<svg class="cmap" viewBox="0 0 ${svgW} ${bodyH}" role="img" aria-label="${escapeHtml(flow.title || 'Concept map')}">`);
  parts.push(
    `<defs>
      <marker id="cf-ah" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L8 4 L0 8 z" fill="#5a574e"/></marker>
      <marker id="cf-ahg" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L8 4 L0 8 z" fill="#D9C49B"/></marker>
      <marker id="cf-ahf" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L8 4 L0 8 z" fill="#8FB8A3"/></marker>
    </defs>`,
  );

  for (const col of colPositions) {
    parts.push(`<text class="col" x="${col.x}" y="${headerY}">${escapeHtml(String(col.heading).toUpperCase())}</text>`);
  }

  // Edges between adjacent columns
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

  // Feedback loop from last column back to first column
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

  // Nodes + optional safety rails box
  for (const col of colPositions) {
    for (const item of col.items) {
      const tierCls = item.tier ? ` ${escapeHtml(item.tier)}` : '';
      const subText = item.sub ? `<text class="s" x="${item.x + 12}" y="${item.y + 39}">${escapeHtml(String(item.sub).slice(0, 32))}</text>` : '';
      const titleY = item.sub ? item.y + 22 : item.y + 30;
      parts.push(
        `<g class="cf-node${tierCls}"><rect x="${item.x}" y="${item.y}" width="${item.w}" height="${item.h}" rx="12"/><text class="t" x="${item.x + 12}" y="${titleY}">${escapeHtml(String(item.title || '').slice(0, 28))}</text>${subText}</g>`,
      );
    }
    if (col.rails) {
      const r = col.rails;
      const lastItem = col.items[col.items.length - 1];
      if (lastItem) {
        parts.push(`<path class="e" d="M${r.x + Math.round(r.w / 2)} ${r.y} L${r.x + Math.round(r.w / 2)} ${lastItem.y + lastItem.h + 2}" style="stroke-dasharray:3 3"/>`);
      }
      parts.push(
        `<g class="cf-node rails"><rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="12" style="stroke-dasharray:4 3"/><text class="t" x="${r.x + 12}" y="${r.y + 22}">${escapeHtml(String(r.title || 'Safety rails').slice(0, 28))}</text><text class="s" x="${r.x + 12}" y="${r.y + 40}">${escapeHtml(String(r.sub || '').slice(0, 34))}</text></g>`,
      );
    }
  }

  parts.push('</svg>');
  return parts.join('');
}

function inferFirstRun(screens, edges) {
  const byId = new Map(screens.map((s) => [s.id, s]));
  const entry = screens.find((s) => /entry point/i.test(s.summary || '')) || screens[0];
  if (!entry) return [];
  const chain = [entry];
  const seen = new Set([entry.id]);
  let cursor = entry.id;
  while (chain.length < 7) {
    const nextEdge = edges.find((e) => e.type === 'depends-on' && e.from === cursor && byId.has(e.to) && !seen.has(e.to));
    if (!nextEdge) break;
    const nextNode = byId.get(nextEdge.to);
    chain.push(nextNode);
    seen.add(nextNode.id);
    cursor = nextNode.id;
  }
  return chain.length >= 2
    ? chain.map((s) => ({
        title: s.title || s.screen,
        caption: s.screen || '',
        shot: (s.screenshots || [])[0] || '',
        nodeId: s.id,
      }))
    : [];
}

function renderBookPhoneCard(item, hrefs) {
  const href = item.shot && hrefs[item.shot] ? hrefs[item.shot] : '';
  const media = href
    ? `<img src="${escapeHtml(href)}" alt="${escapeHtml(item.title || '')}" loading="lazy">`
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
  if (mech.plans && Array.isArray(mech.plans.rows) && mech.plans.rows.length) {
    const tiers = Array.isArray(mech.plans.tiers) && mech.plans.tiers.length ? mech.plans.tiers : ['Free', 'Paid'];
    const rows = mech.plans.rows
      .map((r) => {
        const vals = (r.values || [])
          .map((v, idx) => {
            const str = String(v ?? '');
            const cls = /lock|no|—|-/i.test(str) ? 'no' : idx === 0 ? 'yes' : 'yesp';
            return `<td class="c ${cls}">${escapeHtml(str)}</td>`;
          })
          .join('');
        return `<tr><td>${escapeHtml(r.feature || '')}</td>${vals}</tr>`;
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
  if (mech.pipeline && Array.isArray(mech.pipeline.stages) && mech.pipeline.stages.length) {
    const stages = mech.pipeline.stages
      .map((st) => `<div><b>${escapeHtml(st.title || '')}</b><span>${escapeHtml(st.detail || '')}</span></div>`)
      .join('<i>→</i>');
    sideStack.push(
      `<div class="panel">
        <h3 style="margin-bottom:12px">${escapeHtml(mech.pipeline.title || 'How a result gets made')}</h3>
        <div class="pipe">${stages}</div>
        ${mech.pipeline.footnote ? `<p class="muted" style="font-size:0.8rem;margin-top:10px">${escapeHtml(mech.pipeline.footnote)}</p>` : ''}
      </div>`,
    );
  }
  if (mech.invariants && Array.isArray(mech.invariants.items) && mech.invariants.items.length) {
    sideStack.push(
      `<div class="panel">
        <h3 style="margin-bottom:12px">${escapeHtml(mech.invariants.title || 'Invariants & efficiency')}</h3>
        <ul class="rails">${mech.invariants.items.map((it) => `<li>${escapeHtml(it)}</li>`).join('')}</ul>
      </div>`,
    );
  }

  const out = [];
  if (topBlocks.length || sideStack.length) {
    out.push(`<div class="mech" style="margin-bottom:14px">${topBlocks.join('')}${sideStack.length ? `<div class="stack">${sideStack.join('')}</div>` : ''}</div>`);
  }
  if (Array.isArray(mech.limits) && mech.limits.length) {
    out.push(
      `<div class="panel" style="margin-bottom:14px">
        <h3 style="margin-bottom:12px">Limits &amp; rate guards</h3>
        <div class="guards">${mech.limits.map((g) => `<div class="guard"><b>${escapeHtml(String(g.value ?? ''))}</b><span>${escapeHtml(g.label || '')}</span></div>`).join('')}</div>
      </div>`,
    );
  }
  if (mech.neverDoes && Array.isArray(mech.neverDoes.items) && mech.neverDoes.items.length) {
    out.push(
      `<div class="panel" style="margin-bottom:14px">
        <h3 style="margin-bottom:12px">${escapeHtml(mech.neverDoes.title || 'Hard guardrails')}</h3>
        <ul class="rails">${mech.neverDoes.items.map((it) => `<li>${escapeHtml(it)}</li>`).join('')}</ul>
      </div>`,
    );
  }
  return out.join('');
}

function renderCadenceHtml(cadence) {
  if (!Array.isArray(cadence) || !cadence.length) return '';
  const cols = cadence.map((col) => {
    const chips = (col.chips || [])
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
      <div class="cadence" style="grid-template-columns:repeat(${cadence.length},minmax(150px,1fr))">${cols}</div>
    </div>
  </section>`;
}

const IMAGE_MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function resolveShotSrc(shot, rootDir = '') {
  if (rootDir) {
    const clean = String(shot || '').replace(/\\/g, '/').trim();
    const ext = path.extname(clean).toLowerCase();
    const mime = IMAGE_MIME_MAP[ext];
    if (mime) {
      const candidate = resolveContainedFile(rootDir, clean);
      if (candidate) {
        try {
          const stat = fs.statSync(candidate);
          if (stat.size <= 2 * 1024 * 1024) {
            return `data:${mime};base64,${fs.readFileSync(candidate).toString('base64')}`;
          }
        } catch {
          // fall back to relative href
        }
      }
    }
  }
  return shotHref(shot);
}

export function renderProductMapHtml(map, options = {}) {
  const { positions, width, height, columnMeta, colHeaderY } = layoutNodes(map.nodes);
  const rootDir = options?.rootDir ? path.resolve(options.rootDir) : '';
  const hrefs = {};
  for (const shot of collectShots(map)) {
    const href = resolveShotSrc(shot, rootDir);
    if (href) hrefs[shot] = href;
  }
  const book = map.book && typeof map.book === 'object' ? map.book : null;
  const colHeaders = columnMeta.map((col) => (
    `<text class="col-hdr" x="${col.x + 2}" y="${colHeaderY}">${escapeHtml(col.type.toUpperCase())}S · ${col.count}</text>`
  )).join('');

  const edgeMarkup = map.edges.map((edge) => {
    const from = positions.get(edge.from);
    const to = positions.get(edge.to);
    if (!from || !to) return '';
    const sameCol = Math.abs(from.x - to.x) < 4;
    let d;
    if (sameCol) {
      const x = from.x + NODE_W;
      const y1 = from.y + NODE_H / 2;
      const y2 = to.y + NODE_H / 2;
      const bend = 26;
      d = `M${x} ${y1} C ${x + bend} ${y1}, ${x + bend} ${y2}, ${x} ${y2}`;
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

  const nodeMarkup = map.nodes.map((node) => {
    const pos = positions.get(node.id);
    if (!pos) return '';
    const label = node.type === 'screen' ? `${node.screen} ${node.title}` : node.title;
    const isCore = node.id === 'feature:product';
    return `<button type="button" class="node${isCore ? ' is-core' : ''}" data-type="${escapeHtml(node.type)}" data-node-id="${escapeHtml(node.id)}" style="left:${pos.x}px;top:${pos.y}px"><span class="node-type" aria-hidden="true">${escapeHtml(node.decisionId || node.type)}</span><span class="node-title">${escapeHtml(label)}</span></button>`;
  }).join('');

  const productNode = map.nodes.find((n) => n.id === 'feature:product');
  const productName = map.product || map.productName || productNode?.title || 'Product';
  const headlineHtml = book?.headline
    ? escapeHtml(book.headline).replace(/\n/g, '<br>')
    : escapeHtml(productName);
  const lede = book?.lede
    || productNode?.summary
    || `${productName} overview: screens, user loops, core features, mechanics, and recorded product decisions.`;

  const features = map.nodes.filter((n) => n.type === 'feature' && n.id !== 'feature:product');
  const screens = map.nodes.filter((n) => n.type === 'screen');
  const loops = map.nodes.filter((n) => n.type === 'loop');
  const bookLoops = Array.isArray(book?.loops) && book.loops.length ? book.loops : null;
  const mechanics = map.nodes.filter((n) => n.type === 'mechanic');
  const decisions = map.nodes.filter((n) => n.type === 'decision');
  const questions = Array.isArray(map.questions) ? map.questions : [];
  const hasCadence = Array.isArray(book?.cadence) && book.cadence.length > 0;
  const conceptFlowSvg = book?.conceptFlow ? renderConceptFlowSvg(book.conceptFlow) : '';

  const heroStats = Array.isArray(book?.stats) && book.stats.length
    ? book.stats.map((s) => `<div><b>${escapeHtml(String(s.value ?? ''))}</b><span>${escapeHtml(s.label || '')}</span></div>`).join('')
    : [
        `<div><b>${features.length}</b><span>features</span></div>`,
        `<div><b>${screens.length}</b><span>screens</span></div>`,
        `<div><b>${bookLoops ? bookLoops.length : loops.length}</b><span>user loops</span></div>`,
        `<div><b>${mechanics.length}</b><span>mechanics &amp; rules</span></div>`,
        `<div><b>${decisions.length}</b><span>recorded decisions</span></div>`,
      ].join('');

  const firstRunItems = Array.isArray(book?.firstRun) && book.firstRun.length
    ? book.firstRun
    : inferFirstRun(screens, map.edges);
  const firstRunHtml = firstRunItems.length
    ? `<div class="panel" style="margin-bottom:16px">
        <div class="tab-head" style="margin-bottom:12px"><h3>${escapeHtml(book?.firstRunTitle || 'First run')}</h3><small>${escapeHtml(book?.firstRunSubtitle || 'entry flow from first interaction')}</small></div>
        <div class="scroll-x"><div class="flow">${firstRunItems.map((it) => renderBookPhoneCard(it, hrefs)).join('<span class="arrow">→</span>')}</div></div>
      </div>`
    : '';

  let screenTabsHtml = '';
  if (Array.isArray(book?.surfaces) && book.surfaces.length) {
    screenTabsHtml = book.surfaces
      .map((grp) => {
        const items = Array.isArray(grp.items) ? grp.items : [];
        return `<div class="tab"><div class="tab-head"><h3>${escapeHtml(grp.group || 'Area')}</h3><small>${escapeHtml(grp.subtitle || `${items.length} surface${items.length === 1 ? '' : 's'}`)}</small></div><div class="grid">${items.map((it) => renderBookPhoneCard(it, hrefs)).join('')}</div></div>`;
      })
      .join('');
  } else {
    const screenGroups = new Map();
    for (const scr of screens) {
      const key = routeGroupKey(scr.screen);
      if (!screenGroups.has(key)) screenGroups.set(key, []);
      screenGroups.get(key).push(scr);
    }
    screenTabsHtml = [...screenGroups.entries()].map(([group, list]) => {
      const cards = list.map((scr) => {
        const firstShot = (scr.screenshots || []).find((s) => hrefs[s]);
        const media = firstShot
          ? `<img src="${escapeHtml(hrefs[firstShot])}" alt="${escapeHtml(scr.title || scr.screen)}" loading="lazy">`
          : `<div class="phone-wire"><span>${escapeHtml(scr.screen || '/')}</span><small>${escapeHtml(scr.title || '')}</small></div>`;
        const badges = [];
        if (scr.findings?.length) badges.push(`<span class="pill gap">${scr.findings.length} finding${scr.findings.length === 1 ? '' : 's'}</span>`);
        return `<div class="phone" data-jump-node="${escapeHtml(scr.id)}">${media}${badges.join('')}<div class="cap"><b>${escapeHtml(scr.title || scr.screen)}</b><span>${escapeHtml(scr.screen || '')}</span></div></div>`;
      }).join('');
      return `<div class="tab"><div class="tab-head"><h3>${escapeHtml(group)}</h3><small>${list.length} screen${list.length === 1 ? '' : 's'}</small></div><div class="grid">${cards}</div></div>`;
    }).join('');
  }

  const cadenceHtml = renderCadenceHtml(book?.cadence);
  const bookMechanicsHtml = renderBookMechanicsHtml(book?.mechanics);
  const mechNum = hasCadence ? '05' : '04';

  const decisionRows = decisions.map((dec) => {
    const v = String(dec.verdict || 'undecided').toLowerCase();
    const cls = v.startsWith('accept') ? 'free' : v === 'reject' ? 'gap' : 'prem';
    return `<tr><td><code>${escapeHtml(dec.decisionId || dec.id)}</code></td><td><b>${escapeHtml(dec.title)}</b></td><td><span class="pill ${cls}">${escapeHtml(dec.verdict || 'undecided')}</span></td><td class="muted">${escapeHtml(dec.summary || '')}</td></tr>`;
  }).join('');

  const data = JSON.stringify({ ...map, hrefs }).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Product mind map</title>
<style>
  :root {
    ${EDITORIAL_DARK_TOKENS_CSS}
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.55 var(--body); padding: 0 18px 96px; -webkit-font-smoothing: antialiased; }
  .wrap { max-width: 1180px; margin: 0 auto; }
  h1, h2, h3 { font-family: var(--display); font-weight: 400; margin: 0; }
  h1 { font-size: clamp(2.1rem, 5vw, 3.6rem); line-height: 1.06; letter-spacing: -0.01em; }
  h2 { font-size: clamp(1.5rem, 3vw, 2.05rem); line-height: 1.15; }
  h3 { font-size: 1.18rem; }
  p { margin: 0; }
  code { font-family: var(--mono); font-size: 12px; color: var(--gold); }
  .eyebrow { font: 600 0.7rem/1 var(--body); letter-spacing: 0.16em; text-transform: uppercase; color: var(--muted); }
  .muted { color: var(--muted); }

  nav.toc {
    position: sticky; top: 0; z-index: 10;
    background: rgba(11, 11, 10, 0.88);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--line);
    margin: 0 -18px; padding: 11px 18px;
  }
  nav.toc .wrap { display: flex; gap: 6px 20px; align-items: center; flex-wrap: wrap; }
  nav.toc b { font: 500 0.98rem var(--display); letter-spacing: 0.14em; margin-right: 8px; text-transform: uppercase; }
  nav.toc a { color: var(--muted); text-decoration: none; font-size: 0.85rem; }
  nav.toc a:hover { color: var(--ink); }

  header.hero { padding: 56px 0 32px; display: grid; gap: 16px; }
  .hero p.lede { font-size: 1.08rem; color: var(--muted); max-width: 62ch; }
  .stats {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: 1px; background: var(--line); border: 1px solid var(--line);
    border-radius: 14px; overflow: hidden; margin-top: 8px;
  }
  .stats div { background: var(--raised); padding: 16px 18px; }
  .stats b { display: block; font: 400 1.85rem/1.1 var(--display); color: var(--gold); }
  .stats span { font-size: 0.82rem; color: var(--muted); }

  section { padding: 48px 0 8px; border-top: 1px solid var(--line); margin-top: 36px; scroll-margin-top: 56px; }
  .sec-head { display: grid; gap: 7px; margin-bottom: 22px; }
  .pill {
    display: inline-flex; align-items: center; gap: 5px;
    font: 600 0.64rem/1 var(--body); letter-spacing: 0.1em; text-transform: uppercase;
    padding: 5px 8px; border-radius: 999px; border: 1px solid var(--line);
    color: var(--muted); white-space: nowrap;
  }
  .pill.free { color: var(--free); border-color: rgba(143, 184, 163, 0.45); background: var(--free-soft); }
  .pill.prem { color: var(--gold); border-color: rgba(217, 196, 155, 0.45); background: var(--gold-soft); }
  .pill.gap { color: var(--gap); border-color: rgba(229, 154, 122, 0.5); background: var(--gap-soft); }
  .pill.blue { color: var(--blue); border-color: rgba(147, 180, 212, 0.45); background: rgba(147, 180, 212, 0.12); }

  .panel { background: var(--raised); border: 1px solid var(--line); border-radius: 18px; padding: 18px; }
  .scroll-x { overflow-x: auto; -webkit-overflow-scrolling: touch; }
  .legend { display: flex; flex-wrap: wrap; gap: 8px 14px; font-size: 0.8rem; color: var(--muted); align-items: center; }

  /* Editorial 4-column concept flow SVG */
  .cmap { min-width: 860px; display: block; width: 100%; height: auto; }
  .cmap .cf-node rect { fill: var(--raised2); stroke: var(--line); }
  .cmap .cf-node.prem rect, .cmap .cf-node.paid rect, .cmap .cf-node.pro rect { stroke: var(--gold); fill: #1d1a14; }
  .cmap .cf-node.free rect { stroke: rgba(143, 184, 163, 0.6); }
  .cmap .cf-node.core rect { fill: #201d16; stroke: var(--gold); stroke-width: 1.5; }
  .cmap .t { fill: var(--ink); font-size: 12.5px; font-weight: 500; font-family: var(--body); }
  .cmap .s { fill: var(--muted); font-size: 10.5px; font-family: var(--body); }
  .cmap .col { fill: var(--muted); font-size: 10px; font-weight: 600; letter-spacing: 0.14em; font-family: var(--body); }
  .cmap .e { fill: none; stroke: #4a473f; stroke-width: 1.25; }
  .cmap .e.g { stroke: rgba(217, 196, 155, 0.75); }
  .cmap .fb { fill: none; stroke: var(--free); stroke-width: 1.4; stroke-dasharray: 5 5; }
  .cmap .fbt { fill: var(--free); font-size: 11px; font-family: var(--body); }

  /* First-run horizontal flow strip */
  .flow { display: flex; align-items: flex-start; gap: 0; padding: 4px 2px 10px; min-width: max-content; }
  .flow .phone { width: 146px; flex: 0 0 auto; }
  .arrow { align-self: center; color: var(--faint); font-size: 1.15rem; padding: 0 8px; margin-top: -36px; }
  .cmd-wire { aspect-ratio: 390 / 320; text-align: left; align-items: flex-start; justify-content: flex-start; }

  /* Cadence timeline */
  .cadence { display: grid; min-width: 760px; position: relative; }
  .cadence::before { content: ""; position: absolute; left: 0; right: 0; top: 34px; height: 2px; background: linear-gradient(90deg, var(--gold), var(--free)); opacity: 0.5; }
  .cad { display: grid; gap: 8px; align-content: start; padding-right: 12px; }
  .cad .when { font: 500 1.02rem var(--display); }
  .cad .dot { width: 13px; height: 13px; border-radius: 50%; background: var(--bg); border: 2px solid var(--gold); margin: 2px 0 6px; position: relative; z-index: 1; }
  .chip { font-size: 0.8rem; line-height: 1.3; padding: 8px 10px; border-radius: 10px; background: var(--raised2); border: 1px solid var(--line); }
  .chip.prem { border-color: rgba(217, 196, 155, 0.45); }
  .chip.free { border-color: rgba(143, 184, 163, 0.45); }
  .chip.gap { border: 1px dashed var(--gap); color: var(--gap); }

  /* Mechanics pipeline & guard tiles */
  td.c, th.c { text-align: center; width: 92px; }
  .yes { color: var(--free); }
  .yesp { color: var(--gold); }
  .no { color: var(--faint); }
  .pipe { display: flex; flex-wrap: wrap; align-items: stretch; gap: 6px; }
  .pipe div { flex: 1 1 115px; background: var(--raised2); border: 1px solid var(--line); border-radius: 12px; padding: 10px 12px; font-size: 0.82rem; }
  .pipe div b { display: block; font-weight: 600; margin-bottom: 2px; }
  .pipe div span { color: var(--muted); }
  .pipe i { align-self: center; color: var(--faint); font-style: normal; }
  .guards { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 8px; }
  .guard { background: var(--raised2); border: 1px solid var(--line); border-radius: 12px; padding: 10px 12px; }
  .guard b { display: block; font: 400 1.45rem/1.1 var(--display); color: var(--gold); }
  .guard span { font-size: 0.78rem; color: var(--muted); }
  .loop .lbl.gap rect { stroke: var(--gap); stroke-dasharray: 4 3; }
  .loop .lbl.gap text { fill: var(--gap); }
  .loop .note em { color: var(--gap); font-style: normal; font-weight: 600; }

  /* Concept map */
  #toolbar { display: flex; flex-wrap: wrap; gap: 10px 14px; align-items: center; margin-bottom: 14px; }
  #toolbar button {
    font: 500 12.5px/1 var(--body); color: var(--ink);
    background: var(--raised2); border: 1px solid var(--line);
    border-radius: 999px; padding: 7px 12px; cursor: pointer;
  }
  #toolbar button:hover { border-color: var(--gold); }
  #filters {
    border: 1px solid var(--line); border-radius: 999px;
    display: inline-flex; gap: 12px; flex-wrap: wrap; align-items: center;
    padding: 5px 14px; margin: 0; background: var(--raised2);
    font-size: 12.5px; color: var(--muted);
  }
  #filters legend { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  #filters label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
  #filters input { accent-color: var(--gold); }
  #layout {
    display: grid; grid-template-columns: minmax(0, 1fr) 320px;
    border: 1px solid var(--line); border-radius: 18px; overflow: hidden;
    background: var(--raised); min-height: 460px;
  }
  #viewport { overflow: auto; height: 64vh; min-height: 440px; background: #0f0f0d; cursor: grab; }
  #viewport:active { cursor: grabbing; }
  #stage { position: relative; transform-origin: 0 0; }
  #edges { position: absolute; inset: 0; pointer-events: none; }
  .col-hdr { fill: var(--muted); font: 600 10px/1 var(--body); letter-spacing: 0.14em; }
  .edge { fill: none; stroke: #4a473f; stroke-width: 1.3; opacity: 0.85; }
  .edge-decided-by { stroke: rgba(229, 154, 122, 0.7); }
  .edge-affects { stroke: rgba(217, 196, 155, 0.75); }
  .edge-part-of { stroke: rgba(147, 180, 212, 0.65); }
  .edge-depends-on { stroke: rgba(143, 184, 163, 0.75); }
  .edge[hidden] { display: none; }
  .node {
    position: absolute; z-index: 1; width: ${NODE_W}px; height: ${NODE_H}px;
    padding: 9px 12px; border-radius: 12px; border: 1px solid var(--line);
    background: var(--raised2); color: var(--ink); text-align: left; cursor: pointer;
    display: flex; flex-direction: column; justify-content: center; gap: 3px;
    transition: border-color 140ms, background 140ms;
  }
  .node:hover { border-color: var(--gold); }
  .node.is-core { background: #201d16; border: 1.5px solid var(--gold); }
  .node.is-selected { box-shadow: 0 0 0 2px var(--gold); }
  .node[hidden] { display: none; }
  .node-type { display: block; font: 600 10px/1 var(--body); letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); }
  .node-title { display: block; font-size: 12.5px; line-height: 1.25; overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
  .node[data-type="feature"] { border-color: rgba(147, 180, 212, 0.5); }
  .node[data-type="feature"] .node-type { color: var(--blue); }
  .node[data-type="screen"] { border-color: rgba(143, 184, 163, 0.55); }
  .node[data-type="screen"] .node-type { color: var(--free); }
  .node[data-type="loop"] { border-color: rgba(217, 196, 155, 0.6); background: #1a1813; }
  .node[data-type="loop"] .node-type { color: var(--gold); }
  .node[data-type="mechanic"] { border-color: rgba(184, 164, 217, 0.5); }
  .node[data-type="mechanic"] .node-type { color: var(--purple); }
  .node[data-type="decision"] { border-color: rgba(229, 154, 122, 0.55); }
  .node[data-type="decision"] .node-type { color: var(--gap); }

  #detail {
    border-left: 1px solid var(--line); padding: 18px; overflow: auto;
    max-height: 64vh; background: var(--raised);
    display: flex; flex-direction: column; gap: 10px;
  }
  #detail h2 { font-size: 1.3rem; line-height: 1.2; }
  #detail h3 { font: 600 10.5px/1 var(--body); letter-spacing: 0.14em; text-transform: uppercase; color: var(--muted); margin-top: 8px; }
  #detail p { font-size: 13.5px; color: var(--muted); }
  #detail-decision { color: var(--gold); font-family: var(--mono); font-size: 12px; }
  #detail ul { margin: 0; padding-left: 16px; display: grid; gap: 5px; font-size: 13px; color: var(--ink); }
  #detail ul:empty::after { content: "None"; color: var(--faint); font-style: italic; }
  #detail img { display: block; max-width: 100%; margin-top: 6px; border-radius: 10px; border: 1px solid var(--line); cursor: zoom-in; }

  /* Screen map */
  .tabs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
  .tab { background: var(--raised); border: 1px solid var(--line); border-radius: 18px; padding: 16px; display: grid; gap: 14px; align-content: start; }
  .tab-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
  .tab-head small { color: var(--muted); font-size: 0.78rem; }
  .tab .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(118px, 1fr)); gap: 14px 10px; }
  .phone { display: grid; gap: 6px; align-content: start; }
  .phone img { width: 100%; aspect-ratio: 390 / 760; object-fit: cover; object-position: top; border-radius: 14px; border: 1px solid var(--line); background: #000; cursor: zoom-in; }
  .phone-wire {
    width: 100%; aspect-ratio: 390 / 520; border-radius: 14px; border: 1px dashed var(--line);
    background: var(--raised2); padding: 12px; display: flex; flex-direction: column;
    justify-content: center; align-items: center; text-align: center; gap: 4px; cursor: pointer;
  }
  .phone-wire span { font-family: var(--mono); font-size: 11px; color: var(--free); word-break: break-all; }
  .phone-wire small { font-size: 11px; color: var(--muted); }
  .phone .cap { font-size: 0.79rem; line-height: 1.3; cursor: pointer; }
  .phone .cap b { font-weight: 600; display: block; color: var(--ink); }
  .phone .cap span { color: var(--muted); font-family: var(--mono); font-size: 0.7rem; word-break: break-all; }
  .phone .pill { justify-self: start; }

  /* Loops */
  .loops { display: grid; grid-template-columns: repeat(auto-fill, minmax(310px, 1fr)); gap: 14px; }
  .loop { background: var(--raised); border: 1px solid var(--line); border-radius: 18px; padding: 16px; display: grid; gap: 8px; }
  .loop-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .loop svg { width: 100%; height: auto; display: block; }
  .loop .ring { fill: none; stroke-width: 1.6; }
  .loop .lbl rect { fill: var(--raised2); stroke: var(--line); }
  .loop .lbl text { fill: var(--ink); font-size: 10.5px; font-family: var(--body); }
  .loop .ctr { fill: var(--muted); font-size: 10.5px; letter-spacing: 0.08em; font-family: var(--body); }
  .loop .ctr.big { fill: var(--ink); font: 400 14.5px var(--display); letter-spacing: 0; }
  .loop .note { font-size: 0.82rem; color: var(--muted); }

  /* Mechanics & decisions */
  .mech { display: grid; grid-template-columns: 1.25fr 0.75fr; gap: 14px; }
  .stack { display: grid; gap: 14px; align-content: start; }
  table { border-collapse: collapse; width: 100%; font-size: 0.86rem; }
  th, td { padding: 9px 10px; border-top: 1px solid var(--line); text-align: left; vertical-align: top; }
  thead th { border-top: 0; font: 600 0.66rem/1 var(--body); letter-spacing: 0.12em; text-transform: uppercase; color: var(--muted); }
  ul.rails { list-style: none; padding: 0; margin: 0; display: grid; gap: 9px; }
  ul.rails li { display: flex; gap: 10px; font-size: 0.86rem; color: var(--ink); }
  ul.rails li::before { content: ""; flex: 0 0 7px; height: 7px; border-radius: 50%; margin-top: 7px; background: var(--free); }
  ul.rails.purple li::before { background: var(--purple); }
  .qa-list { display: grid; gap: 10px; }
  .qa-item { background: var(--raised2); border: 1px solid var(--line); border-radius: 12px; padding: 11px 14px; }
  .qa-item b { display: block; font-size: 0.88rem; margin-bottom: 3px; }
  .qa-item span { font-size: 0.83rem; color: var(--muted); }

  footer { margin-top: 52px; padding-top: 18px; border-top: 1px solid var(--line); font-size: 0.8rem; color: var(--faint); }
  dialog { background: transparent; border: 0; padding: 0; max-height: 94vh; }
  dialog::backdrop { background: rgba(0, 0, 0, 0.86); }
  dialog img { max-height: 90vh; max-width: 92vw; border-radius: 18px; display: block; }

  @media (max-width: 860px) {
    #layout { grid-template-columns: 1fr; }
    #detail { border-left: 0; border-top: 1px solid var(--line); max-height: none; }
    .tabs, .mech { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<nav class="toc"><div class="wrap">
  <b>${escapeHtml(productName)}</b>
  <a href="#concept">Concept map</a>
  <a href="#screens">Screen map</a>
  <a href="#loops">Loops</a>
  ${hasCadence ? '<a href="#cadence">Cadence</a>' : ''}
  <a href="#mechanics">Mechanics &amp; decisions</a>
</div></nav>

<div class="wrap">
  <header class="hero">
    <span class="eyebrow">Product book · PTAL mind map</span>
    <h1>${headlineHtml}</h1>
    <p class="lede">${escapeHtml(lede)}</p>
    <div class="stats">
      ${heroStats}
    </div>
  </header>

  <section id="concept">
    <div class="sec-head">
      <span class="eyebrow">01 · Concept map</span>
      <h2>${escapeHtml(book?.conceptFlow?.title || 'How everything connects')}</h2>
      ${conceptFlowSvg
        ? '<div class="legend"><span class="pill free">Free</span><span class="pill prem">Paid / Core</span><span style="color:var(--free)">- - - feedback loop</span></div>'
        : '<p class="muted">Zoom, drag to pan, filter by node type, and click any node to inspect its decisions, findings, and screenshots.</p>'}
    </div>
    ${conceptFlowSvg ? `<div class="panel scroll-x" style="margin-bottom:18px">${conceptFlowSvg}</div>` : ''}
    ${conceptFlowSvg ? '<p class="muted" style="font-size:0.84rem;margin-bottom:10px">Interactive node &amp; decision graph — zoom, filter, or click any node to inspect linked decisions, findings, and screenshots.</p>' : ''}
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
              <marker id="ah-depends-on" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L8 4 L0 8 z" fill="#8fb8a3"/></marker>
              <marker id="ah-part-of" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L8 4 L0 8 z" fill="#93b4d4"/></marker>
              <marker id="ah-affects" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L8 4 L0 8 z" fill="#d9c49b"/></marker>
              <marker id="ah-decided-by" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L8 4 L0 8 z" fill="#e59a7a"/></marker>
            </defs>
            ${colHeaders}
            ${edgeMarkup}
          </svg>
          ${nodeMarkup}
        </div>
      </div>
      <aside id="detail"><p id="detail-empty">Select a node to see its decisions, findings, and screenshots.</p></aside>
    </div>
  </section>

  <section id="screens">
    <div class="sec-head">
      <span class="eyebrow">02 · Screen map</span>
      <h2>${escapeHtml(book?.surfacesTitle || 'Captured surfaces by area')}</h2>
      <p class="muted">Click a screenshot to enlarge, or click a caption to inspect its node in the concept map.</p>
    </div>
    ${firstRunHtml}
    ${screenTabsHtml ? `<div class="tabs">${screenTabsHtml}</div>` : '<div class="panel"><p class="muted">No screens captured yet. Run <code>ptal capture</code> to populate screenshots and routes.</p></div>'}
  </section>

  <section id="loops">
    <div class="sec-head">
      <span class="eyebrow">03 · Retention &amp; user loops</span>
      <h2>${escapeHtml(book?.loopsTitle || 'Core, retention, and multi-user loops')}</h2>
      <div class="legend"><span class="pill free">Free / Retention</span><span class="pill prem">Paid / Core</span><span class="pill gap">Gap today</span></div>
    </div>
    ${(bookLoops || loops.length) ? '<div class="loops" id="loopGrid"></div>' : '<div class="panel"><p class="muted">No loops inferred yet.</p></div>'}
  </section>
  ${cadenceHtml}
  <section id="mechanics">
    <div class="sec-head">
      <span class="eyebrow">${mechNum} · Mechanics &amp; decisions</span>
      <h2>${escapeHtml(book?.mechanicsTitle || 'Plans, guardrails, and recorded decisions')}</h2>
    </div>
    ${bookMechanicsHtml}
    <div class="mech">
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
    </div>
    ${questions.length ? `<div class="panel" style="margin-top:14px"><h3 style="margin-bottom:12px">Key questions</h3><div class="qa-list">${questions.map((q) => `<div class="qa-item"><b>${escapeHtml(q.question)}</b><span>${escapeHtml(q.answer)}</span></div>`).join('')}</div></div>` : ''}
  </section>

  <footer>Generated on demand by PTAL (<code>.ptal/product-map.html</code>). Opens offline with no external dependencies. Decisions use ledger ids.</footer>
</div>

<dialog id="zoom"><img alt=""></dialog>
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

// Render circular SVG ring diagrams for loop nodes (safe DOM creation, no innerHTML)
var loopGrid = document.getElementById("loopGrid");
if (loopGrid) {
  var NS = "http://www.w3.org/2000/svg";
  function svgEl(tag, attrs, parent) {
    var n = document.createElementNS(NS, tag);
    for (var k in attrs) n.setAttribute(k, String(attrs[k]));
    if (parent) parent.appendChild(n);
    return n;
  }
  function loopSteps(loop) {
    var steps = [];
    for (var e = 0; e < map.edges.length; e += 1) {
      var edge = map.edges[e];
      if (edge.from === loop.id && byId[edge.to] && byId[edge.to].type !== "decision") {
        steps.push(byId[edge.to].screen || byId[edge.to].title);
      } else if (edge.to === loop.id && byId[edge.from] && byId[edge.from].type !== "decision") {
        steps.push(byId[edge.from].screen || byId[edge.from].title);
      }
    }
    if (steps.length < 3 && loop.summary) {
      var parts = loop.summary.split(/\\s*(?:->|→|;|,|\\.)\\s*/).map(function (s) { return s.trim(); }).filter(Boolean);
      for (var p = 0; p < parts.length; p += 1) {
        if (steps.indexOf(parts[p]) === -1) steps.push(parts[p]);
      }
    }
    var unique = [];
    for (var u = 0; u < steps.length; u += 1) {
      var label = String(steps[u] || "").slice(0, 22);
      if (label && unique.indexOf(label) === -1) unique.push(label);
    }
    return unique.slice(0, 6);
  }
  function renderRing(loop, steps, idx) {
    var W = 320, H = 266, cx = W / 2, cy = H / 2, r = 90;
    var tier = String(loop.tier || loop.plan || loop.loopKind || "core").toLowerCase();
    var color = (tier === "free" || tier === "retention") ? "#8fb8a3" : tier === "multi-user" ? "#93b4d4" : "#d9c49b";
    var title = loop.name || loop.title || "Loop";
    var when = loop.when || loop.loopKind || "core";
    var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": title + " loop" });
    var mid = "lm" + idx;
    var defs = svgEl("defs", {}, svg);
    var marker = svgEl("marker", { id: mid, viewBox: "0 0 8 8", refX: 6, refY: 4, markerWidth: 6, markerHeight: 6, orient: "auto" }, defs);
    svgEl("path", { d: "M0 0 L8 4 L0 8 z", fill: color }, marker);
    var list = steps.length ? steps : [title];
    var n = list.length;
    if (n >= 2) {
      var ang = function (i) { return ((n === 4 ? -45 : -90) + (360 / n) * i) * Math.PI / 180; };
      var pad = n > 4 ? 24 : 30;
      for (var i = 0; i < n; i += 1) {
        var a0 = ang(i) + pad * Math.PI / 180;
        var a1 = ang(i + 1) - pad * Math.PI / 180;
        var x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0);
        var x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
        svgEl("path", { class: "ring", stroke: color, d: "M" + x0 + " " + y0 + " A" + r + " " + r + " 0 0 1 " + x1 + " " + y1, "marker-end": "url(#" + mid + ")", opacity: 0.85 }, svg);
      }
      for (var j = 0; j < n; j += 1) {
        var rawStep = list[j];
        var stepObj = (rawStep && typeof rawStep === "object") ? rawStep : { t: String(rawStep || "") };
        var lines = String(stepObj.t || stepObj.text || "").split("\\n");
        var maxLen = 0;
        for (var k = 0; k < lines.length; k += 1) if (lines[k].length > maxLen) maxLen = lines[k].length;
        var lx = cx + r * Math.cos(ang(j)), ly = cy + r * Math.sin(ang(j));
        var w = Math.min(Math.max(maxLen * 6.2 + 16, 48), 124);
        var h = lines.length * 14 + 10;
        var rx = Math.min(Math.max(lx - w / 2, 2), W - w - 2);
        var ry = Math.min(Math.max(ly - h / 2, 2), H - h - 2);
        var g = svgEl("g", { class: "lbl" + (stepObj.gap ? " gap" : "") }, svg);
        svgEl("rect", { x: rx, y: ry, width: w, height: h, rx: 9 }, g);
        for (var m = 0; m < lines.length; m += 1) {
          svgEl("text", { x: rx + w / 2, y: ry + 16 + m * 14, "text-anchor": "middle" }, g).textContent = lines[m];
        }
      }
    } else {
      svgEl("circle", { class: "ring", stroke: color, cx: cx, cy: cy, r: r - 12, "stroke-dasharray": "6 5", opacity: 0.7 }, svg);
    }
    svgEl("text", { class: "ctr big", x: cx, y: cy - 2, "text-anchor": "middle" }, svg).textContent = String(title).slice(0, 18);
    svgEl("text", { class: "ctr", x: cx, y: cy + 16, "text-anchor": "middle" }, svg).textContent = String(when).slice(0, 22);
    return svg;
  }
  function appendNote(card, text) {
    if (!text) return;
    var note = el("p");
    note.className = "note";
    var idx = String(text).indexOf("Gap:");
    if (idx >= 0) {
      note.appendChild(document.createTextNode(text.slice(0, idx)));
      var em = el("em", "Gap:");
      note.appendChild(em);
      note.appendChild(document.createTextNode(text.slice(idx + 4)));
    } else {
      note.textContent = text;
    }
    card.appendChild(note);
  }
  var loopIdx = 0;
  var bookLoops = map.book && Array.isArray(map.book.loops) && map.book.loops.length ? map.book.loops : null;
  if (bookLoops) {
    for (var bl = 0; bl < bookLoops.length; bl += 1) {
      var item = bookLoops[bl];
      var bcard = el("div");
      bcard.className = "loop";
      var btop = el("div");
      btop.className = "loop-top";
      btop.appendChild(el("h3", item.name || item.title || "Loop"));
      var t = String(item.tier || item.plan || "core").toLowerCase();
      var bbadge = el("span", item.badge || (t === "prem" ? "Premium" : t === "free" ? "Free" : t));
      bbadge.className = "pill " + (t === "free" ? "free" : t === "multi-user" ? "blue" : "prem");
      btop.appendChild(bbadge);
      bcard.appendChild(btop);
      bcard.appendChild(renderRing(item, Array.isArray(item.steps) ? item.steps : [], loopIdx++));
      appendNote(bcard, item.note || "");
      loopGrid.appendChild(bcard);
    }
  } else {
    for (var li = 0; li < map.nodes.length; li += 1) {
      var ln = map.nodes[li];
      if (ln.type !== "loop") continue;
      var card = el("div");
      card.className = "loop";
      var top = el("div");
      top.className = "loop-top";
      top.appendChild(el("h3", ln.title));
      var badge = el("span", ln.loopKind || "core");
      badge.className = "pill " + (ln.loopKind === "retention" ? "free" : ln.loopKind === "multi-user" ? "blue" : "prem");
      top.appendChild(badge);
      card.appendChild(top);
      card.appendChild(renderRing(ln, loopSteps(ln), loopIdx++));
      appendNote(card, ln.summary || "");
      loopGrid.appendChild(card);
    }
  }
}

// Zoom lightbox & jump-to-node from Screen map
var zoom = document.getElementById("zoom");
document.addEventListener("click", function (event) {
  var img = event.target.closest && event.target.closest(".phone img, #detail img");
  if (img && zoom && typeof zoom.showModal === "function") {
    var zimg = zoom.querySelector("img");
    zimg.src = img.src;
    zimg.alt = img.alt || "";
    zoom.showModal();
    return;
  }
  if (zoom && event.target === zoom && typeof zoom.close === "function") {
    zoom.close();
    return;
  }
  var jump = event.target.closest && event.target.closest("[data-jump-node] .cap, [data-jump-node] .phone-wire");
  if (jump) {
    var card = jump.closest("[data-jump-node]");
    var nid = card && card.getAttribute("data-jump-node");
    if (nid) {
      show(nid);
      var concept = document.getElementById("concept");
      if (concept && concept.scrollIntoView) concept.scrollIntoView({ behavior: "smooth" });
    }
  }
});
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
  files.push(path.join(root, DOCS_DIR, 'runs', 'current', tail));
  const runs = path.join(root, DOCS_DIR, 'runs');
  if (fs.existsSync(runs)) {
    for (const name of fs.readdirSync(runs)) files.push(path.join(runs, name, tail));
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
  const bookFile = docsPath(dir, PRODUCT_MAP_FILES.book);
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
    book: readJsonFile(bookFile, warnings, 'product-book.json'),
    sources: {
      appModel: relToRoot(dir, appModelFile),
      navGraph: relToRoot(dir, navFile),
      ledger: fs.existsSync(ledgerPath) ? relToRoot(dir, ledgerPath) : null,
      journeys: fs.existsSync(journeysFile) ? relToRoot(dir, journeysFile) : null,
      byDesign: fs.existsSync(byDesignFile) ? relToRoot(dir, byDesignFile) : null,
      scenarios: relToRoot(dir, scenarioFile),
      findings: relToRoot(dir, findingsFile),
      questions: fs.existsSync(questionFile) ? relToRoot(dir, questionFile) : null,
      book: fs.existsSync(bookFile) ? relToRoot(dir, bookFile) : null,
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
    writeIfChanged(htmlPath, renderProductMapHtml(map, { rootDir: dir })),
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
  if (sub !== 'build' && sub !== 'summary') {
    throw new Error(`unknown mind-map command "${sub}". Try: ptal mind-map --help`);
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
