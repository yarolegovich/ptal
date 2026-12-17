import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CONFIG_FILE,
  LEGACY_CONFIG_FILE,
  LEGACY_DOCS_DIR,
  docsPath,
  envWithLegacyFallback,
  isControlApiPath,
  loadConfig,
  resetLegacyWarnings,
  resolveConfigPath,
  resolveDocsDir,
} from '../src/config.mjs';
import { decisionsFile } from '../src/decisions.mjs';
import { scenariosFromMarkdown } from '../src/verify.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('package and CLI brand as ptal', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'ptal');
  assert.equal(pkg.bin.ptal, './bin/ptal.mjs');
  assert.equal(fs.existsSync(path.join(repoRoot, 'bin/ptal.mjs')), true);
  assert.equal(fs.existsSync(path.join(repoRoot, 'bin/autoqa.mjs')), false);
  assert.match(pkg.description, /Please Take Agentic Look/);
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  assert.match(readme, /^# PTAL — Please Take Agentic Look/m);
  assert.match(readme, /Rename from autoqa/);
});

test('resolveConfigPath falls back to legacy autoqa.config.mjs with a warning', async () => {
  const dir = tempDir('ptal-legacy-config-');
  try {
    resetLegacyWarnings();
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      fs.writeFileSync(
        path.join(dir, LEGACY_CONFIG_FILE),
        "export default { name: 'legacy-app', target: { url: 'https://staging.example.test' } };\n",
      );
      const resolved = resolveConfigPath(undefined, dir);
      assert.equal(resolved, path.join(dir, LEGACY_CONFIG_FILE));
      assert.equal(resolveConfigPath(DEFAULT_CONFIG_FILE, dir), path.join(dir, LEGACY_CONFIG_FILE));
      const config = await loadConfig(undefined, dir);
      assert.equal(config.name, 'legacy-app');
      assert.match(warnings.join('\n'), /autoqa\.config\.mjs is deprecated/);
    } finally {
      console.warn = originalWarn;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocsDir and decisionsFile fall back to legacy .autoqa/', () => {
  const dir = tempDir('ptal-legacy-docs-');
  try {
    resetLegacyWarnings();
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      fs.mkdirSync(path.join(dir, LEGACY_DOCS_DIR));
      fs.writeFileSync(path.join(dir, LEGACY_DOCS_DIR, 'decisions.jsonl'), '');
      assert.equal(resolveDocsDir(dir), path.join(dir, LEGACY_DOCS_DIR));
      assert.equal(docsPath(dir, 'decisions.jsonl'), path.join(dir, LEGACY_DOCS_DIR, 'decisions.jsonl'));
      assert.equal(decisionsFile(dir), path.join(dir, LEGACY_DOCS_DIR, 'decisions.jsonl'));
      assert.match(warnings.join('\n'), /\.autoqa\/ is deprecated/);
    } finally {
      console.warn = originalWarn;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('envWithLegacyFallback prefers PTAL_* and warns on AUTOQA_*', () => {
  resetLegacyWarnings();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  const previous = {
    PTAL_WORK_DIR: process.env.PTAL_WORK_DIR,
    AUTOQA_WORK_DIR: process.env.AUTOQA_WORK_DIR,
  };
  try {
    delete process.env.PTAL_WORK_DIR;
    process.env.AUTOQA_WORK_DIR = '/tmp/legacy-autoqa-work';
    assert.equal(envWithLegacyFallback('PTAL_WORK_DIR', 'AUTOQA_WORK_DIR'), '/tmp/legacy-autoqa-work');
    assert.match(warnings.join('\n'), /AUTOQA_WORK_DIR is deprecated/);
    process.env.PTAL_WORK_DIR = '/tmp/ptal-work';
    assert.equal(envWithLegacyFallback('PTAL_WORK_DIR', 'AUTOQA_WORK_DIR'), '/tmp/ptal-work');
  } finally {
    console.warn = originalWarn;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('control API accepts legacy /_autoqa paths', () => {
  assert.equal(isControlApiPath('/_ptal/status', 'status'), true);
  assert.equal(isControlApiPath('/_autoqa/status', 'status'), true);
  assert.equal(isControlApiPath('/_ptal/faults/evaluate', 'faults/evaluate'), true);
  assert.equal(isControlApiPath('/_autoqa/sync/wait', 'sync/wait'), true);
  assert.equal(isControlApiPath('/other', 'status'), false);
});

test('verify still reads legacy autoqa-scenario fences', () => {
  const scenarios = scenariosFromMarkdown(`# Scenarios

\`\`\`autoqa-scenario
{"id":"s1","steps":[{"id":"step-1","slot":"user-primary","shot":"home","expect":{"content":["ok"]}}]}
\`\`\`
`);
  assert.equal(scenarios.length, 1);
  assert.equal(scenarios[0].id, 's1');
});
