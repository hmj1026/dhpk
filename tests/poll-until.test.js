'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { pollUntil, hasContent, processGone, processGroupGone, killRecorded } = require('./_lib/poll-until');
const { CHILD_LIFETIME_MS } = require('./_lib/run-until-killed');
const { makeTempDir } = require('./_lib/temp-dir');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

function fakeClock() {
  const clock = { time: 0, pauses: [] };
  clock.now = () => clock.time;
  clock.pause = (ms) => {
    clock.pauses.push(ms);
    clock.time += ms;
  };
  return clock;
}

test('pollUntil returns true on the first call without pausing', () => {
  const clock = fakeClock();
  let calls = 0;
  const result = pollUntil(() => { calls += 1; return true; }, { timeoutMs: 1000, intervalMs: 10, now: clock.now, pause: clock.pause });
  assert.strictEqual(result, true);
  assert.strictEqual(calls, 1);
  assert.deepStrictEqual(clock.pauses, []);
});

test('pollUntil returns true after several polls, pausing the interval between them', () => {
  const clock = fakeClock();
  let calls = 0;
  const result = pollUntil(() => { calls += 1; return calls === 4; }, { timeoutMs: 1000, intervalMs: 10, now: clock.now, pause: clock.pause });
  assert.strictEqual(result, true);
  assert.strictEqual(calls, 4);
  assert.deepStrictEqual(clock.pauses, [10, 10, 10]);
});

test('pollUntil returns false once the deadline passes', () => {
  const clock = fakeClock();
  let calls = 0;
  const result = pollUntil(() => { calls += 1; return false; }, { timeoutMs: 100, intervalMs: 30, now: clock.now, pause: clock.pause });
  assert.strictEqual(result, false);
  assert.strictEqual(calls, 5);
  assert.strictEqual(clock.time, 120);
});

test('hasContent is false for a missing and an empty file, and true after a write', () => {
  const file = path.join(makeTempDir('dhpk-has-content-'), 'signal');
  assert.strictEqual(hasContent(file), false);
  fs.writeFileSync(file, '');
  assert.strictEqual(hasContent(file), false);
  fs.writeFileSync(file, 'ready');
  assert.strictEqual(hasContent(file), true);
});

test('pollUntil propagates a predicate error', () => {
  const clock = fakeClock();
  assert.throws(
    () => pollUntil(() => { throw new Error('predicate failed'); }, { now: clock.now, pause: clock.pause }),
    /predicate failed/,
  );
});

test('pollUntil rejects limits that are not positive safe integers', () => {
  for (const bad of [0, -1, NaN, 1.5, '10', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => pollUntil(() => true, { timeoutMs: bad }), RangeError);
    assert.throws(() => pollUntil(() => true, { intervalMs: bad }), RangeError);
  }
});

test('processGone and processGroupGone report the current process as not gone', () => {
  assert.strictEqual(processGone(process.pid), false);
  if (process.platform !== 'win32') {
    // A group id equal to this pid exists only if this process leads a group; ESRCH or alive are both valid.
    assert.strictEqual(typeof processGroupGone(process.pid), 'boolean');
  }
});

test('processGone and processGroupGone report an unused pid as gone', () => {
  const unused = 2 ** 22 + 12345;
  assert.strictEqual(processGone(unused), true);
  if (process.platform !== 'win32') assert.strictEqual(processGroupGone(unused), true);
});

test('processGone and processGroupGone throw TypeError for an invalid pid', () => {
  for (const bad of [0, -1, NaN, '123', 1.5, null]) {
    assert.throws(() => processGone(bad), TypeError);
    assert.throws(() => processGroupGone(bad), TypeError);
  }
});

test('killRecorded ends the recorded processes and ignores ended ones and a missing file', async () => {
  const pidFile = path.join(makeTempDir('dhpk-kill-recorded-'), 'pids');
  killRecorded(pidFile);
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${CHILD_LIFETIME_MS})`], { stdio: 'ignore' });
  const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve(signal)));
  fs.writeFileSync(pidFile, `${2 ** 22 + 12345}\n${child.pid}\n`);
  killRecorded(pidFile);
  assert.strictEqual(await closed, 'SIGKILL');
});

run('poll-until');
