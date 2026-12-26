'use strict';

// Cursor projection contract tests (OpenSpec tasks 4.1-4.5).  These tests use
// a tiny canonical fixture so they exercise the generator/validator boundary
// without relying on a Cursor installation or on the repository's large
// canonical skill tree.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const {
  compileCursorPackage,
  fingerprintDir,
  fingerprintPath,
  cursorSkillProjection,
} = require('../scripts/lib/cursor-plugin-package');
const { validateCursorPackage } = require('../scripts/lib/cursor-package-validator');
const { assertPhysicalPackageRoot } = require('../scripts/lib/physical-package-root');
const { writeCursorPackage } = require('./_lib/on-demand-packages-fixture');

const tmpDir = (prefix = 'dhpk-cursor-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rm = (...dirs) => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
const write = (file, content, mode) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
};
const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const readJson = (...parts) => JSON.parse(read(...parts));
const exists = (...parts) => fs.existsSync(path.join(...parts));
const lines = (...parts) => parts.join('\n');
const skillDoc = (name, description, title) => lines('---', `name: ${name}`, `description: '${description}'`, '---', `# ${title}`, '');

// Scoped test with `count` temporary directories.
const tt = (name, count, fn) => test(name, () => {
  const dirs = Array.from({ length: count }, () => tmpDir());
  try { fn(...dirs); } finally { rm(...dirs); }
});
// Scoped test with the canonical fixture root plus one output directory.
const fx = (name, fn) => test(name, () => {
  const root = makeFixture();
  const out = tmpDir();
  try { fn(root, out); } finally { rm(root, out); }
});

function makeFixture() {
  const root = tmpDir('dhpk-cursor-source-');
  write(path.join(root, 'skills', 'dhpk-portable', 'SKILL.md'), lines(
    '---', 'name: dhpk-portable', "description: 'Portable skill: use for fixture checks.'", 'disable-model-invocation: true',
    'metadata:', '  dhpk-invocation-class: explicit-only', '---', '# Portable fixture', '',
  ));
  write(path.join(root, 'skills', 'dhpk-portable', 'agents', 'openai.yaml'), 'interface:\n  display_name: secret policy\n');
  write(path.join(root, 'skills', 'dhpk-invalid', 'SKILL.md'), '---\nname: wrong\n---\ninvalid sibling\n');
  write(path.join(root, 'skills', 'dhpk-runtime', 'SKILL.md'), skillDoc('dhpk-runtime', 'Runtime support fixture.', 'Runtime'));
  write(path.join(root, 'rules', 'tool-routing.md'), '# Tool routing\nUse const when values do not change.\n');
  write(path.join(root, 'agents', 'reviewer.md'), lines(
    '---', 'name: reviewer', "description: 'Review fixture changes.'", 'tools: Read, Bash', 'model: sonnet', '---', '# Reviewer', '',
  ));
  write(path.join(root, 'agents', 'INDEX.md'), '# navigation\n');
  write(path.join(root, 'commands', 'review.md'), lines(
    '---', "description: 'Review the fixture.'", 'disable-model-invocation: true', '---', '# Review command', '',
  ));
  write(path.join(root, 'commands', 'INDEX.md'), '# navigation\n');
  write(path.join(root, 'hooks', 'hooks.json'), JSON.stringify({ hooks: {
    PreToolUse: [{ hooks: [{ type: 'command', command: 'bash', args: ['${CLAUDE_PLUGIN_ROOT}/scripts/unsafe.sh'] }] }],
  } }, null, 2) + '\n');
  write(path.join(root, 'scripts', 'unsafe.sh'), '#!/bin/sh\nexit 0\n', 0o755);
  return root;
}

function fixtureInventory() {
  return {
    skills: [
      { id: 'portable', name: 'dhpk-portable', path: 'skills/dhpk-portable', lifecycle: 'promoted', surfaces: ['cursor-plugin'] },
      { id: 'invalid', name: 'dhpk-invalid', path: 'skills/dhpk-invalid', lifecycle: 'promoted', surfaces: ['cursor-plugin'] },
      { id: 'runtime', name: 'dhpk-runtime', path: 'skills/dhpk-runtime', lifecycle: 'optional', surfaces: ['cursor-plugin'] },
      { id: 'codex-only', name: 'dhpk-codex-only', path: 'skills/dhpk-codex-only', lifecycle: 'promoted', surfaces: ['codex-native'] },
    ],
    surface_membership: { 'cursor-plugin': ['portable', 'invalid'] },
    platform_matrix: {
      schema: 'dhpk.platform-capability-matrix.v1',
      entries: [{
        id: 'dhpk.platform.cursor-plugin.skills',
        public_name: 'cursor-plugin-portable-skills',
        surface: 'cursor-plugin',
        source_paths: ['skills/'],
        destination: 'plugins/dhpk-cursor/skills/',
        transform: 'agent-skills-frontmatter',
        fallback: 'agent-plugin',
        projection_mode: 'overlay',
        evidence: 'NOT_RUN',
      }],
    },
  };
}

