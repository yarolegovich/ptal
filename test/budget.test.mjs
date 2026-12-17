import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ADVOCATE_QUEUE_FILE,
  BUDGET_FILE,
  BUDGET_PRESETS,
  DEEP_WALL_CLOCK_MS,
  QUICK_WALL_CLOCK_MS,
  SUMMARY_FILE,
  BudgetExceededError,
  advocateDecision,
  applyRunBudget,
  assertScreenshotAllowed,
  budgetFlagsFromArgs,
  driverBudgetArgs,
  normalizeBudget,
  planAdvocateCalls,
  runAllowedPass,
  severityMeetsThreshold,
  statedWallClockMs,
  summarizeRunFolder,
} from '../src/budget.mjs';
import { normalizeConfig, loadConfig, resolveSlots } from '../src/config.mjs';
import { startDriverServer } from '../src/driver.mjs';
import { cmdInit, cmdStart, cmdStop } from '../src/harness.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(repoRoot, 'bin/autoqa.mjs');
const exampleDir = path.join(repoRoot, 'examples/basic-web');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-budget-'));
}

function runCli(args, cwd = repoRoot) {
  return spawnSync(process.execPath, [binPath, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function canBind(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true));
    });
  });
}

async function reserveDriverBase(count) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const base = 20000 + Math.floor(Math.random() * 20000);
    let ok = true;
    for (let offset = 0; offset < count; offset += 1) {
      if (!(await canBind(base + offset))) ok = false;
    }
    if (ok) return base;
  }
  throw new Error('could not reserve driver ports');
}

test('presets state the quick wall clock and the default advocate threshold', () => {
  assert.equal(QUICK_WALL_CLOCK_MS, 180_000);
  assert.equal(statedWallClockMs('quick'), QUICK_WALL_CLOCK_MS);
  assert.equal(BUDGET_PRESETS.quick.wallClockMs, QUICK_WALL_CLOCK_MS);
  assert.equal(BUDGET_PRESETS.quick.maxSubagents, 2);
  assert.equal(BUDGET_PRESETS.quick.screenshotsPerSlot, 4);
  assert.equal(BUDGET_PRESETS.quick.advocateMinSeverity, 'P1');
  assert.equal(BUDGET_PRESETS.quick.maxAdvocateCalls, 2);
  assert.equal(BUDGET_PRESETS.deep.advocateMinSeverity, 'P2');
  assert.equal(BUDGET_PRESETS.deep.maxAdvocateCalls, 24);
  assert.equal(BUDGET_PRESETS.deep.wallClockMs, DEEP_WALL_CLOCK_MS);

  const defaults = normalizeBudget(undefined);
  assert.equal(defaults.preset, 'deep');
  assert.equal(defaults.maxSubagents, 8);
  assert.deepEqual(defaults.overrides, {});

  const configured = normalizeConfig({ budget: { preset: 'quick', maxAdvocateCalls: 5 } }, '/tmp/demo');
  assert.equal(configured.budget.preset, 'quick');
  assert.equal(configured.budget.maxSubagents, 2);
  assert.equal(configured.budget.maxAdvocateCalls, 5);
  assert.deepEqual(configured.budget.overrides, { maxAdvocateCalls: 5 });

  assert.throws(() => normalizeBudget('fast'), /unknown budget preset/);
  assert.throws(() => normalizeBudget({ maxSubagents: 0 }), /positive integer/);
  assert.throws(() => normalizeBudget({ advocateMinSeverity: 'P9' }), /unknown severity/);
  assert.throws(() => budgetFlagsFromArgs(['--quick', '--deep']), /cannot be combined/);
});

