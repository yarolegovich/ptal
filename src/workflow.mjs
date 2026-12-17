/**
 * Resumable QA and design-review workflow.
 *
 * Phase order and the artifact contract live here. Journey generation, ledger
 * commands, and the findings report call into this order. The advocate prompt
 * and case schema live in skills/autoqa/references/advocate.md and
 * src/advocate.mjs. The judge rubric lives in
 * skills/autoqa/references/adjudicate.md and src/adjudicate.mjs. Finding
 * schema validation lives in src/findings.mjs.
 */

import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_CONFIG_FILE, loadConfig } from './config.mjs';

export const PHASE_ARROW = ' → ';
export const PHASE_MARKER_DIR = '.autoqa-phases';
export const PHASE_STATUSES = ['pending', 'in-progress', 'complete', 'skipped'];
export const WORKFLOW_MODES = ['qa', 'design'];

/** Run-folder files, in the order a pass produces them. */
export const RUN_ARTIFACT_CHAIN = [
  { id: 'app-model', file: 'app-model.md', kind: 'markdown', scope: 'run' },
  { id: 'scenarios', file: 'scenarios.md', kind: 'markdown', scope: 'run' },
  { id: 'findings', file: 'findings.jsonl', kind: 'jsonl', scope: 'run' },
  { id: 'timeline', file: 'timeline.jsonl', kind: 'jsonl', scope: 'run' },
  { id: 'report-md', file: 'report.md', kind: 'markdown', scope: 'run' },
  { id: 'report-html', file: 'report.html', kind: 'html', scope: 'run' },
];

/**
 * Durable ledger. Run directories are temporary; decisions outlive them.
 * Writers append lines. They do not rewrite earlier ones.
 */
export const DECISIONS_ARTIFACT = {
  id: 'decisions',
  file: '.autoqa/decisions.jsonl',
  kind: 'jsonl',
  scope: 'repo',
  appendOnly: true,
};

export const ARTIFACTS = {
  ...Object.fromEntries(RUN_ARTIFACT_CHAIN.map((artifact) => [artifact.id, { ...artifact, appendOnly: false }])),
  decisions: DECISIONS_ARTIFACT,
};

/**
 * Fields on one decisions.jsonl line. Schema validation belongs to the ledger
 * writer in src/decisions.mjs. Optional `finding_id` and `action`
 * (`override` or `reopen`) are not in this list, so a judge line stays these
 * fields in this order.
 */
export const DECISION_FIELDS = [
  'id',
  'fingerprint',
  'verdict',
  'reason',
  'rationale',
  'evidence',
  'advocate_position',
  'decided_by',
  'run_id',
  'commit',
  'code_refs',
  'reopen_if',
  'date',
];

/** Verdicts the judge may append. The rubric that picks one is not defined here. */
export const VERDICTS = ['accept', 'accept-modified', 'reject', 'defer-human', 'needs-evidence'];

/**
 * Reason codes on a filter reject. The ledger `reason` field uses this same
 * vocabulary. `autoqa findings merge` is the writer; ledger-match is later.
 */
export const FILTER_REASONS = ['by-design', 'graceful-fault', 'nitpick', 'edge-case', 'no-evidence'];

/** `decided_by` for a lightweight filter reject. Human lines stay `human:<name>`. */
export const FILTER_ACTOR = 'filter';

/**
 * Phases in canonical order. A mode runs the subset listed in `MODES`.
 * `completion: 'outputs'` can be inferred from run files. `completion: 'marker'`
 * stays incomplete until `mark` says otherwise, so a pre-existing ledger does
 * not skip adjudication and a rewritten findings file does not skip later phases.
 */
