/**
 * Graph-based design review.
 *
 * Reads a navigation graph (one node per unique screen, one edge per captured
 * transition) and writes:
 *
 * - `design-findings.json` — findings linked to nodes or edges
 * - `design-assessment.md` — a one-page summary (500 words or fewer)
 *
 * `tier` is `tactical` (a local change on a screen) or `radical` (a flow or
 * information-architecture change, with rationale and risk). Every finding has
 * `direction`. Every radical item goes through the solution advocate. When the
 * dispute is only about taste, `defaultVerdict` is `defer-human`.
 *
 * This pass does not render HTML and does not apply a live CSS patch.
 */

import fs from 'node:fs';
import path from 'node:path';

import { NAV_GRAPH_FILENAME } from './graph.mjs';

export const DESIGN_FINDINGS_VERSION = 1;
export const DESIGN_FINDINGS_KIND = 'autoqa.design-findings';
export const DESIGN_FINDINGS_FILENAME = 'design-findings.json';
export const DESIGN_ASSESSMENT_FILENAME = 'design-assessment.md';
export const ASSESSMENT_WORD_LIMIT = 500;
export const ASSESSMENT_LINE_LIMIT = 80;

export const DESIGN_TIERS = ['tactical', 'radical'];
export const DESIGN_LENSES = ['surprise', 'consistency', 'ergonomics'];
export const DESIGN_DIMENSIONS = ['hierarchy', 'typography', 'layout', 'affordance', 'flow', 'accessibility'];
export const TASTE_VERDICT = 'defer-human';

const DIRECTION_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const FINDING_ID_RE = /^DF-\d{4}$/;

const DOCUMENT_KEYS = ['version', 'kind', 'graph', 'nodeCount', 'edgeCount', 'findings'];
const FINDING_KEYS = [
  'id',
  'tier',
  'lens',
  'dimension',
  'changeKind',
  'direction',
  'title',
  'nodes',
  'edges',
  'proposal',
  'rationale',
  'risk',
  'tasteOnly',
  'advocate',
  'defaultVerdict',
];

/** Layout-audit rules the structural pass turns into tactical findings. */
export const AUDIT_RULES = {
  'small-tap-target': { direction: 'enlarge-target', lens: 'ergonomics', dimension: 'layout', title: 'Enlarge the tap target' },
  'horizontal-overflow': { direction: 'contain-overflow', lens: 'ergonomics', dimension: 'typography', title: 'Contain overflow' },
  'fixed-bar-occlusion': { direction: 'clear-fixed-bar', lens: 'ergonomics', dimension: 'layout', title: 'Clear the fixed bar' },
  'mid-word-wrap': { direction: 'keep-label-intact', lens: 'consistency', dimension: 'typography', title: 'Keep the label intact' },
  'offscreen-alert': { direction: 'bring-alert-onscreen', lens: 'ergonomics', dimension: 'affordance', title: 'Bring the alert on screen' },
};

const TIER_ORDER = { tactical: 0, radical: 1 };

function uniqueSorted(values) {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function listKey(values) {
  return uniqueSorted(values).join(',');
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function stringList(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim() !== '');
}

function unknownKeys(object, allowed) {
  return Object.keys(object).filter((key) => !allowed.includes(key));
}

function edgeId(edge) {
  if (!edge || typeof edge !== 'object') return '';
  if (edge.id) return String(edge.id);
  if (!edge.from || !edge.to) return '';
  const action = edge.action || '';
  return action ? `${edge.from} -> ${edge.to} | ${action}` : '';
}

function routeLabel(node) {
  if (node?.route) return String(node.route);
  return node?.id ? String(node.id) : 'screen';
}

function isEntry(graph, node) {
  if (node && typeof node.entry === 'boolean') return node.entry;
  return Array.isArray(graph.entryPoints) && graph.entryPoints.includes(node?.id);
}

function isDeadEnd(graph, node) {
  if (node && typeof node.deadEnd === 'boolean') return node.deadEnd;
  return Array.isArray(graph.deadEnds) && graph.deadEnds.includes(node?.id);
}

function loadMeta(graph, node) {
  if (!graph?.outputDir || !node?.meta) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(graph.outputDir, node.meta), 'utf8'));
  } catch {
    return null;
  }
}

