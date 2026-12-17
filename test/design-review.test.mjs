import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { buildNavGraph } from '../src/graph.mjs';
import {
  ASSESSMENT_WORD_LIMIT,
  AUDIT_RULES,
  DESIGN_ASSESSMENT_FILENAME,
  DESIGN_FINDINGS_FILENAME,
  DESIGN_FINDINGS_KIND,
  DESIGN_LENSES,
  applyDesignCaptures,
  assertDesignFindings,
  countAssessmentWords,
  prepareDesignFinding,
  readShotSidecars,
  renderDesignAssessment,
  reviewDesignGraph,
  toCandidateFinding,
  writeDesignReview,
} from '../src/design-review.mjs';
import { normalizeFinding } from '../src/findings.mjs';
import { advocateDecision, BUDGET_PRESETS, isRadicalFinding } from '../src/budget.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
    label: `${action} ${args.join(' ')}`.trim(),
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
  fs.writeFileSync(path.join(slotDir, `${name}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`);
}

/**
 * The navigation-graph example: Home → Catalog, then Catalog branches to a
 * product, the cart, and an offline Home that shares Home's pixels but not its alerts.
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

function documentOf(findings, counts = {}) {
  return {
    version: 1,
    kind: DESIGN_FINDINGS_KIND,
    graph: 'nav-graph.json',
    nodeCount: counts.nodeCount ?? 1,
    edgeCount: counts.edgeCount ?? 0,
    findings,
  };
}

function tasteFinding(overrides = {}) {
  return {
    tier: 'radical',
    lens: 'consistency',
    dimension: 'flow',
    changeKind: 'ia',
    direction: 'relocate-destructive-action',
    title: 'Move account deletion out of settings',
    nodes: ['settings'],
    edges: [],
    proposal: 'Move account deletion out of the settings information architecture and into its own confirmation flow.',
    rationale: 'The disagreement is whether deletion belongs on settings. The capture shows no mis-tap and no mismatched destination.',
    risk: 'A separate flow adds a step someone who already found the control would have to learn.',
    tasteOnly: true,
    advocate: 'required',
    ...overrides,
  };
}

test('the example run yields at least one tactical and one radical finding, each tied to graph nodes', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-design-example-'));
  try {
    writeExampleRun(runDir);
    const graph = buildNavGraph({ inputDir: runDir });
    const first = reviewDesignGraph(graph);
    const second = reviewDesignGraph(graph);
    assert.deepEqual(second, first);

    const tactical = first.findings.filter((finding) => finding.tier === 'tactical');
    const radical = first.findings.filter((finding) => finding.tier === 'radical');
    assert.ok(tactical.length >= 1);
    assert.ok(radical.length >= 1);

    const nodeIds = new Set(graph.nodes.map((node) => node.id));
    const edgeIds = new Set(graph.edges.map((edge) => edge.id));
    for (const finding of first.findings) {
      assert.match(finding.id, /^DF-\d{4}$/);
      assert.equal(typeof finding.direction, 'string');
      assert.match(finding.direction, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      assert.ok(finding.nodes.length >= 1, finding.id);
      for (const id of finding.nodes) assert.ok(nodeIds.has(id), id);
      for (const id of finding.edges) assert.ok(edgeIds.has(id), id);
    }

    const homeNodes = graph.nodes.filter((node) => node.route === '/').map((node) => node.id);
    const catalog = graph.nodes.find((node) => node.route === '/catalog');
    const item = graph.nodes.find((node) => node.route === '/items/mug');
    const cart = graph.nodes.find((node) => node.route === '/cart');
    const offline = graph.nodes.find((node) => node.id.includes('home-offline'));
    assert.ok(catalog && item && cart && offline);
    assert.equal(homeNodes.length, 2);

    const exits = tactical.filter((finding) => finding.direction === 'add-exit');
    assert.deepEqual(
      exits.map((finding) => finding.nodes[0]).sort(),
      [item.id, cart.id, offline.id].sort(),
    );
    for (const finding of exits) {
      assert.equal(finding.lens, 'ergonomics');
      assert.equal(finding.changeKind, 'local');
      assert.equal(finding.advocate, 'optional');
      assert.equal(finding.tasteOnly, false);
      assert.equal(finding.defaultVerdict, null);
    }

    const surprise = radical.find((finding) => finding.direction === 'keep-state-on-existing-screen');
    assert.ok(surprise);
    assert.equal(surprise.lens, 'surprise');
    assert.equal(surprise.changeKind, 'ia');
    assert.equal(surprise.advocate, 'required');
    assert.equal(surprise.tasteOnly, false);
    assert.equal(surprise.defaultVerdict, null);
    assert.match(surprise.rationale, /You're offline/);
    assert.match(surprise.proposal, /information architecture/);
    assert.ok(surprise.risk);
    for (const id of homeNodes) assert.ok(surprise.nodes.includes(id));
    const refresh = graph.edges.find((edge) => edge.action === 'click Refresh');
    assert.ok(surprise.edges.includes(refresh.id));

    const loop = radical.find((finding) => finding.direction === 'return-to-source');
    assert.ok(loop);
    assert.equal(loop.lens, 'consistency');
    assert.equal(loop.changeKind, 'flow');
    assert.equal(loop.advocate, 'required');
    assert.ok(loop.nodes.includes(catalog.id));
    assert.ok(loop.nodes.includes(item.id));
    assert.ok(loop.nodes.includes(cart.id));
    assert.ok(loop.nodes.includes(offline.id));
    assert.match(loop.proposal, /flow/i);
    assert.ok(loop.risk);

    const lenses = new Set(first.findings.map((finding) => finding.lens));
    for (const lens of DESIGN_LENSES) assert.ok(lenses.has(lens), lens);

    first.findings.forEach((finding, index) => {
      const candidate = normalizeFinding(toCandidateFinding(finding, graph, index));
      assert.equal(candidate.category, 'design');
      assert.equal(candidate.fingerprint.direction, finding.direction);
      assert.equal(candidate.fingerprint.lens, finding.lens);
      assert.equal(candidate.status, 'candidate');
      assert.equal(candidate.advocate, null);
      assert.equal(candidate.decision_ref, null);
    });
    const radicalFinding = radical[0];
    assert.equal(isRadicalFinding(radicalFinding), true);
    assert.equal(isRadicalFinding(tactical[0]), false);
    assert.equal(advocateDecision(radicalFinding, BUDGET_PRESETS.deep, 0).allow, true);

    const assessment = renderDesignAssessment(first);
    assert.ok(countAssessmentWords(assessment) <= ASSESSMENT_WORD_LIMIT);
    assert.ok(assessment.trim().split('\n').length <= 80);
    assert.match(assessment, /tactical/i);
    assert.match(assessment, /radical/i);
    assert.match(assessment, /solution advocate/);
    assert.match(assessment, /defer-human/);
    assert.match(assessment, /surprise/);
    assert.match(assessment, /consistency/);
    assert.match(assessment, /ergonomics/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('an unreachable screen is a radical information-architecture finding', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-design-orphan-'));
  try {
    writeExampleRun(runDir, { orphan: true });
    const graph = buildNavGraph({ inputDir: runDir });
    const doc = reviewDesignGraph(graph);
    const settings = graph.nodes.find((node) => node.route === '/settings');
    const orphan = doc.findings.find((finding) => finding.direction === 'connect-orphan-screen');
    assert.ok(orphan);
    assert.equal(orphan.tier, 'radical');
    assert.equal(orphan.changeKind, 'ia');
    assert.ok(orphan.nodes.includes(settings.id));
    assert.equal(
      doc.findings.some((finding) => finding.direction === 'add-exit' && finding.nodes.includes(settings.id)),
      false,
    );
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('layout audit warnings become tactical findings on that screen', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-design-audit-'));
  try {
    writeExampleRun(runDir);
    const graph = buildNavGraph({ inputDir: runDir });
    const cart = graph.nodes.find((node) => node.route === '/cart');
    const metaPath = path.join(graph.outputDir, cart.meta);
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    meta.layoutAudit = [
      {
        rule: 'small-tap-target',
        severity: 'warn',
        message: 'Interactive target "Pay" is 20x20px (min 44x44px)',
        element: 'Pay',
      },
      { rule: 'mid-word-wrap', severity: 'warn', message: 'Badge "PREMIUM" wraps mid-word', element: 'PREMIUM' },
    ];
    fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`);

    const doc = reviewDesignGraph(graph);
    const enlarge = doc.findings.find((finding) => finding.direction === 'enlarge-target');
    const wrap = doc.findings.find((finding) => finding.direction === 'keep-label-intact');
    assert.ok(enlarge);
    assert.deepEqual(enlarge.nodes, [cart.id]);
    assert.equal(enlarge.lens, 'ergonomics');
    assert.equal(enlarge.tier, 'tactical');
    assert.match(enlarge.proposal, /Pay/);
    assert.ok(wrap);
    assert.equal(wrap.lens, 'consistency');
    assert.equal(AUDIT_RULES['fixed-bar-occlusion'].direction, 'clear-fixed-bar');
    assert.equal(AUDIT_RULES['offscreen-alert'].direction, 'bring-alert-onscreen');
    assert.equal(AUDIT_RULES['horizontal-overflow'].direction, 'contain-overflow');
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('a single screen and an empty graph produce no findings and a one-page assessment', () => {
  const alone = reviewDesignGraph({
    nodes: [{ id: 'only', route: '/only', entry: true, deadEnd: true }],
    edges: [],
    components: [['only']],
    entryPoints: ['only'],
    deadEnds: ['only'],
  });
  assert.deepEqual(alone.findings, []);
  const assessment = renderDesignAssessment(alone);
  assert.match(assessment, /0 tactical items and 0 radical items/);
  assert.ok(countAssessmentWords(assessment) <= ASSESSMENT_WORD_LIMIT);

  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-design-empty-'));
  try {
    const graph = buildNavGraph({ inputDir: runDir });
    const doc = reviewDesignGraph(graph);
    assert.deepEqual(doc.findings, []);
    assert.equal(doc.nodeCount, 0);
    assert.equal(doc.edgeCount, 0);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('radical items go through the advocate, and taste-only disputes default to defer-human', () => {
  const prepared = prepareDesignFinding(tasteFinding({ advocate: undefined, defaultVerdict: undefined }));
  assert.equal(prepared.advocate, 'required');
  assert.equal(prepared.defaultVerdict, 'defer-human');
  assertDesignFindings(documentOf([{ ...prepared, id: 'DF-0001' }]));

  const tactical = prepareDesignFinding({
    tier: 'tactical',
    lens: 'ergonomics',
    dimension: 'layout',
    changeKind: 'local',
    direction: 'enlarge-target',
    title: 'Enlarge Pay',
    nodes: ['cart'],
    proposal: 'Make Pay at least 44 by 44 pixels on this screen.',
    tasteOnly: true,
  });
  assert.equal(tactical.advocate, 'optional');
  assert.equal(tactical.defaultVerdict, 'defer-human');
  assertDesignFindings(documentOf([{ ...tactical, id: 'DF-0002' }]));

  assert.throws(
    () => assertDesignFindings(documentOf([{ ...prepared, id: 'DF-0003', defaultVerdict: 'accept' }])),
    /taste-only disputes default to defer-human/,
  );
  assert.throws(
    () => assertDesignFindings(documentOf([{ ...prepared, id: 'DF-0004', advocate: 'optional' }])),
    /radical items go through the solution advocate/,
  );
  assert.throws(
    () => assertDesignFindings(documentOf([{
      ...prepared,
      id: 'DF-0005',
      tasteOnly: false,
      defaultVerdict: 'defer-human',
    }])),
    /only when the dispute is taste-only/,
  );
  assert.throws(
    () => assertDesignFindings(documentOf([{ ...prepared, id: 'DF-0006', changeKind: 'local' }])),
    /flow or IA change/,
  );
  assert.throws(
    () => assertDesignFindings(documentOf([{ ...prepared, id: 'DF-0007', direction: 'Make it pop' }])),
    /direction must be a kebab-case change/,
  );
  assert.throws(
    () => assertDesignFindings(documentOf([{ ...prepared, id: 'DF-0008', nodes: [], edges: [] }])),
    /link the finding to a graph node or edge/,
  );
  assert.throws(
    () => assertDesignFindings(documentOf([{ ...prepared, id: 'DF-0009', rationale: '' }])),
    /radical items require a rationale/,
  );
});

test('a long review still fits on one page', () => {
  const findings = Array.from({ length: 30 }, (_, index) => {
    const radical = index >= 20;
    return {
      id: `DF-${String(index + 1).padStart(4, '0')}`,
      tier: radical ? 'radical' : 'tactical',
      lens: 'ergonomics',
      dimension: 'flow',
      changeKind: radical ? 'flow' : 'local',
      direction: radical ? 'return-to-source' : 'add-exit',
      title: `Finding ${index} ${'titleword '.repeat(30)}`,
      nodes: [`node-${index}`],
      edges: [],
      proposal: `${'proposalword '.repeat(40)}UNIQUEEND`,
      rationale: radical ? 'Because the flow ends.' : null,
      risk: radical ? `${'riskword '.repeat(40)}UNIQUEEND` : null,
      tasteOnly: false,
      advocate: radical ? 'required' : 'optional',
      defaultVerdict: null,
    };
  });
  const text = renderDesignAssessment({ nodeCount: 30, edgeCount: 12, findings });
  assert.ok(countAssessmentWords(text) <= ASSESSMENT_WORD_LIMIT);
  assert.ok(text.trim().split('\n').length <= 80);
  assert.match(text, /more tactical items are in design-findings\.json/);
  assert.match(text, /more radical items are in design-findings\.json/);
  assert.equal(text.includes('UNIQUEEND'), false);
});

test('ptal design-review writes the example findings and rejects an invalid file', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-design-cli-'));
  try {
    writeExampleRun(runDir);
    const result = spawnSync(process.execPath, [cli, 'design-review', '--run-dir', runDir], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /design review written/);
    assert.match(result.stdout, /Tactical:\s+[1-9]/);
    assert.match(result.stdout, /Radical:\s+[1-9]/);

    const outDir = path.join(runDir, 'design-review-shots');
    const doc = JSON.parse(fs.readFileSync(path.join(outDir, DESIGN_FINDINGS_FILENAME), 'utf8'));
    const assessment = fs.readFileSync(path.join(outDir, DESIGN_ASSESSMENT_FILENAME), 'utf8');
    assert.equal(doc.kind, DESIGN_FINDINGS_KIND);
    assert.ok(doc.findings.some((finding) => finding.tier === 'tactical' && finding.nodes.length));
    assert.ok(doc.findings.some((finding) => finding.tier === 'radical' && finding.nodes.length));
    assert.ok(countAssessmentWords(assessment) <= ASSESSMENT_WORD_LIMIT);
    assert.equal(fs.existsSync(path.join(outDir, 'nav-graph.json')), true);
    assert.equal(fs.existsSync(path.join(outDir, 'design-review.html')), false);

    const ok = spawnSync(process.execPath, [cli, 'design-review', '--check', '--run-dir', runDir], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /design findings ok/);

    doc.findings[0].nodes = ['missing-screen'];
    fs.writeFileSync(path.join(outDir, DESIGN_FINDINGS_FILENAME), `${JSON.stringify(doc)}\n`);
    const bad = spawnSync(process.execPath, [cli, 'design-review', '--check', '--run-dir', runDir], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /unknown node missing-screen/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('writeDesignReview round-trips the assessment and the findings file', () => {
  const graph = {
    outputDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-design-write-')),
    nodes: [
      { id: 'home', route: '/', entry: true, deadEnd: false },
      { id: 'cart', route: '/cart', entry: false, deadEnd: true },
    ],
    edges: [{ id: 'home -> cart | click Cart', from: 'home', to: 'cart', action: 'click Cart' }],
    components: [['home', 'cart']],
    entryPoints: ['home'],
    deadEnds: ['cart'],
  };
  try {
    const written = writeDesignReview(graph);
    const onDisk = JSON.parse(fs.readFileSync(written.findingsPath, 'utf8'));
    assert.deepEqual(onDisk, written.doc);
    assert.equal(fs.readFileSync(written.assessmentPath, 'utf8'), written.assessment);
    assert.equal(onDisk.findings.length, 1);
    assert.equal(onDisk.findings[0].direction, 'add-exit');
    assert.deepEqual(onDisk.findings[0].nodes, ['cart']);
  } finally {
    fs.rmSync(graph.outputDir, { recursive: true, force: true });
  }
});

test('the design-review skill, contract, and CLI describe tactical and radical findings', () => {
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/ptal-design-review/SKILL.md'), 'utf8');
  const router = fs.readFileSync(path.join(repoRoot, 'skills/ptal/SKILL.md'), 'utf8');
  const contract = fs.readFileSync(path.join(repoRoot, 'skills/ptal/references/artifact-contract.md'), 'utf8');
  const cliDoc = fs.readFileSync(path.join(repoRoot, 'docs/cli.md'), 'utf8');
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

  assert.match(skill, /not the entry point/i);
  assert.match(skill, /separate subagents/i);
  assert.match(skill, /\.ptal\/decisions\.jsonl/);
  assert.match(skill, /surprise/);
  assert.match(skill, /consistency/);
  assert.match(skill, /ergonomics/);
  assert.match(skill, /tactical/);
  assert.match(skill, /radical/);
  assert.match(skill, /direction/);
  assert.match(skill, /design-findings\.json/);
  assert.match(skill, /design-assessment\.md/);
  assert.match(skill, /solution advocate/);
  assert.match(skill, /defer-human/);
  assert.match(skill, /per screen/i);
  assert.match(skill, /edge/);
  assert.match(skill, /inject-css/);
  assert.match(skill, /drive patch/);
  assert.match(skill, /mockup/);
  assert.match(skill, /viewport/);
  assert.match(skill, /--captures/);
  assert.match(skill, /does not write `design-review\.html`/);

  const blocks = [...skill.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => JSON.parse(match[1]));
  assert.ok(blocks.length >= 2);
  const taste = blocks.find((block) => block.tasteOnly === true);
  const local = blocks.find((block) => block.tier === 'tactical');
  assert.ok(taste && local);
  assert.equal(taste.tier, 'radical');
  assert.equal(taste.advocate, 'required');
  assert.equal(taste.defaultVerdict, 'defer-human');
  assert.equal(taste.before, null);
  assert.equal(taste.after, null);
  assert.equal(typeof taste.mockup, 'string');
  assert.equal(typeof local.before, 'string');
  assert.equal(typeof local.after, 'string');
  assert.equal(local.mockup, null);
  assert.ok(local.regressions.length >= 1);
  assertDesignFindings(documentOf(blocks.map((block, index) => ({ ...block, id: block.id || `DF-${String(index + 1).padStart(4, '0')}` }))));

  assert.match(router, /design-findings\.json/);
  assert.match(router, /defer-human/);
  assert.match(contract, /design-findings\.json/);
  assert.match(contract, /direction/);
  assert.match(cliDoc, /ptal design-review/);
  assert.match(cliDoc, /design-findings\.json/);
  assert.match(readme, /design-findings\.json/);
  const artifacts = fs.readFileSync(path.join(repoRoot, 'docs/artifacts.md'), 'utf8');
  assert.match(artifacts, /design-findings\.json/);
  assert.equal(pkg.exports['./design-review'], './src/design-review.mjs');

  const help = spawnSync(process.execPath, [cli, 'help'], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /design-review \[--run-dir <path>\]/);
  assert.match(help.stdout, /design-findings\.json/);
  assert.match(help.stdout, /--captures/);
});

function writeProposalShot(runDir, slot, name, fields) {
  const dir = path.join(runDir, 'shots', slot);
  fs.mkdirSync(dir, { recursive: true });
  const png = path.join(dir, `${name}.png`);
  fs.writeFileSync(png, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const meta = {
    name,
    file: png,
    slot,
    route: fields.route,
    viewport: { name: fields.viewport || 'iphone-15', width: fields.width || 390, height: fields.height || 844 },
    capture: fields.capture,
    finding: fields.finding,
    patch: fields.capture === 'after'
      ? { finding: fields.finding, kind: 'css', sources: ['pay.css'], cssBytes: 12, domOperations: 0 }
      : null,
    mockup: fields.mockup ?? null,
    locale: fields.locale ?? null,
    colorScheme: fields.colorScheme ?? null,
    ts: fields.ts || '2026-12-17T00:00:02.000Z',
  };
  fs.writeFileSync(path.join(dir, `${name}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`);
  return png;
}

test('tactical captures pair on the same route and viewport, and radical captures need a mockup', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-captures-'));
  const outDir = path.join(runDir, 'design-review-shots');
  fs.mkdirSync(outDir, { recursive: true });
  const beforePng = writeProposalShot(runDir, 'user-primary', 'cart', {
    route: '/cart',
    capture: 'before',
    finding: 'DF-0001',
    locale: 'en-US',
    colorScheme: 'light',
  });
  fs.writeFileSync(path.join(outDir, 'cart.meta.json'), JSON.stringify({
    route: '/cart',
    slot: 'user-primary',
    viewport: { name: 'iphone-15' },
  }));
  const graph = {
    outputDir: outDir,
    nodes: [{
      id: 'cart',
      route: '/cart',
      slots: ['user-primary'],
      shot: 'cart.png',
      meta: 'cart.meta.json',
      sources: ['shots/user-primary/cart.png'],
    }],
    edges: [],
  };
  const tactical = prepareDesignFinding({
    tier: 'tactical',
    lens: 'ergonomics',
    dimension: 'layout',
    changeKind: 'local',
    direction: 'enlarge-target',
    title: 'Enlarge Pay',
    nodes: ['cart'],
    proposal: 'Make Pay at least 44 by 44 pixels on this screen.',
    tasteOnly: false,
  });
  const radical = prepareDesignFinding(tasteFinding());
  const doc = documentOf(
    [
      { ...tactical, id: 'DF-0001' },
      { ...radical, id: 'DF-0002', nodes: ['cart'] },
    ],
    { nodeCount: 1, edgeCount: 0 },
  );
  writeProposalShot(runDir, 'user-primary', 'cart-after', {
    route: '/cart',
    capture: 'after',
    finding: 'DF-0001',
    locale: 'en-US',
    colorScheme: 'light',
    ts: '2026-12-17T00:00:03.000Z',
  });
  writeProposalShot(runDir, 'user-primary', 'cart-desktop', {
    route: '/cart',
    viewport: 'desktop-1440',
    width: 1440,
    height: 900,
    capture: 'after',
    finding: 'DF-0001',
    locale: 'en-US',
    colorScheme: 'light',
    ts: '2026-12-17T00:00:04.000Z',
  });
  writeProposalShot(runDir, 'user-primary', 'cart-other', {
    route: '/settings',
    capture: 'after',
    finding: 'DF-0001',
    locale: 'en-US',
    colorScheme: 'light',
    ts: '2026-12-17T00:00:05.000Z',
  });

  assert.throws(
    () => applyDesignCaptures(doc, graph, readShotSidecars(runDir), { runDir }),
    /DF-0002: radical finding needs a rendered mockup/,
  );

  writeProposalShot(runDir, 'user-primary', 'settings-mockup', {
    route: '/cart',
    capture: 'mockup',
    finding: 'DF-0002',
    mockup: { html: 'settings.html', css: null },
  });
  const paired = applyDesignCaptures(doc, graph, readShotSidecars(runDir), { runDir });
  const enlarge = paired.findings.find((finding) => finding.id === 'DF-0001');
  const move = paired.findings.find((finding) => finding.id === 'DF-0002');
  assert.equal(enlarge.before, 'shots/user-primary/cart.png');
  assert.equal(enlarge.after, 'shots/user-primary/cart-after.png');
  assert.equal(enlarge.mockup, null);
  assert.deepEqual(enlarge.regressions, [
    'shots/user-primary/cart-desktop.png',
    'shots/user-primary/cart-other.png',
  ]);
  assert.equal(move.mockup, 'shots/user-primary/settings-mockup.png');
  assert.equal(move.before, null);
  assert.equal(move.after, null);
  assert.equal(fs.existsSync(path.join(runDir, enlarge.before)), true);
  assert.equal(fs.existsSync(beforePng), true);

  const candidate = toCandidateFinding(enlarge, graph, 0);
  assert.equal(candidate.evidence.screenshots[0], enlarge.before);
  assert.equal(candidate.evidence.screenshots[1], enlarge.after);
  assert.ok(candidate.evidence.screenshots.includes(enlarge.regressions[0]));

  fs.rmSync(path.join(runDir, 'shots/user-primary/cart-after.png'));
  fs.rmSync(path.join(runDir, 'shots/user-primary/cart.meta.json'));
  fs.rmSync(path.join(runDir, 'shots/user-primary/cart.png'));
  assert.throws(
    () => applyDesignCaptures(doc, graph, readShotSidecars(runDir), { runDir }),
    /does not match a before shot on the same route and viewport/,
  );
  fs.rmSync(runDir, { recursive: true, force: true });
});

test('ptal design-review --captures records every example pair and ignores proposal shots in the graph', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-captures-cli-'));
  try {
    writeExampleRun(runDir);
    const written = spawnSync(process.execPath, [cli, 'design-review', '--run-dir', runDir], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(written.status, 0, written.stderr);
    const outDir = path.join(runDir, 'design-review-shots');
    const findingsPath = path.join(outDir, DESIGN_FINDINGS_FILENAME);
    const beforeBytes = fs.readFileSync(findingsPath);
    const doc = JSON.parse(beforeBytes.toString('utf8'));
    const graph = JSON.parse(fs.readFileSync(path.join(outDir, 'nav-graph.json'), 'utf8'));
    graph.outputDir = outDir;

    const tactical = doc.findings.filter((finding) => finding.tier === 'tactical');
    const radical = doc.findings.filter((finding) => finding.tier === 'radical');
    assert.ok(tactical.length >= 1);
    assert.ok(radical.length >= 1);
    for (const finding of radical) {
      writeProposalShot(runDir, 'user-primary', `mockup-${finding.id}`, {
        route: '/mock',
        capture: 'mockup',
        finding: finding.id,
        mockup: { html: 'mock.html', css: null },
      });
    }
    for (const finding of tactical.slice(1)) {
      const node = graph.nodes.find((item) => item.id === finding.nodes[0]);
      const meta = JSON.parse(fs.readFileSync(path.join(outDir, node.meta), 'utf8'));
      writeProposalShot(runDir, meta.slot, `after-${finding.id}`, {
        route: meta.route,
        viewport: meta.viewport.name,
        capture: 'after',
        finding: finding.id,
      });
    }

    const missing = spawnSync(process.execPath, [cli, 'design-review', '--captures', '--run-dir', runDir], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /design captures incomplete/);
    assert.match(missing.stderr, new RegExp(`${tactical[0].id}: tactical finding needs an after screenshot`));
    assert.equal(fs.readFileSync(findingsPath).equals(beforeBytes), true);

    const first = tactical[0];
    const node = graph.nodes.find((item) => item.id === first.nodes[0]);
    const meta = JSON.parse(fs.readFileSync(path.join(outDir, node.meta), 'utf8'));
    writeProposalShot(runDir, meta.slot, `after-${first.id}`, {
      route: meta.route,
      viewport: meta.viewport.name,
      capture: 'after',
      finding: first.id,
      ts: '2026-12-17T00:00:03.000Z',
    });
    writeProposalShot(runDir, meta.slot, `regress-${first.id}`, {
      route: meta.route,
      viewport: 'desktop-1440',
      width: 1440,
      height: 900,
      capture: 'after',
      finding: first.id,
      ts: '2026-12-17T00:00:04.000Z',
    });

    const again = buildNavGraph({ inputDir: runDir, outputDir: outDir });
    assert.deepEqual(again.nodes.map((item) => item.id), graph.nodes.map((item) => item.id));
    assert.equal(again.edgeCount, graph.edgeCount);

    const ok = spawnSync(process.execPath, [cli, 'design-review', '--captures', '--run-dir', runDir], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(ok.status, 0, `${ok.stderr}\n${ok.stdout}`);
    assert.match(ok.stdout, new RegExp(`${tactical.length} before/after pairs`));
    assert.match(ok.stdout, new RegExp(`${radical.length} mockups`));
    assert.match(ok.stdout, /1 regressions/);

    const filled = JSON.parse(fs.readFileSync(findingsPath, 'utf8'));
    for (const finding of filled.findings) {
      if (finding.tier === 'tactical') {
        assert.equal(typeof finding.before, 'string');
        assert.equal(typeof finding.after, 'string');
        assert.equal(finding.mockup, null);
        assert.equal(fs.existsSync(path.join(runDir, finding.before)), true);
        assert.equal(fs.existsSync(path.join(runDir, finding.after)), true);
      } else {
        assert.equal(typeof finding.mockup, 'string');
        assert.equal(finding.before, null);
        assert.equal(finding.after, null);
        assert.equal(fs.existsSync(path.join(runDir, finding.mockup)), true);
      }
    }
    const lead = filled.findings.find((finding) => finding.id === first.id);
    assert.equal(lead.regressions.length, 1);
    assert.match(lead.regressions[0], /desktop|regress/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
