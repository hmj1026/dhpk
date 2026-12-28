'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { compileDispositionLedger } = require('./_lib/disposition-ledger');
const selectionApi = require('../scripts/lib/marketplace-selection');
const { compileMarketplaceSelection, compileMarketplacePublicationView } = require('../scripts/lib/marketplace-selection');
const { resolveCapabilitySelection } = require('../scripts/lib/capability-bundle-selection');
const { NATIVE_AGENT_SUPPORT_FILES } = require('../scripts/lib/native-agent-support');
const claude = require('../scripts/ci/gen-claude-marketplace-package');
const { STACK_SKILL_IDS } = require('../scripts/lib/directory-plugin-runtime');
const { loadMarketplaceHostPublication } = require('../scripts/lib/marketplace-host-publication');
const { compileSkillUsageCatalog } = require('../scripts/lib/skill-usage');

// --- selection ---

const ROOT = path.join(__dirname, '..');
const readJson = (relative) => JSON.parse(fs.readFileSync(path.resolve(ROOT, relative), 'utf8'));
const INVENTORY = readJson('manifests/distribution-inventory.json');
const SELECTION = readJson('manifests/marketplace-selection.json');
const DISCOVERY_BUDGETS = readJson('manifests/discovery-budgets.json');
const ALIASES = Object.keys(readJson('skills/flow-guide/references/codex-usage-catalog.json').runtimeIndex.aliases);
const PACKAGE_SKILL_CATALOGS = [
  { root: 'dist/plugin/skills', surface: 'portable-core' },
  { root: 'dist/claude-marketplace/package/skills', surface: 'claude-core' },
];

const clone = (value) => JSON.parse(JSON.stringify(value));
const compile = (overrides = {}) => compileMarketplaceSelection({
  inventory: INVENTORY,
  selection: SELECTION,
  aliases: ALIASES,
  ...overrides,
});
const compilePublication = (overrides = {}) => compileMarketplacePublicationView({
  inventory: INVENTORY,
  selection: SELECTION,
  aliases: ALIASES,
  ...overrides,
});
const errorText = (result) => result.errors.join('\n');

