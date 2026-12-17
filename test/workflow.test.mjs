import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ARTIFACTS,
  DECISION_FIELDS,
  PHASE_MARKER_DIR,
  RUN_ARTIFACT_CHAIN,
  VERDICTS,
  artifactPath,
  assertWorkflowContract,
  formatModeLine,
  formatWorkflowShow,
  markPhase,
  nextPhase,
  openRun,
  phaseMarkerPath,
  phaseState,
  phasesFor,
  readPhaseMarker,
  workflowStatus,
} from '../src/workflow.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(repoRoot, 'bin/autoqa.mjs');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-workflow-'));
}

function runCli(args, cwd) {
  return spawnSync(process.execPath, [binPath, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function ctxFor(root) {
  const runDir = path.join(root, 'run');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  return { runDir, repoDir };
}

function writeOutput(id, ctx, contents) {
  const file = artifactPath(id, ctx);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = contents ?? (ARTIFACTS[id].kind === 'jsonl' ? '' : `# ${id}\n`);
  fs.writeFileSync(file, body);
}

function completeUntil(mode, ctx, stopBefore) {
  for (const phase of phasesFor(mode)) {
    if (phase.id === stopBefore) return;
    if (phase.completion === 'outputs') {
      for (const id of phase.writes) writeOutput(id, ctx);
    } else {
      markPhase(phase.id, 'complete', { runDir: ctx.runDir, mode });
    }
  }
}

test('workflow contract keeps the artifact chain, the ledger, and separate advocate and judge roles', () => {
  assert.equal(assertWorkflowContract(), true);
  assert.deepEqual(
    RUN_ARTIFACT_CHAIN.map((artifact) => artifact.file),
    ['app-model.md', 'scenarios.md', 'findings.jsonl', 'timeline.jsonl', 'report.md', 'report.html'],
  );
  assert.equal(ARTIFACTS.decisions.file, '.autoqa/decisions.jsonl');
  assert.equal(ARTIFACTS.decisions.scope, 'repo');
  assert.equal(ARTIFACTS.decisions.appendOnly, true);
  assert.deepEqual(VERDICTS, ['accept', 'accept-modified', 'reject', 'defer-human', 'needs-evidence']);

  for (const mode of ['qa', 'design']) {
    const ids = phasesFor(mode).map((phase) => phase.id);
    const match = ids.indexOf('ledger-match');
    assert.deepEqual(ids.slice(match, match + 3), ['ledger-match', 'advocate', 'adjudicate']);
  }

  const advocate = phasesFor('qa').find((phase) => phase.id === 'advocate');
  const adjudicate = phasesFor('qa').find((phase) => phase.id === 'adjudicate');
  assert.notEqual(advocate.role, adjudicate.role);
  assert.equal(advocate.separateSubagent, true);
  assert.equal(adjudicate.separateSubagent, true);
  assert.equal(advocate.freshContext, true);
  assert.equal(adjudicate.freshContext, true);
  assert.equal(phasesFor('qa').find((phase) => phase.id === 'execute').skill, 'autoqa-cuj');
  assert.equal(phasesFor('design').find((phase) => phase.id === 'capture').skill, 'autoqa-design-review');
  assert.equal(phasesFor('qa').some((phase) => phase.id === 'capture'), false);
  assert.equal(phasesFor('design').some((phase) => phase.id === 'timeline'), false);
});

test('artifact paths put the ledger in the repo and run files in the run directory', () => {
  const ctx = ctxFor(tempDir());
  assert.equal(artifactPath('app-model', ctx), path.join(ctx.runDir, 'app-model.md'));
  assert.equal(artifactPath('decisions', ctx), path.join(ctx.repoDir, '.autoqa', 'decisions.jsonl'));
  assert.throws(() => artifactPath('app-model', { repoDir: ctx.repoDir }), /runDir is required/);
  assert.throws(() => artifactPath('decisions', { runDir: ctx.runDir }), /repoDir is required/);
  assert.throws(() => phasesFor('both'), /unknown workflow mode/);
});

test('resume walks qa and design in order and does not infer adjudication from an existing ledger', () => {
  const ctx = ctxFor(tempDir());
  assert.equal(nextPhase('qa', ctx).phase.id, 'understand');
  assert.equal(nextPhase('design', ctx).phase.id, 'understand');

  writeOutput('app-model', ctx, '   \n');
  assert.equal(nextPhase('qa', ctx).phase.id, 'understand');
  writeOutput('app-model', ctx, '# App\n');
  assert.equal(nextPhase('qa', ctx).phase.id, 'scenarios');
  assert.equal(nextPhase('design', ctx).phase.id, 'capture');

  markPhase('understand', 'in-progress', { runDir: ctx.runDir, mode: 'qa' });
  assert.equal(nextPhase('qa', ctx).status, 'in-progress');
  assert.equal(nextPhase('qa', ctx).phase.id, 'understand');
  assert.equal(nextPhase('design', ctx).phase.id, 'capture');

  markPhase('understand', 'complete', { runDir: ctx.runDir, mode: 'qa' });
  writeOutput('findings', ctx, '');
  assert.equal(phaseState('findings', { ...ctx, mode: 'qa' }), 'complete');
  assert.equal(nextPhase('qa', ctx).phase.id, 'scenarios');

  completeUntil('qa', ctx, 'adjudicate');
  writeOutput('decisions', ctx, `${JSON.stringify({ id: 'D-0001', verdict: 'reject' })}\n`);
  assert.equal(nextPhase('qa', ctx).phase.id, 'adjudicate');
  assert.equal(phaseState('merge-filter', { ...ctx, mode: 'qa' }), 'complete');

  markPhase('adjudicate', 'complete', { runDir: ctx.runDir, mode: 'qa' });
  writeOutput('report-md', ctx, '# Report\n');
  assert.equal(nextPhase('qa', ctx).phase.id, 'report');
  writeOutput('report-html', ctx, '<html></html>\n');
  assert.equal(nextPhase('qa', ctx), null);

  const design = workflowStatus('design', ctx);
  assert.equal(design.next.id, 'capture');
  assert.equal(design.phases.find((phase) => phase.id === 'adjudicate').status, 'pending');
});

test('verify sits between execute and findings and is not part of design', () => {
  const ctx = ctxFor(tempDir());
  completeUntil('qa', ctx, 'verify');
  const next = nextPhase('qa', ctx);
  assert.equal(next.phase.id, 'verify');
  assert.equal(next.phase.role, 'verifier');
  assert.equal(next.phase.skill, 'autoqa-verify');
  assert.equal(next.phase.separateSubagent, true);
  assert.equal(next.phase.freshContext, true);
  assert.equal(next.phase.writesFindings, true);
  assert.equal(next.phase.completion, 'marker');
  assert.equal(next.phase.writes.includes('decisions'), false);
  assert.equal(phasesFor('design').some((phase) => phase.id === 'verify'), false);
  assert.equal(nextPhase('design', ctx).phase.id, 'capture');
  markPhase('verify', 'complete', { runDir: ctx.runDir, mode: 'qa' });
  assert.equal(nextPhase('qa', ctx).phase.id, 'findings');
});

test('mark rejects a phase outside the mode, a bad status, and a corrupt marker', () => {
  const ctx = ctxFor(tempDir());
  assert.throws(
    () => markPhase('capture', 'complete', { runDir: ctx.runDir, mode: 'qa' }),
    /not part of mode qa/,
  );
  assert.throws(
    () => markPhase('understand', 'finished', { runDir: ctx.runDir, mode: 'qa' }),
    /unknown phase status/,
  );
  assert.throws(() => markPhase('nope', 'complete', { runDir: ctx.runDir, mode: 'qa' }), /unknown workflow phase/);

  const marker = phaseMarkerPath(ctx.runDir, 'understand', 'qa');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, '{');
  assert.throws(() => readPhaseMarker(ctx.runDir, 'understand', 'qa'), /invalid phase marker/);
  assert.equal(path.basename(marker), `qa--understand.json`);
  assert.equal(path.basename(path.dirname(marker)), PHASE_MARKER_DIR);
});

test('openRun creates the run directory, reuses current, and refuses a real directory named current', () => {
  const workDir = tempDir();
  const now = new Date('2026-12-17T00:00:00.000Z');
  const opened = openRun({ workDir, now });
  assert.equal(opened.created, true);
  assert.equal(path.basename(opened.runDir), 'run-2026-12-17T00-00-00-000Z');
  assert.equal(fs.realpathSync(opened.current), opened.runDir);
  assert.equal(fs.existsSync(path.join(opened.runDir, PHASE_MARKER_DIR)), true);

  const again = openRun({ workDir, now: new Date('2026-12-18T00:00:00.000Z') });
  assert.equal(again.created, false);
  assert.equal(again.runDir, opened.runDir);

  const other = path.join(workDir, 'other-run');
  const moved = openRun({ workDir, runDir: other });
  assert.equal(moved.created, true);
  assert.equal(fs.realpathSync(path.join(workDir, 'current')), other);

  fs.unlinkSync(path.join(workDir, 'current'));
  fs.mkdirSync(path.join(workDir, 'current'));
  assert.throws(() => openRun({ workDir }), /expected a symlink/);
});

test('router skill and artifact reference match the workflow contract', () => {
  const skill = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/SKILL.md'), 'utf8');
  const cuj = fs.readFileSync(path.join(repoRoot, 'skills/autoqa-cuj/SKILL.md'), 'utf8');
  const design = fs.readFileSync(path.join(repoRoot, 'skills/autoqa-design-review/SKILL.md'), 'utf8');
  const reference = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/references/artifact-contract.md'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

  assert.match(skill, /^name: autoqa$/m);
  assert.match(skill, /\/autoqa qa/);
  assert.match(skill, /\/autoqa design/);
  assert.ok(skill.includes(formatModeLine('qa')));
  assert.ok(skill.includes(formatModeLine('design')));
  assert.match(skill, /The advocate and the judge must be separate subagents/);
  assert.match(skill, /\.autoqa\/decisions\.jsonl/);
  for (const file of RUN_ARTIFACT_CHAIN.map((artifact) => artifact.file)) {
    assert.ok(skill.includes(file), file);
  }
  for (const verdict of VERDICTS) assert.ok(skill.includes(verdict), verdict);
  assert.match(skill, /autoqa-cuj/);
  assert.match(skill, /autoqa-verify/);
  assert.match(skill, /autoqa-design-review/);

  assert.match(cuj, /not the entry point/i);
  assert.match(cuj, /\.autoqa\/decisions\.jsonl/);
  assert.match(cuj, /scenarios\.md/);
  assert.match(design, /not the entry point/i);
  assert.match(design, /separate subagents/i);
  assert.match(design, /\.autoqa\/decisions\.jsonl/);

  const blocks = [...reference.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => match[1]);
  const example = JSON.parse(blocks.find((block) => block.includes('"fingerprint"')));
  assert.deepEqual(Object.keys(example).sort(), [...DECISION_FIELDS].sort());
  assert.equal(typeof example.fingerprint.direction, 'string');
  assert.ok(VERDICTS.includes(example.verdict));
  assert.match(reference, /append-only/i);
  assert.match(formatWorkflowShow(), /separate subagents/);
  assert.equal(pkg.exports['./workflow'], './src/workflow.mjs');
});

function writeProject(dir) {
  const workDir = path.join(dir, 'work');
  fs.writeFileSync(
    path.join(dir, 'autoqa.config.mjs'),
    `export default {\n  name: 'wf-test',\n  workDir: ${JSON.stringify(workDir)},\n  target: { frontend: { mode: 'proxy', url: 'http://127.0.0.1:9' } },\n};\n`,
  );
  return workDir;
}

test('workflow CLI opens a run, resumes it, and rejects unknown commands', () => {
  const project = tempDir();
  try {
    writeProject(project);
    const opened = runCli(['workflow', 'open', '--dir', project], project);
    assert.equal(opened.status, 0, opened.stderr);
    assert.match(opened.stdout, /run directory: /);
    const runDir = opened.stdout.match(/run directory: (.+)/)[1].trim();
    assert.equal(fs.existsSync(path.join(runDir, PHASE_MARKER_DIR)), true);

    const next = runCli(['workflow', 'next', '--mode', 'qa', '--dir', project, '--json'], project);
    assert.equal(next.status, 0, next.stderr);
    const report = JSON.parse(next.stdout);
    assert.equal(report.done, false);
    assert.equal(report.phase.id, 'understand');
    assert.equal(report.phase.role, 'orchestrator');

    const marked = runCli(
      ['workflow', 'mark', 'understand', 'complete', '--mode', 'qa', '--dir', project, '--note', 'model ready'],
      project,
    );
    assert.equal(marked.status, 0, marked.stderr);
    assert.match(marked.stdout, /understand → complete/);

    const scenarios = runCli(['workflow', 'next', '--mode', 'qa', '--dir', project], project);
    assert.match(scenarios.stdout, /next phase \(qa\): scenarios/);
    const design = runCli(['workflow', 'next', '--mode', 'design', '--dir', project, '--json'], project);
    assert.equal(JSON.parse(design.stdout).phase.id, 'understand');

    const show = runCli(['workflow'], repoRoot);
    assert.equal(show.status, 0, show.stderr);
    assert.ok(show.stdout.includes(formatModeLine('qa')));
    assert.match(show.stdout, /\.autoqa\/decisions\.jsonl/);

    const help = runCli(['workflow', '--help'], repoRoot);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /ledger-match/);
    const top = runCli(['--help'], repoRoot);
    assert.match(top.stdout, /workflow \[show\|phases\|open\|status\|next\|mark\]/);

    const missing = runCli(['workflow', 'next', '--mode', 'qa'], tempDir());
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /no run directory/);

    const unknown = runCli(['workflow', 'publish'], repoRoot);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown workflow command/);

    const badPhase = runCli(
      ['workflow', 'mark', 'capture', 'complete', '--mode', 'qa', '--dir', project],
      project,
    );
    assert.equal(badPhase.status, 1);
    assert.match(badPhase.stderr, /not part of mode qa/);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});
