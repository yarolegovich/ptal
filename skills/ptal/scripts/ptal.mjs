#!/usr/bin/env node
// Synced from scripts/skill-sources/ptal-runner.mjs via npm run plugin:sync. Edit the source file instead.
/**
 * Portable PTAL CLI launcher bundled inside each Agent Skill.
 *
 * Resolution order:
 *   1. Plugin-bundled CLI (<pluginRoot>/bin/ptal.mjs) when installed as an
 *      Agent Plugin (no npm install required in the target project).
 *   2. Local project dependency (node_modules/ptal/bin/ptal.mjs) walking up
 *      from cwd or the installed skill directory.
 *   3. Global `ptal` executable on PATH.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function isContained(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveBundledPluginCli(scriptDir) {
  const pluginRoot = path.resolve(scriptDir, '../../..');
  const candidate = path.join(pluginRoot, 'bin/ptal.mjs');
  const marker = path.join(pluginRoot, 'src/report.mjs');
  if (!fs.existsSync(candidate) || !fs.existsSync(marker)) return null;
  try {
    const realRoot = fs.realpathSync(pluginRoot);
    const realBin = fs.realpathSync(candidate);
    const realMarker = fs.realpathSync(marker);
    if (!isContained(realRoot, realBin) || !isContained(realRoot, realMarker)) return null;
    return realBin;
  } catch {
    return null;
  }
}

function findLocalNodeModulesCli(startDir) {
  let cursor = path.resolve(startDir);
  while (true) {
    const candidate = path.join(cursor, 'node_modules/ptal/bin/ptal.mjs');
    if (fs.existsSync(candidate)) {
      try {
        return fs.realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const cliPath =
  resolveBundledPluginCli(scriptDir) ||
  findLocalNodeModulesCli(process.cwd()) ||
  findLocalNodeModulesCli(path.resolve(scriptDir, '../../../..'));

if (cliPath) {
  await import(pathToFileURL(cliPath).href);
} else {
  const res = spawnSync('ptal', process.argv.slice(2), {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.error) {
    if (res.error.code === 'ENOENT') {
      console.error(
        '[ptal] CLI not found. Install PTAL as an Agent Plugin (https://agent-plugins.org/) or install it in this project: npm i -D ptal',
      );
    } else {
      console.error(`[ptal] failed to launch ptal: ${res.error.message}`);
    }
    process.exit(1);
  }
  if (res.signal) {
    process.kill(process.pid, res.signal);
  }
  process.exit(res.status ?? 1);
}
