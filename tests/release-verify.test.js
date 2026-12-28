'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { makeTempDir } = require('./_lib/temp-dir');
const { writeVersionManifests } = require('./_lib/release-manifest-fixtures');
const { buildPackageFiles } = require('../scripts/build/build');
const { MANIFEST_PATHS, REGENERATED_RELEASE_DIRS, checkParity, releaseScope } = require('../scripts/lib/release-parity');
const {
  SCHEMA,
  PACKAGE_ROOTS,
  buildReleaseArtifactManifest,
  validateReleaseArtifactManifest,
  packageFingerprints,
} = require('../scripts/lib/release-artifact-manifest');

// --- verify cli ---

// Behavioral contract for scripts/release/release-verify.sh, the single
// pre-publish verification shared by the tag Release job (tag mode) and the
// release-PR rehearsal (dry-run mode). The script runs against a fixture
// checkout: stage commands are stubbed through PATH (`node`, `gh`) and a
// fixture `bin/dhpk`, so no environment override can skip a real stage.

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'release', 'release-verify.sh');
const SOURCE = fs.readFileSync(SCRIPT, 'utf8');

const NODE_STUB = `#!/usr/bin/env bash
printf 'node %s\\n' "$*" >> "$CALL_LOG"
if [ "$1" = "-e" ]; then exec "$REAL_NODE" "$@"; fi
script="$(basename "$1")"; shift
arg() { while [ "$#" -gt 0 ]; do if [ "$1" = "$KEY" ]; then printf '%s' "$2"; return; fi; shift; done; }
case "$script" in
  native-route-gate.js) [ "$FAIL_ROUTE" = "1" ] && exit 1 ;;
  build.js) [ "$FAIL_BUILD" = "1" ] && exit 1 ;;
  release-artifact-manifest.js) KEY=--output; echo '{}' > "$(arg "$@")" ;;
  release-publication-bundle.js)
    KEY=--notes-file; notes="$(arg "$@")"
    KEY=--output; cp "$notes" "$(arg "$@")"
    KEY=--digest-output; echo '{}' > "$(arg "$@")" ;;
  verify-publication-bundle.js)
    [ "$FAIL_STANDALONE" = "1" ] && exit 1
    KEY=--bundle; bundle="$(arg "$@")"
    KEY=--notes-output; cp "$bundle" "$(arg "$@")" ;;
esac
exit 0
`;

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeFixture({ preflightOutcome = 'PASS', preflightExit = 0 } = {}) {
  const tmp = makeTempDir('dhpk-release-verify-');
  const repo = path.join(tmp, 'repo');
  const stubs = path.join(tmp, 'stubs');
  fs.mkdirSync(path.join(repo, 'scripts', 'release'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'bin'), { recursive: true });
  fs.mkdirSync(stubs);
  fs.copyFileSync(SCRIPT, path.join(repo, 'scripts', 'release', 'release-verify.sh'));
  fs.copyFileSync(
    path.join(ROOT, 'scripts', 'release', 'extract-notes.sh'),
    path.join(repo, 'scripts', 'release', 'extract-notes.sh'),
  );
  fs.writeFileSync(path.join(repo, 'scripts', 'release', 'verify-publication-bundle.js'), '// verifier fixture\n');
  fs.writeFileSync(path.join(repo, '.claude-plugin', 'plugin.json'), '{"version":"1.2.3"}\n');
  fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), '# Changelog\n\n## 1.2.3 — 2026-09-24 — fixture\n\n- fixture note\n');
  fs.writeFileSync(path.join(repo, 'bin', 'dhpk'), `#!/usr/bin/env bash
printf 'dhpk %s\\n' "$*" >> "$CALL_LOG"
if [ "$1" = "harness" ]; then echo '{"outcome":"${preflightOutcome}"}'; exit ${preflightExit}; fi
echo '{}'
`, { mode: 0o755 });
  fs.writeFileSync(path.join(stubs, 'node'), NODE_STUB, { mode: 0o755 });
  fs.writeFileSync(path.join(stubs, 'gh'), '#!/bin/sh\nprintf "gh %s\\n" "$*" >> "$CALL_LOG"\n', { mode: 0o755 });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'release');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return { tmp, repo, stubs };
}

