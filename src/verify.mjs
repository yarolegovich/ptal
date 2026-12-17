/**
 * Screenshot correctness step.
 *
 * Walks each scenario's screenshots in step order and checks the expected
 * state: visible content, data another user should see, and error states.
 * A write the step says the screen reflects is compared with the JSON body
 * recorded on that screenshot. Mismatches are appended as candidate findings.
 * This step does not adjudicate and does not write the decision ledger.
 */

import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_CONFIG_FILE, loadConfig } from './config.mjs';
import { appendFinding, fingerprintKey, prepareCandidate, readFindings } from './findings.mjs';

const SLOT_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const FIELD_PATH = /^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*$/;
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const SCENARIO_KEYS = ['id', 'steps'];
const STEP_KEYS = ['id', 'slot', 'shot', 'expect'];
const EXPECT_KEYS = ['content', 'absent', 'errors', 'reflects', 'fromOtherUser'];
const REFLECT_KEYS = ['request', 'field', 'visiblePattern'];
const REQUEST_KEYS = ['method', 'path', 'status'];
const OTHER_USER_KEYS = ['actor', 'sourceShot', 'content'];
const ERROR_KEYS = ['includes', 'absent'];

const RAW_ERRORS = [
  { pattern: /JSON parse crash/i, severity: 'P0', label: 'JSON parse crash' },
  { pattern: /\bTypeError\b/, severity: 'P0', label: 'TypeError' },
  { pattern: /\bSyntaxError\b/, severity: 'P0', label: 'SyntaxError' },
  { pattern: /\bunhandled\b/i, severity: 'P0', label: 'unhandled error' },
  { pattern: /\bNaN\b/, severity: 'P1', label: 'NaN' },
  { pattern: /\bundefined\b/, severity: 'P1', label: 'undefined' },
];

export const VERIFY_HELP = `ptal verify — check each screenshot against the scenario's expected state

Usage:
  ptal verify [--run-dir <dir>] [--scenarios <file>] [--json]
                [--config <path>] [--dir <path>]

Reads <runDir>/scenarios.md (or --scenarios) and walks each scenario's
screenshots in step order. Checks content, data another user should see,
and error states. When a step reflects a write, the screenshot's recorded
JSON body is compared with the visible value.

Mismatches are appended to <runDir>/findings.jsonl as candidates
(status "candidate", decision_ref null, advocate null). A matching step
adds nothing. This command does not write .ptal/decisions.jsonl and does
not accept, reject, or defer.

Expected states live in \`\`\`ptal-scenario fences. See
skills/ptal-verify/SKILL.md.
`;

function fail(message) {
  throw new Error(message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unknownKeys(input, allowed) {
  return Object.keys(input).filter((key) => !allowed.includes(key)).sort();
}

function oneLine(value, max = 120) {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max) : text;
}

function quote(value) {
  return JSON.stringify(oneLine(value));
}

function place(scenarioId, stepId) {
  const scenario = scenarioId ? String(scenarioId) : '(unnamed)';
  if (!stepId) return `scenario ${scenario}`;
  return `scenario ${scenario} step ${stepId}`;
}

function shortText(value, label, where, max = 160) {
  if (typeof value !== 'string') fail(`${where}: ${label} must be a non-empty string`);
  const trimmed = value.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) fail(`${where}: ${label} must be a single non-empty line`);
  if (trimmed.length > max) fail(`${where}: ${label} must be at most ${max} characters`);
  return trimmed;
}

function stringList(value, label, where, { max = 20 } = {}) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`${where}: ${label} must be an array of strings`);
  if (value.length > max) fail(`${where}: ${label} has more than ${max} entries`);
  return value.map((item, index) => shortText(item, `${label}[${index}]`, where, 200));
}

