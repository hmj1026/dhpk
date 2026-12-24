'use strict';

// Coverage for scripts/ci/run-portable-bounded-command.js.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { OUTER_LIMIT_MS, CHILD_LIFETIME_MS, runUntilKilled } = require('./_lib/run-until-killed');
const { pollUntil, processGone, killRecorded } = require('./_lib/poll-until');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'run-portable-bounded-command.js');

function runPortable(args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: OUTER_LIMIT_MS,
  });
}

test('runs a command with the requested Node heap cap and no bounded control variables', () => {
  const child = [
    "if (process.env.DHPK_BOUNDED_ALLOW_FALLBACK) process.exit(17);",
    "if (process.env.NODE_OPTIONS !== '--max-old-space-size=512') process.exit(18);",
    "console.log('portable command ok');",
  ].join('\n');
  const res = runPortable(['--timeout', '30s', '--node-heap-mb', '512', '--', process.execPath, '-e', child], {
    DHPK_BOUNDED_ALLOW_FALLBACK: '1',
  });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /portable command ok/);
});

test('returns 124 and terminates a command after the portable wall-time bound', () => {
  const res = runPortable(['--timeout', '1s', '--node-heap-mb', '512', '--', process.execPath, '-e', 'setTimeout(() => {}, 5000);']);
  assert.strictEqual(res.status, 124, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stderr, /timed out/i);
});

test('keeps SIGKILL escalation alive after the group leader exits on SIGTERM', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-portable-descendant-'));
  const startMarker = path.join(root, 'descendant-start');
  const pids = path.join(root, 'pids');
  const record = `require('node:fs').appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n');`;
  const hang = `setTimeout(() => {}, ${CHILD_LIFETIME_MS});`;
  const descendant = [
    "process.on('SIGTERM', () => {});",
    record,
    `require('node:fs').writeFileSync(${JSON.stringify(startMarker)}, String(process.pid));`,
    hang,
  ].join('\n');
  const child = [
    "const { spawn } = require('node:child_process');",
    record,
    `spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' });`,
    hang,
  ].join('\n');
  const descendantPid = () => (fs.existsSync(startMarker) ? Number(fs.readFileSync(startMarker, 'utf8')) : 0);
  try {
    const { result: res } = runUntilKilled({
      limitMs: 1000,
      run: (limitMs) => {
        fs.rmSync(startMarker, { force: true });
        return runPortable(['--timeout', `${limitMs / 1000}s`, '--node-heap-mb', '512', '--', process.execPath, '-e', child]);
      },
      killed: (result) => result.status === 124,
      // The descendant ignores SIGTERM and recorded its pid.
      reached: () => Number.isSafeInteger(descendantPid()) && descendantPid() > 0,
    });
    assert.strictEqual(res.status, 124, `${res.stdout}\n${res.stderr}`);
    assert.strictEqual(pollUntil(() => processGone(descendantPid())), true, 'portable timeout must kill descendants after the leader exits');
  } finally {
    killRecorded(pids);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects malformed portable runner configuration', () => {
  const res = runPortable(['--timeout', '0s', '--node-heap-mb', '512', '--', process.execPath, '-e', 'process.exit(0);']);
  assert.strictEqual(res.status, 2);
  assert.match(res.stderr, /Usage:/);
});

run('run-portable-bounded-command');
