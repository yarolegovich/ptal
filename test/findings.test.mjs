import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { startDriverServer } from '../src/driver.mjs';
import {
  FINGERPRINT_FIELDS,
  FindingValidationError,
  appendFinding,
  findingsFile,
  fingerprintKey,
  normalizeFinding,
  parseFindingJson,
  parseFindingsText,
  prepareCandidate,
  readFindings,
  replaceFindings,
} from '../src/findings.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ptal-findings-'));
}

test('package exports findings and fingerprintKey is stable and case-insensitive', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./findings'], './src/findings.mjs');
  assert.deepEqual(FINGERPRINT_FIELDS, ['kind', 'screen', 'component', 'lens', 'claim', 'direction']);

  const a = {
    kind: 'UX',
    screen: '/settings',
    component: 'button.delete',
    lens: 'ergonomics',
    claim: ' Too close ',
    direction: 'increase-separation',
  };
  const b = {
    direction: 'increase-separation',
    claim: 'too close',
    lens: 'ergonomics',
    component: 'button.delete',
    screen: '/settings',
    kind: 'ux',
  };
  assert.equal(fingerprintKey(a), fingerprintKey(b));
  assert.notEqual(fingerprintKey(a), fingerprintKey({ ...a, direction: 'decrease-separation' }));
  assert.equal(fingerprintKey(null), '');
});

test('permissive parsing accepts arrays, wrapped objects, single objects, and JSONL', () => {
  assert.deepEqual(parseFindingsText(''), []);
  assert.equal(parseFindingsText('[{"id":"1"},{"id":"2"}]').length, 2);
  assert.equal(parseFindingsText('{"title":"T","items":[{"id":"1"}]}').length, 1);
  assert.equal(parseFindingsText('{\n  "findings": [\n    {"id": "1"}\n  ]\n}').length, 1);
  assert.deepEqual(parseFindingsText('{"id":"solo"}'), [{ id: 'solo' }]);
  assert.deepEqual(parseFindingsText('{"id":"1"}\nnot json\n{"id":"2"}\n'), [
    { id: '1' },
    { note: 'not json' },
    { id: '2' },
  ]);

  assert.throws(() => parseFindingJson(''), FindingValidationError);
  assert.throws(() => parseFindingJson('{bad'), FindingValidationError);
  assert.deepEqual(normalizeFinding('plain'), { note: 'plain' });
  assert.deepEqual(prepareCandidate({ title: 'x' }, { slot: 'user-primary' }), {
    title: 'x',
    slot: 'user-primary',
    status: 'candidate',
  });
});

test('appendFinding auto-assigns ids, preserves extra fields, and replaceFindings rewrites cleanly', () => {
  const dir = tempDir();
  try {
    const first = appendFinding(dir, { title: 'Stale badge', extra: true }, { slot: 'user-primary' });
    assert.equal(first.id, 'F-0001');
    assert.equal(first.slot, 'user-primary');
    assert.equal(first.status, 'candidate');
    assert.equal(first.extra, true);

    const second = appendFinding(dir, { id: 'custom-9', title: 'Keep id', status: 'accepted' });
    assert.equal(second.id, 'custom-9');
    assert.equal(second.status, 'accepted');
    assert.equal(readFindings(dir).length, 2);

    replaceFindings(dir, [{ id: 'only' }]);
    assert.deepEqual(readFindings(dir), [{ id: 'only' }]);
    assert.equal(fs.existsSync(findingsFile(dir)), true);

    replaceFindings(dir, []);
    assert.deepEqual(readFindings(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('drive note appends JSON, stdin JSON, or plain text for its slot and requires --run-dir', async () => {
  const runDir = tempDir();
  const shots = path.join(runDir, 'shots');
  const page = {
    setDefaultTimeout() {},
    on() {},
    url() {
      return 'http://127.0.0.1:9/settings';
    },
  };
  const handle = await startDriverServer(
    [
      '--slot', 'user-primary',
      '--origin', 'http://127.0.0.1:9',
      '--port', '0',
      '--token', 'test-token',
      '--shots', shots,
      '--run-dir', runDir,
    ],
    { page },
  );
  const bare = await startDriverServer(
    ['--slot', 'user-primary', '--origin', 'http://127.0.0.1:9', '--port', '0', '--token', 'test-token', '--shots', shots],
    { page },
  );

  async function post(port, argv, stdin) {
    const res = await fetch(`http://127.0.0.1:${port}/cmd`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-PTAL-Token': 'test-token' },
      body: JSON.stringify({ argv, ...(stdin === undefined ? {} : { stdin }) }),
      signal: AbortSignal.timeout(4000),
    });
    return res.json();
  }

  try {
    const noted = await post(handle.port, ['note', '--json', JSON.stringify({ id: 'F-0001', title: 'Close CTA' })]);
    assert.equal(noted.ok, true, noted.error);
    assert.equal(JSON.parse(noted.result).slot, 'user-primary');

    const fromStdin = await post(handle.port, ['note', '--json'], JSON.stringify({ id: 'F-0002', title: 'Piped' }));
    assert.equal(fromStdin.ok, true, fromStdin.error);
    assert.equal(JSON.parse(fromStdin.result).id, 'F-0002');

    const prose = await post(handle.port, ['note', 'the button is too close']);
    assert.equal(prose.ok, true, prose.error);
    assert.equal(JSON.parse(prose.result).note, 'the button is too close');

    const badJson = await post(handle.port, ['note', '--json', '{not-json']);
    assert.equal(badJson.ok, false);

    const noRun = await post(bare.port, ['note', '--json', JSON.stringify({ id: 'F-0004' })]);
    assert.equal(noRun.ok, false);
    assert.match(noRun.error, /--run-dir/);
    assert.equal(readFindings(runDir).length, 3);
  } finally {
    await handle.close();
    await bare.close();
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
