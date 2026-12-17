import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { cmdInit } from '../src/harness.mjs';
import { routes, roles } from '../examples/catalog/src/router.mjs';
import {
  BRAND_RUBRIC_TEMPLATE,
  crawl,
  discover,
  inspect,
  isWriteMethod,
  parseOpenApi,
} from '../src/discover.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalogRoot = path.join(repoRoot, 'examples', 'catalog');
const binPath = path.join(repoRoot, 'bin', 'ptal.mjs');

const VISIT_ORDER = ['/', '/login', '/items', '/settings', '/admin', '/items/new'];
const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

function copyCatalog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-catalog-'));
  fs.cpSync(catalogRoot, dir, { recursive: true });
  return dir;
}

function screenSection(markdown, routePath) {
  const marker = `### \`${routePath}\` —`;
  const start = markdown.indexOf(marker);
  assert.ok(start >= 0, `missing screen ${routePath}`);
  const rest = markdown.slice(start);
  const nextScreen = rest.indexOf('\n### ', marker.length);
  const nextHeading = rest.indexOf('\n## ', marker.length);
  let cut = rest.length;
  if (nextScreen !== -1) cut = Math.min(cut, nextScreen);
  if (nextHeading !== -1) cut = Math.min(cut, nextHeading);
  return rest.slice(0, cut);
}

function memoryFetch(pages, calls) {
  return async (url, init) => {
    const method = String(init?.method || 'GET').toUpperCase();
    const pathname = new URL(url).pathname.replace(/\/$/, '') || '/';
    calls.push({ method, path: pathname === '' ? '/' : pathname });
    if (method !== 'GET') throw new Error(`refusing ${method}`);
    const body = pages[pathname];
    return {
      status: body == null ? 404 : 200,
      headers: { get() { return null; } },
      async text() {
        return body ?? 'not found';
      },
    };
  };
}

test('inspect lists visible controls and does not follow writes, hidden links, or off-site URLs', () => {
  const html = `<title>Home</title>
    <a href="/items">Items</a>
    <div hidden><a href="/secret">Secret</a></div>
    <a href="/api/items" data-method="POST">Create</a>
    <form action="/api/search" method="post">
      <input type="hidden" name="csrf" value="x">
      <input type="search" aria-label="Search" placeholder="Find">
      <button type="submit" disabled>Search</button>
    </form>
    <a href="https://example.com/docs">Docs</a>
    <a href="javascript:void(0)">Nope</a>
    <a href="/disabled-page" aria-disabled="true">Disabled</a>`;
  const page = inspect(html, 'http://127.0.0.1:9/');
  assert.equal(page.title, 'Home');
  assert.deepEqual(
    page.controls.map((control) => control.role),
    ['link', 'link', 'search', 'button', 'link', 'link', 'link'],
  );
  assert.equal(page.controls[2].ariaLabel, 'Search');
  assert.equal(page.controls[3].disabled, true);
  assert.equal(page.links.some((link) => link.path === '/secret'), false);
  assert.equal(page.links.some((link) => String(link.href).includes('javascript:')), false);
  const items = page.links.find((link) => link.path === '/items');
  assert.equal(items.follow, true);
  assert.equal(items.method, 'GET');
  const create = page.links.find((link) => link.path === '/api/items');
  assert.equal(create.follow, false);
  assert.equal(create.method, 'POST');
  const docs = page.links.find((link) => link.external);
  assert.equal(docs.follow, false);
  const disabled = page.links.find((link) => link.path === '/disabled-page');
  assert.equal(disabled.follow, false);
  assert.equal(page.forms.some((form) => form.method === 'POST' && form.path === '/api/search' && form.follow === false), true);
  assert.equal(isWriteMethod('POST'), true);
  assert.equal(isWriteMethod('GET'), false);
});

test('crawl is breadth-first, stops at the depth bound, and never requests a write', async () => {
  const pages = {
    '/': '<title>Home</title><a href="/a">A</a><a href="/b">B</a><a href="/nope" data-method="POST">Write</a><form action="/api/save" method="post"><button>Save</button></form>',
    '/a': '<title>A</title><a href="/a/deep">Deep</a>',
    '/b': '<title>B</title><a href="/b/deep">Deep</a>',
    '/a/deep': '<title>Deep A</title>',
    '/b/deep': '<title>Deep B</title>',
  };
  const calls = [];
  const crawled = await crawl({
    baseUrl: 'http://127.0.0.1:9/',
    depth: 1,
    fetchImpl: memoryFetch(pages, calls),
  });
  assert.deepEqual(crawled.pages.map((page) => page.path), ['/', '/a', '/b']);
  assert.deepEqual(crawled.pages.map((page) => page.depth), [0, 1, 1]);
  assert.ok(calls.every((call) => call.method === 'GET'));
  assert.deepEqual(calls.map((call) => call.path), ['/', '/a', '/b']);
  assert.deepEqual(
    crawled.skippedWrites.map((item) => `${item.method} ${item.path}`),
    ['POST /api/save', 'POST /nope'],
  );

  const callsAtZero = [];
  const shallow = await crawl({
    baseUrl: 'http://127.0.0.1:9/',
    depth: 0,
    fetchImpl: memoryFetch(pages, callsAtZero),
  });
  assert.deepEqual(shallow.pages.map((page) => page.path), ['/']);
  assert.deepEqual(callsAtZero.map((call) => call.path), ['/']);
});

