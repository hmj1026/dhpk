'use strict';

// Bounded synchronous poll on a completion signal. The deadline is a failure
// bound only: a passing test returns as soon as the predicate is truthy. The
// pause between polls lives here so test files carry no fixed wait.

const { ANSWER_LIMIT_MS } = require('./run-until-killed');

function requirePositiveSafeInteger(value, name, ErrorType) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ErrorType(`${name} must be a positive safe integer, got ${String(value)}`);
  }
}

function realPause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pollUntil(predicate, options = {}) {
  const {
    timeoutMs = ANSWER_LIMIT_MS,
    intervalMs = 25,
    now = Date.now,
    pause = realPause,
  } = options;
  requirePositiveSafeInteger(timeoutMs, 'timeoutMs', RangeError);
  requirePositiveSafeInteger(intervalMs, 'intervalMs', RangeError);
  const deadline = now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (now() >= deadline) return false;
    pause(intervalMs);
  }
}

function signalZeroGone(target, pid) {
  requirePositiveSafeInteger(pid, 'pid', TypeError);
  try {
    process.kill(target, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return true;
    throw error;
  }
  return false;
}

function processGone(pid) {
  requirePositiveSafeInteger(pid, 'pid', TypeError);
  return signalZeroGone(pid, pid);
}

function processGroupGone(pid) {
  requirePositiveSafeInteger(pid, 'pid', TypeError);
  return signalZeroGone(-pid, pid);
}

module.exports = { pollUntil, processGone, processGroupGone };