function frontmatterName(file) {
  const match = fs.readFileSync(file, 'utf8').match(/^name:\s*["']?([^"'\n]+)/m);
  return match ? match[1].trim().replace(/^[a-z0-9-]+:/, '') : null;
}

test('optional library-author publishes only to its declared hosts and stays outside common', () => {
  const row = SELECTION.skills.find((entry) => entry.id === 'library-author');
  assert.strictEqual(row.selection, 'host-only');
  assert.strictEqual(row.owner, 'library-author');
  assert.ok(!readJson('manifests/install-profiles.json').profiles.common.skillIds.includes('library-author'));
  for (const hostSurface of ['claude-core', 'codex-native', 'agent-plugin', 'cursor-plugin', 'agy-plugin']) {
    const result = compilePublication({ hostSurface });
    assert.deepStrictEqual(result.errors, []);
    assert.strictEqual(result.hostOnly.some((entry) => entry.id === 'library-author'),
      ['claude-core', 'codex-native'].includes(hostSurface), hostSurface);
    assert.ok(!result.publicEntries.some((entry) => entry.id === 'library-author'));
  }
});

test('the accepted catalog compiles to 17 public entries with every child folded under its owner', () => {
  const result = compile();
  assert.deepStrictEqual(result.errors, []);
  assert.strictEqual(result.publicEntries.length, 17);
  const folded = Object.values(result.bundledChildren).reduce((total, children) => total + children.length, 0);
  assert.strictEqual(folded, 22);
  for (const owner of Object.keys(result.bundledChildren)) {
    assert.ok(result.publicEntries.some((entry) => entry.id === owner), `${owner} must be a public entry`);
  }
  assert.strictEqual(result.hostOnly.length, SELECTION.skills.filter((row) => row.selection === 'host-only').length);
  assert.strictEqual(result.withdrawn.length, 0);
});

test('the publication view preserves full catalog descriptors and folds all common children', () => {
  const result = compilePublication();
  assert.deepStrictEqual(result.errors, []);
  assert.strictEqual(result.publicEntries.length, 17);
  assert.strictEqual(Object.values(result.bundledChildren).reduce((total, rows) => total + rows.length, 0), 22);
  assert.strictEqual(result.hostOnly.length, 0);
  assert.strictEqual(result.withdrawn.length, 0);

  const entry = result.publicEntries.find((row) => row.id === 'flow-guide');
  const entrySource = INVENTORY.skills.find((row) => row.id === 'flow-guide');
  for (const [key, value] of Object.entries(entrySource)) assert.deepStrictEqual(entry[key], value, `flow-guide.${key}`);
  assert.strictEqual(entry.path, 'skills/flow-guide');
  assert.deepStrictEqual(entry.versionCondition, []);

  const child = result.bundledChildren['flow-drive'].find((row) => row.id === 'yii1');
  const childSource = INVENTORY.skills.find((row) => row.id === 'yii1');
  for (const [key, value] of Object.entries(childSource)) assert.deepStrictEqual(child[key], value, `yii1.${key}`);
  assert.strictEqual(child.path, 'skills/yii1');
  assert.deepStrictEqual(child.profiles, ['yii-1.1']);
  assert.deepStrictEqual(child.versionCondition, ['yii-1.1']);
  assert.strictEqual(child.owner, 'flow-drive');
});

test('every marketplace surface stays within the static catalog ceilings', () => {
  const limits = DISCOVERY_BUDGETS.marketplaceCatalog;
  assert.ok(limits, 'marketplace catalog budgets are required');
  for (const surface of Object.keys(limits.maxHostOnlyRows)) {
    const result = compilePublication(surface === 'openai-submission' ? {} : { hostSurface: surface });
    assert.deepStrictEqual(result.errors, [], `${surface} publication must compile`);
    assert.ok(result.publicEntries.length <= limits.maxCommonEntries,
      `${surface}: public entries ${result.publicEntries.length} exceed maxCommonEntries ${limits.maxCommonEntries}`);
    const children = Object.values(result.bundledChildren).flat();
    assert.ok(children.length <= limits.maxBundledChildren,
      `${surface}: bundled children ${children.length} exceed maxBundledChildren ${limits.maxBundledChildren}`);
    assert.ok(result.hostOnly.length <= limits.maxHostOnlyRows[surface],
      `${surface}: host-only rows ${result.hostOnly.length} exceed maxHostOnlyRows ${limits.maxHostOnlyRows[surface]}`);
  }
});

test('common entries ignore old inventory surface membership in a host view', () => {
  const inventory = clone(INVENTORY);
  delete inventory.skills.find((skill) => skill.id === 'flow-drive').surfaces;
  const result = compilePublication({ inventory, hostSurface: 'agent-plugin' });
  assert.deepStrictEqual(result.errors, []);
  assert.ok(result.publicEntries.some((entry) => entry.id === 'flow-drive'));
  assert.strictEqual(result.publicEntries.length, 17);
});

test('host-only rows follow the requested inventory surface and no surface is implied', () => {
  for (const surface of INVENTORY.surfaces) {
    const result = compilePublication({ hostSurface: surface });
    assert.deepStrictEqual(result.errors, [], `${surface} errors`);
    const expected = SELECTION.skills.filter((row) => row.selection === 'host-only')
      .filter((row) => INVENTORY.skills.find((skill) => skill.id === row.id).surfaces.includes(surface))
      .map((row) => row.id).sort();
    assert.deepStrictEqual(result.hostOnly.map((row) => row.id).sort(), expected, `${surface} host-only rows`);
  }
  const agentOnly = compilePublication({ hostSurface: 'agent-plugin' }).hostOnly.map((entry) => entry.id).sort();
  for (const id of ['agy-fast-worker', 'cli-dispatch-context', 'cli-transport', 'codex-bridge']) assert.ok(!agentOnly.includes(id), id);
  assert.ok(compilePublication({ hostSurface: 'agent-plugin' }).publicEntries.some((entry) => entry.id === 'flow-drive'));
});

test('the selection digest is SHA-256 over canonical JSON regardless of object key order', () => {
  const inventory = {
    surfaces: ['claude-core'],
    skills: [{ id: 'catalog-skill', name: 'catalog-skill', path: 'skills/catalog-skill', profiles: ['core'], surfaces: ['claude-core'] }],
  };
  const selection = {
    skills: [{ id: 'catalog-skill', authority: 'read-only', kind: 'entry', owner: 'catalog-skill', selection: 'common' }],
  };
  const reorderedSelection = {
    skills: [{ selection: 'common', owner: 'catalog-skill', kind: 'entry', id: 'catalog-skill', authority: 'read-only' }],
  };
  const result = compilePublication({ inventory, selection });
  const reordered = compilePublication({ inventory, selection: reorderedSelection });
  assert.deepStrictEqual(result.errors, []);
  assert.strictEqual(result.selectionDigest, '16f180efaf0ca4aea63a4897120b5f09849608ca0b1541c331ba7327f2e00085');
  assert.strictEqual(reordered.selectionDigest, result.selectionDigest);
});

test('the publication view freezes copied descriptors without freezing or changing inputs', () => {
  const inventory = clone(INVENTORY);
  const selection = clone(SELECTION);
  const inventoryBefore = JSON.stringify(inventory);
  const selectionBefore = JSON.stringify(selection);
  const result = compilePublication({ inventory, selection });
  const entry = result.publicEntries.find((row) => row.id === 'flow-guide');
  assert.strictEqual(JSON.stringify(inventory), inventoryBefore);
  assert.strictEqual(JSON.stringify(selection), selectionBefore);
  assert.ok(!Object.isFrozen(inventory.skills[0]));
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.publicEntries));
  assert.ok(Object.isFrozen(entry));
  assert.ok(Object.isFrozen(entry.profiles));
  assert.ok(Object.isFrozen(entry.usage));
  assert.ok(Object.isFrozen(entry.usage.actions));
  assert.ok(Object.isFrozen(entry.usage.actions[0]));
});