test('severity threshold keeps P0–P2 by default and lets radical findings through', () => {
  assert.equal(severityMeetsThreshold('P0', 'P2'), true);
  assert.equal(severityMeetsThreshold('p2', 'P2'), true);
  assert.equal(severityMeetsThreshold('P3', 'P2'), false);
  assert.equal(severityMeetsThreshold('P2', 'P1'), false);

  const deep = BUDGET_PRESETS.deep;
  const quick = BUDGET_PRESETS.quick;
  const findings = [
    { id: 'p0', severity: 'P0' },
    { id: 'p2', severity: 'P2' },
    { id: 'p3', severity: 'P3' },
    { id: 'rad', severity: 'P3', radical: true },
    { id: 'lens', lens: 'radical' },
    { id: 'tier', tier: 'radical', severity: 'P3' },
    { id: 'blank' },
    { id: 'weird', severity: 'nope' },
    { id: 'prio', priority: 'P1' },
  ];

  const deepPlan = planAdvocateCalls(findings, deep);
  assert.deepEqual(deepPlan.calls.map((finding) => finding.id), ['p0', 'p2', 'rad', 'lens', 'tier', 'prio']);
  assert.deepEqual(
    deepPlan.skipped.map((item) => item.reason),
    ['below-severity', 'below-severity', 'unknown-severity'],
  );

  const quickPlan = planAdvocateCalls(findings, quick);
  assert.deepEqual(quickPlan.calls.map((finding) => finding.id), ['p0', 'rad']);
  assert.ok(quickPlan.skipped.some((item) => item.id === 'p2' && item.reason === 'below-severity'));
  assert.ok(quickPlan.skipped.some((item) => item.id === 'lens' && item.reason === 'advocate-cap'));

  const capped = planAdvocateCalls(
    [{ id: 'a', severity: 'P0' }, { id: 'b', severity: 'P0', kind: 'radical' }],
    { ...deep, maxAdvocateCalls: 1 },
  );
  assert.deepEqual(capped.calls.map((finding) => finding.id), ['a']);
  assert.equal(capped.skipped[0].reason, 'advocate-cap');
  assert.equal(advocateDecision({ id: 'b', review: 'Radical' }, deep, 0).allow, true);
});

test('--quick finishes the example within the stated time limit and respects caps', async () => {
  const config = await loadConfig(path.join(exampleDir, 'autoqa.config.mjs'));
  const slots = await resolveSlots(config);
  assert.equal(slots.length, 3);
  const budget = applyRunBudget(config, ['--quick'], slots).budget;
  assert.equal(budget.preset, 'quick');
  assert.equal(budget.wallClockMs, QUICK_WALL_CLOCK_MS);
  assert.equal(budget.maxSubagents, 2);
  assert.equal(budget.screenshotsPerSlot, 4);
  assert.equal(budget.advocateMinSeverity, 'P1');
  assert.equal(budget.maxAdvocateCalls, 2);

  const findings = [
    { id: 'p0', severity: 'P0' },
    { id: 'p2', severity: 'P2' },
    { id: 'p3', severity: 'P3' },
    { id: 'rad', severity: 'P3', change: 'radical' },
  ];
  const pass = runAllowedPass({
    budget,
    slots,
    findings,
    startedAt: 0,
    tickMs: 1000,
  });
  assert.deepEqual(pass.selected.kept.map((slot) => slot.id), ['user-primary', 'user-power']);
  assert.deepEqual(pass.selected.dropped.map((slot) => slot.id), ['chaos-network']);
  assert.deepEqual(pass.advocate.calls.map((finding) => finding.id), ['p0', 'rad']);
  assert.equal(pass.summary.screenshotCount, 8);
  assert.equal(pass.summary.findingCount, findings.length);
  assert.equal(pass.summary.subagentCount, 2);
  assert.equal(pass.summary.advocateCalls, 2);
  assert.equal(pass.summary.durationMs, 12_000);
  assert.ok(pass.summary.durationMs < QUICK_WALL_CLOCK_MS);
  assert.equal(pass.summary.withinWallClock, true);
  assert.equal(pass.summary.withinStatedLimit, true);
  assert.equal(pass.summary.capsRespected, true);

  assert.throws(() => pass.run.claimScreenshot('user-primary'), (err) => {
    assert.ok(err instanceof BudgetExceededError);
    assert.equal(err.cap, 'screenshots');
    assert.equal(err.snapshot.screenshotsBySlot['user-primary'], 4);
    return true;
  });
  assert.throws(() => pass.run.claimSubagent('extra'), /subagent cap/);
  assert.throws(() => pass.run.claimAdvocate({ id: 'more', severity: 'P0' }), /advocate call cap/);

  assert.throws(
    () => runAllowedPass({ budget, slots, findings, startedAt: 0, tickMs: 50_000 }),
    (err) => {
      assert.equal(err.cap, 'wall-clock');
      assert.equal(err.snapshot.subagentCount, 1);
      assert.equal(err.snapshot.screenshotCount, 2);
      assert.ok(err.snapshot.subagentCount <= budget.maxSubagents);
      assert.ok(err.snapshot.screenshotCount <= budget.screenshotsPerSlot);
      assert.equal(err.snapshot.advocateCalls, 0);
      return true;
    },
  );
});

