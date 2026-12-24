'use strict';

// CLI-level coverage for scripts/release/prepare-release.js:
//   - SemVer validation
//   - branch guard (refuses on main; the develop -> main PR IS the release
//     candidate per RELEASE.md, so preparation must run from develop)
//   - check mode: non-mutating, reports drift
//   - write mode: deterministic manifest + changelog updates, full changed-file report

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { writeVersionManifests } = require('./_lib/release-manifest-fixtures');
const { STACKS_SHARED_HOOK_LIBS, compileStacksPackage, check: checkClaudePackage } = require('../scripts/ci/gen-claude-marketplace-package');
const { check: checkPortableCore } = require('../scripts/build/build');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'release', 'prepare-release.js');

function fileFingerprint(file) {
  return `file:${require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
}

// Sources the Claude package generators read from the checkout: the Directory
// Plugin README, LICENSE, the artifact contract, and the dhpk-stacks manifest-adjacent files and hook
// libraries. The stacks plugin.json itself is written by writeVersionManifests.
function seedPackageSources(root) {
  const copy = (relative) => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, relative), path.join(root, relative));
  };
  for (const relative of [
    'distribution/directory-plugin/README.md', 'LICENSE', 'docs/contracts/artifact-contract.md',
    // Portable Core build inputs (scripts/build/): listing metadata and the
    // execution-policy kernel embedded into Cursor subagents.
    'manifests/listing-metadata.json', 'rules/execution-policy-kernel.md',
    'skills/flow-guide/assets/dhpk-icon.svg', 'hooks/hooks.json',
    'distribution/stacks-plugin/README.md', 'distribution/stacks-plugin/hooks/hooks.json',
    'distribution/stacks-plugin/scripts/hooks/stacks-pre-bash-dispatch.sh',
    'distribution/stacks-plugin/scripts/hooks/stacks-session-start.sh',
    ...STACKS_SHARED_HOOK_LIBS.map((library) => `scripts/hooks/_lib/${library}`),
  ]) copy(relative);
}

function mkRepo({ branch = 'develop' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-prepare-release-')));
  let ready = false;
  try {
    for (const rel of ['.claude-plugin', '.agents/plugins', 'changelog.d', 'manifests', 'skills/tdd-workflow', 'skills/code-trace', 'agents', 'rules', 'dist/claude-marketplace/package/.claude-plugin', 'dist/claude-directory/package/.claude-plugin', 'agent-traps', 'commands', 'hooks', 'modules', 'scripts', 'templates']) {
      fs.mkdirSync(path.join(root, rel), { recursive: true });
    }
    writeVersionManifests(root, '1.0.0');
    fs.copyFileSync(path.join(ROOT, '.claude-plugin', 'icon.png'), path.join(root, '.claude-plugin', 'icon.png'));
    const pluginManifestPath = path.join(root, '.claude-plugin', 'plugin.json');
    const pluginManifest = JSON.parse(fs.readFileSync(pluginManifestPath, 'utf8'));
    fs.writeFileSync(pluginManifestPath, `${JSON.stringify({
      ...pluginManifest,
      icon: './.claude-plugin/icon.png',
      homepage: 'https://github.com/hmj1026/dhpk',
      repository: 'https://github.com/hmj1026/dhpk',
      bugs: 'https://github.com/hmj1026/dhpk/issues',
      agents: ['./agents/sample.md'],
    }, null, 2)}\n`);
    seedPackageSources(root);
    fs.writeFileSync(path.join(root, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n## 1.0.0 — 2026-01-01 — Prior\n\nPrior notes.\n');
    fs.writeFileSync(path.join(root, 'skills/tdd-workflow', 'SKILL.md'), '---\nname: tdd-workflow\ndescription: Sample TDD skill\n---\n');
    fs.writeFileSync(path.join(root, 'agents', 'sample.md'), [
      '---',
      'name: sample',
      'description: Sample agent',
      'tools: Read, Bash',
      'model: sonnet',
      'color: blue',
      '---',
      '',
      '# Sample',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'rules', 'tool-routing.md'), '# Rule\n');
    fs.writeFileSync(path.join(root, 'skills', 'code-trace', 'SKILL.md'), [
      '---',
      'name: code-trace',
      'description: Sample skill',
      '---',
      '',
      '# Skill',
      '',
    ].join('\n'));
    fs.writeFileSync(
      path.join(root, 'manifests', 'distribution-inventory.json'),
      JSON.stringify({
        surfaces: ['claude-core'],
        skills: [
          { id: 'tdd', name: 'tdd-workflow', path: 'skills/tdd-workflow', lifecycle: 'promoted', profiles: [], surfaces: ['claude-core'] },
          { id: 'sample', name: 'code-trace', path: 'skills/code-trace', profiles: [], surfaces: ['agy-plugin'] },
        ],
        surface_membership: { 'agy-plugin': ['sample'] },
        agy_plugin: { agents: ['sample.md'], rules: ['rules/tool-routing.md'] },
      })
    );
    fs.writeFileSync(path.join(root, 'manifests', 'marketplace-selection.json'), JSON.stringify({
      schema: 'dhpk.marketplace-selection.v1',
      skills: [
        { id: 'tdd', authority: 'guidance-only', kind: 'entry', owner: 'tdd', selection: 'common' },
        { id: 'sample', authority: 'guidance-only', kind: 'entry', owner: 'sample', selection: 'common' },
      ],
    }));
    fs.writeFileSync(path.join(root, 'manifests', 'install-profiles.json'), JSON.stringify({
      profiles: {
        common: { skillIds: ['tdd'], modules: [] },
      },
    }));
    fs.writeFileSync(path.join(root, 'manifests', 'module-catalog.json'), JSON.stringify({ modules: [], stacks: [] }));
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    const agyPin = 'bin/dhpk distribution build agy-plugin --version=1.0.0 --json\n';
    fs.writeFileSync(path.join(root, 'docs', 'platform-installation.md'), agyPin);
    fs.writeFileSync(path.join(root, 'docs', 'platform-installation.zh-TW.md'), agyPin);
    fs.mkdirSync(path.join(root, 'docs', 'contracts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'contracts', 'marketplace-sync.md'), 'Marketplace package must stay in sync.\n');

    spawnSync('git', ['init', '-q'], { cwd: root });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: root });
    spawnSync('git', ['add', '-A'], { cwd: root });
    spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: root });
    spawnSync('git', ['checkout', '-q', '-b', branch], { cwd: root });
    ready = true;
    return root;
  } finally {
    if (!ready) fs.rmSync(root, { recursive: true, force: true });
  }
}

function runCli(repo, args, extraEnv = {}) {
  return spawnSync('node', [CLI, '--repo-root', repo, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
}

function testWithRepo(title, callback, options) {
  test(title, () => {
    const repo = mkRepo(options);
    try {
      return callback(repo);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
}

function releaseTargetPaths() {
  const res = spawnSync(process.execPath, [CLI, 'paths'], { cwd: ROOT, encoding: 'utf8' });
  assert.strictEqual(res.status, 0, `could not read release target scope: ${res.stderr}`);
  return [...new Set(res.stdout.trim().split('\n').map((line) => line.split(' ')[1]).filter(Boolean))];
}

function snapshotTree(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return { type: 'missing' };
    throw error;
  }
  const mode = stat.mode & 0o777;
  if (stat.isSymbolicLink()) return { type: 'symlink', mode, target: fs.readlinkSync(target) };
  if (stat.isDirectory()) {
    return {
      type: 'directory',
      mode,
      entries: fs.readdirSync(target).sort().map((name) => [name, snapshotTree(path.join(target, name))]),
    };
  }
  return { type: 'file', mode, fingerprint: fileFingerprint(target) };
}

function snapshotReleaseTargets(repo) {
  return releaseTargetPaths().map((relative) => [relative, snapshotTree(path.join(repo, relative))]);
}

function assertReleaseTargetsEqual(repo, expected, message) {
  assert.deepStrictEqual(snapshotReleaseTargets(repo), expected, message);
}

testWithRepo('the stacks package generator fails closed without the stack-skills manifests', (repo) => {
  for (const manifest of ['distribution-inventory.json', 'marketplace-selection.json']) {
    const hidden = path.join(repo, 'manifests', manifest);
    const kept = `${hidden}.kept`;
    const present = fs.existsSync(hidden);
    if (present) fs.renameSync(hidden, kept);
    try {
      assert.throws(
        () => compileStacksPackage({ root: repo }),
        (error) => /manifests\/distribution-inventory\.json and manifests\/marketplace-selection\.json/.test(error.message)
          && !/DHPK_|environment|\benv\b/i.test(error.message),
        `missing ${manifest} must throw without naming an environment variable`,
      );
    } finally {
      if (present) fs.renameSync(kept, hidden);
    }
  }
});

testWithRepo('rejects a non-semver version before touching anything', (repo) => {
  const before = snapshotReleaseTargets(repo);
  const res = runCli(repo, ['check', '--version', '1.2']);
  assert.notStrictEqual(res.status, 0);
  assert.match(res.stderr, /semver/i);
  assertReleaseTargetsEqual(repo, before, 'invalid versions must leave every release target unchanged');
});

testWithRepo('refuses to prepare a release on main', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
  const before = snapshotReleaseTargets(repo);
  const res = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget'], { DHPK_RELEASE_TARGET_BRANCH: 'main' });
  assert.notStrictEqual(res.status, 0);
  assert.match(res.stderr, /develop/i);
  assertReleaseTargetsEqual(repo, before, 'branch rejection must leave every release target unchanged');
}, { branch: 'main' });

testWithRepo('allows read-only parity checks on the merged publish target', (repo) => {
  const before = snapshotReleaseTargets(repo);
  const res = runCli(repo, ['check', '--version', '1.0.0'], { DHPK_RELEASE_TARGET_BRANCH: 'main' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /check PASS/);
  assertReleaseTargetsEqual(repo, before, 'read-only parity check must leave every release target unchanged');
}, { branch: 'main' });

testWithRepo('check mode reports drift without modifying files', (repo) => {
  const before = snapshotReleaseTargets(repo);
  const res = runCli(repo, ['check', '--version', '1.1.0']);
  assert.notStrictEqual(res.status, 0);
  assert.match(res.stderr, /1\.1\.0/);
  assertReleaseTargetsEqual(repo, before, 'check mode must leave every release target unchanged');
});

testWithRepo('write mode updates every manifest, promotes fragments, and reports the full changed-file list', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');

  const res = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget']);
  assert.strictEqual(res.status, 0, res.stderr);

  for (const rel of ['.claude-plugin/plugin.json']) {
    assert.match(res.stdout, new RegExp(rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `expected changed-file report to list ${rel}`);
  }
  assert.match(res.stdout, /regenerated Portable Core package/);
  assert.match(res.stdout, /CHANGELOG\.md/);

  const claudeManifest = JSON.parse(fs.readFileSync(path.join(repo, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.strictEqual(claudeManifest.version, '1.1.0');

  const portableCore = path.join(repo, 'dist', 'plugin');
  const codex = JSON.parse(fs.readFileSync(path.join(portableCore, '.codex-plugin', 'plugin.json'), 'utf8'));
  assert.strictEqual(codex.skills, './skills/');
  const provenance = JSON.parse(fs.readFileSync(path.join(portableCore, 'provenance.json'), 'utf8'));
  assert.strictEqual(provenance.sourceVersion, '1.1.0');
  assert.ok(provenance.files.some((entry) => entry.path === 'skills/tdd-workflow/SKILL.md'));
  assert.ok(fs.existsSync(path.join(portableCore, 'skills/tdd-workflow/SKILL.md')));

  // The Agent, Cursor and AGY packages are built on demand; the release writes
  // no committed tree for them.
  for (const name of ['dhpk-agent', 'dhpk-cursor', 'dhpk-agy']) {
    assert.ok(!fs.existsSync(path.join(repo, 'plugins', name)), `plugins/${name} must not be written`);
    assert.ok(!res.stdout.includes(`plugins/${name}/`), `report must not list plugins/${name}/`);
  }

  const changelog = fs.readFileSync(path.join(repo, 'CHANGELOG.md'), 'utf8');
  assert.ok(changelog.includes('## 1.1.0 — 2026-07-27 — Add widget'));
  assert.ok(!fs.existsSync(path.join(repo, 'changelog.d', 'feat.widget.md')));

  const expectedPin = 'bin/dhpk distribution build agy-plugin --version=1.1.0 --json';
  assert.match(res.stdout, /docs\/platform-installation\.md/);
  assert.match(res.stdout, /docs\/platform-installation\.zh-TW\.md/);
  assert.ok(fs.readFileSync(path.join(repo, 'docs', 'platform-installation.md'), 'utf8').includes(expectedPin));
  assert.ok(fs.readFileSync(path.join(repo, 'docs', 'platform-installation.zh-TW.md'), 'utf8').includes(expectedPin));
});

const AGENT_PAYLOAD = 'skills/dhpk-setup/data/codex-agents.json';

// The dhpk-setup skill with its generated payload at the current version.
function seedAgentPayload(repo) {
  const write = (relative, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, relative)), { recursive: true });
    fs.writeFileSync(path.join(repo, relative), text);
  };
  const extend = (relative, row) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(repo, relative), 'utf8'));
    manifest.skills.push(row);
    write(relative, JSON.stringify(manifest));
  };
  extend('manifests/distribution-inventory.json', { id: 'dhpk-setup', name: 'dhpk-setup', path: 'skills/dhpk-setup', lifecycle: 'promoted', profiles: [], surfaces: ['claude-core'] });
  extend('manifests/marketplace-selection.json', { id: 'dhpk-setup', authority: 'guidance-only', kind: 'entry', owner: 'dhpk-setup', selection: 'common' });
  write('skills/dhpk-setup/SKILL.md', '---\nname: dhpk-setup\ndescription: Sample setup skill\n---\n');
  write('codex/agents/one.toml', 'name = "one"\n');
  write(AGENT_PAYLOAD, `${JSON.stringify({ schema: 'dhpk.codex-agents-payload.v1', version: '1.0.0', files: {} })}\n`);
  spawnSync('git', ['add', '-A'], { cwd: repo });
  spawnSync('git', ['commit', '-q', '-m', 'payload'], { cwd: repo });
}

testWithRepo('write mode rewrites the Codex agent payload before the packages, and rollback restores it', (repo) => {
  seedAgentPayload(repo);
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
  const before = snapshotReleaseTargets(repo);
  const res = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget', '--operation-key', 'payload']);
  assert.strictEqual(res.status, 0, res.stderr);
  for (const relative of [AGENT_PAYLOAD, `dist/plugin/${AGENT_PAYLOAD}`, `dist/claude-marketplace/package/${AGENT_PAYLOAD}`]) {
    const document = JSON.parse(fs.readFileSync(path.join(repo, relative), 'utf8'));
    assert.strictEqual(document.version, '1.1.0', relative);
    assert.deepStrictEqual(document.files, { 'agents/one.toml': 'name = "one"\n' }, relative);
  }
  assert.ok(res.stdout.includes(AGENT_PAYLOAD), 'the changed-file report must list the payload');
  const reference = path.join(repo, '.claude', 'artifacts', 'release-backups', 'payload.json');
  const rollback = runCli(repo, ['rollback', '--backup-reference', reference]);
  assert.strictEqual(rollback.status, 0, rollback.stderr);
  assertReleaseTargetsEqual(repo, before, 'rollback must restore the payload with the other targets');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(repo, AGENT_PAYLOAD), 'utf8')).version, '1.0.0');
});

// A file where the package directory belongs stops the run while the payload is staged.
testWithRepo('write mode that fails while the payload is staged leaves it unchanged', (repo) => {
  seedAgentPayload(repo);
  const blocker = path.join(repo, 'dist', 'claude-directory');
  fs.rmSync(blocker, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(blocker), { recursive: true });
  fs.writeFileSync(blocker, 'not a directory\n');
  spawnSync('git', ['add', '-A', '-f'], { cwd: repo });
  spawnSync('git', ['commit', '-q', '-m', 'blocker'], { cwd: repo });
  const before = fileFingerprint(path.join(repo, AGENT_PAYLOAD));
  const res = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget']);
  assert.notStrictEqual(res.status, 0);
  assert.match(res.stderr, /write FAIL .*claude-directory/);
  assert.strictEqual(fileFingerprint(path.join(repo, AGENT_PAYLOAD)), before);
});

testWithRepo('write mode regenerates a drifted Claude marketplace package', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
  const generatedPackage = path.join(repo, 'dist', 'claude-marketplace', 'package');
  const generatedSync = path.join(generatedPackage, 'docs', 'contracts', 'marketplace-sync.md');
  try {
    assert.ok(!fs.existsSync(generatedSync));

    const res = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.deepStrictEqual(
      fs.readdirSync(path.join(generatedPackage, 'docs'), { recursive: true }).sort(),
      ['contracts', path.join('contracts', 'artifact-contract.md')],
      'the package ships runtime files only; the artifact contract is the one document agents read (#1500, #2387)',
    );
    assert.ok(fs.existsSync(path.join(generatedPackage, 'skills')), 'Directory Plugin must still ship runtime skills');

    const generatedPlugin = JSON.parse(fs.readFileSync(path.join(repo, 'dist', 'claude-marketplace', 'package', '.claude-plugin', 'plugin.json'), 'utf8'));
    assert.strictEqual(generatedPlugin.version, '1.1.0');
    assert.match(res.stdout, /claude-marketplace/);
    assert.match(res.stdout, /regenerated/i);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

testWithRepo('write mode leaves the Claude packages fresh against the version-bumped tree', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
  const res = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget']);
  assert.strictEqual(res.status, 0, res.stderr);

  for (const [kind, dir] of [['core', 'package'], ['stacks', 'stacks-package']]) {
    const out = path.join(repo, 'dist', 'claude-marketplace', dir);
    const verdict = checkClaudePackage({ root: repo, out, kind });
    assert.ok(verdict.ok, `${kind} package must match a fresh build of the bumped tree: ${verdict.error}`);
  }
  const dirVerdict = checkClaudePackage({ root: repo, out: path.join(repo, 'dist', 'claude-directory', 'package'), kind: 'directory' });
  assert.ok(dirVerdict.ok, `directory package must match a fresh build of the bumped tree: ${dirVerdict.error}`);
  const stacksRoot = path.join(repo, 'dist', 'claude-marketplace', 'stacks-package');
  const provenance = JSON.parse(fs.readFileSync(path.join(stacksRoot, 'provenance.json'), 'utf8'));
  const entry = provenance.files.find((file) => file.destination === '.claude-plugin/plugin.json');
  assert.strictEqual(entry.sha256, require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(stacksRoot, '.claude-plugin', 'plugin.json'))).digest('hex'));
});

testWithRepo('write mode rebuilds the Portable Core package at the target version', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
  const res = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget']);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /dist\/plugin\//);
  assert.match(res.stdout, /dist\/stacks\//);

  for (const manifest of ['plugin/.claude-plugin/plugin.json', 'plugin/.codex-plugin/plugin.json', 'stacks/.claude-plugin/plugin.json']) {
    const parsed = JSON.parse(fs.readFileSync(path.join(repo, 'dist', manifest), 'utf8'));
    assert.strictEqual(parsed.version, '1.1.0', `dist/${manifest} must carry the target version`);
  }
  const verdict = checkPortableCore({ root: repo, out: path.join(repo, 'dist', 'plugin') });
  assert.ok(verdict.ok, `Portable Core must match a fresh build of the bumped tree: ${[...verdict.drift, ...verdict.stacksDrift].join(', ')}`);
});

testWithRepo('write mode retains a durable rollback manifest and rollback restores the prior release tree', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
  const before = snapshotReleaseTargets(repo);
  try {
    const write = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget', '--operation-key', 'release-test-1']);
    assert.strictEqual(write.status, 0, write.stderr);
    const backupRoot = path.join(repo, '.claude', 'artifacts', 'release-backups');
    const manifests = fs.readdirSync(backupRoot).filter((name) => name.endsWith('.json'));
    assert.strictEqual(manifests.length, 1, `expected one durable rollback manifest in ${backupRoot}`);
    const reference = path.join(backupRoot, manifests[0]);
    const manifest = JSON.parse(fs.readFileSync(reference, 'utf8'));
    assert.strictEqual(manifest.operationKey, 'release-test-1');
    assert.ok(manifest.entries.length > 0);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(repo, '.claude-plugin', 'plugin.json'), 'utf8')).version, '1.1.0');

    const rollback = runCli(repo, ['rollback', '--backup-reference', reference]);
    assert.strictEqual(rollback.status, 0, rollback.stderr);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(repo, '.claude-plugin', 'plugin.json'), 'utf8')).version, '1.0.0');
    assert.match(fs.readFileSync(path.join(repo, 'CHANGELOG.md'), 'utf8'), /## 1\.0\.0/);
    const rolledBack = JSON.parse(fs.readFileSync(reference, 'utf8'));
    assert.ok(rolledBack.rolledBackAt);
    assertReleaseTargetsEqual(repo, before, 'rollback must restore every release target to its original state');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

testWithRepo('rollback resumes safely after an earlier entry was already restored', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
  const before = snapshotReleaseTargets(repo);
  try {
    const write = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget', '--operation-key', 'resume-rollback']);
    assert.strictEqual(write.status, 0, write.stderr);
    const reference = path.join(repo, '.claude', 'artifacts', 'release-backups', 'resume-rollback.json');
    const manifest = JSON.parse(fs.readFileSync(reference, 'utf8'));
    const index = manifest.entries.findIndex((entry) => entry.target.endsWith(path.join('.claude-plugin', 'plugin.json')));
    assert.ok(index >= 0);
    const entry = manifest.entries[index];
    fs.rmSync(entry.target, { recursive: true, force: true });
    fs.renameSync(entry.backup, entry.target);
    entry.backup = entry.backup;
    entry.rollbackStatus = 'RESTORED';
    entry.restoredFingerprint = fileFingerprint(entry.target);
    manifest.rollbackStatus = 'PARTIAL';
    fs.writeFileSync(reference, `${JSON.stringify(manifest, null, 2)}\n`);

    const rollback = runCli(repo, ['rollback', '--backup-reference', reference]);
    assert.strictEqual(rollback.status, 0, rollback.stderr);
    assert.ok(JSON.parse(fs.readFileSync(reference, 'utf8')).rolledBackAt);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(repo, '.claude-plugin', 'plugin.json'), 'utf8')).version, '1.0.0');
    assertReleaseTargetsEqual(repo, before, 'resumed rollback must restore every release target');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

testWithRepo('rollback recovers a publication interrupted before progress persistence', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
  const before = snapshotReleaseTargets(repo);
  try {
    const write = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget', '--operation-key', 'crash-window']);
    assert.strictEqual(write.status, 0, write.stderr);
    const reference = path.join(repo, '.claude', 'artifacts', 'release-backups', 'crash-window.json');
    const manifest = JSON.parse(fs.readFileSync(reference, 'utf8'));
    const index = manifest.entries.findIndex((entry) => entry.target.endsWith(path.join('.claude-plugin', 'plugin.json')));
    assert.ok(index >= 0);
    const entry = manifest.entries[index];
    const recovery = entry.recovery;
    fs.renameSync(entry.target, recovery);
    fs.renameSync(entry.backup, entry.target);
    manifest.rollbackStatus = 'IN_PROGRESS';
    fs.writeFileSync(reference, `${JSON.stringify(manifest, null, 2)}\n`);

    const rollback = runCli(repo, ['rollback', '--backup-reference', reference]);
    assert.strictEqual(rollback.status, 0, rollback.stderr);
    assert.ok(JSON.parse(fs.readFileSync(reference, 'utf8')).rolledBackAt);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(repo, '.claude-plugin', 'plugin.json'), 'utf8')).version, '1.0.0');
    assertReleaseTargetsEqual(repo, before, 'crash recovery must restore every release target');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

testWithRepo('rollback cleans a recovery slot left after RESTORED progress was persisted', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
  const before = snapshotReleaseTargets(repo);
  try {
    const write = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget', '--operation-key', 'cleanup-window']);
    assert.strictEqual(write.status, 0, write.stderr);
    const reference = path.join(repo, '.claude', 'artifacts', 'release-backups', 'cleanup-window.json');
    const manifest = JSON.parse(fs.readFileSync(reference, 'utf8'));
    const index = manifest.entries.findIndex((entry) => entry.target.endsWith(path.join('.claude-plugin', 'plugin.json')));
    assert.ok(index >= 0);
    const entry = manifest.entries[index];
    fs.renameSync(entry.target, entry.recovery);
    fs.renameSync(entry.backup, entry.target);
    entry.rollbackStatus = 'RESTORED';
    entry.restoredFingerprint = fileFingerprint(entry.target);
    manifest.rollbackStatus = 'PARTIAL';
    fs.writeFileSync(reference, `${JSON.stringify(manifest, null, 2)}\n`);

    const rollback = runCli(repo, ['rollback', '--backup-reference', reference]);
    assert.strictEqual(rollback.status, 0, rollback.stderr);
    assert.ok(JSON.parse(fs.readFileSync(reference, 'utf8')).rolledBackAt);
    assert.strictEqual(fs.existsSync(entry.recovery), false);
    assertReleaseTargetsEqual(repo, before, 'recovery-slot cleanup must restore every release target');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

testWithRepo('write mode refuses to replace an existing rollback manifest for the same operation key', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
  const backupRoot = path.join(repo, '.claude', 'artifacts', 'release-backups');
  fs.mkdirSync(backupRoot, { recursive: true });
  const reference = path.join(backupRoot, 'release-collision.json');
  fs.writeFileSync(reference, '{"sentinel":true}\n');
  const before = snapshotReleaseTargets(repo);
  try {
    const res = runCli(repo, [
      'write', '--version', '1.1.0', '--date', '2026-07-27',
      '--summary', 'Add widget', '--operation-key', 'release-collision',
    ]);
    assert.notStrictEqual(res.status, 0, res.stdout);
    assert.match(res.stderr, /already exists|operation/i);
    assert.strictEqual(fs.readFileSync(reference, 'utf8'), '{"sentinel":true}\n');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(repo, '.claude-plugin', 'plugin.json'), 'utf8')).version, '1.0.0');
    assertReleaseTargetsEqual(repo, before, 'operation-key collision must not change release targets');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

testWithRepo('rollback rejects a manifest target outside the canonical release target set', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
  try {
    const write = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget', '--operation-key', 'target-allowlist']);
    assert.strictEqual(write.status, 0, write.stderr);
    const reference = path.join(repo, '.claude', 'artifacts', 'release-backups', 'target-allowlist.json');
    const manifest = JSON.parse(fs.readFileSync(reference, 'utf8'));
    const config = path.join(repo, '.git', 'config');
    manifest.entries[0].target = config;
    manifest.entries[0].publishedFingerprint = fileFingerprint(config);
    fs.writeFileSync(reference, `${JSON.stringify(manifest, null, 2)}\n`);
    const before = snapshotReleaseTargets(repo);
    const rollback = runCli(repo, ['rollback', '--backup-reference', reference]);
    assert.notStrictEqual(rollback.status, 0, rollback.stdout);
    assert.match(rollback.stderr, /canonical|release target|allowlist|target/i);
    assert.ok(fs.existsSync(config), 'rollback must not remove arbitrary repository files');
    assertReleaseTargetsEqual(repo, before, 'rejected noncanonical target must leave release targets unchanged');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

testWithRepo('rollback rejects duplicate target or backup entries before mutating the tree', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
  try {
    const write = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget', '--operation-key', 'duplicate-entry']);
    assert.strictEqual(write.status, 0, write.stderr);
    const reference = path.join(repo, '.claude', 'artifacts', 'release-backups', 'duplicate-entry.json');
    const manifest = JSON.parse(fs.readFileSync(reference, 'utf8'));
    const duplicate = { ...manifest.entries[0] };
    manifest.entries.push(duplicate);
    fs.writeFileSync(reference, `${JSON.stringify(manifest, null, 2)}\n`);
    const before = snapshotReleaseTargets(repo);
    const rollback = runCli(repo, ['rollback', '--backup-reference', reference]);
    assert.notStrictEqual(rollback.status, 0, rollback.stdout);
    assert.match(rollback.stderr, /duplicate|target|backup/i);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(repo, '.claude-plugin', 'plugin.json'), 'utf8')).version, '1.1.0');
    assertReleaseTargetsEqual(repo, before, 'rejected duplicate entries must leave release targets unchanged');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

testWithRepo('rollback refuses a manifest outside the repository backup root', (repo) => {
  let externalRoot;
  try {
    externalRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-external-rollback-')));
    const reference = path.join(externalRoot, 'external.json');
    fs.writeFileSync(reference, JSON.stringify({
      schema: 'dhpk.release.rollback.v1',
      operationKey: 'external',
      backupDirectory: path.join(externalRoot, 'external'),
      entries: [],
    }));
    fs.mkdirSync(path.join(externalRoot, 'external'));
    const before = snapshotReleaseTargets(repo);
    const res = runCli(repo, ['rollback', '--backup-reference', reference]);
    assert.notStrictEqual(res.status, 0, res.stdout);
    assert.match(res.stderr, /repository backup root/i);
    assertReleaseTargetsEqual(repo, before, 'external manifest rejection must leave release targets unchanged');
  } finally {
    if (externalRoot) fs.rmSync(externalRoot, { recursive: true, force: true });
  }
});

testWithRepo('write mode fails closed when the bilingual AGY generator pin is missing', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
  fs.writeFileSync(path.join(repo, 'docs', 'platform-installation.md'), '# no generator command\n');
  fs.writeFileSync(path.join(repo, 'docs', 'platform-installation.zh-TW.md'), '# no generator command\n');
  const before = snapshotReleaseTargets(repo);
  const res = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget']);
  assert.notStrictEqual(res.status, 0, res.stdout);
  assert.match(res.stderr, /AGY generator pin|dhpk distribution/i);
  assertReleaseTargetsEqual(repo, before, 'missing generator pins must leave every release target unchanged');
});

testWithRepo('write mode fails and changes nothing when fragments are invalid', (repo) => {
  fs.writeFileSync(path.join(repo, 'changelog.d', 'bogus.widget.md'), 'scope: widget\nnote: x\n');
  const before = snapshotReleaseTargets(repo);

  const res = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget']);
  assert.notStrictEqual(res.status, 0);
  assertReleaseTargetsEqual(repo, before, 'invalid fragments must leave every release target unchanged');
});

testWithRepo('write mode fails closed when an inventory-selected Agent/Cursor skill is skipped', (repo) => {
  try {
    const inventoryPath = path.join(repo, 'manifests', 'distribution-inventory.json');
    fs.writeFileSync(inventoryPath, JSON.stringify({
      skills: [
        { id: 'tdd', name: 'tdd-workflow', path: 'skills/tdd-workflow', lifecycle: 'promoted', surfaces: ['claude-core'] },
        { id: 'portable', name: 'dhpk-portable', path: 'skills/code-trace', surfaces: ['agent-plugin', 'cursor-plugin'] },
      ],
    }));
    fs.writeFileSync(path.join(repo, 'skills/code-trace', 'SKILL.md'), '---\nname: wrong-name\ndescription: broken\n---\n');
    fs.writeFileSync(path.join(repo, 'changelog.d', 'feat.widget.md'), 'scope: widget\nnote: Add the widget.\n');
    const before = snapshotReleaseTargets(repo);
    const res = runCli(repo, ['write', '--version', '1.1.0', '--date', '2026-07-27', '--summary', 'Add widget']);
    assert.notStrictEqual(res.status, 0, res.stdout);
    assert.match(res.stderr, /skipped selected skills|validation failed/i);
    assertReleaseTargetsEqual(repo, before, 'skipped selected skills must leave every release target unchanged');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

// `paths` publishes the release scope for release-runner.sh. It must cover
// every surface a real version bump rewrites (v0.63.1 bump shape below) and
// needs neither a version nor the develop branch.
test('paths prints the release scope covering every surface a version bump rewrites', () => {
  const res = spawnSync(process.execPath, [CLI, 'paths'], { cwd: ROOT, encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
  const entries = res.stdout.trim().split('\n').map((line) => line.split(' '));
  for (const [kind, value] of entries) {
    assert.ok(['file', 'dir', 'deleted'].includes(kind), `unknown scope kind '${kind}'`);
    assert.ok(value && !value.startsWith('/') && !value.includes('..'), `scope path must be repo-relative: ${value}`);
    if (kind !== 'file') assert.ok(value.endsWith('/'), `directory scope must end with '/': ${value}`);
  }
  const permits = (changed, deleted = false) => entries.some(([kind, value]) => (
    (kind === 'file' && value === changed)
    || (kind === 'dir' && changed.startsWith(value))
    || (kind === 'deleted' && deleted && changed.startsWith(value))
  ));
  const bump = [
    '.claude-plugin/plugin.json', 'CHANGELOG.md',
    'docs/platform-installation.md', 'docs/platform-installation.zh-TW.md',
    'dist/claude-marketplace/package/.claude-plugin/plugin.json',
    'dist/claude-marketplace/package/skills/tdd-workflow/SKILL.md',
    'dist/claude-marketplace/stacks-package/provenance.json',
    'dist/claude-directory/package/.claude-plugin/plugin.json',
    'dist/plugin/.claude-plugin/plugin.json', 'dist/plugin/.codex-plugin/plugin.json', 'dist/plugin/provenance.json',
    'dist/plugin/skills/tdd-workflow/SKILL.md', 'dist/stacks/provenance.json',
    AGENT_PAYLOAD,
  ];
  for (const changed of bump) assert.ok(permits(changed), `release scope must permit ${changed}`);
  for (const profile of ['minimal', 'full', 'compat-v1']) {
    assert.ok(!permits(`dist/claude-profiles/${profile}/package/plugin.json`), `release scope must exclude retired ${profile} profile output`);
  }
  for (const onDemand of ['plugins/dhpk-agent/provenance.json', 'plugins/dhpk-agy/fingerprints.json', 'plugins/dhpk-cursor/provenance.json']) {
    assert.ok(!permits(onDemand), `release scope must exclude the on-demand package path ${onDemand}`);
  }
  assert.ok(permits('changelog.d/fix.promoted.md', true), 'promoted fragments may be deleted');
  assert.ok(!permits('changelog.d/fix.promoted.md', false), 'changelog.d/ is deletion-only');
  assert.ok(!permits('scripts/release/prepare-release.js'), 'source files are outside the release scope');
});

run('prepare-release-cli');