test('an invalid selected child fails closed without partial publication data', () => {
  const selection = clone(SELECTION);
  const child = selection.skills.find((skill) => skill.id === 'yii1');
  child.owner = 'missing-owner';
  const result = compilePublication({ selection });
  assert.match(errorText(result), /yii1/);
  assert.match(errorText(result), /owner/i);
  assert.deepStrictEqual(result.publicEntries, []);
  assert.deepStrictEqual(result.bundledChildren, {});
  assert.deepStrictEqual(result.hostOnly, []);
  assert.deepStrictEqual(result.withdrawn, []);
});

test('an unknown host surface fails closed without partial publication data', () => {
  const result = compilePublication({ hostSurface: 'missing-surface' });
  assert.match(errorText(result), /missing-surface/);
  assert.deepStrictEqual(result.publicEntries, []);
  assert.deepStrictEqual(result.bundledChildren, {});
  assert.deepStrictEqual(result.hostOnly, []);
  assert.deepStrictEqual(result.withdrawn, []);
});

test('a host-only row without inventory surface data fails closed', () => {
  const inventory = clone(INVENTORY);
  const selection = clone(SELECTION);
  selection.skills.find((skill) => skill.id === 'flow-guide').selection = 'host-only';
  delete inventory.skills.find((skill) => skill.id === 'flow-guide').surfaces;
  const result = compilePublication({ inventory, selection, hostSurface: 'agent-plugin' });
  assert.match(errorText(result), /flow-guide.*surfaces/i);
  assert.deepStrictEqual(result.publicEntries, []);
  assert.deepStrictEqual(result.bundledChildren, {});
  assert.deepStrictEqual(result.hostOnly, []);
  assert.deepStrictEqual(result.withdrawn, []);
});

test('the recorded naming decision is the user decision to keep current names', () => {
  assert.strictEqual(SELECTION.naming_decision.decided_by, 'user');
  assert.strictEqual(SELECTION.naming_decision.decided_on, '2026-10-15');
  for (const entry of compile().publicEntries) {
    const skill = INVENTORY.skills.find((candidate) => candidate.id === entry.id);
    assert.strictEqual(entry.name, skill.name);
  }
});

test('no selected name is a runtime alias', () => {
  const selected = compile();
  const aliasSet = new Set(ALIASES);
  for (const entry of [...selected.publicEntries, ...selected.hostOnly]) {
    assert.ok(!aliasSet.has(entry.name), `${entry.name} is a runtime alias`);
  }
});

test('every generated package lists skills under their inventory name, never an alias', () => {
  const inventoryNames = new Set(INVENTORY.skills.map((skill) => skill.name));
  const aliasSet = new Set(ALIASES);
  for (const { root: relative, surface } of PACKAGE_SKILL_CATALOGS) {
    const root = path.resolve(ROOT, relative);
    const publication = compilePublication(surface === 'portable-core' ? {} : { hostSurface: surface });
    assert.deepStrictEqual(publication.errors, [], `${surface} publication must compile`);
    const expectedEntries = [...publication.publicEntries, ...publication.hostOnly];
    const expectedNames = expectedEntries.map((entry) => entry.name).sort();
    assert.ok(fs.existsSync(root), `${relative} must be generated`);
    const actualNames = [];
    for (const directory of fs.readdirSync(root)) {
      const file = path.join(root, directory, 'SKILL.md');
      if (!fs.existsSync(file)) continue;
      const name = frontmatterName(file);
      assert.strictEqual(name, directory, `${relative}/${directory} lists ${name}`);
      assert.ok(inventoryNames.has(name), `${relative}/${directory} is not an inventory name`);
      assert.ok(!aliasSet.has(name), `${relative}/${directory} is a runtime alias`);
      actualNames.push(name);
    }
    if (surface === 'portable-core') {
      for (const name of expectedNames) assert.ok(actualNames.includes(name), `${relative} must include ${name}`);
    } else {
      assert.deepStrictEqual(actualNames.sort(), expectedNames, `${relative} must contain exactly its published catalog entries`);
    }
  }
});

test('an inventory ID missing from the selection fails closed', () => {
  const selection = clone(SELECTION);
  selection.skills = selection.skills.filter((skill) => skill.id !== 'code-trace');
  const result = compile({ selection });
  assert.match(errorText(result), /code-trace/);
  assert.match(errorText(result), /missing/i);
  assert.strictEqual(result.publicEntries.length, 0);
});

test('a duplicate or unknown selection ID fails closed', () => {
  const selection = clone(SELECTION);
  selection.skills.push({ ...selection.skills[0] });
  selection.skills.push({ id: 'ghost-skill', authority: 'read-only', kind: 'entry', owner: null, selection: 'common' });
  const text = errorText(compile({ selection }));
  assert.match(text, new RegExp(`duplicate.*${selection.skills[0].id}|${selection.skills[0].id}.*duplicate`, 'i'));
  assert.match(text, /ghost-skill/);
});