test('config overrides sit on the selected preset and a saved budget file sticks until the CLI changes it', () => {
  const config = normalizeConfig({
    budget: { preset: 'deep', maxSubagents: 3, advocateMinSeverity: 'P0' },
  });
  const slots = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const quick = applyRunBudget(config, ['--quick', '--max-advocate-calls', '1'], slots);
  assert.equal(quick.budget.preset, 'quick');
  assert.equal(quick.budget.maxSubagents, 3);
  assert.equal(quick.budget.advocateMinSeverity, 'P0');
  assert.equal(quick.budget.maxAdvocateCalls, 1);
  assert.equal(quick.budget.wallClockMs, QUICK_WALL_CLOCK_MS);
  assert.deepEqual(quick.slots.map((slot) => slot.id), ['a', 'b', 'c']);

  const runDir = tempDir();
  applyRunBudget(config, ['--quick'], slots, { runDir, startedAt: new Date('2026-12-17T00:00:00.000Z') });
  const kept = applyRunBudget(config, [], slots, { runDir, startedAt: new Date('2026-12-17T00:05:00.000Z') });
  assert.equal(kept.budget.preset, 'quick');
  assert.equal(kept.record.startedAt, '2026-12-17T00:05:00.000Z');
  const replaced = applyRunBudget(config, ['--deep'], slots, { runDir });
  assert.equal(replaced.budget.preset, 'deep');
  assert.equal(replaced.budget.maxSubagents, 3);
  assert.equal(replaced.budget.advocateMinSeverity, 'P0');
  assert.deepEqual(
    driverBudgetArgs(replaced.budget, { deadline: replaced.deadlineAt }),
    ['--max-shots', '40', '--deadline', replaced.deadlineAt.toISOString()],
  );
});