test('the example app model lists every route and role, and the crawl sends no write method', async () => {
  const dir = copyCatalog();
  const custom = '# Custom brand\n\nKeep this.\n';
  const rubric = path.join(dir, '.ptal', 'brand-rubric.md');
  fs.writeFileSync(rubric, custom);
  try {
    const result = await discover({ configPath: path.join(dir, 'ptal.config.mjs') });
    assert.deepEqual(result.pages.map((page) => page.path), VISIT_ORDER);
    assert.deepEqual(routes.map((route) => route.path).sort(), [...VISIT_ORDER].sort());
    assert.deepEqual(
      result.serverRequests.map((request) => `${request.method} ${request.path}`),
      VISIT_ORDER.map((routePath) => `GET ${routePath}`),
    );
    assert.ok(result.requests.every((request) => request.method === 'GET'));
    assert.equal(result.requests.some((request) => WRITE_METHODS.includes(request.method)), false);
    assert.equal(result.serverRequests.some((request) => WRITE_METHODS.includes(request.method)), false);
    for (const method of WRITE_METHODS) {
      assert.ok(
        result.skippedWrites.some((item) => item.method === method),
        `expected to notice a ${method} and not send it`,
      );
    }
    assert.deepEqual(
      result.skippedWrites.map((item) => `${item.method} ${item.path}`),
      [
        'DELETE /api/items/1',
        'PATCH /api/settings',
        'POST /api/auth/login',
        'POST /api/items',
        'POST /api/search',
        'PUT /api/items/1',
      ],
    );

    const markdown = fs.readFileSync(path.join(dir, '.ptal', 'app-model.md'), 'utf8');
    assert.equal(markdown, result.markdown);
    assert.match(markdown, /shared list of items/);
    assert.match(markdown, /## Screens/);
    assert.match(markdown, /## Entities/);
    assert.match(markdown, /## Roles/);
    assert.match(markdown, /## Permissions/);
    assert.match(markdown, /## Key states/);
    assert.match(markdown, /## API/);
    assert.match(markdown, /Write methods sent: 0/);
    assert.match(markdown, /\*\*Item\*\*/);
    assert.match(markdown, /\*\*Account\*\*/);
    assert.match(markdown, /browse the catalog/);
    assert.match(markdown, /admin forbidden/);

    const rolesSection = markdown.split('## Roles')[1].split('\n## ')[0];
    for (const role of roles) assert.match(rolesSection, new RegExp(`^- ${role}$`, 'm'));
    assert.deepEqual([...rolesSection.matchAll(/^- (\S+)/gm)].map((match) => match[1]), [...roles]);

    const headings = [...markdown.matchAll(/^### `([^`]+)`/gm)].map((match) => match[1]);
    assert.deepEqual(headings, VISIT_ORDER);
    for (const route of routes) {
      const section = screenSection(markdown, route.path);
      assert.match(section, /Visited: yes/);
      for (const role of route.roles) assert.match(section, new RegExp(`Roles:.*\\b${role}\\b`));
    }
    assert.match(screenSection(markdown, '/'), /@1 link "Sign in"/);
    assert.match(screenSection(markdown, '/'), /POST \/api\/search/);
    assert.equal(markdown.includes('/secret'), false);
    assert.match(screenSection(markdown, '/'), /not sent \(GET\) \/disabled-page/);
    assert.equal(result.serverRequests.some((request) => request.path === '/secret' || request.path === '/disabled-page'), false);

    const ops = parseOpenApi(fs.readFileSync(path.join(catalogRoot, 'api', 'openapi.yaml'), 'utf8'));
    assert.ok(ops.length >= 8);
    for (const op of ops) assert.ok(markdown.includes(`${op.method} ${op.path}`), `${op.method} ${op.path}`);
    for (const file of ['README.md', 'src/router.mjs', 'api/openapi.yaml', '.ptal/personas.mjs']) {
      assert.ok(markdown.includes(file), file);
    }

    assert.equal(fs.readFileSync(rubric, 'utf8'), custom);
    assert.equal(result.brandRubricCreated, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a shallow crawl still lists source routes and roles, and scaffolds a missing brand rubric', async () => {
  const dir = copyCatalog();
  const rubric = path.join(dir, '.ptal', 'brand-rubric.md');
  const runDir = path.join(dir, 'run');
  fs.rmSync(rubric, { force: true });
  try {
    const result = await discover({
      configPath: path.join(dir, 'ptal.config.mjs'),
      depth: 0,
      runDir,
    });
    assert.deepEqual(result.pages.map((page) => page.path), ['/']);
    assert.deepEqual(result.serverRequests.map((request) => request.path), ['/']);
    assert.ok(result.serverRequests.every((request) => request.method === 'GET'));
    const markdown = result.markdown;
    for (const route of routes) {
      const section = screenSection(markdown, route.path);
      assert.match(section, route.path === '/' ? /Visited: yes/ : /Visited: no/);
    }
    const rolesSection = markdown.split('## Roles')[1].split('\n## ')[0];
    for (const role of roles) assert.match(rolesSection, new RegExp(`^- ${role}$`, 'm'));
    assert.equal(fs.readFileSync(path.join(runDir, 'app-model.md'), 'utf8'), markdown);
    assert.equal(fs.readFileSync(path.join(dir, '.ptal', 'app-model.md'), 'utf8'), markdown);
    assert.equal(result.brandRubricCreated, true);
    assert.equal(fs.readFileSync(rubric, 'utf8'), BRAND_RUBRIC_TEMPLATE);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('discover refuses to crawl when GET is listed as a write method', async () => {
  const calls = [];
  await assert.rejects(
    () => crawl({
      baseUrl: 'http://127.0.0.1:9/',
      writeMethods: ['GET', 'POST'],
      fetchImpl: memoryFetch({ '/': '<title>Home</title>' }, calls),
    }),
    /GET is listed as a write method/,
  );
  assert.equal(calls.length, 0);
});

test('init scaffolds the brand rubric and discover is on the CLI', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-discover-init-'));
  try {
    await cmdInit(['--dir', dir]);
    const rubric = fs.readFileSync(path.join(dir, '.ptal', 'brand-rubric.md'), 'utf8');
    assert.equal(rubric, BRAND_RUBRIC_TEMPLATE);
    const cfg = fs.readFileSync(path.join(dir, 'ptal.config.mjs'), 'utf8');
    assert.match(cfg, /brandRubric: '\.\/\.ptal\/brand-rubric\.md'/);

    const help = spawnSync(process.execPath, [binPath, 'help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /discover \[--config <path>\]/);
    assert.match(help.stdout, /GET only/);

    const commandHelp = spawnSync(process.execPath, [binPath, 'discover', '--help'], { encoding: 'utf8' });
    assert.equal(commandHelp.status, 0, commandHelp.stderr);
    assert.match(commandHelp.stdout, /never sent/);

    const bad = spawnSync(process.execPath, [binPath, 'discover', '--depth', '-1'], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--depth expects an integer/);

    const skill = fs.readFileSync(path.join(repoRoot, 'skills', 'ptal', 'SKILL.md'), 'utf8');
    assert.match(skill, /Read the target README, the router definitions, and the API schema/);
    assert.match(skill, /npx ptal discover --run-dir <runDir>/);
    assert.match(skill, /using inspect/);
    assert.match(skill, /write method/);
    assert.match(skill, /\.ptal\/brand-rubric\.md/);
    assert.match(skill, /app-model\.md/);

    const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
    assert.match(readme, /ptal discover/);
    assert.match(readme, /examples\/catalog/);
    const artifacts = fs.readFileSync(path.join(repoRoot, 'docs/artifacts.md'), 'utf8');
    assert.match(artifacts, /ptal discover/);
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    assert.equal(pkg.exports['./discover'], './src/discover.mjs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('discover CLI writes the example model and reports zero writes', () => {
  const dir = copyCatalog();
  try {
    const runDir = path.join(dir, 'run');
    const result = spawnSync(
      process.execPath,
      [binPath, 'discover', '--config', path.join(dir, 'ptal.config.mjs'), '--run-dir', runDir],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /6 pages, 6 GET, 0 writes/);
    assert.match(result.stdout, /brand rubric left in place/);
    const model = fs.readFileSync(path.join(dir, '.ptal', 'app-model.md'), 'utf8');
    assert.equal(fs.readFileSync(path.join(runDir, 'app-model.md'), 'utf8'), model);
    for (const route of routes) assert.match(model, new RegExp(`### \`${route.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\``));
    for (const role of roles) assert.match(model.split('## Roles')[1], new RegExp(`^- ${role}$`, 'm'));
    assert.match(model, /Write methods sent: 0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
