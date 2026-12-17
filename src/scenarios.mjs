/**
 * `autoqa scenarios` — scenarios phase.
 *
 * Reads the app model and writes editable journeys, start-ready personas, and
 * ranked scenarios. An interaction lists actors, ordered steps per actor, sync
 * points, and the effect across users (A invites → B sees the invite).
 *
 * The command does not start a run and does not signal sync points. Slots
 * coordinate during execution with `drive sync signal` and `drive sync wait`.
 * Re-running keeps human edits unless
 * the file is still the `autoqa init` scaffold or `--force` is set.
 */

import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_CONFIG_FILE, loadConfig } from './config.mjs';
import { INIT_JOURNEYS_TEMPLATE, INIT_PERSONAS_TEMPLATE } from './harness.mjs';

export const SCENARIOS_HELP = `autoqa scenarios — generate journeys, personas, and ranked multi-user scenarios

Usage:
  autoqa scenarios [--config <path>] [--dir <path>] [--run-dir <path>]
                   [--model <path>] [--force]

Reads the app model from <runDir>/app-model.md, then .autoqa/app-model.md,
or from --model. Writes the configured journeys file and slots module
(defaults: .autoqa/journeys.md and .autoqa/personas.mjs) plus
.autoqa/scenarios.md. --run-dir also writes <runDir>/scenarios.md.

The output includes at least one scenario where users interact: actors,
ordered steps per actor, sync points, and the effect across users
(A invites → B sees the invite). Scenarios are ranked by risk, value, and
coverage (score = risk + value + coverage, each from 1 to 3).

Personas export defaultSlots() so autoqa start can load them. This command
does not start a run and does not signal sync points. During a run, slots
coordinate with drive sync signal <name> and drive sync wait <name>, which
append to <runDir>/scenario.log. Edit the files before
autoqa start. Existing files stay in place unless they are still the
autoqa init scaffold, or you pass --force.

  --config <path>   autoqa.config.mjs. Default: <dir>/autoqa.config.mjs.
  --dir <path>      Project root. Default: the current directory.
  --run-dir <path>  Also write <runDir>/scenarios.md for the scenarios phase.
  --model <path>    App model markdown to read instead of the default path.
  --force           Overwrite journeys, personas, and scenarios.
`;

const NONE = new Set(['(none recorded)', '(none)', '']);
const ACCOUNT_ENTITY = /^(account|accounts|user|users|session|sessions|auth|login|member|members)$/i;

