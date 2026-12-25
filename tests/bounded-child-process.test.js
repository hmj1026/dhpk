'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { pollUntil, hasContent, processGroupGone, killRecorded } = require('./_lib/poll-until');
const { runNodeTest } = require('../scripts/lib/bounded-child-process');
const { CHILD_LIFETIME_MS, runUntilKilled, callWithOuterLimit } = require('./_lib/run-until-killed');

// The child hangs; its grandchild writes `started` at once and `marker` late, and
// hangs too. Both record their pid in `pids`.
function hangingFixture(prefix, preamble) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const child = path.join(root, 'child.js');
  const marker = path.join(root, 'grandchild-ran');
  const started = path.join(root, 'grandchild-started');
  const pids = path.join(root, 'pids');
  const record = `require('node:fs').appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); `;
  const hang = `setTimeout(() => {}, ${CHILD_LIFETIME_MS});`;
  const write = (markerDelayMs) => fs.writeFileSync(child, [
    "const { spawn } = require('node:child_process');",
    record,
    `spawn(process.execPath, ['-e', ${JSON.stringify(`${preamble}${record}require('node:fs').writeFileSync(${JSON.stringify(started)}, 'up'); setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'late'), ${markerDelayMs}); ${hang}`)}], { stdio: 'ignore' });`,
    hang,
  ].join('\n'));
  return { root, child, marker, started, pids, write };
}

const fixture = () => hangingFixture('dhpk-bounded-child-', '');

const stubbornFixture = () => hangingFixture('dhpk-bounded-stubborn-', "process.on('SIGTERM', () => {}); ");

function runUntilStarted({ child, marker, started, write }) {
  return runUntilKilled({
    limitMs: 2000,
    run: (limit) => {
      fs.rmSync(started, { force: true });
      fs.rmSync(marker, { force: true });
      // Late enough that the grandchild cannot write before the kill.
      write(limit + 6000);
      return callWithOuterLimit(require.resolve('../scripts/lib/bounded-child-process'), 'runNodeTest',
        [child, { timeoutMs: limit, env: process.env }]);
    },
    killed: (result) => result.error?.code === 'ETIMEDOUT',
    reached: () => fs.existsSync(started),
  }).result;
}

function stubbornDirectFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-direct-'));
  const child = path.join(root, 'child.js');
  const marker = path.join(root, 'direct-ran');
  fs.writeFileSync(child, [
    "process.on('SIGTERM', () => {});",
    `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'late'), 1500);`,
  ].join('\n'));
  return { root, child, marker };
}

function normalDescendantFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bounded-normal-'));
  const child = path.join(root, 'child.js');
  const marker = path.join(root, 'normal-descendant-ran');
  fs.writeFileSync(child, [
    "const { spawn } = require('node:child_process');",
    `spawn(process.execPath, ['-e', ${JSON.stringify(`setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'done'), 250)`)}], { stdio: 'ignore' });`,
  ].join('\n'));
  return { root, child, marker };
}

test('timed-out Node test leaves no grandchild running in the process group', () => {
  const hanging = fixture();
  const { root, marker, pids } = hanging;
  try {
    const result = runUntilStarted(hanging);
    assert.ok(result.error, 'spawnSync should report the timeout');
    assert.strictEqual(result.error.code, 'ETIMEDOUT');
    assert.ok(Number.isSafeInteger(result.pid) && result.pid > 0, 'result must carry the child pid');
    assert.strictEqual(pollUntil(() => processGroupGone(result.pid)), true, 'process group must be gone');
    assert.strictEqual(fs.existsSync(marker), false, 'grandchild must be terminated with its test group');
  } finally {
    killRecorded(pids);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('timed-out Node test force-kills descendants that ignore SIGTERM', () => {
  const hanging = stubbornFixture();
  const { root, marker, pids } = hanging;
  try {
    const result = runUntilStarted(hanging);
    assert.ok(result.error, 'spawnSync should report the timeout');
    assert.strictEqual(result.error.code, 'ETIMEDOUT');
    assert.ok(Number.isSafeInteger(result.pid) && result.pid > 0, 'result must carry the child pid');
    assert.strictEqual(pollUntil(() => processGroupGone(result.pid)), true, 'process group must be gone');
    assert.strictEqual(fs.existsSync(marker), false, 'stubborn descendants must be force-killed with their test group');
  } finally {
    killRecorded(pids);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('timed-out Node test force-kills a direct child that ignores SIGTERM', () => {
  const { root, child, marker } = stubbornDirectFixture();
  try {
    const result = runNodeTest(child, { timeoutMs: 100, env: process.env });
    assert.ok(result.error, 'spawnSync should report the timeout');
    assert.strictEqual(result.error.code, 'ETIMEDOUT');
    assert.strictEqual(result.signal, 'SIGKILL');
    assert.strictEqual(result.status, null);
    assert.strictEqual(fs.existsSync(marker), false, 'direct child must not finish after the timeout');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('successful Node test does not kill a descendant that is still flushing its result', () => {
  const { root, child, marker } = normalDescendantFixture();
  try {
    const result = runNodeTest(child, { timeoutMs: 10000, env: process.env });
    assert.strictEqual(result.status, 0, result.error && result.error.message);
    assert.strictEqual(pollUntil(() => hasContent(marker)), true, 'normal completion must not race descendant output cleanup');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('bounded-child-process');