function alertTexts(meta) {
  if (!meta || !Array.isArray(meta.alerts)) return [];
  const texts = [];
  for (const alert of meta.alerts) {
    if (typeof alert === 'string') {
      const text = alert.trim();
      if (text) texts.push(text);
      continue;
    }
    if (!alert || typeof alert !== 'object') continue;
    const text = String(alert.text ?? alert.message ?? '').trim();
    if (text) texts.push(text);
  }
  return texts;
}

function auditRulesOf(meta) {
  if (!meta || !Array.isArray(meta.layoutAudit)) return [];
  const rules = [];
  for (const warning of meta.layoutAudit) {
    const rule = typeof warning === 'string' ? warning : warning?.rule;
    if (AUDIT_RULES[rule]) rules.push(rule);
  }
  return uniqueSorted(rules);
}

function stateLabel(meta) {
  const alerts = alertTexts(meta);
  const parts = [alerts.length ? `alert "${alerts[0]}"` : 'no alert'];
  const preset = meta?.activeFaultPreset;
  if (preset && preset !== 'off') parts.push(`fault ${preset}`);
  const rules = auditRulesOf(meta);
  if (rules.length) parts.push(`audit ${rules.join(', ')}`);
  return parts.join(', ');
}

function warningsByRule(meta) {
  const grouped = new Map();
  const raw = Array.isArray(meta?.layoutAudit) ? meta.layoutAudit : [];
  for (const warning of raw) {
    const rule = typeof warning === 'string' ? warning : warning?.rule;
    if (!AUDIT_RULES[rule]) continue;
    if (!grouped.has(rule)) grouped.set(rule, []);
    grouped.get(rule).push(warning);
  }
  return grouped;
}

function warningText(warning, rule) {
  if (typeof warning === 'string') return warning;
  if (warning?.message) return String(warning.message);
  if (warning?.element) return `${rule} on "${warning.element}"`;
  return rule;
}

function clipWords(text, maxWords) {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return words.join(' ');
  return `${words.slice(0, maxWords).join(' ')}...`;
}

function showIds(ids) {
  const shown = ids.slice(0, 3);
  const extra = ids.length - shown.length;
  return extra > 0 ? `${shown.join(', ')} +${extra}` : shown.join(', ');
}

export function countAssessmentWords(text) {
  return String(text ?? '').trim().split(/\s+/).filter(Boolean).length;
}

function plural(count, one, many) {
  return count === 1 ? one : many;
}

/**
 * Fill advocate routing when the caller left it blank.
 * An explicit value is kept so a wrong verdict still fails validation.
 */
export function prepareDesignFinding(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('design finding must be an object');
  }
  const tasteOnly = input.tasteOnly === true;
  let advocate = input.advocate;
  if (advocate == null || advocate === '') {
    advocate = input.tier === 'radical' ? 'required' : 'optional';
  }
  let defaultVerdict = input.defaultVerdict === undefined || input.defaultVerdict === '' ? null : input.defaultVerdict;
  if (tasteOnly && defaultVerdict == null) defaultVerdict = TASTE_VERDICT;
  return {
    id: input.id ?? 'DF-0000',
    tier: input.tier,
    lens: input.lens,
    dimension: input.dimension ?? null,
    changeKind: input.changeKind,
    direction: input.direction,
    title: input.title,
    nodes: Array.isArray(input.nodes) ? uniqueSorted(input.nodes.map((id) => String(id))) : [],
    edges: Array.isArray(input.edges) ? uniqueSorted(input.edges.map((id) => String(id))) : [],
    proposal: input.proposal,
    rationale: input.rationale ?? null,
    risk: input.risk ?? null,
    tasteOnly,
    advocate,
    defaultVerdict,
  };
}

