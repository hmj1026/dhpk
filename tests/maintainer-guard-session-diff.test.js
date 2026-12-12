'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'maintainer', 'guard-session-diff.js');

function makeFakeCheckout(dir, blockToken) {
  const hookDir = path.join(dir, 'scripts', 'hooks');
  fs.mkdirSync(hookDir, { recursive: true });
  fs.writeFileSync(
    path.join(hookDir, 'pre-bash-dispatch.sh'),
    `#!/usr/bin/env bash
payload="$(cat)"
if printf '%s' "$payload" | grep -qF '${blockToken}'; then
  echo "blocked ${blockToken}" >&2
  exit 2
fi
exit 0
`,
    { mode: 0o755 },
  );
}

test('--help exits 0 and prints usage', () => {
  const res = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('--base'), res.stdout);
  assert.ok(res.stdout.includes('--head'), res.stdout);
});

test('reports newly blocked and newly allowed counts and samples on synthetic fixture', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-session-diff-'));
  try {
    const baseDir = path.join(tmp, 'base');
    const headDir = path.join(tmp, 'head');
    makeFakeCheckout(baseDir, 'OLD_BLOCK');
    makeFakeCheckout(headDir, 'NEW_BLOCK');

    const cmdFile = path.join(tmp, 'commands.jsonl');
    const lines = [
      JSON.stringify({ command: 'echo ok' }),
      JSON.stringify({ command: 'echo NEW_BLOCK 1' }),
      JSON.stringify({ command: 'echo NEW_BLOCK 2' }),
      JSON.stringify({ command: 'echo OLD_BLOCK 1' }),
    ];
    fs.writeFileSync(cmdFile, `${lines.join('\n')}\n`);

    const res = spawnSync(
      process.execPath,
      [SCRIPT, '--base', baseDir, '--head', headDir, '--input', cmdFile, '--json'],
      { encoding: 'utf8' },
    );
    assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
    const report = JSON.parse(res.stdout);
    assert.strictEqual(report.total, 4);
    assert.strictEqual(report.newlyBlockedCount, 2);
    assert.strictEqual(report.newlyAllowedCount, 1);
    assert.strictEqual(report.newlyBlockedSamples.length, 2);
    assert.strictEqual(report.newlyAllowedSamples.length, 1);
    assert.ok(report.newlyBlockedSamples.some((s) => s.includes('NEW_BLOCK 1')));
    assert.ok(report.newlyAllowedSamples.some((s) => s.includes('OLD_BLOCK 1')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

run('maintainer-guard-session-diff');
