'use strict';

// Release gate over manifests/native-route-evidence.json: only the results of
// codex, cursor and agy decide, and no other text of the file is printed.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');

const ROOT = path.join(__dirname, '..');
const GATE = path.join(ROOT, 'scripts', 'release', 'native-route-gate.js');
const EVIDENCE = path.join(ROOT, 'manifests', 'native-route-evidence.json');
const HOSTS = ['codex', 'cursor', 'agy'];
const MARKER = 'UNTRUSTED-TEXT-MARKER';

function runGate(args) {
  const res = spawnSync(process.execPath, [GATE, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: res.status, output: `${res.stdout}${res.stderr}` };
}

function withCopy(mutate, fn) {
  const dir = makeTempDir('dhpk-native-route-gate-');
  try {
    const file = path.join(dir, 'evidence.json');
    const evidence = JSON.parse(fs.readFileSync(EVIDENCE, 'utf8'));
    const content = mutate(evidence);
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(evidence));
    return fn(runGate(['--file', file]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function assertOnlyNames(output, host) {
  for (const other of HOSTS.filter((name) => name !== host)) {
    assert.ok(!output.includes(other), `${other} must not be named: ${output}`);
  }
  assert.ok(output.includes(host), `${host} must be named: ${output}`);
}

test('the gate passes on the tracked evidence file and on an explicit copy', () => {
  const tracked = runGate([]);
  assert.strictEqual(tracked.status, 0, tracked.output);
  withCopy(() => undefined, (copy) => assert.strictEqual(copy.status, 0, copy.output));
});

for (const host of HOSTS) {
  test(`a FAIL record fails the gate and names ${host}`, () => {
    withCopy((evidence) => { evidence.hosts[host].result = 'FAIL'; }, (res) => {
      assert.strictEqual(res.status, 1, res.output);
      assertOnlyNames(res.output, host);
    });
  });

  test(`a removed record fails the gate and names ${host}`, () => {
    withCopy((evidence) => { delete evidence.hosts[host]; }, (res) => {
      assert.strictEqual(res.status, 1, res.output);
      assertOnlyNames(res.output, host);
    });
  });
}

test('the gate prints no text of the evidence file', () => {
  withCopy((evidence) => {
    evidence.hosts.codex.result = MARKER;
    evidence.hosts.codex.clientVersion = MARKER;
    evidence.hosts[MARKER] = { result: 'FAIL' };
  }, (res) => {
    assert.strictEqual(res.status, 1, res.output);
    assert.ok(!res.output.includes(MARKER), res.output);
  });
});

test('results other than those of the three Hosts do not decide', () => {
  withCopy((evidence) => {
    evidence.hosts.codex.checks[0].result = 'FAIL';
    evidence.hosts.other = { result: 'FAIL' };
  }, (res) => assert.strictEqual(res.status, 0, res.output));
});

test('a malformed file fails without quoting it', () => {
  for (const content of [`{ ${MARKER}`, 'null', '[]', `"${MARKER}"`, '{}', `{"hosts":"${MARKER}"}`]) {
    withCopy(() => content, (res) => {
      assert.strictEqual(res.status, 1, `${content}: ${res.output}`);
      assert.ok(!res.output.includes(MARKER), res.output);
    });
  }
});

test('an unreadable file fails', () => {
  const dir = makeTempDir('dhpk-native-route-gate-');
  try {
    for (const file of [path.join(dir, 'absent.json'), dir]) {
      const res = runGate(['--file', file]);
      assert.strictEqual(res.status, 1, res.output);
      assert.match(res.output, /cannot be read/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a usage error never passes', () => {
  for (const args of [['--file'], ['--unknown']]) assert.strictEqual(runGate(args).status, 2, args.join(' '));
});

run('native-route-gate');
