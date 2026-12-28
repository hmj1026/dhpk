'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const { makeTempDir } = require('./_lib/temp-dir');
const { collectFileMapClosure, codeOnly } = require('../scripts/lib/installer-modules');

// --- modules ---

// Coverage for scripts/hooks/_lib/modules.sh: active_modules_list().

const ROOT = path.join(__dirname, '..');
const LIB = path.join(ROOT, 'scripts', 'hooks', '_lib', 'modules.sh');

function sh(cmd, extraEnv) {
  const env = { ...process.env, ...extraEnv };
  delete env.DHPK_ACTIVE_MODULES;
  delete env.CLAUDE_PLUGIN_OPTION_MODULES;
  Object.assign(env, extraEnv || {});
  return spawnSync('bash', ['-c', `source "${LIB}"; ${cmd}`], { encoding: 'utf8', timeout: 10000, env });
}

test('DHPK_ACTIVE_MODULES lists modules one per line', () => {
  const res = sh('active_modules_list', {
    DHPK_ACTIVE_MODULES: 'php,laravel',
    CLAUDE_PLUGIN_OPTION_MODULES: 'fallback',
  });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(res.stdout.trim().split('\n'), ['php', 'laravel']);
});

test('falls back to CLAUDE_PLUGIN_OPTION_MODULES when DHPK_ACTIVE_MODULES unset', () => {
  const res = sh('active_modules_list', { CLAUDE_PLUGIN_OPTION_MODULES: 'nextjs' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'nextjs');
});

test('trims whitespace and dedupes preserving first-seen order', () => {
  const res = sh('active_modules_list', { DHPK_ACTIVE_MODULES: ' php , php,react ,php ' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(res.stdout.trim().split('\n'), ['php', 'react']);
});

test('blank entries are skipped', () => {
  const res = sh('active_modules_list', { DHPK_ACTIVE_MODULES: 'php,,react,' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(res.stdout.trim().split('\n'), ['php', 'react']);
});

test('no modules set (edge case) prints nothing and returns success', () => {
  const res = sh('active_modules_list; echo "EXIT:$?"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'EXIT:0');
});

// --- module catalog ---

// manifests/module-catalog.json is the installer's SSOT for stacks/versions.
// Every module id it advertises must have a real modules/<id>/module.yaml,
// otherwise the installer offers a module that cannot be enabled.

const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'module-catalog.json'), 'utf8'));
const profiles = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'install-profiles.json'), 'utf8'));
const marketplaceSelection = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'marketplace-selection.json'), 'utf8'));
const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));

function catalogModuleIds() {
  const ids = new Set();
  const stacks = Array.isArray(catalog.stacks) ? catalog.stacks : Object.values(catalog.stacks || {});
  for (const st of stacks) {
    for (const v of st.versions || st.modules || []) {
      if (typeof v === 'string') ids.add(v);
      else if (v && v.module) ids.add(v.module);
      else if (v && v.id) ids.add(v.id);
    }
  }
  return [...ids];
}

function shippedModuleIds() {
  const modulesDir = path.join(ROOT, 'modules');
  return fs.readdirSync(modulesDir).filter((d) =>
    fs.existsSync(path.join(modulesDir, d, 'module.yaml'))
  );
}

const ids = catalogModuleIds();

test('catalog advertises at least one module', () => {
  assert.ok(ids.length > 0, 'no module ids parsed from catalog stacks');
});

test('every catalog module id has modules/<id>/module.yaml', () => {
  for (const id of ids) {
    const yaml = path.join(ROOT, 'modules', id, 'module.yaml');
    assert.ok(fs.existsSync(yaml), `catalog id '${id}' has no modules/${id}/module.yaml`);
  }
});

test('every shipped module is catalog-selectable', () => {
  const idSet = new Set(ids);
  for (const shippedId of shippedModuleIds()) {
    assert.ok(idSet.has(shippedId), `module '${shippedId}' has no selectable catalog entry`);
  }
});

test('active profiles select catalogued shipped modules and common owns marketplace skills', () => {
  const declaredProfiles = profiles.profiles;
  const catalogIds = new Set(ids);
  const shippedIds = new Set(shippedModuleIds());
  for (const [profileId, profile] of Object.entries(declaredProfiles)) {
    const selected = Array.isArray(profile.modules) ? profile.modules : [];
    const excluded = Object.keys(profile.excludes || {});
    const excludedIds = new Set(excluded);
    const overlap = selected.filter((id) => excludedIds.has(id));
    assert.deepStrictEqual(overlap, [], `${profileId} selects and excludes the same modules`);

    for (const id of [...selected, ...excluded]) {
      assert.ok(catalogIds.has(id), `${profileId} module '${id}' is missing from the module catalog`);
      assert.ok(shippedIds.has(id), `${profileId} module '${id}' has no shipped modules/${id}/module.yaml`);
    }
  }

  const common = declaredProfiles.common;
  assert.deepStrictEqual(common.modules, [], 'common selects no language/framework modules');
  const commonSkillIds = common.skillIds;
  const marketplaceCommonIds = marketplaceSelection.skills
    .filter((entry) => entry.selection === 'common' && entry.kind === 'entry')
    .map((entry) => entry.id);
  assert.ok(Array.isArray(commonSkillIds), 'common.skillIds must be an explicit list');
  assert.strictEqual(new Set(commonSkillIds).size, commonSkillIds.length, 'common.skillIds must be unique');
  assert.deepStrictEqual(commonSkillIds.slice().sort(), marketplaceCommonIds.slice().sort(),
    'common.skillIds must match marketplace common entry ownership');

  const inventorySkillIds = new Set(inventory.skills.map((entry) => entry.id));
  const commonSkillSet = new Set(commonSkillIds);
  for (const id of inventory.profile_policy.required_core_ids) {
    assert.ok(inventorySkillIds.has(id), `required core skill '${id}' must have an active inventory entry`);
    assert.ok(commonSkillSet.has(id), `common must include required core skill '${id}'`);
  }
});

