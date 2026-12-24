'use strict';

// Time limits for tests. A case that expects an answer uses ANSWER_LIMIT_MS
// for the limit under test and OUTER_LIMIT_MS for a limit around it, so that
// machine load does not reach either. A case that expects a kill uses
// runUntilKilled: a short limit stays fast, and a loaded machine that kills the
// child before it got far enough gets a longer one.

const { assert } = require('./tinytest');

const ANSWER_LIMIT_MS = 30000;
const OUTER_LIMIT_MS = 45000;
const RETRY_LIMITS_MS = [2000, 8000];
// run(limit) makes one attempt, killed(result) says that the limit ended it,
// and reached(result) says that the child did before that what the case needs.
// Returns { result, limit } of the first attempt for which both hold.
function runUntilKilled({ limitMs, run, killed, reached }) {
  if (typeof reached !== 'function') throw new TypeError('reached must say what the child did before the kill');
  const limits = [limitMs, ...RETRY_LIMITS_MS.filter((ms) => ms > limitMs)];
  for (const limit of limits) {
    const result = run(limit);
    assert.ok(killed(result), `the run ended before its ${limit} ms limit; a case that expects an answer uses ANSWER_LIMIT_MS`);
    if (reached(result)) return { result, limit };
  }
  return assert.fail(`the child did not get far enough in ${limits.at(-1)} ms`);
}

module.exports = { ANSWER_LIMIT_MS, OUTER_LIMIT_MS, runUntilKilled };
