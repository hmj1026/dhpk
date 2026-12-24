'use strict';

// The Claude marketplace source must be a consumer-shaped package, not the
// repository root. The root carries development-only CLAUDE.md instructions;
// a marketplace cache copies that file and strict validation rejects it.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const MARKETPLACE = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8'));
const ENTRY = MARKETPLACE.plugins.find((plugin) => plugin.name === 'dhpk');
const GENERATOR = require('../scripts/ci/gen-claude-marketplace-package');
const INSTALLER = path.join(ROOT, 'scripts', 'hooks', 'install-codex-skills.sh');
const ADAPTER = path.join(ROOT, 'skills', 'harness-setup', 'scripts', 'install-codex-project.sh');

function resolvePackagePath(value) {
  return path.resolve(ROOT, value.replace(/^\.\//, ''));
}

function assertNoSymlinks(directory) {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    assert.ok(!entry.isSymbolicLink(), `marketplace package must not depend on symlink '${absolute}'`);
    if (entry.isDirectory()) assertNoSymlinks(absolute);
  }
}

// The Directory Plugin build adds a README and LICENSE from the source checkout.
function writeDirectoryRootFiles(root) {
  fs.mkdirSync(path.join(root, 'distribution', 'directory-plugin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'distribution', 'directory-plugin', 'README.md'), 'fixture readme\n');
  fs.writeFileSync(path.join(root, 'LICENSE'), 'MIT\n');
  fs.mkdirSync(path.join(root, 'docs', 'contracts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'contracts', 'artifact-contract.md'), 'contract\n');
}

function makeHarnessPackageRoot(parent) {
  const root = path.join(parent, 'source checkout');
  for (const relative of [
    '.claude-plugin', 'agent-traps', 'agents', 'commands', 'docs', 'hooks',
    'manifests', 'modules', 'rules', 'scripts', 'skills', 'templates',
  ]) fs.mkdirSync(path.join(root, relative), { recursive: true });

  fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'),
    '{"name":"dhpk","version":"1.0.0"}\n');
  fs.copyFileSync(path.join(ROOT, '.claude-plugin', 'icon.png'),
    path.join(root, '.claude-plugin', 'icon.png'));
  writeDirectoryRootFiles(root);
  const skillRoot = path.join(root, 'skills', 'harness-setup');
  fs.mkdirSync(path.join(skillRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), [
    '---',
    'name: harness-setup',
    'description: Configure harness assets.',
    '---',
    'Run the explicit setup adapter.',
    '',
  ].join('\n'));
  fs.copyFileSync(ADAPTER, path.join(skillRoot, 'scripts', 'install-codex-project.sh'));
  fs.chmodSync(path.join(skillRoot, 'scripts', 'install-codex-project.sh'), 0o755);

  fs.mkdirSync(path.join(root, 'scripts', 'hooks'), { recursive: true });
  fs.copyFileSync(INSTALLER, path.join(root, 'scripts', 'hooks', 'install-codex-skills.sh'));
  fs.chmodSync(path.join(root, 'scripts', 'hooks', 'install-codex-skills.sh'), 0o755);
  // The entry the packaged installer ships, with one helper module.
  fs.mkdirSync(path.join(root, 'scripts', 'lib', 'install-adapters'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'lib', 'install-adapters', 'codex-cli.js'),
    "'use strict';\nconst { greeting } = require('../fake-helper');\nprocess.stdout.write(greeting + '\\n');\n");
  fs.writeFileSync(path.join(root, 'scripts', 'lib', 'fake-helper.js'), "'use strict';\nmodule.exports = { greeting: 'packaged installer ran' };\n");
  fs.writeFileSync(path.join(root, 'manifests', 'distribution-inventory.json'), `${JSON.stringify({
    schema: 'dhpk.distribution-inventory.v2',
    surfaces: ['claude-core'],
    skills: [{
      id: 'harness-setup',
      name: 'harness-setup',
      path: 'skills/harness-setup',
      profiles: ['core'],
      surfaces: ['claude-core'],
    }],
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(root, 'manifests', 'marketplace-selection.json'), `${JSON.stringify({
    schema: 'dhpk.marketplace-selection.v1',
    skills: [{
      id: 'harness-setup',
      authority: 'workspace-write',
      kind: 'entry',
      owner: 'harness-setup',
      selection: 'host-only',
    }],
  }, null, 2)}\n`);
  return { root, skillRoot };
}

test('Claude marketplace points at a physical package without root project context', () => {
  assert.ok(ENTRY, 'Claude marketplace must declare the dhpk plugin');
  assert.strictEqual(ENTRY.source, './dist/plugin', 'marketplace must publish the canonical physical package path');

  const packageRoot = resolvePackagePath(ENTRY.source);
  assert.ok(fs.existsSync(path.join(packageRoot, '.claude-plugin', 'plugin.json')),
    'marketplace source must contain a Claude plugin manifest');
  assert.strictEqual(fs.existsSync(path.join(packageRoot, 'CLAUDE.md')), false,
    'marketplace package must exclude development-only root CLAUDE.md');
  assertNoSymlinks(packageRoot);
});

test('Claude marketplace package contains every manifest-declared asset root', () => {
  const packageRoot = resolvePackagePath(ENTRY.source);
  const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, '.claude-plugin', 'plugin.json'), 'utf8'));
  // A component path field may be a single string or an array of strings.
  const declared = (field) => [].concat(field || []);
  for (const relative of [...declared(manifest.skills), ...declared(manifest.agents), ...declared(manifest.commands)]) {
    assert.ok(fs.existsSync(path.join(packageRoot, relative.replace(/^\.\//, ''))),
      `marketplace package is missing manifest asset '${relative}'`);
  }
});

test('Claude marketplace generator rejects output paths that overlap canonical sources', () => {
  assert.throws(
    () => GENERATOR.materialize({ out: ROOT }),
    /overlaps canonical source path/i,
  );
});

test('Claude marketplace generator rejects symlinked output parents', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-output-'));
  const alias = path.join(temp, 'alias');
  try {
    fs.symlinkSync(ROOT, alias, 'dir');
    assert.throws(
      () => GENERATOR.materialize({ out: path.join(alias, 'agents', 'nested') }),
      /overlaps canonical source path/i,
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Claude marketplace generator ships runtime files only, plus README and LICENSE', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-docs-'));
  const root = path.join(temp, 'root');
  const out = path.join(temp, 'package');
  try {
    for (const rel of [
      '.claude-plugin', 'agent-traps', 'agents', 'commands', 'docs', 'hooks',
      'manifests', 'modules', 'rules', 'scripts', 'skills', 'templates',
    ]) {
      fs.mkdirSync(path.join(root, rel), { recursive: true });
    }
    fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), '{"name":"dhpk","version":"1.0.0"}');
    fs.copyFileSync(path.join(ROOT, '.claude-plugin', 'icon.png'), path.join(root, '.claude-plugin', 'icon.png'));
    writeDirectoryRootFiles(root);
    const files = {
      'docs/contracts/package-boundary.md': 'doc\n',
      'scripts/ci/gen.js': 'ci\n',
      'scripts/release/prepare.js': 'release\n',
      'scripts/hooks/guard.sh': 'hook\n',
      'scripts/ci/_lib/frontmatter.js': 'lib\n',
    };
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }

    GENERATOR.materialize({ root, out });

    for (const rel of ['docs/contracts/package-boundary.md', 'scripts/ci/gen.js', 'scripts/release']) {
      assert.strictEqual(fs.existsSync(path.join(out, rel)), false, `non-runtime path was packaged: ${rel}`);
    }
    for (const rel of ['docs/contracts/artifact-contract.md', 'scripts/hooks/guard.sh', 'scripts/ci/_lib/frontmatter.js']) {
      assert.ok(fs.existsSync(path.join(out, rel)), `runtime path was dropped: ${rel}`);
    }
    assert.strictEqual(fs.readFileSync(path.join(out, 'README.md'), 'utf8'), 'fixture readme\n');
    assert.strictEqual(fs.readFileSync(path.join(out, 'LICENSE'), 'utf8'), 'MIT\n');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Claude packaging supplies a physical Codex installer that survives standalone relocation', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-harness-package-'));
  const { root, skillRoot } = makeHarnessPackageRoot(temp);
  const out = path.join(temp, 'package');
  try {
    const source = path.join(root, 'scripts', 'hooks', 'install-codex-skills.sh');
    const localSource = path.join(skillRoot, 'scripts', 'lib', 'install-codex-skills.sh');
    assert.strictEqual(fs.existsSync(localSource), false,
      'the canonical checkout source must not contain a Skill-local duplicate');

    GENERATOR.materialize({ root, out });

    const packagedInstaller = path.join(out, 'skills', 'harness-setup', 'scripts', 'lib', 'install-codex-skills.sh');
    const stat = fs.lstatSync(packagedInstaller);
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'the generated installer must be a physical file');
    assert.ok((stat.mode & 0o111) !== 0, 'the generated installer must stay executable');
    assert.deepStrictEqual(fs.readFileSync(packagedInstaller), fs.readFileSync(source));

    const provenance = JSON.parse(fs.readFileSync(path.join(out, 'provenance.json'), 'utf8'));
    const record = provenance.files.find((file) =>
      file.destination === 'skills/harness-setup/scripts/lib/install-codex-skills.sh');
    assert.ok(record, 'the package resource must be recorded in provenance');
    assert.strictEqual(record.sourcePath, 'scripts/hooks/install-codex-skills.sh');

    // The JS installer the helper execs travels as readable source: the entry
    // and its module closure at the same scripts/lib/ paths, no generated bundle.
    const libDir = path.join(out, 'skills', 'harness-setup', 'scripts', 'lib');
    assert.strictEqual(fs.existsSync(path.join(libDir, 'dhpk-installer.cjs')), false, 'no generated installer bundle may ship');
    for (const [name, source] of [['install-adapters/codex-cli.js', 'scripts/lib/install-adapters/codex-cli.js'], ['fake-helper.js', 'scripts/lib/fake-helper.js']]) {
      const stat = fs.lstatSync(path.join(libDir, name));
      assert.ok(stat.isFile() && !stat.isSymbolicLink(), `${name} must be a physical file`);
      assert.strictEqual(fs.readFileSync(path.join(libDir, name), 'utf8'), fs.readFileSync(path.join(root, source), 'utf8'));
      const moduleRecord = provenance.files.find((file) => file.destination === `skills/harness-setup/scripts/lib/${name}`);
      assert.ok(moduleRecord, `${name} must be recorded in provenance`);
      assert.strictEqual(moduleRecord.sourcePath, source);
      assert.strictEqual(moduleRecord.kind, 'packaging-resource');
    }
    const standalone = spawnSync(process.execPath, [path.join(libDir, 'install-adapters', 'codex-cli.js')], { cwd: temp, encoding: 'utf8', timeout: 10000 });
    assert.strictEqual(standalone.stdout, 'packaged installer ran\n', standalone.stderr);

    const relocated = path.join(temp, 'relocated skill');
    fs.cpSync(path.join(out, 'skills', 'harness-setup'), relocated, { recursive: true });
    fs.rmSync(root, { recursive: true, force: true });
    const adapter = path.join(relocated, 'scripts', 'install-codex-project.sh');
    const help = spawnSync('bash', [adapter, '--help'], {
      cwd: temp,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(help.status, 0, `${help.stdout}\n${help.stderr}`);
    assert.match(help.stdout, /--recover/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Claude package drift check detects a changed package-only Codex installer', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-harness-drift-'));
  const { root } = makeHarnessPackageRoot(temp);
  const out = path.join(temp, 'package');
  try {
    GENERATOR.materialize({ root, out });
    const packagedInstaller = path.join(out, 'skills', 'harness-setup', 'scripts', 'lib', 'install-codex-skills.sh');
    fs.appendFileSync(packagedInstaller, '\n# manual drift\n');
    const result = GENERATOR.check({ root, out });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /out of date/i);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Claude package drift check detects a changed installer module', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-module-drift-'));
  const { root } = makeHarnessPackageRoot(temp);
  const out = path.join(temp, 'package');
  try {
    GENERATOR.materialize({ root, out });
    assert.strictEqual(GENERATOR.check({ root, out }).ok, true);
    fs.appendFileSync(path.join(out, 'skills', 'harness-setup', 'scripts', 'lib', 'fake-helper.js'), '\n// manual drift\n');
    const result = GENERATOR.check({ root, out });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /out of date/i);
    // A change to a bundled module changes the package, so the package goes stale.
    GENERATOR.materialize({ root, out: path.join(temp, 'package-2') });
    fs.writeFileSync(path.join(root, 'scripts', 'lib', 'fake-helper.js'), "'use strict';\nmodule.exports = { greeting: 'changed' };\n");
    assert.strictEqual(GENERATOR.check({ root, out: path.join(temp, 'package-2') }).ok, false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('check reports a drifted generated Claude marketplace package as out of date', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-check-'));
  const root = path.join(temp, 'root');
  const out = path.join(temp, 'package');
  try {
    for (const rel of [
      '.claude-plugin',
      'agent-traps',
      'agents',
      'commands',
      'docs',
      'hooks',
      'manifests',
      'modules',
      'rules',
      'scripts',
      'skills',
      'templates',
    ]) {
      fs.mkdirSync(path.join(root, rel), { recursive: true });
    }
    fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), '{"name":"dhpk","version":"1.0.0"}');
    fs.copyFileSync(path.join(ROOT, '.claude-plugin', 'icon.png'), path.join(root, '.claude-plugin', 'icon.png'));
    writeDirectoryRootFiles(root);
    fs.writeFileSync(path.join(root, 'rules', 'keep-me.md'), 'keep me\n');

    GENERATOR.materialize({ root, out });
    assert.strictEqual(
      fs.readFileSync(path.join(out, 'rules', 'keep-me.md'), 'utf8'),
      'keep me\n',
    );
    fs.unlinkSync(path.join(out, 'rules', 'keep-me.md'));

    const result = GENERATOR.check({ root, out });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /out of date/i);
    assert.match(result.error, /git checkout --theirs -- dist/);
    assert.match(result.error, /npm run gen:fixpoint/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('the generated Claude package ships skills only and no commands directory', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-no-commands-'));
  try {
    GENERATOR.materialize({ root: ROOT, out: path.join(temp, 'package') });
    assert.strictEqual(fs.existsSync(path.join(temp, 'package', 'commands')), false);
    assert.ok(fs.existsSync(path.join(temp, 'package', 'skills', 'doc-maintain', 'SKILL.md')));
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

function transientPackageFixture() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-transient-'));
  const root = path.join(temp, 'root');
  const out = path.join(temp, 'package');
  for (const relative of [
    '.claude-plugin', 'agent-traps', 'agents', 'commands', 'docs', 'hooks',
    'manifests', 'modules', 'rules', 'scripts', 'skills', 'templates',
  ]) fs.mkdirSync(path.join(root, relative), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude-plugin/plugin.json'), '{"name":"dhpk","version":"1.0.0"}\n');
  fs.copyFileSync(path.join(ROOT, '.claude-plugin', 'icon.png'), path.join(root, '.claude-plugin/icon.png'));
  fs.writeFileSync(path.join(root, 'scripts/keep.js'), 'module.exports = 1;\n');
  writeDirectoryRootFiles(root);
  return { temp, root, out };
}

function writeTransientFiles(directory) {
  for (const relative of [
    'scripts/__pycache__/tool.cpython-312.pyc',
    'scripts/tool.pyc', 'scripts/tool.pyo', 'docs/.DS_Store',
    'skills/harness-govern/scripts/__pycache__/retired.pyc',
  ]) {
    const file = path.join(directory, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'local cache\n');
  }
}

test('materialization excludes Python and OS caches from canonical trees', () => {
  const fixture = transientPackageFixture();
  try {
    writeTransientFiles(fixture.root);
    GENERATOR.materialize(fixture);
    for (const relative of [
      'scripts/__pycache__', 'scripts/tool.pyc', 'scripts/tool.pyo', 'docs/.DS_Store',
      'skills/harness-govern/scripts/__pycache__',
    ]) assert.strictEqual(fs.existsSync(path.join(fixture.out, relative)), false, `${relative} must not be published`);
    assert.strictEqual(fs.readFileSync(path.join(fixture.out, 'scripts/keep.js'), 'utf8'), 'module.exports = 1;\n');
  } finally { fs.rmSync(fixture.temp, { recursive: true, force: true }); }
});

test('check ignores output caches and cache-only retired parents without deleting them', () => {
  const fixture = transientPackageFixture();
  try {
    GENERATOR.materialize(fixture);
    writeTransientFiles(fixture.out);
    const result = GENERATOR.check(fixture);
    assert.strictEqual(result.ok, true, result.error);
    assert.strictEqual(fs.readFileSync(path.join(fixture.out, 'scripts/tool.pyc'), 'utf8'), 'local cache\n');
  } finally { fs.rmSync(fixture.temp, { recursive: true, force: true }); }
});

test('check still detects changed payloads and non-cache extras', () => {
  const fixture = transientPackageFixture();
  try {
    GENERATOR.materialize(fixture);
    fs.writeFileSync(path.join(fixture.out, 'scripts/keep.js'), 'module.exports = 2;\n');
    assert.strictEqual(GENERATOR.check(fixture).ok, false, 'modified payload must fail');
    fs.writeFileSync(path.join(fixture.out, 'scripts/keep.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(fixture.out, 'scripts/extra.js'), 'extra payload\n');
    assert.strictEqual(GENERATOR.check(fixture).ok, false, 'unmanaged non-cache file must fail');
    fs.unlinkSync(path.join(fixture.out, 'scripts/extra.js'));
    fs.mkdirSync(path.join(fixture.out, 'scripts/empty-extra'));
    assert.strictEqual(GENERATOR.check(fixture).ok, false, 'unmanaged empty directory must still fail');
  } finally { fs.rmSync(fixture.temp, { recursive: true, force: true }); }
});

test('cache-like names cannot hide escaping source symlinks or output symlinks', () => {
  const fixture = transientPackageFixture();
  try {
    const external = path.join(fixture.temp, 'outside.py');
    fs.writeFileSync(external, 'external payload\n');
    const sourceLink = path.join(fixture.root, 'scripts/unsafe.pyc');
    fs.symlinkSync(external, sourceLink);
    assert.throws(() => GENERATOR.materialize(fixture), /symlink escapes/);
    fs.unlinkSync(sourceLink);
    const sourceCache = path.join(fixture.root, 'scripts/__pycache__');
    fs.mkdirSync(sourceCache);
    fs.symlinkSync(external, path.join(sourceCache, 'unsafe.pyc'));
    assert.throws(() => GENERATOR.materialize(fixture), /symlink escapes/);
    fs.unlinkSync(path.join(sourceCache, 'unsafe.pyc'));
    GENERATOR.materialize(fixture);
    fs.symlinkSync(external, path.join(fixture.out, 'scripts/unsafe.pyc'));
    assert.throws(() => GENERATOR.check(fixture), /unsupported entry|symlink/);
    fs.unlinkSync(path.join(fixture.out, 'scripts/unsafe.pyc'));
    fs.mkdirSync(path.join(fixture.out, 'scripts/__pycache__'));
    fs.symlinkSync(external, path.join(fixture.out, 'scripts/__pycache__/unsafe.pyc'));
    assert.throws(() => GENERATOR.check(fixture), /unsupported entry|symlink/);
  } finally { fs.rmSync(fixture.temp, { recursive: true, force: true }); }
});

function hasGitAncestor(start) {
  let current = fs.realpathSync(start);
  while (true) {
    if (fs.existsSync(path.join(current, '.git'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function artifactInstallerEnv(artifact) {
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: artifact };
  delete env.DHPK_PLUGIN_ROOT;
  delete env.DHPK_INSTALLER_ROOT;
  delete env.DHPK_SRC_REL;
  delete env.DHPK_INSTALLER_NAME;
  return env;
}

test('artifact-only Claude package requires a checkout for Codex and Cursor sync', () => {
  assert.ok(!GENERATOR.PACKAGE_PATHS.includes('codex'), 'PACKAGE_PATHS must keep excluding codex/');
  assert.ok(!GENERATOR.PACKAGE_PATHS.includes('cursor'), 'PACKAGE_PATHS must keep excluding cursor/');

  const tmpRoot = fs.realpathSync(os.tmpdir());
  assert.ok(!tmpRoot.startsWith(`${ROOT}${path.sep}`) && tmpRoot !== ROOT,
    `temp root '${tmpRoot}' must not live under the repository`);

  const generatedParent = fs.mkdtempSync(path.join(tmpRoot, 'dhpk-artifact-generated-'));
  const isolatedParent = fs.mkdtempSync(path.join(tmpRoot, 'dhpk-artifact-isolated-'));
  const project = fs.mkdtempSync(path.join(tmpRoot, 'dhpk-artifact-project-'));
  try {
    const generatedOut = path.join(generatedParent, 'package');
    GENERATOR.materialize({ root: ROOT, out: generatedOut });
    const artifact = path.join(isolatedParent, 'package');
    fs.cpSync(generatedOut, artifact, { recursive: true, dereference: true });
    fs.mkdirSync(path.join(project, '.git'));

    assert.strictEqual(hasGitAncestor(artifact), null,
      `artifact '${artifact}' must not have a repository ancestor`);
    assert.ok(!fs.existsSync(path.join(artifact, 'codex')), 'generated package must omit codex/');
    assert.ok(!fs.existsSync(path.join(artifact, 'cursor')), 'generated package must omit cursor/');

    const env = artifactInstallerEnv(artifact);
    for (const name of ['install-codex-skills.sh', 'install-cursor-harness.sh']) {
      const result = spawnSync('bash', [
        path.join(artifact, 'scripts', 'hooks', name),
        '--plan', '--json',
      ], {
        cwd: project,
        env,
        encoding: 'utf8',
        timeout: 30_000,
      });
      const output = `${result.stdout}\n${result.stderr}`;
      assert.notEqual(result.status, 0, `${name} must fail without a checkout:\n${output}`);
      assert.notEqual(result.status, null, `${name} timed out:\n${output}`);
      assert.match(output, /requires a repository checkout/i,
        `${name} must print a checkout-required diagnostic:\n${output}`);
      assert.match(output, new RegExp(`bash /path/to/dhpk/scripts/hooks/${name.replace('.', '\\.')} --uninstall \\(or --recover\\)`),
        `${name} must give the kept checkout command:\n${output}`);
      assert.deepStrictEqual(fs.readdirSync(project, { recursive: true }), ['.git'], `${name} must write nothing`);
    }
  } finally {
    fs.rmSync(generatedParent, { recursive: true, force: true });
    fs.rmSync(isolatedParent, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  }
});

function scratchSiblings(directory) {
  return fs.readdirSync(directory).filter((name) => /^\.(projection-|dhpk-claude-marketplace-)/.test(name));
}

test('materialize publishes executable bytes as 0755, data as 0644, and leaves no scratch behind', () => {
  const fixture = transientPackageFixture();
  try {
    fs.writeFileSync(path.join(fixture.root, 'scripts/run.sh'), '#!/bin/sh\n');
    fs.chmodSync(path.join(fixture.root, 'scripts/run.sh'), 0o755);
    fs.chmodSync(path.join(fixture.root, 'scripts/keep.js'), 0o600);
    GENERATOR.materialize(fixture);
    assert.strictEqual(fs.statSync(path.join(fixture.out, 'scripts/run.sh')).mode & 0o7777, 0o755);
    assert.strictEqual(fs.statSync(path.join(fixture.out, 'scripts/keep.js')).mode & 0o7777, 0o644);
    assert.deepStrictEqual(scratchSiblings(fixture.temp), []);
    assert.strictEqual(GENERATOR.check(fixture).ok, true);
    assert.deepStrictEqual(scratchSiblings(fixture.temp), []);
  } finally { fs.rmSync(fixture.temp, { recursive: true, force: true }); }
});

test('materialize refuses to replace a non-empty directory it does not own and leaves it intact', () => {
  const fixture = transientPackageFixture();
  try {
    fs.mkdirSync(fixture.out);
    fs.writeFileSync(path.join(fixture.out, 'precious.txt'), 'not generated\n');
    assert.throws(() => GENERATOR.materialize(fixture), /refusing to replace/);
    assert.strictEqual(fs.readFileSync(path.join(fixture.out, 'precious.txt'), 'utf8'), 'not generated\n');
    assert.deepStrictEqual(scratchSiblings(fixture.temp), []);
  } finally { fs.rmSync(fixture.temp, { recursive: true, force: true }); }
});

test('a failed regeneration keeps the previously published package in place', () => {
  const fixture = transientPackageFixture();
  try {
    GENERATOR.materialize(fixture);
    const before = GENERATOR.fingerprint(fixture.out);
    fs.rmSync(path.join(fixture.root, 'templates'), { recursive: true });
    assert.throws(() => GENERATOR.materialize(fixture), /source is missing: templates/);
    assert.strictEqual(GENERATOR.fingerprint(fixture.out), before);
    assert.deepStrictEqual(scratchSiblings(fixture.temp), []);
  } finally { fs.rmSync(fixture.temp, { recursive: true, force: true }); }
});

test('regenerating over a published package is idempotent and replaces stale files', () => {
  const fixture = transientPackageFixture();
  try {
    const first = GENERATOR.materialize(fixture);
    fs.writeFileSync(path.join(fixture.out, 'scripts/stale.js'), 'stale\n');
    const second = GENERATOR.materialize(fixture);
    assert.strictEqual(second.fingerprint, first.fingerprint);
    assert.strictEqual(fs.existsSync(path.join(fixture.out, 'scripts/stale.js')), false);
  } finally { fs.rmSync(fixture.temp, { recursive: true, force: true }); }
});

test('real-source package carries a parseable provenance.json receipt with matching digests', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-provenance-'));
  try {
    const out = path.join(temp, 'package');
    GENERATOR.materialize({ out });
    const provenance = JSON.parse(fs.readFileSync(path.join(out, 'provenance.json'), 'utf8'));
    assert.strictEqual(provenance.schema, 'dhpk.claude-marketplace-catalog.v1');
    assert.ok(provenance.files.length > 0);
    assert.strictEqual(fs.readFileSync(path.join(out, 'provenance.json'), 'utf8'),
      `${JSON.stringify(provenance, null, 2)}\n`);
    assert.strictEqual(fs.statSync(path.join(out, 'provenance.json')).mode & 0o7777, 0o644);
    assert.strictEqual(GENERATOR.check({ out }).ok, true);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('real-source directory package builds and fails check when a #! file is introduced', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-directory-gate-'));
  try {
    const out = path.join(temp, 'directory-package');
    const built = GENERATOR.materialize({ out, kind: 'directory' });
    assert.ok(fs.existsSync(path.join(out, '.claude-plugin', 'plugin.json')));
    assert.ok(fs.existsSync(path.join(out, 'skill-next-map.json')));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(out, '.claude-plugin', 'plugin.json'), 'utf8')).name, 'dhpk-lite');
    assert.ok(built.fingerprint);
    assert.strictEqual(GENERATOR.check({ out, kind: 'directory' }).ok, true);

    fs.writeFileSync(path.join(out, 'bad.txt'), '#!/usr/bin/env bash\necho bad\n');
    const failed = GENERATOR.check({ out, kind: 'directory' });
    assert.strictEqual(failed.ok, false);
    assert.match(failed.error, /out of date|bad\.txt/);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

const NEXT_MAP = path.join('skills', 'flow-guide', 'references', 'skill-next-map.json');

function topLevelSkillNames(runtime) {
  return [...runtime.keys()].filter((file) => /^skills\/[^/]+\/SKILL\.md$/.test(file));
}

test('Full Plugin runtime map ships a dhpk.skill-next-map.v1 for its packaged top-level skills', () => {
  const runtime = GENERATOR.buildCanonicalRuntimeMap(ROOT);
  const entry = runtime.get('skills/flow-guide/references/skill-next-map.json');
  assert.ok(entry, 'Full Plugin must ship skills/flow-guide/references/skill-next-map.json');
  const map = JSON.parse(Buffer.from(entry.content).toString('utf8'));
  assert.strictEqual(map.schema, 'dhpk.skill-next-map.v1');
  const expected = [];
  for (const file of topLevelSkillNames(runtime)) {
    const text = Buffer.from(runtime.get(file).content).toString('utf8');
    const head = text.split(/\r?\n---/)[0];
    const name = /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(head);
    if (name && /^\s*dhpk-(next|modes|invocation-class):/m.test(head)) expected.push(name[1]);
  }
  assert.ok(expected.length > 0, 'fixture sanity: some packaged skills declare routing data');
  assert.deepStrictEqual(Object.keys(map.skills).sort(), expected.sort());
});

test('check fails when the Full Plugin next-action map is missing or has an invalid schema', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-next-map-'));
  try {
    const out = path.join(temp, 'package');
    GENERATOR.materialize({ out });
    assert.strictEqual(GENERATOR.check({ out }).ok, true);
    const file = path.join(out, NEXT_MAP);
    const original = fs.readFileSync(file);

    fs.writeFileSync(file, '{"schema":"wrong.v0","skills":{}}\n');
    const invalid = GENERATOR.check({ out });
    assert.strictEqual(invalid.ok, false);
    assert.match(invalid.error, /skill-next-map\.json.*schema/);

    fs.rmSync(file);
    const missing = GENERATOR.check({ out });
    assert.strictEqual(missing.ok, false);
    assert.match(missing.error, /skill-next-map\.json.*missing/);

    fs.writeFileSync(file, original);
    assert.strictEqual(GENERATOR.check({ out }).ok, true);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('Directory Plugin ships only its pruned root map and no flow-guide map', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-directory-map-'));
  try {
    const out = path.join(temp, 'directory-package');
    GENERATOR.materialize({ out, kind: 'directory' });
    const map = JSON.parse(fs.readFileSync(path.join(out, 'skill-next-map.json'), 'utf8'));
    assert.strictEqual(map.schema, 'dhpk.skill-next-map.v1');
    assert.ok(!fs.existsSync(path.join(out, NEXT_MAP)), 'no unpruned flow-guide map in Directory Plugin');
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('packaged Full Plugin flow-guide loads the shipped next-action map and agrees with frontmatter', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-next-load-'));
  try {
    const out = path.join(temp, 'package');
    GENERATOR.materialize({ out });
    const script = path.join(out, 'skills', 'flow-guide', 'scripts', 'skill-next-actions.js');
    const shipped = JSON.parse(fs.readFileSync(path.join(out, NEXT_MAP), 'utf8')).skills;
    const { collectSkillMetadata } = require(script);
    const metadata = collectSkillMetadata();
    for (const [name, entry] of Object.entries(shipped)) {
      assert.ok(metadata[name], `${name} resolves in packaged metadata`);
      if (entry.next !== undefined) assert.deepStrictEqual(metadata[name].values['dhpk-next'], entry.next);
    }
    // Without the frontmatter key, only the shipped map can supply the route.
    const [routed] = Object.entries(shipped).find(([, entry]) => entry.next !== undefined);
    const skill = path.join(out, 'skills', routed, 'SKILL.md');
    const body = fs.readFileSync(skill, 'utf8');
    assert.match(body, /^\s*dhpk-next:/m);
    fs.writeFileSync(skill, body.replace(/^(\s*)dhpk-next:/m, '$1dhpk-unused:'));
    assert.deepStrictEqual(collectSkillMetadata()[routed].values['dhpk-next'], shipped[routed].next);
    fs.rmSync(path.join(out, NEXT_MAP));
    assert.strictEqual(collectSkillMetadata()[routed].values['dhpk-next'], undefined);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('Stacks package does not ship a flow-guide next-action map', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-stacks-map-'));
  try {
    const out = path.join(temp, 'stacks');
    GENERATOR.materialize({ out, kind: 'stacks' });
    assert.ok(!fs.existsSync(path.join(out, NEXT_MAP)));
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('check fingerprints planned content without staging and rejects root links', () => {
  const fixture = transientPackageFixture();
  const original = fs.mkdtempSync;
  try {
    const { fingerprint } = GENERATOR.materialize(fixture);
    fs.mkdtempSync = () => assert.fail('temporary marketplace package');
    fs.unlinkSync(path.join(fixture.out, 'scripts/keep.js'));
    const result = GENERATOR.check(fixture);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.expected, fingerprint);
    assert.strictEqual(result.actual, GENERATOR.fingerprint(fixture.out));
    const alias = path.join(fixture.temp, 'alias');
    fs.symlinkSync(fixture.out, alias);
    assert.throws(() => GENERATOR.check({ ...fixture, out: alias }), /symlink/);
  } finally {
    fs.mkdtempSync = original;
    fs.rmSync(fixture.temp, { recursive: true, force: true });
  }
});

run('gen-claude-marketplace-package');