const ownerEntry = {
  id: 'dhpk.platform.agent-plugin.skills',
  public_name: 'agent-plugin-portable-skills',
  surface: 'agent-plugin',
  source_paths: ['skills/'],
  destination: 'plugins/dhpk-agent/skills/',
  transform: 'agent-skills-frontmatter',
  fallback: 'codex-sync',
  projection_mode: 'owner',
  evidence: 'NOT_RUN',
};
const sharedEntry = (id, stableIds) => ({
  id,
  public_name: 'cursor-plugin-portable-skills',
  surface: 'cursor-plugin',
  source_paths: ['skills/'],
  destination: 'plugins/dhpk-agent/skills/',
  transform: 'shared-agent-plugin-skills',
  fallback: 'agent-plugin',
  projection_mode: 'shared',
  shared_surface: 'agent-plugin',
  ...(stableIds ? { stable_ids: stableIds } : {}),
  evidence: 'NOT_RUN',
});
const overlayEntry = (sourcePath, stableIds, overrides = {}) => ({
  id: 'dhpk.platform.cursor-plugin.overlay',
  public_name: 'cursor-plugin-environment-overlay',
  surface: 'cursor-plugin',
  source_paths: [sourcePath],
  destination: 'plugins/dhpk-cursor/skills/',
  transform: 'cursor-native-adaptation',
  fallback: 'SKIP_INCOMPATIBLE',
  projection_mode: 'overlay',
  stable_ids: stableIds,
  evidence: 'NOT_RUN',
  ...overrides,
});

test('path-only Cursor shared rows consume the compiler-bound public selection', () => {
  const inventory = fixtureInventory();
  inventory.skills.push(
    { id: 'shared-selected', name: 'shared-selected', path: 'skills/shared-selected', lifecycle: 'promoted', surfaces: ['agent-plugin'] },
    { id: 'shared-unselected', name: 'shared-unselected', path: 'skills/shared-unselected', lifecycle: 'promoted', surfaces: ['agent-plugin'] },
  );
  inventory.surface_membership['agent-plugin'] = ['shared-selected', 'shared-unselected'];
  inventory.platform_matrix.entries = [{
    id: 'cursor-shared-path-only',
    surface: 'cursor-plugin',
    source_paths: ['skills/'],
    destination: 'plugins/dhpk-agent/skills/',
    projection_mode: 'shared',
    shared_surface: 'agent-plugin',
  }];
  const projection = cursorSkillProjection(inventory, ['shared-selected']);
  assert.deepStrictEqual(projection.sharedSkills.map((skill) => skill.id), ['shared-selected']);
});

test('Cursor projects declared runtime support as local overlay even when the selected profile is narrower', () => {
  const inventory = fixtureInventory();
  inventory.surface_membership['cursor-plugin'].push('runtime');
  inventory.internal_runtime_skills = { 'cursor-plugin': ['runtime'] };
  const projection = cursorSkillProjection(inventory, ['portable']);
  assert.deepStrictEqual(projection.sharedSkills.map((skill) => skill.id), []);
  assert.deepStrictEqual(projection.overlaySkills.map((skill) => skill.id), ['portable', 'runtime']);
});