function hasCapturingGroup(pattern) {
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i];
    if (char === '\\') {
      i += 2;
      continue;
    }
    if (char === '[') {
      i += 1;
      if (pattern[i] === '^') i += 1;
      while (i < pattern.length && pattern[i] !== ']') {
        if (pattern[i] === '\\') i += 2;
        else i += 1;
      }
      i += 1;
      continue;
    }
    if (char === '(' && pattern[i + 1] !== '?') return true;
    i += 1;
  }
  return false;
}

function normalizeReflect(input, where) {
  if (!isPlainObject(input)) fail(`${where}: reflects entries must be objects`);
  const extra = unknownKeys(input, REFLECT_KEYS);
  if (extra.length) fail(`${where}: unknown reflects field ${extra[0]}`);
  if (!isPlainObject(input.request)) fail(`${where}: reflects.request must be an object`);
  const requestExtra = unknownKeys(input.request, REQUEST_KEYS);
  if (requestExtra.length) fail(`${where}: unknown reflects.request field ${requestExtra[0]}`);
  const method = String(input.request.method || '').toUpperCase();
  if (!METHODS.includes(method)) fail(`${where}: reflects.request.method must be ${METHODS.join(', ')}`);
  const requestPath = shortText(input.request.path, 'reflects.request.path', where, 200);
  if (!requestPath.startsWith('/')) fail(`${where}: reflects.request.path must start with /`);
  const status = input.request.status;
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    fail(`${where}: reflects.request.status must be an integer HTTP status`);
  }
  const field = shortText(input.field, 'reflects.field', where, 80);
  if (!FIELD_PATH.test(field)) fail(`${where}: reflects.field must be a path such as count`);
  const visiblePattern = shortText(input.visiblePattern, 'reflects.visiblePattern', where, 200);
  if (!hasCapturingGroup(visiblePattern)) {
    fail(`${where}: reflects.visiblePattern must capture the shown value in group 1`);
  }
  try {
    const flags = new RegExp(visiblePattern).flags;
    if (flags.includes('g') || flags.includes('y')) {
      fail(`${where}: reflects.visiblePattern must not use the g or y flag`);
    }
  } catch (err) {
    fail(`${where}: reflects.visiblePattern is not a regular expression (${err.message})`);
  }
  return {
    request: { method, path: requestPath, status },
    field,
    visiblePattern,
  };
}

function normalizeErrors(input, where) {
  if (input === undefined) return null;
  if (input === 'none') return 'none';
  if (!isPlainObject(input)) fail(`${where}: errors must be "none" or { includes, absent }`);
  const extra = unknownKeys(input, ERROR_KEYS);
  if (extra.length) fail(`${where}: unknown errors field ${extra[0]}`);
  const includes = stringList(input.includes, 'errors.includes', where);
  const absent = stringList(input.absent, 'errors.absent', where);
  if (includes.length + absent.length === 0) fail(`${where}: errors needs includes or absent`);
  return { includes, absent };
}

function normalizeOtherUser(input, slot, where) {
  if (input === undefined) return null;
  if (!isPlainObject(input)) fail(`${where}: fromOtherUser must be an object`);
  const extra = unknownKeys(input, OTHER_USER_KEYS);
  if (extra.length) fail(`${where}: unknown fromOtherUser field ${extra[0]}`);
  const actor = shortText(input.actor, 'fromOtherUser.actor', where, 80);
  if (!SLOT_ID.test(actor)) fail(`${where}: fromOtherUser.actor must be a slot id such as user-a`);
  if (actor === slot) fail(`${where}: fromOtherUser.actor must be a different slot`);
  let sourceShot = null;
  if (input.sourceShot !== undefined) sourceShot = shotBase(input.sourceShot, where);
  const content = stringList(input.content, 'fromOtherUser.content', where);
  if (content.length === 0) fail(`${where}: fromOtherUser.content needs at least one string`);
  return { actor, sourceShot, content };
}