test('budget CLI plans the example under the stated limit and summarizes a run folder', async () => {
  const runDir = tempDir();
  const findingsFile = path.join(tempDir(), 'findings.jsonl');
  fs.writeFileSync(
    findingsFile,
    [
      JSON.stringify({ id: 'p0', severity: 'P0' }),
      JSON.stringify({ id: 'p2', severity: 'P2' }),
      JSON.stringify({ id: 'p3', severity: 'P3' }),
      JSON.stringify({ id: 'rad', severity: 'P3', radical: true }),
      '',
    ].join('\n'),
  );

  const started = performance.now();
  const planned = runCli([
    'budget',
    'plan',
    '--dir',
    exampleDir,
    '--quick',
    '--run-dir',
    runDir,
    '--findings',
    findingsFile,
    '--json',
  ]);
  const elapsed = performance.now() - started;
  assert.equal(planned.status, 0, planned.stderr);
  assert.ok(elapsed < QUICK_WALL_CLOCK_MS, `quick plan took ${elapsed}ms`);
  const body = JSON.parse(planned.stdout);
  assert.equal(body.budget.wallClockMs, QUICK_WALL_CLOCK_MS);
  assert.equal(body.budget.statedWallClockMs, QUICK_WALL_CLOCK_MS);
  assert.deepEqual(body.droppedSlots, ['chaos-network']);
  assert.deepEqual(body.advocate.calls.map((finding) => finding.id), ['p0', 'rad']);
  assert.equal(body.summary.screenshotCount, 8);
  assert.equal(body.summary.findingCount, 4);
  assert.equal(body.summary.durationMs < QUICK_WALL_CLOCK_MS, true);
  assert.equal(body.summary.withinWallClock, true);
  assert.equal(body.summary.capsRespected, true);
  assert.equal(fs.existsSync(path.join(runDir, ADVOCATE_QUEUE_FILE)), true);

  fs.mkdirSync(path.join(runDir, 'shots', 'user-primary'), { recursive: true });
  fs.writeFileSync(path.join(runDir, 'shots', 'user-primary', '01.png'), 'a');
  fs.writeFileSync(path.join(runDir, 'shots', 'user-primary', '02.png'), 'b');
  fs.mkdirSync(path.join(runDir, 'shots', 'user-power'), { recursive: true });
  fs.writeFileSync(path.join(runDir, 'shots', 'user-power', '01.png'), 'c');
  fs.writeFileSync(path.join(runDir, 'findings.jsonl'), `${JSON.stringify({ id: 'p0' })}\n\n${JSON.stringify({ id: 'p2' })}\n`);

  const recorded = JSON.parse(fs.readFileSync(path.join(runDir, BUDGET_FILE), 'utf8'));
  recorded.startedAt = new Date(Date.now() - 2000).toISOString();
  fs.writeFileSync(path.join(runDir, BUDGET_FILE), `${JSON.stringify(recorded)}\n`);

  const summaryCli = runCli(['budget', 'summary', '--run-dir', runDir, '--json']);
  assert.equal(summaryCli.status, 0, summaryCli.stderr);
  const summary = JSON.parse(summaryCli.stdout);
  assert.equal(summary.screenshotCount, 3);
  assert.equal(summary.findingCount, 2);
  assert.equal(summary.advocateCalls, 2);
  assert.ok(summary.durationMs >= 1000);
  assert.ok(summary.durationMs < QUICK_WALL_CLOCK_MS);
  assert.equal(summary.withinWallClock, true);
  assert.equal(summary.capsRespected, true);
  assert.equal(summary.source, 'run-folder');
  assert.equal(fs.existsSync(path.join(runDir, SUMMARY_FILE)), true);

  const over = summarizeRunFolder(runDir, { now: new Date(Date.parse(recorded.startedAt) + QUICK_WALL_CLOCK_MS + 5) });
  assert.equal(over.withinWallClock, false);
  assert.equal(over.capsRespected, false);

  const conflict = runCli(['budget', 'show', '--quick', '--deep']);
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /cannot be combined/);

  const help = runCli(['budget', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /180000/);
  assert.match(help.stdout, /advocate >= P2/);
  const top = runCli(['--help']);
  assert.match(top.stdout, /budget \[show\|plan\|summary\]/);
  assert.match(top.stdout, /--quick\|--deep/);
});

test('the driver refuses a screenshot past the slot cap and past the deadline', async () => {
  const shots = tempDir();
  fs.writeFileSync(path.join(shots, 'already.png'), 'png');
  assert.throws(
    () => assertScreenshotAllowed({ shotsDir: shots, maxShots: 1, now: 0 }),
    /screenshot cap of 1/,
  );
  assert.equal(assertScreenshotAllowed({ shotsDir: shots, maxShots: 2, now: 0 }).screenshotCount, 1);
  assert.throws(
    () => assertScreenshotAllowed({
      shotsDir: shots,
      maxShots: 5,
      deadline: '2020-01-01T00:00:00.000Z',
      now: Date.parse('2026-01-01T00:00:00.000Z'),
    }),
    (err) => {
      assert.equal(err.cap, 'wall-clock');
      return true;
    },
  );

  const page = {
    setDefaultTimeout() {},
    on() {},
    url: () => 'http://127.0.0.1:9/home',
    title: async () => 'Home',
    screenshot: async ({ path: file }) => {
      fs.writeFileSync(file, 'png');
    },
    evaluate: async () => {
      throw new Error('no audit in this fixture');
    },
  };
  const handle = await startDriverServer(
    [
      '--slot', 'user-primary',
      '--origin', 'http://127.0.0.1:9',
      '--port', '0',
      '--token', 'tok',
      '--shots', shots,
      '--max-shots', '2',
      '--deadline', new Date(Date.now() + 60_000).toISOString(),
    ],
    { page },
  );
  try {
    const post = (argv) => fetch(`http://127.0.0.1:${handle.port}/cmd`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AutoQA-Token': 'tok' },
      body: JSON.stringify({ argv }),
    }).then((res) => res.json());
    const first = await post(['shot', 'second']);
    assert.equal(first.ok, true, first.error);
    const second = await post(['shot', 'third']);
    assert.equal(second.ok, false);
    assert.match(second.error, /screenshot cap of 2/);
    const pngs = fs.readdirSync(shots).filter((name) => name.endsWith('.png'));
    assert.deepEqual(pngs.sort(), ['already.png', 'second.png']);
  } finally {
    await handle.close();
  }
});