function collapse(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function sameText(a, b) {
  return String(a).replace(/\r\n/g, '\n').trim() === String(b).replace(/\r\n/g, '\n').trim();
}

function slug(value) {
  const text = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return text || 'user';
}

function slotId(value) {
  let id = slug(value);
  if (!/^[a-z]/.test(id)) id = `user-${id}`;
  return id;
}

function singular(word) {
  const lower = String(word || '').toLowerCase();
  if (lower.endsWith('ies') && lower.length > 4) return `${lower.slice(0, -3)}y`;
  if (lower.endsWith('s') && !lower.endsWith('ss') && lower.length > 3) return lower.slice(0, -1);
  return lower || 'record';
}

function withArticle(noun) {
  const word = singular(noun);
  const article = /^[aeiou]/.test(word) ? 'an' : 'a';
  return `${article} ${word}`;
}

function cleanList(values) {
  const out = [];
  const seen = new Set();
  for (const value of values || []) {
    const text = collapse(value);
    if (!text || NONE.has(text) || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function splitCsv(value) {
  const text = collapse(value);
  if (!text || NONE.has(text)) return [];
  return cleanList(text.split(','));
}

function bulletLines(body) {
  const items = [];
  for (const line of String(body || '').split('\n')) {
    const match = /^[-*]\s+(.+)/.exec(line.trim());
    if (match) items.push(match[1].trim());
  }
  return items;
}

function h2Sections(markdown) {
  const sections = new Map();
  const parts = String(markdown || '').replace(/\r\n/g, '\n').split(/^## /m);
  for (const part of parts.slice(1)) {
    const breakAt = part.indexOf('\n');
    const title = collapse(breakAt === -1 ? part : part.slice(0, breakAt)).toLowerCase();
    const body = breakAt === -1 ? '' : part.slice(breakAt + 1);
    if (title) sections.set(title, body);
  }
  return sections;
}

function isIgnoredPath(value) {
  return /(^|\/)(auth|login|logout|sign-in|signin|healthz|health|search)(\/|$)/i.test(String(value || ''));
}

function isInviteText(value) {
  return /invit/i.test(String(value || ''));
}

function isDestructive(value) {
  return /\b(delete|remove|destroy|revoke)\b/i.test(String(value || ''));
}

function isGuestRole(role) {
  return /^(guest|anonymous|visitor|signed-out|signedout)$/i.test(String(role || ''));
}

function uniqueWrites(writes) {
  const out = [];
  const seen = new Set();
  for (const write of writes || []) {
    const method = String(write?.method || '').toUpperCase();
    const writePath = collapse(write?.path);
    if (!method || !writePath || method === 'GET' || method === 'HEAD') continue;
    const key = `${method} ${writePath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method, path: writePath });
  }
  out.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  return out;
}

function writesOf(screen) {
  if (Array.isArray(screen?.writes)) return uniqueWrites(screen.writes);
  const writes = [];
  for (const form of screen?.forms || []) {
    if (form?.write && form.path) writes.push({ method: form.method, path: form.path });
  }
  for (const link of screen?.links || []) {
    if (!link?.path || !link.method || link.follow !== false) continue;
    writes.push({ method: link.method, path: link.path });
  }
  return uniqueWrites(writes);
}

function listField(body, label) {
  const match = new RegExp(`^- ${label}:\\s*(.*)$`, 'm').exec(body);
  if (!match) return [];
  return splitCsv(match[1]);
}

function parseScreens(body) {
  const screens = [];
  for (const chunk of String(body || '').split(/^### /m).slice(1)) {
    const breakAt = chunk.indexOf('\n');
    const heading = (breakAt === -1 ? chunk : chunk.slice(0, breakAt)).trim();
    const rest = breakAt === -1 ? '' : chunk.slice(breakAt + 1);
    const titled = /^`([^`]+)`\s*(?:[—–-]\s*(.*))?$/.exec(heading);
    const screenPath = (titled ? titled[1] : heading).trim();
    const title = collapse(titled?.[2] || '') || screenPath;
    if (!screenPath) continue;
    const writes = [];
    let mode = '';
    for (const raw of rest.split('\n')) {
      const line = raw.trim();
      if (/^- Controls:/.test(line)) mode = 'controls';
      else if (/^- Links:/.test(line)) mode = 'links';
      else if (/^- Forms not sent:/.test(line)) mode = 'forms';
      else if (mode === 'links') {
        const found = /not sent \(([A-Z]+)\)\s+(\S+)/.exec(line);
        if (found) writes.push({ method: found[1], path: found[2] });
      } else if (mode === 'forms') {
        const found = /^-\s+([A-Z]+)\s+(\S+)/.exec(line);
        if (found) writes.push({ method: found[1], path: found[2] });
      }
    }
    screens.push({
      path: screenPath,
      title,
      roles: listField(rest, 'Roles'),
      states: listField(rest, 'Key states'),
      writes: uniqueWrites(writes),
    });
  }
  return screens;
}

function parseEntities(body) {
  const entities = [];
  for (const line of bulletLines(body)) {
    const match = /^\*\*(.+?)\*\*(?:\s+[—–-]\s+(.*))?$/.exec(line);
    if (!match) continue;
    const name = collapse(match[1]);
    if (!name || NONE.has(name)) continue;
    entities.push({ name, note: collapse(match[2] || '') });
  }
  return entities;
}

function parseProsePermission(line) {
  const prose = /^([A-Za-z][\w-]*)\s+may\s+(.+)$/i.exec(line);
  if (!prose) return null;
  const allows = [];
  const denies = [];
  for (const part of prose[2].split(/\s+and\s+/i)) {
    const denied = /^(?:may\s+)?not\s+(.+)$/i.exec(part.trim());
    if (denied) denies.push(collapse(denied[1].replace(/\.$/, '')));
    else allows.push(collapse(part.replace(/^may\s+/i, '').replace(/\.$/, '')));
  }
  return { role: prose[1], allows: cleanList(allows), denies: cleanList(denies) };
}

function parsePermissions(body) {
  const permissions = [];
  const seen = new Set();
  for (const line of bulletLines(body)) {
    const structured = /^\*\*(.+?)\*\*\s+[—–-]\s+allows:\s+(.*?)\.(?:\s+denies:\s+(.*?)\.)?$/.exec(line);
    if (structured) {
      const role = collapse(structured[1]);
      if (!role || seen.has(role)) continue;
      seen.add(role);
      permissions.push({
        role,
        allows: splitCsv(structured[2]),
        denies: splitCsv(structured[3] || ''),
      });
      continue;
    }
    const prose = parseProsePermission(line);
    if (!prose || seen.has(prose.role)) continue;
    seen.add(prose.role);
    permissions.push(prose);
  }
  return permissions;
}

function parseApi(body) {
  const api = [];
  for (const line of bulletLines(body)) {
    const match = /^([A-Z]+)\s+(\S+)(?:\s+[—–-]\s+(.*))?$/.exec(line);
    if (!match) continue;
    api.push({ method: match[1], path: match[2], summary: collapse(match[3] || '') });
  }
  return api;
}

function permissionList(permissions, readmePermissions) {
  const structured = [];
  for (const entry of permissions || []) {
    const role = collapse(entry?.role);
    if (!role) continue;
    structured.push({
      role,
      allows: cleanList(entry.allows),
      denies: cleanList(entry.denies),
    });
  }
  if (structured.length) return structured;
  const fromReadme = [];
  for (const line of readmePermissions || []) {
    const prose = parseProsePermission(line);
    if (prose) fromReadme.push(prose);
  }
  return fromReadme;
}

function normalizeScreen(screen) {
  const screenPath = collapse(screen?.path);
  if (!screenPath) return null;
  return {
    path: screenPath,
    title: collapse(screen?.title) || screenPath,
    roles: cleanList(screen?.roles),
    states: cleanList(screen?.states),
    writes: writesOf(screen),
  };
}

/** Parse `app-model.md` into the model `generateScenarios` reads. */
export function parseAppModel(markdown) {
  const sections = h2Sections(markdown);
  const product = collapse(sections.get('product') || '');
  return {
    product: product === '(No README paragraph found.)' ? '' : product,
    roles: cleanList(bulletLines(sections.get('roles')).map((line) => line.split(/\s+/)[0])),
    entities: parseEntities(sections.get('entities')),
    permissions: parsePermissions(sections.get('permissions')),
    screens: parseScreens(sections.get('screens')),
    api: parseApi(sections.get('api')),
  };
}

function normalizeModel(model) {
  if (typeof model === 'string') return parseAppModel(model);
  if (!model || typeof model !== 'object') {
    return { product: '', roles: [], entities: [], permissions: [], screens: [], api: [] };
  }
  return {
    product: collapse(model.product) === '(No README paragraph found.)' ? '' : collapse(model.product),
    roles: cleanList(model.roles),
    entities: (model.entities || []).map((entity) => {
      if (typeof entity === 'string') return { name: collapse(entity), note: '' };
      return { name: collapse(entity?.name), note: collapse(entity?.note) };
    }).filter((entity) => entity.name),
    permissions: permissionList(model.permissions, model.readmePermissions),
    screens: (model.screens || []).map(normalizeScreen).filter(Boolean),
    api: (model.api || []).map((op) => ({
      method: String(op?.method || '').toUpperCase(),
      path: collapse(op?.path),
      summary: collapse(op?.summary),
    })).filter((op) => op.method && op.path),
  };
}

function roleList(model) {
  return model.roles.length ? model.roles.slice() : ['standard'];
}

function permissionFor(model, role) {
  return model.permissions.find((entry) => entry.role === role) || null;
}

function allowsText(model, role) {
  return (permissionFor(model, role)?.allows || []).join(' ');
}

function roleAllows(model, role, pattern) {
  return pattern.test(allowsText(model, role));
}

function screensFor(model, role) {
  const matched = model.screens.filter((screen) => screen.roles.includes(role));
  if (matched.length) return matched;
  return model.screens.filter((screen) => screen.roles.length === 0);
}

function primaryNoun(model) {
  const entity = model.entities.find((item) => item.name && !ACCOUNT_ENTITY.test(item.name));
  if (entity) return singular(entity.name);
  for (const op of model.api) {
    if (isIgnoredPath(op.path)) continue;
    const match = `${op.path} ${op.summary}`.match(/\b(items?|notes?|invites?|records?|documents?|orders?|products?|comments?|messages?)\b/i);
    if (match) return singular(match[1]);
  }
  return 'record';
}

function isCreateOp(op, noun) {
  if (op.method !== 'POST') return false;
  if (isIgnoredPath(op.path) || /search/i.test(op.summary || '')) return false;
  const text = `${op.path} ${op.summary}`;
  if (isInviteText(text) || isDestructive(text)) return false;
  if (/\b(create|save|add|new)\b/i.test(text)) return true;
  return Boolean(noun && text.toLowerCase().includes(noun.toLowerCase()));
}

function isDeleteOp(op) {
  if (isIgnoredPath(op.path)) return false;
  return op.method === 'DELETE' || isDestructive(`${op.path} ${op.summary}`);
}

function corpus(model) {
  return [
    model.product,
    ...model.entities.flatMap((entity) => [entity.name, entity.note]),
    ...model.permissions.flatMap((entry) => [entry.role, ...entry.allows, ...entry.denies]),
    ...model.api.flatMap((op) => [op.path, op.summary]),
    ...model.screens.flatMap((screen) => [screen.path, screen.title]),
  ].join('\n');
}

function hasCreate(model, noun) {
  if (model.api.some((op) => isCreateOp(op, noun))) return true;
  if (model.screens.some((screen) => screen.writes.some((write) => (
    write.method === 'POST' && !isIgnoredPath(write.path) && !isInviteText(write.path) && !isDestructive(write.path)
  )))) return true;
  return model.roles.some((role) => roleAllows(model, role, /\b(create|save|add)\b/));
}

function hasDelete(model) {
  if (model.api.some((op) => isDeleteOp(op))) return true;
  if (model.screens.some((screen) => screen.writes.some((write) => write.method === 'DELETE' || isDestructive(write.path)))) {
    return true;
  }
  return model.roles.some((role) => roleAllows(model, role, /\b(delete|remove)\b/));
}

function pickWriter(model, roles, patterns, screenPred) {
  for (const pattern of patterns) {
    const found = roles.find((role) => roleAllows(model, role, pattern));
    if (found) return found;
  }
  const screen = model.screens.find(screenPred);
  if (screen?.roles?.length) {
    const role = screen.roles.find((candidate) => roles.includes(candidate));
    if (role) return role;
  }
  return roles.find((role) => !isGuestRole(role)) || roles[0];
}

function pickObserver(model, roles, writerRole, tiers) {
  const others = roles.filter((role) => role !== writerRole);
  for (const pattern of tiers) {
    const found = others.find((role) => roleAllows(model, role, pattern));
    if (found) return found;
  }
  return others[0] || writerRole;
}

function screenMatches(screen, kind) {
  const label = `${screen.path} ${screen.title}`;
  const writes = `${screen.writes.map((write) => `${write.method} ${write.path}`).join(' ')}`;
  const text = `${label} ${writes}`;
  if (kind === 'delete') return screen.writes.some((write) => write.method === 'DELETE') || /\b(admin|delete|remove)\b/i.test(text);
  if (kind === 'invite') return isInviteText(text);
  if (kind === 'create') {
    return /\b(new|create|compose)\b/i.test(label)
      || screen.writes.some((write) => write.method === 'POST' && !isIgnoredPath(write.path) && !isInviteText(write.path));
  }
  return !/login|sign-?in/i.test(label);
}

function actionPath(model, role, kind) {
  const screens = screensFor(model, role);
  const found = screens.find((screen) => screenMatches(screen, kind)) || screens[0];
  return found?.path || '/';
}

function observeScore(screen) {
  const text = `${screen.path} ${screen.title}`.toLowerCase();
  let score = 0;
  if (/(catalog|list|inbox|items|home|notes)/.test(text)) score += 3;
  if (screen.path === '/') score += 2;
  if (/(new|create|login|settings|admin)/.test(text)) score -= 2;
  if ((screen.writes || []).some((write) => write.method !== 'GET')) score -= 1;
  return score;
}

function observePath(model, role, avoidPath) {
  const screens = screensFor(model, role).filter((screen) => !/login|sign-?in/i.test(`${screen.path} ${screen.title}`));
  const ranked = [...screens].sort((a, b) => observeScore(b) - observeScore(a) || a.path.localeCompare(b.path));
  const different = ranked.find((screen) => screen.path !== avoidPath);
  return (different || ranked[0])?.path || avoidPath || '/';
}

function loginPath(model) {
  const screen = model.screens.find((item) => /login|sign-?in/i.test(`${item.path} ${item.title}`));
  return screen?.path || '';
}

function interactionRating(kind, writerRole, observerRole) {
  const distinct = new Set([writerRole, observerRole]).size;
  const risk = kind === 'delete' || kind === 'invite' ? 3 : 2;
  const value = 3;
  const coverage = Math.min(3, distinct + 1);
  return { risk, value, coverage, score: risk + value + coverage };
}

function soloRating(model, role) {
  const screens = screensFor(model, role);
  const allows = allowsText(model, role);
  const writes = screens.flatMap((screen) => screen.writes);
  const writing = roleAllows(model, role, /\b(create|save|add|edit|update|delete|remove|invite)\b/)
    || writes.some((write) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(write.method) && !isIgnoredPath(write.path));
  const risk = writing ? 2 : 1;
  const value = /\b(create|browse|edit|delete|invite|save|manage|update)\b/i.test(allows) ? 2 : 1;
  const coverage = Math.min(2, 1 + ((screens.length > 1 || screens.some((screen) => screen.states.length > 0)) ? 1 : 0));
  return { risk, value, coverage, score: risk + value + coverage };
}

function permissionRating(roleCount) {
  const risk = 3;
  const value = 2;
  const coverage = Math.min(3, Math.max(1, roleCount));
  return { risk, value, coverage, score: risk + value + coverage };
}

function words(value) {
  return String(value || '').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 4);
}

function mentionsWord(hay, word) {
  return words(hay).includes(word);
}

function permissionSpec(model, roles) {
  for (const screen of model.screens) {
    if (!screen.path || screen.roles.length === 0) continue;
    for (const role of roles) {
      if (screen.roles.includes(role)) continue;
      const denyText = (permissionFor(model, role)?.denies || []).join(' ');
      const hay = `${screen.path} ${screen.title}`;
      if (!words(denyText).some((word) => mentionsWord(hay, word))) continue;
      const allowed = screen.roles.find((candidate) => roles.includes(candidate)) || screen.roles[0];
      if (!allowed || allowed === role) continue;
      return { kind: 'permission', deniedRole: role, allowedRole: allowed, screenPath: screen.path };
    }
  }
  return null;
}

function planSpecs(model) {
  const roles = roleList(model);
  const noun = primaryNoun(model);
  const specs = [];
  if (isInviteText(corpus(model))) {
    const writerRole = pickWriter(model, roles, [/invit/i], (screen) => screenMatches(screen, 'invite'));
    specs.push({
      kind: 'invite',
      writerRole,
      observerRole: pickObserver(model, roles, writerRole, [/\b(see|view|accept|receive|browse)\b/]),
      noun,
    });
  }
  if (hasCreate(model, noun)) {
    const writerRole = pickWriter(
      model,
      roles,
      [/\b(create|save|add)\b/],
      (screen) => screenMatches(screen, 'create'),
    );
    specs.push({
      kind: 'create',
      writerRole,
      observerRole: pickObserver(model, roles, writerRole, [/\b(browse|see|view|list|read)\b/]),
      noun,
    });
  }
  if (hasDelete(model)) {
    const writerRole = pickWriter(
      model,
      roles,
      [/\b(delete|remove)\b/],
      (screen) => screenMatches(screen, 'delete'),
    );
    specs.push({
      kind: 'delete',
      writerRole,
      observerRole: pickObserver(model, roles, writerRole, [/\b(edit|create|own)\b/, /\b(browse|see|view|list|read)\b/]),
      noun,
    });
  }
  if (!specs.length) {
    const writerRole = roles.find((role) => !isGuestRole(role)) || roles[0];
    specs.push({
      kind: 'update',
      writerRole,
      observerRole: roles.find((role) => role !== writerRole) || writerRole,
      noun,
    });
  }
  const denial = permissionSpec(model, roles);
  if (denial) specs.push(denial);
  for (const role of roles) specs.push({ kind: 'solo', role });
  return specs;
}

function allocatePorts(count, controlPort, driverBasePort) {
  const forbidden = new Set();
  if (Number.isInteger(controlPort) && controlPort >= 1 && controlPort <= 65535) forbidden.add(controlPort);
  if (Number.isInteger(driverBasePort) && driverBasePort >= 1) {
    for (let index = 0; index < count; index += 1) {
      const port = driverBasePort + index;
      if (port >= 1 && port <= 65535) forbidden.add(port);
    }
  }
  const ports = [];
  for (let port = 8101; ports.length < count && port <= 65535; port += 1) {
    if (!forbidden.has(port)) ports.push(port);
  }
  if (ports.length !== count) throw new Error('no free ports for generated personas');
  return ports;
}

function assignActors(roles, specs) {
  const groups = new Map();
  function take(role, index) {
    const key = role || 'standard';
    if (!groups.has(key)) groups.set(key, []);
    const list = groups.get(key);
    while (list.length <= index) list.push({ role: key, index: list.length, id: '' });
    return list[index];
  }
  for (const spec of specs) {
    if (spec.kind === 'solo') {
      spec.actorIndex = 0;
      take(spec.role, 0);
    } else if (spec.kind === 'permission') {
      spec.deniedIndex = 0;
      spec.allowedIndex = 0;
      take(spec.deniedRole, 0);
      take(spec.allowedRole, 0);
    } else {
      spec.writerIndex = 0;
      spec.observerIndex = spec.writerRole === spec.observerRole ? 1 : 0;
      take(spec.writerRole, spec.writerIndex);
      take(spec.observerRole, spec.observerIndex);
    }
  }
  const ordered = [];
  for (const role of roles) if (groups.has(role)) ordered.push(role);
  for (const role of groups.keys()) if (!ordered.includes(role)) ordered.push(role);
  const actors = [];
  for (const role of ordered) {
    const list = groups.get(role);
    for (const actor of list) {
      const base = slug(role);
      const suffix = list.length === 1 ? '' : `-${actor.index === 0 ? 'a' : actor.index === 1 ? 'b' : actor.index + 1}`;
      actor.id = slotId(`${base}${suffix}`);
      actors.push(actor);
    }
  }
  const used = new Set();
  for (const actor of actors) {
    let id = actor.id || 'user';
    let n = 2;
    const base = id;
    while (used.has(id)) {
      id = `${base}-${n}`;
      n += 1;
    }
    used.add(id);
    actor.id = id;
  }
  return { groups, actors };
}

function actorAt(groups, role, index) {
  const list = groups.get(role);
  if (!list || !list[index]) throw new Error(`missing actor for ${role}`);
  return list[index];
}

function signInText(model, role) {
  if (isGuestRole(role)) return '';
  const target = loginPath(model);
  if (!target) return '';
  return `Open \`${target}\` and sign in.`;
}

function syncName(kind, noun) {
  if (kind === 'invite') return 'invited';
  if (kind === 'delete') return `${slug(noun)}-deleted`;
  if (kind === 'create') return `${slug(noun)}-saved`;
  return 'updated';
}

function effectLine(kind, writer, observer, noun, seenOn) {
  if (kind === 'invite') return `**${writer.id}** invites **${observer.id}** → **${observer.id}** sees the invite.`;
  if (kind === 'delete') return `**${writer.id}** deletes ${withArticle(noun)} → **${observer.id}** sees it removed on \`${seenOn}\`.`;
  if (kind === 'create') return `**${writer.id}** saves ${withArticle(noun)} → **${observer.id}** sees it on \`${seenOn}\`.`;
  return `**${writer.id}** updates ${withArticle(noun)} → **${observer.id}** sees the change on \`${seenOn}\`.`;
}

function actionText(kind, target, noun) {
  const verb = kind === 'invite'
    ? 'send an invite'
    : kind === 'delete'
      ? `delete ${withArticle(noun)}`
      : kind === 'create'
        ? `save ${withArticle(noun)}`
        : `update ${withArticle(noun)}`;
  if (!target) return `${verb.charAt(0).toUpperCase()}${verb.slice(1)}.`;
  return `Open \`${target}\` and ${verb}.`;
}

function observeText(kind, target, noun) {
  const where = `Open \`${target || '/'}\` and `;
  if (kind === 'invite') return `${where}confirm the invite is visible.`;
  if (kind === 'delete') return `${where}confirm the ${singular(noun)} is gone.`;
  if (kind === 'create') return `${where}confirm the new ${singular(noun)} is visible.`;
  return `${where}confirm the change is visible.`;
}

function interactionId(kind, writer, observer, noun) {
  if (kind === 'invite') return slug(`${writer.id}-invites-${observer.id}`);
  if (kind === 'delete') return slug(`${writer.id}-deletes-${noun}-${observer.id}-sees`);
  if (kind === 'create') return slug(`${writer.id}-saves-${noun}-${observer.id}-sees`);
  return slug(`${writer.id}-updates-${noun}-${observer.id}-sees`);
}

function step(actor, text, extra = {}) {
  return { actor, text, signal: extra.signal || '', wait: extra.wait || '' };
}

function interactionSteps(model, kind, writer, observer, noun, actedOn, seenOn, name) {
  const steps = [];
  const writerSignIn = signInText(model, writer.role);
  const observerSignIn = signInText(model, observer.role);
  if (writerSignIn) steps.push(step(writer.id, writerSignIn));
  steps.push(step(writer.id, actionText(kind, actedOn, noun), { signal: name }));
  if (observerSignIn) steps.push(step(observer.id, observerSignIn));
  steps.push(step(observer.id, `Wait for \`${name}\`.`, { wait: name }));
  steps.push(step(observer.id, observeText(kind, seenOn, noun)));
  return steps;
}

function soloText(model, role, screen, noun) {
  const label = `${screen.path} ${screen.title}`;
  if (screen.writes.some((write) => write.method === 'DELETE') || (/\b(admin|delete|remove)\b/i.test(label) && roleAllows(model, role, /\b(delete|remove)\b/))) {
    return actionText('delete', screen.path, noun);
  }
  if (screenMatches(screen, 'create') && (roleAllows(model, role, /\b(create|save|add)\b/) || screen.writes.some((write) => write.method === 'POST'))) {
    return actionText('create', screen.path, noun);
  }
  const title = screen.title && screen.title !== screen.path ? screen.title : 'this screen';
  return `Open \`${screen.path}\` and review ${title}.`;
}

function soloSteps(model, actor, noun) {
  const steps = [];
  const signIn = signInText(model, actor.role);
  if (signIn) steps.push(step(actor.id, signIn));
  const screens = screensFor(model, actor.role).slice(0, 4);
  if (!screens.length) {
    steps.push(step(actor.id, `Open \`/\` and review the ${actor.role} experience.`));
    return steps;
  }
  for (const screen of screens) steps.push(step(actor.id, soloText(model, actor.role, screen, noun)));
  return steps;
}

function buildScenarios(model, groups, specs) {
  const scenarios = [];
  for (const spec of specs) {
    if (spec.kind === 'solo') {
      const actor = actorAt(groups, spec.role, spec.actorIndex);
      const rating = soloRating(model, spec.role);
      const noun = primaryNoun(model);
      scenarios.push({
        ...rating,
        id: slug(`${actor.id}-journey`),
        kind: 'solo',
        interaction: false,
        noun,
        actors: [{ id: actor.id, role: actor.role }],
        steps: soloSteps(model, actor, noun),
        syncs: [],
        effects: [`**${actor.id}** reviews the ${actor.role} screens.`],
      });
      continue;
    }
    if (spec.kind === 'permission') {
      const denied = actorAt(groups, spec.deniedRole, spec.deniedIndex);
      const allowed = actorAt(groups, spec.allowedRole, spec.allowedIndex);
      const rating = permissionRating(new Set([denied.role, allowed.role]).size);
      const steps = [];
      const deniedSignIn = signInText(model, denied.role);
      const allowedSignIn = signInText(model, allowed.role);
      if (deniedSignIn) steps.push(step(denied.id, deniedSignIn));
      steps.push(step(denied.id, `Open \`${spec.screenPath}\` and confirm access is denied.`));
      if (allowedSignIn) steps.push(step(allowed.id, allowedSignIn));
      steps.push(step(allowed.id, `Open \`${spec.screenPath}\` and confirm this role can open it.`));
      scenarios.push({
        ...rating,
        id: slug(`${denied.id}-denied-${spec.screenPath}`),
        kind: 'permission',
        interaction: false,
        noun: primaryNoun(model),
        screenPath: spec.screenPath,
        actors: [{ id: denied.id, role: denied.role }, { id: allowed.id, role: allowed.role }],
        steps,
        syncs: [],
        effects: [`**${denied.id}** is denied \`${spec.screenPath}\`. **${allowed.id}** can open it.`],
      });
      continue;
    }
    const writer = actorAt(groups, spec.writerRole, spec.writerIndex);
    const observer = actorAt(groups, spec.observerRole, spec.observerIndex);
    const actedOn = actionPath(model, writer.role, spec.kind);
    const seenOn = observePath(model, observer.role, actedOn);
    const name = syncName(spec.kind, spec.noun);
    const rating = interactionRating(spec.kind, writer.role, observer.role);
    scenarios.push({
      ...rating,
      id: interactionId(spec.kind, writer, observer, spec.noun),
      kind: spec.kind,
      interaction: true,
      noun: spec.noun,
      screenPath: actedOn,
      actors: [{ id: writer.id, role: writer.role }, { id: observer.id, role: observer.role }],
      steps: interactionSteps(model, spec.kind, writer, observer, spec.noun, actedOn, seenOn, name),
      syncs: [{ name, signal: writer.id, wait: [observer.id] }],
      effects: [effectLine(spec.kind, writer, observer, spec.noun, seenOn)],
    });
  }
  const seen = new Set();
  for (const scenario of scenarios) {
    let id = scenario.id || 'scenario';
    let n = 2;
    const base = id;
    while (seen.has(id)) {
      id = `${base}-${n}`;
      n += 1;
    }
    seen.add(id);
    scenario.id = id;
  }
  return scenarios;
}

export function compareScenarios(a, b) {
  return b.score - a.score
    || b.risk - a.risk
    || b.value - a.value
    || b.coverage - a.coverage
    || a.id.localeCompare(b.id);
}

function scenarioTitle(scenario) {
  const [first, second] = scenario.actors;
  if (scenario.kind === 'invite') return `${first.id} invites ${second.id}`;
  if (scenario.kind === 'delete') return `${first.id} deletes ${scenario.noun} and ${second.id} sees it removed`;
  if (scenario.kind === 'create') return `${first.id} saves ${scenario.noun} and ${second.id} sees it`;
  if (scenario.kind === 'update') return `${first.id} updates ${scenario.noun} and ${second.id} sees the change`;
  if (scenario.kind === 'permission') return `${first.id} is denied ${scenario.screenPath} and ${second.id} is allowed`;
  return `${first.id} covers the ${first.role} screens`;
}

function renderSteps(scenario) {
  const lines = ['### Steps', ''];
  for (const actor of scenario.actors) {
    lines.push(`#### ${actor.id}`, '');
    const mine = scenario.steps.filter((item) => item.actor === actor.id);
    mine.forEach((item, index) => {
      lines.push(`${index + 1}. ${item.text}`);
      if (item.signal) lines.push(`   - Signal: \`${item.signal}\` with \`drive sync signal ${item.signal}\``);
      if (item.wait) lines.push(`   - Wait: \`drive sync wait ${item.wait}\` before the next step`);
    });
    lines.push('');
  }
  return lines;
}

function shotName(rank, actor, index) {
  return `${String(rank).padStart(2, '0')}-${actor}-${index}`;
}

function otherUserPhrase(scenario) {
  if (scenario.kind === 'invite') return 'invite';
  return singular(scenario.noun || 'record');
}

function scenarioFence(scenario) {
  const shots = scenario.steps.map((item, index) => shotName(scenario.rank, item.actor, index + 1));
  const sync = scenario.syncs[0];
  const signalAt = scenario.steps.findIndex((item) => item.signal && sync && item.signal === sync.name);
  return {
    id: scenario.id,
    steps: scenario.steps.map((item, index) => {
      const expect = { errors: 'none' };
      const sawWait = sync && scenario.steps.slice(0, index).some((prev) => prev.actor === item.actor && prev.wait === sync.name);
      if (scenario.interaction && sync && sawWait && !item.wait && !item.signal && item.actor !== sync.signal && signalAt >= 0) {
        expect.fromOtherUser = {
          actor: sync.signal,
          sourceShot: shots[signalAt],
          content: [otherUserPhrase(scenario)],
        };
      }
      return {
        id: `s${index + 1}`,
        slot: item.actor,
        shot: shots[index],
        expect,
      };
    }),
  };
}

export function renderScenarios(scenarios, product) {
  const lines = [
    '# Scenarios',
    '',
    'Generated by `autoqa scenarios` from the app model. Edit this file before execution. This command does not start a run.',
    '',
    'Scenarios are ranked by risk, value, and coverage. Score is risk + value + coverage, and each part is from 1 to 3. Higher scores come first.',
    '',
    'An interaction lists actors, ordered steps per actor, sync points, and the effect across users. Sync points name a signal and the actors who wait. This command does not signal or wait. During a run the signaling slot uses `drive sync signal <name>` and each waiting slot uses `drive sync wait <name>` before opening the screen that should show the effect. Both append to `scenario.log`.',
    '',
    'Each scenario ends with an `autoqa-scenario` block. `autoqa verify` reads that block. Edit the expected text to the product\'s real copy before execution.',
    '',
  ];
  if (product) {
    lines.push(product, '');
  }
  for (const scenario of scenarios) {
    lines.push(`## ${scenario.rank}. ${scenario.id}`, '');
    lines.push(`- Title: ${scenarioTitle(scenario)}`);
    lines.push(`- Id: \`${scenario.id}\``);
    lines.push(`- Kind: ${scenario.kind}`);
    lines.push(`- Rank: ${scenario.rank}`);
    lines.push(`- Risk: ${scenario.risk}`);
    lines.push(`- Value: ${scenario.value}`);
    lines.push(`- Coverage: ${scenario.coverage}`);
    lines.push(`- Score: ${scenario.score}`);
    lines.push(`- Interaction: ${scenario.interaction ? 'yes' : 'no'}`);
    lines.push(`- Actors: ${scenario.actors.map((actor) => actor.id).join(', ')}`);
    lines.push('', '### Actors', '');
    for (const actor of scenario.actors) {
      lines.push(`- **${actor.id}** — slot \`${actor.id}\`, role \`${actor.role}\``);
    }
    lines.push('');
    lines.push(...renderSteps(scenario));
    if (scenario.syncs.length) {
      lines.push('### Sync points', '');
      for (const sync of scenario.syncs) {
        const waiting = sync.wait.map((id) => `**${id}**`).join(', ');
        lines.push(`- \`${sync.name}\`: **${sync.signal}** signals, ${waiting} waits`);
      }
      lines.push('');
    }
    lines.push('### Expected effects', '');
    for (const effect of scenario.effects) lines.push(`- ${effect}`);
    lines.push('');
    lines.push('```autoqa-scenario');
    lines.push(JSON.stringify(scenarioFence(scenario), null, 2));
    lines.push('```', '');
  }
  return `${lines.join('\n').trim()}\n`;
}

function renderJourneys(scenarios, slots, product) {
  const lines = ['# Journeys', ''];
  if (product) lines.push(product, '');
  lines.push(
    'Generated by `autoqa scenarios` from the app model. Edit this file before execution. This command does not start a run.',
    '',
    '## Charters',
    '',
  );
  slots.forEach((slot, index) => {
    lines.push(`${index + 1}. **${slot.id}** (${slot.role}, \`${slot.email}\`): ${slot.journey}`);
  });
  lines.push(
    '',
    '## Scenarios',
    '',
    'Ranked by risk, value, and coverage. Ordered steps and sync points are in `scenarios.md`.',
    '',
  );
  for (const scenario of scenarios) {
    const effect = scenario.effects[0] || scenarioTitle(scenario);
    lines.push(`${scenario.rank}. **${scenario.id}** — score ${scenario.score} (risk ${scenario.risk}, value ${scenario.value}, coverage ${scenario.coverage}). ${effect}`);
  }
  lines.push(
    '',
    '## Action variability',
    '',
    '- Mix keyboard submission and button clicks.',
    '- Reload and use Back before a sync point, then confirm the other actor still sees the effect.',
    '- Try an empty value and a long value when a step saves or sends something.',
    '',
  );
  return lines.join('\n');
}

function renderPersonas(slots) {
  const entries = slots.map((slot) => `    {
      id: ${JSON.stringify(slot.id)},
      port: ${slot.port},
      email: ${JSON.stringify(slot.email)},
      role: ${JSON.stringify(slot.role)},
      seeded: ${slot.seeded ? 'true' : 'false'},
      faultInjected: false,
      journey: ${JSON.stringify(slot.journey)},
    }`).join(',\n');
  return `// Generated by autoqa scenarios from the app model.
// Edit this file before autoqa start. This command does not start a run.
export function defaultSlots() {
  return [
${entries},
  ];
}
`;
}

function journeyFor(slot, scenarios) {
  const scenario = scenarios.find((item) => item.actors.some((actor) => actor.id === slot.id));
  const steps = (scenario?.steps || []).filter((item) => item.actor === slot.id).map((item) => item.text);
  let journey = steps.join(' ') || `Exercise the ${slot.role} paths.`;
  if (journey.length > 280) journey = `${journey.slice(0, 277)}...`;
  return journey;
}

/**
 * Build ranked scenarios and start-ready slots from an app model object or
 * from `app-model.md` text. Does not write files and does not start a run.
 */
export function generateScenarios(model, options = {}) {
  const normalized = normalizeModel(model);
  const roles = roleList(normalized);
  const specs = planSpecs(normalized);
  const { groups, actors } = assignActors(roles, specs);
  const controlPort = Number(options.controlPort ?? 8100);
  const driverBasePort = Number(options.driverBasePort ?? 9701);
  const ports = allocatePorts(actors.length, controlPort, driverBasePort);
  const slots = actors.map((actor, index) => ({
    id: actor.id,
    port: ports[index],
    email: `${actor.id}@autoqa.local`,
    role: actor.role,
    seeded: !isGuestRole(actor.role),
    faultInjected: false,
    journey: '',
  }));
  const scenarios = buildScenarios(normalized, groups, specs).sort(compareScenarios);
  scenarios.forEach((scenario, index) => {
    scenario.rank = index + 1;
    scenario.title = scenarioTitle(scenario);
  });
  for (const scenario of scenarios) {
    if (!scenario.interaction) continue;
    const ids = new Set(scenario.actors.map((actor) => actor.id));
    if (ids.size < 2 || scenario.syncs.length < 1) {
      throw new Error(`interaction ${scenario.id} needs two actors and a sync point`);
    }
  }
  if (!scenarios.some((scenario) => scenario.interaction)) {
    throw new Error('generated scenarios did not include an interaction');
  }
  for (const slot of slots) slot.journey = journeyFor(slot, scenarios);
  return {
    model: normalized,
    scenarios,
    slots,
    scenariosMarkdown: renderScenarios(scenarios, normalized.product),
    journeysMarkdown: renderJourneys(scenarios, slots, normalized.product),
    personasModule: renderPersonas(slots),
  };
}

function resolveProject(options) {
  const hintedDir = path.resolve(options.dir || process.cwd());
  const configPath = options.configPath
    ? path.resolve(process.cwd(), options.configPath)
    : path.join(hintedDir, DEFAULT_CONFIG_FILE);
  return { hintedDir, configPath: fs.existsSync(configPath) ? configPath : null };
}

function resolveModelPath({ baseDir, runDir, modelPath }) {
  if (modelPath) {
    const abs = path.resolve(modelPath);
    if (!fs.existsSync(abs)) throw new Error(`app model not found at ${abs}`);
    return abs;
  }
  const candidates = [];
  if (runDir) candidates.push(path.join(path.resolve(runDir), 'app-model.md'));
  candidates.push(path.join(baseDir, '.autoqa', 'app-model.md'));
  const found = candidates.find((file) => fs.existsSync(file));
  if (!found) {
    throw new Error(`app model not found. Run autoqa discover or pass --model. Looked for ${candidates.join(', ')}`);
  }
  return found;
}

function applyOutput(file, contents, { force = false, scaffold = '' } = {}) {
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  let write = existing == null;
  let reason = existing == null ? 'created' : 'left in place';
  if (existing != null && force) {
    write = true;
    reason = 'replaced';
  } else if (existing != null && scaffold && sameText(existing, scaffold)) {
    write = true;
    reason = 'replaced scaffold';
  }
  const body = write ? contents : existing;
  if (write) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = body.endsWith('\n') ? body : `${body}\n`;
    fs.writeFileSync(file, text, 'utf8');
  }
  return { path: file, written: write, reason, contents: body.endsWith('\n') ? body : `${body}\n` };
}

/**
 * Read the app model and write journeys, personas, and scenarios.
 * Does not start the harness.
 */
export async function scenarios(options = {}) {
  const { hintedDir, configPath } = resolveProject(options);
  let config = null;
  if (configPath) config = await loadConfig(configPath);
  else if (options.configPath) throw new Error(`Config file not found at ${path.resolve(process.cwd(), options.configPath)}`);
  const baseDir = config?.baseDir || hintedDir;
  const modelPath = resolveModelPath({ baseDir, runDir: options.runDir, modelPath: options.modelPath });
  const generated = generateScenarios(fs.readFileSync(modelPath, 'utf8'), {
    controlPort: config?.proxy?.controlPort ?? 8100,
    driverBasePort: config?.proxy?.driverBasePort ?? 9701,
  });
  const journeysPath = config?.docs?.journeys || path.join(baseDir, '.autoqa', 'journeys.md');
  const personasPath = typeof config?.slots === 'string'
    ? path.resolve(baseDir, config.slots)
    : path.join(baseDir, '.autoqa', 'personas.mjs');
  const repoScenarios = path.join(baseDir, '.autoqa', 'scenarios.md');
  const force = Boolean(options.force);
  const outputs = [
    applyOutput(journeysPath, generated.journeysMarkdown, { force, scaffold: INIT_JOURNEYS_TEMPLATE }),
    applyOutput(personasPath, generated.personasModule, { force, scaffold: INIT_PERSONAS_TEMPLATE }),
  ];
  const repo = applyOutput(repoScenarios, generated.scenariosMarkdown, { force });
  outputs.push(repo);
  if (options.runDir) {
    const runFile = path.join(path.resolve(options.runDir), 'scenarios.md');
    if (path.resolve(runFile) !== path.resolve(repoScenarios)) {
      outputs.push(applyOutput(runFile, repo.contents, { force }));
    }
  }
  let slotsNote = '';
  if (config && typeof config.slots !== 'string') {
    slotsNote = `config.slots is not a module path; point slots at ${personasPath} before start loads these personas`;
  }
  return {
    ...generated,
    modelPath,
    baseDir,
    outputs,
    slotsNote,
  };
}

function takeValue(args, index, flag) {
  const value = args[index];
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

export function parseScenariosArgs(args = []) {
  const options = {
    help: false,
    dir: process.cwd(),
    configPath: '',
    runDir: '',
    modelPath: '',
    force: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--dir') options.dir = takeValue(args, ++i, '--dir');
    else if (arg === '--config') options.configPath = takeValue(args, ++i, '--config');
    else if (arg === '--run-dir') options.runDir = takeValue(args, ++i, '--run-dir');
    else if (arg === '--model') options.modelPath = takeValue(args, ++i, '--model');
    else throw new Error(`unknown scenarios argument "${arg}"`);
  }
  return options;
}

export async function cmdScenarios(args = []) {
  const options = parseScenariosArgs(args);
  if (options.help) {
    console.log(SCENARIOS_HELP);
    return null;
  }
  const result = await scenarios(options);
  console.log(`[autoqa] scenarios read ${result.modelPath}`);
  for (const output of result.outputs) {
    if (output.written) console.log(`[autoqa] wrote ${output.path} (${output.reason})`);
    else console.log(`[autoqa] left in place ${output.path}`);
  }
  const interactions = result.scenarios.filter((scenario) => scenario.interaction).length;
  const interactionLabel = interactions === 1 ? 'interaction' : 'interactions';
  console.log(`[autoqa] ${result.scenarios.length} scenarios, ${interactions} ${interactionLabel}, ranked by risk, value, and coverage`);
  if (result.slotsNote) console.log(`[autoqa] ${result.slotsNote}`);
  console.log('[autoqa] edit the journeys, personas, and scenarios before autoqa start. This command does not start a run.');
  return result;
}
