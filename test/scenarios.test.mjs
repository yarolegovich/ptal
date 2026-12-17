import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { runDoctor } from '../src/doctor.mjs';
import { discover } from '../src/discover.mjs';
import { cmdInit } from '../src/harness.mjs';
import { compareScenarios, generateScenarios, scenarios } from '../src/scenarios.mjs';
import { scenariosFromMarkdown } from '../src/verify.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalogRoot = path.join(repoRoot, 'examples', 'catalog');
const binPath = path.join(repoRoot, 'bin', 'autoqa.mjs');

function copyCatalog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-scenarios-'));
  fs.cpSync(catalogRoot, dir, { recursive: true });
  return dir;
}

function runCli(args, cwd = repoRoot) {
  return spawnSync(process.execPath, [binPath, ...args], { cwd, encoding: 'utf8' });
}

function actorSteps(markdown, scenarioId, actorId) {
  const heading = `## `;
  const start = markdown.indexOf(`${heading}1. ${scenarioId}`) >= 0
    ? markdown.indexOf(`## `, markdown.indexOf(scenarioId))
    : markdown.indexOf(scenarioId);
  assert.ok(start >= 0, scenarioId);
  const next = markdown.indexOf('\n## ', start + 3);
  const block = markdown.slice(start, next === -1 ? undefined : next);
  const actorHeading = `#### ${actorId}\n`;
  const actorAt = block.indexOf(actorHeading);
  assert.ok(actorAt >= 0, actorId);
  const rest = block.slice(actorAt + actorHeading.length);
  const nextActor = rest.indexOf('\n#### ');
  const nextSection = rest.indexOf('\n### ');
  let cut = rest.length;
  if (nextActor !== -1) cut = Math.min(cut, nextActor);
  if (nextSection !== -1) cut = Math.min(cut, nextSection);
  return rest.slice(0, cut);
}

function assertSlotShape(slots, { controlPort = 8100, driverBasePort = 9701 } = {}) {
  assert.ok(slots.length >= 2);
  const ids = new Set();
  const ports = new Set();
  const forbidden = new Set([controlPort]);
  for (let index = 0; index < slots.length; index += 1) forbidden.add(driverBasePort + index);
  for (const slot of slots) {
    assert.equal(typeof slot.id, 'string');
    assert.match(slot.id, /^[a-z0-9][a-z0-9-]*$/);
    assert.equal(ids.has(slot.id), false);
    ids.add(slot.id);
    assert.equal(Number.isInteger(slot.port), true);
    assert.equal(ports.has(slot.port), false);
    assert.equal(forbidden.has(slot.port), false);
    ports.add(slot.port);
    assert.equal(typeof slot.email, 'string');
    assert.equal(slot.email.includes('@'), true);
    assert.equal(typeof slot.role, 'string');
    assert.equal(typeof slot.journey, 'string');
    assert.equal(slot.journey.length > 0, true);
    assert.equal(typeof slot.seeded, 'boolean');
    assert.equal(slot.faultInjected, false);
  }
}

function assertRanked(list) {
  assert.deepEqual(list.map((scenario) => scenario.id), [...list].sort(compareScenarios).map((scenario) => scenario.id));
  list.forEach((scenario, index) => {
    assert.equal(scenario.rank, index + 1);
    assert.equal(scenario.score, scenario.risk + scenario.value + scenario.coverage);
    for (const part of [scenario.risk, scenario.value, scenario.coverage]) {
      assert.equal(part >= 1 && part <= 3, true);
    }
  });
}

const INVITE_MODEL = `# App model

## Product

Teams invite collaborators.

## Roles

- owner
- invitee

## Permissions

- **owner** — allows: invite members.
- **invitee** — allows: see the invite.

## Entities

- **Invite** — a pending invitation

## Screens

### \`/team\` — Team

- Roles: owner
- Key states: (none recorded)
- Controls:
  - (none)
- Links:
  - not sent (POST) /api/invites — Invite

### \`/inbox\` — Inbox

- Roles: invitee
- Key states: invited
- Controls:
  - (none)
- Links:
  - (none)

## API

- POST /api/invites — Invite a member
- GET /api/invites — List invites
`;

