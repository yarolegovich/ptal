import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ALLOWED_SKILL_TARGETS,
  canonicalSkillTarget,
  installSkills,
  listBundledSkills,
  packageRootFrom,
} from '../src/skills.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(repoRoot, 'bin/ptal.mjs');

function tempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-skills-'));
}

function runCli(args, cwd) {
  return spawnSync(process.execPath, [binPath, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, rel), 'utf8'));
}

test('package root resolves from the skills module inside src/', () => {
  const moduleUrl = pathToFileURL(path.join(repoRoot, 'src/skills.mjs')).href;
  assert.equal(packageRootFrom(moduleUrl), repoRoot);
});

test('canonical skill targets accept only the two project skill directories', () => {
  const cwd = '/work/app';
  assert.equal(canonicalSkillTarget('.claude/skills', cwd), '.claude/skills');
  assert.equal(canonicalSkillTarget('./.agents/skills/', cwd), '.agents/skills');
  assert.equal(canonicalSkillTarget('/work/app/.claude/skills', cwd), '.claude/skills');
  assert.equal(canonicalSkillTarget('/work/app/.agents/skills', cwd), '.agents/skills');

  assert.throws(
    () => canonicalSkillTarget('.cursor/skills', cwd),
    /unsupported skills target/,
  );
  assert.throws(
    () => canonicalSkillTarget('../.claude/skills', cwd),
    /unsupported skills target/,
  );
  assert.throws(
    () => canonicalSkillTarget('/work/other/.claude/skills', cwd),
    /unsupported skills target/,
  );
});

