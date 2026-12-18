#!/usr/bin/env node
/**
 * Example CI: start → drive → faults → dedup → report, then the same run again.
 * The second report must raise 0 already-decided items.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exampleDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(exampleDir, '../..');
const cli = path.join(repoRoot, 'bin/ptal.mjs');
const configPath = path.join(exampleDir, 'ptal.config.mjs');
const ledgerPath = path.join(exampleDir, '.ptal', 'decisions.jsonl');

function run(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: repoRoot });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function must(command, args) {
  const result = await run(command, args);
  if (result.code !== 0) {
    throw new Error(`${path.basename(command)} ${args.join(' ')} exited ${result.code}`);
  }
  return result;
}

function ptal(args) {
  return must(process.execPath, [cli, ...args]);
}

async function drive(script, argv) {
  await must('sh', [script, ...argv]);
}

function readManifest() {
  const statePath = path.join(exampleDir, '.ptal', 'runs', 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(state.manifestPath, 'utf8'));
  const byId = new Map(manifest.slots.map((slot) => [slot.id, slot]));
  for (const id of ['user-primary', 'chaos-network', 'iphone-se']) {
    if (!byId.get(id)?.driveScript) throw new Error(`manifest is missing a drive script for ${id}`);
  }
  return byId;
}

const primarySteps = [
  ['open', '/'],
  ['wait', '--text', 'Trail Mug'],
  ['shot', '01-catalog'],
  ['click', 'Add to cart'],
  ['wait', '--text', 'Added Trail Mug'],
  ['wait', '500'],
  ['shot', '02-stale-count'],
  ['open', '/?fix=lift-cta'],
  ['wait', '--text', 'Trail Mug'],
  ['wait', '300'],
  ['shot', '03-fix-iphone-15'],
];

const chaosSteps = [
  ['open', '/'],
  ['wait', '--text', 'Trail Mug'],
  ['click', 'Checkout'],
  ['wait', '--text', 'JSON parse crash'],
  ['wait', '500'],
  ['errors', '--all'],
  ['shot', '04-html-502'],
];

const seSteps = [
  ['open', '/'],
  ['wait', '--text', 'Trail Mug'],
  ['shot', '05-baseline-iphone-se'],
  ['open', '/?fix=lift-cta'],
  ['wait', '--text', 'Trail Mug'],
  ['wait', '300'],
  ['shot', '06-fix-iphone-se'],
];

async function pipeline({ expectNoNew }) {
  console.log(`\n=== ptal start${expectNoNew ? ' (second run)' : ''} ===\n`);
  let started = false;
  try {
    await ptal(['start', '--config', configPath, '--fault-preset', 'off', '--skip-seed']);
    started = true;
    const slots = readManifest();
    console.log('\n=== drive user-primary ===\n');
    for (const step of primarySteps) await drive(slots.get('user-primary').driveScript, step);

    console.log('\n=== ptal faults fail-next POST /api/checkout html-502 ===\n');
    await ptal(['faults', '--config', configPath, 'fail-next', 'POST', '/api/checkout', 'html-502']);

    console.log('\n=== drive chaos-network ===\n');
    for (const step of chaosSteps) await drive(slots.get('chaos-network').driveScript, step);

    console.log('\n=== drive iphone-se ===\n');
    for (const step of seSteps) await drive(slots.get('iphone-se').driveScript, step);

    console.log('\n=== ptal capture --from-shots ===\n');
    await ptal(['capture', '--from-shots', '--config', configPath]);

    console.log(`\n=== ptal report${expectNoNew ? ' --expect-no-new' : ''} ===\n`);
    const reportArgs = ['report', '--config', configPath, '--ledger', ledgerPath];
    if (expectNoNew) reportArgs.push('--expect-no-new');
    await ptal(reportArgs);
  } finally {
    if (started) {
      console.log('\n=== ptal stop ===\n');
      await ptal(['stop', '--config', configPath]).catch((err) => {
        console.error(err.message);
      });
    }
  }
}

async function main() {
  fs.rmSync(ledgerPath, { force: true });
  await ptal(['stop', '--config', configPath]).catch(() => {});
  await pipeline({ expectNoNew: false });
  await pipeline({ expectNoNew: true });
  const lines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean);
  if (lines.length !== 6) {
    throw new Error(`expected 6 ledger decisions after two runs, found ${lines.length}`);
  }
  console.log(`\n[example] two runs recorded ${lines.length} decisions; the second run raised 0 already-decided items\n`);
}

main().catch((err) => {
  console.error(`\n[example] ${err.message}`);
  process.exit(1);
});
