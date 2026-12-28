'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const { describeToolchain, toolchainNotes, APPLE_PYTHON } = require('../scripts/lib/toolchain-identity');

// --- package json scripts ---

// Coverage for the root package.json command entrypoint: every script target
// exists, the version stays in lockstep with the Claude plugin manifest, and
// the package cannot be published by accident.

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const SCRIPT_TARGET_RE = /(?:^|\s)(?:node|bash)\s+((?:scripts|tests)\/[^\s;&|]+)/g;

function scriptTargets(command) {
  return [...command.matchAll(SCRIPT_TARGET_RE)].map((match) => match[1]);
}

test('testPackageJson_isPrivate_preventsAccidentalPublish', () => {
  assert.strictEqual(pkg.private, true);
});

test('testPackageJson_version_matchesClaudePluginManifest', () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.strictEqual(pkg.version, plugin.version);
});

test('testPackageJson_bin_exposesInstallerWrappers', () => {
  assert.strictEqual(pkg.bin.dhpk, 'bin/dhpk');
  assert.strictEqual(pkg.bin['dhpk-install'], 'bin/dhpk-install');
  for (const target of Object.values(pkg.bin)) {
    assert.ok(fs.existsSync(path.join(ROOT, target)), `${target} does not exist`);
    assert.ok(pkg.files.some((entry) => target.startsWith(entry)), `${target} is not in files`);
  }
});

test('testPackageJson_scripts_avoidNpmLifecycleNames', () => {
  for (const name of ['install', 'preinstall', 'postinstall', 'prepare', 'prepublish', 'prepublishOnly', 'prepack', 'postpack']) {
    assert.strictEqual(pkg.scripts[name], undefined, `${name} would run automatically for package installers`);
  }
});

test('testPackageJson_requiredScripts_cover setup, test, validate, and generate', () => {
  for (const name of ['setup', 'setup:dry-run', 'setup:status', 'dhpk-install', 'test', 'test:hooks', 'validate', 'check:generated', 'catalog:check', 'ci', 'gen:all']) {
    assert.ok(typeof pkg.scripts[name] === 'string', `missing script ${name}`);
  }
});

test('testPackageJson_scriptTargets_allExistOnDisk', () => {
  for (const [name, command] of Object.entries(pkg.scripts)) {
    for (const target of scriptTargets(command)) {
      assert.ok(fs.existsSync(path.join(ROOT, target)), `${name}: ${target} does not exist`);
    }
  }
});

test('testPackageJson_dependencies_remainZero', () => {
  const fix = 'root package.json declares no dependencies or devDependencies; put dev tooling in a tools/* workspace such as tools/markdown-lint';
  assert.strictEqual(pkg.dependencies, undefined, fix);
  assert.strictEqual(pkg.devDependencies, undefined, fix);
});

test('generated entry validation includes directory-owned drift gates', () => {
  assert.strictEqual(pkg.scripts['check:clean-checkout'], 'node scripts/ci/check-clean-checkout.js');
  assert.ok(pkg.scripts['check:generated'].startsWith('npm run check:clean-checkout && '), 'clean-checkout precondition must run first in check:generated');
  assert.ok(pkg.scripts['check:generated'].includes('check:skill-distribution'));
  assert.ok(pkg.scripts['check:generated'].includes('check:portable-core'));
  assert.ok(pkg.scripts['check:portable-core'].includes('npm run build -- --check'));
  assert.ok(pkg.scripts['check:portable-core'].includes('npm run build:parity'));
  for (const target of ['gen-distribution-inventory.js', 'gen-skill-directory-coverage.js', 'gen-skill-resources.js', 'gen-command-skill-dispositions.js']) {
    assert.ok(pkg.scripts['check:skill-distribution'].includes(`${target} --check`), target);
  }
  assert.strictEqual(pkg.scripts['validate:commands'], undefined);
  assert.ok(!pkg.files.includes('commands/'));
});

// --- orca worktree config ---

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

// --- toolchain identity ---

// Coverage for scripts/lib/toolchain-identity.js: resolves the interpreters a
// gate step would run from the step environment's PATH, so release evidence
// records which python3/node/bash actually ran (#1280).

