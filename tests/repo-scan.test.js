'use strict';

// The observer that keeps test-scan-roots.json complete, in a copy of the tree.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');

const LIB = path.join(__dirname, '_lib');

function observe(source, table = {}) {
  const root = fs.realpathSync(makeTempDir('dhpk-repo-scan-'));
  for (const dir of ['tests/_lib', 'docs/a', 'docs/b', 'scripts/hooks']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.copyFileSync(path.join(LIB, 'repo-scan.js'), path.join(root, 'tests/_lib/repo-scan.js'));
  fs.writeFileSync(path.join(root, 'tests/_lib/test-scan-roots.json'), JSON.stringify(table));
  fs.writeFileSync(path.join(root, 'tests/x.test.js'), `const fs = require('node:fs'); const { execFileSync, spawnSync } = require('node:child_process');\n${source}`);
  return spawnSync(process.execPath, ['--require', './tests/_lib/repo-scan.js', 'tests/x.test.js'], { cwd: root, encoding: 'utf8' });
}

test('a test that lists an undeclared directory fails and gets the entry to add', () => {
  const done = observe("fs.readdirSync('docs/a');");
  assert.strictEqual(done.status, 1);
  assert.match(done.stderr, /REPO SCAN in x\.test\.js: it lists docs\/a .*set "x\.test\.js": \["docs\/a"\] in tests\/_lib\/test-scan-roots\.json/);
  assert.match(observe("fs.readdirSync('docs/a'); fs.readdirSync('docs/b'); process.exit(0);").stderr, /set "x\.test\.js": \["docs"\]/);
});

test('a git listing counts by its paths, and one without paths is the whole repository', () => {
  assert.match(observe("spawnSync('git', ['ls-files', '-z', '--', 'docs']);").stderr, /\["docs"\]/);
  for (const args of ["['ls-files', '-z']", "['-C', process.cwd(), 'ls-files', '*.md']"]) {
    assert.match(observe(`spawnSync('git', ${args});`).stderr, /\["\."\]/, args);
  }
});

test('a declared directory, a temporary one and the names at the top are accepted', () => {
  for (const [source, table] of [
    ["fs.readdirSync('docs/a');", { 'x.test.js': ['docs'] }],
    ["fs.readdirSync('docs/a', { recursive: true });", { 'x.test.js': ['.'] }],
    ["fs.readdirSync(require('node:os').tmpdir()); fs.readdirSync('.');", {}],
  ]) {
    const done = observe(source, table);
    assert.strictEqual(done.status, 0, done.stderr);
  }
});

run('repo-scan');
