'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { makeTempDir } = require('./_lib/temp-dir');
const { buildCoreSkills } = require('../scripts/build/core-skills');
const { buildManifests } = require('../scripts/build/manifests');
const { buildAgyForm } = require('../scripts/build/agy-form');
const { RULE_ACTIVATION_MAP } = require('../scripts/lib/rule-activation-map');
const { NATIVE_AGENT_SUPPORT_FILES } = require('../scripts/lib/native-agent-support');
const { NATIVE_AGENT_TRAP_FILES } = require('../scripts/lib/standalone-package-assets');
const { exportPortableCore } = require('../scripts/lib/portable-core-export');
const { validatePortableCoreProvenance } = require('../scripts/build/check-package');
const { compareParity, main, readDirectory, formatReport } = require('../scripts/build/parity');

// --- build ---

// Modules of scripts/build/ that produce the single multi-Host core package
// (spec: portable-core-package).

const ROOT = path.join(__dirname, '..');

function readJson(...segments) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, ...segments), 'utf8'));
}

function topLevelSkillDirs(paths) {
  return [...new Set(paths.filter((relative) => relative.startsWith('skills/') && relative.split('/').length > 2)
    .map((relative) => relative.split('/')[1]))].sort();
}

test('core skills: skill directory set equals the Claude package skills', () => {
  const skills = buildCoreSkills({ root: ROOT });
  assert.ok(skills instanceof Map);
  for (const [relative, file] of skills) {
    assert.ok(relative.startsWith('skills/'), `${relative} must be under skills/`);
    assert.ok(Buffer.isBuffer(file.content), `${relative} content must be a Buffer`);
    assert.ok(file.mode === 0o644 || file.mode === 0o755, `${relative} mode ${file.mode}`);
  }
  const packaged = path.join(ROOT, 'dist', 'claude-marketplace', 'package', 'skills');
  const expected = fs.readdirSync(packaged, { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  assert.ok(expected.length > 0);
  assert.deepStrictEqual(topLevelSkillDirs([...skills.keys()]), expected);
});

test('core skills: every skill directory carries SKILL.md', () => {
  const skills = buildCoreSkills({ root: ROOT });
  for (const name of topLevelSkillDirs([...skills.keys()])) {
    assert.ok(skills.has(`skills/${name}/SKILL.md`), `skills/${name}/SKILL.md missing`);
  }
});

const NESTED_SKILL_MD = /^skills\/[^/]+\/references\/.+\/SKILL\.md$/;
const NESTED_REFERENCE_MD = /^skills\/[^/]+\/references\/.+\/REFERENCE\.md$/;
const FRONTMATTER_START = /^﻿?---\r?\n/;

test('core skills: exactly the top-level skills carry SKILL.md and no nested SKILL.md remains', () => {
  const skills = buildCoreSkills({ root: ROOT });
  const keys = [...skills.keys()];
  assert.deepStrictEqual(keys.filter((relative) => relative.endsWith('/SKILL.md') && relative.split('/').length !== 3), []);
  assert.deepStrictEqual(keys.filter((relative) => NESTED_SKILL_MD.test(relative)), []);
  assert.strictEqual(keys.filter((relative) => /^skills\/[^/]+\/SKILL\.md$/.test(relative)).length, topLevelSkillDirs(keys).length);
});

test('core skills: former nested skills ship as REFERENCE.md without standalone frontmatter', () => {
  const skills = buildCoreSkills({ root: ROOT });
  const nested = [...skills.keys()].filter((relative) => NESTED_REFERENCE_MD.test(relative));
  assert.ok(nested.includes('skills/tdd-workflow/references/phpunit/REFERENCE.md'));
  assert.ok(nested.includes('skills/flow-drive/references/vue-2-notes/REFERENCE.md'));
  for (const relative of nested) {
    assert.ok(!FRONTMATTER_START.test(skills.get(relative).content.toString('utf8')), `${relative} must not carry frontmatter`);
  }
});

test('core skills: no text still points at a renamed references/.../SKILL.md path', () => {
  const skills = buildCoreSkills({ root: ROOT });
  const stale = [];
  for (const [relative, file] of skills) {
    if (!relative.endsWith('.md')) continue;
    if (/references\/[\w.-]+(?:\/[\w.-]+)*\/SKILL\.md/.test(file.content.toString('utf8'))) stale.push(relative);
  }
  assert.deepStrictEqual(stale, []);
});

test('core skills: the nested REFERENCE.md set matches the committed Portable Core for shared skills', () => {
  const codexRoot = path.join(ROOT, 'dist', 'plugin', 'skills');
  const skills = buildCoreSkills({ root: ROOT });
  const owner = 'tdd-workflow';
  const own = [...skills.keys()].filter((relative) => relative.startsWith(`skills/${owner}/`) && NESTED_REFERENCE_MD.test(relative))
    .map((relative) => relative.slice('skills/'.length)).sort();
  const codex = listFiles(path.join(codexRoot, owner)).map((relative) => `${owner}/${relative}`)
    .filter((relative) => NESTED_REFERENCE_MD.test(`skills/${relative}`)).sort();
  assert.ok(own.length > 0);
  assert.deepStrictEqual(own, codex);
});

test('manifests: Codex manifest is native and no root plugin.json exists', () => {
  const version = readJson('package.json').version;
  const manifests = buildManifests({ root: ROOT });
  assert.ok(manifests instanceof Map);
  assert.ok(!manifests.has('plugin.json'), 'package root must not carry plugin.json');
  const codex = JSON.parse(manifests.get('.codex-plugin/plugin.json').content.toString('utf8'));
  assert.strictEqual(codex.name, 'dhpk');
  assert.strictEqual(codex.version, version);
  assert.strictEqual(codex.skills, './skills/');
  const listing = readJson('manifests', 'listing-metadata.json').extensions['com.openai'].interface;
  assert.strictEqual(codex.interface.displayName, listing.displayName);
  assert.strictEqual(codex.interface.developerName, listing.developerName);
  assert.deepStrictEqual(codex.interface.defaultPrompt, listing.defaultPrompt);
  assert.ok(!/\{(workflowCount|referenceCount)\}/.test(codex.interface.longDescription), 'listing tokens must be resolved');
});

test('manifests: Codex manifest carries the listing keywords and only fields Codex reads', () => {
  const codex = JSON.parse(buildManifests({ root: ROOT }).get('.codex-plugin/plugin.json').content.toString('utf8'));
  assert.deepStrictEqual(codex.keywords, readJson('manifests', 'listing-metadata.json').keywords);
  // Codex RawPluginManifest has no author, homepage, or license field.
  for (const ignored of ['author', 'homepage', 'license']) assert.ok(!(ignored in codex), `${ignored} is not a Codex manifest field`);
});

test('manifests: the Codex icon asset the interface references ships in the package', () => {
  const manifests = buildManifests({ root: ROOT });
  const codex = JSON.parse(manifests.get('.codex-plugin/plugin.json').content.toString('utf8'));
  for (const field of ['composerIcon', 'logo']) {
    const reference = codex.interface[field];
    assert.ok(reference.startsWith('./'), `${field} must start with ./`);
    assert.ok(manifests.has(reference.slice(2)), `${field} target ${reference} is not emitted`);
  }
});

test('manifests: AGY manifest names dhpk, carries the version, and points at ./skills/', () => {
  const manifests = buildManifests({ root: ROOT });
  const agy = JSON.parse(manifests.get('.antigravity-plugin/plugin.json').content.toString('utf8'));
  assert.strictEqual(agy.name, 'dhpk');
  assert.strictEqual(agy.version, readJson('package.json').version);
  assert.deepStrictEqual(agy.skills, ['./skills/']);
});

test('manifests: AGY manifest and README carry what the Antigravity Marketplace requires', () => {
  const manifests = buildManifests({ root: ROOT });
  const agy = JSON.parse(manifests.get('.antigravity-plugin/plugin.json').content.toString('utf8'));
  for (const field of ['name', 'displayName', 'description', 'version', 'logo', 'author']) {
    assert.ok(agy[field], `${field} is required for a listing`);
  }
  assert.ok(agy.description.length >= 120 && agy.description.length <= 160, `description has ${agy.description.length} characters`);
  assert.ok(agy.suggestedPrompts.length >= 1 && agy.suggestedPrompts.length <= 3);
  assert.ok(agy.suggestedPrompts.every((prompt) => prompt.trim().length > 0));
  assert.match(manifests.get('README.md').content.toString('utf8'), /^# dhpk\n/);
});

test('manifests: AGY manifest logo names an asset the package ships', () => {
  const manifests = buildManifests({ root: ROOT });
  const agy = JSON.parse(manifests.get('.antigravity-plugin/plugin.json').content.toString('utf8'));
  assert.strictEqual(agy.logo, 'assets/dhpk-icon.svg');
  assert.ok(manifests.has(agy.logo), 'logo asset must be emitted');
});

function listFiles(directory) {
  const found = [];
  const walk = (current, relative) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(current, entry.name), child);
      else found.push(child);
    }
  };
  walk(directory, '');
  return found.sort();
}

