import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DESIGN_FINDINGS_FILENAME,
  DESIGN_FINDINGS_KIND,
  DESIGN_FINDINGS_VERSION,
  applyDesignCaptures,
  assertDesignFindings,
  prepareDesignFinding,
  renderDesignAssessment,
  toCandidateFinding,
} from '../src/design-review.mjs';
import { normalizeFinding } from '../src/findings.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(repoRoot, 'bin/ptal.mjs');

function tempDir(prefix = 'ptal-design-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sampleGraph() {
  return {
    version: 1,
    kind: 'ptal.nav-graph',
    nodeCount: 2,
    edgeCount: 1,
    connected: true,
    entryPoints: ['001_home'],
    deadEnds: ['002_cart'],
    nodes: [
      { id: '001_home', route: '/', slot: 'user-primary', viewport: 'iphone-15', shot: '001_home.png' },
      { id: '002_cart', route: '/cart', slot: 'user-primary', viewport: 'iphone-15', shot: '002_cart.png' },
    ],
    edges: [
      { id: 'e1', from: '001_home', to: '002_cart', action: 'click Cart', count: 1 },
    ],
  };
}

function sampleDoc(graph) {
  return {
    version: DESIGN_FINDINGS_VERSION,
    kind: DESIGN_FINDINGS_KIND,
    graph: 'nav-graph.json',
    nodeCount: graph.nodeCount,
    edgeCount: graph.edgeCount,
    findings: [
      prepareDesignFinding({
        id: 'DF-0001',
        tier: 'tactical',
        lens: 'ergonomics',
        dimension: 'layout',
        changeKind: 'local',
        direction: 'enlarge-target',
        title: 'Enlarge Pay button on /cart',
        nodes: ['002_cart'],
        edges: [],
        proposal: 'Increase Pay button height to at least 44px on /cart.',
      }),
      prepareDesignFinding({
        id: 'DF-0002',
        tier: 'radical',
        lens: 'consistency',
        dimension: 'flow',
        changeKind: 'ia',
        direction: 'add-exit',
        title: 'Add explicit exit path from cart',
        nodes: ['002_cart'],
        edges: [],
        proposal: 'Replace dead-end cart view with a persistent back navigation header.',
        rationale: 'Users have no clear return path to the catalog.',
        risk: 'Adds vertical chrome on compact screens.',
        tasteOnly: true,
        advocate: 'required',
        defaultVerdict: 'defer-human',
      }),
    ],
  };
}

test('assertDesignFindings, renderDesignAssessment, and toCandidateFinding validate LLM-authored docs', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./design-review'], './src/design-review.mjs');

  const graph = sampleGraph();
  const doc = sampleDoc(graph);
  assert.doesNotThrow(() => assertDesignFindings(doc, graph));

  const assessment = renderDesignAssessment(doc);
  assert.match(assessment, /# Design assessment/);
  assert.match(assessment, /1 tactical item/);
  assert.match(assessment, /1 radical item/);

  const candidate = normalizeFinding(toCandidateFinding(doc.findings[0], graph, 0));
  assert.equal(candidate.category, 'design');
  assert.equal(candidate.fingerprint.direction, 'enlarge-target');
  assert.equal('tier' in candidate, false);

  // Permissive validator accepts arbitrary IDs and missing graph nodes.
  const customDoc = {
    findings: [{ id: 'custom-1', title: 'Anything goes', extra: true }],
  };
  assert.doesNotThrow(() => assertDesignFindings(customDoc, graph));
});

test('applyDesignCaptures pairs tactical before/after and radical mockup shots', () => {
  const runDir = tempDir();
  try {
    const graph = sampleGraph();
    const doc = sampleDoc(graph);
    const shotDir = path.join(runDir, 'shots', 'user-primary');
    fs.mkdirSync(shotDir, { recursive: true });
    for (const name of ['02-cart.png', '02-cart-after.png', 'cart-mockup.png']) {
      fs.writeFileSync(path.join(shotDir, name), 'png');
    }
    const metas = [
      {
        name: '02-cart',
        route: '/cart',
        slot: 'user-primary',
        viewport: 'iphone-15',
        locale: 'en-US',
        colorScheme: 'light',
        file: path.join(shotDir, '02-cart.png'),
        relPath: 'shots/user-primary/02-cart.png',
        capture: 'before',
        finding: 'DF-0001',
      },
      {
        name: '02-cart-after',
        route: '/cart',
        slot: 'user-primary',
        viewport: 'iphone-15',
        locale: 'en-US',
        colorScheme: 'light',
        file: path.join(shotDir, '02-cart-after.png'),
        relPath: 'shots/user-primary/02-cart-after.png',
        capture: 'after',
        finding: 'DF-0001',
      },
      {
        name: 'cart-mockup',
        route: '/cart',
        slot: 'user-primary',
        viewport: 'iphone-15',
        locale: 'en-US',
        colorScheme: 'light',
        file: path.join(shotDir, 'cart-mockup.png'),
        relPath: 'shots/user-primary/cart-mockup.png',
        capture: 'mockup',
        finding: 'DF-0002',
      },
    ];
    const paired = applyDesignCaptures(doc, { ...graph, outputDir: path.join(runDir, 'design-review-shots') }, metas, { runDir });
    assert.equal(paired.findings[0].after, 'shots/user-primary/02-cart-after.png');
    assert.equal(paired.findings[1].mockup, 'shots/user-primary/cart-mockup.png');
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('CLI report --design supports --check', () => {
  const runDir = tempDir();
  try {
    const outDir = path.join(runDir, 'design-review-shots');
    fs.mkdirSync(outDir, { recursive: true });
    const graph = sampleGraph();
    const doc = sampleDoc(graph);
    fs.writeFileSync(path.join(outDir, 'nav-graph.json'), JSON.stringify(graph, null, 2));
    fs.writeFileSync(path.join(outDir, DESIGN_FINDINGS_FILENAME), JSON.stringify(doc, null, 2));

    const ok = spawnSync(process.execPath, [cli, 'report', '--design', '--check', '--run-dir', runDir], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /design findings ok \(2 items\)/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
