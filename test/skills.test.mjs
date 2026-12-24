import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  AGENT_PLUGINS_SCHEMA,
  ALLOWED_MANIFEST_KEYS,
  syncPlugin,
} from '../scripts/sync-plugin.mjs';
import {
  ALLOWED_SKILL_TARGETS,
  LEGACY_SKILL_NAMES,
  canonicalSkillTarget,
  installSkills,
  listBundledSkills,
  packageRootFrom,
} from '../src/skills.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(repoRoot, 'bin/ptal.mjs');

const WORKFLOW_SKILLS = ['ptal', 'ptal-design', 'ptal-e2e', 'ptal-mind-map', 'ptal-redesign'];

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

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  assert.ok(match, 'SKILL.md must begin with YAML frontmatter');
  const fields = {};
  const lines = match[1].split(/\r?\n/);
  let currentKey = null;
  let blockLines = [];
  const flush = () => {
    if (currentKey) {
      fields[currentKey] = blockLines.join(' ').trim();
      currentKey = null;
      blockLines = [];
    }
  };
  for (const line of lines) {
    if (currentKey && (/^\s+/.test(line) || line === '')) {
      blockLines.push(line.trim());
      continue;
    }
    flush();
    const kv = line.match(/^([a-z0-9-]+):\s*(.*)$/);
    assert.ok(kv, `unexpected frontmatter line: ${line}`);
    const [, key, rawValue] = kv;
    if (rawValue === '>-' || rawValue === '>' || rawValue === '|-' || rawValue === '|') {
      currentKey = key;
      blockLines = [];
    } else {
      fields[key] = rawValue.replace(/^['"]|['"]$/g, '').trim();
    }
  }
  flush();
  return fields;
}

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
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

test('skills install copies all 5 self-contained workflow skills, prunes legacy role skills, and preserves unrelated skills', () => {
  const project = tempProject();
  try {
    fs.mkdirSync(path.join(project, 'skills/decoy'), { recursive: true });
    fs.writeFileSync(path.join(project, 'skills/decoy/SKILL.md'), 'decoy\n');
    fs.mkdirSync(path.join(project, '.claude/skills/unrelated'), { recursive: true });
    fs.writeFileSync(path.join(project, '.claude/skills/unrelated/SKILL.md'), 'keep\n');
    for (const legacy of LEGACY_SKILL_NAMES) {
      fs.mkdirSync(path.join(project, '.claude/skills', legacy), { recursive: true });
      fs.writeFileSync(path.join(project, '.claude/skills', legacy, 'SKILL.md'), 'legacy\n');
    }

    const installed = installSkills({ dir: project });
    assert.deepEqual(
      installed.map((group) => group.target),
      ALLOWED_SKILL_TARGETS,
    );

    for (const target of ALLOWED_SKILL_TARGETS) {
      for (const name of WORKFLOW_SKILLS) {
        const dest = path.join(project, target, name, 'SKILL.md');
        const src = path.join(repoRoot, 'skills', name, 'SKILL.md');
        assert.equal(fs.readFileSync(dest, 'utf8'), fs.readFileSync(src, 'utf8'));
        assert.equal(fs.existsSync(path.join(project, target, name, 'scripts/ptal.mjs')), true);
      }
      for (const legacy of LEGACY_SKILL_NAMES) {
        assert.equal(fs.existsSync(path.join(project, target, legacy)), false, `legacy skill ${legacy} pruned`);
      }
    }

    const reportRef = path.join(project, '.claude/skills/ptal/references/report-format.md');
    assert.equal(
      fs.readFileSync(reportRef, 'utf8'),
      fs.readFileSync(path.join(repoRoot, 'skills/ptal/references/report-format.md'), 'utf8'),
    );
    const rubric = path.join(project, '.claude/skills/ptal-e2e/references/triage-rubric.md');
    assert.equal(
      fs.readFileSync(rubric, 'utf8'),
      fs.readFileSync(path.join(repoRoot, 'skills/ptal-e2e/references/triage-rubric.md'), 'utf8'),
    );
    assert.equal(fs.readFileSync(path.join(project, '.claude/skills/unrelated/SKILL.md'), 'utf8'), 'keep\n');
    assert.equal(fs.existsSync(path.join(project, '.claude/skills/decoy')), false);

    fs.writeFileSync(path.join(project, '.agents/skills/ptal-e2e/EXTRA.txt'), 'stale\n');
    installSkills({ dir: project, targets: ['.agents/skills'] });
    assert.equal(fs.existsSync(path.join(project, '.agents/skills/ptal-e2e/EXTRA.txt')), false);
    assert.equal(fs.existsSync(path.join(project, '.claude/skills/ptal-e2e/SKILL.md')), true);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('CLI skills install defaults to both targets and honors --target and --dir', () => {
  const project = tempProject();
  try {
    const both = runCli(['skills', 'install', '--dir', project], repoRoot);
    assert.equal(both.status, 0, both.stderr);
    assert.match(both.stdout, /installed 5 skills into \.claude\/skills/);
    assert.match(both.stdout, /\.claude\/skills\/ptal$/m);
    assert.match(both.stdout, /\.claude\/skills\/ptal-e2e/);
    assert.match(both.stdout, /\.claude\/skills\/ptal-design/);
    assert.match(both.stdout, /\.claude\/skills\/ptal-redesign/);
    assert.match(both.stdout, /\.claude\/skills\/ptal-mind-map/);
    assert.match(both.stdout, /installed 5 skills into \.agents\/skills/);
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
      assert.equal(fs.existsSync(path.join(only, '.agents/skills/ptal-e2e/SKILL.md')), true);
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

test('Agent Plugins v1.1.0 manifest, portable icon, legacy Claude adapter, and sync check conform', () => {
  const pkg = readJson('package.json');
  const manifest = readJson('plugin.json');
  const claude = readJson('.claude-plugin/plugin.json');

  assert.equal(manifest.$schema, AGENT_PLUGINS_SCHEMA);
  assert.equal(manifest.name, 'ptal');
  assert.match(manifest.name, /^[a-z0-9]/);
  assert.doesNotMatch(manifest.name, /[^a-z0-9.-]|[.-]$|--|\.\./);
  assert.ok(manifest.name.length >= 1 && manifest.name.length <= 64);
  assert.equal(manifest.displayName, 'PTAL');
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.license, 'MIT');
  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.length > 0);
  assert.equal(manifest.author?.name?.length > 0, true);
  for (const key of Object.keys(manifest.author)) {
    assert.ok(['name', 'email', 'url'].includes(key), `unsupported author key ${key}`);
    assert.equal(typeof manifest.author[key], 'string');
  }
  for (const key of Object.keys(manifest)) {
    assert.ok(ALLOWED_MANIFEST_KEYS.has(key), `unsupported plugin.json top-level key ${key}`);
  }
  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.every((k) => typeof k === 'string'));

  assert.equal(claude.name, manifest.name);
  assert.equal(claude.version, pkg.version);
  assert.equal(claude.$schema, undefined);
  assert.equal(claude.skills, undefined);

  const marketplace = readJson('.claude-plugin/marketplace.json');
  assert.equal(marketplace.name, manifest.name);
  assert.equal(marketplace.version, pkg.version);
  assert.equal(marketplace.owner?.name?.length > 0, true);
  assert.equal(Array.isArray(marketplace.plugins), true);
  assert.equal(marketplace.plugins.length, 1);
  assert.equal(marketplace.plugins[0].name, manifest.name);
  assert.equal(marketplace.plugins[0].source, './');
  assert.equal(marketplace.plugins[0].version, undefined);

  const { drifted } = syncPlugin({ root: repoRoot, check: true });
  assert.deepEqual(drifted, [], `run "npm run plugin:sync" — drifted files: ${drifted.join(', ')}`);

  // Agent Plugins §4.3: assets/ is reserved strictly for portable icon candidates
  const assetEntries = fs.readdirSync(path.join(repoRoot, 'assets'), { withFileTypes: true });
  assert.ok(assetEntries.length > 0);
  for (const entry of assetEntries) {
    assert.equal(entry.isFile(), true, `assets/${entry.name} must be a regular file`);
    assert.match(entry.name, /^icon\.[a-z0-9]+$/, `unexpected file in reserved assets/: ${entry.name}`);
  }
  const pngBytes = fs.readFileSync(path.join(repoRoot, 'assets/icon.png'));
  assert.equal(pngBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(pngBytes.readUInt32BE(16), 512);
  assert.equal(pngBytes.readUInt32BE(20), 512);

  const svg = fs.readFileSync(path.join(repoRoot, 'assets/icon.svg'), 'utf8');
  assert.doesNotMatch(svg, /<script|on[a-z]+\s*=|https?:\/\/(?!www\.w3\.org\/2000\/svg)/i);
});

test('all 5 workflow skills validate independently with zero cross-skill references', () => {
  const skillsRoot = path.join(repoRoot, 'skills');
  const entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
  assert.deepEqual(
    entries.map((e) => e.name).sort(),
    WORKFLOW_SKILLS,
    'skills/ should expose only the 5 user-facing workflow skills',
  );

  const skills = listBundledSkills(skillsRoot);
  assert.deepEqual(
    skills.map((skill) => skill.name),
    WORKFLOW_SKILLS,
  );

  const realPluginRoot = fs.realpathSync(repoRoot);
  for (const skill of skills) {
    const skillMdPath = path.join(skill.path, 'SKILL.md');
    assert.equal(fs.lstatSync(skillMdPath).isFile(), true);
    const content = fs.readFileSync(skillMdPath, 'utf8');
    const fm = parseFrontmatter(content);
    assert.equal(fm.name, skill.name, `frontmatter name must match directory ${skill.name}`);
    assert.match(fm.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(fm.description && fm.description.length > 0 && fm.description.length <= 1024);

    // Every markdown link inside the skill must resolve inside its own skill directory
    for (const filePath of walkFiles(skill.path)) {
      const realFile = fs.realpathSync(filePath);
      const relToRoot = path.relative(realPluginRoot, realFile);
      assert.ok(!relToRoot.startsWith('..') && !path.isAbsolute(relToRoot), `${filePath} escapes plugin root`);

      if (!filePath.endsWith('.md')) continue;
      const md = fs.readFileSync(filePath, 'utf8');
      for (const match of md.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        const href = match[1].trim();
        if (/^(?:https?:|mailto:|#)/.test(href)) continue;
        const targetRel = href.split('#')[0];
        assert.equal(targetRel.includes('..'), false, `${filePath} has cross-directory link ${href}`);
        const resolved = path.resolve(path.dirname(filePath), targetRel);
        const relToSkill = path.relative(skill.path, resolved);
        assert.ok(
          relToSkill !== '' && !relToSkill.startsWith('..') && !path.isAbsolute(relToSkill),
          `${filePath} link ${href} escapes skill ${skill.name}`,
        );
        assert.equal(fs.existsSync(resolved), true, `${filePath} link ${href} does not exist`);
      }
    }
  }
});

test('bundled skill runner executes plugin CLI from any working directory and falls back cleanly', () => {
  const pkg = readJson('package.json');
  const unrelatedDir = tempProject();
  const standaloneProject = tempProject();
  try {
    // 1. Plugin mode: run bundled runner directly from an unrelated project with no node_modules
    const runner = path.join(repoRoot, 'skills/ptal/scripts/ptal.mjs');
    const fromPlugin = spawnSync(process.execPath, [runner, '--version'], {
      cwd: unrelatedDir,
      encoding: 'utf8',
    });
    assert.equal(fromPlugin.status, 0, fromPlugin.stderr);
    assert.equal(fromPlugin.stdout.trim(), pkg.version);

    // 2. Copied standalone skill with local node_modules/ptal installed
    installSkills({ dir: standaloneProject, targets: ['.agents/skills'] });
    const fakeBinDir = path.join(standaloneProject, 'node_modules/ptal/bin');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBinDir, 'ptal.mjs'),
      "console.log('local-node-modules:' + process.argv.slice(2).join(','));\n",
    );
    const copiedRunner = path.join(standaloneProject, '.agents/skills/ptal/scripts/ptal.mjs');
    const fromLocal = spawnSync(process.execPath, [copiedRunner, 'report', '--no-serve'], {
      cwd: standaloneProject,
      encoding: 'utf8',
    });
    assert.equal(fromLocal.status, 0, fromLocal.stderr);
    assert.equal(fromLocal.stdout.trim(), 'local-node-modules:report,--no-serve');

    // 3. Copied standalone skill with no plugin root, no node_modules/ptal, and empty PATH
    fs.rmSync(path.join(standaloneProject, 'node_modules'), { recursive: true, force: true });
    const missing = spawnSync(process.execPath, [copiedRunner, '--version'], {
      cwd: standaloneProject,
      env: { PATH: '' },
      encoding: 'utf8',
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /CLI not found/);
  } finally {
    fs.rmSync(unrelatedDir, { recursive: true, force: true });
    fs.rmSync(standaloneProject, { recursive: true, force: true });
  }
});

test('package metadata installs the Agent Plugin manifest, icon, CLI, library, skills, and legacy adapter', () => {
  const pkg = readJson('package.json');
  const lock = readJson('package-lock.json');
  const lockRoot = lock.packages?.[''] || {};
  assert.equal(lock.version, pkg.version, 'package-lock.json version must match package.json');
  assert.equal(lockRoot.version, pkg.version, 'package-lock.json root entry version must match package.json');
  for (const field of ['dependencies', 'optionalDependencies', 'devDependencies']) {
    assert.deepEqual(
      lockRoot[field] ?? {},
      pkg[field] ?? {},
      `package-lock.json ${field} must match package.json`,
    );
  }
  assert.equal(pkg.bin.ptal, './bin/ptal.mjs');
  assert.equal(pkg.type, 'module');
  assert.match(fs.readFileSync(binPath, 'utf8'), /^#!\/usr\/bin\/env node/);
  for (const entry of ['plugin.json', 'assets/', 'bin/', 'src/', 'skills/', '.claude-plugin/']) {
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
    'plugin.json',
    'assets/icon.png',
    'assets/icon.svg',
    'bin/ptal.mjs',
    'src/skills.mjs',
    'src/harness.mjs',
    'src/constants.mjs',
    'src/findings.mjs',
    'src/rejections.mjs',
    'src/ui-hub.mjs',
    'src/ui-shared.mjs',
    'skills/ptal/SKILL.md',
    'skills/ptal/references/advocate.md',
    'skills/ptal/references/adjudicate.md',
    'skills/ptal/references/report-format.md',
    'skills/ptal/scripts/ptal.mjs',
    'skills/ptal-e2e/SKILL.md',
    'skills/ptal-e2e/references/cuj.md',
    'skills/ptal-e2e/references/verify.md',
    'skills/ptal-e2e/references/triage-rubric.md',
    'skills/ptal-e2e/references/advocate.md',
    'skills/ptal-e2e/references/adjudicate.md',
    'skills/ptal-e2e/references/report-format.md',
    'skills/ptal-e2e/scripts/ptal.mjs',
    'skills/ptal-design/SKILL.md',
    'skills/ptal-design/references/rubric.md',
    'skills/ptal-design/references/report-format.md',
    'skills/ptal-design/references/advocate.md',
    'skills/ptal-design/references/adjudicate.md',
    'skills/ptal-design/scripts/ptal.mjs',
    'skills/ptal-redesign/SKILL.md',
    'skills/ptal-redesign/references/rubric.md',
    'skills/ptal-redesign/references/report-format.md',
    'skills/ptal-redesign/references/advocate.md',
    'skills/ptal-redesign/references/adjudicate.md',
    'skills/ptal-redesign/scripts/ptal.mjs',
    'skills/ptal-mind-map/SKILL.md',
    'skills/ptal-mind-map/scripts/ptal.mjs',
    '.claude-plugin/plugin.json',
    '.claude-plugin/marketplace.json',
  ]) {
    assert.equal(files.includes(required), true, `tarball missing ${required}`);
  }
  assert.equal(files.some((file) => file.startsWith('test/')), false);
  assert.equal(files.some((file) => file.startsWith('docs/')), false);
  assert.equal(files.some((file) => file.startsWith('scripts/')), false);
});

test('docs install guide documents Agent Plugin and npm setup', () => {
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const quickstart = readme.split(/^## /m).find((section) => section.startsWith('Quickstart\n'));
  assert.ok(quickstart, 'README has a Quickstart section');
  assert.match(quickstart, /agent-plugins\.org/);
  assert.match(quickstart, /npm i -D github:yarolegovich\/ptal/);
  assert.match(quickstart, /npx ptal skills install/);
  assert.match(quickstart, /npx ptal init/);

  const install = fs.readFileSync(path.join(repoRoot, 'docs/install.md'), 'utf8');
  assert.match(install, /^# Install/m);
  assert.match(install, /agent-plugins\.org/);
  assert.match(install, /plugin\.json/);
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
