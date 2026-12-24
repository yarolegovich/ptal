/**
 * Install the skills bundled with this package into a project.
 *
 * Claude Code reads `.claude/skills`. Other agents that follow the Agent
 * Skills layout read `.agents/skills`. `ptal skills install` copies the
 * package's `skills/` tree into one or both of those directories.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ALLOWED_SKILL_TARGETS = ['.claude/skills', '.agents/skills'];
export const LEGACY_SKILL_NAMES = ['ptal-cuj', 'ptal-verify', 'ptal-advocate', 'ptal-adjudicate'];

export const SKILLS_HELP = `ptal skills — install the bundled PTAL agent skills

Usage:
  ptal skills install [--target .claude/skills|.agents/skills] [--dir <path>]

Copies the 5 self-contained workflow skills (ptal, ptal-e2e, ptal-design,
ptal-redesign, and ptal-mind-map — each bundling its own references/ playbooks
and scripts/ptal.mjs CLI launcher) into the project so agents can see them.

  --target <path>   .claude/skills (Claude Code) or .agents/skills (Agent Skills).
                    Repeat to select more than one. Default: both.
  --dir <path>      Project root. Default: the current directory.

Re-running install refreshes those skills, removes superseded PTAL role skills
(ptal-cuj, ptal-verify, ptal-advocate, ptal-adjudicate), and leaves other skills
in the target directory alone.
`;

export function packageRootFrom(importMetaUrl = import.meta.url) {
  return path.resolve(path.dirname(fileURLToPath(importMetaUrl)), '..');
}

export function bundledSkillsDir(importMetaUrl = import.meta.url) {
  return path.join(packageRootFrom(importMetaUrl), 'skills');
}

function toPortableRelative(value) {
  return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * Accept only the two project skill directories, written as a relative path
 * or as an absolute path that lands on one of those directories under `cwd`.
 */
export function canonicalSkillTarget(value, cwd = process.cwd()) {
  if (value == null || String(value).trim() === '' || String(value).startsWith('--')) {
    throw new Error('skills install --target requires .claude/skills or .agents/skills');
  }

  const raw = String(value).trim();
  let relative;
  if (path.isAbsolute(raw)) {
    relative = path.relative(path.resolve(cwd), path.resolve(raw));
  } else {
    relative = path.normalize(raw);
  }
  relative = toPortableRelative(relative);

  if (!ALLOWED_SKILL_TARGETS.includes(relative)) {
    throw new Error(
      `unsupported skills target "${value}". Expected --target ${ALLOWED_SKILL_TARGETS.join(' or --target ')}`,
    );
  }
  return relative;
}

export function listBundledSkills(skillsDir) {
  if (!fs.existsSync(skillsDir) || !fs.statSync(skillsDir).isDirectory()) {
    throw new Error(`skills directory not found: ${skillsDir}`);
  }

  const skills = [];
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillPath = path.join(skillsDir, entry.name);
    if (!fs.existsSync(path.join(skillPath, 'SKILL.md'))) continue;
    skills.push({ name: entry.name, path: skillPath });
  }

  skills.sort((a, b) => a.name.localeCompare(b.name));
  if (skills.length === 0) {
    throw new Error(`no SKILL.md skills found in ${skillsDir}`);
  }
  return skills;
}

function assertInside(parent, child) {
  const rel = path.relative(parent, child);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`refusing to write outside ${parent}: ${child}`);
  }
}

/**
 * Copy bundled skills into each target under `dir`.
 * @returns {{target: string, dir: string, skills: string[]}[]}
 */
