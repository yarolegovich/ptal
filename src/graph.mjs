/**
 * Navigation graph for a curated PTAL run.
 *
 * Each shot sidecar records `prevShot` and `transition` — the previous capture
 * in that slot and the action that opened this screen. `buildNavGraph` deduplicates
 * first (so nodes follow the same route / fault / alert / audit / text identity
 * as `design-review-shots/`), then writes `nav-graph.json`:
 *
 * - one node per unique screen
 * - one edge per (from, to, action), with `count` for how often that transition was captured
 * - `entryPoints` and `deadEnds`, mirrored as `entry` / `deadEnd` on each node
 * - `connected` when those nodes form a single weak component
 *
 * Node ids and edge ids are stable handles. A self-loop does not count as leaving
 * a screen, so a screen whose only transitions land back on itself is a dead end.
 * Entry points are session starts (`prevShot` empty) and any screen nothing else reaches.
 */

import fs from 'node:fs';
import path from 'node:path';

import { curateScreenshots } from './dedup.mjs';
import { resolveRunDir } from './config.mjs';
import { getArg } from './utils.mjs';

export const NAV_GRAPH_VERSION = 1;
export const NAV_GRAPH_KIND = 'ptal.nav-graph';
export const NAV_GRAPH_FILENAME = 'nav-graph.json';

/** Commands that can open the next screen. inspect, wait, shot, and other reads do not. */
export const TRANSITION_ACTIONS = new Set([
  'open',
  'click',
  'double-click',
  'click-then',
  'fill',
  'press',
  'scroll',
  'back',
  'reload',
]);

const BOOLEAN_FLAGS = new Set(['--exact', '--full', '--json']);
const VALUE_FLAGS = new Set(['--gap-ms', '--after-ms', '--role']);

/**
 * Stable edge label for a driver action. Timing and match-mode flags are dropped
 * so `click Save --exact` and `click Save` count as the same transition.
 */
export function formatTransitionLabel(entry) {
  if (!entry || !entry.action) return '';
  const args = Array.isArray(entry.args) ? entry.args.map((part) => String(part)) : [];
  const kept = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      kept.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (BOOLEAN_FLAGS.has(flag)) continue;
    if (VALUE_FLAGS.has(flag)) {
      if (eq === -1 && i + 1 < args.length && !args[i + 1].startsWith('--')) i += 1;
      continue;
    }
    kept.push(arg);
  }
  return kept.length ? `${entry.action} ${kept.join(' ')}` : String(entry.action);
}

/**
 * Per-slot session memory: the previous shot name, and the latest transition
 * action since that shot. Observation commands do not replace the transition.
 */
