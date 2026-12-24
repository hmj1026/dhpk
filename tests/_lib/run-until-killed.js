'use strict';

// Time limits for tests. A case that expects an answer uses ANSWER_LIMIT_MS
// for the limit under test and OUTER_LIMIT_MS for a limit around it, so that
// machine load does not reach either. A case that expects a kill uses
// runUntilKilled: a short limit stays fast, and a loaded machine that kills the
// child before it got far enough gets a longer one. A child that must be killed
// lives for CHILD_LIFETIME_MS, so that it never ends by itself while a case
// waits for its end, and the case ends it in its cleanup (killRecorded in
// poll-until.js).

const { assert } = require('./tinytest');

const ANSWER_LIMIT_MS = 30000;
const OUTER_LIMIT_MS = 45000;
const CHILD_LIFETIME_MS = 600000;
const RETRY_LIMITS_MS = [2000, 8000];
const OUTPUT_TAIL = 500;
const JSON_HEAD = 1000;

// A bounded text of what an attempt returned, for a failure message.
function describe(result) {
  if (!result || (result.stdout === undefined && result.stderr === undefined)) {
    const json = String(JSON.stringify(result));
    if (json.length <= JSON_HEAD + OUTPUT_TAIL) return json;
    return `${json.slice(0, JSON_HEAD)} ... ${json.slice(-OUTPUT_TAIL)}`;
  }
  const tail = (output) => String(output ?? '').slice(-OUTPUT_TAIL);
  return `status=${result.status} signal=${result.signal}\nstdout: ${tail(result.stdout)}\nstderr: ${tail(result.stderr)}`;
}

// run(limit) makes one attempt, killed(result) says that the limit ended it,
// and reached(result) says that the child did before that what the case needs.
// Returns { result, limit } of the first attempt for which both hold.
function runUntilKilled({ limitMs, run, killed, reached }) {
  if (typeof reached !== 'function') throw new TypeError('reached must say what the child did before the kill');
  const limits = [limitMs, ...RETRY_LIMITS_MS.filter((ms) => ms > limitMs)];
  let result;
  for (const limit of limits) {
    result = run(limit);
    assert.ok(killed(result), `the run ended before its ${limit} ms limit; a case that expects an answer uses ANSWER_LIMIT_MS\n${describe(result)}`);
    if (reached(result)) return { result, limit };
  }
  return assert.fail(`the child did not get far enough in ${limits.at(-1)} ms\n${describe(result)}`);
}

module.exports = { ANSWER_LIMIT_MS, OUTER_LIMIT_MS, CHILD_LIFETIME_MS, runUntilKilled };
