'use strict';

// Bounded synchronous poll on a completion signal. The deadline is a failure
// bound only: a passing test returns as soon as the predicate is truthy. The
// pause between polls lives here so test files carry no fixed wait.

const fs = require('node:fs');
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

// True when a signal file has content. A file exists before its content is
// written, so a wait for existence alone can read an empty file.
function hasContent(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat !== undefined && stat.size > 0;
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

// Cleanup for long-living children: each one appends its pid, one per line, to
// `pidFile`. Kills those that are left, with their group when they lead one.
function killRecorded(pidFile) {
  if (!fs.existsSync(pidFile)) return;
  const pids = fs.readFileSync(pidFile, 'utf8').split('\n').map(Number)
    .filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  for (const target of pids.flatMap((pid) => [-pid, pid])) {
    try {
      process.kill(target, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
}

module.exports = { pollUntil, hasContent, processGone, processGroupGone, killRecorded };
