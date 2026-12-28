'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const strictAssert = require('node:assert/strict');
const { makeTempDir } = require('./_lib/temp-dir');
const { copyDereferenced } = require('../scripts/lib/copy-dereferenced');
const { buildStacksFiles } = require('../scripts/build/build');
const { buildStacks } = require('../scripts/build/stacks');
const { checkStacksPackage } = require('../scripts/build/check-package');

// --- copy dereferenced ---

// The one copy function that replaces every symlink with its target's content.

function withTree(body) {
  const tmp = makeTempDir('dhpk-copy-dereferenced-');
  try {
    const source = path.join(tmp, 'source');
    fs.mkdirSync(source);
    body({ tmp, source, destination: path.join(tmp, 'destination') });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function assertPlain(target, kind) {
  const stat = fs.lstatSync(target);
  assert.ok(kind === 'directory' ? stat.isDirectory() : stat.isFile(), `${target} is a plain ${kind}`);
}

test('symlinks below the copied directory become plain files and directories', () => {
  withTree(({ tmp, source, destination }) => {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(outside, 'inner'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'inner', 'data.txt'), 'data\n');
    fs.symlinkSync(path.join(outside, 'inner', 'data.txt'), path.join(outside, 'alias.txt'));
    fs.mkdirSync(path.join(source, 'nested'));
    fs.symlinkSync(outside, path.join(source, 'nested', 'linked'), 'dir');

    copyDereferenced(source, destination);

    const linked = path.join(destination, 'nested', 'linked');
    assertPlain(linked, 'directory');
    assertPlain(path.join(linked, 'alias.txt'), 'file');
    assert.strictEqual(fs.readFileSync(path.join(linked, 'alias.txt'), 'utf8'), 'data\n');
  });
});

test('file and directory modes are kept', () => {
  withTree(({ source, destination }) => {
    fs.mkdirSync(path.join(source, 'bin'));
    fs.writeFileSync(path.join(source, 'bin', 'tool.sh'), '#!/bin/sh\n');
    fs.chmodSync(path.join(source, 'bin', 'tool.sh'), 0o755);
    fs.chmodSync(path.join(source, 'bin'), 0o700);

    copyDereferenced(source, destination);

    assert.strictEqual(fs.statSync(path.join(destination, 'bin', 'tool.sh')).mode & 0o777, 0o755);
    assert.strictEqual(fs.statSync(path.join(destination, 'bin')).mode & 0o777, 0o700);
  });
});

test('a single file source is copied into a new parent directory', () => {
  withTree(({ source, destination }) => {
    fs.writeFileSync(path.join(source, 'data.txt'), 'data\n');

    copyDereferenced(path.join(source, 'data.txt'), path.join(destination, 'deep', 'data.txt'));

    assert.strictEqual(fs.readFileSync(path.join(destination, 'deep', 'data.txt'), 'utf8'), 'data\n');
  });
});

test('a missing source throws ENOENT', () => {
  withTree(({ tmp, destination }) => {
    assert.throws(() => copyDereferenced(path.join(tmp, 'absent'), destination), { code: 'ENOENT' });
  });
});

test('a dangling symlink throws and names the path', () => {
  withTree(({ tmp, source, destination }) => {
    const dangling = path.join(source, 'dangling');
    fs.symlinkSync(path.join(tmp, 'absent'), dangling);

    assert.throws(
      () => copyDereferenced(source, destination),
      (error) => error.code === 'ENOENT' && error.message.includes(dangling),
    );
  });
});

test('a symlink to one of its own parent directories stops with a cycle error', () => {
  for (const up of ['.', '..', path.join('..', '..')]) {
    withTree(({ source, destination }) => {
      const nested = path.join(source, 'a', 'b');
      fs.mkdirSync(nested, { recursive: true });
      const loop = path.join(nested, 'loop');
      fs.symlinkSync(up, loop, 'dir');

      assert.throws(
        () => copyDereferenced(source, destination),
        (error) => /symlink cycle/.test(error.message) && error.message.includes(loop),
      );
    });
  }
});

test('a symlink to a parent of the copied root stops before that parent is copied', () => {
  withTree(({ tmp, source, destination }) => {
    fs.writeFileSync(path.join(tmp, 'sibling.txt'), 'sibling\n');
    fs.symlinkSync(tmp, path.join(source, 'up'), 'dir');

    assert.throws(() => copyDereferenced(source, destination), /symlink cycle/);
    assert.strictEqual(fs.existsSync(path.join(destination, 'up')), false);
  });
});

test('two links to one directory that are not nested are both copied', () => {
  withTree(({ tmp, source, destination }) => {
    const shared = path.join(tmp, 'shared');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'data.txt'), 'data\n');
    fs.symlinkSync(shared, path.join(source, 'first'), 'dir');
    fs.symlinkSync(shared, path.join(source, 'second'), 'dir');

    copyDereferenced(source, destination);

    for (const name of ['first', 'second']) {
      assert.strictEqual(fs.readFileSync(path.join(destination, name, 'data.txt'), 'utf8'), 'data\n');
    }
  });
});