function runVerify(fixture, args, extraEnv = {}) {
  const log = path.join(fixture.tmp, 'calls.log');
  const output = path.join(fixture.tmp, 'github-output');
  fs.writeFileSync(log, '');
  fs.writeFileSync(output, '');
  const res = spawnSync('bash', [path.join(fixture.repo, 'scripts', 'release', 'release-verify.sh'), ...args], {
    cwd: fixture.repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${fixture.stubs}:${process.env.PATH}`,
      REAL_NODE: process.execPath,
      CALL_LOG: log,
      GITHUB_OUTPUT: output,
      GITHUB_RUN_ID: '4242',
      ...extraEnv,
    },
  });
  const stages = [...res.stdout.matchAll(/::group::release-verify \[[a-z-]+\] ([a-z-]+)/g)].map((m) => m[1]);
  return {
    res,
    stages,
    calls: fs.readFileSync(log, 'utf8'),
    outputs: Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n').filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2))),
  };
}

function withFixture(options, fn) {
  const fixture = makeFixture(options);
  try { return fn(fixture); } finally { fs.rmSync(fixture.tmp, { recursive: true, force: true }); }
}

test('dry-run verifies the publication bundle with a verifier copied outside the checkout', () => withFixture({}, (fixture) => {
  const out = path.join(fixture.tmp, 'out');
  const { res, calls, stages, outputs } = runVerify(fixture, ['--mode', 'dry-run', '--out-dir', out]);
  assert.strictEqual(res.status, 0, res.stderr + res.stdout);
  const verifyCall = calls.split('\n').find((line) => line.includes('verify-publication-bundle.js'));
  assert.ok(verifyCall, calls);
  assert.ok(!verifyCall.includes(fixture.repo), 'the standalone verifier must run from outside the checkout');
  assert.match(verifyCall, /--expected-tag v1\.2\.3 .*--expected-version 1\.2\.3/);
  assert.strictEqual(stages[stages.length - 1], 'standalone-verify');
  assert.ok(!stages.includes('provenance'), 'dry-run has no tag to prove');
  assert.match(calls, /node scripts\/release\/native-route-gate\.js\nnode scripts\/build\/build\.js --check\nnode scripts\/release\/release-artifact-manifest\.js/);
  assert.ok(!calls.includes('dhpk distribution'), `no package is built for a release: ${calls}`);
  for (const name of ['dhpk-release-notes.txt', 'dhpk-release-artifact-manifest.json', 'dhpk-release-publication-bundle.json', 'dhpk-release-publication-notes-digest.json']) {
    assert.ok(fs.existsSync(path.join(out, name)), `missing ${name}`);
  }
  assert.strictEqual(outputs.target_commit, git(fixture.repo, 'rev-parse', 'HEAD'));
  assert.strictEqual(outputs.target_tree, git(fixture.repo, 'rev-parse', 'HEAD^{tree}'));
  assert.match(outputs.notes_sha256, /^sha256:[0-9a-f]{64}$/);
  assert.match(outputs.verifier_sha256, /^sha256:[0-9a-f]{64}$/);
  assert.ok(!calls.includes('gh '), 'dry-run must never call gh');
}));

test('dry-run fails when the standalone publication verifier rejects the bundle', () => withFixture({}, (fixture) => {
  const { res, stages } = runVerify(fixture, ['--mode', 'dry-run', '--out-dir', path.join(fixture.tmp, 'out')], { FAIL_STANDALONE: '1' });
  assert.notStrictEqual(res.status, 0);
  assert.strictEqual(stages[stages.length - 1], 'standalone-verify');
  assert.match(res.stderr, /stage standalone-verify failed/);
}));

test('a failing native route gate or package build check stops before the manifest', () => withFixture({}, (fixture) => {
  for (const failure of ['FAIL_ROUTE', 'FAIL_BUILD']) {
    const { res, stages, calls } = runVerify(fixture, ['--mode', 'dry-run', '--out-dir', path.join(fixture.tmp, 'out')], { [failure]: '1' });
    assert.notStrictEqual(res.status, 0, failure);
    assert.strictEqual(stages[stages.length - 1], 'native-routes', failure);
    assert.ok(!calls.includes('release-artifact-manifest.js'), calls);
  }
}));

test('dry-run leaves nothing in TMPDIR after success or a rejected standalone verification (#1323)', () => withFixture({}, (fixture) => {
  const privateTmp = path.join(fixture.tmp, 'private-tmp');
  fs.mkdirSync(privateTmp);
  const out = path.join(fixture.tmp, 'out');
  const ok = runVerify(fixture, ['--mode', 'dry-run', '--out-dir', out], { TMPDIR: privateTmp });
  assert.strictEqual(ok.res.status, 0, ok.res.stderr + ok.res.stdout);
  assert.deepStrictEqual(fs.readdirSync(privateTmp), [], 'rehearsal directory leaked after success');
  const bad = runVerify(fixture, ['--mode', 'dry-run', '--out-dir', out], { TMPDIR: privateTmp, FAIL_STANDALONE: '1' });
  assert.notStrictEqual(bad.res.status, 0);
  assert.deepStrictEqual(fs.readdirSync(privateTmp), [], 'rehearsal directory leaked after failure');
  assert.ok(fs.existsSync(path.join(out, 'dhpk-release-notes.txt')), 'the caller out-dir deliverables must be kept');
}));

test('tag mode proves provenance first, writes run outputs, and skips the standalone verifier', () => withFixture({}, (fixture) => {
  git(fixture.repo, 'tag', 'v1.2.3');
  const { res, calls, stages, outputs } = runVerify(fixture, ['--mode', 'tag', '--tag', 'v1.2.3', '--out-dir', path.join(fixture.tmp, 'out')]);
  assert.strictEqual(res.status, 0, res.stderr + res.stdout);
  assert.strictEqual(stages[0], 'provenance');
  assert.ok(!calls.includes('verify-publication-bundle.js'), calls);
  assert.strictEqual(outputs.target_commit, git(fixture.repo, 'rev-list', '-n', '1', 'v1.2.3'));
  assert.ok(outputs.notes_sha256 && outputs.verifier_sha256 && outputs.target_tree, JSON.stringify(outputs));
  assert.ok(!calls.includes('gh '), 'verification must never call gh');
}));

test('the two modes run the same stages apart from tag provenance and the standalone verifier', () => withFixture({}, (fixture) => {
  git(fixture.repo, 'tag', 'v1.2.3');
  const tagRun = runVerify(fixture, ['--mode', 'tag', '--tag', 'v1.2.3', '--out-dir', path.join(fixture.tmp, 'tag')]);
  const dryRun = runVerify(fixture, ['--mode', 'dry-run', '--out-dir', path.join(fixture.tmp, 'dry')]);
  assert.strictEqual(tagRun.res.status, 0, tagRun.res.stderr);
  assert.strictEqual(dryRun.res.status, 0, dryRun.res.stderr);
  assert.deepStrictEqual(
    tagRun.stages.filter((name) => name !== 'provenance'),
    dryRun.stages.filter((name) => name !== 'standalone-verify'),
  );
  assert.deepStrictEqual(dryRun.stages, ['parity', 'preflight', 'packages', 'native-routes', 'manifest','notes', 'bundle', 'verifier-digest', 'standalone-verify']);
}));

test('tag mode rejects a tag that is not vX.Y.Z before any stage runs', () => withFixture({}, (fixture) => {
  const { res, calls, stages } = runVerify(fixture, ['--mode', 'tag', '--tag', 'v1.2', '--out-dir', path.join(fixture.tmp, 'out')]);
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /tag must match vX\.Y\.Z/);
  assert.deepStrictEqual(stages, []);
  assert.strictEqual(calls, '');
}));

test('tag mode rejects a tag commit outside origin/main before parity or packages', () => withFixture({}, (fixture) => {
  git(fixture.repo, 'checkout', '-q', '-b', 'side');
  fs.writeFileSync(path.join(fixture.repo, 'side.txt'), 'side\n');
  git(fixture.repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '-A');
  git(fixture.repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'side');
  git(fixture.repo, 'tag', 'v1.2.3');
  const { res, calls, stages } = runVerify(fixture, ['--mode', 'tag', '--tag', 'v1.2.3', '--out-dir', path.join(fixture.tmp, 'out')]);
  assert.notStrictEqual(res.status, 0);
  assert.match(res.stderr, /not contained in origin\/main/);
  assert.deepStrictEqual(stages, ['provenance']);
  assert.strictEqual(calls, '');
}));

test('a BLOCKED harness preflight fails verification', () => withFixture({ preflightOutcome: 'BLOCKED', preflightExit: 1 }, (fixture) => {
  const { res, stages } = runVerify(fixture, ['--mode', 'dry-run', '--out-dir', path.join(fixture.tmp, 'out')]);
  assert.notStrictEqual(res.status, 0);
  assert.strictEqual(stages[stages.length - 1], 'preflight');
}));

test('an UNAVAILABLE preflight on a standard runner stays non-blocking', () => withFixture({ preflightOutcome: 'UNAVAILABLE', preflightExit: 2 }, (fixture) => {
  const { res } = runVerify(fixture, ['--mode', 'dry-run', '--out-dir', path.join(fixture.tmp, 'out')]);
  assert.strictEqual(res.status, 0, res.stderr);
}));

test('release verification never tags or publishes', () => {
  const code = SOURCE.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  assert.doesNotMatch(code, /\bgit\s+tag\b/);
  assert.doesNotMatch(code, /\bgh\s+release\b/);
  assert.doesNotMatch(code, /\bgit\s+push\b/);
});

// --- parity ---

// Coverage for scripts/lib/release-parity.js: version parity across every
// version-bearing manifest and the CHANGELOG.md release heading, checked
// against one target SemVer version. Composes (does not duplicate) the
// manifest-to-manifest parity already covered by
// package validation suites cover structure; this suite covers the target-version
// dimension and the changelog heading.

function mkRepo({ versions, changelogHeading } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-release-parity-'));
  const overrides = versions || {};
  const claudeVersion = overrides['.claude-plugin/plugin.json'];
  const mirrored = claudeVersion === undefined ? {} : Object.fromEntries(MANIFEST_PATHS
    .filter((rel) => rel.startsWith('dist/') || rel === 'package.json')
    .map((rel) => [rel, claudeVersion]));
  writeVersionManifests(root, '1.0.0', { versions: { ...mirrored, ...overrides } });
  fs.writeFileSync(
    path.join(root, 'CHANGELOG.md'),
    `# Changelog\n\n## [Unreleased]\n\n${changelogHeading !== undefined ? changelogHeading : '## 1.0.0 — 2026-07-27 — Summary'}\n\nNotes.\n`
  );
  return root;
}

function withRepo(options, callback) {
  const root = mkRepo(options);
  try {
    return callback(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function allAtVersion(version) {
  return {
    '.claude-plugin/plugin.json': version,
    'dist/claude-marketplace/package/.claude-plugin/plugin.json': version,
    'distribution/stacks-plugin/plugin.json': version,
    'dist/claude-marketplace/stacks-package/.claude-plugin/plugin.json': version,
    'dist/claude-directory/package/.claude-plugin/plugin.json': version,
  };
}

test('checkParity fails when a tracked Claude package manifest lags the target', () => {
  for (const rel of [
    'dist/claude-marketplace/package/.claude-plugin/plugin.json',
    'dist/claude-directory/package/.claude-plugin/plugin.json',
  ]) {
    withRepo({
      versions: { ...allAtVersion('1.2.3'), [rel]: '1.2.2' },
      changelogHeading: '## 1.2.3 — 2026-07-27 — Summary',
    }, (root) => {
      const result = checkParity(root, '1.2.3');
      assert.strictEqual(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes(rel) && e.includes('1.2.2') && e.includes('1.2.3')));
    });
  }
});

test('checkParity fails when Portable Core provenance drifts from the target', () => {
  withRepo({
    versions: allAtVersion('1.2.3'),
    changelogHeading: '## 1.2.3 — 2026-07-27 — Summary',
  }, (root) => {
    const rel = 'dist/plugin/provenance.json';
    const provenance = buildPackageFiles({ version: '1.2.2' }).get('provenance.json');
    fs.writeFileSync(path.join(root, rel), provenance.content);
    const result = checkParity(root, '1.2.3');
    assert.deepStrictEqual(result.errors, [`${rel}: version '1.2.2' does not match target '1.2.3'`]);
    assert.strictEqual(result.ok, false);
  });
});

test('checkParity ignores leftover manifests from retired Claude profile outputs', () => {
  withRepo({
    versions: allAtVersion('1.2.3'),
    changelogHeading: '## 1.2.3 — 2026-07-27 — Summary',
  }, (root) => {
    for (const profile of ['minimal', 'full', 'compat-v1']) {
      const rel = `dist/claude-profiles/${profile}/package/plugin.json`;
      const target = path.join(root, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify({ version: '0.9.0' }));
    }
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, true, JSON.stringify(result.errors));
  });
});

test('checkParity fails when a manifest exists that no generator declares', () => {
  withRepo({
    versions: allAtVersion('1.2.3'),
    changelogHeading: '## 1.2.3 — 2026-07-27 — Summary',
  }, (root) => {
    const rel = 'plugins/new-host/plugin.json';
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), JSON.stringify({ version: '1.2.3' }));
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes(rel) && /not declared/.test(e)));
  });
});