function validateOne(finding, label, { nodeIds, edgeIds }) {
  const errors = [];
  const extra = unknownKeys(finding, FINDING_KEYS);
  if (extra.length) errors.push(`${label}: unknown fields ${extra.join(', ')}`);
  if (typeof finding.id !== 'string' || !FINDING_ID_RE.test(finding.id)) {
    errors.push(`${label}: id must look like DF-0001`);
  }
  if (!DESIGN_TIERS.includes(finding.tier)) errors.push(`${label}: tier must be tactical or radical`);
  if (!DESIGN_LENSES.includes(finding.lens)) {
    errors.push(`${label}: lens must be surprise, consistency, or ergonomics`);
  }
  if (finding.dimension !== null && !DESIGN_DIMENSIONS.includes(finding.dimension)) {
    errors.push(`${label}: unknown dimension`);
  }
  if (finding.tier === 'tactical' && finding.changeKind !== 'local') {
    errors.push(`${label}: tactical items are local changes`);
  }
  if (finding.tier === 'radical' && finding.changeKind !== 'flow' && finding.changeKind !== 'ia') {
    errors.push(`${label}: radical items propose a flow or IA change`);
  }
  if (typeof finding.direction !== 'string' || !DIRECTION_RE.test(finding.direction)) {
    errors.push(`${label}: direction must be a kebab-case change`);
  }
  if (!isNonEmptyString(finding.title)) errors.push(`${label}: title is required`);
  if (!isNonEmptyString(finding.proposal)) errors.push(`${label}: proposal is required`);
  if (finding.tier === 'radical') {
    if (!isNonEmptyString(finding.rationale)) errors.push(`${label}: radical items require a rationale`);
    if (!isNonEmptyString(finding.risk)) errors.push(`${label}: radical items require a risk`);
  } else if (finding.tier === 'tactical') {
    if (finding.rationale !== null && !isNonEmptyString(finding.rationale)) {
      errors.push(`${label}: rationale must be a string or null`);
    }
    if (finding.risk !== null && !isNonEmptyString(finding.risk)) {
      errors.push(`${label}: risk must be a string or null`);
    }
  }
  if (!stringList(finding.nodes)) errors.push(`${label}: nodes must be an array of strings`);
  else if (new Set(finding.nodes).size !== finding.nodes.length) errors.push(`${label}: duplicate node`);
  if (!stringList(finding.edges)) errors.push(`${label}: edges must be an array of strings`);
  else if (new Set(finding.edges).size !== finding.edges.length) errors.push(`${label}: duplicate edge`);
  const linked = (Array.isArray(finding.nodes) ? finding.nodes.length : 0) + (Array.isArray(finding.edges) ? finding.edges.length : 0);
  if (linked === 0) errors.push(`${label}: link the finding to a graph node or edge`);
  if (nodeIds && Array.isArray(finding.nodes)) {
    for (const id of finding.nodes) {
      if (!nodeIds.has(id)) errors.push(`${label}: unknown node ${id}`);
    }
  }
  if (edgeIds && Array.isArray(finding.edges)) {
    for (const id of finding.edges) {
      if (!edgeIds.has(id)) errors.push(`${label}: unknown edge ${id}`);
    }
  }
  if (typeof finding.tasteOnly !== 'boolean') errors.push(`${label}: tasteOnly must be a boolean`);
  if (finding.tier === 'radical' && finding.advocate !== 'required') {
    errors.push(`${label}: radical items go through the solution advocate`);
  }
  if (finding.tier === 'tactical' && finding.advocate !== 'required' && finding.advocate !== 'optional') {
    errors.push(`${label}: advocate must be required or optional`);
  }
  if (finding.tasteOnly === true && finding.defaultVerdict !== TASTE_VERDICT) {
    errors.push(`${label}: taste-only disputes default to defer-human`);
  }
  if (finding.tasteOnly === false && finding.defaultVerdict !== null) {
    errors.push(`${label}: defaultVerdict is defer-human only when the dispute is taste-only`);
  }
  return errors;
}

/**
 * Validate a design-findings document.
 * Pass `graph` to require every linked id to exist on that graph.
 * @returns {string[]}
 */