fx('Cursor permits only inventory-attested runtime support to overlap its shared physical skill source', (root, out) => {
  const inventory = {
    skills: [{
      id: 'runtime', name: 'dhpk-runtime', path: 'skills/dhpk-runtime', lifecycle: 'optional', invokable: false,
      surfaces: ['agent-plugin', 'cursor-plugin'],
    }],
    surface_membership: { 'agent-plugin': ['runtime'], 'cursor-plugin': ['runtime'] },
    internal_runtime_skills: { 'cursor-plugin': ['runtime'] },
    platform_matrix: {
      schema: 'dhpk.platform-capability-matrix.v1',
      entries: [{
        ...sharedEntry('dhpk.platform.cursor-plugin.shared-runtime', ['runtime']),
        public_name: 'cursor-plugin-shared-runtime',
      }],
    },
  };
  const result = writeCursorPackage({ inventory, root, outDir: out });
  assert.deepStrictEqual(result.provenance.runtimeSupportStableIds, ['runtime']);
  assert.deepStrictEqual(validateCursorPackage({ packageRoot: out, inventory }).errors, []);
  assert.ok(validateCursorPackage({ packageRoot: out }).errors.some((error) => /repeats shared skill IDs/i.test(error)));
});

fx('Cursor compiler freezes shared/overlay intent before materialization', (root, out) => {
  const inventory = fixtureInventory();
  inventory.skills.push({ id: 'shared', name: 'dhpk-shared', path: 'skills/dhpk-portable', lifecycle: 'promoted', surfaces: ['agent-plugin'] });
  inventory.surface_membership['agent-plugin'] = ['shared'];
  inventory.platform_matrix.entries = [
    sharedEntry('dhpk.platform.cursor-plugin.shared-skills', ['shared']),
    overlayEntry('skills/dhpk-portable', ['portable']),
  ];

  const compiled = compileCursorPackage({ inventory, root, outDir: out, version: '1.2.3', sourceCommit: 'abc123' });
  assert.deepStrictEqual(compiled.sharedSkillIds, ['shared']);
  assert.deepStrictEqual(compiled.selectedSkillIds, ['portable']);
  assert.strictEqual(compiled.plan.surface, 'cursor-plugin');
  assert.ok(Object.isFrozen(compiled.plan));
  assert.ok(compiled.plan.entries.some((entry) => entry.destination === 'skills/dhpk-portable/SKILL.md'));
  assert.deepStrictEqual(fs.readdirSync(out), []);
});

test('Cursor compiler is read-only until the artifact store materializes the plan', () => {
  const root = makeFixture();
  const out = tmpDir();
  const originalWriteFileSync = fs.writeFileSync;
  let writes = 0;
  fs.writeFileSync = (...args) => {
    writes += 1;
    throw new Error(`compiler attempted a direct write: ${args[0]}`);
  };
  try {
    compileCursorPackage({ inventory: fixtureInventory(), root, outDir: out });
    assert.strictEqual(writes, 0);
    assert.deepStrictEqual(fs.readdirSync(out), []);
  } finally {
    fs.writeFileSync = originalWriteFileSync;
    rm(root, out);
  }
});

fx('materializes selected Cursor skills and native components as physical files', (root, out) => {
  const result = writeCursorPackage({ inventory: fixtureInventory(), root, outDir: out, version: '1.2.3', sourceCommit: 'abc123' });
  assert.deepStrictEqual(result.skillIds, ['portable']);
  assert.ok(exists(out, 'skills', 'dhpk-portable', 'SKILL.md'));
  assert.ok(!exists(out, 'skills', 'dhpk-portable', 'agents', 'openai.yaml'));
  assert.ok(exists(out, 'rules', 'tool-routing.mdc'));
  assert.ok(!exists(out, 'rules', 'tool-routing.md'));
  assert.ok(exists(out, 'agents', 'reviewer.md'));
  assert.ok(exists(out, 'commands', 'review.md'));
  assert.ok(exists(out, '.cursor-plugin', 'plugin.json'));
  assert.ok(exists(out, '.cursor-plugin', 'marketplace.json'));
  assert.deepStrictEqual(validateCursorPackage({ packageRoot: out }).errors, []);
  assert.strictEqual(result.provenance.schema, 'dhpk.platform-provenance.v1');
  assert.strictEqual(result.provenance.owner, 'plugins/dhpk-cursor');
  assert.deepStrictEqual(result.provenance.fingerprints, result.fingerprints);
  assert.ok(result.provenance.inventoryDigest);
  assert.ok(result.provenance.transformations.some((t) => /frontmatter/.test(t.transform)));
});