export function installSkills({
  dir = process.cwd(),
  targets = ALLOWED_SKILL_TARGETS,
  skillsDir = bundledSkillsDir(),
} = {}) {
  const projectDir = path.resolve(dir);
  if (fs.existsSync(projectDir) && !fs.statSync(projectDir).isDirectory()) {
    throw new Error(`skills install directory is not a directory: ${projectDir}`);
  }
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error('at least one skills target is required');
  }

  const normalizedTargets = [];
  for (const target of targets) {
    const canonical = canonicalSkillTarget(target, projectDir);
    if (!normalizedTargets.includes(canonical)) normalizedTargets.push(canonical);
  }

  fs.mkdirSync(projectDir, { recursive: true });
  const realProjectDir = fs.realpathSync(projectDir);
  const skills = listBundledSkills(skillsDir);
  const installed = [];

  const assertAncestorContained = (target) => {
    let cursor = projectDir;
    for (const seg of target.split('/')) {
      cursor = path.join(cursor, seg);
      let lstat = null;
      try {
        lstat = fs.lstatSync(cursor);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) {
        let resolved;
        try {
          resolved = fs.realpathSync(cursor);
        } catch {
          throw new Error(`refusing to write through broken symlink outside ${realProjectDir}: ${cursor}`);
        }
        assertInside(realProjectDir, resolved);
      }
    }
  };

  for (const target of normalizedTargets) {
    assertAncestorContained(target);
    const targetDir = path.join(projectDir, target);
    fs.mkdirSync(targetDir, { recursive: true });
    const realTargetDir = fs.realpathSync(targetDir);
    assertInside(realProjectDir, realTargetDir);
    const copied = [];

    for (const skill of skills) {
      const dest = path.join(realTargetDir, skill.name);
      assertInside(realTargetDir, dest);
      let destLstat = null;
      try {
        destLstat = fs.lstatSync(dest);
      } catch {
        destLstat = null;
      }
      if (destLstat) {
        if (destLstat.isSymbolicLink()) {
          let realDest = '';
          try {
            realDest = fs.realpathSync(dest);
          } catch {
            realDest = '';
          }
          if (realDest && realDest === fs.realpathSync(skill.path)) {
            throw new Error(`refusing to overwrite bundled skill source at ${dest}`);
          }
          if (realDest) assertInside(realProjectDir, realDest);
          fs.unlinkSync(dest);
        } else {
          const sameSource = fs.realpathSync(dest) === fs.realpathSync(skill.path);
          if (sameSource) {
            throw new Error(`refusing to overwrite bundled skill source at ${dest}`);
          }
          fs.rmSync(dest, { recursive: true, force: true });
        }
      }
      fs.cpSync(skill.path, dest, { recursive: true });
      copied.push(skill.name);
    }

    const activeNames = new Set(skills.map((s) => s.name));
    for (const legacyName of LEGACY_SKILL_NAMES) {
      if (activeNames.has(legacyName)) continue;
      const legacyPath = path.join(realTargetDir, legacyName);
      assertInside(realTargetDir, legacyPath);
      let legacyLstat = null;
      try {
        legacyLstat = fs.lstatSync(legacyPath);
      } catch {
        legacyLstat = null;
      }
      if (!legacyLstat) continue;
      if (legacyLstat.isSymbolicLink()) {
        fs.unlinkSync(legacyPath);
      } else {
        fs.rmSync(legacyPath, { recursive: true, force: true });
      }
    }

    installed.push({ target, dir: targetDir, skills: copied });
  }

  return installed;
}

function parseInstallArgs(args) {
  let dir = process.cwd();
  const rawTargets = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--dir') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error('skills install --dir requires a path');
      }
      dir = path.resolve(value);
      i += 1;
      continue;
    }
    if (arg === '--target') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error('skills install --target requires .claude/skills or .agents/skills');
      }
      rawTargets.push(value);
      i += 1;
      continue;
    }
    throw new Error(`unknown argument "${arg}". Try: ptal skills install --help`);
  }

  const projectDir = path.resolve(dir);
  const targets = rawTargets.length
    ? rawTargets.map((value) => canonicalSkillTarget(value, projectDir))
    : [...ALLOWED_SKILL_TARGETS];

  return { help: false, dir: projectDir, targets };
}

export async function cmdSkills(args = []) {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(SKILLS_HELP);
    return;
  }
  if (sub !== 'install') {
    throw new Error(`unknown skills command "${sub}". Try: ptal skills install --help`);
  }

  const parsed = parseInstallArgs(rest);
  if (parsed.help) {
    console.log(SKILLS_HELP);
    return;
  }

  const installed = installSkills({ dir: parsed.dir, targets: parsed.targets });
  for (const group of installed) {
    console.log(`[ptal] installed ${group.skills.length} skills into ${group.target}`);
    for (const name of group.skills) console.log(`  ${group.target}/${name}`);
  }
}