export function validateDesignFindings(doc, graph) {
  const errors = [];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return ['design findings must be an object'];
  }
  const extra = unknownKeys(doc, DOCUMENT_KEYS);
  if (extra.length) errors.push(`design findings: unknown fields ${extra.join(', ')}`);
  if (doc.version !== DESIGN_FINDINGS_VERSION) errors.push('design findings: version must be 1');
  if (doc.kind !== DESIGN_FINDINGS_KIND) errors.push(`design findings: kind must be ${DESIGN_FINDINGS_KIND}`);
  if (doc.graph !== NAV_GRAPH_FILENAME) errors.push(`design findings: graph must be ${NAV_GRAPH_FILENAME}`);
  if (!Number.isInteger(doc.nodeCount) || doc.nodeCount < 0) {
    errors.push('design findings: nodeCount must be a non-negative integer');
  }
  if (!Number.isInteger(doc.edgeCount) || doc.edgeCount < 0) {
    errors.push('design findings: edgeCount must be a non-negative integer');
  }
  if (!Array.isArray(doc.findings)) {
    errors.push('design findings: findings must be an array');
    return errors;
  }

  let nodeIds = null;
  let edgeIds = null;
  if (graph) {
    if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
      errors.push('design findings: graph is missing nodes or edges');
    } else {
      if (doc.nodeCount !== graph.nodes.length) {
        errors.push(`design findings: nodeCount ${doc.nodeCount} does not match the graph (${graph.nodes.length})`);
      }
      if (doc.edgeCount !== graph.edges.length) {
        errors.push(`design findings: edgeCount ${doc.edgeCount} does not match the graph (${graph.edges.length})`);
      }
      nodeIds = new Set(graph.nodes.map((node) => node.id));
      edgeIds = new Set(graph.edges.map((edge) => edge.id || edgeId(edge)).filter(Boolean));
    }
  }

  const seen = new Set();
  doc.findings.forEach((finding, index) => {
    const id = finding && typeof finding === 'object' ? finding.id : null;
    const label = typeof id === 'string' && id ? id : `findings[${index}]`;
    if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
      errors.push(`${label}: must be an object`);
      return;
    }
    errors.push(...validateOne(finding, label, { nodeIds, edgeIds }));
    if (typeof finding.id === 'string') {
      if (seen.has(finding.id)) errors.push(`${label}: duplicate id`);
      seen.add(finding.id);
    }
  });
  return errors;
}

export function assertDesignFindings(doc, graph) {
  const errors = validateDesignFindings(doc, graph);
  if (errors.length) {
    throw new Error(`invalid design findings:\n${errors.map((error) => `- ${error}`).join('\n')}`);
  }
  return doc;
}

function compareFindings(a, b) {
  return (
    (TIER_ORDER[a.tier] ?? 9) - (TIER_ORDER[b.tier] ?? 9)
    || String(a.lens).localeCompare(String(b.lens))
    || String(a.direction).localeCompare(String(b.direction))
    || listKey(a.nodes).localeCompare(listKey(b.nodes))
    || listKey(a.edges).localeCompare(listKey(b.edges))
    || String(a.title).localeCompare(String(b.title))
  );
}

function finalizeFindings(drafts) {
  const prepared = drafts.map((draft) => prepareDesignFinding(draft));
  prepared.sort(compareFindings);
  return prepared.map((finding, index) => ({
    ...finding,
    id: `DF-${String(index + 1).padStart(4, '0')}`,
  }));
}

function strandedScreens(graph) {
  const findings = [];
  for (const node of graph.nodes) {
    if (!node?.id || !isDeadEnd(graph, node) || isEntry(graph, node)) continue;
    const incoming = graph.edges.filter((edge) => edge.to === node.id && edge.from !== node.id);
    const actions = incoming.map((edge) => edge.action).filter(Boolean);
    const via = actions.length ? ` after ${actions.join(', ')}` : '';
    findings.push({
      tier: 'tactical',
      lens: 'ergonomics',
      dimension: 'flow',
      changeKind: 'local',
      direction: 'add-exit',
      title: `Add a way off ${routeLabel(node)}`,
      nodes: [node.id],
      edges: incoming.map(edgeId).filter(Boolean),
      proposal: `Add a local back or continue control on ${routeLabel(node)}${via}. Keep the change on this screen.`,
      tasteOnly: false,
    });
  }
  return findings;
}

