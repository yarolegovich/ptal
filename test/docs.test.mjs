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

test('README leads with the 10-minute workflow, then the artifact walkthrough', () => {
  const readme = readRepo('README.md');
  const firstH2 = readme.match(/^## .+$/m)?.[0];
  assert.equal(firstH2, '## Run a QA pass / design review in your repo in 10 minutes');

  const lead = section(readme, 'Run a QA pass / design review in your repo in 10 minutes');
  const installAt = lead.search(/install/i);
  const doctorAt = lead.indexOf('npx ptal doctor');
  const qaAt = lead.indexOf('/ptal qa');
  assert.ok(installAt >= 0 && doctorAt > installAt && qaAt > doctorAt);

  const walkthroughAt = readme.indexOf('## Artifact walkthrough');
  const leadAt = readme.indexOf(firstH2);
  assert.ok(walkthroughAt > leadAt);
  const between = readme.slice(leadAt, walkthroughAt);
  assert.equal(between.includes('\n## '), false);

  for (const file of [
    'app-model.md',
    'scenarios.md',
    'findings.jsonl',
    'timeline.jsonl',
    'report.md',
    'report.html',
    '.ptal/decisions.jsonl',
  ]) {
    assert.ok(readme.includes(file), `walkthrough missing ${file}`);
  }
  assert.match(readme, /!\[[^\]]+\]\(docs\/samples\/report-findings\.png\)/);
  assert.match(readme, /!\[[^\]]+\]\(docs\/samples\/report-decisions\.png\)/);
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

test('CLI reference moved to docs/cli.md and the survey moved to docs/history', () => {
  const readme = readRepo('README.md');
  assert.equal(readme.includes('## CLI Reference'), false);
  assert.equal(fs.existsSync(path.join(repoRoot, 'docs/SURVEY-AND-ARCHITECTURE.md')), false);

  const cli = readRepo('docs/cli.md');
  for (const command of [
    'ptal init',
    'ptal doctor',
    'ptal start',
    'ptal faults',
    'fail-next',
    'ptal capture',
    'ptal dedup',
    'ptal graph',
    'nav-graph.json',
    'ptal skills install',
    'ptal scenarios',
    'ptal workflow',
    'ptal verify',
    'ledger-match',
    'drive',
  ]) {
    assert.ok(cli.includes(command), `docs/cli.md missing ${command}`);
  }

  const survey = readRepo('docs/history/SURVEY-AND-ARCHITECTURE.md');
  assert.match(survey, /Surveyed Agents/);
  assert.match(survey, /Do not run writes against production/);
  assert.match(survey, /storageState/);
  assert.match(readme, /docs\/history\/SURVEY-AND-ARCHITECTURE\.md/);
  assert.match(readme, /docs\/cli\.md/);
});

test('README is enough to integrate a Vite app with an API', () => {
  const readme = readRepo('README.md');
  const vite = section(readme, 'Integrate a Vite + API app');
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
    assert.ok(vite.includes(needle), `Vite section missing ${needle}`);
  }
});

test('README documents review rounds and decisions', () => {
  const readme = readRepo('README.md');
  const rounds = section(readme, 'Review rounds & decisions');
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
    assert.ok(rounds.toLowerCase().includes(needle.toLowerCase()), `review section missing ${needle}`);
  }
});

test('README has a Layout table and AGENTS.md records doc conventions', () => {
  const readme = readRepo('README.md');
  const layout = section(readme, 'Layout');
  for (const needle of ['bin/ptal.mjs', 'src/', 'skills/', 'examples/', 'docs/', 'test/']) {
    assert.ok(layout.includes(needle), `Layout missing ${needle}`);
  }

  const agents = readRepo('AGENTS.md');
  assert.match(agents, /a2a-serve/);
  assert.match(agents, /README is the front door/i);
  assert.match(agents, /Layout table/);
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
  ]) {
    assert.ok(fs.existsSync(path.join(repoRoot, rel)), `missing ${rel}`);
  }

  const landing = readRepo('docs/index.html');
  assert.match(landing, /Please Take Agentic Look/);
  assert.match(landing, /Quickstart/);
  assert.doesNotMatch(landing, /Google/i);
  const css = readRepo('docs/assets/site.css');
  assert.match(css, /prefers-color-scheme/);
  assert.match(css, /color-scheme/);
  for (const page of ['qa.html', 'design.html', 'advocate.html', 'decisions.html', 'examples.html']) {
    const html = readRepo(`docs/${page}`);
    assert.doesNotMatch(html, /Google/i);
    assert.match(html, /PTAL/);
  }
});