export const PHASES = [
  {
    id: 'understand',
    title: 'Understand the app',
    summary: 'Read the README, router, and API schema, then fill app-model.md with autoqa discover.',
    role: 'orchestrator',
    skill: null,
    separateSubagent: false,
    freshContext: false,
    writesFindings: false,
    reads: [],
    optionalReads: [],
    writes: ['app-model'],
    completion: 'outputs',
  },
  {
    id: 'scenarios',
    title: 'Generate journeys and multi-user scenarios',
    summary: 'Write scenarios.md with autoqa scenarios, including a multi-user case with sync points.',
    role: 'orchestrator',
    skill: null,
    separateSubagent: false,
    freshContext: false,
    writesFindings: false,
    reads: ['app-model'],
    optionalReads: [],
    writes: ['scenarios'],
    completion: 'outputs',
  },
  {
    id: 'execute',
    title: 'Exercise critical user journeys',
    summary: 'Drive one tester subagent per slot via the autoqa-cuj sub-skill.',
    role: 'tester',
    skill: 'autoqa-cuj',
    separateSubagent: false,
    freshContext: true,
    writesFindings: true,
    reads: ['scenarios'],
    optionalReads: [],
    writes: [],
    completion: 'marker',
  },
  {
    id: 'verify',
    title: 'Check each screenshot for correctness',
    summary: 'A verifier subagent walks each scenario\'s screenshots in order, checks the expected state, and appends candidate findings. It does not adjudicate.',
    role: 'verifier',
    skill: 'autoqa-verify',
    separateSubagent: true,
    freshContext: true,
    writesFindings: true,
    reads: ['scenarios'],
    optionalReads: [],
    writes: [],
    completion: 'marker',
  },
  {
    id: 'capture',
    title: 'Capture screens for design review',
    summary: 'Run autoqa capture without QA testers, then review each screen and graph edge via autoqa-design-review.',
    role: 'design-reviewer',
    skill: 'autoqa-design-review',
    separateSubagent: false,
    freshContext: true,
    writesFindings: true,
    reads: ['app-model'],
    optionalReads: [],
    writes: [],
    completion: 'marker',
  },
  {
    id: 'findings',
    title: 'Record candidate findings',
    summary: 'Append candidate findings with autoqa finding add or drive note --json. Invalid entries are rejected.',
    role: 'orchestrator',
    skill: null,
    separateSubagent: false,
    freshContext: false,
    writesFindings: false,
    reads: [],
    optionalReads: [],
    writes: ['findings'],
    completion: 'outputs',
  },
  {
    id: 'timeline',
    title: 'Record the run timeline',
    summary: 'Run autoqa timeline, then autoqa timeline analyze. Analyze appends candidate findings only and does not verdict them.',
    role: 'orchestrator',
    skill: null,
    separateSubagent: false,
    freshContext: false,
    writesFindings: false,
    reads: ['findings'],
    optionalReads: [],
    writes: ['timeline'],
    completion: 'outputs',
  },
  {
    id: 'merge-filter',
    title: 'Merge and filter findings',
    summary: 'Collapse duplicate candidates, write filtered.jsonl, and append lightweight filter rejects. Ledger match runs after this.',
    role: 'orchestrator',
    skill: null,
    separateSubagent: false,
    freshContext: false,
    writesFindings: false,
    reads: ['findings'],
    optionalReads: ['timeline'],
    writes: ['findings'],
    completion: 'marker',
  },
  {
    id: 'ledger-match',
    title: 'Match candidates against the decision ledger',
    summary: 'Hold back candidates the ledger already decided. A missing ledger decides nothing.',
    role: 'orchestrator',
    skill: null,
    separateSubagent: false,
    freshContext: false,
    writesFindings: false,
    reads: ['findings'],
    optionalReads: ['decisions'],
    writes: ['findings'],
    completion: 'marker',
  },
  {
    id: 'advocate',
    title: 'Solution advocate',
    summary: 'Dispatch a fresh advocate subagent to defend the current behavior or concede.',
    role: 'advocate',
    skill: null,
    separateSubagent: true,
    freshContext: true,
    writesFindings: false,
    reads: ['findings'],
    optionalReads: ['decisions'],
    writes: ['findings'],
    completion: 'marker',
  },
  {
    id: 'adjudicate',
    title: 'Orchestrator adjudication',
    summary: 'Dispatch a fresh judge subagent and append verdicts to the ledger.',
    role: 'judge',
    skill: null,
    separateSubagent: true,
    freshContext: true,
    writesFindings: false,
    reads: ['findings'],
    optionalReads: ['decisions'],
    writes: ['decisions'],
    completion: 'marker',
  },
  {
    id: 'report',
    title: 'Write the report',
    summary: 'Write report.md and a self-contained report.html. The main table lists actionable findings; rejected, deferred, and previously decided stay in their own sections. On a design pass, autoqa design-review --html writes design-review.html.',
    role: 'orchestrator',
    skill: null,
    separateSubagent: false,
    freshContext: false,
    writesFindings: false,
    reads: ['findings'],
    optionalReads: ['decisions', 'timeline'],
    writes: ['report-md', 'report-html'],
    completion: 'outputs',
  },
];

