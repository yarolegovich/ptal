import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  NAV_GRAPH_FILENAME,
  NAV_GRAPH_KIND,
  NAV_GRAPH_VERSION,
  TRANSITION_ACTIONS,
  buildNavGraph,
  createNavigationTracker,
  formatTransitionLabel,
} from '../src/graph.mjs';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const cli = path.join(repoRoot, 'bin/ptal.mjs');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}

function makeTestPng(width, height, pixelFn) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rawRows = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    rawRows[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = pixelFn(x, y);
      const p = rowStart + 1 + x * 4;
      rawRows[p] = r;
      rawRows[p + 1] = g;
      rawRows[p + 2] = b;
      rawRows[p + 3] = a;
    }
  }
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(rawRows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function solid(r, g, b) {
  return makeTestPng(16, 16, () => [r, g, b, 255]);
}

function transition(action, args) {
  return {
    action,
    args,
    label: formatTransitionLabel({ action, args }),
    ok: true,
    ts: '2026-12-17T00:00:00.000Z',
  };
}

function writeCapture(slotDir, slot, name, png, fields) {
  fs.mkdirSync(slotDir, { recursive: true });
  fs.writeFileSync(path.join(slotDir, `${name}.png`), png);
  const meta = {
    name,
    slot,
    route: fields.route,
    activeFaultPreset: fields.activeFaultPreset ?? 'off',
    alerts: fields.alerts ?? [],
    layoutAudit: fields.layoutAudit ?? [],
    visibleText: fields.visibleText ?? '',
    viewport: { name: 'iphone-15' },
  };
  if (Object.hasOwn(fields, 'prevShot')) meta.prevShot = fields.prevShot;
  if (Object.hasOwn(fields, 'transition')) meta.transition = fields.transition;
  if (fields.lastAction) meta.lastAction = fields.lastAction;
  fs.writeFileSync(path.join(slotDir, `${name}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`);
}

/**
 * Two slots walk Home → Catalog, then Catalog branches to a product, the cart,
 * and an offline Home that shares Home's pixels but not its alerts.
 * Product, cart, and the offline screen have nowhere to go.
 */
function writeExampleRun(runDir, { orphan = false } = {}) {
  const home = solid(200, 40, 40);
  const catalog = solid(40, 60, 200);
  const item = solid(30, 170, 50);
  const cart = solid(220, 180, 30);
  const primary = path.join(runDir, 'shots', 'user-primary');
  const secondary = path.join(runDir, 'shots', 'user-secondary');

  writeCapture(primary, 'user-primary', '01-home', home, {
    route: '/',
    visibleText: 'Home',
    prevShot: null,
    transition: null,
  });
  writeCapture(primary, 'user-primary', '02-catalog', catalog, {
    route: '/catalog',
    visibleText: 'Catalog',
    prevShot: '01-home',
    transition: transition('click', ['Catalog']),
  });
  writeCapture(primary, 'user-primary', '03-item', item, {
    route: '/items/mug',
    visibleText: 'Mug',
    prevShot: '02-catalog',
    transition: transition('click', ['Mug']),
  });
  writeCapture(primary, 'user-primary', '04-cart', cart, {
    route: '/cart',
    visibleText: 'Cart',
    prevShot: '02-catalog',
    transition: transition('click', ['Cart']),
  });
  writeCapture(primary, 'user-primary', '05-home-offline', home, {
    route: '/',
    visibleText: 'Home',
    alerts: [{ role: 'alert', text: "You're offline" }],
    prevShot: '02-catalog',
    transition: transition('click', ['Refresh']),
  });

  writeCapture(secondary, 'user-secondary', '01-home', home, {
    route: '/',
    visibleText: 'Home',
    prevShot: null,
    transition: null,
  });
  writeCapture(secondary, 'user-secondary', '02-catalog', catalog, {
    route: '/catalog',
    visibleText: 'Catalog',
    prevShot: '01-home',
    transition: transition('click', ['Catalog']),
  });

  if (orphan) {
    writeCapture(primary, 'user-primary', '06-settings', solid(120, 0, 180), {
      route: '/settings',
      visibleText: 'Settings',
      prevShot: null,
      transition: null,
    });
  }
}

function edge(graph, action) {
  const found = graph.edges.filter((item) => item.action === action);
  assert.equal(found.length, 1, `expected one edge labelled ${action}`);
  return found[0];
}

test('formatTransitionLabel drops timing and match-mode flags', () => {
  assert.equal(formatTransitionLabel({ action: 'click', args: ['Save', '--exact'] }), 'click Save');
  assert.equal(formatTransitionLabel({ action: 'open', args: ['/home'] }), 'open /home');
  assert.equal(formatTransitionLabel({ action: 'back', args: [] }), 'back');
  assert.equal(formatTransitionLabel({ action: 'press', args: ['Enter'] }), 'press Enter');
  assert.equal(
    formatTransitionLabel({ action: 'double-click', args: ['@3', '--gap-ms', '40'] }),
    'double-click @3',
  );
  assert.equal(
    formatTransitionLabel({ action: 'click-then', args: ['@2', '--after-ms', '30', '@3'] }),
    'click-then @2 @3',
  );
  assert.equal(formatTransitionLabel({ action: 'click', args: ['Save', '--role', 'button'] }), 'click Save');
  assert.equal(formatTransitionLabel({ action: 'click', args: ['--testid', 'save'] }), 'click --testid save');
  assert.equal(formatTransitionLabel(null), '');
  assert.equal(TRANSITION_ACTIONS.has('click'), true);
  assert.equal(TRANSITION_ACTIONS.has('open'), true);
  assert.equal(TRANSITION_ACTIONS.has('wait'), false);
  assert.equal(TRANSITION_ACTIONS.has('inspect'), false);
  assert.equal(TRANSITION_ACTIONS.has('shot'), false);
});

test('navigation tracker keeps the transition action across inspect and wait', () => {
  const nav = createNavigationTracker();
  assert.deepEqual(nav.noteShot('login'), { prevShot: null, transition: null });
  assert.equal(nav.note({ action: 'inspect', args: [], ok: true }), false);
  assert.equal(nav.note({ action: 'open', args: ['/home'], ok: true, ts: 't' }), true);
  assert.equal(nav.note({ action: 'wait', args: ['10'], ok: true }), false);

  const home = nav.noteShot('home.png');
  assert.equal(home.prevShot, 'login');
  assert.equal(home.transition.action, 'open');
  assert.equal(home.transition.label, 'open /home');
  assert.equal(home.transition.ok, true);

  const again = nav.noteShot('home-again');
  assert.equal(again.prevShot, 'home');
  assert.equal(again.transition, null);

  assert.equal(nav.note({ action: 'click', args: ['Save', '--exact'], ok: false, ts: 't2' }), true);
  const failed = nav.noteShot('after');
  assert.equal(failed.prevShot, 'home-again');
  assert.equal(failed.transition.label, 'click Save');
  assert.equal(failed.transition.ok, false);
  assert.deepEqual(failed.transition.args, ['Save', '--exact']);
});

test('the example run produces a connected graph and flags dead ends', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-graph-example-'));
  try {
    writeExampleRun(runDir);
    const graph = buildNavGraph({ inputDir: runDir });

    assert.equal(graph.version, NAV_GRAPH_VERSION);
    assert.equal(graph.kind, NAV_GRAPH_KIND);
    assert.equal(graph.connected, true);
    assert.equal(graph.componentCount, 1);
    assert.equal(graph.totalScanned, 7);
    assert.equal(graph.uniqueCount, 5);
    assert.equal(graph.duplicateCount, 2);
    assert.equal(graph.nodeCount, 5);
    assert.equal(graph.edgeCount, 4);
    assert.equal(graph.components.length, 1);
    assert.equal(graph.components[0].length, 5);

    const home = graph.nodes.find((node) => node.sources.some((src) => src.endsWith('user-primary/01-home.png')));
    const catalog = graph.nodes.find((node) => node.route === '/catalog');
    const item = graph.nodes.find((node) => node.route === '/items/mug');
    const cart = graph.nodes.find((node) => node.route === '/cart');
    const offline = graph.nodes.find((node) => node.id.includes('home-offline'));

    assert.ok(home && catalog && item && cart && offline);
    assert.equal(graph.nodes.filter((node) => node.route === '/').length, 2);
    assert.notEqual(home.id, offline.id);
    assert.deepEqual(home.slots, ['user-primary', 'user-secondary']);
    assert.equal(home.captures, 2);
    assert.equal(catalog.captures, 2);
    assert.deepEqual(home.sources, ['shots/user-primary/01-home.png', 'shots/user-secondary/01-home.png']);

    assert.equal(home.entry, true);
    assert.equal(home.deadEnd, false);
    assert.deepEqual(graph.entryPoints, [home.id]);

    for (const leaf of [item, cart, offline]) {
      assert.equal(leaf.entry, false, leaf.id);
      assert.equal(leaf.deadEnd, true, leaf.id);
      assert.equal(graph.deadEnds.includes(leaf.id), true);
      assert.equal(
        graph.edges.some((itemEdge) => itemEdge.from === leaf.id && itemEdge.to !== leaf.id),
        false,
      );
    }
    assert.deepEqual(graph.deadEnds, [item.id, cart.id, offline.id].sort());
    assert.equal(catalog.deadEnd, false);
    assert.equal(catalog.entry, false);

    const toCatalog = edge(graph, 'click Catalog');
    assert.equal(toCatalog.from, home.id);
    assert.equal(toCatalog.to, catalog.id);
    assert.equal(toCatalog.command, 'click');
    assert.deepEqual(toCatalog.args, ['Catalog']);
    assert.equal(toCatalog.count, 2);
    assert.equal(toCatalog.id, `${home.id} -> ${catalog.id} | click Catalog`);

    assert.equal(edge(graph, 'click Mug').from, catalog.id);
    assert.equal(edge(graph, 'click Mug').to, item.id);
    assert.equal(edge(graph, 'click Mug').count, 1);
    assert.equal(edge(graph, 'click Cart').to, cart.id);
    assert.equal(edge(graph, 'click Refresh').to, offline.id);

    assert.equal(path.basename(graph.graphPath), NAV_GRAPH_FILENAME);
    assert.equal(fs.existsSync(path.join(path.dirname(graph.graphPath), 'INDEX.md')), true);
    const onDisk = JSON.parse(fs.readFileSync(graph.graphPath, 'utf8'));
    assert.equal(onDisk.connected, true);
    assert.deepEqual(onDisk.deadEnds, graph.deadEnds);
    assert.deepEqual(onDisk.entryPoints, graph.entryPoints);
    assert.equal(onDisk.edges.find((itemEdge) => itemEdge.action === 'click Catalog').count, 2);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('ptal capture --from-shots writes that connected example and lists its dead ends without creating product-map', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-graph-cli-'));
  try {
    writeExampleRun(runDir);
    const result = spawnSync(process.execPath, [cli, 'capture', '--from-shots', '--run-dir', runDir], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /navigation graph written/);
    assert.match(result.stdout, /Connected:\s+yes/);
    assert.match(result.stdout, /Dead ends:\s+\S+/);
    assert.doesNotMatch(result.stdout, /Dead ends:\s+\(none\)/);

    const graph = JSON.parse(
      fs.readFileSync(path.join(runDir, 'design-review-shots', NAV_GRAPH_FILENAME), 'utf8'),
    );
    assert.equal(graph.connected, true);
    assert.equal(graph.deadEnds.length, 3);
    assert.equal(graph.nodeCount, 5);
    assert.equal(fs.existsSync(path.join(runDir, '.ptal', 'product-map.json')), false);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('an unreachable screen disconnects the graph and is flagged as a dead end', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-graph-orphan-'));
  try {
    writeExampleRun(runDir, { orphan: true });
    const graph = buildNavGraph({ inputDir: runDir });
    const settings = graph.nodes.find((node) => node.route === '/settings');
    assert.ok(settings);
    assert.equal(graph.connected, false);
    assert.equal(graph.componentCount, 2);
    assert.equal(settings.entry, true);
    assert.equal(settings.deadEnd, true);
    assert.equal(graph.entryPoints.includes(settings.id), true);
    assert.equal(graph.deadEnds.includes(settings.id), true);
    assert.equal(graph.deadEnds.length, 4);
    assert.equal(
      graph.components.some((ids) => ids.length === 1 && ids[0] === settings.id),
      true,
    );
    assert.equal(
      graph.components.some((ids) => ids.length === 5),
      true,
    );
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('a scroll that stays on the same screen is a self-loop and still a dead end', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-graph-loop-'));
  const slotDir = path.join(runDir, 'shots', 'user-primary');
  const png = solid(10, 20, 30);
  try {
    writeCapture(slotDir, 'user-primary', '01-only', png, {
      route: '/only',
      visibleText: 'Only',
      prevShot: null,
      transition: null,
    });
    writeCapture(slotDir, 'user-primary', '02-only-again', png, {
      route: '/only',
      visibleText: 'Only',
      prevShot: '01-only',
      transition: transition('scroll', ['200']),
    });
    const graph = buildNavGraph({ inputDir: runDir });
    assert.equal(graph.nodeCount, 1);
    assert.equal(graph.duplicateCount, 1);
    assert.equal(graph.connected, true);
    assert.equal(graph.edgeCount, 1);
    assert.equal(graph.edges[0].from, graph.edges[0].to);
    assert.equal(graph.edges[0].action, 'scroll 200');
    assert.equal(graph.edges[0].count, 1);
    assert.equal(graph.nodes[0].entry, true);
    assert.equal(graph.nodes[0].deadEnd, true);
    assert.deepEqual(graph.deadEnds, [graph.nodes[0].id]);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('shots without a transition object still link through lastAction, and an explicit null does not', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-graph-fallback-'));
  const slotDir = path.join(runDir, 'shots', 'user-primary');
  try {
    writeCapture(slotDir, 'user-primary', '01-start', solid(1, 2, 3), {
      route: '/start',
      visibleText: 'Start',
      prevShot: null,
    });
    writeCapture(slotDir, 'user-primary', '02-next', solid(4, 5, 6), {
      route: '/next',
      visibleText: 'Next',
      prevShot: '01-start',
      lastAction: { action: 'click', args: ['Next'], ok: true },
    });
    writeCapture(slotDir, 'user-primary', '03-stuck', solid(7, 8, 9), {
      route: '/stuck',
      visibleText: 'Stuck',
      prevShot: '02-next',
      transition: null,
      lastAction: { action: 'click', args: ['Ignored'], ok: true },
    });
    const graph = buildNavGraph({ inputDir: runDir });
    assert.equal(graph.edgeCount, 1);
    assert.equal(graph.edges[0].action, 'click Next');
    assert.equal(graph.edges[0].count, 1);
    const stuck = graph.nodes.find((node) => node.route === '/stuck');
    assert.equal(stuck.deadEnd, true);
    assert.equal(graph.edges.some((item) => item.to === stuck.id), false);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('an unresolved prevShot does not invent an edge', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-graph-missing-'));
  const slotDir = path.join(runDir, 'shots', 'user-primary');
  try {
    writeCapture(slotDir, 'user-primary', '01-ghost', solid(9, 9, 9), {
      route: '/ghost',
      visibleText: 'Ghost',
      prevShot: 'missing',
      transition: transition('click', ['Gone']),
    });
    const graph = buildNavGraph({ inputDir: runDir });
    assert.equal(graph.connected, true);
    assert.equal(graph.edgeCount, 0);
    assert.equal(graph.nodes[0].entry, true);
    assert.equal(graph.nodes[0].deadEnd, true);
    assert.deepEqual(graph.entryPoints, [graph.nodes[0].id]);
    assert.deepEqual(graph.deadEnds, [graph.nodes[0].id]);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('an empty run is not a connected graph', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-graph-empty-'));
  try {
    const graph = buildNavGraph({ inputDir: runDir });
    assert.equal(graph.connected, false);
    assert.deepEqual(graph.nodes, []);
    assert.deepEqual(graph.edges, []);
    assert.deepEqual(graph.entryPoints, []);
    assert.deepEqual(graph.deadEnds, []);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('help lists capture --from-shots for nav-graph.json', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./graph'], './src/graph.mjs');

  const result = spawnSync(process.execPath, [cli, 'help'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /capture \[--from-shots\]/);
  assert.match(result.stdout, /nav-graph\.json/);
});
