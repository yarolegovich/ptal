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
  const doctorAt = lead.indexOf('npx autoqa doctor');
  const qaAt = lead.indexOf('/autoqa qa');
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
    '.autoqa/decisions.jsonl',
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
    'autoqa init',
    'autoqa doctor',
    'autoqa start',
    'autoqa faults',
    'fail-next',
    'autoqa capture',
    'autoqa dedup',
    'autoqa graph',
    'nav-graph.json',
    'autoqa skills install',
    'autoqa scenarios',
    'autoqa workflow',
    'autoqa verify',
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
    'npx autoqa init',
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
    'npx autoqa doctor',
    '/autoqa qa',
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
    '.autoqa/decisions.jsonl',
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