test('a child whose owner is not a common entry fails closed', () => {
  const selection = clone(SELECTION);
  const child = selection.skills.find((skill) => skill.selection === 'common' && skill.kind === 'branch');
  child.owner = 'tdd-missing-owner';
  const text = errorText(compile({ selection }));
  assert.match(text, new RegExp(child.id));
  assert.match(text, /owner/i);
});

test('a selected name that collides with a runtime alias fails closed', () => {
  const entry = compile().publicEntries[0];
  const result = compile({ aliases: [...ALIASES, entry.name] });
  assert.match(errorText(result), new RegExp(entry.name));
  assert.match(errorText(result), /alias/i);
});

test('a withdrawn row that claims an owner or a common selection fails closed', () => {
  const selection = clone(SELECTION);
  const withdrawn = selection.skills[0];
  withdrawn.kind = 'withdrawn';
  withdrawn.selection = 'common';
  const text = errorText(compile({ selection }));
  assert.match(text, new RegExp(withdrawn.id));
});

test('the compiled result is frozen and leaves its inputs untouched', () => {
  const selection = clone(SELECTION);
  const before = JSON.stringify(selection);
  const result = compile({ selection });
  assert.strictEqual(JSON.stringify(selection), before);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.publicEntries));
});

const TEST_SOURCES = [
  ...fs.readdirSync(path.join(ROOT, 'tests')).filter((name) => name.endsWith('.js')).map((name) => `tests/${name}`),
  ...fs.readdirSync(path.join(ROOT, 'tests', '_lib')).filter((name) => name.endsWith('.js')).map((name) => `tests/_lib/${name}`),
].map((relative) => ({ file: relative, text: fs.readFileSync(path.join(ROOT, relative), 'utf8') }));
const ledger = (overrides = {}) => compileDispositionLedger({
  inventory: INVENTORY,
  selection: SELECTION,
  aliases: ALIASES,
  root: ROOT,
  testSources: TEST_SOURCES,
  ...overrides,
});

test('the disposition ledger covers every active ID exactly once with owner, version condition, authority, and behavior', () => {
  const result = ledger();
  assert.deepStrictEqual(result.errors, []);
  assert.strictEqual(result.rows.length, INVENTORY.skills.length);
  assert.strictEqual(new Set(result.rows.map((row) => row.id)).size, INVENTORY.skills.length);
  for (const row of result.rows) {
    assert.ok(['script', 'guidance-only', 'withdrawn'].includes(row.behavior), `${row.id} behavior`);
    assert.ok(Array.isArray(row.versionCondition), `${row.id} version condition`);
    if (row.kind !== 'withdrawn') assert.ok(row.authority, `${row.id} authority`);
    if (['branch', 'reference', 'internal'].includes(row.kind)) assert.ok(row.owner, `${row.id} owner`);
  }
});

test('every skill that ships scripts traces to at least one test file', () => {
  const scripted = ledger().rows.filter((row) => row.behavior === 'script');
  assert.ok(scripted.length > 0, 'scripted skills must retain executable test owners');
  for (const row of scripted) assert.ok(row.tests.length > 0, `${row.id} has no tracing test`);
});

test('a scripted skill without any tracing test fails closed', () => {
  const scripted = ledger().rows.find((row) => row.behavior === 'script');
  const testSources = TEST_SOURCES.map((source) => ({
    file: source.file,
    text: source.text.split(scripted.directory).join('removed-for-fixture'),
  }));
  const result = ledger({ testSources });
  assert.match(errorText(result), new RegExp(scripted.id));
  assert.match(errorText(result), /no test/i);
});

test('core skills have no version condition and module skills name their gating profiles', () => {
  const rows = ledger().rows;
  const core = rows.find((row) => row.id === 'flow-guide');
  assert.deepStrictEqual(core.versionCondition, []);
  const gated = rows.filter((row) => row.versionCondition.length > 0);
  assert.ok(gated.length > 0);
  for (const row of gated) assert.ok(!row.versionCondition.includes('core'), `${row.id} mixes core into a condition`);
});

// --- host catalog ---

// Task 6.3 acceptance through retained generators. The real catalog selects
// controlled physical skill trees; expected identities do not use its compiler.