test('agy form: emits the selected agents and rules, the trap sheets and the dispatch support files, and nothing else', () => {
  const form = buildAgyForm({ root: ROOT });
  const selected = readJson('manifests', 'distribution-inventory.json').agy_plugin;
  const expected = [
    ...selected.agents.map((name) => `agents/${name}`),
    ...selected.rules,
    ...NATIVE_AGENT_TRAP_FILES,
    ...NATIVE_AGENT_SUPPORT_FILES,
  ].sort();
  assert.ok(selected.agents.length > 0 && selected.rules.length > 0);
  assert.deepStrictEqual([...form.keys()], expected);
  for (const [relative, file] of form) {
    assert.ok(Buffer.isBuffer(file.content), `${relative} content must be a Buffer`);
    assert.ok(fs.readFileSync(path.join(ROOT, 'dist', 'plugin', relative)).equals(file.content), `${relative} differs from dist/plugin`);
  }
});

test('agy form: every rule starts with trigger frontmatter and the execution policy is a pointer to the bundle', () => {
  const form = buildAgyForm({ root: ROOT });
  const rules = [...form].filter(([relative]) => relative.startsWith('rules/'));
  for (const [relative, file] of rules) {
    assert.match(file.content.toString(), /^---\ntrigger: (?:always_on|model_decision)\ndescription: \S.*\n---\n/, relative);
  }
  const policy = form.get('rules/execution-policy.md').content.toString();
  const link = /\[full execution policy\]\(([^)]+)\)/.exec(policy);
  assert.ok(link, 'the pointer names the full policy');
  assert.ok(buildCoreSkills({ root: ROOT }).has(path.posix.join('rules', link[1]).replace(/^\.\.\//, '').replace(/^rules\/\.\.\//, '')), link[1]);
  assert.ok(policy.length < 1000, 'the pointer does not copy the policy');
});

test('agy form: agents name package paths and no Claude plugin root', () => {
  const form = buildAgyForm({ root: ROOT });
  const planner = form.get('agents/planner.md').content.toString();
  assert.match(planner, /agent-traps\/_common\/prompt-defense\.md/);
  for (const [relative, file] of form) {
    if (relative.endsWith('.md')) assert.ok(!file.content.includes('${' + 'CLAUDE_PLUGIN_ROOT}'), relative);
  }
});

// A source root whose inventory selects the given AGY documents.
function makeAgyRoot({ agents = [], rules = [] } = {}) {
  const root = makeTempDir('dhpk-agy-form-');
  for (const directory of ['manifests', 'agents', 'rules']) fs.mkdirSync(path.join(root, directory));
  fs.writeFileSync(path.join(root, 'manifests', 'distribution-inventory.json'),
    JSON.stringify({ agy_plugin: { agents, rules } }));
  return root;
}

const AGY_AGENT = '---\nname: sample\ndescription: Sample\ntools: Read\n---\n\n# Agent\n';

test('agy form: every rule has an activation entry, and every consumer rule is selected', () => {
  const rules = fs.readdirSync(path.join(ROOT, 'rules')).filter((name) => name.endsWith('.md')).map((name) => `rules/${name}`);
  assert.deepStrictEqual(Object.keys(RULE_ACTIVATION_MAP).sort(), rules.sort());
  assert.deepStrictEqual([...readJson('manifests', 'distribution-inventory.json').agy_plugin.rules].sort(),
    rules.filter((rule) => !RULE_ACTIVATION_MAP[rule].maintainerOnly));
});

test('agy form: a selected rule without an activation entry fails the build', () => {
  const root = makeAgyRoot({ rules: ['rules/unmapped.md'] });
  fs.writeFileSync(path.join(root, 'rules', 'unmapped.md'), '# Unmapped\n');
  assert.throws(() => buildAgyForm({ root }), /rule activation map/);
});

test('agy form: a maintainer-only rule fails the build', () => {
  const root = makeAgyRoot({ rules: ['rules/dhpk-project-conventions.md'] });
  fs.writeFileSync(path.join(root, 'rules', 'dhpk-project-conventions.md'), '# Conventions\n');
  assert.throws(() => buildAgyForm({ root }), /rule activation map: rules\/dhpk-project-conventions\.md/);
});

test('agy form: a symlinked source fails the build', () => {
  const root = makeAgyRoot({ agents: ['sample.md'] });
  fs.writeFileSync(path.join(root, 'target.md'), AGY_AGENT);
  fs.symlinkSync(path.join(root, 'target.md'), path.join(root, 'agents', 'sample.md'));
  assert.throws(() => buildAgyForm({ root }), /symlink is not allowed for source agent/);
});

test('agy form: a symlinked trap sheet fails the build', () => {
  const relative = NATIVE_AGENT_TRAP_FILES[0];
  for (const link of ['file', 'directory']) {
    const root = makeAgyRoot();
    const outside = makeTempDir('dhpk-agy-trap-');
    const target = path.join(outside, path.basename(relative));
    const sheet = path.join(root, ...relative.split('/'));
    fs.writeFileSync(target, 'trap\n');
    fs.mkdirSync(path.dirname(link === 'file' ? sheet : path.dirname(sheet)), { recursive: true });
    if (link === 'file') fs.symlinkSync(target, sheet);
    else fs.symlinkSync(outside, path.dirname(sheet));
    assert.throws(() => buildAgyForm({ root }), /symlink/, link);
  }
});

test('agy form: a missing source fails the build', () => {
  assert.throws(() => buildAgyForm({ root: makeAgyRoot({ agents: ['sample.md'] }) }), /source agent is missing/);
});

test('agy form: an agent entry without the extension .md fails the build', () => {
  const root = makeAgyRoot({ agents: ['sample.txt'] });
  fs.writeFileSync(path.join(root, 'agents', 'sample.txt'), AGY_AGENT);
  assert.throws(() => buildAgyForm({ root }), /invalid AGY agent selection: sample\.txt/);
});

test('agy form: a rule entry outside rules/ fails the build', () => {
  const root = makeAgyRoot({ rules: ['agents/sample.md'] });
  fs.writeFileSync(path.join(root, 'agents', 'sample.md'), AGY_AGENT);
  assert.throws(() => buildAgyForm({ root }), /invalid AGY rule selection: agents\/sample\.md/);
});

test('agy form: a path that leaves its root fails the build', () => {
  const agentRoot = makeAgyRoot({ agents: ['../../x.md'] });
  assert.throws(() => buildAgyForm({ root: agentRoot }), /source agent escapes its root/);
  const ruleRoot = makeAgyRoot({ rules: ['../x.md'] });
  assert.throws(() => buildAgyForm({ root: ruleRoot }), /source rule escapes its root: \.\.\/x\.md/);
});

test('agy form: a rule entry that is not a POSIX path string fails with the path message', () => {
  assert.throws(() => buildAgyForm({ root: makeAgyRoot({ rules: ['rules\\x.md'] }) }), /source rule must be POSIX relative/);
  assert.throws(() => buildAgyForm({ root: makeAgyRoot({ rules: [5] }) }), /source rule must be a non-empty relative path/);
});

test('agy form: an agent selection that is not an array fails the build', () => {
  assert.throws(() => buildAgyForm({ root: makeAgyRoot({ agents: 'sample.md' }) }), /inventory\.agy_plugin\.agents must be an array/);
});

test('agy form: a rule that already has trigger frontmatter is not wrapped again', () => {
  const root = makeAgyRoot({ rules: ['rules/tool-routing.md', 'rules/model-economics.md'] });
  const triggered = '---\ntrigger: manual\ndescription: Own\n---\n# Routing\n';
  fs.writeFileSync(path.join(root, 'rules', 'tool-routing.md'), triggered);
  fs.writeFileSync(path.join(root, 'rules', 'model-economics.md'), '# Economics\n');
  const form = buildAgyForm({ root });
  assert.strictEqual(form.get('rules/tool-routing.md').content.toString(), triggered);
  assert.match(form.get('rules/model-economics.md').content.toString(), /^---\ntrigger: model_decision\ndescription: .+\n---\n# Economics\n$/);
});

test('agy form: the dispatch support files ship only when an agent names a dispatch script', () => {
  const root = makeAgyRoot({ agents: ['sample.md'] });
  fs.writeFileSync(path.join(root, 'agents', 'sample.md'), AGY_AGENT);
  assert.deepStrictEqual([...buildAgyForm({ root }).keys()], ['agents/sample.md']);
});

// --- export ---

// The Portable Core provenance validation lists every file on purpose and does
// not skip bytecode (it is the release gate). A package directory that hooks
// run from accumulates _lib/__pycache__ (ADR 0047), so tests validate a
// bytecode-free export of dist/plugin instead of the live directory.

const TEMPS = [];
process.on('exit', () => TEMPS.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const BYTECODE_DIR = ['com.anthropic.claude-code', 'scripts', 'hooks', '_lib', '__pycache__'];

// A private copy of the export that a case may dirty without touching the shared export.
function dirtyCopy() {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-portable-core-dirty-'));
  TEMPS.push(tmp);
  const copy = path.join(tmp, 'plugin');
  fs.cpSync(exportPortableCore(), copy, { recursive: true });
  return copy;
}

function validate(directory) {
  const { sourceVersion } = JSON.parse(fs.readFileSync(path.join(directory, 'provenance.json'), 'utf8'));
  return validatePortableCoreProvenance(directory, sourceVersion);
}

function plantBytecode(copy) {
  const dir = path.join(copy, ...BYTECODE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'gate.cpython-312.pyc'), 'bytecode');
}

test('the validator stays strict: a package holding a .pyc fails as an unlisted file', () => {
  const copy = dirtyCopy();
  plantBytecode(copy);
  const result = validate(copy);
  assert.strictEqual(result.ok, false);
  assert.ok(
    result.errors.some((error) => /contains an unlisted file/.test(error) && /__pycache__/.test(error)),
    result.errors.join('\n'),
  );
});

test('the export of a package holding hook bytecode passes validation', () => {
  const copy = dirtyCopy();
  plantBytecode(copy);
  const exported = exportPortableCore({ source: copy });
  assert.ok(!fs.existsSync(path.join(exported, ...BYTECODE_DIR)), 'the export must omit __pycache__');
  const result = validate(exported);
  assert.strictEqual(result.ok, true, result.errors.join('\n'));
});

test('the export hides nothing else: a stray non-bytecode file still fails as unlisted', () => {
  const copy = dirtyCopy();
  fs.writeFileSync(path.join(copy, 'stray.txt'), 'stray');
  const result = validate(exportPortableCore({ source: copy }));
  assert.strictEqual(result.ok, false);
  assert.ok(result.errors.some((error) => /contains an unlisted file.*stray\.txt/.test(error)), result.errors.join('\n'));
});

// --- parity ---

// scripts/build/parity.js: what the old Claude and stacks packages carried must
// still be carried by dist/plugin and dist/stacks.

function tempDir() {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-parity-test-'));
}

function put(root, relative, text) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function hooksJson(prefix, bindings) {
  const hooks = {};
  for (const [event, matcher, script] of bindings) {
    hooks[event] = hooks[event] || [];
    hooks[event].push({
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: 'command', command: 'bash', args: [`\${CLAUDE_PLUGIN_ROOT}/${prefix}scripts/hooks/${script}`], timeout: 5 }],
    });
  }
  return JSON.stringify({ hooks });
}

function manifest(agents) {
  return JSON.stringify({ name: 'x', agents: agents.map((name) => `./agents/${name}.md`) });
}

// One old/new fixture family; each test removes or adds one thing.
function fixture(parent, { dropSkill = false, dropAgent = false, dropHook = false, dropStack = false, extra = false } = {}) {
  const dirs = {};
  for (const name of ['oldPackage', 'oldStacks', 'newPlugin', 'newStacks']) dirs[name] = path.join(parent, name);

  put(dirs.oldPackage, 'skills/alpha/SKILL.md', 'a');
  put(dirs.oldPackage, 'skills/beta/SKILL.md', 'b');
  put(dirs.oldPackage, 'agents/planner.md', 'p');
  put(dirs.oldPackage, 'agents/INDEX.md', 'index');
  put(dirs.oldPackage, 'hooks/hooks.json', hooksJson('', [['PreToolUse', 'Bash', 'guard.sh'], ['SessionStart', '', 'start.sh']]));
  put(dirs.oldStacks, 'skills/php/SKILL.md', 'p');
  put(dirs.oldStacks, 'modules/php-8.x/MODULE.md', 'm');
  put(dirs.oldStacks, '.claude-plugin/plugin.json', manifest(['polyfill-reviewer']));
  put(dirs.oldStacks, 'hooks/hooks.json', hooksJson('', [['SessionStart', '', 'stacks-start.sh']]));

  put(dirs.newPlugin, 'skills/alpha/SKILL.md', 'a');
  if (!dropSkill) put(dirs.newPlugin, 'skills/beta/SKILL.md', 'b');
  if (extra) put(dirs.newPlugin, 'skills/gamma/SKILL.md', 'g');
  if (!dropAgent) put(dirs.newPlugin, 'com.anthropic.claude-code/agents/planner.md', 'p');
  put(dirs.newPlugin, 'com.anthropic.claude-code/hooks.json', hooksJson('com.anthropic.claude-code/', [
    ['PreToolUse', 'Bash', 'guard.sh'],
    ...(dropHook ? [] : [['SessionStart', '', 'start.sh']]),
  ]));
  put(dirs.newStacks, 'skills/php/SKILL.md', 'p');
  if (!dropStack) put(dirs.newStacks, 'modules/php-8.x/MODULE.md', 'm');
  put(dirs.newStacks, '.claude-plugin/plugin.json', manifest(['polyfill-reviewer']));
  put(dirs.newStacks, 'hooks/hooks.json', hooksJson('', [['SessionStart', '', 'stacks-start.sh']]));
  return dirs;
}

function compare(dirs) {
  return compareParity(Object.fromEntries(Object.entries(dirs).map(([key, dir]) => [key, readDirectory(dir)])));
}

function byName(result, name) {
  return result.categories.find((category) => category.name === name);
}

test('parity: identical content reports nothing missing', () => {
  const parent = tempDir();
  try {
    const result = compare(fixture(parent));
    assert.strictEqual(result.ok, true);
    for (const category of result.categories) assert.deepStrictEqual(category.missing, [], category.name);
    assert.deepStrictEqual(byName(result, 'agents').added, []);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('parity: a dropped skill, agent, hook binding, or stack module is MISSING', () => {
  for (const [option, category, expected] of [
    [{ dropSkill: true }, 'skills (claude package)', 'beta'],
    [{ dropAgent: true }, 'agents', 'planner'],
    [{ dropHook: true }, 'hooks', 'SessionStart  bash ${CLAUDE_PLUGIN_ROOT}/scripts/hooks/start.sh'],
    [{ dropStack: true }, 'stack modules', 'php-8.x'],
  ]) {
    const parent = tempDir();
    try {
      const result = compare(fixture(parent, option));
      assert.strictEqual(result.ok, false, category);
      assert.deepStrictEqual(byName(result, category).missing, [expected], category);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  }
});

test('parity: hook bindings match once the com.anthropic.claude-code/ prefix is removed', () => {
  const parent = tempDir();
  try {
    const hooks = byName(compare(fixture(parent)), 'hooks');
    assert.deepStrictEqual(hooks.missing, []);
    assert.deepStrictEqual(hooks.added, []);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('parity: an addition is reported and does not fail', () => {
  const parent = tempDir();
  try {
    const result = compare(fixture(parent, { extra: true }));
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(byName(result, 'skills (claude package)').added, ['gamma']);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('parity: bytecode caches written by hooks are ignored', () => {
  const parent = tempDir();
  try {
    const dirs = fixture(parent);
    put(dirs.newPlugin, 'com.anthropic.claude-code/scripts/hooks/_lib/__pycache__/x.cpython-312.pyc', 'pyc');
    put(dirs.newPlugin, 'com.anthropic.claude-code/scripts/hooks/_lib/y.pyo', 'pyo');
    const files = readDirectory(dirs.newPlugin);
    assert.deepStrictEqual([...files.keys()].filter((name) => /__pycache__|\.py[co]$/.test(name)), []);
    assert.strictEqual(compare(dirs).ok, true);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('parity: the report lists added and missing items', () => {
  const parent = tempDir();
  try {
    const report = formatReport(compare(fixture(parent, { dropSkill: true, extra: true })));
    assert.ok(report.includes('missing: beta'));
    assert.ok(report.includes('added: gamma'));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('parity: main exits 1 on a missing item and 0 otherwise, reading fixture directories', () => {
  const parent = tempDir();
  const silent = { log() {}, error() {} };
  const args = (dirs) => Object.entries({
    '--old-package': dirs.oldPackage, '--old-stacks': dirs.oldStacks,
    '--new-plugin': dirs.newPlugin, '--new-stacks': dirs.newStacks,
  }).flat();
  try {
    assert.strictEqual(main(args(fixture(path.join(parent, 'ok'))), silent), 0);
    assert.strictEqual(main(args(fixture(path.join(parent, 'bad'), { dropSkill: true })), silent), 1);
    assert.strictEqual(main(['--bogus'], silent), 2);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('parity: an empty old package fails instead of passing vacuously', () => {
  const parent = tempDir();
  const messages = [];
  const capture = { log: (line) => messages.push(line), error: (line) => messages.push(line) };
  try {
    const dirs = fixture(parent);
    fs.rmSync(dirs.oldPackage, { recursive: true, force: true });
    fs.mkdirSync(dirs.oldPackage);
    const result = compare(dirs);
    assert.strictEqual(result.ok, false);
    assert.ok(result.unreadable.includes('skills (claude package)'));
    assert.ok(result.unreadable.includes('hooks'));
    const args = Object.entries({
      '--old-package': dirs.oldPackage, '--old-stacks': dirs.oldStacks,
      '--new-plugin': dirs.newPlugin, '--new-stacks': dirs.newStacks,
    }).flat();
    assert.strictEqual(main(args, capture), 1);
    assert.ok(messages.join('\n').includes('no old content was read for'));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

run('portable-core-build');