fx('Cursor frontmatter adaptation keeps identity while removing client-only policy', (root, out) => {
  writeCursorPackage({ inventory: fixtureInventory(), root, outDir: out });
  const skill = read(out, 'skills', 'dhpk-portable', 'SKILL.md');
  const agent = read(out, 'agents', 'reviewer.md');
  const command = read(out, 'commands', 'review.md');
  assert.match(skill, /^name: dhpk-portable$/m);
  assert.doesNotMatch(skill, /disable-model-invocation|dhpk-invocation-class/);
  assert.match(agent, /^name: reviewer$/m);
  assert.match(agent, /^model: ["']?cursor-grok-4\.6-high["']?$/m);
  assert.match(agent, /^readonly: true$/m);
  assert.doesNotMatch(agent, /^tools:/m);
  assert.match(command, /^name: review$/m);
  assert.doesNotMatch(command, /disable-model-invocation/);
});

fx('invalid sibling skill is reported and skipped without disabling valid siblings', (root, out) => {
  const result = writeCursorPackage({ inventory: fixtureInventory(), root, outDir: out });
  assert.deepStrictEqual(result.skillNames, ['dhpk-portable']);
  assert.ok(result.skippedSkills.some((s) => /invalid/.test(s.id)));
  const validation = validateCursorPackage(out);
  assert.strictEqual(validation.ok, true, validation.errors.join('\n'));
});

fx('matrix source_id selection narrows the Cursor skill set even without surface membership', (root, out) => {
  const inventory = fixtureInventory();
  delete inventory.surface_membership;
  inventory.skills.forEach((skill) => { skill.surfaces = ['claude-core']; });
  inventory.platform_matrix.entries = [{
    id: 'dhpk.platform.cursor-plugin.skill-one',
    public_name: 'cursor-plugin-skill',
    surface: 'cursor-plugin',
    source_id: 'portable',
    source_paths: ['skills/dhpk-portable'],
    destination: 'plugins/dhpk-cursor/skills/',
    transform: 'agent-skills-frontmatter',
    fallback: 'agent-plugin',
    evidence: 'NOT_RUN',
  }];
  assert.deepStrictEqual(writeCursorPackage({ inventory, root, outDir: out }).skillIds, ['portable']);
});

tt('shared Cursor portable skills record Agent Plugin ownership without a duplicate skills directory', 2, (root, out) => {
  write(path.join(root, 'skills', 'dhpk-shared', 'SKILL.md'), skillDoc('dhpk-shared', 'Shared portable fixture.', 'Shared fixture'));
  const inventory = {
    skills: [{ id: 'shared', name: 'dhpk-shared', path: 'skills/dhpk-shared', lifecycle: 'promoted', surfaces: ['agent-plugin'] }],
    surface_membership: { 'agent-plugin': ['shared'] },
    platform_matrix: {
      schema: 'dhpk.platform-capability-matrix.v1',
      entries: [ownerEntry, sharedEntry('dhpk.platform.cursor-plugin.skills')],
    },
  };
  const result = writeCursorPackage({ inventory, root, outDir: out, version: '1.2.3', sourceCommit: 'a'.repeat(40) });

  assert.deepStrictEqual(result.skillIds, []);
  assert.strictEqual(result.provenance.skillProjectionMode, 'shared');
  assert.strictEqual(result.provenance.sharedSkillSurface, 'agent-plugin');
  assert.strictEqual(result.provenance.sharedSkillSource, 'plugins/dhpk-agent/skills/');
  assert.deepStrictEqual(result.provenance.sharedSkillIds, ['shared']);
  assert.deepStrictEqual(result.provenance.sharedSkillNames, ['dhpk-shared']);
  assert.ok(!exists(out, 'skills'));
  assert.strictEqual(readJson(out, '.cursor-plugin', 'plugin.json').skills, undefined);
  assert.ok(result.provenance.transformations.some((entry) => (
    entry.source === 'plugins/dhpk-agent/skills/'
    && entry.destination === null
    && entry.transform === 'shared-surface:agent-plugin'
    && entry.stableIds.join(',') === 'shared'
  )));
  const validation = validateCursorPackage({ packageRoot: out });
  assert.strictEqual(validation.ok, true, validation.errors.join('\n'));
});

fx('explicit Cursor overlay remains materialized alongside shared Agent Plugin skills', (root, out) => {
  write(path.join(root, 'skills', 'dhpk-overlay', 'SKILL.md'), skillDoc('dhpk-overlay', 'Environment overlay fixture.', 'Overlay fixture'));
  const inventory = fixtureInventory();
  inventory.skills = [
    { id: 'shared', name: 'dhpk-shared', path: 'skills/dhpk-portable', lifecycle: 'promoted', surfaces: ['agent-plugin'] },
    { id: 'overlay', name: 'dhpk-overlay', path: 'skills/dhpk-overlay', lifecycle: 'promoted', surfaces: ['cursor-plugin'] },
  ];
  inventory.surface_membership = { 'agent-plugin': ['shared'] };
  inventory.platform_matrix.entries = [
    ownerEntry,
    sharedEntry('dhpk.platform.cursor-plugin.shared-skills', ['shared']),
    overlayEntry('skills/dhpk-overlay', ['overlay']),
  ];
  const result = writeCursorPackage({ inventory, root, outDir: out });

  assert.deepStrictEqual(result.skillIds, ['overlay']);
  assert.deepStrictEqual(result.provenance.sharedSkillIds, ['shared']);
  assert.strictEqual(result.provenance.sharedSkillSurface, 'agent-plugin');
  assert.strictEqual(result.provenance.sharedSkillSource, 'plugins/dhpk-agent/skills/');
  assert.strictEqual(result.provenance.skillProjectionMode, 'overlay');
  assert.ok(exists(out, 'skills', 'dhpk-overlay', 'SKILL.md'));
  assert.ok(!exists(out, 'skills', 'dhpk-shared'));
  assert.deepStrictEqual(validateCursorPackage({ packageRoot: out }).errors, []);
});

fx('deprecated explicit Cursor overlay remains materialized as a characterized exception', (root, out) => {
  write(path.join(root, 'skills', 'dhpk-deprecated-overlay', 'SKILL.md'), skillDoc('dhpk-deprecated-overlay', 'Deprecated overlay fixture.', 'Deprecated overlay fixture'));
  const inventory = fixtureInventory();
  inventory.skills = [{
    id: 'deprecated-overlay', name: 'dhpk-deprecated-overlay', path: 'skills/dhpk-deprecated-overlay',
    lifecycle: 'deprecated', surfaces: ['cursor-plugin'],
  }];
  inventory.surface_membership = { 'cursor-plugin': [] };
  inventory.platform_matrix.entries = [overlayEntry('skills/dhpk-deprecated-overlay', ['deprecated-overlay'], {
    id: 'dhpk.platform.cursor-plugin.deprecated-overlay',
    public_name: 'cursor-plugin-deprecated-overlay',
  })];
  const result = writeCursorPackage({ inventory, root, outDir: out });
  assert.deepStrictEqual(result.skillIds, ['deprecated-overlay']);
  assert.ok(exists(out, 'skills', 'dhpk-deprecated-overlay', 'SKILL.md'));
});

fx('manifest paths, marketplace source, hooks, and variables stay package-contained', (root, out) => {
  writeCursorPackage({ inventory: fixtureInventory(), root, outDir: out });
  const manifest = readJson(out, '.cursor-plugin', 'plugin.json');
  assert.strictEqual(manifest.skills, './skills/');
  assert.strictEqual(manifest.rules, './rules/');
  assert.strictEqual(manifest.agents, './agents/');
  assert.strictEqual(manifest.commands, './commands/');
  assert.strictEqual(manifest.hooks, './hooks/hooks.json');
  assert.deepStrictEqual(manifest.variables, { type: 'object', properties: {} });
  assert.strictEqual(readJson(out, '.cursor-plugin', 'marketplace.json').plugins[0].source, '.');
  assert.strictEqual(validateCursorPackage({ packageRoot: out }).ok, true);

  manifest.hooks = '../../outside/hooks.json';
  fs.writeFileSync(path.join(out, '.cursor-plugin', 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n');
  const invalid = validateCursorPackage({ packageRoot: out });
  assert.strictEqual(invalid.ok, false);
  assert.ok(invalid.errors.some((e) => /hooks.*(?:escape|package-relative)/i.test(e)), invalid.errors.join('\n'));
});

fx('validator blocks literal credentials and escaping hook commands', (root, out) => {
  writeCursorPackage({ inventory: fixtureInventory(), root, outDir: out });
  const manifestPath = path.join(out, '.cursor-plugin', 'plugin.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.variables = { type: 'object', properties: { API_TOKEN: { type: 'string', default: 'ghp_123456789012345678901234567890' } } };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  const secret = validateCursorPackage({ packageRoot: out });
  assert.strictEqual(secret.ok, false);
  assert.ok(secret.errors.some((e) => /secret|credential|token/i.test(e)));

  manifest.variables = { type: 'object', properties: {} };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(out, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { sessionStart: [{ command: '../../outside.sh' }] } }, null, 2) + '\n');
  const escapingHook = validateCursorPackage({ packageRoot: out });
  assert.strictEqual(escapingHook.ok, false);
  assert.ok(escapingHook.errors.some((e) => /hook.*relative|escape/i.test(e)));
});

tt('Cursor rejects executable configuration that is not closed and safe', 2, (root, out) => {
  write(path.join(root, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { sessionStart: [{ command: './scripts/run.sh; touch /tmp/pwned', unknown: true }] } }));
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  writeCursorPackage({ inventory: { skills: [] }, root, outDir: out, version: '1.0.0' });
  assert.deepStrictEqual(readJson(out, 'hooks', 'hooks.json').hooks, {});
  write(path.join(out, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { sessionStart: [{ command: './hooks/commands/run.sh;touch' }] } }));
  write(path.join(out, 'hooks', 'commands', 'run.sh;touch'), '#!/bin/sh\nexit 0\n', 0o755);
  const unsafe = validateCursorPackage({ packageRoot: out, expectedManifestName: 'dhpk-cursor' });
  assert.ok(unsafe.errors.some((error) => /unsafe executable|contained|hook/i.test(error)));

  const manifest = { name: 'dhpk-cursor', version: '1.0.0', description: 'bad', mcpServers: { server: { type: 'stdio', command: 'sh' } }, variables: { type: 'object', properties: {} } };
  write(path.join(out, '.cursor-plugin', 'plugin.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(out, '.cursor-plugin', 'marketplace.json'), JSON.stringify({ name: 'test', owner: { name: 'test' }, plugins: [{ name: 'dhpk-cursor', source: '.' }] }));
  const rejected = validateCursorPackage({ packageRoot: out, expectedManifestName: 'dhpk-cursor' });
  assert.ok(rejected.errors.some((error) => /mcpServers|mcp\.json|unknown field/i.test(error)));
});

tt('Cursor variable URL credentials and output overlap fail closed', 2, (root, out) => {
  const variables = { type: 'object', properties: { endpoint: { type: 'string', default: 'https://user:pass@example.test' } } };
  assert.throws(
    () => writeCursorPackage({ inventory: { skills: [] }, root, outDir: out, variables }),
    /must not contain URL credentials/i,
  );
  assert.throws(
    () => writeCursorPackage({ inventory: { skills: [] }, root, outDir: root }),
    /output must not be the canonical root or its ancestor/i,
  );
  assert.ok(fs.existsSync(root));
});

test('generation is byte-stable', () => {
  const root = makeFixture();
  const outA = tmpDir();
  const outB = tmpDir();
  try {
    const args = { inventory: fixtureInventory(), root, version: '1.2.3', sourceCommit: 'abc123' };
    writeCursorPackage({ ...args, outDir: outA });
    writeCursorPackage({ ...args, outDir: outB });
    assert.strictEqual(fingerprintDir(outA), fingerprintDir(outB));
  } finally {
    rm(root, outA, outB);
  }
});

tt('fingerprint traversal rejects excessive directory depth before unbounded recursion', 1, (root) => {
  let current = root;
  for (let depth = 0; depth < 4; depth += 1) {
    current = path.join(current, `level-${depth}`);
    fs.mkdirSync(current);
  }
  fs.writeFileSync(path.join(current, 'SKILL.md'), 'bounded\n');
  assert.throws(() => fingerprintPath(root, { maxDepth: 2 }), /maximum directory depth/i);
  assert.throws(() => fingerprintPath(root, { maxBytes: 1 }), /byte budget/i);
});

tt('Cursor projection uses one byte budget across selected skills and generated documents', 2, (root, out) => {
  const body = 'x'.repeat(180);
  const skills = [];
  const stableIds = [];
  for (const [id, name] of [['one', 'dhpk-one'], ['two', 'dhpk-two']]) {
    write(path.join(root, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: fixture\n---\n${body}\n`);
    skills.push({ id, name, path: `skills/${name}`, lifecycle: 'promoted', surfaces: ['cursor-plugin'] });
    stableIds.push(id);
  }
  const inventory = {
    skills,
    platform_matrix: { entries: [{ surface: 'cursor-plugin', source_paths: ['skills/'], stable_ids: stableIds, projection_mode: 'overlay' }] },
  };
  assert.throws(
    () => compileCursorPackage({ inventory, root, outDir: out, traversalOptions: { maxBytes: 900 } }),
    /byte budget/i,
  );
});

tt('Cursor fingerprinting rejects symlink entries before following external targets', 2, (root, outside) => {
  fs.writeFileSync(path.join(outside, 'secret.md'), 'outside\n');
  fs.symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'secret.md'));
  assert.throws(() => fingerprintPath(root), /symlink/i);
});

test('physical package staging rejects generated-bytecode symlinks that fingerprints ignore', () => {
  if (process.platform === 'win32') return;
  const root = tmpDir();
  try {
    fs.symlinkSync('/etc/hostname', path.join(root, 'leak.pyc'));
    assert.throws(() => assertPhysicalPackageRoot(root), /symlink/i);
    fs.rmSync(path.join(root, 'leak.pyc'));
    fs.mkdirSync(path.join(root, '__pycache__'));
    fs.symlinkSync('/etc/hostname', path.join(root, '__pycache__', 'leak.pyc'));
    assert.throws(() => assertPhysicalPackageRoot(root), /symlink/i);
  } finally {
    rm(root);
  }
});

test('Cursor validator rejects symlinked package roots and ancestors before reading the package', () => {
  const realParent = tmpDir();
  const packageRoot = path.join(realParent, 'package');
  fs.mkdirSync(packageRoot);
  const linkParent = path.join(tmpDir(), 'linked-parent');
  const linkedRoot = path.join(linkParent, 'package');
  const rootLink = path.join(tmpDir(), 'root-link');
  try {
    fs.symlinkSync(realParent, linkParent, 'dir');
    fs.symlinkSync(packageRoot, rootLink, 'dir');
    for (const candidate of [linkedRoot, rootLink]) {
      const result = validateCursorPackage({ packageRoot: candidate });
      assert.strictEqual(result.ok, false);
      assert.match(result.errors.join('\n'), /symlinked Cursor package root ancestor|physical Cursor package root/i);
    }
  } finally {
    rm(realParent, path.dirname(linkParent), path.dirname(rootLink));
  }
});

fx('Cursor rules take alwaysApply and description from the shared activation map', (root, out) => {
  write(path.join(root, 'rules', 'execution-policy-kernel.md'), '# Kernel heading\n\nBody.\n');
  write(path.join(root, 'rules', 'execution-policy.md'), '---\nalwaysApply: true\n---\n# Policy heading\n');
  writeCursorPackage({ inventory: fixtureInventory(), root, outDir: out });
  const kernel = read(out, 'rules', 'execution-policy-kernel.mdc');
  assert.match(kernel, /^alwaysApply: true$/m);
  assert.match(kernel, /^description: ["']?Always-visible execution policy kernel["']?$/m);
  const policy = read(out, 'rules', 'execution-policy.mdc');
  assert.match(policy, /^alwaysApply: false$/m);
  assert.match(policy, /^description: ["']?Execution policy single source of truth["']?$/m);
  assert.match(read(out, 'rules', 'tool-routing.mdc'), /^alwaysApply: false$/m);
});

fx('Cursor generation fails naming an unmapped rule path', (root, out) => {
  write(path.join(root, 'rules', 'unmapped-rule.md'), '# Unmapped\n');
  assert.throws(
    () => writeCursorPackage({ inventory: fixtureInventory(), root, outDir: out }),
    /rules\/unmapped-rule\.md/,
  );
});

tt('generated Cursor hooks.json declares version 1, even when empty, and the verifier rejects it missing', 2, (root, out) => {
  writeCursorPackage({ inventory: { skills: [] }, root, outDir: out, version: '1.0.0' });
  const hooksPath = path.join(out, 'hooks', 'hooks.json');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(hooksPath, 'utf8')), { version: 1, hooks: {} });
  for (const bad of [{ hooks: {} }, { version: 0, hooks: {} }, { version: '1', hooks: {} }, { version: 1.5, hooks: {} }]) {
    fs.writeFileSync(hooksPath, JSON.stringify(bad));
    const result = validateCursorPackage({ packageRoot: out, expectedManifestName: 'dhpk-cursor' });
    assert.ok(result.errors.some((error) => /hooks\/hooks\.json.*version/i.test(error)), JSON.stringify(bad) + ' => ' + result.errors.join('\n'));
  }
});

run('gen-cursor-plugin-package');