function auditFindings(graph) {
  const findings = [];
  for (const node of graph.nodes) {
    if (!node?.id) continue;
    const grouped = warningsByRule(loadMeta(graph, node));
    for (const [rule, warnings] of grouped) {
      const spec = AUDIT_RULES[rule];
      const first = warningText(warnings[0], rule);
      const extra = warnings.length > 1 ? ` ${warnings.length} ${rule} warnings on this screen.` : '';
      findings.push({
        tier: 'tactical',
        lens: spec.lens,
        dimension: spec.dimension,
        changeKind: 'local',
        direction: spec.direction,
        title: `${spec.title} on ${routeLabel(node)}`,
        nodes: [node.id],
        edges: [],
        proposal: `Local change on ${routeLabel(node)}: ${first}.${extra}`,
        tasteOnly: false,
      });
    }
  }
  return findings;
}

function sameRouteForks(graph) {
  const groups = new Map();
  for (const node of graph.nodes) {
    if (!node?.id || node.route == null || String(node.route) === '') continue;
    const key = String(node.route);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }
  const findings = [];
  for (const [route, nodes] of groups) {
    if (nodes.length < 2) continue;
    const entries = nodes.filter((node) => node.entry === true);
    const pool = entries.length === 1 ? entries : nodes;
    const canonical = [...pool].sort(
      (a, b) => (b.captures || 0) - (a.captures || 0) || String(a.id).localeCompare(String(b.id)),
    )[0];
    const others = new Set(nodes.filter((node) => node.id !== canonical.id).map((node) => node.id));
    const edges = graph.edges.filter((edge) => others.has(edge.to));
    const actions = edges.map((edge) => edge.action).filter(Boolean);
    const via = actions.length ? ` via ${actions.join(', ')}` : '';
    const labels = nodes.map((node) => stateLabel(loadMeta(graph, node)));
    const distinct = new Set(labels).size > 1;
    const described = distinct
      ? nodes.map((node, index) => `${node.id} (${labels[index]})`).join('; ')
      : nodes.map((node) => node.id).join('; ');
    findings.push({
      tier: 'radical',
      lens: 'surprise',
      dimension: 'flow',
      changeKind: 'ia',
      direction: 'keep-state-on-existing-screen',
      title: `Keep ${route} one screen`,
      nodes: nodes.map((node) => node.id),
      edges: edges.map(edgeId).filter(Boolean),
      proposal: `Keep ${route} as one place in the information architecture. Show the extra state on the existing screen instead of opening another destination${via}.`,
      rationale: `Route ${route} is more than one screen in the graph: ${described}. A person who has seen this route expects that screen, not a new destination.`,
      risk: 'Folding the states together can hide a fault or alert the product meant to show on its own route. If recovery needs its own path, give that path a different route and a way back.',
      tasteOnly: false,
    });
  }
  return findings;
}

function unreturnedBranches(graph) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const findings = [];
  for (const node of graph.nodes) {
    if (!node?.id) continue;
    const outgoing = graph.edges.filter((edge) => edge.from === node.id && edge.to !== node.id);
    if (outgoing.length < 2) continue;
    const targets = outgoing.map((edge) => byId.get(edge.to));
    if (targets.some((target) => !target)) continue;
    if (!targets.every((target) => isDeadEnd(graph, target))) continue;
    const actions = outgoing.map((edge) => edge.action).filter(Boolean);
    findings.push({
      tier: 'radical',
      lens: 'consistency',
      dimension: 'flow',
      changeKind: 'flow',
      direction: 'return-to-source',
      title: `Return ${routeLabel(node)} branches to the flow`,
      nodes: [node.id, ...targets.map((target) => target.id)],
      edges: outgoing.map(edgeId).filter(Boolean),
      proposal: `Change the flow so branches from ${routeLabel(node)} (${actions.join(', ')}) return to ${routeLabel(node)} instead of ending.`,
      rationale: `Every captured way forward from ${routeLabel(node)} lands on a screen with no onward transition. Sibling destinations do not share a return, so the pattern is inconsistent across the graph.`,
      risk: 'Some of those screens may be intentional endings, such as a receipt or a signed-out state. Forcing a return can undo a completed task.',
      tasteOnly: false,
    });
  }
  return findings;
}

