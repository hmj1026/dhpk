'use strict';

// Coverage for scripts/lib/release-parity.js: version parity across every
// version-bearing manifest and the CHANGELOG.md release heading, checked
// against one target SemVer version. Composes (does not duplicate) the
// manifest-to-manifest parity already covered by
// tests/codex-native-package-validate.test.js — this suite covers the target-version
// dimension and the changelog heading, which that suite does not.

const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { buildPackageFiles } = require('../scripts/build/build');
const { MANIFEST_PATHS, REGENERATED_RELEASE_DIRS, checkParity } = require('../scripts/lib/release-parity');
const { writeVersionManifests } = require('./_lib/release-manifest-fixtures');

function writeAgyInstallDocs(root, version) {
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  const line = `bin/dhpk distribution build agy-plugin --version=${version} --json\n`;
  fs.writeFileSync(path.join(root, 'docs', 'platform-installation.md'), line);
  fs.writeFileSync(path.join(root, 'docs', 'platform-installation.zh-TW.md'), line);
}

function mkRepo({ versions, changelogHeading, agyDocVersion = '1.0.0' } = {}) {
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
  writeAgyInstallDocs(root, agyDocVersion);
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
    'plugins/dhpk/.codex-plugin/plugin.json': version,
    'plugins/dhpk/plugin.json': version,
    'plugins/dhpk/provenance.json': version,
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
      agyDocVersion: '1.2.3',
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
    agyDocVersion: '1.2.3',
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
    agyDocVersion: '1.2.3',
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
    agyDocVersion: '1.2.3',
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
    agyDocVersion: '1.2.3',
  }, (root) => {
    const run = (args) => assert.strictEqual(spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' }).status, 0);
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
    agyDocVersion: '1.2.3',
  }, (root) => {
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('openai-submission manifest') && e.includes('1.2.2')));
  });
});

test('MANIFEST_PATHS lists retained version-bearing manifests, including native package provenance', () => {
  const originalPaths = [...MANIFEST_PATHS];
  const expectedPaths = [
    '.claude-plugin/plugin.json',
    'plugins/dhpk/.codex-plugin/plugin.json',
    'plugins/dhpk/plugin.json',
    'plugins/dhpk/provenance.json',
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

test('checkParity passes when every manifest, native package provenance, and the changelog heading match the target', () => {
  withRepo({ versions: Object.fromEntries(MANIFEST_PATHS.map((rel) => [rel, '1.2.3'])), changelogHeading: '## 1.2.3 — 2026-07-27 — Summary', agyDocVersion: '1.2.3' }, (root) => {
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, true, JSON.stringify(result.errors));
  });
});

test('checkParity fails when native package provenance drifts from the target', () => {
  withRepo({ versions: { '.claude-plugin/plugin.json': '1.2.3', 'plugins/dhpk/.codex-plugin/plugin.json': '1.2.3', 'plugins/dhpk/plugin.json': '1.2.3', 'plugins/dhpk/provenance.json': '1.2.2' }, changelogHeading: '## 1.2.3 — 2026-07-27 — Summary', agyDocVersion: '1.2.3' }, (root) => {
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('plugins/dhpk/provenance.json') && e.includes('1.2.2') && e.includes('1.2.3')));
  });
});

test('checkParity fails when the dhpk-stacks package manifest drifts from the target', () => {
  withRepo({ versions: { '.claude-plugin/plugin.json': '1.2.3', 'plugins/dhpk/.codex-plugin/plugin.json': '1.2.3', 'plugins/dhpk/plugin.json': '1.2.3', 'plugins/dhpk/provenance.json': '1.2.3', 'dist/claude-marketplace/stacks-package/.claude-plugin/plugin.json': '1.2.2' }, changelogHeading: '## 1.2.3 — 2026-07-27 — Summary', agyDocVersion: '1.2.3' }, (root) => {
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('dist/claude-marketplace/stacks-package/.claude-plugin/plugin.json') && e.includes('1.2.2') && e.includes('1.2.3')));
  });
});

test('checkParity reports every manifest that drifts from the target, with observed values', () => {
  withRepo({ versions: { 'plugins/dhpk/.codex-plugin/plugin.json': '1.2.4' }, changelogHeading: '## 1.2.3 — 2026-07-27 — Summary', agyDocVersion: '1.2.3' }, (root) => {
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('plugins/dhpk/.codex-plugin/plugin.json') && e.includes('1.2.4') && e.includes('1.2.3')));
  });
});

test('checkParity fails when the bilingual AGY generator pin lags the target', () => {
  withRepo({
    versions: {
      '.claude-plugin/plugin.json': '1.2.3',
      'plugins/dhpk/.codex-plugin/plugin.json': '1.2.3',
      'plugins/dhpk/plugin.json': '1.2.3',
      'plugins/dhpk/provenance.json': '1.2.3',
    },
    changelogHeading: '## 1.2.3 — 2026-07-27 — Summary',
    agyDocVersion: '1.2.2',
  }, (root) => {
    const result = checkParity(root, '1.2.3');
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('docs/platform-installation.md') && e.includes('1.2.2') && e.includes('1.2.3')));
    assert.ok(result.errors.some((e) => e.includes('docs/platform-installation.zh-TW.md')));
  });
});

test('checkParity fails when the changelog heading for the target version is missing', () => {
  withRepo({ changelogHeading: '## 0.9.0 — 2026-01-01 — Old', agyDocVersion: '1.2.3' }, (root) => {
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
      fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
      const agyPin = `bin/dhpk distribution build agy-plugin --version=${version} --json\n`;
      fs.writeFileSync(path.join(root, 'docs', 'platform-installation.md'), agyPin);
      fs.writeFileSync(path.join(root, 'docs', 'platform-installation.zh-TW.md'), agyPin);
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
        fs.writeFileSync(path.join(repo, 'plugins/dhpk/.codex-plugin/plugin.json'), JSON.stringify({ name: 'dhpk', version: '1.2.4' }));
        const res = spawnSync('node', [CLI, '--repo-root', repo, '--version', '1.2.3'], { encoding: 'utf8' });
        assert.notStrictEqual(res.status, 0);
        assert.match(res.stderr, /plugins\/dhpk\/\.codex-plugin\/plugin\.json/);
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

    test('fails when the bilingual AGY generator pin lags the tag version', () => {
      const repo = mkRepo('1.2.3');
      try {
        fs.writeFileSync(
          path.join(repo, 'docs', 'platform-installation.md'),
          'bin/dhpk distribution build agy-plugin --version=1.2.2 --json\n',
        );
        const res = spawnSync('node', [CLI, '--repo-root', repo, '--version', '1.2.3'], { encoding: 'utf8' });
        assert.notStrictEqual(res.status, 0);
        assert.match(res.stderr, /docs\/platform-installation\.md/);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });
  }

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

run('release-parity');
