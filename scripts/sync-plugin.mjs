#!/usr/bin/env node
/**
 * Sync derived Agent Plugin artifacts from canonical sources.
 *
 * Canonical sources:
 *   - plugin.json (Agent Plugins v1.1.0 manifest) -> .claude-plugin/plugin.json
 *   - scripts/skill-sources/*                     -> skills/<workflow>/{references,scripts}/*
 *
 * Usage:
 *   node scripts/sync-plugin.mjs           # write synced files
 *   node scripts/sync-plugin.mjs --check   # fail if any synced file is stale or missing
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check');

export const AGENT_PLUGINS_SCHEMA = 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json';

export const ALLOWED_MANIFEST_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'privacyPolicyUrl',
  'termsOfServiceUrl',
  'keywords',
  'extensions',
]);

export const SYNC_MAP = [
  // Debate roles (shared by ptal, ptal-e2e, ptal-design, ptal-redesign)
  {
    src: 'scripts/skill-sources/advocate.md',
    kind: 'md',
    dests: [
      'skills/ptal/references/advocate.md',
      'skills/ptal-e2e/references/advocate.md',
      'skills/ptal-design/references/advocate.md',
      'skills/ptal-redesign/references/advocate.md',
    ],
  },
  {
    src: 'scripts/skill-sources/adjudicate.md',
    kind: 'md',
    dests: [
      'skills/ptal/references/adjudicate.md',
      'skills/ptal-e2e/references/adjudicate.md',
      'skills/ptal-design/references/adjudicate.md',
      'skills/ptal-redesign/references/adjudicate.md',
    ],
  },
  // QA / Review report input format (shared by ptal, ptal-e2e)
  {
    src: 'scripts/skill-sources/qa-report-format.md',
    kind: 'md',
    dests: [
      'skills/ptal/references/report-format.md',
      'skills/ptal-e2e/references/report-format.md',
    ],
  },
  // Design rubric & report input format (shared by ptal-design, ptal-redesign)
  {
    src: 'scripts/skill-sources/design-rubric.md',
    kind: 'md',
    dests: [
      'skills/ptal-design/references/rubric.md',
      'skills/ptal-redesign/references/rubric.md',
    ],
  },
  {
    src: 'scripts/skill-sources/design-report-format.md',
    kind: 'md',
    dests: [
      'skills/ptal-design/references/report-format.md',
      'skills/ptal-redesign/references/report-format.md',
    ],
  },
  // Portable CLI runner (bundled in every workflow skill)
  {
    src: 'scripts/skill-sources/ptal-runner.mjs',
    kind: 'mjs',
    executable: true,
    dests: [
      'skills/ptal/scripts/ptal.mjs',
      'skills/ptal-e2e/scripts/ptal.mjs',
      'skills/ptal-design/scripts/ptal.mjs',
      'skills/ptal-redesign/scripts/ptal.mjs',
      'skills/ptal-mind-map/scripts/ptal.mjs',
    ],
  },
];

function renderSynced(srcRel, raw, kind) {
  if (kind === 'md') {
    const header = `<!-- Synced from ${srcRel} via npm run plugin:sync. Edit the source file instead. -->\n\n`;
    return header + raw;
  }
  if (kind === 'mjs') {
    const lines = raw.split('\n');
    const note = `// Synced from ${srcRel} via npm run plugin:sync. Edit the source file instead.`;
    if (lines[0]?.startsWith('#!')) {
      return [lines[0], note, ...lines.slice(1)].join('\n');
    }
    return `${note}\n${raw}`;
  }
  return raw;
}

function buildClaudeManifest(rootManifest) {
  const copy = {};
  for (const [key, value] of Object.entries(rootManifest)) {
    if (key === '$schema' || key === 'extensions') continue;
    copy[key] = value;
  }
  return JSON.stringify(copy, null, 2) + '\n';
}

function buildClaudeMarketplace(rootManifest) {
  const entry = {
    name: rootManifest.name,
    source: './',
    displayName: rootManifest.displayName,
    description: rootManifest.description,
    author: rootManifest.author,
    homepage: rootManifest.homepage,
    repository: rootManifest.repository,
    license: rootManifest.license,
    keywords: rootManifest.keywords,
    category: 'development',
  };
  for (const key of Object.keys(entry)) {
    if (entry[key] === undefined) delete entry[key];
  }
  const marketplace = {
    $schema: 'https://json.schemastore.org/claude-code-marketplace.json',
    name: rootManifest.name,
    version: rootManifest.version,
    description: rootManifest.description,
    owner: {
      name: rootManifest.author?.name || rootManifest.name,
      ...(rootManifest.author?.email ? { email: rootManifest.author.email } : {}),
      ...(rootManifest.author?.url ? { url: rootManifest.author.url } : {}),
    },
    plugins: [entry],
  };
  return JSON.stringify(marketplace, null, 2) + '\n';
}

export function syncPlugin({ root = repoRoot, check = false } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));

  if (manifest.$schema !== AGENT_PLUGINS_SCHEMA) {
    throw new Error(`plugin.json $schema must be ${AGENT_PLUGINS_SCHEMA}`);
  }
  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) {
      throw new Error(`plugin.json has unsupported top-level key "${key}"`);
    }
  }
  if (manifest.version !== pkg.version) {
    throw new Error(`version mismatch: package.json=${pkg.version} vs plugin.json=${manifest.version}`);
  }

  const drifted = [];
  const written = [];

  const ensureFile = (relDest, expected, executable = false) => {
    const absDest = path.join(root, relDest);
    const current = fs.existsSync(absDest) ? fs.readFileSync(absDest, 'utf8') : null;
    if (current !== expected) {
      if (check) {
        drifted.push(relDest);
        return;
      }
      fs.mkdirSync(path.dirname(absDest), { recursive: true });
      fs.writeFileSync(absDest, expected, 'utf8');
      if (executable) fs.chmodSync(absDest, 0o755);
      written.push(relDest);
    } else if (!check && executable) {
      fs.chmodSync(absDest, 0o755);
    }
  };

  ensureFile('.claude-plugin/plugin.json', buildClaudeManifest(manifest));
  ensureFile('.claude-plugin/marketplace.json', buildClaudeMarketplace(manifest));

  for (const group of SYNC_MAP) {
    const raw = fs.readFileSync(path.join(root, group.src), 'utf8');
    const rendered = renderSynced(group.src, raw, group.kind);
    for (const dest of group.dests) {
      ensureFile(dest, rendered, Boolean(group.executable));
    }
  }

  return { drifted, written };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { drifted, written } = syncPlugin({ check: checkOnly });
  if (checkOnly) {
    if (drifted.length > 0) {
      console.error(`[ptal] plugin sync out of date (${drifted.length} file(s)):`);
      for (const rel of drifted) console.error(`  - ${rel}`);
      console.error('Run: npm run plugin:sync');
      process.exit(1);
    }
    console.log('plugin sync ok');
  } else {
    console.log(`[ptal] synced ${written.length} file(s)`);
  }
}