const readJsonHostCatalog = (relative) => JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8'));
const HOST_CATALOG_INVENTORY = readJsonHostCatalog('manifests/distribution-inventory.json');
const HOST_CATALOG_SELECTION = readJsonHostCatalog('manifests/marketplace-selection.json');
const PROFILES = readJsonHostCatalog('manifests/install-profiles.json');
const MODULE_CATALOG = readJsonHostCatalog('manifests/module-catalog.json');
const COMMON_IDS = [
  'change-verdict', 'code-trace', 'create-pr', 'diff-review', 'doc-maintain', 'failure-diagnose', 'flow-drive',
  'flow-guide', 'git-smart-commit', 'git-worktree', 'lesson-learn', 'precommit',
  'proposal-analyze', 'release-creator', 'repo-verify', 'tdd',
  'ui-ux-verify',
];
const HOSTS = [
  { name: 'Claude', surface: 'claude-core', generate: (options) => claude.materialize({ root: options.root, out: options.outDir }) },
];
const inventoryById = new Map(HOST_CATALOG_INVENTORY.skills.map((skill) => [skill.id, skill]));
const CHILDREN = HOST_CATALOG_SELECTION.skills.filter((row) => row.selection === 'common' && row.kind !== 'entry');
// The Claude Directory Plugin leaves the stack skills to dhpk-stacks, which ships them as top-level skills.
const isStackChild = (child) => STACK_SKILL_IDS.includes(inventoryById.get(child.id).name);
const childrenOwnedBy = (host) => (host.name === 'Claude' ? CHILDREN.filter((child) => !isStackChild(child)) : CHILDREN);

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fixture() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-host-catalog-'));
  const root = path.join(temp, 'source');
  const outDir = path.join(temp, 'package');
  for (const directory of ['agent-traps', 'agents', 'commands', 'docs', 'hooks', 'manifests', 'modules', 'rules', 'scripts', 'scripts/hooks', 'skills', 'templates']) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }
  for (const relative of NATIVE_AGENT_SUPPORT_FILES) {
    const source = path.join(ROOT, relative);
    const destination = path.join(root, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  }
  write(path.join(root, 'manifests/distribution-inventory.json'), `${JSON.stringify(HOST_CATALOG_INVENTORY, null, 2)}\n`);
  write(path.join(root, 'manifests/marketplace-selection.json'), `${JSON.stringify(HOST_CATALOG_SELECTION, null, 2)}\n`);
  write(path.join(root, 'manifests/listing-metadata.json'), `${JSON.stringify(readJsonHostCatalog('manifests/listing-metadata.json'), null, 2)}\n`);
  write(path.join(root, '.claude-plugin/plugin.json'), fs.readFileSync(path.join(ROOT, '.claude-plugin/plugin.json')));
  fs.copyFileSync(path.join(ROOT, '.claude-plugin/icon.png'), path.join(root, '.claude-plugin/icon.png'));
  write(path.join(root, 'distribution/directory-plugin/README.md'), 'fixture readme\n');
  write(path.join(root, 'LICENSE'), 'MIT\n');
  write(path.join(root, 'docs/contracts/artifact-contract.md'), 'contract\n');
  write(path.join(root, 'skills/flow-guide/references/codex-usage-catalog.json'), fs.readFileSync(path.join(ROOT, 'skills/flow-guide/references/codex-usage-catalog.json')));
  write(path.join(root, 'skills/flow-guide/assets/dhpk-icon.svg'), fs.readFileSync(path.join(ROOT, 'skills/flow-guide/assets/dhpk-icon.svg')));
  const executionPolicy = 'skills/flow-guide/references/execution-bundle/rules/execution-policy.md';
  write(path.join(root, executionPolicy), fs.readFileSync(path.join(ROOT, executionPolicy), 'utf8'));
  const promptTemplate = 'skills/flow-guide/references/execution-bundle/docs/subagent-prompt-template.md';
  write(path.join(root, promptTemplate), fs.readFileSync(path.join(ROOT, promptTemplate)));
  for (const skill of HOST_CATALOG_INVENTORY.skills) {
    const ownedChildren = CHILDREN.filter((child) => child.owner === skill.id);
    const links = ownedChildren.map((child) => {
      const relative = path.posix.relative(skill.path, `${inventoryById.get(child.id).path}/SKILL.md`);
      return `[${child.id}](${relative})`;
    });
    write(path.join(root, skill.path, 'SKILL.md'), [
      '---', `name: ${skill.name}`, 'description: Catalog projection fixture.',
      'allowed-tools: Read', 'context: fork', 'argument-hint: <input>',
      'metadata:', '  dhpk-invocation-class: implicit-eligible', '---', '',
      `# Catalog source ${skill.id}`, '[local resource](references/catalog-probe.txt)',
      ...links, '',
    ].join('\n'));
    write(path.join(root, skill.path, 'references/catalog-probe.txt'), `raw resource for ${skill.id}\n`);
    write(path.join(root, skill.path, 'scripts/catalog-probe.cjs'), "'use strict';\nmodule.exports = 'catalog-child-sentinel';\n");
  }
  for (const name of HOST_CATALOG_INVENTORY.agy_plugin.agents) {
    write(path.join(root, 'agents', name), `---\nname: ${name.replace(/\.md$/, '')}\ndescription: Retained agent fixture.\ntools: ["view_file"]\nmodel: inherit\n---\n# Retained agent\n`);
  }
  for (const relative of HOST_CATALOG_INVENTORY.agy_plugin.rules) write(path.join(root, relative), '# Retained rule\n');
  for (const declaration of Object.values(HOST_CATALOG_INVENTORY.standalone_dependencies || {})) {
    for (const dependency of declaration.files || []) {
      const file = path.join(root, dependency.source);
      if (!fs.existsSync(file)) write(file, 'Declared dependency fixture.\n');
    }
  }
  write(path.join(root, 'commands/catalog-route.md'), '---\ndescription: Retained command fixture.\n---\n# Retained command\n');
  return { temp, root, outDir };
}

