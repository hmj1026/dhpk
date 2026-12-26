'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { compileCursorPackage } = require('../scripts/lib/cursor-plugin-package');
const {
  buildCursorExtension,
  extractKernelSections,
  KERNEL_SECTIONS,
  KNOWN_GAPS,
} = require('../scripts/build/cursor-extension');

const root = path.resolve(__dirname, '..');
const inventory = require('../manifests/distribution-inventory.json');
const version = '1.2.3';
const rootReference = '${CURSOR_PLUGIN_ROOT}/';
const KERNEL_START = '<!-- dhpk:rule-kernel:start (subagent subset generated from rules/execution-policy-kernel.md; do not edit) -->';
const KERNEL_END = '<!-- dhpk:rule-kernel:end -->';
const FULL_POLICY_LINE = 'Full policy: ' + rootReference + 'com.cursor/rules/execution-policy.mdc';

// Removes the generated kernel section (and its separating blank line) from an agent body.
function stripKernel(body) {
  const start = body.indexOf(KERNEL_START);
  if (start === -1) return body;
  const end = body.indexOf(KERNEL_END);
  return body.slice(0, start - 1) + body.slice(end + KERNEL_END.length + 1);
}

test('every Cursor agent embeds the execution-policy kernel subset exactly once', () => {
  const output = buildCursorExtension({ root, inventory, version });
  const agents = [...output].filter(([relPath]) => /^com\.cursor\/agents\/[^/]+\.md$/.test(relPath));
  assert.ok(agents.length > 0);
  for (const [relPath, { content }] of agents) {
    const body = content.toString();
    assert.equal(body.split(KERNEL_START).length - 1, 1, relPath);
    assert.equal(body.split(KERNEL_END).length - 1, 1, relPath);
    const start = body.indexOf(KERNEL_START);
    const end = body.indexOf(KERNEL_END);
    assert.ok(start < end, relPath);
    const section = body.slice(start, end + KERNEL_END.length);
    for (const name of KERNEL_SECTIONS) assert.ok(section.includes(`## ${name}\n`), `${relPath} lacks ${name}`);
    for (const absent of ['Invocation and route boundary', 'Planning and composition', 'Conditional references', 'POLICY_BUNDLE_ROOT']) {
      assert.ok(!section.includes(absent), `${relPath} embeds ${absent}`);
    }
    assert.ok(section.includes(FULL_POLICY_LINE), relPath);
    assert.ok(body.endsWith(KERNEL_END + '\n'), relPath);
    const size = Buffer.byteLength(section);
    assert.ok(size < 2500, `${relPath} kernel section is ${size} bytes`);
  }
});

test('kernel extraction keeps the allowlisted sections in order and drops the rest', () => {
  const text = '# T\n\npre\n\n## B\n\nb1\n\n## X\n\nx\n\n## A\n\na1\na2\n';
  assert.equal(extractKernelSections(text, ['A', 'B']), '## A\n\na1\na2\n\n## B\n\nb1');
});

test('kernel extraction throws when an allowlisted heading is missing', () => {
  assert.throws(() => extractKernelSections('# T\n\n## A\n\na\n', ['A', 'Gone']), /"Gone" is missing/);
});