test('checkParity ignores untracked and gitignored provenance files in a Git checkout', () => {
  withRepo({
    versions: allAtVersion('1.2.3'),
    changelogHeading: '## 1.2.3 — 2026-07-27 — Summary',
  }, (root) => {
    const run =(args) => assert.strictEqual(spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' }).status, 0);
    fs.writeFileSync(path.join(root, '.gitignore'), '.codex/artifacts/\n');
    run(['init', '-q']);
    run(['add', '.']);
    run(['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture']);
    for (const rel of ['.codex/artifacts/run1/provenance.json', 'scratch/untracked/provenance.json']) {
      fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), JSON.stringify({ sourceVersion: '0.0.1' }));
    }
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, true, JSON.stringify(result.errors));
  });
});

test('checkParity fails when the rendered OpenAI manifest version differs from the target', () => {
  withRepo({
    versions: { ...allAtVersion('1.2.3'), 'package.json': '1.2.2' },
    changelogHeading: '## 1.2.3 — 2026-07-27 — Summary',
  }, (root) => {
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('openai-submission manifest') && e.includes('1.2.2')));
  });
});

test('MANIFEST_PATHS lists retained version-bearing manifests', () => {
  const originalPaths = [...MANIFEST_PATHS];
  const expectedPaths = [
    '.claude-plugin/plugin.json',
    'dist/claude-marketplace/package/.claude-plugin/plugin.json',
    'distribution/stacks-plugin/plugin.json',
    'dist/claude-marketplace/stacks-package/.claude-plugin/plugin.json',
    'dist/claude-directory/package/.claude-plugin/plugin.json',
    'dist/plugin/.claude-plugin/plugin.json',
    'dist/plugin/.codex-plugin/plugin.json',
    'dist/plugin/.cursor-plugin/plugin.json',
    'dist/plugin/.antigravity-plugin/plugin.json',
    'dist/plugin/provenance.json',
    'dist/stacks/.claude-plugin/plugin.json',
    'dist/plugin/.grok-plugin/plugin.json',
    'dist/stacks/.grok-plugin/plugin.json',
    'package.json',
  ];
  assert.deepStrictEqual([...MANIFEST_PATHS].sort(), [...expectedPaths].sort());
  assert.deepStrictEqual(MANIFEST_PATHS, originalPaths);
});