test('catalog scenarios include a ranked cross-user effect and personas start can load', async () => {
  const dir = copyCatalog();
  const runDir = path.join(dir, 'run');
  try {
    const discovered = await discover({ configPath: path.join(dir, 'autoqa.config.mjs'), runDir });
    const fromModel = generateScenarios(discovered.model, { controlPort: 8100, driverBasePort: 9701 });
    const fromMarkdown = generateScenarios(discovered.markdown, { controlPort: 8100, driverBasePort: 9701 });
    assert.deepEqual(fromMarkdown.scenarios.map((scenario) => scenario.id), fromModel.scenarios.map((scenario) => scenario.id));
    assert.equal(fromMarkdown.scenariosMarkdown, fromModel.scenariosMarkdown);

    const result = await scenarios({
      configPath: path.join(dir, 'autoqa.config.mjs'),
      runDir,
      force: true,
    });
    assertRanked(result.scenarios);
    const interactions = result.scenarios.filter((scenario) => scenario.interaction);
    assert.ok(interactions.length >= 1);
    for (const scenario of interactions) {
      assert.ok(scenario.actors.length >= 2);
      assert.equal(new Set(scenario.actors.map((actor) => actor.id)).size, scenario.actors.length);
      assert.ok(scenario.syncs.length >= 1);
      const sync = scenario.syncs[0];
      assert.equal(sync.wait.includes(sync.signal), false);
      assert.match(scenario.effects[0], /→/);
      assert.match(scenario.effects[0], /sees/);
      const signaler = scenario.steps.filter((step) => step.actor === sync.signal);
      const waiter = scenario.steps.filter((step) => step.actor === sync.wait[0]);
      assert.ok(signaler.some((step) => step.signal === sync.name));
      const waitAt = waiter.findIndex((step) => step.wait === sync.name);
      assert.ok(waitAt >= 0);
      assert.ok(waiter.slice(waitAt + 1).some((step) => /confirm|visible|gone|invite/i.test(step.text)));
    }

    const deleted = result.scenarios.find((scenario) => scenario.kind === 'delete');
    const created = result.scenarios.find((scenario) => scenario.kind === 'create');
    assert.ok(deleted && created);
    assert.equal(deleted.interaction, true);
    assert.equal(created.interaction, true);
    assert.ok(deleted.score > created.score);
    assert.equal(result.scenarios[0].id, deleted.id);
    assert.equal(deleted.effects[0], '**admin** deletes an item → **member** sees it removed on `/items`.');
    assert.equal(created.effects[0], '**member** saves an item → **guest** sees it on `/`.');
    assert.equal(result.scenarios.some((scenario) => scenario.kind === 'invite'), false);
    assert.deepEqual(deleted.actors.map((actor) => actor.role).sort(), ['admin', 'member']);
    assert.deepEqual(created.actors.map((actor) => actor.role).sort(), ['guest', 'member']);

    const solos = result.scenarios.filter((scenario) => scenario.kind === 'solo');
    assert.ok(solos.every((scenario) => scenario.score < created.score));

    assert.deepEqual(result.slots.map((slot) => slot.id), ['guest', 'member', 'admin']);
    assert.deepEqual(result.slots.map((slot) => slot.port), [8101, 8102, 8103]);
    assert.equal(result.slots[0].seeded, false);
    assert.equal(result.slots[1].seeded, true);
    assert.equal(result.slots[2].seeded, true);
    assertSlotShape(result.slots);

    const scenariosMd = fs.readFileSync(path.join(runDir, 'scenarios.md'), 'utf8');
    const journeys = fs.readFileSync(path.join(dir, '.autoqa', 'journeys.md'), 'utf8');
    const personasPath = path.join(dir, '.autoqa', 'personas.mjs');
    assert.equal(fs.readFileSync(path.join(dir, '.autoqa', 'scenarios.md'), 'utf8'), scenariosMd);
    assert.match(scenariosMd, /Interaction: yes/);
    assert.match(scenariosMd, /### Sync points/);
    assert.equal(scenariosMd.includes(deleted.effects[0]), true);
    assert.equal(journeys.includes(deleted.effects[0]), true);
    assert.match(journeys, /does not start a run/);
    assert.match(scenariosMd, /This command does not signal or wait/);
    assert.match(scenariosMd, /drive sync signal/);
    assert.match(scenariosMd, /drive sync wait/);
    assert.match(scenariosMd, /scenario\.log/);
    assert.match(scenariosMd, /```autoqa-scenario/);
    const parsed = scenariosFromMarkdown(scenariosMd);
    assert.equal(parsed.length, result.scenarios.length);
    const parsedDelete = parsed.find((scenario) => scenario.id === deleted.id);
    const seenByMember = parsedDelete.steps.find((step) => step.expect.fromOtherUser);
    assert.equal(seenByMember.slot, 'member');
    assert.equal(seenByMember.expect.fromOtherUser.actor, 'admin');
    assert.deepEqual(seenByMember.expect.fromOtherUser.content, ['item']);
    assert.equal(seenByMember.expect.errors, 'none');

    const adminSteps = actorSteps(scenariosMd, deleted.id, 'admin');
    const memberSteps = actorSteps(scenariosMd, deleted.id, 'member');
    assert.match(adminSteps, /1\. Open `\/login` and sign in\./);
    assert.ok(adminSteps.indexOf('Signal: `item-deleted`') > adminSteps.indexOf('1. '));
    assert.ok(memberSteps.indexOf('Wait for `item-deleted`') < memberSteps.indexOf('confirm the item is gone'));
    assert.match(memberSteps, /^1\. /m);
    assert.match(memberSteps, /^2\. /m);

    const shifted = generateScenarios(discovered.model, { controlPort: 8101, driverBasePort: 9701 });
    assert.equal(shifted.slots[0].port, 8102);
    assert.equal(shifted.slots.some((slot) => slot.port === 8101), false);

    const loaded = await import(`${pathToFileURL(personasPath).href}?v=catalog`);
    const slots = await loaded.defaultSlots();
    assert.deepEqual(slots.map((slot) => slot.id), ['guest', 'member', 'admin']);
    assertSlotShape(slots);

    const report = await runDoctor({
      configPath: path.join(dir, 'autoqa.config.mjs'),
      cwd: dir,
      withBrowsers: false,
      probePort: async () => ({ free: true }),
    });
    const failed = report.checks.filter((item) => item.status === 'fail').map((item) => `${item.name}: ${item.detail}`);
    assert.deepEqual(failed, []);
    assert.equal(report.checks.find((item) => item.name === 'config').status, 'pass');
    assert.deepEqual(report.slots.map((slot) => slot.id), ['guest', 'member', 'admin']);
    assert.equal(fs.existsSync(path.join(runDir, 'manifest.json')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an invite model records the cross-user effect and a single-role app still interacts', () => {
  const invited = generateScenarios(INVITE_MODEL);
  const invite = invited.scenarios.find((scenario) => scenario.kind === 'invite');
  assert.ok(invite);
  assert.equal(invite.interaction, true);
  assert.equal(invite.effects[0], '**owner** invites **invitee** → **invitee** sees the invite.');
  assert.equal(invite.syncs[0].name, 'invited');
  assert.equal(invite.syncs[0].signal, 'owner');
  assert.deepEqual(invite.syncs[0].wait, ['invitee']);
  assert.equal(invited.scenarios[0].id, invite.id);
  const parsedInvite = scenariosFromMarkdown(invited.scenariosMarkdown);
  const inviteBlock = parsedInvite.find((scenario) => scenario.id === invite.id);
  const invitee = inviteBlock.steps.find((step) => step.expect.fromOtherUser);
  assert.equal(invitee.slot, 'invitee');
  assert.equal(invitee.expect.fromOtherUser.actor, 'owner');
  assert.deepEqual(invitee.expect.fromOtherUser.content, ['invite']);
  assert.match(invited.scenariosMarkdown, /#### owner/);
  assert.match(invited.scenariosMarkdown, /#### invitee/);
  assert.match(invited.journeysMarkdown, /sees the invite/);

  const notes = generateScenarios({
    product: 'Notes',
    roles: ['member'],
    entities: [{ name: 'Note', note: '' }],
    permissions: [{ role: 'member', allows: ['create notes', 'browse notes'], denies: [] }],
    screens: [
      { path: '/notes', title: 'Notes', roles: ['member'], states: ['empty'], writes: [] },
      { path: '/notes/new', title: 'New note', roles: ['member'], states: [], writes: [{ method: 'POST', path: '/api/notes' }] },
    ],
    api: [
      { method: 'POST', path: '/api/notes', summary: 'Create a note' },
      { method: 'GET', path: '/api/notes', summary: 'List notes' },
    ],
  });
  const interaction = notes.scenarios.find((scenario) => scenario.interaction);
  assert.ok(interaction);
  assert.deepEqual(interaction.actors.map((actor) => actor.id), ['member-a', 'member-b']);
  assert.equal(interaction.syncs[0].signal, 'member-a');
  assert.deepEqual(interaction.syncs[0].wait, ['member-b']);
  assert.deepEqual(notes.slots.map((slot) => slot.id), ['member-a', 'member-b']);
  assert.equal(notes.slots[0].port !== notes.slots[1].port, true);

  const empty = generateScenarios('# App model\n\n## Product\n\nNothing here.\n');
  const fallback = empty.scenarios.find((scenario) => scenario.interaction);
  assert.ok(fallback);
  assert.equal(fallback.actors.length, 2);
  assert.ok(fallback.syncs.length >= 1);
  assert.match(fallback.effects[0], /→/);
});

test('human edits survive a second run and --force replaces them', async () => {
  const dir = copyCatalog();
  const runDir = path.join(dir, 'run');
  try {
    await discover({ configPath: path.join(dir, 'autoqa.config.mjs') });
    await scenarios({ configPath: path.join(dir, 'autoqa.config.mjs'), runDir, force: true });
    const journeys = path.join(dir, '.autoqa', 'journeys.md');
    const personas = path.join(dir, '.autoqa', 'personas.mjs');
    const repoScenarios = path.join(dir, '.autoqa', 'scenarios.md');
    const runScenarios = path.join(runDir, 'scenarios.md');
    for (const file of [journeys, personas, repoScenarios, runScenarios]) {
      fs.appendFileSync(file, '\nHUMAN-EDIT\n');
    }
    const kept = await scenarios({ configPath: path.join(dir, 'autoqa.config.mjs'), runDir });
    assert.ok(kept.outputs.every((output) => output.written === false));
    for (const file of [journeys, personas, repoScenarios, runScenarios]) {
      assert.match(fs.readFileSync(file, 'utf8'), /HUMAN-EDIT/);
    }
    const replaced = await scenarios({
      configPath: path.join(dir, 'autoqa.config.mjs'),
      runDir,
      force: true,
    });
    assert.ok(replaced.outputs.every((output) => output.written === true));
    for (const file of [journeys, personas, repoScenarios, runScenarios]) {
      assert.equal(fs.readFileSync(file, 'utf8').includes('HUMAN-EDIT'), false);
    }
    assert.match(fs.readFileSync(runScenarios, 'utf8'), /Interaction: yes/);
    const loaded = await import(`${pathToFileURL(personas).href}?v=forced`);
    assertSlotShape(await loaded.defaultSlots());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('untouched init scaffolds are replaced and a later edit is kept', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-scenarios-init-'));
  try {
    await cmdInit(['--dir', dir]);
    const model = `# App model

## Product

A shared board.

## Roles

- author
- reader

## Permissions

- **author** — allows: create notes.
- **reader** — allows: browse notes.

## Entities

- **Note** — a shared note

## Screens

### \`/notes/new\` — New note

- Roles: author
- Key states: draft
- Controls:
  - (none)
- Links:
  - not sent (POST) /api/notes — Save

### \`/notes\` — Notes

- Roles: reader
- Key states: empty
- Controls:
  - (none)
- Links:
  - (none)

## API

- POST /api/notes — Create a note
`;
    const modelPath = path.join(dir, '.autoqa', 'app-model.md');
    fs.writeFileSync(modelPath, model);
    const first = await scenarios({ configPath: path.join(dir, 'autoqa.config.mjs'), modelPath });
    const journeys = path.join(dir, '.autoqa', 'journeys.md');
    const personas = path.join(dir, '.autoqa', 'personas.mjs');
    assert.equal(first.outputs.find((output) => output.path === journeys).reason, 'replaced scaffold');
    assert.equal(first.outputs.find((output) => output.path === personas).reason, 'replaced scaffold');
    assert.equal(fs.readFileSync(journeys, 'utf8').includes('chaos-network'), false);
    assert.equal(fs.readFileSync(personas, 'utf8').includes('user-primary'), false);
    assert.match(fs.readFileSync(path.join(dir, '.autoqa', 'scenarios.md'), 'utf8'), /Interaction: yes/);
    const loaded = await import(`${pathToFileURL(personas).href}?v=scaffold`);
    assertSlotShape(await loaded.defaultSlots());

    fs.appendFileSync(journeys, '\nHUMAN-EDIT\n');
    const second = await scenarios({ configPath: path.join(dir, 'autoqa.config.mjs'), modelPath });
    assert.equal(second.outputs.find((output) => output.path === journeys).written, false);
    assert.match(fs.readFileSync(journeys, 'utf8'), /HUMAN-EDIT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scenarios CLI writes the run artifact, keeps edits, and does not start a run', () => {
  const dir = copyCatalog();
  const runDir = path.join(dir, 'run');
  const config = path.join(dir, 'autoqa.config.mjs');
  try {
    const discovered = runCli(['discover', '--config', config, '--run-dir', runDir], dir);
    assert.equal(discovered.status, 0, discovered.stderr);
    const ran = runCli(['scenarios', '--config', config, '--run-dir', runDir, '--force'], dir);
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /does not start a run/);
    assert.match(ran.stdout, /ranked by risk, value, and coverage/);
    assert.doesNotMatch(ran.stdout, /starting \d+ (isolated|headless)/);
    const scenariosMd = fs.readFileSync(path.join(runDir, 'scenarios.md'), 'utf8');
    assert.match(scenariosMd, /Interaction: yes/);
    assert.match(scenariosMd, /### Sync points/);
    assert.match(scenariosMd, /→/);
    assert.equal(fs.existsSync(path.join(runDir, 'manifest.json')), false);

    const missingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoqa-no-model-'));
    try {
      const missing = runCli(['scenarios', '--dir', missingDir]);
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /app model not found/);
    } finally {
      fs.rmSync(missingDir, { recursive: true, force: true });
    }

    const unknown = runCli(['scenarios', '--nope']);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown scenarios argument/);

    const help = runCli(['scenarios', '--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /does not start a run/);
    assert.match(help.stdout, /A invites → B sees the invite/);

    const top = runCli(['help']);
    assert.match(top.stdout, /scenarios \[--config <path>\]/);
    assert.match(top.stdout, /Does not start a run/);

    const skill = fs.readFileSync(path.join(repoRoot, 'skills/autoqa/SKILL.md'), 'utf8');
    assert.match(skill, /npx autoqa scenarios --run-dir <runDir>/);
    assert.match(skill, /sync points/);
    assert.match(skill, /does not start the harness/);
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    assert.equal(pkg.exports['./scenarios'], './src/scenarios.mjs');
    const cli = fs.readFileSync(path.join(repoRoot, 'docs/cli.md'), 'utf8');
    assert.match(cli, /autoqa scenarios \[--config <path>\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