function normalizeExpect(input, slot, where) {
  if (!isPlainObject(input)) fail(`${where}: expect must be an object`);
  const extra = unknownKeys(input, EXPECT_KEYS);
  if (extra.length) fail(`${where}: unknown expect field ${extra[0]}`);
  const content = stringList(input.content, 'content', where);
  const absent = stringList(input.absent, 'absent', where);
  const errors = normalizeErrors(input.errors, where);
  let reflects = [];
  if (input.reflects !== undefined) {
    const list = Array.isArray(input.reflects) ? input.reflects : [input.reflects];
    if (list.length === 0) fail(`${where}: reflects needs at least one comparison`);
    if (list.length > 10) fail(`${where}: reflects has more than 10 comparisons`);
    reflects = list.map((entry, index) => normalizeReflect(entry, `${where} reflects[${index}]`));
  }
  const fromOtherUser = normalizeOtherUser(input.fromOtherUser, slot, where);
  if (content.length + absent.length + reflects.length === 0 && !errors && !fromOtherUser) {
    fail(`${where}: expect needs content, absent, errors, reflects, or fromOtherUser`);
  }
  return { content, absent, errors, reflects, fromOtherUser };
}

function normalizeStep(input, scenarioId, index) {
  const where = place(scenarioId, input?.id || index + 1);
  if (!isPlainObject(input)) fail(`${where}: step must be an object`);
  const extra = unknownKeys(input, STEP_KEYS);
  if (extra.length) fail(`${where}: unknown step field ${extra[0]}`);
  const id = shortText(input.id, 'id', where);
  const named = place(scenarioId, id);
  const slot = shortText(input.slot, 'slot', named, 80);
  if (!SLOT_ID.test(slot)) fail(`${named}: slot must be a slot id such as user-primary`);
  const shot = shotBase(input.shot, named);
  const expect = normalizeExpect(input.expect, slot, named);
  return { id, slot, shot, expect };
}

function normalizeScenario(input, index) {
  if (!isPlainObject(input)) fail(`scenario ${index + 1} must be an object`);
  const extra = unknownKeys(input, SCENARIO_KEYS);
  if (extra.length) fail(`scenario ${input.id || index + 1}: unknown field ${extra[0]}`);
  const id = shortText(input.id, 'id', `scenario ${index + 1}`);
  if (!Array.isArray(input.steps) || input.steps.length === 0) fail(`scenario ${id}: steps must be a non-empty array`);
  if (input.steps.length > 40) fail(`scenario ${id}: more than 40 steps`);
  const steps = input.steps.map((step, stepIndex) => normalizeStep(step, id, stepIndex));
  const seen = new Set();
  for (const step of steps) {
    if (seen.has(step.id)) fail(`scenario ${id}: duplicate step ${step.id}`);
    seen.add(step.id);
  }
  return { id, steps };
}

export function normalizeScenarios(list) {
  if (!Array.isArray(list)) fail('scenarios must be an array');
  if (list.length === 0) fail('scenarios must include at least one scenario');
  if (list.length > 40) fail('more than 40 scenarios');
  const scenarios = list.map((scenario, index) => normalizeScenario(scenario, index));
  const seen = new Set();
  for (const scenario of scenarios) {
    if (seen.has(scenario.id)) fail(`duplicate scenario ${scenario.id}`);
    seen.add(scenario.id);
  }
  return scenarios;
}

export function scenariosFromMarkdown(text) {
  const blocks = [];
  // Accept legacy ```autoqa-scenario fences from pre-rename scenario files.
  const fence = /```(?:ptal|autoqa)-scenario[^\n]*\n([\s\S]*?)```/g;
  for (const match of String(text).matchAll(fence)) blocks.push(match[1]);
  if (blocks.length === 0) {
    fail('scenarios.md has no ptal-scenario block. Each scenario needs its expected state in a ptal-scenario fence.');
  }
  const raw = [];
  for (const block of blocks) {
    try {
      raw.push(JSON.parse(block));
    } catch (err) {
      fail(`ptal-scenario block is not JSON (${err.message})`);
    }
  }
  return normalizeScenarios(raw);
}

