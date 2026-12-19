import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { UNBOOTSTRAPPED_MARKER, checkBootstrapState, inspectProject } from '../src/bootstrap.mjs';
import { cmdInit } from '../src/harness.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(repoRoot, 'bin/ptal.mjs');

test('inspectProject detects web stack, domain signals, surfaces, and tailored personas', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-boot-web-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'acme-studio',
        description: 'Collaborative workspace',
        scripts: { dev: 'vite', build: 'vite build' },
        dependencies: { react: '^19.0.0', vite: '^6.0.0' },
      }),
    );
    fs.mkdirSync(path.join(dir, 'app/billing'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'app/team'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'app/safety'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'app/index.tsx'), 'export default function Home() {}\n');
    fs.writeFileSync(path.join(dir, 'app/billing/paywall.tsx'), 'export default function Paywall() {}\n');
    fs.writeFileSync(path.join(dir, 'app/team/invite.tsx'), 'export default function Invite() {}\n');
    fs.writeFileSync(path.join(dir, 'app/safety/consent.tsx'), 'export default function Consent() {}\n');

    const info = inspectProject(dir);
    assert.equal(info.suggestedKind, 'web');
    assert.ok(info.frameworks.includes('React'));
    assert.ok(info.frameworks.includes('Vite'));
    assert.equal(info.signals.hasPlansOrBilling, true);
    assert.equal(info.signals.hasMultiUser, true);
    assert.equal(info.signals.hasGuardrails, true);
    assert.equal(info.bootstrap.needsBootstrap, true);
    const ids = info.suggestedPersonas.map((p) => p.id);
    assert.ok(ids.includes('fresh-free'));
    assert.ok(ids.includes('paid-active'));
    assert.ok(ids.includes('peer-collaborator'));
    assert.ok(ids.includes('guardrail-limits'));
    assert.ok(ids.includes('chaos-network'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectProject detects CLI repo and tracks unbootstrapped marker before/after customization', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-boot-cli-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'forge-cli',
        bin: { forge: './bin/forge.mjs' },
      }),
    );
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bin/forge.mjs'), '#!/usr/bin/env node\n');

    const before = inspectProject(dir);
    assert.equal(before.suggestedKind, 'cli');
    assert.ok(before.surfaces.commands.includes('forge'));
    assert.equal(before.bootstrap.needsBootstrap, true);

    await cmdInit(['--dir', dir, '--kind', 'cli']);
    const afterInit = checkBootstrapState(dir);
    assert.equal(afterInit.hasConfig, true);
    assert.equal(afterInit.hasUnbootstrappedMarker, true);
    assert.equal(afterInit.needsBootstrap, true);

    // Removing the unbootstrapped marker marks the project bootstrapped
    const personasPath = path.join(dir, '.ptal/personas.mjs');
    const updated = fs.readFileSync(personasPath, 'utf8').replace(`${UNBOOTSTRAPPED_MARKER}\n`, '');
    fs.writeFileSync(personasPath, updated, 'utf8');
    const afterCustom = checkBootstrapState(dir);
    assert.equal(afterCustom.needsBootstrap, false);

    // CLI `--inspect` prints valid JSON
    const res = spawnSync(process.execPath, [binPath, 'init', '--inspect', '--dir', dir], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.suggestedKind, 'cli');
    assert.equal(parsed.bootstrap.needsBootstrap, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