function orphanComponents(graph) {
  const components = Array.isArray(graph.components) ? graph.components.filter((ids) => Array.isArray(ids) && ids.length) : [];
  if (components.length < 2) return [];
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const ranked = [...components].sort((a, b) => {
    const size = b.length - a.length;
    if (size) return size;
    const aEntry = a.some((id) => isEntry(graph, byId.get(id))) ? 1 : 0;
    const bEntry = b.some((id) => isEntry(graph, byId.get(id))) ? 1 : 0;
    return bEntry - aEntry || String(a[0]).localeCompare(String(b[0]));
  });
  const findings = [];
  for (const ids of ranked.slice(1)) {
    const nodes = ids.map((id) => byId.get(id)).filter(Boolean);
    const routes = nodes.map((node) => routeLabel(node));
    const edges = graph.edges.filter((edge) => ids.includes(edge.from) && ids.includes(edge.to));
    findings.push({
      tier: 'radical',
      lens: 'consistency',
      dimension: 'flow',
      changeKind: 'ia',
      direction: 'connect-orphan-screen',
      title: `Connect ${routes.join(', ')} to the main flow`,
      nodes: nodes.map((node) => node.id),
      edges: edges.map(edgeId).filter(Boolean),
      proposal: `Connect ${routes.join(', ')} to the main information architecture, or remove them from the primary product. They form a separate island in the navigation graph.`,
      rationale: 'These screens share no transition with the rest of the captured product, so navigation is not consistent across the graph.',
      risk: 'The island may be a deliberate deep link or a role-gated area. Connecting it on the main path can expose a screen that should stay direct-only.',
      tasteOnly: false,
    });
  }
  return findings;
}

function assertGraph(graph) {
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    throw new Error('design review requires a navigation graph with nodes and edges');
  }
}

/**
 * Structural pass over a navigation graph.
 * The result is a valid design-findings document tied to that graph's ids.
 */
export function reviewDesignGraph(graph) {
  assertGraph(graph);
  const findings = finalizeFindings([
    ...strandedScreens(graph),
    ...auditFindings(graph),
    ...sameRouteForks(graph),
    ...unreturnedBranches(graph),
    ...orphanComponents(graph),
  ]);
  const doc = {
    version: DESIGN_FINDINGS_VERSION,
    kind: DESIGN_FINDINGS_KIND,
    graph: NAV_GRAPH_FILENAME,
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
    findings,
  };
  return assertDesignFindings(doc, graph);
}

function formatTactical(finding) {
  const where = finding.nodes.length ? showIds(finding.nodes) : showIds(finding.edges);
  return `- ${clipWords(finding.title, 16)} (${finding.direction}) — ${where}`;
}

function formatRadical(finding) {
  return `- ${clipWords(finding.title, 12)} (${finding.changeKind}, ${finding.direction}). ${clipWords(finding.proposal, 22)} Risk: ${clipWords(finding.risk, 18)}`;
}

function bulletSection(title, items, format, cap) {
  const lines = [`## ${title}`, ''];
  if (!items.length) {
    lines.push('None.');
    return lines;
  }
  for (const item of items.slice(0, cap)) lines.push(format(item));
  const rest = items.length - cap;
  if (rest > 0) lines.push(`- ${rest} more ${title.toLowerCase()} items are in ${DESIGN_FINDINGS_FILENAME}.`);
  return lines;
}

/** One-page assessment. Throws when the text exceeds the page budget. */
export function renderDesignAssessment(doc) {
  if (!doc || !Array.isArray(doc.findings)) {
    throw new Error('design assessment requires findings');
  }
  const tactical = doc.findings.filter((finding) => finding.tier === 'tactical');
  const radical = doc.findings.filter((finding) => finding.tier === 'radical');
  const screens = Number.isInteger(doc.nodeCount) ? doc.nodeCount : 0;
  const flows = Number.isInteger(doc.edgeCount) ? doc.edgeCount : 0;
  const lines = [
    '# Design assessment',
    '',
    `This pass reviews ${screens} ${plural(screens, 'screen', 'screens')} and ${flows} ${plural(flows, 'flow', 'flows')}. ${tactical.length} ${plural(tactical.length, 'tactical item', 'tactical items')} and ${radical.length} ${plural(radical.length, 'radical item', 'radical items')}.`,
    '',
    'Lenses: surprise (expectation mismatch), consistency (patterns and copy across the graph), and ergonomics.',
    '',
    ...bulletSection('Tactical', tactical, formatTactical, 5),
    '',
    ...bulletSection('Radical', radical, formatRadical, 3),
    '',
    'Every radical item goes through the solution advocate. When the dispute is only about taste, the default verdict is defer-human.',
    '',
  ];
  const text = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
  const words = countAssessmentWords(text);
  const lineCount = text.trim().split('\n').length;
  if (words > ASSESSMENT_WORD_LIMIT || lineCount > ASSESSMENT_LINE_LIMIT) {
    throw new Error(`design assessment exceeds one page (${words} words, ${lineCount} lines)`);
  }
  return text;
}