export function scenariosFromJson(text) {
  let value;
  try {
    value = JSON.parse(String(text));
  } catch (err) {
    fail(`scenarios JSON is not valid (${err.message})`);
  }
  const list = Array.isArray(value) ? value : value?.scenarios;
  if (!Array.isArray(list)) fail('scenarios JSON must be an array or { "scenarios": [] }');
  return normalizeScenarios(list);
}

function shotBase(name, where) {
  const base = String(name ?? '').trim().replace(/\.png$/i, '');
  if (!SHOT_NAME.test(base)) fail(`${where}: shot must be a file name such as 02-after-add`);
  return base;
}

function loadShot(runDir, slot, shotName, where) {
  const base = shotBase(shotName, where);
  const rel = `shots/${slot}/${base}.png`;
  const png = path.join(runDir, 'shots', slot, `${base}.png`);
  const metaPath = path.join(runDir, 'shots', slot, `${base}.meta.json`);
  if (!fs.existsSync(png)) fail(`${where}: missing screenshot ${rel}`);
  if (!fs.existsSync(metaPath)) fail(`${where}: missing sidecar shots/${slot}/${base}.meta.json`);
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch (err) {
    fail(`${where}: sidecar shots/${slot}/${base}.meta.json is not JSON (${err.message})`);
  }
  if (!isPlainObject(meta)) fail(`${where}: sidecar shots/${slot}/${base}.meta.json must be an object`);
  if (meta.slot != null && String(meta.slot) !== '' && meta.slot !== slot) {
    fail(`${where}: sidecar slot is ${meta.slot}, expected ${slot}`);
  }
  return { base, rel, meta };
}

function loadScenario(runDir, scenario) {
  const steps = scenario.steps.map((step) => {
    const where = place(scenario.id, step.id);
    const shot = loadShot(runDir, step.slot, step.shot, where);
    let source = null;
    if (step.expect.fromOtherUser?.sourceShot) {
      source = loadShot(runDir, step.expect.fromOtherUser.actor, step.expect.fromOtherUser.sourceShot, where);
    }
    return { ...step, shot, source };
  });
  return { ...scenario, steps };
}

function assertChronological(scenario) {
  for (let i = 1; i < scenario.steps.length; i += 1) {
    const previous = Date.parse(scenario.steps[i - 1].shot.meta.ts || '');
    const current = Date.parse(scenario.steps[i].shot.meta.ts || '');
    if (!Number.isFinite(previous) || !Number.isFinite(current) || current >= previous) continue;
    fail(
      `${place(scenario.id, scenario.steps[i].id)}: screenshot ${scenario.steps[i].shot.base} is earlier than ${scenario.steps[i - 1].shot.base}. Check screenshots in scenario order.`,
    );
  }
}

function screenOf(meta) {
  const route = typeof meta.route === 'string' ? meta.route.trim() : '';
  if (route.startsWith('/') && !/\s/.test(route) && route.length <= 200) return route;
  if (route) {
    try {
      const pathname = new URL(route, 'http://127.0.0.1').pathname;
      if (pathname.startsWith('/') && pathname.length <= 200) return pathname;
    } catch {
      // Fall through to the root screen.
    }
  }
  return '/';
}

function visibleOf(meta) {
  return typeof meta.visibleText === 'string' ? meta.visibleText : '';
}

function networkOf(meta) {
  return Array.isArray(meta.recentNetwork) ? meta.recentNetwork : [];
}

function includesText(visible, needle) {
  if (visible.includes(needle)) return true;
  return visible.replace(/\s+/g, ' ').includes(needle.replace(/\s+/g, ' ').trim());
}

function requestPath(url) {
  try {
    return new URL(String(url), 'http://127.0.0.1').pathname;
  } catch {
    return '';
  }
}