export const MODES = {
  qa: [
    'understand',
    'scenarios',
    'execute',
    'verify',
    'findings',
    'timeline',
    'merge-filter',
    'ledger-match',
    'advocate',
    'adjudicate',
    'report',
  ],
  design: [
    'understand',
    'capture',
    'findings',
    'merge-filter',
    'ledger-match',
    'advocate',
    'adjudicate',
    'report',
  ],
};

const FINDING_WRITER_ROLES = new Set(['tester', 'design-reviewer', 'verifier']);

export const WORKFLOW_HELP = `autoqa workflow — artifact contract and resumable phases

Usage:
  autoqa workflow
  autoqa workflow phases [--mode qa|design]
  autoqa workflow open [--config <path>] [--dir <path>] [--run-dir <path>]
  autoqa workflow status --mode qa|design [--config <path>] [--dir <path>] [--run-dir <path>] [--json]
  autoqa workflow next --mode qa|design [--config <path>] [--dir <path>] [--run-dir <path>] [--json]
  autoqa workflow mark <phase> <pending|in-progress|complete|skipped> --mode qa|design
        [--config <path>] [--dir <path>] [--run-dir <path>] [--note <text>]

Modes:
  qa      /autoqa qa. Exercises journeys through autoqa-cuj, then autoqa-verify checks screenshots.
  design  /autoqa design. Reviews each screen and each graph edge through the autoqa-design-review sub-skill.

Run-folder chain:
  app-model.md → scenarios.md → findings.jsonl → timeline.jsonl → report.md → report.html

Both modes run ledger-match → advocate → adjudicate before the report.
The decision ledger is .autoqa/decisions.jsonl in the target repo (append-only).
The product mind map is .autoqa/product-map.json plus product-summary.md.
Reviewers, the advocate, and the judge read that summary for features, loops,
mechanics, and decision ids. The advocate and the judge are separate subagents.
Pass the printed run directory to \`autoqa start --run-dir\` so start does not
open a second folder.
`;

export function phaseById(id) {
  const phase = PHASES.find((item) => item.id === id);
  if (!phase) throw new Error(`unknown workflow phase "${id}"`);
  return phase;
}

export function phasesFor(mode) {
  assertMode(mode);
  return MODES[mode].map((id) => phaseById(id));
}

export function formatModeLine(mode) {
  return `${mode}: ${phasesFor(mode).map((phase) => phase.id).join(PHASE_ARROW)}`;
}

export function assertMode(mode) {
  if (!WORKFLOW_MODES.includes(mode)) {
    throw new Error(`unknown workflow mode "${mode ?? ''}". Expected ${WORKFLOW_MODES.join(' or ')}`);
  }
  return mode;
}

export function artifactPath(artifactId, { runDir, repoDir } = {}) {
  const artifact = ARTIFACTS[artifactId];
  if (!artifact) throw new Error(`unknown artifact "${artifactId}"`);
  const root = artifact.scope === 'repo' ? repoDir : runDir;
  if (!root) {
    const label = artifact.scope === 'repo' ? 'repoDir' : 'runDir';
    throw new Error(`${label} is required to resolve ${artifact.file}`);
  }
  return path.join(root, artifact.file);
}

