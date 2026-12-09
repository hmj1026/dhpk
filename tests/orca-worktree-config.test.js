'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.resolve(__dirname, '..');
const DIRECTORY_ENTRIES = new Set(['.claude/skills', '.claude/commands']);

test('worktree include entries are literal, ignored, and untracked', () => {
  const includePath = path.join(ROOT, '.worktreeinclude');
  const entries = fs.readFileSync(includePath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

  assert.ok(entries.length > 0, '.worktreeinclude must list at least one path');

  for (const entry of entries) {
    for (const globCharacter of ['*', '?', '[', '!']) {
      assert.strictEqual(
        entry.includes(globCharacter),
        false,
        `${entry} must be a literal path without ${globCharacter}`,
      );
    }

    const tracked = spawnSync('git', ['ls-files', '--', entry], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(tracked.status, 0, tracked.stderr);
    assert.strictEqual(tracked.stdout.trim(), '', `${entry} must not be tracked`);

    const ignoreTarget = DIRECTORY_ENTRIES.has(entry) ? `${entry}/` : entry;
    const ignored = spawnSync('git', ['check-ignore', '--quiet', '--', ignoreTarget], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(ignored.status, 0, `${entry} must be gitignored`);
  }
});

test('orca.yaml configures npm ci during setup and no archive script', () => {
  const configPath = path.join(ROOT, 'orca.yaml');
  const lines = fs.readFileSync(configPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'));

  assert.ok(lines.some((line) => /^scripts:\s*$/.test(line)), 'scripts: block is required');
  assert.ok(lines.some((line) => /^\s+setup:/.test(line)), 'scripts.setup is required');
  assert.ok(lines.some((line) => /^\s+npm ci(\s|$)/.test(line) || /^\s+setup:.*npm ci(\s|$)/.test(line)),
    'scripts.setup must run npm ci');
  assert.strictEqual(lines.some((line) => /^\s*archive:/.test(line)), false, 'archive must not be set');
});

run('orca-worktree-config');