function generate(host, state) {
  if (host.name !== 'AGY') fs.mkdirSync(state.outDir, { recursive: true });
  return host.generate({
    root: state.root,
    outDir: state.outDir,
    inventory: HOST_CATALOG_INVENTORY,
    version: '1.2.3',
    sourceVersion: '1.2.3',
    sourceCommit: host.name === 'AGY' ? 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' : 'fixture-source',
  });
}

function resolveProfileSelection(overrides = {}) {
  return resolveCapabilitySelection({
    inventory: HOST_CATALOG_INVENTORY,
    profiles: PROFILES,
    moduleCatalog: MODULE_CATALOG,
    ...overrides,
  });
}

function commonProfileSelection() {
  const result = resolveProfileSelection();
  assert.strictEqual(result.ok, true, result.error && result.error.message);
  assert.strictEqual(result.value.profileId, 'common');
  assert.strictEqual(result.value.selectedStableIds.length, COMMON_IDS.length);
  assert.deepStrictEqual(result.value.moduleClosure, []);
  return result.value;
}

function withFixture(fn) {
  const state = fixture();
  try { return fn(state); } finally { fs.rmSync(state.temp, { recursive: true, force: true }); }
}

function filesUnder(root, relative = '') {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const child = path.posix.join(relative, entry.name);
    assert.ok(!entry.isSymbolicLink(), `generated content must be physical: ${child}`);
    return entry.isDirectory() ? filesUnder(path.join(root, entry.name), child) : [child];
  }).sort();
}

function rootSkillNames(packageRoot) {
  const skills = path.join(packageRoot, 'skills');
  if (!fs.existsSync(skills)) return [];
  return fs.readdirSync(skills).filter((name) => fs.existsSync(path.join(skills, name, 'SKILL.md'))).sort();
}

function expectedHostOnly(host) {
  return HOST_CATALOG_SELECTION.skills.filter((row) => row.selection === 'host-only'
    && inventoryById.get(row.id).surfaces.includes(host.surface)).map((row) => inventoryById.get(row.id));
}

function readReceipt(packageRoot) {
  return JSON.parse(fs.readFileSync(path.join(packageRoot, 'provenance.json'), 'utf8'));
}

function provenanceRecords(value) {
  if (Array.isArray(value)) return value.flatMap(provenanceRecords);
  if (!value || typeof value !== 'object') return [];
  return [value, ...Object.values(value).flatMap(provenanceRecords)];
}