test('a special file is refused and named', () => {
  for (const make of [
    (target) => assert.strictEqual(spawnSync('mkfifo', [target]).status, 0, 'mkfifo'),
    (target) => fs.symlinkSync('/dev/null', target),
  ]) {
    withTree(({ source, destination }) => {
      const special = path.join(source, 'special');
      make(special);

      assert.throws(
        () => copyDereferenced(source, destination),
        (error) => /not a regular file/.test(error.message) && error.message.includes(special),
      );
    });
  }
});

test('a destination inside the source is refused before anything is written', () => {
  withTree(({ tmp, source }) => {
    fs.writeFileSync(path.join(source, 'data.txt'), 'data\n');
    const alias = path.join(tmp, 'alias');
    fs.symlinkSync(source, alias, 'dir');

    for (const destination of [source, path.join(source, 'out', 'deep'), path.join(alias, 'out')]) {
      assert.throws(() => copyDereferenced(source, destination), /inside the source/);
    }
    assert.deepStrictEqual(fs.readdirSync(source), ['data.txt']);
  });
});

test('a destination inside a linked directory of the source is refused', () => {
  withTree(({ tmp, source }) => {
    const shared = path.join(tmp, 'shared');
    fs.mkdirSync(shared);
    fs.symlinkSync(shared, path.join(source, 'link'), 'dir');

    assert.throws(() => copyDereferenced(source, path.join(shared, 'out')), /inside the source/);
    assert.deepStrictEqual(fs.readdirSync(path.join(shared, 'out')), []);
  });
});

test('set-id and sticky bits are kept', () => {
  withTree(({ source, destination }) => {
    fs.mkdirSync(path.join(source, 'group'));
    fs.chmodSync(path.join(source, 'group'), 0o2775);
    fs.writeFileSync(path.join(source, 'tool'), 'x\n');
    fs.chmodSync(path.join(source, 'tool'), 0o4755);

    copyDereferenced(source, destination);

    assert.strictEqual(fs.statSync(path.join(destination, 'group')).mode & 0o7777, 0o2775);
    assert.strictEqual(fs.statSync(path.join(destination, 'tool')).mode & 0o7777, 0o4755);
  });
});

// --- build stacks ---

const root = path.join(__dirname, '..');
const version = '1.0.0';
const reference = path.join(root, 'dist/claude-marketplace/stacks-package');

test('stacks retains the compiled skills and modules and declares its core dependency', () => {
  const files = buildStacks({ root, version });
  for (const directory of ['skills', 'modules']) {
    const names = [...new Set([...files.keys()]
      .filter((file) => file.startsWith(`${directory}/`))
      .map((file) => file.split('/')[1]))];
    const expected = fs.readdirSync(path.join(reference, directory), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    strictAssert.deepEqual(names.sort(), expected.sort());
  }

  const manifestPath = '.claude-plugin/plugin.json';
  const manifest = JSON.parse(files.get(manifestPath).content);
  const existing = JSON.parse(fs.readFileSync(path.join(reference, manifestPath)));
  strictAssert.deepEqual(manifest, { ...existing, version, dependencies: ['dhpk'] });
  strictAssert.equal(files.has('.codex-plugin/plugin.json'), fs.existsSync(path.join(reference, '.codex-plugin/plugin.json')));
  strictAssert.deepEqual([...files], [...buildStacks({ root, version })]);
});

test('stacks emits a Grok manifest that names the agent directory', () => {
  const files = buildStacks({ root, version });
  const claude = JSON.parse(files.get('.claude-plugin/plugin.json').content);
  const grok = JSON.parse(files.get('.grok-plugin/plugin.json').content);
  strictAssert.deepEqual(grok, {
    name: 'dhpk-stacks',
    version,
    description: claude.description,
    skills: './skills/',
    hooks: './hooks/hooks.json',
    agents: './modules/library-author/agents/',
  });
  strictAssert.ok(files.has(grok.hooks.slice(2)));
  strictAssert.deepEqual([...files.keys()].filter((file) => file.startsWith(grok.agents.slice(2))).map((file) => `./${file}`), claude.agents);
});

test('the built stacks package passes its package check', () => {
  strictAssert.deepEqual(checkStacksPackage(buildStacks({ root, version })).violations, []);
});

test('the stacks build runs its package check', () => {
  const source = makeTempDir('dhpk-stacks-check-');
  for (const relative of ['modules', 'distribution', '.claude-plugin', 'manifests', 'skills', 'scripts', 'rules',
    'docs/subagent-prompt-template.md', 'LICENSE', 'package.json']) {
    copyDereferenced(path.join(root, relative), path.join(source, relative));
  }
  // A role that the Claude manifest does not list: the build succeeds up to the package check.
  fs.writeFileSync(path.join(source, 'modules/library-author/agents/unlisted.md'), '---\nname: unlisted\n---\n');
  strictAssert.throws(() => buildStacksFiles({ root: source, version }), /package check failed: .*unlisted\.md has frontmatter/);
});

run('package-copies');