function findRequest(entries, request) {
  let found = null;
  for (const entry of entries) {
    if (String(entry?.method || '').toUpperCase() !== request.method) continue;
    if (requestPath(entry?.url) !== request.path) continue;
    if (Number(entry?.status) !== request.status) continue;
    found = entry;
  }
  return found;
}

function readField(json, field) {
  let current = json;
  for (const part of field.split('.')) {
    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

function netlogIds(entry) {
  const id = Number(entry?.id);
  if (!Number.isInteger(id) || id < 1) return [];
  return [`#${id}`];
}

function claimLine(step, text) {
  const line = `${step.id}: ${text}`.replace(/\s+/g, ' ').trim();
  return line.length > 240 ? line.slice(0, 240) : line;
}

function draftFinding(step, scenario, spec) {
  return {
    slot: step.slot,
    scenario: scenario.id,
    step: step.id,
    category: 'correctness',
    severity: spec.severity,
    observed: spec.observed,
    expected: spec.expected,
    why_it_matters: spec.why,
    suggested_fix: spec.fix,
    risk: spec.risk,
    evidence: {
      screenshots: spec.screenshots,
      netlog_ids: spec.netlogIds || [],
      log_refs: [],
    },
    fingerprint: {
      kind: 'correctness',
      screen: spec.screen,
      component: spec.component,
      lens: spec.lens,
      claim: claimLine(step, spec.claim),
      direction: spec.direction,
    },
    status: 'candidate',
    decision_ref: null,
    advocate: null,
  };
}

function checkContent(step, scenario, visible, screen) {
  const missing = step.expect.content.filter((needle) => !includesText(visible, needle));
  if (missing.length === 0) return [];
  return [draftFinding(step, scenario, {
    severity: 'P1',
    observed: `The screenshot is missing ${missing.map(quote).join(' and ')}.`,
    expected: `This step shows ${step.expect.content.map(quote).join(' and ')}.`,
    why: 'The scenario named this content as what the user should see on this step.',
    fix: 'Render the expected content for this step.',
    risk: 'Changing the copy can hide a state a later step uses as its signal.',
    screenshots: [step.shot.rel],
    screen,
    component: 'visible-text',
    lens: 'content',
    claim: `missing ${missing.map((needle) => oneLine(needle, 60)).join(', ')}`,
    direction: 'show-expected-content',
  })];
}

function checkAbsent(step, scenario, visible, screen) {
  const present = step.expect.absent.filter((needle) => includesText(visible, needle));
  if (present.length === 0) return [];
  return [draftFinding(step, scenario, {
    severity: 'P2',
    observed: `The screenshot includes ${present.map(quote).join(' and ')}.`,
    expected: `This step does not show ${present.map(quote).join(' and ')}.`,
    why: 'The scenario said this text should not be on the screen.',
    fix: 'Remove the unexpected text from this step.',
    risk: 'Hiding the text can also hide a state the user still needs.',
    screenshots: [step.shot.rel],
    screen,
    component: 'visible-text',
    lens: 'content',
    claim: `unexpected ${present.map((needle) => oneLine(needle, 60)).join(', ')}`,
    direction: 'hide-unexpected-content',
  })];
}

function checkErrors(step, scenario, visible, screen) {
  const errors = step.expect.errors;
  if (!errors) return [];
  if (errors === 'none') {
    const hits = RAW_ERRORS.filter((item) => item.pattern.test(visible));
    if (hits.length === 0) return [];
    const labels = hits.map((item) => item.label);
    return [draftFinding(step, scenario, {
      severity: hits.some((item) => item.severity === 'P0') ? 'P0' : 'P1',
      observed: `The screenshot shows ${labels.join(', ')}.`,
      expected: 'This step expects no raw error state.',
      why: 'A raw parser or runtime error is a broken state, not the message the user should get.',
      fix: 'Handle the failure and show the expected error state instead of a raw error.',
      risk: 'Swallowing the error can hide a real failure if that text is the only signal.',
      screenshots: [step.shot.rel],
      screen,
      component: 'error-state',
      lens: 'error-state',
      claim: `unexpected ${labels.join(', ')}`,
      direction: 'hide-raw-error',
    })];
  }
  const findings = [];
  const missing = errors.includes.filter((needle) => !includesText(visible, needle));
  if (missing.length > 0) {
    findings.push(draftFinding(step, scenario, {
      severity: 'P1',
      observed: `The screenshot does not include ${missing.map(quote).join(' and ')}.`,
      expected: `This step shows the error ${missing.map(quote).join(' and ')}.`,
      why: 'The scenario expected this error state so the user can tell what failed.',
      fix: 'Show the expected error state for this step.',
      risk: 'A more specific error can mention a detail the user should not see.',
      screenshots: [step.shot.rel],
      screen,
      component: 'error-state',
      lens: 'error-state',
      claim: `missing error ${missing.map((needle) => oneLine(needle, 60)).join(', ')}`,
      direction: 'show-expected-error',
    }));
  }
  const present = errors.absent.filter((needle) => includesText(visible, needle));
  if (present.length > 0) {
    findings.push(draftFinding(step, scenario, {
      severity: 'P1',
      observed: `The screenshot includes ${present.map(quote).join(' and ')}.`,
      expected: `This step does not show ${present.map(quote).join(' and ')}.`,
      why: 'The scenario said this error text should not remain on the screen.',
      fix: 'Clear that error state before this step.',
      risk: 'Clearing it can hide a failure the user has not recovered from.',
      screenshots: [step.shot.rel],
      screen,
      component: 'error-state',
      lens: 'error-state',
      claim: `unexpected error ${present.map((needle) => oneLine(needle, 60)).join(', ')}`,
      direction: 'hide-unexpected-error',
    }));
  }
  return findings;
}

function checkReflect(step, scenario, visible, screen, rule) {
  const { request, field, visiblePattern } = rule;
  const entry = findRequest(networkOf(step.shot.meta), request);
  const what = `${request.method} ${request.path}`;
  const base = {
    screenshots: [step.shot.rel],
    netlogIds: netlogIds(entry),
    screen,
    component: field,
    lens: 'correctness',
  };
  if (!entry) {
    return draftFinding(step, scenario, {
      ...base,
      netlogIds: [],
      severity: 'P1',
      observed: `The screenshot's network has no ${what} response with status ${request.status}.`,
      expected: `This step records that write on the screenshot.`,
      why: 'Without the write on this screenshot, the visible state cannot be checked against the server.',
      fix: `Capture the screenshot after ${what} returns ${request.status}.`,
      risk: 'Waiting longer can hide a race where the screen updates only after a later request.',
      claim: `missing ${what} ${request.status}`,
      direction: 'show-response-value',
    });
  }
  const json = entry.json;
  if (!isPlainObject(json)) {
    return draftFinding(step, scenario, {
      ...base,
      severity: 'P1',
      observed: `${what} returned ${request.status} and the screenshot has no JSON body to read ${field} from.`,
      expected: `The ${what} response JSON includes ${field}.`,
      why: 'The screen can only be checked against the value the server returned.',
      fix: `Return ${field} as JSON from ${what}.`,
      risk: 'A larger response body can crowd out the field the screen is supposed to show.',
      claim: `${what} response has no ${field}`,
      direction: 'show-response-value',
    });
  }
  const value = readField(json, field);
  if (value == null || (typeof value === 'object')) {
    return draftFinding(step, scenario, {
      ...base,
      severity: 'P1',
      observed: `${what} returned JSON without a single ${field} value.`,
      expected: `The response includes ${field} as text or a number the screen can show.`,
      why: 'A missing response value leaves the screenshot with nothing to match.',
      fix: `Include ${field} in the ${what} JSON.`,
      risk: 'Adding the field can change a client that already treats its absence as zero.',
      claim: `${what} JSON has no ${field}`,
      direction: 'show-response-value',
    });
  }
  const match = new RegExp(visiblePattern).exec(visible);
  const shown = match ? match[1] : null;
  if (shown == null || String(shown).trim() === '') {
    return draftFinding(step, scenario, {
      ...base,
      severity: 'P1',
      observed: `${what} returned ${field} ${oneLine(value, 40)}, and the screenshot does not show it.`,
      expected: `The screenshot shows the ${field} from that response (${oneLine(value, 40)}).`,
      why: 'The user is looking at a screen that does not show the value the server just wrote.',
      fix: `Render ${field} from the ${what} response on this step.`,
      risk: 'Painting the response immediately can flash a value a following request replaces.',
      claim: `screenshot does not show ${field} from ${what}`,
      direction: 'show-response-value',
    });
  }
  if (String(shown).trim() === String(value).trim()) return null;
  const visibleLabel = match[0].replace(/\s+/g, ' ').trim();
  return draftFinding(step, scenario, {
    ...base,
    severity: 'P1',
    observed: `${what} returned ${field} ${oneLine(value, 40)}, and the screenshot still shows ${oneLine(visibleLabel, 80)}.`,
    expected: `The screenshot shows the ${field} from that write (${oneLine(value, 40)}).`,
    why: 'A stale value after a successful write tells the user the action did not stick.',
    fix: `Render ${field} from the ${what} response instead of a value captured before that write.`,
    risk: 'Showing the response value can stay wrong if a later request changes the same field before the next paint.',
    claim: `${field} stays ${oneLine(shown, 40)} after ${what} returned ${oneLine(value, 40)}`,
    direction: 'show-response-value',
  });
}

function checkOtherUser(step, scenario, visible, screen) {
  const other = step.expect.fromOtherUser;
  if (!other) return [];
  const missing = other.content.filter((needle) => !includesText(visible, needle));
  if (missing.length === 0) return [];
  const screenshots = [step.shot.rel];
  if (step.source) screenshots.push(step.source.rel);
  return [draftFinding(step, scenario, {
    severity: 'P1',
    observed: `The screenshot does not show ${missing.map(quote).join(' and ')} from ${other.actor}.`,
    expected: `${step.slot} sees that data from ${other.actor} on this step.`,
    why: 'The other person already took the action this step is supposed to show.',
    fix: `Load the data ${other.actor} wrote before rendering this screen.`,
    risk: 'Showing another user\'s data on the wrong account would leak it.',
    screenshots,
    screen,
    component: 'other-user',
    lens: 'cross-user',
    claim: `missing ${other.actor} data ${missing.map((needle) => oneLine(needle, 40)).join(', ')}`,
    direction: 'show-other-user-data',
  })];
}

function checkStep(scenario, step) {
  const visible = visibleOf(step.shot.meta);
  const screen = screenOf(step.shot.meta);
  return [
    ...checkContent(step, scenario, visible, screen),
    ...checkAbsent(step, scenario, visible, screen),
    ...checkErrors(step, scenario, visible, screen),
    ...step.expect.reflects.map((rule) => checkReflect(step, scenario, visible, screen, rule)).filter(Boolean),
    ...checkOtherUser(step, scenario, visible, screen),
  ];
}

function loadScenarios(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (file.endsWith('.json')) return scenariosFromJson(text);
  return scenariosFromMarkdown(text);
}

function nextId(used) {
  let n = 1;
  for (const id of used) {
    const match = /^F-(\d+)$/.exec(id);
    if (match) n = Math.max(n, Number(match[1]) + 1);
  }
  let id = `F-${String(n).padStart(4, '0')}`;
  while (used.has(id)) {
    n += 1;
    id = `F-${String(n).padStart(4, '0')}`;
  }
  used.add(id);
  return id;
}

/**
 * Check the run's scenarios and append new candidate findings.
 * A second call with the same screenshots appends nothing.
 */
export function verifyRun({ runDir, scenariosPath } = {}) {
  if (!runDir) fail('runDir is required');
  const dir = path.resolve(runDir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    fail(`run directory does not exist: ${dir}`);
  }
  const file = scenariosPath ? path.resolve(scenariosPath) : path.join(dir, 'scenarios.md');
  if (!fs.existsSync(file)) {
    fail(`no scenarios at ${file}. Pass --scenarios or write expected states into scenarios.md.`);
  }
  const scenarios = loadScenarios(file).map((scenario) => loadScenario(dir, scenario));
  for (const scenario of scenarios) assertChronological(scenario);
  const drafts = scenarios.flatMap((scenario) => scenario.steps.flatMap((step) => checkStep(scenario, step)));

  const existing = readFindings(dir);
  const seen = new Set(existing.map((finding) => fingerprintKey(finding.fingerprint)));
  const used = new Set(existing.map((finding) => finding.id));
  const fresh = [];
  for (const draft of drafts) {
    const key = fingerprintKey(draft.fingerprint);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(prepareCandidate({ ...draft, id: nextId(used) }));
  }
  for (const finding of fresh) appendFinding(dir, finding);

  return {
    runDir: dir,
    scenarios: scenarios.length,
    steps: scenarios.reduce((count, scenario) => count + scenario.steps.length, 0),
    findings: fresh,
  };
}

function parseArgs(args) {
  const flags = {};
  const positionals = [];
  const valueFlags = new Set(['run-dir', 'scenarios', 'config', 'dir']);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '--json') {
      flags.json = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (!valueFlags.has(key)) fail(`unknown flag --${key}`);
    if (flags[key] !== undefined) fail(`duplicate --${key}`);
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) fail(`--${key} requires a value`);
    flags[key] = next;
    i += 1;
  }
  return { flags, positionals };
}