for (const host of HOSTS) {
  test(`${host.name} default generation publishes 17 common owners and only its supported Host-only identities`, () => withFixture((state) => {
    generate(host, state);
    const hostOnly = expectedHostOnly(host);
    const commonNames = COMMON_IDS.map((id) => inventoryById.get(id).name).sort();
    assert.strictEqual(commonNames.length, 17);
    if (host.name === 'Cursor') {
      const receipt = readReceipt(state.outDir);
      assert.deepStrictEqual(receipt.sharedSkillIds.slice().sort(), COMMON_IDS);
      assert.strictEqual(receipt.sharedSkillSurface, 'agent-plugin');
      assert.deepStrictEqual(rootSkillNames(state.outDir), hostOnly.map((skill) => skill.name).sort());
      assert.ok(fs.existsSync(path.join(state.outDir, '.cursor-plugin/plugin.json')));
    } else {
      assert.deepStrictEqual(rootSkillNames(state.outDir), [...commonNames, ...hostOnly.map((skill) => skill.name)].sort());
    }
    for (const row of HOST_CATALOG_SELECTION.skills.filter((candidate) => candidate.selection === 'withdrawn')) {
      assert.ok(!rootSkillNames(state.outDir).includes(inventoryById.get(row.id).name), `${row.id} must remain withdrawn`);
    }
  }));

  // Cursor's common content is owned by the Agent Plugin, so it publishes no child tree.
  if (host.name !== 'Cursor') test(`${host.name} preserves its owned child trees, contained references and resource provenance`, () => withFixture((state) => {
    generate(host, state);
    const commonRoot = state.outDir;
    const children = filesUnder(commonRoot).filter((relative) => new RegExp(`^skills/[^/]+/references/[^/]+/SKILL.md$`).test(relative));
    assert.strictEqual(children.length, childrenOwnedBy(host).length);
    assert.strictEqual(children.length, host.name === 'Claude' ? 14 : 22);
    if (host.name === 'Claude') {
      for (const child of CHILDREN.filter(isStackChild)) {
        const name = inventoryById.get(child.id).name;
        assert.ok(!filesUnder(commonRoot).some((relative) => relative.startsWith(`skills/flow-drive/references/${name}/`)), `${name} ships in dhpk-stacks, not Claude core`);
      }
    }
    const provenance = provenanceRecords(readReceipt(commonRoot));
    for (const child of childrenOwnedBy(host)) {
      const owner = inventoryById.get(child.owner);
      const source = inventoryById.get(child.id);
      const destination = `skills/${owner.name}/references/${source.name}`;
      assert.strictEqual(fs.readFileSync(path.join(commonRoot, destination, 'references/catalog-probe.txt'), 'utf8'), `raw resource for ${child.id}\n`);
      assert.strictEqual(fs.readFileSync(path.join(commonRoot, destination, 'scripts/catalog-probe.cjs'), 'utf8'), "'use strict';\nmodule.exports = 'catalog-child-sentinel';\n");
      const ownerContent = fs.readFileSync(path.join(commonRoot, 'skills', owner.name, 'SKILL.md'), 'utf8');
      assert.ok(ownerContent.includes(`](references/${source.name}/SKILL.md)`), `${child.id} owner link must resolve inside ${owner.name}`);
      assert.ok(provenance.some((record) => {
        const fields = Object.values(record).filter((value) => typeof value === 'string');
        return fields.some((value) => value === child.id || value.includes(`:${child.id}:`))
          && fields.includes(child.owner)
          && fields.some((value) => value === source.path || value === `${source.path}/SKILL.md`)
          && fields.includes(`${destination}/SKILL.md`);
      }), `${child.id} provenance must associate its identity, canonical source, owner and emitted document`);
    }
    const content = fs.readFileSync(path.join(commonRoot, 'skills/flow-drive/SKILL.md'), 'utf8');
    assert.strictEqual(content.split('# Catalog source flow-drive').length - 1, 1, 'Host adaptation must preserve the body exactly once');
    assert.ok(content.includes('](references/catalog-probe.txt)'), 'local resources must not become remote links');
    assert.strictEqual((content.match(/^---$/gm) || []).length, 2, 'Host adaptation must emit one frontmatter block');
  }));

  test(`${host.name} rejects a malformed owned child before replacing an existing package`, () => withFixture((state) => {
    generate(host, state);
    const before = Object.fromEntries(filesUnder(state.outDir).map((relative) => [
      relative, fs.readFileSync(path.join(state.outDir, relative)).toString('hex'),
    ]));
    const child = inventoryById.get('phpunit');
    write(path.join(state.root, child.path, 'SKILL.md'), '---\nname: WRONG-NAME\ndescription: Invalid selected child.\n---\n# Invalid child\n');
    assert.throws(() => generate(host, state), /phpunit|WRONG-NAME/i);
    const after = Object.fromEntries(filesUnder(state.outDir).map((relative) => [
      relative, fs.readFileSync(path.join(state.outDir, relative)).toString('hex'),
    ]));
    assert.deepStrictEqual(after, before, 'failed child validation must preserve the previous owned package bytes');
  }));
}

test('common publication fails closed when its canonical selected IDs drift from public entries', () => withFixture((state) => {
  const profiles = JSON.parse(JSON.stringify(PROFILES));
  profiles.profiles.common.skillIds = profiles.profiles.common.skillIds.filter((id) => id !== 'create-pr');
  const resolved = resolveProfileSelection({ profiles });
  assert.strictEqual(resolved.ok, true, resolved.error && resolved.error.message);
  assert.strictEqual(resolved.value.selectedStableIds.length, COMMON_IDS.length - 1);
  assert.throws(() => loadMarketplaceHostPublication({
    root: state.root,
    inventory: HOST_CATALOG_INVENTORY,
    hostSurface: 'codex-native',
    profileSelection: resolved.value,
  }), /common.*(match|entry|selection)|(?:match|entry|selection).*common/i);
}));

test('standalone, overlay, non-common and module-closure selections skip catalog loading', () => withFixture((state) => {
  const selectionPath = path.join(state.root, 'manifests/marketplace-selection.json');
  write(selectionPath, '{ invalid JSON');
  const common = commonProfileSelection();
  const standalone = resolveProfileSelection({ standaloneSkillIds: ['flow-guide'] });
  const overlay = resolveProfileSelection({ overlayStableIds: ['create-pr'] });
  const nonCommon = resolveProfileSelection({ profileId: 'php-only' });
  for (const resolved of [standalone, overlay, nonCommon]) {
    assert.strictEqual(resolved.ok, true, resolved.error && resolved.error.message);
  }
  const commonWithModuleClosure = { ...common, moduleClosure: ['php-5.6'] };
  const nonPublications = [
    standalone.value,
    overlay.value,
    nonCommon.value,
    commonWithModuleClosure,
  ];
  for (const profileSelection of nonPublications) {
    assert.strictEqual(loadMarketplaceHostPublication({
      root: state.root,
      inventory: HOST_CATALOG_INVENTORY,
      hostSurface: 'codex-native',
      profileSelection,
    }), null);
  }
}));

