'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'ci', 'validate-comment-scripts.js');

// Runs the command on a temporary repository with these files.
function validateRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-comment-scripts-'));
  try {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    for (const args of [['init', '-q'], ['add', '-A']]) {
      assert.strictEqual(spawnSync('git', ['-C', root, ...args]).status, 0);
    }
    return spawnSync(process.execPath, [SCRIPT, '--repo-root', root], { encoding: 'utf8' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// #2577: the dispatcher deferred to a hook that was removed three months before.
test('a comment that names a removed script fails with its file, line and name', () => {
  const result = validateRepo({ 'scripts/hooks/stop.sh': '#!/usr/bin/env bash\n# Defers to stop-review-reminder.sh.\n' });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /scripts\/hooks\/stop\.sh:2: the comment names 'stop-review-reminder\.sh'/);
});

test('JavaScript and Python comments are read, also with a directory before the name', () => {
  const result = validateRepo({
    'scripts/a.js': '// See scripts/lib/old-name.js.\n/**\n * Mirrors old_tool.py.\n */\n',
    'scripts/b.py': '# Called by old-name.js\n',
  });
  assert.deepStrictEqual(result.stderr.match(/\S+:\d+(?=: the comment)/g), ['scripts/a.js:1', 'scripts/a.js:3', 'scripts/b.py:1']);
});

test('present scripts, patterns, code, tests and generated copies pass', () => {
  const result = validateRepo({
    'scripts/hooks/pre-edit.sh': '# pre-edit.sh, hooks/pre-edit.sh, stop-*.sh, <my-tool>.sh, $DIR/my-tool.sh, non-.py\nrun old-name.sh\n',
    'tests/a.test.js': '// old-name.js\n',
    'dist/plugin/a.js': '// old-name.js\n',
  });
  assert.strictEqual(result.status, 0, result.stderr);
});

test('an approved exception hides the line until it expires', () => {
  const line = (date) => ({ 'scripts/a.sh': `# old-name.sh dhpk:comment-script-ok consumer file (approved by Ann, expires ${date})\n` });
  assert.strictEqual(validateRepo(line('2999-01-01')).status, 0);
  assert.strictEqual(validateRepo(line('2020-01-01')).status, 1);
});

run('validate-comment-scripts');