function withFakeBin(tools, callback) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-toolchain-')));
  try {
    for (const [name, versionLine] of Object.entries(tools)) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, `#!/bin/sh\necho "${versionLine}"\n`, { mode: 0o755 });
    }
    return callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('records the PATH-resolved path, real path, and version of each command', () => {
  withFakeBin({ python3: 'Python 3.9.6', node: 'v26.13.0' }, (dir) => {
    const toolchain = describeToolchain({ PATH: dir }, ['python3', 'node']);
    assert.deepStrictEqual(toolchain.commands, [
      { command: 'python3', path: path.join(dir, 'python3'), realPath: path.join(dir, 'python3'), version: 'Python 3.9.6' },
      { command: 'node', path: path.join(dir, 'node'), realPath: path.join(dir, 'node'), version: 'v26.13.0' },
    ]);
    assert.deepStrictEqual(toolchain.notes, []);
  });
});

test('follows PATH order and resolves symlinks to their real path', () => {
  withFakeBin({ python3: 'Python 3.13.2' }, (realDir) => {
    const linkDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-toolchain-link-')));
    try {
      fs.symlinkSync(path.join(realDir, 'python3'), path.join(linkDir, 'python3'));
      const toolchain = describeToolchain({ PATH: [linkDir, realDir].join(path.delimiter) }, ['python3']);
      assert.strictEqual(toolchain.commands[0].path, path.join(linkDir, 'python3'));
      assert.strictEqual(toolchain.commands[0].realPath, path.join(realDir, 'python3'));
      assert.strictEqual(toolchain.commands[0].version, 'Python 3.13.2');
    } finally {
      fs.rmSync(linkDir, { recursive: true, force: true });
    }
  });
});

test('a command missing from PATH is recorded as unresolved, not omitted', () => {
  withFakeBin({}, (dir) => {
    const toolchain = describeToolchain({ PATH: dir }, ['python3']);
    assert.deepStrictEqual(toolchain.commands, [{ command: 'python3', path: null, realPath: null, version: null }]);
  });
});

test('skips a non-executable file and a directory named like the command', () => {
  withFakeBin({ python3: 'Python 3.13.2' }, (goodDir) => {
    const badDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-toolchain-bad-')));
    const dirEntry = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-toolchain-dir-')));
    try {
      fs.writeFileSync(path.join(badDir, 'python3'), 'not executable\n', { mode: 0o644 });
      fs.mkdirSync(path.join(dirEntry, 'python3'));
      const toolchain = describeToolchain({ PATH: [badDir, dirEntry, goodDir].join(path.delimiter) }, ['python3']);
      assert.strictEqual(toolchain.commands[0].path, path.join(goodDir, 'python3'));
    } finally {
      fs.rmSync(badDir, { recursive: true, force: true });
      fs.rmSync(dirEntry, { recursive: true, force: true });
    }
  });
});

test('relative PATH entries resolve against the step cwd, not the gate process cwd', () => {
  withFakeBin({ python3: 'Python 3.13.2' }, (dir) => {
    const toolchain = describeToolchain({ PATH: path.basename(dir) }, ['python3'], { cwd: path.dirname(dir) });
    assert.strictEqual(toolchain.commands[0].path, path.join(dir, 'python3'));
  });
});

