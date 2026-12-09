const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const yaml = require('js-yaml');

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
      assert.equal(
        entry.includes(globCharacter),
        false,
        `${entry} must be a literal path without ${globCharacter}`,
      );
    }

    const tracked = spawnSync('git', ['ls-files', '--', entry], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(tracked.status, 0, tracked.stderr);
    assert.equal(tracked.stdout.trim(), '', `${entry} must not be tracked`);

    const ignoreTarget = DIRECTORY_ENTRIES.has(entry) ? `${entry}/` : entry;
    const ignored = spawnSync('git', ['check-ignore', '--quiet', '--', ignoreTarget], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(ignored.status, 0, `${entry} must be gitignored`);
  }
});

test('orca.yaml parses and configures npm ci during setup', () => {
  const configPath = path.join(ROOT, 'orca.yaml');
  const config = yaml.load(fs.readFileSync(configPath, 'utf8'));

  assert.ok(config && typeof config === 'object' && !Array.isArray(config));
  assert.equal(typeof config.scripts?.setup, 'string');
  assert.match(config.scripts.setup, /\bnpm\s+ci\b/);
  assert.equal(config.scripts.archive, undefined);
});