/**
 * Map one design finding onto a findings.jsonl candidate.
 * `tier`, graph links, and `defaultVerdict` stay on the design finding.
 * `fingerprint.direction` copies `direction`. `advocate` stays null until
 * the solution advocate runs.
 */
export function toCandidateFinding(finding, graph, index = 0) {
  const linked = new Set(Array.isArray(finding?.nodes) ? finding.nodes : []);
  const nodes = (Array.isArray(graph?.nodes) ? graph.nodes : []).filter((node) => linked.has(node.id));
  const route = nodes.map((node) => node.route).find((value) => typeof value === 'string' && value.startsWith('/')) || '/';
  const slot = nodes
    .flatMap((node) => (Array.isArray(node.slots) ? node.slots : []))
    .find((value) => typeof value === 'string' && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value))
    || 'design-review';
  const screenshots = [];
  for (const node of nodes) {
    const sources = Array.isArray(node.sources) ? node.sources : [];
    for (const source of sources) {
      if (screenshots.length >= 20) break;
      if (source) screenshots.push(String(source));
    }
    if (!sources.length && node.shot && screenshots.length < 20) {
      screenshots.push(`design-review-shots/${node.shot}`);
    }
  }
  const claim = String(finding.title || finding.proposal || finding.direction || 'design finding')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  const component = String(nodes[0]?.id || finding.edges?.[0] || finding.direction || 'screen').slice(0, 120);
  const scenario = route === '/' ? 'home' : route.replace(/^\//, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'design-review';
  const risk = isNonEmptyString(finding.risk)
    ? finding.risk
    : finding.tier === 'radical'
      ? 'The flow change can remove an intentional ending.'
      : 'The local change can crowd a neighboring control.';
  const why = isNonEmptyString(finding.rationale) ? finding.rationale : finding.proposal;
  return {
    id: `F-${String(index + 1).padStart(4, '0')}`,
    slot,
    scenario,
    step: `${finding.tier}-${finding.direction}`,
    category: 'design',
    severity: finding.tier === 'radical' ? 'P1' : 'P2',
    observed: claim,
    expected: finding.proposal,
    why_it_matters: why,
    suggested_fix: finding.proposal,
    risk,
    evidence: screenshots.length
      ? { screenshots, netlog_ids: [], log_refs: [] }
      : { screenshots: [], netlog_ids: [], log_refs: [`design-findings.json:${finding.id}`] },
    fingerprint: {
      kind: 'design',
      screen: route,
      component,
      lens: finding.lens,
      claim,
      direction: finding.direction,
    },
    status: 'candidate',
    decision_ref: null,
    advocate: null,
  };
}

export function readDesignJson(file, label) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error(`${label} not readable: ${file}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid ${label} JSON in ${file}: ${err.message}`);
  }
}

/**
 * Review `graph` and write design-findings.json plus design-assessment.md.
 * `outputDir` defaults to `graph.outputDir` (the design-review-shots folder).
 */
export function writeDesignReview(graph, { outputDir } = {}) {
  const dir = outputDir || graph?.outputDir;
  if (!dir) throw new Error('design review requires an output directory');
  const doc = reviewDesignGraph({ ...graph, outputDir: dir });
  const assessment = renderDesignAssessment(doc);
  fs.mkdirSync(dir, { recursive: true });
  const findingsPath = path.join(dir, DESIGN_FINDINGS_FILENAME);
  const assessmentPath = path.join(dir, DESIGN_ASSESSMENT_FILENAME);
  fs.writeFileSync(findingsPath, `${JSON.stringify(doc, null, 2)}\n`);
  fs.writeFileSync(assessmentPath, assessment);
  return { doc, assessment, findingsPath, assessmentPath };
}
