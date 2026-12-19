import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { writeFindingsReport } from '../src/findings-report.mjs';
import { assignRechecksToSlots, discoverOpenIssues, writeRecheckArtifacts } from '../src/recheck.mjs';

test('discoverOpenIssues gracefully degrades when gh is unavailable', () => {
  const res = discoverOpenIssues({
    execGh: () => {
      const err = new Error('spawnSync gh ENOENT');
      throw err;
    },
  });
  assert.equal(res.available, false);
  assert.deepEqual(res.issues, []);
  assert.match(res.reason, /ENOENT/);
});

test('discoverOpenIssues parses gh JSON, maps issues to clean slots, writes rechecks.md, and renders in HTML report', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-recheck-test-'));
  try {
    const fakeIssues = [
      {
        number: 42,
        title: 'POST /api/orders duplicates under concurrent race',
        url: 'https://github.com/example/app/issues/42',
        labels: [{ name: 'bug' }],
        body: 'Steps to repro...\n\nFound by PTAL at abc1234.',
      },
      {
        number: 43,
        title: 'Profile bio overflows on mobile',
        url: 'https://github.com/example/app/issues/43',
        labels: [],
        body: 'Bio card clips.\n\nFound by PTAL at def5678.',
      },
    ];

    const discovery = discoverOpenIssues({
      execGh: () => JSON.stringify(fakeIssues),
    });
    assert.equal(discovery.available, true);
    assert.equal(discovery.issues.length, 2);
    assert.equal(discovery.issues[0].foundAtCommit, 'abc1234');

    const slots = [
      { id: 'orders-slot', journey: 'Create and list /api/orders', faultInjected: false },
      { id: 'profile-slot', journey: 'Edit profile bio and settings', faultInjected: false },
      { id: 'chaos-slot', journey: 'Orders under chaos', faultInjected: true },
    ];
    const assignments = assignRechecksToSlots(discovery.issues, slots);
    assert.equal(assignments['chaos-slot'], undefined, 'rechecks should prefer clean non-chaos slots');
    assert.equal(assignments['orders-slot']?.[0]?.number, 42);
    assert.equal(assignments['profile-slot']?.[0]?.number, 43);

    const files = writeRecheckArtifacts(dir, discovery, assignments);
    assert.ok(fs.existsSync(files.jsonPath));
    const md = fs.readFileSync(files.mdPath, 'utf8');
    assert.match(md, /#42/);
    assert.match(md, /abc1234/);

    // Report input with recheck outcomes renders panel & fixed-issue close hint
    const inputPath = path.join(dir, 'report-input.json');
    fs.writeFileSync(
      inputPath,
      JSON.stringify({
        title: 'Recheck Demo',
        roundMeta: { kind: 'api', commit: '999aaaa', faultSeed: 123 },
        rechecks: [
          { number: 42, title: fakeIssues[0].title, url: fakeIssues[0].url, status: 'fixed', notes: 'Verified 1 order created.' },
          { number: 43, title: fakeIssues[1].title, url: fakeIssues[1].url, status: 'still-reproduces' },
        ],
        items: [],
      }),
    );
    const rep = writeFindingsReport({ inputFile: inputPath, runDir: dir, out: path.join(dir, 'report.html') });
    const html = fs.readFileSync(rep.htmlPath, 'utf8');
    assert.match(html, /Open-issue rechecks/);
    assert.match(html, /#42/);
    assert.match(html, /still-reproduces/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
