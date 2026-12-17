/**
 * Run budgets: quick and deep presets, subagent / screenshot / wall-clock caps,
 * and the advocate severity threshold plus per-run call cap.
 *
 * P0 is the most severe. A finding meets a threshold when it is at least that
 * severe (the default threshold is P2, so P0, P1, and P2 qualify). Radical
 * findings qualify at any severity and still consume a call from the cap.
 */

import fs from 'node:fs';
import path from 'node:path';

export const QUICK_WALL_CLOCK_MS = 180_000;
export const DEEP_WALL_CLOCK_MS = 30 * 60 * 1000;
export const SEVERITY_ORDER = ['P0', 'P1', 'P2', 'P3'];
export const BUDGET_FILE = 'budget.json';
export const SUMMARY_FILE = 'summary.json';
export const ADVOCATE_QUEUE_FILE = 'advocate-queue.json';

export const BUDGET_PRESETS = {
  quick: {
    preset: 'quick',
    maxSubagents: 2,
    screenshotsPerSlot: 4,
    wallClockMs: QUICK_WALL_CLOCK_MS,
    advocateMinSeverity: 'P1',
    maxAdvocateCalls: 2,
  },
  deep: {
    preset: 'deep',
    maxSubagents: 8,
    screenshotsPerSlot: 40,
    wallClockMs: DEEP_WALL_CLOCK_MS,
    advocateMinSeverity: 'P2',
    maxAdvocateCalls: 24,
  },
};

const OVERRIDE_KEYS = [
  'maxSubagents',
  'screenshotsPerSlot',
  'wallClockMs',
  'advocateMinSeverity',
  'maxAdvocateCalls',
];

export const BUDGET_HELP = `autoqa budget — caps for subagents, screenshots, wall clock, and advocate calls

Usage:
  autoqa budget show [--config <path>] [--dir <path>] [--quick|--deep] [--json]
  autoqa budget plan [--config <path>] [--dir <path>] [--run-dir <path>] [--findings <file>]
        [--quick|--deep] [--json]
  autoqa budget summary --run-dir <path> [--json]

Presets:
  quick   2 subagents, 4 screenshots/slot, ${QUICK_WALL_CLOCK_MS}ms wall clock,
          advocate >= P1, 2 advocate calls.
          The stated limit for a quick pass is ${QUICK_WALL_CLOCK_MS}ms (3 minutes).
  deep    8 subagents, 40 screenshots/slot, ${DEEP_WALL_CLOCK_MS}ms wall clock,
          advocate >= P2, 24 advocate calls. This is the default.

Overrides (CLI wins over config, config wins over the preset):
  --max-subagents <n>
  --screenshots-per-slot <n>
  --wall-clock-ms <ms>
  --wall-clock <ms|Ns|Nm>
  --advocate-severity <P0|P1|P2|P3>
  --max-advocate-calls <n>

P0 is the most severe. The advocate runs for findings at least as severe as the
threshold. Radical findings qualify at any severity and still count toward the
call cap. \`start --quick\` and \`start --deep\` use the same limits.
`;

export class BudgetExceededError extends Error {
  constructor(cap, message, snapshot = null) {
    super(message);
    this.name = 'BudgetExceededError';
    this.cap = cap;
    this.snapshot = snapshot;
  }
}

export function statedWallClockMs(preset) {
  if (preset === 'quick') return QUICK_WALL_CLOCK_MS;
  if (preset === 'deep') return DEEP_WALL_CLOCK_MS;
  throw new Error(`unknown budget preset "${preset}". Expected quick or deep`);
}

export function canonicalSeverity(value) {
  const label = String(value ?? '').trim().toUpperCase();
  if (!SEVERITY_ORDER.includes(label)) {
    throw new Error(`unknown severity "${value}". Expected ${SEVERITY_ORDER.join(', ')}`);
  }
  return label;
}

/** True when `severity` is at least as severe as `threshold` (P0 is highest). */
export function severityMeetsThreshold(severity, threshold) {
  return SEVERITY_ORDER.indexOf(canonicalSeverity(severity)) <= SEVERITY_ORDER.indexOf(canonicalSeverity(threshold));
}