test('skills install copies every bundled skill and can target one directory', () => {
  const project = tempProject();
  try {
    fs.mkdirSync(path.join(project, 'skills/decoy'), { recursive: true });
    fs.writeFileSync(path.join(project, 'skills/decoy/SKILL.md'), 'decoy\n');
    fs.mkdirSync(path.join(project, '.claude/skills/unrelated'), { recursive: true });
    fs.writeFileSync(path.join(project, '.claude/skills/unrelated/SKILL.md'), 'keep\n');

    const installed = installSkills({ dir: project });
    assert.deepEqual(
      installed.map((group) => group.target),
      ALLOWED_SKILL_TARGETS,
    );

    for (const target of ALLOWED_SKILL_TARGETS) {
      for (const name of ['ptal', 'ptal-e2e', 'ptal-cuj', 'ptal-design', 'ptal-redesign', 'ptal-mind-map', 'ptal-advocate', 'ptal-adjudicate', 'ptal-verify']) {
        const dest = path.join(project, target, name, 'SKILL.md');
        const src = path.join(repoRoot, 'skills', name, 'SKILL.md');
        assert.equal(fs.readFileSync(dest, 'utf8'), fs.readFileSync(src, 'utf8'));
      }
    }

    const reportRef = path.join(project, '.claude/skills/ptal/references/report-format.md');
    assert.equal(
      fs.readFileSync(reportRef, 'utf8'),
      fs.readFileSync(path.join(repoRoot, 'skills/ptal/references/report-format.md'), 'utf8'),
    );
    const rubric = path.join(project, '.claude/skills/ptal-cuj/references/triage-rubric.md');
    assert.equal(
      fs.readFileSync(rubric, 'utf8'),
      fs.readFileSync(path.join(repoRoot, 'skills/ptal-cuj/references/triage-rubric.md'), 'utf8'),
    );
    assert.equal(fs.readFileSync(path.join(project, '.claude/skills/unrelated/SKILL.md'), 'utf8'), 'keep\n');
    assert.equal(fs.existsSync(path.join(project, '.claude/skills/decoy')), false);

    fs.writeFileSync(path.join(project, '.agents/skills/ptal-cuj/EXTRA.txt'), 'stale\n');
    installSkills({ dir: project, targets: ['.agents/skills'] });
    assert.equal(fs.existsSync(path.join(project, '.agents/skills/ptal-cuj/EXTRA.txt')), false);
    assert.equal(fs.existsSync(path.join(project, '.claude/skills/ptal-cuj/SKILL.md')), true);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('CLI skills install defaults to both targets and honors --target and --dir', () => {
  const project = tempProject();
  try {
    const both = runCli(['skills', 'install', '--dir', project], repoRoot);
    assert.equal(both.status, 0, both.stderr);
    assert.match(both.stdout, /installed 9 skills into \.claude\/skills/);
    assert.match(both.stdout, /\.claude\/skills\/ptal$/m);
    assert.match(both.stdout, /\.claude\/skills\/ptal-e2e/);
    assert.match(both.stdout, /\.claude\/skills\/ptal-cuj/);
    assert.match(both.stdout, /\.claude\/skills\/ptal-design/);
    assert.match(both.stdout, /\.claude\/skills\/ptal-redesign/);
    assert.match(both.stdout, /\.claude\/skills\/ptal-advocate/);
    assert.match(both.stdout, /\.claude\/skills\/ptal-adjudicate/);
    assert.match(both.stdout, /\.claude\/skills\/ptal-mind-map/);
    assert.match(both.stdout, /installed 9 skills into \.agents\/skills/);
    assert.match(both.stdout, /\.agents\/skills\/ptal-verify/);
    assert.match(both.stdout, /\.agents\/skills\/ptal-design/);

    const only = tempProject();
    try {
      const claude = runCli(['skills', 'install', '--dir', only, '--target', '.claude/skills'], repoRoot);
      assert.equal(claude.status, 0, claude.stderr);
      assert.equal(fs.existsSync(path.join(only, '.claude/skills/ptal-design/SKILL.md')), true);
      assert.equal(fs.existsSync(path.join(only, '.agents/skills')), false);

      const agents = runCli(
        ['skills', 'install', '--target', '.agents/skills', '--target', '.agents/skills'],
        only,
      );
      assert.equal(agents.status, 0, agents.stderr);
      assert.equal(fs.existsSync(path.join(only, '.agents/skills/ptal-cuj/SKILL.md')), true);
      const installLines = agents.stdout.split('\n').filter((line) => line.startsWith('[ptal] installed'));
      assert.equal(installLines.length, 1);
    } finally {
      fs.rmSync(only, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('CLI rejects unknown skill targets and unknown subcommands', () => {
  const badTarget = runCli(['skills', 'install', '--target', '.cursor/skills'], repoRoot);
  assert.equal(badTarget.status, 1);
  assert.match(badTarget.stderr, /unsupported skills target/);

  const missing = runCli(['skills', 'install', '--target'], repoRoot);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--target requires/);

  const unknown = runCli(['skills', 'publish'], repoRoot);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown skills command/);

  const help = runCli(['skills', 'install', '--help'], repoRoot);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--target \.claude\/skills\|\.agents\/skills/);

  const top = runCli(['--help'], repoRoot);
  assert.equal(top.status, 0, top.stderr);
  assert.match(top.stdout, /skills install \[--target/);
});

test('Claude Code plugin manifest bundles the packaged skills', () => {
  const pkg = readJson('package.json');
  const manifest = readJson('.claude-plugin/plugin.json');
  assert.equal(manifest.name, 'ptal');
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.license, 'MIT');
  assert.equal(typeof manifest.description, 'string');
  assert.match(manifest.description, /skill/i);
  assert.equal(manifest.author?.name?.length > 0, true);
  assert.equal(manifest.skills, undefined);

  const skills = listBundledSkills(path.join(repoRoot, 'skills'));
  assert.deepEqual(
    skills.map((skill) => skill.name),
    ['ptal', 'ptal-adjudicate', 'ptal-advocate', 'ptal-cuj', 'ptal-design', 'ptal-e2e', 'ptal-mind-map', 'ptal-redesign', 'ptal-verify'],
  );
  for (const skill of skills) {
    assert.equal(fs.existsSync(path.join(skill.path, 'SKILL.md')), true);
  }
});

test('package metadata installs the CLI, library, skills, and plugin manifest', () => {
  const pkg = readJson('package.json');
  assert.equal(pkg.bin.ptal, './bin/ptal.mjs');
  assert.equal(pkg.type, 'module');
  assert.match(fs.readFileSync(binPath, 'utf8'), /^#!\/usr\/bin\/env node/);
  for (const entry of ['bin/', 'src/', 'skills/', '.claude-plugin/']) {
    assert.equal(pkg.files.includes(entry), true, `files missing ${entry}`);
  }

  const packed = spawnSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(packed.status, 0, packed.stderr);
  const payload = JSON.parse(packed.stdout);
  const listing = Array.isArray(payload) ? payload[0] : payload;
  const files = listing.files.map((file) => (typeof file === 'string' ? file : file.path));
  for (const required of [
    'package.json',
    'bin/ptal.mjs',
    'src/skills.mjs',
    'src/harness.mjs',
    'skills/ptal/SKILL.md',
    'skills/ptal-e2e/SKILL.md',
    'skills/ptal/references/report-format.md',
    'src/constants.mjs',
    'src/findings.mjs',
    'src/rejections.mjs',
    'skills/ptal-advocate/SKILL.md',
    'skills/ptal-adjudicate/SKILL.md',
    'src/ui-hub.mjs',
    'src/ui-shared.mjs',
    'skills/ptal-cuj/SKILL.md',
    'skills/ptal-cuj/references/triage-rubric.md',
    'skills/ptal-design/SKILL.md',
    'skills/ptal-design/references/rubric.md',
    'skills/ptal-redesign/SKILL.md',
    'skills/ptal-mind-map/SKILL.md',
    'skills/ptal-verify/SKILL.md',
    '.claude-plugin/plugin.json',
  ]) {
    assert.equal(files.includes(required), true, `tarball missing ${required}`);
  }
  assert.equal(files.some((file) => file.startsWith('test/')), false);
  assert.equal(files.some((file) => file.startsWith('docs/')), false);
});

test('docs install guide documents the three-command fresh-repo setup', () => {
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const quickstart = readme.split(/^## /m).find((section) => section.startsWith('Quickstart\n'));
  assert.ok(quickstart, 'README has a Quickstart section');
  assert.match(quickstart, /npm i -D github:yarolegovich\/ptal/);
  assert.match(quickstart, /npx ptal skills install/);
  assert.match(quickstart, /npx ptal init/);

  const install = fs.readFileSync(path.join(repoRoot, 'docs/install.md'), 'utf8');
  assert.match(install, /^# Install/m);
  const commands = [...install.matchAll(/^(?:npm i -D github:yarolegovich\/ptal|npx ptal skills install|npx ptal init)$/gm)].map(
    (match) => match[0],
  );
  assert.deepEqual(commands, [
    'npm i -D github:yarolegovich/ptal',
    'npx ptal skills install',
    'npx ptal init',
  ]);
  assert.match(install, /--registry/);
  assert.match(install, /\.claude\/skills/);
  assert.match(install, /\.agents\/skills/);
});

test('installSkills refuses symlinks escaping projectDir (F-0018)', () => {
  const project = tempProject();
  const outside = tempProject();
  try {
    fs.symlinkSync(outside, path.join(project, '.claude'));
    assert.throws(
      () => installSkills({ dir: project, targets: ['.claude/skills'] }),
      /refusing to write outside/,
    );
    assert.equal(fs.existsSync(path.join(outside, 'skills')), false);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
