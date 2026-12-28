'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const { withFixture, runGate } = require('./_lib/delivery-gate-fixture');

// --- journeys ---

const file = 'scripts/maintainer/journeys.json';
const root = path.resolve(__dirname, '..');
const read = () => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));

test('critical journeys name existing owner suites and exact commands', () => {
  const entries = read();
  assert.deepStrictEqual(entries.map(entry => entry.id).sort(), [
    'delivery-gate', 'guard-fail-closed', 'host-discovery', 'install-lifecycle', 'projection-drift', 'release-rehearsal',
  ]);
  for (const { id, contract, command, suites, does_not_prove } of entries) {
    assert.ok(typeof contract === 'string' && contract.trim(), id);
    assert.ok(typeof does_not_prove === 'string' && does_not_prove.trim(), id);
    assert.ok(Array.isArray(suites), id);
    for (const suite of suites) {
      assert.match(suite, /^tests\/[\w-]+\.test\.js$/);
      assert.ok(fs.statSync(path.join(root, suite)).isFile(), suite);
    }
    if (id === 'projection-drift') {
      assert.deepStrictEqual(suites, []);
      assert.strictEqual(command, 'npm run gen:fixpoint && npm run check:generated');
    } else {
      assert.ok(suites.length, id);
      assert.strictEqual(command, 'node tests/run-all.js ' + suites.join(' '));
    }
    if (['host-discovery', 'release-rehearsal'].includes(id)) {
      assert.match(does_not_prove, /no real Host install or native discovery is observed/i);
    }
  }
});

test('the gate checks the journey list against the base', () => {
  assert.ok(require('../scripts/maintainer/delivery-gate').GATE_SOURCES.includes(file));
});

test('malformed JSON blocks gate startup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journey-gate-'));
  try {
    const gate = path.join(dir, 'maintainer', 'delivery-gate.js');
    fs.mkdirSync(path.dirname(gate));
    fs.symlinkSync(path.join(root, 'scripts/lib'), path.join(dir, 'lib'), 'dir');
    fs.copyFileSync(path.join(root, 'scripts/maintainer/delivery-gate.js'), gate);
    fs.writeFileSync(path.join(dir, 'maintainer/journeys.json'), '{');
    const result = spawnSync(process.execPath, [gate, '--help'], { encoding: 'utf8' });
    assert.strictEqual(result.status, 2, result.stderr);
    assert.match(result.stderr, /journeys.json/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the gate rejects each missing field', () => {
  const { journeySuites } = require('../scripts/maintainer/delivery-gate');
  for (const key of ['contract', 'command', 'suites', 'id', 'does_not_prove']) {
    const entries = read();
    delete entries[0][key];
    assert.throws(() => journeySuites(entries), /journeys.json/);
  }
});

// --- journey allowed ---

const suite = 'tests/consumer-gate-cli.test.js';

for (const [name, added, deleted, body] of [
  ['declared deletion', 0, 1, 'Journey contract: $(exit 1)'],
  ['addition alone', 1, 0, ''],
]) {
  test(name, () => withFixture({ numstat: [[added, deleted, suite]], pullBody: 'Closes #501\n' + body }, fixture => {
    const result = runGate(fixture);
    assert.strictEqual(result.status, 0, result.stderr);
  }));
}

// --- journey required ---

for (const [added, body] of [[0, ''], [1, 'Journey contract:   \nOther text']]) {
  test('block undeclared deletion with ' + added + ' additions', () => {
    withFixture({ numstat: [[added, 1, suite]], pullBody: 'Closes #501\n' + body }, fixture => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 2, result.stderr);
      assert.match(result.stderr, /Journey contract:/);
    });
  });
}

test('unavailable diff blocks even with a declaration', () => withFixture({ realGit: true, pullBody: 'Journey contract: updated' }, fixture => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2);
  assert.match(result.stderr, /diff/);
}));

run('maintainer-journeys');