test('library-author module exposes resolvable current family skill links', () => {
  const skillsRoot = path.join(ROOT, 'modules', 'library-author', 'skills');
  const skills = fs.readdirSync(skillsRoot).sort();
  assert.deepStrictEqual(skills, ['library-author', 'openspec-artifact-guard']);

  for (const skill of skills) {
    assert.strictEqual(fs.realpathSync(path.join(skillsRoot, skill)),
      fs.realpathSync(path.join(ROOT, 'skills', skill)), `${skill} must resolve to its canonical owner`);
    assert.ok(fs.existsSync(path.join(skillsRoot, skill, 'SKILL.md')),
      `${skill} must provide an invokable skill entrypoint`);
  }
});

// --- installer modules ---

// scripts/lib/installer-modules.js resolves the static require() closure of a
// packaged runtime from its file map, and strips comments and strings for scans.

function fileMap(files) {
  return new Map(Object.entries(files).map(([id, content]) => [id, { content: Buffer.from(content) }]));
}

for (const [name, source, message] of [
  ['an external package', "require('left-pad');\n", /left-pad.*only relative modules and node: built-ins/],
  ['a computed require', "const name = './x';\nrequire(name);\n", /not a string literal/],
  ['require.resolve', "require.resolve('./x');\n", /not a string literal|does not resolve/],
  ['a dynamic import', "import('./x.js');\n", /dynamic import/],
  ['a missing relative module', "require('./missing');\n", /missing.*does not resolve/],
  ['a module outside the package', "require('../../x');\n", /does not resolve inside the package/],
]) {
  test(`testClosure_${name.replace(/\W+/g, '')}_failsLoudly`, () => {
    const files = fileMap({ 'scripts/entry.js': `'use strict';\n${source}` });
    assert.throws(() => collectFileMapClosure(files, 'scripts/entry.js'), message);
  });
}

test('testClosure_resolvesRelativeSpecifiersDirectoriesJsonAndCycles', () => {
  const files = fileMap({
    'scripts/entry.js': "'use strict';\nrequire('node:fs');\nrequire('./lib/a');\nrequire('./lib/data.json');\nrequire('./lib');\n",
    'scripts/lib/a.js': "'use strict';\nrequire('./b');\n",
    'scripts/lib/b.js': "'use strict';\nrequire('./a');\n",
    'scripts/lib/data.json': '{"value": 42}\n',
    'scripts/lib/index.js': "'use strict';\n",
  });
  assert.deepStrictEqual(collectFileMapClosure(files, ['scripts/entry.js']),
    ['scripts/entry.js', 'scripts/lib/a.js', 'scripts/lib/b.js', 'scripts/lib/data.json', 'scripts/lib/index.js']);
});

test('testClosure_ignoresRequireTextInCommentsAndStrings', () => {
  const files = fileMap({
    'scripts/entry.js': "'use strict';\n// require('left-pad') in a comment\n/* require(name) */\nconst text = \"require('left-pad')\";\nvoid text;\n",
  });
  assert.deepStrictEqual(collectFileMapClosure(files, 'scripts/entry.js'), ['scripts/entry.js']);
});

test('testClosure_allowsANonLiteralRequireOnlyInANamedModule', () => {
  const files = fileMap({ 'scripts/entry.js': "const name = './x';\nrequire(name);\n" });
  assert.deepStrictEqual(collectFileMapClosure(files, 'scripts/entry.js', { allowNonLiteral: new Set(['scripts/entry.js']) }), ['scripts/entry.js']);
});

test('testCodeOnly_blanksCommentsAndStringBodiesAndKeepsOffsets', () => {
  const source = "a('x'); // y\n/* z\n */ `t` \"u\"";
  const stripped = codeOnly(source);
  assert.strictEqual(stripped.length, source.length);
  assert.strictEqual(stripped, "a(' ');     \n    \n        \" \"");
});

// --- asset inventory ---

const { collectInventory, listAgentFiles, relativePosix, walkFiles } =
  require(path.join(ROOT, 'scripts', 'lib', 'asset-inventory'));