test('a version probe that exits non-zero records the path with a null version', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-toolchain-fail-')));
  try {
    fs.writeFileSync(path.join(dir, 'python3'), '#!/bin/sh\necho broken >&2\nexit 3\n', { mode: 0o755 });
    const toolchain = describeToolchain({ PATH: dir }, ['python3']);
    assert.deepStrictEqual(toolchain.commands[0], { command: 'python3', path: path.join(dir, 'python3'), realPath: path.join(dir, 'python3'), version: null });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('without Command Line Tools the Apple python3 stub is never invoked', () => {
  if (process.platform !== 'darwin' || !fs.existsSync(APPLE_PYTHON)) return;
  let probed = 0;
  const toolchain = describeToolchain({ PATH: path.dirname(APPLE_PYTHON) }, ['python3'], {
    probeTools: () => { probed += 1; return false; },
  });
  assert.strictEqual(probed, 1);
  assert.strictEqual(toolchain.commands[0].path, APPLE_PYTHON);
  assert.strictEqual(toolchain.commands[0].version, null, 'the stub must not be run when CLT is missing');
  assert.strictEqual(toolchain.notes.length, 1);
});

test('Apple Xcode python3 is flagged because it writes a bytecode cache under HOME', () => {
  const notes = toolchainNotes([{ command: 'python3', path: APPLE_PYTHON, realPath: APPLE_PYTHON, version: 'Python 3.9.6' }]);
  assert.strictEqual(notes.length, 1);
  assert.match(notes[0], /\/usr\/bin\/python3/);
  assert.match(notes[0], /Library\/Caches\/com\.apple\.python/);
  assert.deepStrictEqual(toolchainNotes([{ command: 'python3', path: '/opt/x/python3', realPath: '/opt/x/python3', version: 'Python 3.13.2' }]), []);
});

// --- openspec gitignore ---

function checkIgnore(relative) {
  return spawnSync('git', ['-C', ROOT, 'check-ignore', '--no-index', '--quiet', relative]);
}

test('OpenSpec policy ignores changes and workflow state but permits main specs', () => {
  assert.strictEqual(checkIgnore('openspec/changes/example/tasks.md').status, 0, 'changes must be ignored');
  assert.strictEqual(checkIgnore('openspec/config.yaml').status, 0, 'config must be ignored');
  assert.notStrictEqual(checkIgnore('openspec/specs/example/spec.md').status, 0, 'main specs must remain trackable');
  assert.strictEqual(checkIgnore('openspec/specs/.hyperweave/cache.json').status, 0, 'spec cache must be ignored');
});

test('Git index contains specs only under openspec', () => {
  const trackedChanges = spawnSync('git', ['-C', ROOT, 'ls-files', 'openspec/changes'], { encoding: 'utf8' });
  const trackedSpecs = spawnSync('git', ['-C', ROOT, 'ls-files', 'openspec/specs'], { encoding: 'utf8' });
  assert.strictEqual(trackedChanges.status, 0, trackedChanges.stderr);
  assert.strictEqual(trackedChanges.stdout.trim(), '', 'openspec/changes must not be tracked');
  assert.ok(trackedSpecs.stdout.trim().length > 0, 'accepted openspec/specs files must stay tracked');
});

test('External agent skill installs are ignored without hiding project surfaces', () => {
  assert.strictEqual(checkIgnore('.agents/skills/openspec-new-change/SKILL.md').status, 0,
    'external OpenSpec skills must be ignored');
  assert.strictEqual(checkIgnore('.agents/skills/.openspec-target').status, 0,
    'external OpenSpec installation metadata must be ignored');
  assert.notStrictEqual(checkIgnore('.agents/plugins/marketplace.json').status, 0,
    'repo-scoped marketplace metadata must remain trackable');
  assert.notStrictEqual(checkIgnore('docs/agent-guidance/verification-handoff.md').status, 0,
    'project agent documentation must remain trackable');
  assert.notStrictEqual(checkIgnore('skills/openspec-artifact-guard/SKILL.md').status, 0,
    'first-party OpenSpec adapter skills must remain trackable');
  assert.notStrictEqual(checkIgnore('openspec/specs/example/spec.md').status, 0,
    'accepted OpenSpec specs must remain trackable');
});

test('test scratch directories under the repo root are ignored and every ROOT mkdtemp uses that prefix', () => {
  assert.strictEqual(checkIgnore('.dhpk-test-scratch-x/.projection-stage-1-abcdef/change-verdict.md').status, 0,
    'projection stage files under test scratch must be ignored');
  assert.strictEqual(checkIgnore('.dhpk-test-scratch-x/skills/flow-guide.md').status, 0,
    'projected skill files under test scratch must be ignored');
  const fs = require('node:fs');
  let scanned = 0;
  for (const file of fs.readdirSync(__dirname).filter((name) => name.endsWith('.test.js')).sort()) {
    const text = fs.readFileSync(path.join(__dirname, file), 'utf8');
    const prefixes = [...text.matchAll(/mkdtempSync\(path\.join\(ROOT,\s*'([^']*)'/g)].map((m) => m[1]);
    if (prefixes.length === 0) continue;
    scanned += 1;
    for (const prefix of prefixes) {
      assert.ok(prefix.startsWith('.dhpk-test-scratch-'), `${file}: ${prefix} must use .dhpk-test-scratch- prefix`);
    }
  }
  assert.ok(scanned > 0, 'the scan found no suite that creates a ROOT scratch directory');
});

run('repository-config');
