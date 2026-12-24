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

test('the Claude package carries no Codex or Cursor project tree', () => {
  assert.ok(!GENERATOR.PACKAGE_PATHS.includes('codex'), 'PACKAGE_PATHS must keep excluding codex/');
  assert.ok(!GENERATOR.PACKAGE_PATHS.includes('cursor'), 'PACKAGE_PATHS must keep excluding cursor/');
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