test('checkParity rejects a non-semver target version', () => {
  withRepo({}, (root) => {
    const result = checkParity(root, '1.0');
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((e) => /semver/i.test(e)));
  });
});

test('checkParity passes when every manifest and the changelog heading match the target', () => {
  withRepo({ versions: Object.fromEntries(MANIFEST_PATHS.map((rel) => [rel, '1.2.3'])), changelogHeading: '## 1.2.3 — 2026-07-27 — Summary' }, (root) => {
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, true, JSON.stringify(result.errors));
  });
});

test('checkParity fails when the dhpk-stacks package manifest drifts from the target', () => {
  withRepo({ versions: { ...allAtVersion('1.2.3'), 'dist/claude-marketplace/stacks-package/.claude-plugin/plugin.json': '1.2.2' }, changelogHeading: '## 1.2.3 — 2026-07-27 — Summary' }, (root) => {
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('dist/claude-marketplace/stacks-package/.claude-plugin/plugin.json') && e.includes('1.2.2') && e.includes('1.2.3')));
  });
});

test('checkParity reports every Portable Core manifest that drifts from the target, with observed values', () => {
  withRepo({ versions: { 'dist/plugin/.codex-plugin/plugin.json': '1.2.4' }, changelogHeading: '## 1.2.3 — 2026-07-27 — Summary' }, (root) => {
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('dist/plugin/.codex-plugin/plugin.json') && e.includes('1.2.4') && e.includes('1.2.3')));
  });
});