test('rejects an oversized selection manifest before reading its content', () => withFixture((state) => {
  const selectionPath = path.join(state.root, 'manifests/marketplace-selection.json');
  const fd = fs.openSync(selectionPath, 'w');
  fs.ftruncateSync(fd, 4 * 1024 * 1024 + 1);
  fs.closeSync(fd);
  const readFile = fs.readFileSync;
  let contentReads = 0;
  fs.readFileSync = function (file, ...options) {
    if (file === selectionPath || typeof file === 'number') contentReads += 1;
    return readFile.call(this, file, ...options);
  };
  try {
    assert.throws(() => loadMarketplaceHostPublication({ root: state.root, inventory: HOST_CATALOG_INVENTORY, hostSurface: 'codex-native' }), /exceed|budget|size/i);
    assert.strictEqual(contentReads, 0, 'large manifest must fail before allocation');
  } finally { fs.readFileSync = readFile; }
}));

// --- usage catalog ---

const root = path.join(__dirname, '..');
const read = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const inventory = read('manifests/distribution-inventory.json');
const selection = read('manifests/marketplace-selection.json');
const publicNames = [
  'change-verdict', 'code-trace', 'create-pr', 'diff-review', 'doc-maintain', 'failure-diagnose', 'flow-drive',
  'flow-guide', 'git-smart-commit', 'git-worktree', 'lesson-learn', 'precommit',
  'proposal-analyze', 'release-creator', 'repo-verify', 'tdd-workflow',
  'ui-ux-verify',
];
function view() {
  assert.strictEqual(typeof selectionApi.compileMarketplacePublicationView, 'function');
  return selectionApi.compileMarketplacePublicationView({ inventory, selection });
}

test('official usage lists exactly the seventeen approved public owners', () => {
  const catalog = compileSkillUsageCatalog({ inventory, publicationView: view() });
  assert.deepStrictEqual(catalog.entries.map((entry) => entry.name).sort(), publicNames);
  assert.strictEqual(catalog.runtimeIndex.targets['dep-audit'], undefined);
  assert.strictEqual(catalog.runtimeIndex.targets['review-pending'], undefined);
});

test('known children and Host-only skills remain non-invokable diagnostic targets', () => {
  const publicationView = view();
  const catalog = compileSkillUsageCatalog({ inventory, publicationView });
  const owners = new Set(publicationView.publicEntries.map((entry) => entry.id));
  for (const skill of inventory.skills) {
    assert.strictEqual(catalog.runtimeIndex.targets[skill.id].codexInvokable, owners.has(skill.id), skill.id);
  }
  assert.strictEqual(catalog.runtimeIndex.targets['unknown-skill'], undefined);
});

test('usage provenance is bound to the accepted selection', () => {
  const publicationView = view();
  const catalog = compileSkillUsageCatalog({ inventory, publicationView });
  assert.strictEqual(catalog.sourceSelectionDigest, publicationView.selectionDigest);
  assert.match(catalog.sourceSelectionDigest, /^[a-f0-9]{64}$/);
});

test('an invalid publication view cannot fall back to legacy membership', () => {
  assert.throws(() => compileSkillUsageCatalog({
    inventory,
    publicationView: { errors: ['invalid owner'], publicEntries: [] },
  }), /invalid owner/);
});

test('callers without an official publication view retain legacy fixture behavior', () => {
  const catalog = compileSkillUsageCatalog({ inventory });
  assert.ok(catalog.entries.length > publicNames.length);
  assert.strictEqual(catalog.sourceSelectionDigest, undefined);
});

test('the canonical generator uses the selection and refuses a missing selection before writing', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-usage-'));
  try {
    fs.mkdirSync(path.join(directory, 'manifests'));
    fs.writeFileSync(path.join(directory, 'manifests/distribution-inventory.json'), JSON.stringify(inventory));
    fs.writeFileSync(path.join(directory, 'manifests/marketplace-selection.json'), JSON.stringify(selection));
    for (const skill of inventory.skills) {
      const target = path.join(directory, skill.path);
      fs.mkdirSync(target, { recursive: true });
      for (const file of ['SKILL.md', 'distribution.yaml']) {
        fs.copyFileSync(path.join(root, skill.path, file), path.join(target, file));
      }
    }
    const execute = () => spawnSync(process.execPath, [
      path.join(root, 'scripts/ci/gen-skill-usage.js'), '--root', directory, '--write',
    ], { encoding: 'utf8' });
    const first = execute();
    assert.strictEqual(first.status, 0, first.stderr);
    const output = path.join(directory, 'skills/flow-guide/references/codex-usage-catalog.json');
    const bytes = fs.readFileSync(output);
    assert.deepStrictEqual(JSON.parse(bytes).entries.map((entry) => entry.name).sort(), publicNames);
    assert.strictEqual(execute().status, 0);
    assert.deepStrictEqual(fs.readFileSync(output), bytes);
    fs.unlinkSync(path.join(directory, 'manifests/marketplace-selection.json'));
    const failed = execute();
    assert.notStrictEqual(failed.status, 0);
    assert.match(failed.stderr, /selection/i);
    assert.deepStrictEqual(fs.readFileSync(output), bytes);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

run('marketplace-selection');