export function createNavigationTracker() {
  let prevShot = null;
  let transition = null;

  function copyTransition() {
    if (!transition) return null;
    return {
      action: transition.action,
      args: [...transition.args],
      label: transition.label,
      ok: transition.ok,
      ts: transition.ts,
    };
  }

  return {
    note(entry) {
      if (!entry || !TRANSITION_ACTIONS.has(entry.action)) return false;
      const label = formatTransitionLabel(entry);
      if (!label) return false;
      transition = {
        action: entry.action,
        args: Array.isArray(entry.args) ? entry.args.map((part) => String(part)) : [],
        label,
        ok: entry.ok !== false,
        ts: entry.ts ?? null,
      };
      return true;
    },

    /** Current prevShot and transition without consuming them. */
    peek() {
      return { prevShot, transition: copyTransition() };
    },

    noteShot(name) {
      const shotName = String(name ?? '').replace(/\.png$/i, '') || null;
      const recorded = { prevShot, transition: copyTransition() };
      if (shotName) prevShot = shotName;
      transition = null;
      return recorded;
    },
  };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function sidecarPath(pngPath) {
  return pngPath.replace(/\.png$/i, '.meta.json');
}

function nodeIdFromOutName(outName) {
  return String(outName).replace(/\.png$/i, '');
}

function runDirFromManifest(manifest) {
  return path.basename(manifest.inputDir) === 'shots' ? path.dirname(manifest.inputDir) : manifest.inputDir;
}

function relPath(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function shotNameOf(meta, pngPath) {
  const raw = meta?.name ? String(meta.name) : path.basename(pngPath, path.extname(pngPath));
  return raw.replace(/\.png$/i, '');
}

function normalizeShotRef(value) {
  if (value == null || value === '') return null;
  const base = path.basename(String(value)).replace(/\.png$/i, '');
  return base || null;
}

function actionFromMeta(meta) {
  if (!meta || typeof meta !== 'object') return null;
  if (Object.hasOwn(meta, 'transition')) {
    const transition = meta.transition;
    if (!transition || typeof transition !== 'object') return null;
    const label = transition.label || formatTransitionLabel(transition);
    if (!label) return null;
    return {
      label,
      command: transition.action || label.split(/\s+/)[0],
      args: Array.isArray(transition.args) ? transition.args.map((part) => String(part)) : [],
    };
  }
  const last = meta.lastAction;
  if (!last || typeof last !== 'object' || !TRANSITION_ACTIONS.has(last.action)) return null;
  const label = formatTransitionLabel(last);
  if (!label) return null;
  return {
    label,
    command: last.action,
    args: Array.isArray(last.args) ? last.args.map((part) => String(part)) : [],
  };
}

function collectCaptures(manifest) {
  const keptByOut = new Map(manifest.kept.map((item) => [item.outName, item]));
  const captures = [];

  const push = (source, slot, route, outName) => {
    const meta = readJson(sidecarPath(source));
    captures.push({
      source,
      slot,
      route,
      nodeId: nodeIdFromOutName(outName),
      outName,
      meta,
      name: shotNameOf(meta, source),
    });
  };

  for (const item of manifest.kept) {
    push(item.source, item.slot, item.route, item.outName);
  }
  for (const dup of manifest.duplicates) {
    const kept = keptByOut.get(dup.duplicateOf);
    if (!kept) continue;
    push(dup.source, dup.slot || kept.slot, dup.route || kept.route, kept.outName);
  }
  return captures;
}

function weakComponents(nodeIds, edges) {
  const parent = new Map(nodeIds.map((id) => [id, id]));
  const find = (id) => {
    let cur = id;
    while (parent.get(cur) !== cur) {
      parent.set(cur, parent.get(parent.get(cur)));
      cur = parent.get(cur);
    }
    return cur;
  };
  const union = (a, b) => {
    const pa = find(a);
    const pb = find(b);
    if (pa !== pb) parent.set(pa, pb);
  };
  for (const edge of edges) {
    if (edge.from !== edge.to && parent.has(edge.from) && parent.has(edge.to)) {
      union(edge.from, edge.to);
    }
  }
  const groups = new Map();
  for (const id of nodeIds) {
    const root = find(id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(id);
  }
  return [...groups.values()]
    .map((ids) => ids.sort((a, b) => a.localeCompare(b)))
    .sort((a, b) => a[0].localeCompare(b[0]));
}

function assembleNavGraph(manifest) {
  const runDir = runDirFromManifest(manifest);
  const captures = collectCaptures(manifest);
  const bySlotName = new Map();
  for (const cap of captures) {
    bySlotName.set(`${cap.slot}\0${cap.name}`, cap);
  }

  const capsByNode = new Map();
  for (const cap of captures) {
    if (!capsByNode.has(cap.nodeId)) capsByNode.set(cap.nodeId, []);
    capsByNode.get(cap.nodeId).push(cap);
  }

  const keptById = new Map(manifest.kept.map((item) => [nodeIdFromOutName(item.outName), item]));
  const sessionEntry = new Set();
  for (const cap of captures) {
    if (!normalizeShotRef(cap.meta?.prevShot)) sessionEntry.add(cap.nodeId);
  }

  const edgeMap = new Map();
  for (const cap of captures) {
    const ref = normalizeShotRef(cap.meta?.prevShot);
    if (!ref) continue;
    const prev = bySlotName.get(`${cap.slot}\0${ref}`);
    if (!prev) continue;
    const action = actionFromMeta(cap.meta);
    if (!action) continue;
    const key = `${prev.nodeId}\0${cap.nodeId}\0${action.label}`;
    let edge = edgeMap.get(key);
    if (!edge) {
      edge = {
        from: prev.nodeId,
        to: cap.nodeId,
        action: action.label,
        command: action.command,
        args: action.args,
        count: 0,
      };
      edgeMap.set(key, edge);
    }
    edge.count += 1;
  }

  const edges = [...edgeMap.values()].sort(
    (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.action.localeCompare(b.action),
  );
  for (const edge of edges) {
    edge.id = `${edge.from} -> ${edge.to} | ${edge.action}`;
  }

  const outgoing = new Set();
  const incoming = new Set();
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    outgoing.add(edge.from);
    incoming.add(edge.to);
  }

  const nodes = [];
  for (const [id, caps] of capsByNode) {
    const kept = keptById.get(id);
    nodes.push({
      id,
      route: kept?.route ?? caps[0].route,
      slots: [...new Set(caps.map((cap) => cap.slot))].sort(),
      shot: kept?.outName ?? null,
      meta: kept?.outMetaName ?? null,
      sources: caps.map((cap) => relPath(runDir, cap.source)).sort(),
      captures: caps.length,
      activeFaultPreset: kept?.activeFaultPreset ?? null,
      entry: sessionEntry.has(id) || !incoming.has(id),
      deadEnd: !outgoing.has(id),
    });
  }
  nodes.sort((a, b) => a.id.localeCompare(b.id));

  const components = weakComponents(nodes.map((node) => node.id), edges);
  const entryPoints = nodes.filter((node) => node.entry).map((node) => node.id);
  const deadEnds = nodes.filter((node) => node.deadEnd).map((node) => node.id);

  return {
    version: NAV_GRAPH_VERSION,
    kind: NAV_GRAPH_KIND,
    runDir,
    outputDir: manifest.outputDir,
    connected: components.length === 1,
    componentCount: components.length,
    components,
    entryPoints,
    deadEnds,
    totalScanned: manifest.totalScanned,
    uniqueCount: manifest.uniqueCount,
    duplicateCount: manifest.duplicateCount,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    nodes,
    edges,
  };
}

/**
 * Deduplicate `inputDir` and write `nav-graph.json` into the curated bundle.
 * Nodes are the unique screens from that dedup pass.
 */
export function buildNavGraph({ inputDir, outputDir, threshold = 0.98 } = {}) {
  if (!inputDir) throw new Error('buildNavGraph requires inputDir');
  const manifest = curateScreenshots({ inputDir, outputDir, threshold });
  const graph = assembleNavGraph(manifest);
  const graphPath = path.join(manifest.outputDir, NAV_GRAPH_FILENAME);
  fs.writeFileSync(graphPath, `${JSON.stringify(graph, null, 2)}\n`, 'utf8');
  return { ...graph, graphPath };
}

export async function cmdGraph(args = []) {
  const { runDir, threshold } = await resolveRunDir(args);
  const outDir = getArg(args, '--out', path.join(runDir, 'design-review-shots'));
  const graph = buildNavGraph({ inputDir: runDir, outputDir: outDir, threshold });
  console.log('[ptal] navigation graph written');
  console.log(`  Nodes:      ${graph.nodeCount}`);
  console.log(`  Edges:      ${graph.edgeCount}`);
  console.log(`  Connected:  ${graph.connected ? 'yes' : 'no'}`);
  console.log(`  Entries:    ${graph.entryPoints.join(', ') || '(none)'}`);
  console.log(`  Dead ends:  ${graph.deadEnds.join(', ') || '(none)'}`);
  console.log(`  Graph:      ${graph.graphPath}`);
}
