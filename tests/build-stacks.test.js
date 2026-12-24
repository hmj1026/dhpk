'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, run } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { copyDereferenced } = require('../scripts/lib/copy-dereferenced');
const { buildStacksFiles } = require('../scripts/build/build');
const { buildStacks } = require('../scripts/build/stacks');
const { checkStacksPackage } = require('../scripts/build/check-package');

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
    assert.deepEqual(names.sort(), expected.sort());
  }

  const manifestPath = '.claude-plugin/plugin.json';
  const manifest = JSON.parse(files.get(manifestPath).content);
  const existing = JSON.parse(fs.readFileSync(path.join(reference, manifestPath)));
  assert.deepEqual(manifest, { ...existing, version, dependencies: ['dhpk'] });
  assert.equal(files.has('.codex-plugin/plugin.json'), fs.existsSync(path.join(reference, '.codex-plugin/plugin.json')));
  assert.deepEqual([...files], [...buildStacks({ root, version })]);
});

test('stacks emits a Grok manifest that names the agent directory', () => {
  const files = buildStacks({ root, version });
  const claude = JSON.parse(files.get('.claude-plugin/plugin.json').content);
  const grok = JSON.parse(files.get('.grok-plugin/plugin.json').content);
  assert.deepEqual(grok, {
    name: 'dhpk-stacks',
    version,
    description: claude.description,
    skills: './skills/',
    hooks: './hooks/hooks.json',
    agents: './modules/library-author/agents/',
  });
  assert.ok(files.has(grok.hooks.slice(2)));
  assert.deepEqual([...files.keys()].filter((file) => file.startsWith(grok.agents.slice(2))).map((file) => `./${file}`), claude.agents);
});

test('the built stacks package passes its package check', () => {
  assert.deepEqual(checkStacksPackage(buildStacks({ root, version })).violations, []);
});

test('the stacks build runs its package check', () => {
  const source = makeTempDir('dhpk-stacks-check-');
  for (const relative of ['modules', 'distribution', '.claude-plugin', 'manifests', 'skills', 'scripts', 'rules',
    'docs/subagent-prompt-template.md', 'LICENSE', 'package.json']) {
    copyDereferenced(path.join(root, relative), path.join(source, relative));
  }
  // A role that the Claude manifest does not list: the build succeeds up to the package check.
  fs.writeFileSync(path.join(source, 'modules/library-author/agents/unlisted.md'), '---\nname: unlisted\n---\n');
  assert.throws(() => buildStacksFiles({ root: source, version }), /package check failed: .*unlisted\.md has frontmatter/);
});

run('build-stacks');
