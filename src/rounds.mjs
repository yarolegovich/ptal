/**
 * Cross-round history (`.ptal/rounds.md`) and diff-driven wildcard planning.
 *
 * Tracks each round's commit, target kind, slots, assigned behavioral personas,
 * chaos/fault seeds, findings, and recheck counts so subsequent rounds rotate
 * personas and aim a wildcard slot at recently changed or under-covered areas.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { docsPath, loadConfig, resolveRunDir, resolveSlots } from './config.mjs';
import { assignBehavioralPersonas } from './personas.mjs';
import { getArg, hasFlag } from './utils.mjs';

export const ROUNDS_TEMPLATE = `# PTAL Rounds

Append-only history of QA and review rounds. Used to rotate behavioral personas and focus the wildcard slot on recent commits and under-covered areas.

| Date | Commit | Kind | Slots | Personas | Novelty & Seeds | Findings | Rechecks | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
`;

function sanitizeCell(value) {
  return String(value ?? '-')
    .replace(/\|/g, '/')
    .replace(/\r?\n/g, ' ')
    .trim() || '-';
}

export function scaffoldRounds(baseDir) {
  const file = docsPath(baseDir, 'rounds.md');
  if (fs.existsSync(file)) return { file, created: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, ROUNDS_TEMPLATE, 'utf8');
  return { file, created: true };
}

function parsePersonasCell(cell) {
  const map = {};
  for (const part of String(cell || '').split(',')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      map[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  }
  return map;
}

export function parseRoundsFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  const rows = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith('|') || !line.endsWith('|')) continue;
    const cells = line
      .slice(1, -1)
      .split('|')
      .map((c) => c.trim());
    if (cells.length < 7) continue;
    if (/^date$/i.test(cells[0]) || /^:?---/.test(cells[0])) continue;
    const [
      date = '',
      commit = '',
      kind = 'web',
      slots = '',
      personas = '',
      novelty = '',
      findings = '',
      rechecks = '',
      notes = '',
    ] = cells;
    rows.push({
      date,
      commit,
      kind,
      slots: slots
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s && s !== '-'),
      personas,
      personasMap: parsePersonasCell(personas),
      novelty,
      findings,
      rechecks,
      notes,
    });
  }
  return rows;
}

function runGit(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export function getGitDiffContext(repoDir, sinceCommit = '') {
  const head = runGit(repoDir, ['rev-parse', '--short', 'HEAD']);
  if (!head) {
    return {
      isGitRepo: false,
      head: 'unknown',
      sinceCommit: sinceCommit || '',
      commits: [],
      changedFiles: [],
    };
  }

  let range = '';
  if (sinceCommit && sinceCommit !== '-' && sinceCommit !== 'unknown') {
    const cleanSince = sinceCommit.replace(/-dirty$/, '');
    const exists = runGit(repoDir, ['rev-parse', '--verify', `${cleanSince}^{commit}`]);
    if (exists) {
      range = `${cleanSince}..HEAD`;
    }
  }

  const logArgs = range
    ? ['log', '--oneline', '--max-count=30', range]
    : ['log', '--oneline', '--max-count=15'];
  const logOut = runGit(repoDir, logArgs);
  const commits = logOut ? logOut.split('\n').filter(Boolean) : [];

  let changedFiles = [];
  if (range) {
    const diffOut = runGit(repoDir, ['diff', '--name-only', range]);
    changedFiles = diffOut ? diffOut.split('\n').filter(Boolean) : [];
  } else if (commits.length) {
    const diffOut = runGit(repoDir, ['diff', '--name-only', `HEAD~${Math.min(commits.length, 10)}..HEAD`]);
    changedFiles = diffOut ? diffOut.split('\n').filter(Boolean) : [];
  }

  // Include uncommitted working-tree changes so local branch testing focuses on them too.
  const statusOut = runGit(repoDir, ['status', '--porcelain']);
  const dirtyFiles = statusOut
    ? statusOut
        .split('\n')
        .map((line) => line.slice(3).trim())
        .filter(Boolean)
    : [];

  return {
    isGitRepo: true,
    head: dirtyFiles.length ? `${head}-dirty` : head,
    sinceCommit: range ? sinceCommit : '',
    commits,
    changedFiles: [...new Set([...dirtyFiles, ...changedFiles])].slice(0, 60),
  };
}

function summarizeRecentCoverage(rounds) {
  const recentAreas = new Set();
  for (const r of rounds.slice(-3)) {
    for (const s of r.slots || []) recentAreas.add(s);
  }
  return [...recentAreas];
}

export function renderWildcardMarkdown(plan) {
  const lines = [
    '# Wildcard Slot Context',
    '',
    `- **Target kind:** \`${plan.kind}\``,
    `- **Current commit:** \`${plan.git.head}\``,
    `- **Previous round commit:** ${plan.git.sinceCommit ? `\`${plan.git.sinceCommit}\`` : '(first recorded round)'}`,
    '',
    '## Charter',
    '',
    'You have no fixed script from `.ptal/journeys.md`. Pick the highest-risk recently changed area (or an under-covered subsystem from recent rounds), read its docs and code, invent realistic user journeys, and test them hands-on.',
    'Report which area you chose and why so the next round can pick a different one.',
    '',
    '## Recent commits',
    '',
  ];
  if (plan.git.commits.length) {
    for (const c of plan.git.commits) lines.push(`- \`${c}\``);
  } else {
    lines.push('- (No new commits since the last recorded round; pick the least-covered area of the product.)');
  }
  lines.push('', '## Recently touched files', '');
  if (plan.git.changedFiles.length) {
    for (const f of plan.git.changedFiles.slice(0, 30)) lines.push(`- \`${f}\``);
  } else {
    lines.push('- (None detected.)');
  }
  if (plan.recentRounds.length) {
    lines.push('', '## Recent rounds summary', '');
    for (const r of plan.recentRounds.slice(-5)) {
      lines.push(`- ${r.date} (\`${r.commit}\`, ${r.kind}): slots=[${r.slots.join(', ')}] novelty=${r.novelty}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

export function buildRoundPlan({
  config,
  slots = [],
  runDir = '',
  faultSeed = null,
  chaosSeed = null,
  includeWildcard = null,
} = {}) {
  const kind = config?.target?.kind || 'web';
  const baseDir = config?.baseDir || process.cwd();
  const roundsFile = config?.rounds?.file || docsPath(baseDir, 'rounds.md');
  const recentRounds = parseRoundsFile(roundsFile);
  const lastCommit = recentRounds.length ? recentRounds[recentRounds.length - 1].commit : '';
  const git = getGitDiffContext(baseDir, lastCommit);

  const wildcardEnabled = includeWildcard !== null ? Boolean(includeWildcard) : config?.rounds?.wildcard !== false;
  const personasEnabled = config?.rounds?.personas !== false;
  const personaPlan = personasEnabled
    ? assignBehavioralPersonas(slots, { kind, recentRounds })
    : { assignments: {}, summary: '' };

  const plan = {
    createdAt: new Date().toISOString(),
    kind,
    roundsFile,
    roundNumber: recentRounds.length + 1,
    git,
    wildcardEnabled,
    faultSeed: faultSeed ?? null,
    chaosSeed: chaosSeed ?? null,
    recentCoveredSlots: summarizeRecentCoverage(recentRounds),
    recentRounds: recentRounds.slice(-5),
    personas: Object.fromEntries(
      Object.entries(personaPlan.assignments).map(([slotId, p]) => [
        slotId,
        { id: p.id, name: p.name, summary: p.summary, behaviors: p.behaviors },
      ]),
    ),
    personasSummary: personaPlan.summary,
  };

  if (runDir) {
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'round-plan.json'), JSON.stringify(plan, null, 2) + '\n', 'utf8');
    if (wildcardEnabled) {
      fs.writeFileSync(path.join(runDir, 'wildcard-context.md'), renderWildcardMarkdown(plan), 'utf8');
    }
  }

  return plan;
}

export function appendRoundRecord(filePath, entry = {}) {
  if (!fs.existsSync(filePath)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, ROUNDS_TEMPLATE, 'utf8');
  }
  const date = entry.date || new Date().toISOString().slice(0, 10);
  const slotsStr = Array.isArray(entry.slots) ? entry.slots.join(', ') : String(entry.slots || '-');
  const row = [
    sanitizeCell(date),
    sanitizeCell(entry.commit || '-'),
    sanitizeCell(entry.kind || 'web'),
    sanitizeCell(slotsStr),
    sanitizeCell(entry.personas || '-'),
    sanitizeCell(entry.novelty || '-'),
    sanitizeCell(entry.findings || '0'),
    sanitizeCell(entry.rechecks || '-'),
    sanitizeCell(entry.notes || '-'),
  ];
  fs.appendFileSync(filePath, `| ${row.join(' | ')} |\n`, 'utf8');
  return row;
}

function summarizeFindingsInRun(runDir) {
  const counts = { P0: 0, P1: 0, P2: 0, other: 0, total: 0 };
  const file = path.join(runDir, 'findings.jsonl');
  if (!fs.existsSync(file)) return '0';
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      const sev = String(obj.severity || obj.priority || '').toUpperCase();
      counts.total++;
      if (sev === 'P0') counts.P0++;
      else if (sev === 'P1') counts.P1++;
      else if (sev === 'P2') counts.P2++;
      else counts.other++;
    } catch {
      // ignore malformed line
    }
  }
  if (!counts.total) return '0';
  return `${counts.total} (P0:${counts.P0} P1:${counts.P1} P2:${counts.P2})`;
}

export async function cmdRounds(args = []) {
  const sub = args[0] || 'list';
  if (sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(`ptal rounds — cross-round history, behavioral persona rotation, and wildcard context

Usage:
  ptal rounds list [--file <path>]
  ptal rounds plan [--config <path>] [--run-dir <dir>] [--no-wildcard]
  ptal rounds record --run-dir <dir> [--file <path>] [--notes <text>]
`);
    return;
  }

  const configPath = getArg(args, '--config', '') || undefined;
  let config = null;
  try {
    config = await loadConfig(configPath);
  } catch {
    config = { baseDir: process.cwd(), target: { kind: 'web' }, rounds: { file: docsPath(process.cwd(), 'rounds.md'), wildcard: true, personas: true } };
  }
  const roundsFile = getArg(args, '--file', '') || config.rounds?.file || docsPath(config.baseDir, 'rounds.md');

  if (sub === 'list') {
    const rows = parseRoundsFile(roundsFile);
    if (!rows.length) {
      console.log(`[ptal] no recorded rounds in ${roundsFile}`);
      return;
    }
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  if (sub === 'plan') {
    const runDir = getArg(args, '--run-dir', '') || '';
    const slots = config.slots ? await resolveSlots(config) : [];
    const plan = buildRoundPlan({
      config: { ...config, rounds: { ...config.rounds, file: roundsFile } },
      slots,
      runDir,
      includeWildcard: hasFlag(args, '--no-wildcard') ? false : null,
    });
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  if (sub === 'record') {
    let runDir = getArg(args, '--run-dir', '');
    if (!runDir) {
      const resolved = await resolveRunDir(args);
      runDir = resolved.runDir;
    }
    const manifestPath = path.join(runDir, 'manifest.json');
    const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};
    const roundPlanPath = path.join(runDir, 'round-plan.json');
    const roundPlan = fs.existsSync(roundPlanPath) ? JSON.parse(fs.readFileSync(roundPlanPath, 'utf8')) : {};
    const rechecksPath = path.join(runDir, 'rechecks.json');
    const rechecks = fs.existsSync(rechecksPath) ? JSON.parse(fs.readFileSync(rechecksPath, 'utf8')) : null;

    const noveltyParts = [];
    if (manifest.faultSeed) noveltyParts.push(`fault-seed=${manifest.faultSeed}`);
    if (manifest.chaosSeed) noveltyParts.push(`chaos-seed=${manifest.chaosSeed}`);
    if (manifest.faultPreset && manifest.faultPreset !== 'off') noveltyParts.push(`faults=${manifest.faultPreset}`);
    if (roundPlan.wildcardEnabled) noveltyParts.push('wildcard');

    const entry = {
      date: new Date().toISOString().slice(0, 10),
      commit: roundPlan.git?.head || getGitDiffContext(config.baseDir).head,
      kind: manifest.kind || config.target?.kind || 'web',
      slots: (manifest.slots || []).map((s) => s.id),
      personas: roundPlan.personasSummary || '-',
      novelty: noveltyParts.join('; ') || '-',
      findings: getArg(args, '--findings', '') || summarizeFindingsInRun(runDir),
      rechecks: rechecks?.issues?.length ? `${rechecks.issues.length} open` : '-',
      notes: getArg(args, '--notes', '') || '-',
    };
    appendRoundRecord(roundsFile, entry);
    console.log(`[ptal] recorded round in ${roundsFile}`);
    return;
  }

  throw new Error(`Unknown rounds subcommand "${sub}". Run "ptal rounds --help".`);
}