export function phaseMarkerPath(runDir, phaseId, mode) {
  phaseById(phaseId);
  assertMode(mode);
  if (!runDir) throw new Error('runDir is required');
  return path.join(runDir, PHASE_MARKER_DIR, `${mode}--${phaseId}.json`);
}

function artifactSatisfied(artifactId, ctx) {
  const artifact = ARTIFACTS[artifactId];
  const filePath = artifactPath(artifactId, ctx);
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
  if (artifact.kind === 'jsonl') return true;
  return fs.readFileSync(filePath, 'utf8').trim().length > 0;
}

export function readPhaseMarker(runDir, phaseId, mode) {
  const markerPath = phaseMarkerPath(runDir, phaseId, mode);
  if (!fs.existsSync(markerPath)) return null;
  let record;
  try {
    record = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch {
    throw new Error(`invalid phase marker at ${markerPath}`);
  }
  if (!record || record.id !== phaseId || !PHASE_STATUSES.includes(record.status)) {
    throw new Error(`invalid phase marker at ${markerPath}`);
  }
  return record;
}

export function markPhase(phaseId, status, { runDir, mode, note = '', now = new Date() } = {}) {
  const phase = phaseById(phaseId);
  if (!PHASE_STATUSES.includes(status)) {
    throw new Error(`unknown phase status "${status}". Expected ${PHASE_STATUSES.join(', ')}`);
  }
  assertMode(mode);
  if (!MODES[mode].includes(phase.id)) {
    throw new Error(`phase "${phaseId}" is not part of mode ${mode}`);
  }
  if (!runDir) throw new Error('runDir is required');
  const markerPath = phaseMarkerPath(runDir, phase.id, mode);
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  const record = {
    id: phase.id,
    status,
    mode: mode ?? null,
    note: note ? String(note) : '',
    updatedAt: now.toISOString(),
  };
  fs.writeFileSync(markerPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return record;
}

/**
 * Resolved status. An explicit marker wins. Output files count only for
 * phases whose completion is `outputs`, and only when no marker exists.
 */
export function phaseState(phaseOrId, { runDir, repoDir, mode } = {}) {
  const phase = typeof phaseOrId === 'string' ? phaseById(phaseOrId) : phaseOrId;
  assertMode(mode);
  const marker = readPhaseMarker(runDir, phase.id, mode);
  if (marker) return marker.status;
  if (phase.completion === 'outputs') {
    const ready = phase.writes.length > 0 && phase.writes.every((id) => artifactSatisfied(id, { runDir, repoDir }));
    return ready ? 'complete' : 'pending';
  }
  return 'pending';
}

export function nextPhase(mode, ctx) {
  assertMode(mode);
  for (const phase of phasesFor(mode)) {
    const status = phaseState(phase, { ...ctx, mode });
    if (status === 'complete' || status === 'skipped') continue;
    return { phase, status };
  }
  return null;
}

export function publicPhase(phase) {
  return {
    id: phase.id,
    title: phase.title,
    summary: phase.summary,
    role: phase.role,
    skill: phase.skill,
    separateSubagent: phase.separateSubagent,
    freshContext: phase.freshContext,
    writesFindings: phase.writesFindings,
    reads: [...phase.reads],
    optionalReads: [...phase.optionalReads],
    writes: [...phase.writes],
    completion: phase.completion,
  };
}

export function workflowStatus(mode, ctx) {
  const phases = phasesFor(mode).map((phase) => ({
    ...publicPhase(phase),
    status: phaseState(phase, { ...ctx, mode }),
  }));
  const next = phases.find((phase) => phase.status !== 'complete' && phase.status !== 'skipped') ?? null;
  return {
    mode,
    runDir: ctx.runDir,
    repoDir: ctx.repoDir ?? null,
    phases,
    next: next ? { id: next.id, status: next.status } : null,
  };
}

export function nextPhaseReport(mode, ctx) {
  const found = nextPhase(mode, ctx);
  if (!found) {
    return { mode, runDir: ctx.runDir, repoDir: ctx.repoDir ?? null, done: true, status: null, phase: null, outputs: [] };
  }
  return {
    mode,
    runDir: ctx.runDir,
    repoDir: ctx.repoDir ?? null,
    done: false,
    status: found.status,
    phase: publicPhase(found.phase),
    outputs: found.phase.writes.map((id) => ({ id, path: artifactPath(id, ctx) })),
  };
}

function currentRunDir(workDir) {
  const link = path.join(workDir, 'current');
  let stat;
  try {
    stat = fs.lstatSync(link);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (!stat.isSymbolicLink()) {
    throw new Error(`refusing to replace ${link}: expected a symlink to the run directory`);
  }
  let target;
  try {
    target = fs.realpathSync(link);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error(`run symlink ${link} points at a missing directory`);
    }
    throw err;
  }
  if (!fs.statSync(target).isDirectory()) {
    throw new Error(`run symlink ${link} does not point at a directory`);
  }
  return target;
}

function linkCurrent(workDir, runDir) {
  const link = path.join(workDir, 'current');
  const existing = currentRunDir(workDir);
  if (existing === runDir) return link;
  if (existing) fs.unlinkSync(link);
  fs.symlinkSync(runDir, link);
  return link;
}

/**
 * Create or reuse the run directory and point `<workDir>/current` at it.
 * `start --run-dir` must receive the same path or it will symlink `current`
 * at a new folder and leave these artifacts behind.
 */
export function openRun({ workDir, runDir, now = new Date() } = {}) {
  const resolvedWork = workDir ? path.resolve(workDir) : null;
  if (resolvedWork) fs.mkdirSync(resolvedWork, { recursive: true });

  let resolvedRun = runDir ? path.resolve(runDir) : null;
  let created = false;
  if (!resolvedRun && resolvedWork) resolvedRun = currentRunDir(resolvedWork);
  if (!resolvedRun) {
    if (!resolvedWork) throw new Error('workflow open needs a work directory or --run-dir');
    const runId = now.toISOString().replace(/[:.]/g, '-');
    resolvedRun = path.join(resolvedWork, `run-${runId}`);
    created = true;
  } else if (!fs.existsSync(resolvedRun)) {
    created = true;
  }

  fs.mkdirSync(path.join(resolvedRun, PHASE_MARKER_DIR), { recursive: true });
  const current = resolvedWork ? linkCurrent(resolvedWork, resolvedRun) : null;
  return { runDir: resolvedRun, workDir: resolvedWork, current, created };
}

function knownArtifactIds() {
  return new Set(Object.keys(ARTIFACTS));
}

function assertReadsAreProduced(mode) {
  const produced = new Set();
  for (const phase of phasesFor(mode)) {
    for (const id of phase.reads) {
      const artifact = ARTIFACTS[id];
      if (!artifact) throw new Error(`${mode} phase ${phase.id} reads unknown artifact ${id}`);
      if (artifact.scope === 'repo') continue;
      if (!produced.has(id)) {
        throw new Error(`${mode} phase ${phase.id} reads ${id} before any phase writes it`);
      }
    }
    for (const id of phase.writes) produced.add(id);
  }
}

/** Throw when the phase graph or artifact contract is internally inconsistent. */
export function assertWorkflowContract() {
  const ids = PHASES.map((phase) => phase.id);
  if (new Set(ids).size !== ids.length) throw new Error('workflow phase ids must be unique');

  const chainIds = RUN_ARTIFACT_CHAIN.map((artifact) => artifact.id);
  if (chainIds.includes('decisions')) throw new Error('decisions.jsonl is repo-scoped, not a run-folder file');
  if (RUN_ARTIFACT_CHAIN.map((artifact) => artifact.file).join('|') !== [
    'app-model.md',
    'scenarios.md',
    'findings.jsonl',
    'timeline.jsonl',
    'report.md',
    'report.html',
  ].join('|')) {
    throw new Error('run artifact chain does not match the contract');
  }
  if (DECISIONS_ARTIFACT.file !== '.autoqa/decisions.jsonl' || !DECISIONS_ARTIFACT.appendOnly) {
    throw new Error('decision ledger must be the append-only repo file .autoqa/decisions.jsonl');
  }
  if (DECISION_FIELDS.includes('verdict') !== true || VERDICTS.length !== 5) {
    throw new Error('decision contract is missing verdicts');
  }

  const artifacts = knownArtifactIds();
  for (const phase of PHASES) {
    if (!['outputs', 'marker'].includes(phase.completion)) {
      throw new Error(`phase ${phase.id} has an unknown completion rule`);
    }
    for (const id of [...phase.reads, ...phase.optionalReads, ...phase.writes]) {
      if (!artifacts.has(id)) throw new Error(`phase ${phase.id} references unknown artifact ${id}`);
    }
    if (phase.completion === 'outputs') {
      if (phase.writes.length === 0) throw new Error(`phase ${phase.id} infers completion but writes nothing`);
      for (const id of phase.writes) {
        if (ARTIFACTS[id].scope !== 'run') {
          throw new Error(`phase ${phase.id} cannot infer completion from repo artifact ${id}`);
        }
      }
    }
  }

  for (const mode of WORKFLOW_MODES) {
    const modeIds = phasesFor(mode).map((phase) => phase.id);
    if (modeIds[0] !== 'understand') throw new Error(`${mode} must start with understand`);
    if (modeIds.at(-1) !== 'report') throw new Error(`${mode} must end with report`);
    const match = modeIds.indexOf('ledger-match');
    if (modeIds[match + 1] !== 'advocate' || modeIds[match + 2] !== 'adjudicate') {
      throw new Error(`${mode} must run ledger-match${PHASE_ARROW}advocate${PHASE_ARROW}adjudicate`);
    }
    if (modeIds.indexOf('adjudicate') > modeIds.indexOf('report')) {
      throw new Error(`${mode} must adjudicate before the report`);
    }
    assertReadsAreProduced(mode);
  }

  const qa = MODES.qa;
  const design = MODES.design;
  for (const id of ['scenarios', 'execute', 'verify', 'timeline']) {
    if (!qa.includes(id) || design.includes(id)) throw new Error(`${id} belongs to qa only`);
  }
  if (!design.includes('capture') || qa.includes('capture')) throw new Error('capture belongs to design only');
  if (qa.indexOf('execute') + 1 !== qa.indexOf('verify') || qa.indexOf('verify') + 1 !== qa.indexOf('findings')) {
    throw new Error('qa must run execute, then verify, then findings');
  }
  if (qa.indexOf('findings') > qa.indexOf('timeline') || qa.indexOf('timeline') > qa.indexOf('merge-filter')) {
    throw new Error('qa must record findings, then the timeline, then merge');
  }
  if (qa.indexOf('merge-filter') > qa.indexOf('ledger-match')) {
    throw new Error('ledger-match runs after merge-filter');
  }

  const advocate = phaseById('advocate');
  const adjudicate = phaseById('adjudicate');
  if (!advocate.separateSubagent || !advocate.freshContext) {
    throw new Error('the advocate must be a separate subagent with fresh context');
  }
  if (!adjudicate.separateSubagent || !adjudicate.freshContext) {
    throw new Error('the judge must be a separate subagent with fresh context');
  }
  if (advocate.role === adjudicate.role) {
    throw new Error('the advocate and the judge must be separate subagents');
  }
  for (const phase of [advocate, adjudicate]) {
    if (FINDING_WRITER_ROLES.has(phase.role) || phase.role === 'orchestrator' || phase.writesFindings) {
      throw new Error(`${phase.id} must not be a finding-writer or the orchestrator`);
    }
  }
  if (phaseById('execute').skill !== 'autoqa-cuj' || !phaseById('execute').writesFindings) {
    throw new Error('execute must delegate to the autoqa-cuj sub-skill');
  }
  if (phaseById('capture').skill !== 'autoqa-design-review' || !phaseById('capture').writesFindings) {
    throw new Error('capture must delegate to the autoqa-design-review sub-skill');
  }
  const verify = phaseById('verify');
  if (verify.role !== 'verifier' || verify.skill !== 'autoqa-verify') {
    throw new Error('verify must be the autoqa-verify subagent');
  }
  if (!verify.separateSubagent || !verify.freshContext || !verify.writesFindings) {
    throw new Error('verify must be a fresh subagent that writes candidate findings');
  }
  if (verify.writes.includes('decisions') || verify.completion !== 'marker') {
    throw new Error('verify appends candidates and is not inferred from findings.jsonl or the ledger');
  }
  if (phaseById('adjudicate').writes.join(',') !== 'decisions' || phaseById('adjudicate').completion !== 'marker') {
    throw new Error('adjudicate appends the ledger and is never inferred from an existing file');
  }

  const covered = new Set([...MODES.qa, ...MODES.design]);
  for (const phase of PHASES) {
    if (!covered.has(phase.id)) throw new Error(`phase ${phase.id} is not in a mode`);
  }
  return true;
}

export function formatWorkflowShow() {
  return [
    'autoqa workflow',
    '',
    `artifact chain: ${RUN_ARTIFACT_CHAIN.map((artifact) => artifact.file).join(PHASE_ARROW)}`,
    `ledger: ${DECISIONS_ARTIFACT.file} (repo, append-only)`,
    '',
    formatModeLine('qa'),
    formatModeLine('design'),
    '',
    'The advocate and the judge must be separate subagents.',
    '',
  ].join('\n');
}

function formatPhaseRow(phase, status) {
  const writes = phase.writes.map((id) => ARTIFACTS[id].file).join(', ') || '—';
  return `${phase.id}\t${status}\t${phase.role}\t${writes}`;
}

function parseWorkflowArgs(args) {
  const positionals = [];
  const flags = { json: false, help: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      flags.json = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${arg} requires a value`);
      }
      const key = arg.slice(2);
      if (flags[key] !== undefined && key !== 'json' && key !== 'help') {
        throw new Error(`duplicate ${arg}`);
      }
      flags[key] = value;
      i += 1;
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, flags };
}

async function resolveLocations(flags) {
  const repoArg = path.resolve(flags.dir || process.cwd());
  const configArg = flags.config
    ? path.resolve(repoArg, flags.config)
    : path.join(repoArg, DEFAULT_CONFIG_FILE);
  let loaded = null;
  if (fs.existsSync(configArg)) {
    loaded = await loadConfig(configArg);
  } else if (flags.config) {
    throw new Error(`Config file not found at ${configArg}`);
  }
  const runDir = flags['run-dir'] ? path.resolve(flags['run-dir']) : null;
  const workDir = loaded?.workDir ?? null;
  const resolvedRun = runDir || (workDir ? currentRunDir(workDir) : null);
  return {
    repoDir: loaded?.baseDir || repoArg,
    workDir,
    runDir: resolvedRun,
  };
}

function requireRun(locations) {
  if (!locations.runDir) {
    throw new Error('no run directory. Run "autoqa workflow open" or pass --run-dir');
  }
  return locations;
}

export async function cmdWorkflow(args = []) {
  assertWorkflowContract();
  const [sub = 'show', ...rest] = args;
  if (sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(WORKFLOW_HELP);
    return;
  }

  if (sub === 'show') {
    const parsed = parseWorkflowArgs(rest);
    if (parsed.help) {
      console.log(WORKFLOW_HELP);
      return;
    }
    if (parsed.positionals.length > 0) {
      throw new Error(`unknown argument "${parsed.positionals[0]}". Try: autoqa workflow --help`);
    }
    console.log(formatWorkflowShow());
    return;
  }

  if (sub === 'phases') {
    const parsed = parseWorkflowArgs(rest);
    if (parsed.help) {
      console.log(WORKFLOW_HELP);
      return;
    }
    const modes = parsed.flags.mode ? [assertMode(parsed.flags.mode)] : [...WORKFLOW_MODES];
    for (const mode of modes) {
      console.log(formatModeLine(mode));
      if (parsed.flags.mode) {
        for (const phase of phasesFor(mode)) {
          console.log(`  ${phase.id}  ${phase.role}  ${phase.summary}`);
        }
      }
    }
    return;
  }

  if (sub === 'open') {
    const parsed = parseWorkflowArgs(rest);
    if (parsed.help) {
      console.log(WORKFLOW_HELP);
      return;
    }
    const locations = await resolveLocations(parsed.flags);
    if (!locations.workDir && !parsed.flags['run-dir']) {
      throw new Error('workflow open needs autoqa.config.mjs (for its workDir) or --run-dir');
    }
    const opened = openRun({
      workDir: locations.workDir,
      runDir: parsed.flags['run-dir'] ? path.resolve(parsed.flags['run-dir']) : null,
    });
    console.log(`[autoqa] run directory: ${opened.runDir}`);
    if (opened.current) console.log(`[autoqa] current: ${opened.current}`);
    console.log(`[autoqa] start with: npx autoqa start --run-dir ${opened.runDir}`);
    return;
  }

  if (sub === 'status' || sub === 'next') {
    const parsed = parseWorkflowArgs(rest);
    if (parsed.help) {
      console.log(WORKFLOW_HELP);
      return;
    }
    if (!parsed.flags.mode) throw new Error('--mode requires qa or design');
    const mode = assertMode(parsed.flags.mode);
    const locations = requireRun(await resolveLocations(parsed.flags));
    if (sub === 'status') {
      const status = workflowStatus(mode, locations);
      if (parsed.flags.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      console.log(`mode: ${mode}`);
      console.log(`run: ${locations.runDir}`);
      console.log(`ledger: ${artifactPath('decisions', locations)}`);
      console.log('phase\tstatus\trole\twrites');
      for (const phase of status.phases) console.log(formatPhaseRow(phase, phase.status));
      console.log(status.next ? `next: ${status.next.id}` : 'next: (complete)');
      return;
    }
    const report = nextPhaseReport(mode, locations);
    if (parsed.flags.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    if (report.done) {
      console.log(`[autoqa] workflow ${mode} is complete`);
      return;
    }
    console.log(`[autoqa] next phase (${mode}): ${report.phase.id} — ${report.phase.title}`);
    console.log(`  status: ${report.status}`);
    console.log(`  role: ${report.phase.role}`);
    if (report.phase.separateSubagent) console.log('  subagent: separate, fresh context');
    if (report.phase.skill) console.log(`  skill: ${report.phase.skill}`);
    console.log(`  ${report.phase.summary}`);
    return;
  }

  if (sub === 'mark') {
    const parsed = parseWorkflowArgs(rest);
    if (parsed.help) {
      console.log(WORKFLOW_HELP);
      return;
    }
    const [phaseId, status] = parsed.positionals;
    if (!phaseId || !status) {
      throw new Error('workflow mark requires <phase> <pending|in-progress|complete|skipped>');
    }
    if (!parsed.flags.mode) throw new Error('--mode requires qa or design');
    const mode = assertMode(parsed.flags.mode);
    const locations = requireRun(await resolveLocations(parsed.flags));
    const record = markPhase(phaseId, status, {
      runDir: locations.runDir,
      mode,
      note: parsed.flags.note || '',
    });
    console.log(`[autoqa] ${record.id} → ${record.status}`);
    return;
  }

  throw new Error(`unknown workflow command "${sub}". Try: autoqa workflow --help`);
}
