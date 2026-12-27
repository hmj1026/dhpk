'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, run } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { RULE_ACTIVATION_MAP } = require('../scripts/lib/rule-activation-map');
const { NATIVE_AGENT_TRAP_FILES, collectNativeAgentTrapAssets } =require('../scripts/lib/standalone-package-assets');
const {
  buildCursorExtension,
  extractKernelSections,
  KERNEL_SECTIONS,
  KNOWN_GAPS,
} = require('../scripts/build/cursor-extension');

const root = path.resolve(__dirname, '..');
const version = '1.2.3';
const rootReference = '${CURSOR_PLUGIN_ROOT}/';
const KERNEL_START = '<!-- dhpk:rule-kernel:start (subagent subset generated from rules/execution-policy-kernel.md; do not edit) -->';
const KERNEL_END = '<!-- dhpk:rule-kernel:end -->';
const FULL_POLICY_LINE = 'Full policy: ' + rootReference + 'com.cursor/rules/execution-policy.mdc';

test('every Cursor agent embeds the execution-policy kernel subset exactly once', () => {
  const output = buildCursorExtension({ root, version });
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

const sourceDocuments = (directory) => fs.readdirSync(path.join(root, directory))
  .filter((name) => name.endsWith('.md') && !/^(?:INDEX|README)\./i.test(name));

test('Cursor extension emits every agent, every consumer rule, the trap sheets and the manifest, and nothing else', () => {
  const output = buildCursorExtension({ root, version });
  const rules = sourceDocuments('rules').filter((name) => !RULE_ACTIVATION_MAP['rules/' + name].maintainerOnly);
  assert.ok(rules.length < sourceDocuments('rules').length, 'a maintainer-only rule exists and is left out');
  assert.deepEqual([...output.keys()], [
    '.cursor-plugin/plugin.json',
    ...sourceDocuments('agents').map((name) => 'com.cursor/agents/' + name),
    ...rules.map((name) => 'com.cursor/rules/' + name + 'c'),
    ...NATIVE_AGENT_TRAP_FILES.map((relative) => 'com.cursor/' + relative),
  ].sort());
  for (const [relPath, { content, mode }] of output) {
    assert.equal(mode, 0o644, relPath);
    assert.equal(content.toString(), fs.readFileSync(path.join(root, 'dist', 'plugin', relPath), 'utf8').replace(/"version": "[^"]+"/, '"version": "' + version + '"'), relPath);
  }
  assert.deepEqual([...buildCursorExtension({ root, version })], [...output]);
});

test('Cursor documents carry the Cursor frontmatter', () => {
  const output = buildCursorExtension({ root, version });
  const frontmatter = (relPath) => output.get(relPath).content.toString().split('\n---\n')[0].split('\n').slice(1);
  const reviewer = frontmatter('com.cursor/agents/code-reviewer.md');
  assert.deepEqual(reviewer.map((line) => line.split(':')[0]), ['name', 'description', 'model', 'readonly']);
  assert.equal(reviewer[0], 'name: code-reviewer');
  assert.equal(reviewer[3], 'readonly: true');
  assert.ok(frontmatter('com.cursor/agents/fast-worker.md').includes('readonly: false'));
  assert.ok(frontmatter('com.cursor/agents/doc-reviewer.md').some((line) => /^description: "Lightweight /.test(line)), 'a block scalar description is one line');
  const kernel = frontmatter('com.cursor/rules/execution-policy-kernel.mdc');
  assert.ok(kernel.includes('alwaysApply: true'));
  assert.ok(kernel.includes('description: ' + JSON.stringify(RULE_ACTIVATION_MAP['rules/execution-policy-kernel.md'].description)));
  assert.ok(frontmatter('com.cursor/rules/tool-routing.mdc').includes('alwaysApply: false'));
});

test('a Cursor document names no plugin path outside the extension except the known gap', () => {
  for (const [relPath, { content }] of buildCursorExtension({ root, version })) {
    if (!relPath.startsWith('com.cursor/')) continue;
    assert.ok(!content.includes('${' + 'CLAUDE_PLUGIN_ROOT}'), relPath);
    const stray = content.toString().match(/\$\{CURSOR_PLUGIN_ROOT\}\/(?!com\.cursor\/|\.\.\/dhpk-agent\/scripts\/cli-dispatch)/);
    assert.equal(stray, null, relPath);
  }
});

test('the Cursor manifest names the extension directories and no hooks or commands', () => {
  const manifest = JSON.parse(buildCursorExtension({ root, version }).get('.cursor-plugin/plugin.json').content);
  // The Portable Core plugin is named dhpk on every Host (ADR-0045).
  assert.equal(manifest.name, 'dhpk');
  assert.doesNotMatch(manifest.description, /projection/i);
  assert.equal(manifest.version, version);
  assert.equal(manifest.agents, './com.cursor/agents/');
  assert.equal(manifest.rules, './com.cursor/rules/');
  assert.equal(manifest.skills, './skills/');
  assert.equal(Object.hasOwn(manifest, 'hooks'), false);
  assert.equal(Object.hasOwn(manifest, 'commands'), false);
  assert.deepEqual(KNOWN_GAPS, [rootReference + '../dhpk-agent/scripts/cli-dispatch']);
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

for (const [kind, linked] of [
  ['file', 'agent-traps/_common/prompt-defense.md'],
  ['ancestor directory', 'agent-traps/_common'],
]) {
  test(`a symlinked trap ${kind} below agent-traps/ is refused`, () => {
    const fixture = makeTempDir('dhpk-trap-symlink-');
    const trap = path.join(fixture, 'agent-traps', '_common', 'prompt-defense.md');
    fs.mkdirSync(path.dirname(trap), { recursive: true });
    fs.writeFileSync(trap, 'trap\n');
    const link = path.join(fixture, ...linked.split('/'));
    const target = path.join(fixture, 'target');
    fs.renameSync(link, target);
    fs.symlinkSync(target, link);
    assert.throws(() => collectNativeAgentTrapAssets({ root: fixture }), /path contains a symlink/);
  });
}

run('build-cursor-extension');