export function parseDurationMs(value) {
  const text = String(value ?? '').trim();
  const match = text.match(/^(\d+)(ms|s|m)?$/i);
  if (!match) {
    throw new Error(`invalid duration "${value}". Use milliseconds, or a number with ms, s, or m`);
  }
  const amount = Number(match[1]);
  const unit = (match[2] || 'ms').toLowerCase();
  const ms = unit === 'm' ? amount * 60_000 : unit === 's' ? amount * 1000 : amount;
  if (!Number.isInteger(ms) || ms < 1) {
    throw new Error(`duration must be a positive integer number of milliseconds (got ${value})`);
  }
  return ms;
}

function positiveInt(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`${name} must be a positive integer (got ${value})`);
  }
  return number;
}

function splitBudgetInput(raw) {
  if (raw == null || raw === '') return { preset: 'deep', overrides: {} };
  if (typeof raw === 'string') return { preset: raw, overrides: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('budget must be "quick", "deep", or an object');
  }
  const preset = raw.preset == null || raw.preset === '' ? 'deep' : String(raw.preset);
  const overrides = {};
  for (const key of OVERRIDE_KEYS) {
    if (raw[key] != null && raw[key] !== '') overrides[key] = raw[key];
  }
  return { preset, overrides };
}

function applyOverrides(budget, source) {
  if (!source || typeof source !== 'object') return;
  if (source.maxSubagents != null && source.maxSubagents !== '') {
    budget.maxSubagents = positiveInt(source.maxSubagents, 'maxSubagents');
  }
  if (source.screenshotsPerSlot != null && source.screenshotsPerSlot !== '') {
    budget.screenshotsPerSlot = positiveInt(source.screenshotsPerSlot, 'screenshotsPerSlot');
  }
  if (source.wallClockMs != null && source.wallClockMs !== '') {
    budget.wallClockMs = positiveInt(source.wallClockMs, 'wallClockMs');
  }
  if (source.advocateMinSeverity != null && source.advocateMinSeverity !== '') {
    budget.advocateMinSeverity = canonicalSeverity(source.advocateMinSeverity);
  }
  if (source.maxAdvocateCalls != null && source.maxAdvocateCalls !== '') {
    budget.maxAdvocateCalls = positiveInt(source.maxAdvocateCalls, 'maxAdvocateCalls');
  }
}

/**
 * Preset defaults, then `raw` numeric fields, then `overrides` numeric fields.
 * A stored config budget's resolved numbers are not overrides; pass `overrides`
 * from `normalizeBudget` so `--quick` does not inherit the deep numbers.
 */
export function resolveBudget(raw = {}, overrides = {}) {
  const presetName = overrides.preset || raw.preset || 'deep';
  if (!Object.hasOwn(BUDGET_PRESETS, presetName)) {
    throw new Error(`unknown budget preset "${presetName}". Expected quick or deep`);
  }
  const preset = BUDGET_PRESETS[presetName];
  const budget = {
    preset: presetName,
    maxSubagents: preset.maxSubagents,
    screenshotsPerSlot: preset.screenshotsPerSlot,
    wallClockMs: preset.wallClockMs,
    advocateMinSeverity: preset.advocateMinSeverity,
    maxAdvocateCalls: preset.maxAdvocateCalls,
  };
  applyOverrides(budget, raw);
  applyOverrides(budget, overrides);
  return budget;
}

export function normalizeBudget(raw) {
  const spec = splitBudgetInput(raw);
  const budget = resolveBudget({ preset: spec.preset, ...spec.overrides });
  return { ...budget, overrides: spec.overrides };
}

export function publicBudget(budget) {
  return {
    preset: budget.preset,
    maxSubagents: budget.maxSubagents,
    screenshotsPerSlot: budget.screenshotsPerSlot,
    wallClockMs: budget.wallClockMs,
    advocateMinSeverity: budget.advocateMinSeverity,
    maxAdvocateCalls: budget.maxAdvocateCalls,
  };
}

