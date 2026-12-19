import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runDoctor } from '../src/doctor.mjs';
import { writeFindingsReport } from '../src/findings-report.mjs';
import { cmdStart, cmdStop } from '../src/harness.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function reservePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

test('cli target isolates HOME/TMPDIR, records transcripts, runs pty/race/bg/fs-diff, scrubs secrets, and stops bg daemons', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-cli-test-'));
  const configPath = path.join(dir, 'ptal.config.mjs');
  const controlPort = await reservePort();

  try {
    const binDir = path.join(repoRoot, 'examples/buggy-cli/bin');
    fs.mkdirSync(path.join(dir, '.ptal'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ptal/journeys.md'), '# cli journeys\n');
    fs.writeFileSync(path.join(dir, '.ptal/by-design.md'), '# by design\n');
    fs.writeFileSync(
      configPath,
      `export default ${JSON.stringify(
        {
          name: 'demo-cli',
          workDir: path.join(dir, 'work'),
          target: {
            kind: 'cli',
            binDir,
            stubBrowser: true,
          },
          smoke: { cmd: 'buggy-cli --version' },
          secrets: ['DEMO_SECRET_TOKEN'],
          proxy: { controlPort },
          slots: [
            { id: 'cli-a', role: 'owner' },
            { id: 'cli-b', role: 'peer' },
          ],
          docs: {
            journeys: path.join(dir, '.ptal/journeys.md'),
            byDesign: path.join(dir, '.ptal/by-design.md'),
          },
        },
        null,
        2,
      )};\n`,
    );

    const doc = await runDoctor({
      configPath,
      launchChromium: async () => {
        throw new Error('should never launch Chromium for cli target');
      },
    });
    assert.equal(doc.ok, true, JSON.stringify(doc.checks));
    assert.equal(doc.checks.find((c) => c.name === 'playwright').status, 'skip');
    assert.equal(doc.checks.find((c) => c.name === 'frontend').status, 'skip');
    assert.equal(doc.checks.find((c) => c.name === 'backend').status, 'skip');

    await cmdStart(['--config', configPath], {
      launchChromium: async () => {
        throw new Error('should never launch Chromium for cli target');
      },
    });

    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'work/current/manifest.json'), 'utf8'));
    assert.equal(manifest.kind, 'cli');
    const slotA = manifest.slots.find((s) => s.id === 'cli-a');
    assert.ok(fs.existsSync(slotA.driveScript));
    assert.ok(fs.existsSync(slotA.envScript));

    // HOME isolation: never touches real HOME
    const homeCheck = spawnSync(slotA.driveScript, ['run', '--save', 'check-home', '--', 'sh', '-c', 'echo "$HOME|$DEMO_SECRET_TOKEN"'], {
      encoding: 'utf8',
      env: { ...process.env, DEMO_SECRET_TOKEN: 'super-secret-cli-val-99' },
    });
    assert.equal(homeCheck.status, 0, homeCheck.stderr);
    assert.ok(homeCheck.stdout.includes(slotA.homeDir));
    assert.equal(homeCheck.stdout.includes('super-secret-cli-val-99'), false);
    assert.match(homeCheck.stdout, /\[REDACTED\]/);

    // Stubbed browser opener prevents opening host browser
    const openCheck = spawnSync(slotA.driveScript, ['run', '--', 'xdg-open', 'http://127.0.0.1:9999'], {
      encoding: 'utf8',
    });
    assert.equal(openCheck.status, 0, openCheck.stderr);
    assert.match(openCheck.stdout, /exit=1/);
    assert.match(openCheck.stdout, /ptal stub browser/);

    // Snapshot -> run buggy-cli set -> fs-diff detects new config file
    assert.equal(spawnSync(slotA.driveScript, ['fs-snapshot', 'before'], { encoding: 'utf8' }).status, 0);
    const setRes = spawnSync(slotA.driveScript, ['run', '--save', 'set-key', '--', 'buggy-cli', 'set', 'theme', 'dark'], {
      encoding: 'utf8',
    });
    assert.equal(setRes.status, 0, setRes.stderr);
    assert.match(setRes.stdout, /ok theme=dark/);

    const diffRes = spawnSync(slotA.driveScript, ['fs-diff', 'before'], { encoding: 'utf8' });
    assert.equal(diffRes.status, 0, diffRes.stderr);
    const diff = JSON.parse(diffRes.stdout);
    assert.ok(diff.added.some((f) => f.endsWith('.buggy-cli/config.json')));

    // Concurrent race
    const raceRes = spawnSync(slotA.driveScript, ['race', '3', '--', 'buggy-cli', 'list'], { encoding: 'utf8' });
    assert.equal(raceRes.status, 0, raceRes.stderr);
    assert.match(raceRes.stdout, /exit\(0\)x3/);

    // PTY + SIGINT on watch
    const ptyRes = spawnSync(slotA.driveScript, ['pty', '--sigint-after', '200', '--timeout', '3000', '--', 'buggy-cli', 'watch'], {
      encoding: 'utf8',
    });
    assert.equal(ptyRes.status, 0, ptyRes.stderr);
    assert.match(ptyRes.stdout, /watching/);

    // Background daemon starts and is reaped cleanly by cmdStop
    const bgStart = spawnSync(slotA.driveScript, ['bg', 'start', 'watcher', '--', 'buggy-cli', 'watch'], {
      encoding: 'utf8',
    });
    assert.equal(bgStart.status, 0, bgStart.stderr);
    const pidMatch = bgStart.stdout.match(/pid (\d+)/);
    assert.ok(pidMatch);
    const bgPid = Number(pidMatch[1]);
    assert.doesNotThrow(() => process.kill(bgPid, 0));

    // HTML report renders .transcript.json card
    const transcripts = fs.readdirSync(slotA.transcriptsDir).filter((f) => f.endsWith('.transcript.json'));
    assert.ok(transcripts.length >= 4);
    const relTranscript = path.relative(manifest.runDir, path.join(slotA.transcriptsDir, transcripts[0]));
    spawnSync(
      slotA.driveScript,
      [
        'note',
        '--json',
        JSON.stringify({
          severity: 'P1',
          title: 'Unknown command exits 0',
          what: 'buggy-cli bogus exits 0 instead of non-zero.',
          evidence: { transcripts: [relTranscript] },
        }),
      ],
      { encoding: 'utf8' },
    );
    const rep = writeFindingsReport({ runDir: manifest.runDir, out: path.join(dir, 'cli-report.html') });
    const html = fs.readFileSync(rep.htmlPath, 'utf8');
    assert.match(html, /Transcripts &amp; Traces/);
    assert.match(html, /exit 0/);

    await cmdStop(['--config', configPath, '--clean']);
    // Background daemon must be dead and slot tmp/ cleaned
    assert.throws(() => process.kill(bgPid, 0));
    assert.equal(fs.existsSync(path.join(manifest.runDir, 'slots/cli-a/tmp')), false);
  } finally {
    await cmdStop(['--config', configPath]).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