function currentRunDir(workDir) {
  const link = path.join(workDir, 'current');
  if (!fs.existsSync(link)) return null;
  let stat;
  try {
    stat = fs.lstatSync(link);
  } catch {
    return null;
  }
  if (!stat.isSymbolicLink()) return null;
  try {
    return fs.realpathSync(link);
  } catch {
    return null;
  }
}

async function resolveRunDir(flags) {
  if (flags['run-dir']) return path.resolve(flags['run-dir']);
  const project = path.resolve(flags.dir || process.cwd());
  const configPath = flags.config
    ? path.resolve(project, flags.config)
    : path.join(project, DEFAULT_CONFIG_FILE);
  if (!fs.existsSync(configPath)) fail('no run directory. Pass --run-dir or run ptal workflow open');
  const config = await loadConfig(configPath);
  const runDir = currentRunDir(config.workDir);
  if (!runDir) fail('no run directory. Pass --run-dir or run ptal workflow open');
  return runDir;
}

export async function cmdVerify(args = []) {
  const parsed = parseArgs(args);
  if (parsed.flags.help) {
    console.log(VERIFY_HELP);
    return;
  }
  if (parsed.positionals.length) fail('verify does not take positional arguments');
  const result = verifyRun({
    runDir: await resolveRunDir(parsed.flags),
    scenariosPath: parsed.flags.scenarios,
  });
  if (parsed.flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const stepLabel = result.steps === 1 ? 'step' : 'steps';
  const scenarioLabel = result.scenarios === 1 ? 'scenario' : 'scenarios';
  const findingLabel = result.findings.length === 1 ? 'candidate finding' : 'candidate findings';
  console.log(`[ptal] checked ${result.steps} screenshot ${stepLabel} in ${result.scenarios} ${scenarioLabel}`);
  console.log(`[ptal] recorded ${result.findings.length} ${findingLabel}`);
  for (const finding of result.findings) {
    console.log(`${finding.id}\t${finding.scenario}\t${finding.step}\t${finding.evidence.screenshots[0]}`);
    console.log(`  ${finding.fingerprint.claim}`);
  }
}