function fixture() {
  const root = makeTempDir('dhpk-asset-inventory-');
  const dirs = [
    'agents', 'modules/demo/agents', 'skills/base', 'modules/demo/skills/extra',
    'commands', 'skills/dhpk-codex-sample', 'skills/dhpk-change-review', 'hooks', 'manifests', 'scripts/hooks/_lib', 'scripts/ci', 'scripts/lib',
  ];
  for (const dir of dirs) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'root.md'), '# root');
  fs.writeFileSync(path.join(root, 'agents', 'INDEX.md'), '# index');
  fs.writeFileSync(path.join(root, 'modules/demo/agents', 'module.md'), '# module');
  fs.writeFileSync(path.join(root, 'modules/demo/skills/extra', 'SKILL.md'), '# extra');
  // This grant intentionally lives outside a codex-prefixed directory. A
  // frontmatter-aware scanner must count it; a path-prefix scanner must not.
  fs.writeFileSync(path.join(root, 'skills/base', 'SKILL.md'), [
    '---',
    "allowed-tools: 'mcp__codex__codex'",
    '---',
    '# base',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'commands', 'do.md'), '# do');
  fs.writeFileSync(path.join(root, 'commands', 'INDEX.md'), '# index');
  fs.writeFileSync(path.join(root, 'skills/dhpk-codex-sample', 'SKILL.md'), 'mcp__codex__review');
  fs.writeFileSync(path.join(root, 'skills/dhpk-codex-sample', 'SKILL.md'), [
    '---',
    "allowed-tools: 'mcp__codex__codex-reply'",
    '---',
    '# codex',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'skills/dhpk-change-review', 'SKILL.md'), [
    '---',
    "description: 'prose-only fixture'",
    '---',
    'ordinary prose only',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'commands/codex-review.md'), [
    '---',
    "allowed-tools: 'mcp__codex__codex'",
    '---',
    '# codex',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'commands/review-spec.md'), [
    '---',
    'allowed-tools:',
    '  - Read',
    '  - mcp__codex__codex-reply',
    '---',
    '# review spec',
  ].join('\n'));
  fs.mkdirSync(path.join(root, 'modules/second'), { recursive: true });
  fs.writeFileSync(path.join(root, 'hooks/hooks.json'), JSON.stringify({ hooks: { A: [], B: [] } }));
  fs.writeFileSync(path.join(root, 'manifests/module-catalog.json'), JSON.stringify({ version: 7, stacks: [] }));
  fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude-plugin/plugin.json'), JSON.stringify({ version: '1.2.3', agents: ['agents/root.md'] }));
  return root;
}

test('inventory counts source trees and consumes the four SSOT manifests', () => {
  const root = fixture();
  const inventory = collectInventory(root);
  assert.deepStrictEqual(inventory.counts, {
    agentsTotal: 2,
    agentsRoot: 1,
    agentsModule: 1,
    skillsTotal: 4,
    skillsBase: 3,
    skillsModule: 1,
    commands: 3,
    mcpCodexCommands: 2,
    modules: 2,
    mcpCodexSkills: 2,
    codexCommands: 2,
    hookEvents: 2,
  });
  assert.strictEqual(inventory.sources.claudePlugin.version, '1.2.3');
  assert.strictEqual(inventory.sources.moduleCatalog.version, 7);
  assert.deepStrictEqual(inventory.sources.hooks.events, ['A', 'B']);
});

test('agent path inventory matches validator registration semantics', () => {
  const root = fixture();
  const files = listAgentFiles(root).map((fp) => relativePosix(root, fp));
  assert.deepStrictEqual(files, ['agents/root.md', 'modules/demo/agents/module.md']);
});

test('missing or malformed optional manifests degrade to empty facts', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'hooks/hooks.json'), '{broken');
  const inventory = collectInventory(root);
  assert.deepStrictEqual(inventory.sources.hooks.events, []);
});

test('inventory traversal rejects a directory symlink cycle', () => {
  const root = fixture();
  try {
    const agents = path.join(root, 'agents');
    fs.symlinkSync(agents, path.join(agents, 'loop'), 'dir');
    assert.throws(() => walkFiles(agents), /symlink cycle detected.*inventory/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('inventory traversal rejects a caller-supplied file-count budget before growing output', () => {
  const root = fixture();
  try {
    assert.throws(
      () => walkFiles(path.join(root, 'agents'), () => true, 0, { files: 0, maxFiles: 1 }),
      /maximum inventory file count/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('inventory traversal rejects a caller-supplied entry-count budget', () => {
  const root = fixture();
  try {
    assert.throws(
      () => walkFiles(path.join(root, 'agents'), () => false, 0, {
        files: 0,
        maxFiles: 20000,
        entries: 0,
        maxEntries: 1,
      }),
      /maximum inventory entry count/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('inventory traversal fails closed when the depth limit is exceeded', () => {
  const root = fixture();
  try {
    let current = path.join(root, 'agents');
    for (let depth = 0; depth < 66; depth += 1) {
      current = path.join(current, `level-${depth}`);
      fs.mkdirSync(current);
    }
    fs.writeFileSync(path.join(current, 'deep.md'), '# deep');
    assert.throws(
      () => walkFiles(path.join(root, 'agents'), () => true),
      /maximum inventory directory depth/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('module-selection');