test('Cursor extension preserves the native documents and relocates the plugin paths', () => {
  const options = { root, inventory, version };
  const compiled = compileCursorPackage({
    ...options,
    outDir: path.join(root, 'dist/plugin'),
    sourceCommit: '0'.repeat(40),
  });
  const nativeOutputs = compiled.adapter.render().outputs;
  const documents = nativeOutputs.filter(({ destination }) =>
    /^agents\//.test(destination) || /^rules\/[^/]+\.mdc$/.test(destination));
  const hasTrapReferences = documents.some(({ destination, content }) =>
    destination.startsWith('agents/') && content.includes(rootReference + 'agent-traps/'));
  const trapFiles = nativeOutputs.filter(({ destination }) =>
    hasTrapReferences && destination.startsWith('agent-traps/'));
  const manifestPath = '.cursor-plugin/plugin.json';
  const output = buildCursorExtension(options);

  assert.ok(output instanceof Map);
  assert.ok(documents.some(({ destination }) => destination.startsWith('agents/')));
  assert.ok(documents.some(({ destination }) => destination.startsWith('rules/')));
  assert.ok(trapFiles.length > 0);
  assert.deepEqual([...output.keys()], [
    manifestPath,
    ...[...documents, ...trapFiles].map(({ destination }) => 'com.cursor/' + destination),
  ].sort());

  for (const { destination, content, mode } of [...documents, ...trapFiles]) {
    const projected = output.get('com.cursor/' + destination);
    assert.equal(projected.mode, mode, destination);
    const body = stripKernel(projected.content.toString());
    const expected = content.toString().replace(
      /\$\{CURSOR_PLUGIN_ROOT\}\/(?=(?:rules|agent-traps|agents)\/)/g,
      rootReference + 'com.cursor/',
    );
    assert.equal(body, expected, destination);
    assert.deepEqual(
      Buffer.from(body.replaceAll(rootReference + 'com.cursor/', rootReference)),
      content,
      destination,
    );
  }

  const manifest = JSON.parse(output.get(manifestPath).content);
  // The Portable Core plugin is named dhpk on every Host (ADR-0045).
  assert.equal(manifest.name, 'dhpk');
  assert.doesNotMatch(manifest.description, /projection/i);
  assert.equal(manifest.version, version);
  assert.equal(manifest.agents, './com.cursor/agents/');
  assert.equal(manifest.rules, './com.cursor/rules/');
  assert.equal(manifest.skills, './skills/');
  for (const key of ['agents', 'rules', 'skills']) {
    assert.match(manifest[key], /^\.\/(?:com\.cursor|skills)\//, key);
  }
  for (const [relPath, { content }] of output) {
    if (!relPath.startsWith('com.cursor/')) continue;
    const stray = content.toString().match(/\$\{CURSOR_PLUGIN_ROOT\}\/(?!com\.cursor\/|\.\.\/dhpk-agent\/scripts\/cli-dispatch)/);
    assert.equal(stray, null, relPath);
  }
  assert.equal(Object.hasOwn(manifest, 'hooks'), false);
  assert.equal(Object.hasOwn(manifest, 'commands'), false);
  assert.deepEqual(KNOWN_GAPS, [rootReference + '../dhpk-agent/scripts/cli-dispatch']);
  assert.deepEqual([...buildCursorExtension(options)], [...output]);
});

test('every com.cursor path that a Cursor document names is a file of the extension', () => {
  const output = buildCursorExtension({ root, version });
  const named = [...output].flatMap(([relPath, { content }]) =>
    [...content.toString().matchAll(/\$\{CURSOR_PLUGIN_ROOT\}\/(com\.cursor\/[^\s`"'()]+)/g)]
      .map(([, reference]) => ({ relPath, target: reference.replace(/[.,;:]+$/, '') })));
  // A path with a <placeholder> is a pattern that the agent fills in.
  const literal = named.filter(({ target }) => !target.includes('<'));
  assert.ok(literal.length > 0);
  assert.deepEqual(literal.filter(({ target }) => !output.has(target)), []);
});

test('Cursor extension loads no package compiler', () => {
  const probe = 'require(process.argv[1]); process.exit(Object.keys(require.cache).some((file) => /(?:agy-plugin-package|cursor-plugin-package|cursor-package-validator|host-package-pipeline)\\.js$/.test(file)) ? 1 : 0);';
  const result = spawnSync(process.execPath, ['-e', probe, path.join(root, 'scripts', 'build', 'cursor-extension.js')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

// A source root with a valid kernel rule; the test adds the document to refuse.
function makeSourceRoot() {
  const fixture = makeTempDir('dhpk-cursor-extension-');
  fs.mkdirSync(path.join(fixture, 'agents'));
  fs.mkdirSync(path.join(fixture, 'rules'));
  fs.writeFileSync(path.join(fixture, 'rules', 'execution-policy-kernel.md'),
    KERNEL_SECTIONS.map((name) => `## ${name}\n\ntext\n`).join('\n'));
  return fixture;
}

test('an agent that Cursor cannot load fails the build', () => {
  const fixture = makeSourceRoot();
  fs.writeFileSync(path.join(fixture, 'agents', 'bad.md'), '---\nname: Bad_Name\ndescription: Sample\ntools: Read\n---\n\n# Agent\n');
  assert.throws(() => buildCursorExtension({ root: fixture, version }), /not Cursor-safe/);
});

test('an agent without a description fails the build', () => {
  const fixture = makeSourceRoot();
  fs.writeFileSync(path.join(fixture, 'agents', 'sample.md'), '---\nname: sample\ntools: Read\n---\n\n# Agent\n');
  assert.throws(() => buildCursorExtension({ root: fixture, version }), /Cursor agent has no description: agents\/sample\.md/);
});

test('a rule without an activation entry fails the build', () => {
  const fixture = makeSourceRoot();
  fs.writeFileSync(path.join(fixture, 'rules', 'unmapped.md'), '# Unmapped\n');
  assert.throws(() => buildCursorExtension({ root: fixture, version }),
    /Cursor rule has no entry in the rule activation map: rules\/unmapped\.md/);
});

for (const [directory, name] of [['agents', 'sample.md'], ['rules', 'execution-policy.md']]) {
  test(`a symlink in ${directory}/ fails the build`, () => {
    const fixture = makeSourceRoot();
    const target = path.join(fixture, 'target.md');
    fs.writeFileSync(target, '---\nname: sample\ndescription: Sample\ntools: Read\n---\n\n# Document\n');
    fs.symlinkSync(target, path.join(fixture, directory, name));
    assert.throws(() => buildCursorExtension({ root: fixture, version }), /Cursor source must not be a symlink: /);
  });
}

run('build-cursor-extension');
