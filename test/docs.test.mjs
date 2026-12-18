import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRepo(rel) {
  return fs.readFileSync(path.join(repoRoot, rel), 'utf8');
}

function section(markdown, heading) {
  const part = markdown.split(/^## /m).find((block) => block.startsWith(`${heading}\n`));
  assert.ok(part, `missing section ${heading}`);
  return part;
}

function heading1(markdown, title) {
  assert.ok(markdown.startsWith(`# ${title}\n`) || markdown.includes(`\n# ${title}\n`), `missing H1 ${title}`);
}

test('README is a short front door with quickstart and docs links', () => {
  const readme = readRepo('README.md');
  const lines = readme.split('\n').length;
  assert.ok(lines >= 40 && lines <= 80, `README should be ~40–80 lines, got ${lines}`);
  assert.match(readme, /^# PTAL — Please Take Agentic Look/m);

  const firstH2 = readme.match(/^## .+$/m)?.[0];
  assert.equal(firstH2, '## Quickstart');

  const lead = section(readme, 'Quickstart');
  const installAt = lead.indexOf('https://github.com/yarolegovich/ptal');
  const qaAt = lead.indexOf('/ptal qa');
  const doctorAt = lead.indexOf('npx ptal doctor');
  assert.ok(installAt >= 0 && qaAt > installAt && doctorAt > qaAt);
  assert.match(readme, /\/ptal design/);
  assert.match(readme, /\/ptal redesign/);
  assert.match(readme, /\/ptal mind-map/);

  assert.match(readme, /https:\/\/yarolegovich\.github\.io\/ptal\//);
  assert.match(readme, /docs\/cli\.md/);
  assert.match(readme, /docs\/history\/SURVEY-AND-ARCHITECTURE\.md/);
  assert.match(readme, /docs\/rename\.md/);
  assert.equal(readme.includes('## CLI Reference'), false);
  assert.equal(readme.includes('](docs/quickstart.html)'), false);
  assert.equal(fs.existsSync(path.join(repoRoot, 'docs/SURVEY-AND-ARCHITECTURE.md')), false);
});

test('artifact walkthrough and sample report live under docs/', () => {
  const artifacts = readRepo('docs/artifacts.md');
  heading1(artifacts, 'Artifact walkthrough');
  for (const file of [
    'app-model.md',
    'scenarios.md',
    'findings.jsonl',
    'timeline.jsonl',
    'report.md',
    'report.html',
    '.ptal/decisions.jsonl',
  ]) {
    assert.ok(artifacts.includes(file), `artifacts.md missing ${file}`);
  }
  assert.match(artifacts, /!\[[^\]]+\]\(samples\/report-findings\.png\)/);
  assert.match(artifacts, /!\[[^\]]+\]\(samples\/report-decisions\.png\)/);
  for (const image of ['docs/samples/report-findings.png', 'docs/samples/report-decisions.png']) {
    const bytes = fs.readFileSync(path.join(repoRoot, image));
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${image} is a png`);
    assert.ok(bytes.length > 5000, `${image} is empty`);
  }
  const sample = readRepo('docs/samples/report.html');
  assert.match(sample, /Accepted/);
  assert.match(sample, /Previously decided/);
  assert.doesNotMatch(sample, /<(?:img|script|link)\b[^>]+(?:src|href)="https?:/i);
});

test('CLI reference and survey stay under docs/', () => {
  const cli = readRepo('docs/cli.md');
  for (const command of [
    'ptal init',
    'ptal doctor',
    'ptal skills install',
    'ptal start',
    'ptal stop',
    'ptal faults',
    'fail-next',
    'ptal capture',
    '--from-shots',
    'nav-graph.json',
    'ptal timeline',
    'ptal decisions',
    'ptal report',
    'ptal mind-map',
    'drive',
  ]) {
    assert.ok(cli.includes(command), `docs/cli.md missing ${command}`);
  }

  const survey = readRepo('docs/history/SURVEY-AND-ARCHITECTURE.md');
  assert.match(survey, /Surveyed Agents/);
  assert.match(survey, /Do not run writes against production/);
  assert.match(survey, /storageState/);
});

test('Vite + API integrate guide lives in docs/vite-api.md', () => {
  const vite = readRepo('docs/vite-api.md');
  heading1(vite, 'Integrate a Vite + API app');
  for (const needle of [
    'npx ptal init',
    "mode: 'proxy'",
    'http://127.0.0.1:5173',
    'http://127.0.0.1:8080',
    "health: '/healthz'",
    'apiPrefixes',
    '/api/',
    'fetch(path',
    'journeys.md',
    'by-design.md',
    'faultInjected',
    'npx ptal doctor',
    '/ptal qa',
    "host: '127.0.0.1'",
    'strictPort: true',
  ]) {
    assert.ok(vite.includes(needle), `vite-api.md missing ${needle}`);
  }
});

test('review rounds & decisions live in docs/review-rounds.md', () => {
  const rounds = readRepo('docs/review-rounds.md');
  heading1(rounds, 'Review rounds & decisions');
  for (const needle of [
    '.ptal/decisions.jsonl',
    'human:',
    'Solution advocate',
    'Adjudication',
    'accept-modified',
    'needs-evidence',
    'reopen',
    'direction',
    'append-only',
    'separate subagent',
  ]) {
    assert.ok(rounds.toLowerCase().includes(needle.toLowerCase()), `review-rounds.md missing ${needle}`);
  }
});

test('layout map and AGENTS.md record the short-README contract', () => {
  const layout = readRepo('docs/layout.md');
  for (const needle of ['bin/ptal.mjs', 'src/', 'skills/', 'examples/', 'docs/', 'test/']) {
    assert.ok(layout.includes(needle), `layout.md missing ${needle}`);
  }

  const agents = readRepo('AGENTS.md');
  assert.match(agents, /a2a-serve/);
  assert.match(agents, /short front door/i);
  assert.match(agents, /80/);
  assert.match(agents, /docs\//);
  assert.match(agents, /No third-party brand name-drops/);
});

test('docs site landing and topic pages exist for GitHub Pages', () => {
  for (const rel of [
    'docs/index.html',
    'docs/quickstart.html',
    'docs/qa.html',
    'docs/design.html',
    'docs/advocate.html',
    'docs/decisions.html',
    'docs/examples.html',
    'docs/assets/site.css',
    'docs/.nojekyll',
    'docs/artifacts.md',
    'docs/vite-api.md',
    'docs/review-rounds.md',
    'docs/install.md',
    'docs/direct-mode.md',
    'docs/budget.md',
    'docs/layout.md',
    'docs/rename.md',
  ]) {
    assert.ok(fs.existsSync(path.join(repoRoot, rel)), `missing ${rel}`);
  }

  const landing = readRepo('docs/index.html');
  assert.match(landing, /Please Take Agentic Look/);
  assert.match(landing, /Quickstart/);
  assert.doesNotMatch(landing, /Google/i);
  assert.doesNotMatch(landing, /href="\.\.\/README\.md"/);
  const css = readRepo('docs/assets/site.css');
  assert.match(css, /prefers-color-scheme/);
  assert.match(css, /color-scheme/);
  for (const page of ['index.html', 'quickstart.html', 'qa.html', 'design.html', 'advocate.html', 'decisions.html', 'examples.html']) {
    const html = readRepo(`docs/${page}`);
    assert.doesNotMatch(html, /Google/i);
    assert.doesNotMatch(html, /href="(?!https?:)[^"]+\.md"/, `${page} should not link to raw relative .md files under .nojekyll`);
    assert.match(html, /PTAL/);
  }
});