function optionValue(args, flag) {
  const indexes = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag) indexes.push(i);
  }
  if (indexes.length > 1) throw new Error(`duplicate ${flag}`);
  if (indexes.length === 0) return undefined;
  const value = args[indexes[0] + 1];
  if (value === undefined || String(value).startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

export function budgetFlagsFromArgs(args = []) {
  const quick = args.includes('--quick');
  const deep = args.includes('--deep');
  if (quick && deep) throw new Error('--quick and --deep cannot be combined');
  const wallClockRaw = optionValue(args, '--wall-clock-ms');
  const wallClockText = optionValue(args, '--wall-clock');
  if (wallClockRaw !== undefined && wallClockText !== undefined) {
    throw new Error('--wall-clock-ms and --wall-clock cannot be combined');
  }
  const flags = {
    preset: quick ? 'quick' : deep ? 'deep' : undefined,
    maxSubagents: optionValue(args, '--max-subagents'),
    screenshotsPerSlot: optionValue(args, '--screenshots-per-slot'),
    wallClockMs: wallClockRaw !== undefined ? wallClockRaw : wallClockText !== undefined ? parseDurationMs(wallClockText) : undefined,
    advocateMinSeverity: optionValue(args, '--advocate-severity'),
    maxAdvocateCalls: optionValue(args, '--max-advocate-calls'),
  };
  flags.present = Boolean(
    flags.preset
    || flags.maxSubagents !== undefined
    || flags.screenshotsPerSlot !== undefined
    || flags.wallClockMs !== undefined
    || flags.advocateMinSeverity !== undefined
    || flags.maxAdvocateCalls !== undefined,
  );
  return flags;
}

export function selectSlots(slots, budget) {
  const list = Array.isArray(slots) ? slots : [];
  return {
    kept: list.slice(0, budget.maxSubagents),
    dropped: list.slice(budget.maxSubagents),
  };
}

export function isRadicalFinding(finding) {
  if (!finding || typeof finding !== 'object') return false;
  if (finding.radical === true) return true;
  if (String(finding.tier ?? '').trim().toLowerCase() === 'radical') return true;
  for (const key of ['kind', 'review', 'change', 'lens']) {
    if (String(finding[key] ?? '').trim().toLowerCase() === 'radical') return true;
  }
  return false;
}

function optionalSeverity(value) {
  if (value == null || String(value).trim() === '') return undefined;
  const label = String(value).trim().toUpperCase();
  if (!SEVERITY_ORDER.includes(label)) return null;
  return label;
}

export function advocateDecision(finding, budget, callsSoFar) {
  const radical = isRadicalFinding(finding);
  const severity = optionalSeverity(finding?.severity ?? finding?.priority);
  if (!radical) {
    if (severity === undefined || severity === null) {
      return { allow: false, reason: severity === null ? 'unknown-severity' : 'below-severity' };
    }
    if (!severityMeetsThreshold(severity, budget.advocateMinSeverity)) {
      return { allow: false, reason: 'below-severity' };
    }
  }
  if (callsSoFar >= budget.maxAdvocateCalls) {
    return { allow: false, reason: 'advocate-cap' };
  }
  return { allow: true, reason: radical ? 'radical' : 'severity' };
}

export function planAdvocateCalls(findings, budget) {
  const calls = [];
  const skipped = [];
  (Array.isArray(findings) ? findings : []).forEach((finding, index) => {
    const id = finding?.id || `finding-${index + 1}`;
    const decision = advocateDecision(finding, budget, calls.length);
    if (!decision.allow) {
      skipped.push({ id, reason: decision.reason });
      return;
    }
    calls.push({ ...finding, id });
  });
  return { calls, skipped, advocateCalls: calls.length };
}

export function readBudgetFile(runDir) {
  if (!runDir) return null;
  const file = path.join(runDir, BUDGET_FILE);
  if (!fs.existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`invalid budget file at ${file}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`invalid budget file at ${file}`);
  }
  return parsed;
}

export function writeBudgetFile(runDir, record) {
  fs.mkdirSync(runDir, { recursive: true });
  const file = path.join(runDir, BUDGET_FILE);
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}

export function applyRunBudget(config, args, slots, { runDir, startedAt = new Date() } = {}) {
  const flags = budgetFlagsFromArgs(Array.isArray(args) ? args : []);
  const existing = runDir ? readBudgetFile(runDir) : null;
  const configured = config?.budget?.preset ? config.budget : normalizeBudget(config?.budget);
  let budget;
  if (flags.present) {
    const preset = flags.preset || configured.preset || 'deep';
    budget = resolveBudget({ preset, ...(configured.overrides || {}) }, flags);
  } else if (existing?.preset) {
    budget = resolveBudget(existing);
  } else {
    budget = resolveBudget({ preset: configured.preset || 'deep', ...(configured.overrides || {}) });
  }
  const selected = selectSlots(slots, budget);
  const started = startedAt instanceof Date ? startedAt : new Date(startedAt);
  if (Number.isNaN(started.getTime())) throw new Error('budget startedAt is not a valid time');
  const deadlineAt = new Date(started.getTime() + budget.wallClockMs);
  const record = {
    ...publicBudget(budget),
    statedWallClockMs: statedWallClockMs(budget.preset),
    startedAt: started.toISOString(),
    deadlineAt: deadlineAt.toISOString(),
    slots: selected.kept.map((slot) => slot?.id ?? null),
    droppedSlots: selected.dropped.map((slot) => slot?.id ?? null),
  };
  if (runDir) writeBudgetFile(runDir, record);
  return {
    budget,
    record,
    slots: selected.kept,
    dropped: selected.dropped,
    startedAt: started,
    deadlineAt,
  };
}

export function driverBudgetArgs(budget, { deadline } = {}) {
  const args = [];
  if (budget?.screenshotsPerSlot != null) {
    args.push('--max-shots', String(budget.screenshotsPerSlot));
  }
  if (deadline) {
    const value = deadline instanceof Date ? deadline.toISOString() : String(deadline);
    args.push('--deadline', value);
  }
  return args;
}

export class RunBudget {
  constructor(budget, { startedAt = Date.now(), now = Date.now } = {}) {
    this.budget = budget;
    this.startedAtMs = startedAt instanceof Date ? startedAt.getTime() : Number(startedAt);
    this.now = now;
    this.screenshotsBySlot = new Map();
    this.subagents = [];
    this.advocateCalls = [];
    this.stoppedReason = null;
  }

  elapsedMs() {
    return this.now() - this.startedAtMs;
  }

  screenshotCount() {
    let total = 0;
    for (const count of this.screenshotsBySlot.values()) total += count;
    return total;
  }

  snapshot() {
    return {
      screenshotCount: this.screenshotCount(),
      screenshotsBySlot: Object.fromEntries(this.screenshotsBySlot),
      subagentCount: this.subagents.length,
      advocateCalls: this.advocateCalls.length,
    };
  }

  fail(cap, message) {
    this.stoppedReason = cap;
    throw new BudgetExceededError(cap, message, this.snapshot());
  }

  assertOpen(action) {
    if (this.elapsedMs() > this.budget.wallClockMs) {
      this.fail('wall-clock', `wall-clock limit of ${this.budget.wallClockMs}ms reached during ${action}`);
    }
  }

  claimSubagent(id) {
    this.assertOpen('subagent');
    if (this.subagents.length >= this.budget.maxSubagents) {
      this.fail('subagents', `subagent cap of ${this.budget.maxSubagents} is already used`);
    }
    this.subagents.push(id);
  }

  claimScreenshot(slotId) {
    this.assertOpen('screenshot');
    const used = this.screenshotsBySlot.get(slotId) || 0;
    if (used >= this.budget.screenshotsPerSlot) {
      this.fail('screenshots', `screenshot cap of ${this.budget.screenshotsPerSlot} for slot "${slotId}" is already used`);
    }
    this.screenshotsBySlot.set(slotId, used + 1);
  }

  claimAdvocate(finding) {
    this.assertOpen('advocate');
    const decision = advocateDecision(finding, this.budget, this.advocateCalls.length);
    if (!decision.allow) {
      const cap = decision.reason === 'advocate-cap' ? 'advocate-calls' : 'advocate-severity';
      const message = decision.reason === 'advocate-cap'
        ? `advocate call cap of ${this.budget.maxAdvocateCalls} is already used`
        : `finding ${finding?.id || '(no id)'} is below advocate severity ${this.budget.advocateMinSeverity}`;
      this.fail(cap, message);
    }
    this.advocateCalls.push(finding?.id ?? null);
    return decision;
  }

  summary({ findingCount = 0 } = {}) {
    const durationMs = this.elapsedMs();
    const withinWallClock = durationMs <= this.budget.wallClockMs;
    const withinShots = [...this.screenshotsBySlot.values()].every((count) => count <= this.budget.screenshotsPerSlot);
    const capsRespected = withinWallClock
      && this.subagents.length <= this.budget.maxSubagents
      && withinShots
      && this.advocateCalls.length <= this.budget.maxAdvocateCalls;
    return {
      preset: this.budget.preset,
      durationMs,
      screenshotCount: this.screenshotCount(),
      findingCount,
      subagentCount: this.subagents.length,
      advocateCalls: this.advocateCalls.length,
      wallClockMs: this.budget.wallClockMs,
      statedWallClockMs: statedWallClockMs(this.budget.preset),
      withinWallClock,
      withinStatedLimit: durationMs <= statedWallClockMs(this.budget.preset),
      capsRespected,
      stoppedReason: this.stoppedReason,
      source: 'budgeted-pass',
    };
  }
}

/**
 * Walk the slots and findings a pass is allowed to touch.
 * `tickMs` advances the injected clock before each claim so a test can prove
 * the quick preset finishes inside its stated wall clock, and that a slower
 * clock stops at the limit instead of crossing a cap.
 */
export function runAllowedPass({ budget, slots, findings = [], startedAt = 0, tickMs = 0, now } = {}) {
  let clock = startedAt instanceof Date ? startedAt.getTime() : Number(startedAt);
  const readNow = now || (() => clock);
  const run = new RunBudget(budget, { startedAt: clock, now: readNow });
  const selected = selectSlots(slots, budget);
  const advance = () => {
    if (tickMs) clock += tickMs;
  };
  for (const slot of selected.kept) {
    advance();
    run.claimSubagent(slot.id);
    for (let i = 0; i < budget.screenshotsPerSlot; i += 1) {
      advance();
      run.claimScreenshot(slot.id);
    }
  }
  const advocate = planAdvocateCalls(findings, budget);
  for (const finding of advocate.calls) {
    advance();
    run.claimAdvocate(finding);
  }
  return {
    selected,
    advocate,
    summary: run.summary({ findingCount: findings.length }),
    run,
  };
}

export function assertScreenshotAllowed({ shotsDir, maxShots, deadline, now = Date.now() } = {}) {
  if (deadline) {
    const deadlineMs = typeof deadline === 'number' ? deadline : Date.parse(deadline);
    if (Number.isFinite(deadlineMs) && now > deadlineMs) {
      throw new BudgetExceededError(
        'wall-clock',
        `wall-clock limit reached (deadline ${new Date(deadlineMs).toISOString()})`,
      );
    }
  }
  if (maxShots == null || maxShots === '') return { screenshotCount: null };
  const limit = Number(maxShots);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`screenshotsPerSlot must be a positive integer (got ${maxShots})`);
  }
  let existing = 0;
  if (shotsDir && fs.existsSync(shotsDir)) {
    existing = fs.readdirSync(shotsDir).filter((name) => name.endsWith('.png')).length;
  }
  if (existing >= limit) {
    throw new BudgetExceededError(
      'screenshots',
      `screenshot cap of ${limit} for this slot is already used`,
    );
  }
  return { screenshotCount: existing };
}

export function countScreenshotsBySlot(runDir) {
  const root = path.join(runDir, 'shots');
  const counts = {};
  if (!fs.existsSync(root)) return counts;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    counts[entry.name] = fs.readdirSync(dir).filter((name) => name.endsWith('.png')).length;
  }
  return counts;
}

export function countScreenshots(runDir) {
  return Object.values(countScreenshotsBySlot(runDir)).reduce((sum, count) => sum + count, 0);
}

export function readFindingsFile(file) {
  if (!file) return [];
  if (!fs.existsSync(file)) throw new Error(`findings file not found at ${file}`);
  const lines = fs.readFileSync(file, 'utf8').split(/\n/);
  const findings = [];
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('not an object');
      }
      findings.push(parsed);
    } catch {
      throw new Error(`invalid JSON on ${file}:${index + 1}`);
    }
  });
  return findings;
}

export function countFindings(runDir) {
  const file = path.join(runDir, 'findings.jsonl');
  if (!fs.existsSync(file)) return 0;
  return readFindingsFile(file).length;
}

function readAdvocateQueue(runDir) {
  const file = path.join(runDir, ADVOCATE_QUEUE_FILE);
  if (!fs.existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`invalid advocate queue at ${file}`);
  }
  return parsed;
}

export function summarizeRunFolder(runDir, { now = new Date() } = {}) {
  const record = readBudgetFile(runDir);
  if (!record) throw new Error(`no ${BUDGET_FILE} in ${runDir}`);
  const budget = resolveBudget(record);
  const started = Date.parse(record.startedAt);
  const durationMs = Number.isFinite(started) ? now.getTime() - started : null;
  const screenshotsBySlot = countScreenshotsBySlot(runDir);
  const screenshotCount = Object.values(screenshotsBySlot).reduce((sum, count) => sum + count, 0);
  const findingCount = countFindings(runDir);
  const queue = readAdvocateQueue(runDir);
  const advocateCalls = Array.isArray(queue?.calls) ? queue.calls.length : 0;
  const withinWallClock = durationMs != null && durationMs <= budget.wallClockMs;
  const withinShots = Object.values(screenshotsBySlot).every((count) => count <= budget.screenshotsPerSlot);
  const subagentCount = Array.isArray(record.slots) ? record.slots.length : 0;
  return {
    preset: budget.preset,
    durationMs,
    screenshotCount,
    findingCount,
    subagentCount,
    advocateCalls,
    wallClockMs: budget.wallClockMs,
    statedWallClockMs: statedWallClockMs(budget.preset),
    screenshotsPerSlot: budget.screenshotsPerSlot,
    maxSubagents: budget.maxSubagents,
    advocateMinSeverity: budget.advocateMinSeverity,
    maxAdvocateCalls: budget.maxAdvocateCalls,
    screenshotsBySlot,
    withinWallClock,
    withinStatedLimit: durationMs != null && durationMs <= statedWallClockMs(budget.preset),
    capsRespected: withinWallClock
      && withinShots
      && subagentCount <= budget.maxSubagents
      && advocateCalls <= budget.maxAdvocateCalls,
    stoppedReason: null,
    source: 'run-folder',
  };
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

function parseBudgetCommand(args) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json' || arg === '--quick' || arg === '--deep' || arg === '--help' || arg === '-h') {
      flags[arg] = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      const key = arg.slice(2);
      if (flags[key] !== undefined) throw new Error(`duplicate ${arg}`);
      flags[key] = value;
      i += 1;
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, flags };
}

async function loadProject(flags) {
  const { DEFAULT_CONFIG_FILE, loadConfig, resolveSlots } = await import('./config.mjs');
  const dir = path.resolve(flags.dir || process.cwd());
  const configPath = flags.config ? path.resolve(dir, flags.config) : path.join(dir, DEFAULT_CONFIG_FILE);
  const config = await loadConfig(configPath);
  const slots = await resolveSlots(config);
  return { config, slots, configPath, dir };
}

function printJson(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  return false;
}

function formatSummaryLines(summary) {
  return [
    `preset: ${summary.preset}`,
    `durationMs: ${summary.durationMs}`,
    `screenshotCount: ${summary.screenshotCount}`,
    `findingCount: ${summary.findingCount}`,
    `subagentCount: ${summary.subagentCount}`,
    `advocateCalls: ${summary.advocateCalls}`,
    `wallClockMs: ${summary.wallClockMs}`,
    `statedWallClockMs: ${summary.statedWallClockMs}`,
    `within wall clock: ${summary.withinWallClock ? 'yes' : 'no'}`,
    `caps respected: ${summary.capsRespected ? 'yes' : 'no'}`,
  ];
}

export async function cmdBudget(args = []) {
  const [sub = 'show', ...rest] = args;
  if (sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(BUDGET_HELP);
    return;
  }
  const parsed = parseBudgetCommand(rest);
  if (parsed.flags['--help'] || parsed.flags['-h']) {
    console.log(BUDGET_HELP);
    return;
  }
  budgetFlagsFromArgs(rest);
  const asJson = Boolean(parsed.flags['--json']);

  if (sub === 'show') {
    const project = await loadProject(parsed.flags);
    const budget = applyRunBudget(project.config, rest, project.slots).budget;
    const body = {
      ...publicBudget(budget),
      statedWallClockMs: statedWallClockMs(budget.preset),
    };
    if (printJson(body, asJson) === false) {
      console.log(['[autoqa] budget', ...formatBudgetShow(body)].join('\n'));
    }
    return body;
  }

  if (sub === 'plan') {
    const project = await loadProject(parsed.flags);
    const runDir = parsed.flags['run-dir']
      ? path.resolve(parsed.flags['run-dir'])
      : path.join(project.config.workDir, 'budget-plan');
    fs.mkdirSync(runDir, { recursive: true });
    const findingsPath = parsed.flags.findings
      ? path.resolve(parsed.flags.findings)
      : path.join(runDir, 'findings.jsonl');
    const findings = fs.existsSync(findingsPath) ? readFindingsFile(findingsPath) : [];
    const applied = applyRunBudget(project.config, rest, project.slots, { runDir });
    const pass = runAllowedPass({
      budget: applied.budget,
      slots: project.slots,
      findings,
      startedAt: applied.startedAt,
      now: () => Date.now(),
      tickMs: 0,
    });
    const advocate = {
      calls: pass.advocate.calls,
      skipped: pass.advocate.skipped,
      advocateCalls: pass.advocate.advocateCalls,
    };
    writeJson(path.join(runDir, ADVOCATE_QUEUE_FILE), advocate);
    const summary = pass.summary;
    writeJson(path.join(runDir, SUMMARY_FILE), summary);
    const body = {
      runDir,
      budget: applied.record,
      slots: pass.selected.kept.map((slot) => slot.id),
      droppedSlots: pass.selected.dropped.map((slot) => slot.id),
      advocate,
      summary,
    };
    if (printJson(body, asJson) === false) {
      const lines = [
        `[autoqa] budget preset: ${summary.preset}`,
        `[autoqa] stated wall-clock limit: ${summary.statedWallClockMs}ms`,
        `[autoqa] subagents: ${summary.subagentCount} (dropped: ${body.droppedSlots.join(', ') || 'none'})`,
        `[autoqa] screenshots budgeted: ${summary.screenshotCount}`,
        `[autoqa] findings: ${summary.findingCount}`,
        `[autoqa] advocate calls: ${summary.advocateCalls} (cap ${applied.budget.maxAdvocateCalls}, >= ${applied.budget.advocateMinSeverity})`,
        `[autoqa] durationMs: ${summary.durationMs}`,
        `[autoqa] within wall clock: ${summary.withinWallClock ? 'yes' : 'no'}`,
      ];
      console.log(lines.join('\n'));
    }
    if (!summary.withinWallClock || !summary.withinStatedLimit) {
      throw new BudgetExceededError(
        'wall-clock',
        `budgeted pass took ${summary.durationMs}ms, past the ${summary.wallClockMs}ms wall clock`,
      );
    }
    return body;
  }

  if (sub === 'summary') {
    const runDir = parsed.flags['run-dir'] ? path.resolve(parsed.flags['run-dir']) : '';
    if (!runDir) throw new Error('budget summary requires --run-dir');
    const summary = summarizeRunFolder(runDir);
    writeJson(path.join(runDir, SUMMARY_FILE), summary);
    if (printJson(summary, asJson) === false) {
      console.log(['[autoqa] run summary', ...formatSummaryLines(summary)].join('\n'));
    }
    return summary;
  }

  throw new Error(`unknown budget command "${sub}". Try: autoqa budget --help`);
}

function formatBudgetShow(budget) {
  return [
    `preset: ${budget.preset}`,
    `maxSubagents: ${budget.maxSubagents}`,
    `screenshotsPerSlot: ${budget.screenshotsPerSlot}`,
    `wallClockMs: ${budget.wallClockMs}`,
    `statedWallClockMs: ${budget.statedWallClockMs}`,
    `advocateMinSeverity: ${budget.advocateMinSeverity}`,
    `maxAdvocateCalls: ${budget.maxAdvocateCalls}`,
  ];
}
