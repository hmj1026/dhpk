'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { runUntilKilled, callWithOuterLimit, ANSWER_LIMIT_MS, OUTER_LIMIT_MS, CHILD_LIFETIME_MS } = require('./_lib/run-until-killed');

// Runs the helper on a child that is killed at every limit and gets far enough
// from `reachedAt` on. Returns the limits that were tried and the outcome.
function attempts(limitMs, reachedAt) {
  const tried = [];
  const outcome = () => runUntilKilled({
    limitMs,
    run: (limit) => { tried.push(limit); return { limit }; },
    killed: () => true,
    reached: (result) => result.limit >= reachedAt,
  });
  return { tried, outcome };
}

test('the first attempt that got far enough is returned with its limit', () => {
  const { tried, outcome } = attempts(150, 0);
  assert.deepStrictEqual(outcome(), { result: { limit: 150 }, limit: 150 });
  assert.deepStrictEqual(tried, [150]);
});

test('a kill that came too early is retried at 2000 and then 8000 ms', () => {
  const { tried, outcome } = attempts(150, 8000);
  assert.strictEqual(outcome().limit, 8000);
  assert.deepStrictEqual(tried, [150, 2000, 8000]);
});

test('only limits above the first one are retried', () => {
  const { tried, outcome } = attempts(2000, Infinity);
  assert.throws(outcome, /did not get far enough in 8000 ms/);
  assert.deepStrictEqual(tried, [2000, 8000]);
});

test('a child that was not killed fails at once and names ANSWER_LIMIT_MS', () => {
  let runs = 0;
  assert.throws(() => runUntilKilled({
    limitMs: 150,
    run: () => { runs += 1; },
    killed: () => false,
    reached: () => true,
  }), /ANSWER_LIMIT_MS/);
  assert.strictEqual(runs, 1);
});

// The message of the failure of a case whose every attempt returns `result`.
function failureOf(result, killed) {
  try {
    runUntilKilled({ limitMs: 8000, run: () => result, killed: () => killed, reached: () => false });
  } catch (error) {
    return error.message;
  }
  return assert.fail('the case did not fail');
}

test('both failures show the status, signal and end of the output of the child', () => {
  const child = { status: 7, signal: 'SIGKILL', stdout: `${'x'.repeat(5000)}last-out`, stderr: Buffer.from('last-err') };
  for (const killed of [false, true]) {
    const message = failureOf(child, killed);
    for (const part of ['status=7', 'signal=SIGKILL', 'last-out', 'last-err']) assert.ok(message.includes(part), message);
    assert.ok(message.length < 2000, String(message.length));
  }
});

test('both failures show the head and the end of a long JSON of a result of another shape', () => {
  for (const killed of [false, true]) {
    const message = failureOf({ report: 'first-part', rest: 'x'.repeat(5000), reason: 'last-part' }, killed);
    assert.ok(message.includes('first-part'), message);
    assert.ok(message.includes('last-part'), message);
    assert.ok(message.length < 2000, String(message.length));
    assert.ok(failureOf(undefined, killed).includes('undefined'));
  }
});

test('a missing reached is a TypeError before the child runs', () => {
  let runs = 0;
  assert.throws(() => runUntilKilled({
    limitMs: 150,
    run: () => { runs += 1; },
    killed: () => true,
  }), TypeError);
  assert.strictEqual(runs, 0);
});

test('the outer limit leaves room for an answer case to end first', () => {
  assert.strictEqual(ANSWER_LIMIT_MS, 30000);
  assert.strictEqual(OUTER_LIMIT_MS, 45000);
});

test('a child that must be killed outlives every limit that waits for its end', () => {
  assert.ok(CHILD_LIFETIME_MS >= 10 * OUTER_LIMIT_MS, String(CHILD_LIFETIME_MS));
});

function fixtureModule() {
  const file = path.join(makeTempDir('dhpk-outer-call-'), 'calls.js');
  fs.writeFileSync(file, [
    "exports.answer = async (value) => ({ value, error: Object.assign(new Error('late'), { code: 'ETIMEDOUT' }) });",
    "exports.block = () => require('node:child_process').spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 20000)']);",
  ].join('\n'));
  return file;
}

test('a call in an outer limit returns the result with the code of an Error', () => {
  assert.deepStrictEqual(callWithOuterLimit(fixtureModule(), 'answer', [{ a: 1 }]),
    { value: { a: 1 }, error: { code: 'ETIMEDOUT', message: 'late' } });
});

test('a call that stays blocked fails at the outer limit', () => {
  assert.throws(() => callWithOuterLimit(fixtureModule(), 'block', [], 500), /block did not return within 500 ms/);
});

run('run-until-killed');