test('checkParity fails when a Grok manifest has another version', () => {
  for (const rel of ['dist/plugin/.grok-plugin/plugin.json', 'dist/stacks/.grok-plugin/plugin.json']) {
    withRepo({ versions: { ...allAtVersion('1.2.3'), 'package.json': '1.2.3', [rel]: '1.2.2' }, changelogHeading: '## 1.2.3 — 2026-07-27 — Summary' }, (root) => {
      const result = checkParity(root, '1.2.3');
      assert.ok(result.errors.includes(`${rel}: version '1.2.2' does not match target '1.2.3'`), JSON.stringify(result.errors));
    });
  }
});

test('checkParity fails when the changelog heading for the target version is missing', () => {
  withRepo({ changelogHeading: '## 0.9.0 — 2026-01-01 — Old' }, (root) => {
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((e) => /changelog/i.test(e) && /heading/i.test(e)));
  });
});

  // Merged from tests/verify-release-parity-cli.test.js.
  {

    // CLI-level coverage for scripts/ci/verify-release-parity.js — the
    // release-only parity gate run against the tagged commit in release.yml.
    // Unlike prepare-release.js, this does NOT enforce a branch (release.yml
    // checks out the tag, which is detached HEAD on main, not develop).

    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { spawnSync } = require('node:child_process');

    const ROOT = path.join(__dirname, '..');
    const CLI = path.join(ROOT, 'scripts', 'ci', 'verify-release-parity.js');

    function mkRepo(version) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-verify-parity-'));
      writeVersionManifests(root, version);
      fs.writeFileSync(path.join(root, 'CHANGELOG.md'), `# Changelog\n\n## [Unreleased]\n\n## ${version} — 2026-07-27 — Summary\n\nNotes.\n`);
      return root;
    }

    test('passes when every surface matches the tag version, regardless of branch', () => {
      const repo = mkRepo('1.2.3');
      try {
        const res = spawnSync('node', [CLI, '--repo-root', repo, '--version', '1.2.3'], { encoding: 'utf8' });
        assert.strictEqual(res.status, 0, res.stderr);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });

    test('fails and lists every mismatched surface when a manifest drifts from the tag', () => {
      const repo = mkRepo('1.2.3');
      try {
        fs.writeFileSync(path.join(repo, 'dist/plugin/.codex-plugin/plugin.json'), JSON.stringify({ name: 'dhpk', version: '1.2.4' }));
        const res = spawnSync('node', [CLI, '--repo-root', repo, '--version', '1.2.3'], { encoding: 'utf8' });
        assert.notStrictEqual(res.status, 0);
        assert.match(res.stderr, /dist\/plugin\/\.codex-plugin\/plugin\.json/);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });

    test('fails and lists the dhpk-stacks package when its manifest drifts from the tag', () => {
      const repo = mkRepo('1.2.3');
      try {
        fs.writeFileSync(path.join(repo, 'dist/claude-marketplace/stacks-package/.claude-plugin/plugin.json'), JSON.stringify({ name: 'dhpk-stacks', version: '1.2.2' }));
        const res = spawnSync('node', [CLI, '--repo-root', repo, '--version', '1.2.3'], { encoding: 'utf8' });
        assert.notStrictEqual(res.status, 0);
        assert.match(res.stderr, /stacks-package\/\.claude-plugin\/plugin\.json/);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });
  }

test('the release scope holds no installation guide, because no release rewrites one', () => {
  const guides = releaseScope().filter((entry) => entry.path.startsWith('docs/platform-installation'));
  assert.deepStrictEqual(guides, []);
});

// A generated package left out of REGENERATED_RELEASE_DIRS keeps its old
// version and provenance after `prepare-release write`, and release-runner
// refuses the bump (v0.87.0: dist/plugin/ and dist/stacks/ were missing).
// Both directions are derived from the checkout, so a new generated tree
// fails here until it is registered.
const REPO_ROOT = path.join(__dirname, '..');
const regeneratedDirFor = (relPath) => REGENERATED_RELEASE_DIRS.find((dir) => relPath.startsWith(dir));

test('every tracked generated package (provenance.json) is a regenerated release directory', () => {
  const listed = spawnSync('git', ['ls-files', '--', '*provenance.json'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.strictEqual(listed.status, 0, listed.stderr);
  const packageRoots = listed.stdout.split('\n')
    .filter((rel) => /(^|\/)provenance\.json$/.test(rel) && !rel.includes('/skills/'))
    .map((rel) => `${path.posix.dirname(rel)}/`);
  assert.ok(packageRoots.length > 0, 'expected tracked generated packages');
  for (const root of packageRoots) {
    assert.ok(regeneratedDirFor(root), `${root} carries provenance.json but is not in REGENERATED_RELEASE_DIRS`);
  }
});

test('every version-bearing manifest under dist/ sits inside a regenerated release directory', () => {
  for (const relPath of MANIFEST_PATHS.filter((rel) => rel.startsWith('dist/'))) {
    assert.ok(regeneratedDirFor(relPath), `${relPath} is version-bearing but no REGENERATED_RELEASE_DIRS entry regenerates it`);
  }
});

// --- artifact manifest ---

const COMMITTED_ROOTS = ['dist/plugin', 'dist/stacks'];
const RECEIPT_SCHEMAS = ['dhpk.portable-core-package.v1', 'dhpk.portable-core-stacks.v1'];
const FIXTURE_IDENTITY = { targetCommit: 'a'.repeat(40), targetTree: 'b'.repeat(40) };

function currentIdentity() {
  const head = (revision) => execFileSync('git', ['rev-parse', revision], { cwd: ROOT, encoding: 'utf8' }).trim();
  return { targetCommit: head('HEAD'), targetTree: head('HEAD^{tree}') };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

function resealManifest(manifest) {
  const body = { ...manifest };
  delete body.manifestFingerprint;
  manifest.manifestFingerprint = `sha256:${crypto.createHash('sha256').update(JSON.stringify(canonical(body))).digest('hex')}`;
}

function build(root, identity) {
  return buildReleaseArtifactManifest({ root, ...identity, runId: 'test-run', version: '0.57.1' });
}

function validate(manifest, root, identity) {
  return validateReleaseArtifactManifest(manifest, { root, ...identity, expectedRunId: 'test-run', expectedVersion: '0.57.1' });
}

function withPackageFixture(fn) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-release-manifest-')));
  try {
    COMMITTED_ROOTS.forEach((packageRoot, index) => {
      fs.mkdirSync(path.join(root, packageRoot), { recursive: true });
      fs.writeFileSync(path.join(root, packageRoot, 'provenance.json'), `${JSON.stringify({ schema: RECEIPT_SCHEMAS[index], files: [] })}\n`);
      fs.writeFileSync(path.join(root, packageRoot, 'payload.txt'), 'payload\n', { mode: 0o644 });
    });
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('release artifact manifest binds the committed packages and validates cleanly', () => {
  const identity = currentIdentity();
  const manifest = build(ROOT, identity);
  assert.strictEqual(SCHEMA, 'dhpk.release-artifact-manifest.v2');
  assert.strictEqual(manifest.schema, SCHEMA);
  assert.deepStrictEqual(PACKAGE_ROOTS, COMMITTED_ROOTS);
  assert.deepStrictEqual(manifest.packageRoots, COMMITTED_ROOTS);
  assert.deepStrictEqual(manifest.packages.map((entry) => entry.packageRoot), COMMITTED_ROOTS);
  assert.deepStrictEqual(manifest.packages.map((entry) => entry.receiptSchema), RECEIPT_SCHEMAS);
  for (const entry of manifest.packages) {
    const receipt = fs.readFileSync(path.join(ROOT, entry.packageRoot, 'provenance.json'));
    assert.strictEqual(entry.receiptSha256, `sha256:${crypto.createHash('sha256').update(receipt).digest('hex')}`);
    assert.deepStrictEqual(entry.fingerprints, packageFingerprints(path.join(ROOT, entry.packageRoot)));
    assert.match(entry.bindingFingerprint, /^sha256:[0-9a-f]{64}$/);
  }
  const checked = validate(manifest, ROOT, identity);
  assert.strictEqual(checked.ok, true, checked.errors.join('; '));
});

test('release artifact manifest identifies stale targets, untrusted producers, and altered mode fingerprints', () => {
  withPackageFixture((root) => {
    const manifest = build(root, FIXTURE_IDENTITY);
    const rejects = (mutate, message) => {
      const altered = structuredClone(manifest);
      mutate(altered);
      resealManifest(altered);
      const result = validate(altered, root, FIXTURE_IDENTITY);
      assert.strictEqual(result.ok, false, message);
      assert.ok(result.errors.includes(message), `${message}: ${result.errors.join('; ')}`);
    };
    rejects((value) => { value.target.commit = '0'.repeat(40); }, 'manifest target commit/tree is stale or foreign to this checkout');
    rejects((value) => { value.producer.id = 'untrusted-cache'; }, 'manifest producer is not the trusted release package gate');
    rejects((value) => { value.runId = 'other-run'; }, 'manifest belongs to a different workflow run');
    rejects((value) => { value.version = '9.9.9'; }, 'manifest version does not match the release version');
    rejects((value) => { value.packages[0].fingerprints.modeFingerprint = `sha256:${'1'.repeat(64)}`; },
      'dist/plugin manifest identity does not match the current package');
  });
});

test('release artifact manifest refuses the old schema and any on-demand package', () => {
  withPackageFixture((root) => {
    const manifest = build(root, FIXTURE_IDENTITY);
    const refused = (label, mutate) => {
      const altered = structuredClone(manifest);
      mutate(altered);
      resealManifest(altered);
      assert.strictEqual(validate(altered, root, FIXTURE_IDENTITY).ok, false, label);
    };
    refused('old schema', (value) => { value.schema = 'dhpk.release-artifact-manifest.v1'; });
    refused('old surface list', (value) => { value.packageSurfaces = ['agent-plugin']; });
    refused('a surface entry', (value) => { value.packages[0].surface = 'agent-plugin'; });
    refused('an on-demand entry', (value) => { value.packages[0].packageRoot = 'dist/on-demand/dhpk-agent'; });
    refused('an on-demand root', (value) => { value.packageRoots.push('dist/on-demand/dhpk-agy'); });
    refused('an added on-demand package', (value) => {
      value.packages.push({ ...value.packages[0], packageRoot: 'dist/on-demand/dhpk-cursor' });
    });
    refused('a missing package', (value) => { value.packages.pop(); });
    refused('a duplicate package', (value) => { value.packages[1] = value.packages[0]; });
  });
});

test('release artifact manifest refuses drifted, missing, or foreign package trees', () => {
  for (const [label, mutate] of [
    ['changed bytes', (root) => fs.writeFileSync(path.join(root, 'dist/stacks/payload.txt'), 'changed\n')],
    ['changed mode', (root) => fs.chmodSync(path.join(root, 'dist/plugin/payload.txt'), 0o755)],
    ['added file', (root) => fs.writeFileSync(path.join(root, 'dist/plugin/extra.txt'), 'x\n')],
    ['missing package', (root) => fs.rmSync(path.join(root, 'dist/stacks'), { recursive: true })],
    ['foreign receipt', (root) => fs.writeFileSync(path.join(root, 'dist/plugin/provenance.json'), '{"schema":"other.v1"}\n')],
    ['symlinked entry', (root) => fs.symlinkSync('payload.txt', path.join(root, 'dist/plugin/link.txt'))],
  ]) {
    withPackageFixture((root) => {
      const manifest = build(root, FIXTURE_IDENTITY);
      mutate(root);
      assert.strictEqual(validate(manifest, root, FIXTURE_IDENTITY).ok, false, label);
    });
  }
  withPackageFixture((root) => {
    fs.writeFileSync(path.join(root, 'dist/plugin/provenance.json'), '{"schema":"other.v1"}\n');
    assert.throws(() => build(root, FIXTURE_IDENTITY), /dist\/plugin receipt schema/);
  });
});

test('package fingerprints distinguish byte changes from mode changes in a scratch package', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-release-package-fingerprint-'));
  const packageRoot = path.join(root, 'package');
  const packageFile = path.join(packageRoot, 'scripts', 'check.sh');
  try {
    fs.mkdirSync(path.dirname(packageFile), { recursive: true });
    fs.writeFileSync(packageFile, 'original bytes\n', { mode: 0o644 });
    const original = packageFingerprints(packageRoot);

    fs.writeFileSync(packageFile, 'changed bytes\n');
    const byteChange = packageFingerprints(packageRoot);
    assert.notStrictEqual(byteChange.contentFingerprint, original.contentFingerprint);
    assert.strictEqual(byteChange.modeFingerprint, original.modeFingerprint);

    fs.writeFileSync(packageFile, 'original bytes\n');
    fs.chmodSync(packageFile, 0o755);
    const modeChange = packageFingerprints(packageRoot);
    assert.strictEqual(modeChange.contentFingerprint, original.contentFingerprint);
    assert.notStrictEqual(modeChange.modeFingerprint, original.modeFingerprint);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('release-verify');
