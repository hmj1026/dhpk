'use strict';

// Release gate over manifests/native-route-evidence.json: only the result and
// the date of each native Host decide, and no text of the file is printed.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { failures } = require('../scripts/release/native-route-gate');
const { validateEvidence } = require('../scripts/maintainer/native-route/evidence');

const ROOT = path.join(__dirname, '..');
const GATE = path.join(ROOT, 'scripts', 'release', 'native-route-gate.js');
const EVIDENCE = path.join(ROOT, 'manifests', 'native-route-evidence.json');
const HOSTS = ['codex', 'agy', 'grok'];
const MARKER = 'UNTRUSTED-TEXT-MARKER';
const DAY_MS = 24 * 60 * 60 * 1000;
// Late in the UTC day, and shortly after the end of February.
const NOW = new Date('2026-03-15T23:59:59Z');

function daysAgo(days) {
  return new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
}

function runGate(args) {
  const res = spawnSync(process.execPath, [GATE, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: res.status, output: `${res.stdout}${res.stderr}` };
}

// A copy of the tracked evidence with every Host record dated `date`.
function withEvidence(date, mutate, fn) {
  const dir = makeTempDir('dhpk-native-route-gate-');
  try {
    const file = path.join(dir, 'evidence.json');
    const evidence = JSON.parse(fs.readFileSync(EVIDENCE, 'utf8'));
    for (const host of HOSTS) evidence.hosts[host].date = date;
    const content = mutate(evidence);
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(evidence));
    return fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function withCopy(mutate, fn) {
  return withEvidence(daysAgo(0), mutate, (file) => fn(runGate(['--file', file])));
}

function judge(host, date) {
  return withEvidence('2026-03-15', (evidence) => { evidence.hosts[host].date = date; },
    (file) => failures(file, NOW));
}

function assertOnlyNames(output, host) {
  for (const other of HOSTS.filter((name) => name !== host)) {
    assert.ok(!output.includes(other), `${other} must not be named: ${output}`);
  }
  assert.ok(output.includes(host), `${host} must be named: ${output}`);
}

test('the tracked evidence passes on the date of each record', () => {
  const { hosts } = JSON.parse(fs.readFileSync(EVIDENCE, 'utf8'));
  for (const host of HOSTS) {
    const found = failures(EVIDENCE, new Date(`${hosts[host].date}T00:00:00Z`));
    assert.deepStrictEqual(found.filter((line) => line.startsWith(`${host}:`)), []);
  }
});

test('the command line reads the tracked file by default and an explicit copy', () => {
  // The tracked records age, so only the age may fail here.
  const tracked = runGate([]);
  assert.ok([0, 1].includes(tracked.status), tracked.output);
  assert.doesNotMatch(tracked.output, /cannot be read|not valid JSON|no Host records|no record|not PASS|no valid date/);
  withCopy(() => undefined, (copy) => assert.strictEqual(copy.status, 0, copy.output));
});

test('the command line fails on an old record', () => {
  withCopy((evidence) => { evidence.hosts.agy.date = daysAgo(40); }, (res) => {
    assert.strictEqual(res.status, 1, res.output);
    assertOnlyNames(res.output, 'agy');
  });
});

test('a record of 30 days or of one day in the future passes', () => {
  for (const date of ['2026-02-13', '2026-03-16']) {
    assert.deepStrictEqual(judge('codex', date), [], date);
  }
});

for (const host of HOSTS) {
  test(`a record of 31 days names ${host} and its probe command`, () => {
    const found = judge(host, '2026-02-12');
    assert.deepStrictEqual(found, [
      `${host}: the evidence is more than 30 days old; run node scripts/maintainer/native-route-probe.js --host ${host} --write`,
    ]);
    assertOnlyNames(found.join('\n'), host);
  });
}

test('a record without a valid date fails', () => {
  const invalid = [undefined, 20260315, null, '', '2026-3-15', '2026-03-15T00:00:00Z', '2026-02-30', '2026-13-01', '2026-03-17'];
  for (const date of invalid) {
    assert.deepStrictEqual(judge('agy', date), ['agy: no valid date'], String(date));
  }
});

// #2542: the record of the retired Cursor CLI ran out on 2027-01-23.
test('fresh codex and agy records pass at a date after 2027-01-23', () => {
  const found = withEvidence('2027-02-20', () => undefined,
    (file) => failures(file, new Date('2027-03-01T00:00:00Z')));
  assert.deepStrictEqual(found, []);
});

test('the tracked evidence holds no cursor record, and one is refused as an unknown Host', () => {
  const evidence = JSON.parse(fs.readFileSync(EVIDENCE, 'utf8'));
  assert.deepStrictEqual(Object.keys(evidence.hosts), HOSTS);
  evidence.hosts.cursor = evidence.hosts.codex;
  assert.deepStrictEqual(validateEvidence(evidence), ['unknown Host: cursor']);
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
    evidence.hosts.agy.date = MARKER;
    evidence.hosts[MARKER] = { result: 'FAIL' };
  }, (res) => {
    assert.strictEqual(res.status, 1, res.output);
    assert.ok(!res.output.includes(MARKER), res.output);
  });
});

test('results other than those of the native Hosts do not decide', () => {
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
