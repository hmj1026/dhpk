'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'validate-spec-paths.js');
const SPEC = 'openspec/specs/sample/spec.md';
const BASELINE = 'scripts/ci/spec-paths-baseline.json';
const ALLOWED = 'scripts/ci/spec-paths-allowed.json';

function write(root, file, text) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

// Runs the command on a temporary repository. A null value leaves a file out.
function validateRepo({ spec = null, baseline = [], allowed = {}, git = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-spec-paths-'));
  try {
    write(root, 'scripts/lib/tracked.js', '');
    if (spec !== null) write(root, SPEC, spec);
    if (baseline !== null) write(root, BASELINE, JSON.stringify(baseline));
    if (allowed !== null) write(root, ALLOWED, JSON.stringify(allowed));
    if (git) {
      for (const args of [['init', '-q'], ['add', '-A']]) {
        assert.strictEqual(spawnSync('git', ['-C', root, ...args]).status, 0);
      }
    }
    return spawnSync(process.execPath, [SCRIPT, '--repo-root', root], {
      encoding: 'utf8',
      env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(root) },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a new unknown path fails and names the file, the line and the path', () => {
  const result = validateRepo({ spec: '# sample\n\nRun `node scripts/lib/gone.js:12 --check`.\n' });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /openspec\/specs\/sample\/spec\.md:3: 'scripts\/lib\/gone\.js' is not a tracked file or directory/);
});

test('a path below a removed top-level directory fails', () => {
  const result = validateRepo({ spec: 'The package `plugins/dhpk-agent/` is published.\n' });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /'plugins\/dhpk-agent'/);
});

test('tracked paths, patterns, placeholders and other texts pass', () => {
  const result = validateRepo({
    spec: [
      '`scripts/lib/tracked.js` `scripts/lib/` `./scripts/lib/tracked.js#usage` `scripts/lib/tracked.js:3-9`.',
      '`scripts/*.js` `scripts/<name>.js` `scripts/{a,b}.js` `scripts/$NAME` `scripts/...` `scripts/[id]`.',
      '`~/.gemini/config/plugins/dhpk/` `/dhpk:do` `name/description` `gone.js`.',
      '`scripts/lib/tracked.js:` `scripts/lib/tracked.js::name` `scripts/lib/tracked.js:fn`.',
    ].join('\n'),
  });
  assert.strictEqual(result.status, 0, result.stderr);
});

test('an allowed path passes, by name or below an allowed directory', () => {
  const result = validateRepo({
    spec: 'Reads `scripts/verify.env` and `scripts/artifacts/a/b.md`.\n',
    allowed: { 'scripts/verify.env': 'consumer file', 'scripts/artifacts/': 'run-time output' },
  });
  assert.strictEqual(result.status, 0, result.stderr);
});

test('an allow entry that names specs allows the path in those specs only', () => {
  const spec = 'The package `plugins/dhpk/` is retired.\n';
  const entry = (specs) => ({ 'plugins/dhpk': { reason: 'named for its retirement', specs } });
  const listed = validateRepo({ spec, allowed: entry([SPEC]) });
  assert.strictEqual(listed.status, 0, listed.stderr);
  const other = validateRepo({ spec, allowed: entry(['openspec/specs/other/spec.md']) });
  assert.strictEqual(other.status, 1, other.stdout);
  assert.match(other.stderr, /openspec\/specs\/sample\/spec\.md:1: 'plugins\/dhpk'/);
  assert.match(other.stderr, /spec-paths-allowed\.json: 'plugins\/dhpk' allows nothing/);
});

test('an allow entry that allows nothing fails', () => {
  const result = validateRepo({
    spec: '`scripts/lib/tracked.js`\n',
    allowed: { 'scripts/verify.env': 'consumer file', 'scripts/lib/tracked.js': 'tracked' },
  });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /spec-paths-allowed\.json: 'scripts\/verify\.env' allows nothing; remove the entry/);
  assert.match(result.stderr, /spec-paths-allowed\.json: 'scripts\/lib\/tracked\.js' allows nothing/);
});

test('an allow entry without a reason fails', () => {
  const result = validateRepo({ spec: '`scripts/verify.env`\n', allowed: { 'scripts/verify.env': '' } });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /spec-paths-allowed\.json: 'scripts\/verify\.env' has no reason/);
});

test('a baselined path passes', () => {
  const result = validateRepo({ spec: '`scripts/gone.js`\n', baseline: [`${SPEC} scripts/gone.js`] });
  assert.strictEqual(result.status, 0, result.stderr);
});

test('a baseline entry that no longer occurs fails', () => {
  const result = validateRepo({ spec: '`scripts/lib/tracked.js`\n', baseline: [`${SPEC} scripts/gone.js`] });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /spec-paths-baseline\.json: '.* scripts\/gone\.js' no longer occurs; remove the entry/);
});

test('tracked files that cannot be read fail the check', () => {
  const result = validateRepo({ spec: 'text\n', git: false });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /cannot list the tracked files/);
});

test('a missing specs directory, baseline or allow list fails with a clear message', () => {
  for (const [options, message] of [
    [{}, /openspec\/specs is missing or has no spec file/],
    [{ spec: 'text\n', baseline: null }, /cannot read scripts\/ci\/spec-paths-baseline\.json/],
    [{ spec: 'text\n', allowed: null }, /cannot read scripts\/ci\/spec-paths-allowed\.json/],
  ]) {
    const result = validateRepo(options);
    assert.strictEqual(result.status, 1, result.stdout);
    assert.match(result.stderr, message);
  }
});

test('the repository specs name no unknown path', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--repo-root', ROOT], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
});

run('validate-spec-paths');