test('start --quick keeps only the subagent cap and the deep default keeps every slot', async () => {
  const server = await listen((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  const dir = tempDir();
  const workDir = path.join(dir, 'work');
  const docs = path.join(dir, '.autoqa');
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'journeys.md'), '# journeys\n');
  fs.writeFileSync(path.join(docs, 'by-design.md'), '# by design\n');
  const { port } = server.address();
  const driverBasePort = await reserveDriverBase(3);
  const configPath = path.join(dir, 'autoqa.config.mjs');
  const slots = [
    { id: 'user-primary', journey: 'first' },
    { id: 'user-power', journey: 'second' },
    { id: 'chaos-network', journey: 'third' },
  ];
  fs.writeFileSync(
    configPath,
    `export default {\n  name: 'budget-start',\n  workDir: ${JSON.stringify(workDir)},\n  target: { url: ${JSON.stringify(`http://127.0.0.1:${port}`)} },\n  proxy: { driverBasePort: ${driverBasePort} },\n  slots: ${JSON.stringify(slots)},\n};\n`,
  );

  const logs = [];
  const original = console.log;
  console.log = (...args) => {
    logs.push(args.map((part) => String(part)).join(' '));
  };
  try {
    await cmdStart(['--config', configPath, '--no-browsers']);
    const state = JSON.parse(fs.readFileSync(path.join(workDir, 'state.json'), 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(state.manifestPath, 'utf8'));
    assert.equal(manifest.budget.preset, 'deep');
    assert.deepEqual(manifest.slots.map((slot) => slot.id), ['user-primary', 'user-power', 'chaos-network']);
    await cmdStop(['--config', configPath]);

    logs.length = 0;
    await cmdStart(['--config', configPath, '--no-browsers', '--quick']);
    const quickState = JSON.parse(fs.readFileSync(path.join(workDir, 'state.json'), 'utf8'));
    const quickManifest = JSON.parse(fs.readFileSync(quickState.manifestPath, 'utf8'));
    assert.equal(quickManifest.budget.preset, 'quick');
    assert.equal(quickManifest.budget.wallClockMs, QUICK_WALL_CLOCK_MS);
    assert.equal(quickManifest.budget.statedWallClockMs, QUICK_WALL_CLOCK_MS);
    assert.deepEqual(quickManifest.slots.map((slot) => slot.id), ['user-primary', 'user-power']);
    assert.deepEqual(quickManifest.budget.droppedSlots, ['chaos-network']);
    const text = logs.join('\n');
    assert.match(text, /budget quick/);
    assert.match(text, /dropped slots over the subagent cap: chaos-network/);
    const budgetFile = JSON.parse(fs.readFileSync(path.join(quickState.runDir, BUDGET_FILE), 'utf8'));
    assert.equal(budgetFile.maxAdvocateCalls, 2);
    assert.equal(budgetFile.advocateMinSeverity, 'P1');
    assert.equal(budgetFile.screenshotsPerSlot, 4);
  } finally {
    console.log = original;
    await cmdStop(['--config', configPath]).catch(() => undefined);
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('docs and the init scaffold describe the quick limit and the advocate caps', async () => {
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/SKILL.md'), 'utf8');
  const contract = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/artifact-contract.md'), 'utf8');
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const cuj = fs.readFileSync(path.join(repoRoot, 'skills/autoqa-cuj/SKILL.md'), 'utf8');
  for (const text of [skill, contract, readme]) {
    assert.match(text, /180000/);
    assert.match(text, /maxAdvocateCalls|advocate calls/);
    assert.match(text, /P2/);
  }
  assert.match(cuj, /screenshot cap/);
  assert.match(skill, /radical/);

  const dir = tempDir();
  try {
    await cmdInit(['--dir', dir]);
    const cfg = fs.readFileSync(path.join(dir, 'autoqa.config.mjs'), 'utf8');
    assert.match(cfg, /preset: 'deep'/);
    assert.match(cfg, /180000ms/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./budget'], './src/budget.mjs');
});
