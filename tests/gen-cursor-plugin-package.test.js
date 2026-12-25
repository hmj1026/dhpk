'use strict';

// Cursor projection contract tests (OpenSpec tasks 4.1-4.5).  These tests use
// a tiny canonical fixture so they exercise the generator/validator boundary
// without relying on a Cursor installation or on the repository's large
// canonical skill tree.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { pollUntil, processGone, killRecorded } = require('./_lib/poll-until');
const { CHILD_LIFETIME_MS, runUntilKilled, callWithOuterLimit } = require('./_lib/run-until-killed');
// The code of a probed child that must be killed, and the line that records its pid for the cleanup.
const HANG_NODE = `setTimeout(() => {}, ${CHILD_LIFETIME_MS});`;
const recordPid = (file) => `require('node:fs').appendFileSync(${JSON.stringify(file)}, process.pid + '\\n');`;
const {
  compileCursorPackage,
  validateCursorPackage,
  runCursorConsumerProbe,
  assertPhysicalPackageRoot,
  fingerprintDir,
  fingerprintPath,
  networkSandboxProbe,
  cursorStreamFrame,
  parseCursorStreamOutput,
  cursorSkillProjection,
} = require('../scripts/lib/cursor-plugin-package');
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
const linuxOnly = (name, count, fn) => tt(name, count, (...dirs) => { if (process.platform === 'linux') fn(...dirs); });
const nodeProbeOptions = (out, code, options = {}, tail = []) => ({
  packageRoot: out, executable: process.execPath, args: ['-e', code, ...tail], ...options,
});
const nodeProbe = (...args) => runCursorConsumerProbe(nodeProbeOptions(...args));
// For a probed child that lives until it is killed: a probe without its limit
// fails at the outer one, and the cleanup of the case runs.
const hungNodeProbe = (...args) => callWithOuterLimit(require.resolve('../scripts/lib/cursor-plugin-package'),
  'runCursorConsumerProbe', [nodeProbeOptions(...args)]);
const streamProbe = (out, script, options) => nodeProbe(out, script, options, ['--', '--output-format', 'stream-json']);
const loginHome = (hostHome) => write(path.join(hostHome, '.config', 'cursor', 'auth.json'), '{"token":"fixture"}\n', 0o600);
function withEnv(key, value, fn) {
  const previous = process.env[key];
  process.env[key] = value;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}
const stream = (...frames) => frames.join('');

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

test('generation is byte-stable and consumer probe is unavailable without Cursor tooling', () => {
  const root = makeFixture();
  const outA = tmpDir();
  const outB = tmpDir();
  try {
    const args = { inventory: fixtureInventory(), root, version: '1.2.3', sourceCommit: 'abc123' };
    writeCursorPackage({ ...args, outDir: outA });
    writeCursorPackage({ ...args, outDir: outB });
    assert.strictEqual(fingerprintDir(outA), fingerprintDir(outB));
    const probe = runCursorConsumerProbe({ packageRoot: outA, pathValue: '/usr/bin:/bin' });
    assert.strictEqual(probe.status, 'UNAVAILABLE');
    assert.match(probe.reason, /Cursor/i);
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

tt('consumer probe only reports PASS for an explicitly supplied loader command', 1, (out) => {
  const probe = runCursorConsumerProbe({
    packageRoot: out,
    executable: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
    args: process.platform === 'win32' ? ['/c', 'if not "%CURSOR_PLUGIN_ROOT%"=="" exit 0'] : ['-c', 'test -n "$CURSOR_PLUGIN_ROOT"'],
    pathValue: '',
    allowUnauthenticatedFixture: true,
  });
  assert.strictEqual(probe.status, 'PASS');
});

test('Cursor stream parser keeps prompt/tool frames out of the terminal response', () => {
  const output = [
    JSON.stringify({ type: 'user', message: { content: 'dhpk skills commands agents rules' } }),
    JSON.stringify({ type: 'tool_call', call_id: 'redacted-call', name: 'read_file' }),
    JSON.stringify({ type: 'result', subtype: 'success', result: 'No package capability evidence.' }),
  ].join('\n');
  const parsed = parseCursorStreamOutput(output);
  assert.strictEqual(parsed.parsed.type, 'result');
  assert.strictEqual(parsed.responseText, 'No package capability evidence.');
  assert.doesNotMatch(parsed.responseText, /dhpk skills commands agents rules/);
});

test('Cursor stream frames recognize the native NDJSON event types', () => {
  assert.strictEqual(cursorStreamFrame(JSON.stringify({ type: 'assistant', message: { content: [] } })), true);
  assert.strictEqual(cursorStreamFrame(JSON.stringify({ type: 'tool_call', call_id: 'redacted-call' })), true);
  assert.strictEqual(cursorStreamFrame(JSON.stringify({ type: 'result', subtype: 'success', result: 'done' })), true);
});

const PROMPT_FRAME = "process.stdout.write(JSON.stringify({ type: 'user', message: { content: 'dhpk skills commands agents rules' } })";
const DISCOVERY = { pathValue: '', allowUnauthenticatedFixture: true, requireJson: true, requireDiscovery: true, networkMode: 'unrestricted' };

tt('Cursor stream discovery ignores prompt frames that mention every capability', 1, (out) => {
  const script = stream(
    `${PROMPT_FRAME} + '\\n');`,
    "process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'No package capability evidence.' }));",
  );
  const probe = streamProbe(out, script, { ...DISCOVERY, requireOutput: true });
  assert.strictEqual(probe.status, 'BLOCKED', JSON.stringify(probe));
  assert.strictEqual(probe.response_invalid, undefined, JSON.stringify(probe));
  assert.match(probe.reason, /requested dhpk capability evidence/i);
});

tt('Cursor stream discovery rejects a lone prompt frame without a terminal result', 1, (out) => {
  const probe = streamProbe(out, `${PROMPT_FRAME});`, DISCOVERY);
  assert.strictEqual(probe.status, 'BLOCKED', JSON.stringify(probe));
  assert.strictEqual(probe.response_invalid, true, JSON.stringify(probe));
});

tt('Cursor diagnostics redact stream metadata and arbitrary response content', 1, (out) => {
  const marker = 'CURSOR_DIAGNOSTIC_SECRET_MARKER_123456789';
  const script = stream(
    `process.stdout.write(JSON.stringify({ type: 'user', session_id: '${marker}', message: { content: '${marker}' } }) + '\\n');`,
    `process.stdout.write(JSON.stringify({ type: 'tool_call', request_id: '${marker}', call_id: '${marker}', cwd: '${marker}', text: '${marker}', arguments: { prompt: '${marker}' } }) + '\\n');`,
    `process.stdout.write(JSON.stringify({ type: 'result', timestamp_ms: 1730000000, duration_ms: 1730000001, result: '${marker}' }));`,
    'process.exit(1);',
  );
  const probe = streamProbe(out, script, { pathValue: '', allowUnauthenticatedFixture: true, requireOutput: true, networkMode: 'unrestricted' });
  assert.strictEqual(probe.status, 'FAIL', JSON.stringify(probe));
  assert.doesNotMatch(JSON.stringify(probe), new RegExp(marker));
  assert.doesNotMatch(JSON.stringify(probe), /session_id[^<]*>[^<]*CURSOR_DIAGNOSTIC_SECRET|request_id[^<]*>[^<]*CURSOR_DIAGNOSTIC_SECRET/);
  assert.doesNotMatch(probe.diagnostic || '', /1730000000/);
  assert.doesNotMatch(probe.diagnostic || '', /1730000001/);
  assert.ok(!probe.diagnostic || probe.diagnostic.length <= 800);
});

tt('Cursor diagnostics replace non-object and malformed client output with a fixed placeholder', 1, (out) => {
  const marker = 'CURSOR_DIAGNOSTIC_SHAPE_SECRET_MARKER_123456789';
  const script = stream(
    `process.stdout.write(JSON.stringify(['${marker}']) + '\\n');`,
    `process.stdout.write(JSON.stringify('${marker}') + '\\n');`,
    `process.stdout.write('plain ${marker}\\n');`,
    'process.exit(1);',
  );
  const probe = streamProbe(out, script, { pathValue: '', allowUnauthenticatedFixture: true, requireOutput: true, networkMode: 'unrestricted' });
  assert.strictEqual(probe.status, 'FAIL', JSON.stringify(probe));
  assert.doesNotMatch(JSON.stringify(probe), new RegExp(marker));
  assert.strictEqual(probe.diagnostic, '<redacted-client-output>\n<redacted-client-output>\n<redacted-client-output>');
});

tt('release Cursor probe rejects unrestricted network mode before invoking the client', 1, (out) => {
  const probe = nodeProbe(out, 'process.exit(0)', { pathValue: '', requirePackageChallenge: true, networkMode: 'unrestricted' });
  assert.strictEqual(probe.status, 'BLOCKED');
  assert.strictEqual(probe.network, 'unknown');
  assert.match(probe.reason, /disabled network namespace/i);
});

tt('unrestricted Cursor probes require an explicit fixture opt-in', 1, (out) => {
  const probe = nodeProbe(out, 'process.exit(0)', { pathValue: '', networkMode: 'unrestricted' });
  assert.strictEqual(probe.status, 'BLOCKED', JSON.stringify(probe));
  assert.strictEqual(probe.network, 'unknown');
  assert.match(probe.reason, /fixture-only|disabled\/shared/i);
});

linuxOnly('release Cursor probe rejects writable paths outside its private temporary root', 2, (out, hostHome) => {
  loginHome(hostHome);
  const probe = nodeProbe(out, 'process.exit(0)', {
    pathValue: process.env.PATH, hostHome, cwd: '/', requirePackageChallenge: true, networkMode: 'shared',
  });
  assert.strictEqual(probe.status, 'BLOCKED', JSON.stringify(probe));
  assert.match(probe.reason, /private temporary root/i);
  assert.notStrictEqual(probe.status, 'PASS');
});

linuxOnly('release Cursor probe rejects symlinked package content before loader staging', 3, (out, hostHome, outside) => {
  loginHome(hostHome);
  fs.writeFileSync(path.join(outside, 'secret.md'), 'must not be copied\n');
  fs.symlinkSync(path.join(outside, 'secret.md'), path.join(out, 'secret.md'));
  const probe = nodeProbe(out, 'process.exit(0)', {
    pathValue: process.env.PATH, hostHome, requirePackageChallenge: true, networkMode: 'shared',
  });
  assert.strictEqual(probe.status, 'BLOCKED', JSON.stringify(probe));
  assert.match(probe.reason, /symlink|physical/i);
});

const unsafeCwd = (name, networkMode) => linuxOnly(name, 1, (out) => {
  const probe = nodeProbe(out, 'process.exit(0)', { pathValue: process.env.PATH, cwd: '/', allowUnauthenticatedFixture: true, networkMode });
  assert.strictEqual(probe.status, 'BLOCKED', JSON.stringify(probe));
  assert.match(probe.reason, /private temporary root/i);
});
unsafeCwd('shared Cursor fixtures reject writable cwd paths outside the private temporary root', 'shared');

tt('Cursor consumer probes reject relative cwd values before spawning', 1, (out) => {
  const probe = nodeProbe(out, 'process.exit(0)', { cwd: '.', allowUnauthenticatedFixture: true, networkMode: 'shared' });
  assert.strictEqual(probe.status, 'BLOCKED', JSON.stringify(probe));
  assert.match(probe.reason, /absolute path|private temporary root/i);
});

tt('Cursor consumer probes reject nonexistent absolute cwd values before spawning', 1, (out) => {
  const probe = nodeProbe(out, 'process.exit(0)', {
    cwd: path.join(out, 'not-created'), allowUnauthenticatedFixture: true, networkMode: 'shared',
  });
  assert.strictEqual(probe.status, 'BLOCKED', JSON.stringify(probe));
  assert.match(probe.reason, /exist|physical directory/i);
});

unsafeCwd('Cursor disabled fixtures reject writable cwd paths outside the private temporary root', 'disabled');

tt('Cursor network transport failures remain unavailable instead of product FAIL', 1, (out) => {
  for (const message of [
    'Error: getaddrinfo EAI_AGAIN api2.cursor.sh',
    'connect ETIMEDOUT api2.cursor.sh',
    'Error: socket hang up',
    'TypeError: network request failed',
  ]) {
    const probe = nodeProbe(out, `process.stderr.write(${JSON.stringify(`${message}\\n`)}); process.exit(1)`, {
      pathValue: '', allowUnauthenticatedFixture: true, networkMode: 'unrestricted',
    });
    assert.strictEqual(probe.status, 'UNAVAILABLE', `${message}: ${JSON.stringify(probe)}`);
    assert.match(probe.reason, /network|unavailable/i);
  }
});

tt('Cursor product request failures remain FAIL', 1, (out) => {
  const probe = nodeProbe(
    out,
    "process.stderr.write('Request failed: invalid plugin manifest\\nFetch failed: invalid plugin manifest\\nTransport error: invalid plugin manifest\\n'); process.exit(1)",
    { pathValue: '', allowUnauthenticatedFixture: true, networkMode: 'unrestricted' },
  );
  assert.strictEqual(probe.status, 'FAIL', JSON.stringify(probe));
});

linuxOnly('Cursor network-disabled probes reject symlinked or non-regular sandbox wrappers', 2, (root, hostHome) => {
  const wrapper = (sentinel) => `#!/bin/sh\nprintf executed > ${JSON.stringify(sentinel)}\nexit 0\n`;
  const cases = [
    {
      name: 'symlinked unshare',
      setup(bin, sentinel) {
        const target = path.join(bin, 'unshare-target');
        write(target, wrapper(sentinel), 0o755);
        fs.symlinkSync(target, path.join(bin, 'unshare'));
      },
    },
    {
      name: 'non-regular unshare with symlinked bwrap',
      setup(bin, sentinel) {
        fs.mkdirSync(path.join(bin, 'unshare'));
        const target = path.join(bin, 'bwrap-target');
        write(target, wrapper(sentinel), 0o755);
        fs.symlinkSync(target, path.join(bin, 'bwrap'));
      },
    },
    {
      name: 'regular user-owned bwrap',
      setup(bin, sentinel) {
        write(path.join(bin, 'bwrap'), wrapper(sentinel), 0o755);
      },
    },
  ];
  for (const scenario of cases) {
    const fixture = path.join(root, scenario.name.replace(/[^a-z0-9]+/gi, '-'));
    const bin = path.join(fixture, 'bin');
    const sentinel = path.join(fixture, 'sandbox-wrapper-executed');
    fs.mkdirSync(bin, { recursive: true });
    scenario.setup(bin, sentinel);
    const probe = withEnv('PATH', bin, () => nodeProbe(fixture, "process.stdout.write('fixture response')", {
      pathValue: bin, hostHome, allowUnauthenticatedFixture: true, networkMode: 'disabled', timeoutMs: 500,
    }));
    assert.ok(['BLOCKED', 'UNAVAILABLE'].includes(probe.status), `${scenario.name}: ${JSON.stringify(probe)}`);
    assert.notStrictEqual(probe.network, 'disabled', `${scenario.name}: ${JSON.stringify(probe)}`);
    assert.strictEqual(fs.existsSync(sentinel), false, `${scenario.name} sandbox wrapper was executed`);
  }
});

test('Cursor network-disabled fixtures retain a verified disabled-network backend', () => {
  if (process.platform !== 'linux') return;
  if (!networkSandboxProbe(process.env.PATH, 'disabled', true)) return;
  const out = tmpDir();
  const observation = path.join(out, 'disabled-runtime.txt');
  try {
    const probe = nodeProbe(out, `require('node:fs').writeFileSync(${JSON.stringify(observation)}, 'ok')`, {
      pathValue: process.env.PATH, cwd: out, allowUnauthenticatedFixture: true, networkMode: 'disabled',
    });
    assert.strictEqual(probe.status, 'PASS', JSON.stringify(probe));
    assert.strictEqual(probe.network, 'disabled', JSON.stringify(probe));
    assert.strictEqual(fs.readFileSync(observation, 'utf8'), 'ok');
  } finally {
    rm(out);
  }
});

tt('hung Cursor consumer probes return BLOCKED timeout evidence when they already emitted output', 1, (out) => {
  const pids = path.join(out, 'hung.pids');
  const code = stream(recordPid(pids), "require('node:fs').writeSync(1, 'partial-output\\n');", HANG_NODE);
  let observed;
  try {
    observed = runUntilKilled({
      limitMs: 1000,
      run: (timeoutMs) => hungNodeProbe(out, code, { pathValue: '', allowUnauthenticatedFixture: true, timeoutMs }),
      killed: (result) => result.timed_out === true,
      reached: (result) => result.no_stdout === false,
    });
  } finally {
    killRecorded(pids);
  }
  const { result: probe, limit } = observed;
  assert.strictEqual(probe.status, 'BLOCKED');
  assert.strictEqual(probe.timed_out, true);
  assert.strictEqual(probe.no_stdout, false);
  assert.match(probe.reason, new RegExp(`timed out after ${limit} ms`));
  assert.notStrictEqual(probe.status, 'PASS');
  assert.notStrictEqual(probe.status, 'SKIP_INCOMPATIBLE');
});

tt('hung Cursor consumer probes return SKIP_INCOMPATIBLE timeout evidence when silent', 1, (out) => {
  const probe = nodeProbe(out, 'setTimeout(() => {}, 1000)', { pathValue: '', allowUnauthenticatedFixture: true, timeoutMs: 40 });
  assert.strictEqual(probe.status, 'SKIP_INCOMPATIBLE');
  assert.strictEqual(probe.timed_out, true);
  assert.strictEqual(probe.no_stdout, true);
  assert.strictEqual(probe.timeout_ms, 40);
  assert.strictEqual(probe.exit_code, null);
  assert.ok(probe.signal, JSON.stringify(probe));
  assert.match(probe.reason, /no stdout\/stderr before timeout|no non-LLM plugin list/i);
  assert.notStrictEqual(probe.status, 'PASS');
});

test('Cursor probe forcibly bounds a client that ignores SIGTERM', () => {
  if (process.platform === 'win32') return;
  const out = tmpDir();
  try {
    const probe = nodeProbe(out, "process.on('SIGTERM', () => {}); setTimeout(() => {}, 5000)", { allowUnauthenticatedFixture: true, timeoutMs: 40 });
    assert.strictEqual(probe.status, 'SKIP_INCOMPATIBLE');
    assert.strictEqual(probe.timed_out, true);
    assert.strictEqual(probe.no_stdout, true);
    assert.strictEqual(probe.exit_code, null);
    assert.strictEqual(probe.signal, 'SIGKILL');
  } finally {
    rm(out);
  }
});

tt('Cursor probe timeout cleans up ordinary descendants in the probe group', 1, (out) => {
  const pidFile = path.join(out, 'descendant.pid');
  const pids = path.join(out, 'all.pids');
  const probeCode = stream(
    "const { spawn } = require('node:child_process');",
    recordPid(pids),
    `const child = spawn(process.execPath, ['-e', ${JSON.stringify(HANG_NODE)}], { stdio: 'ignore' });`,
    `require('node:fs').appendFileSync(${JSON.stringify(pids)}, child.pid + '\\n');`,
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    HANG_NODE,
  );
  const pidText = () => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : '');
  try {
    const { result: probe } = runUntilKilled({
      limitMs: 1000,
      run: (timeoutMs) => {
        fs.rmSync(pidFile, { force: true });
        return hungNodeProbe(out, probeCode, { pathValue: '', allowUnauthenticatedFixture: true, timeoutMs });
      },
      killed: (result) => result.timed_out === true,
      // A positive integer in the pid file: the fixture spawned its descendant.
      reached: () => /^[1-9][0-9]*$/.test(pidText()),
    });
    assert.strictEqual(probe.status, 'SKIP_INCOMPATIBLE');
    assert.strictEqual(probe.timed_out, true);
    assert.strictEqual(probe.no_stdout, true);
    assert.strictEqual(pollUntil(() => processGone(Number(pidText()))), true, 'ordinary descendant survived the timeout group cleanup');
  } finally {
    killRecorded(pids);
  }
});

tt('Cursor consumer probe rejects invalid limits and bounds redacted output', 1, (out) => {
  const marker = 'CURSOR_PROBE_SECRET_MARKER_123456789';
  const limited = (timeoutMs) => () => nodeProbe(out, '', { allowUnauthenticatedFixture: true, timeoutMs });
  assert.throws(limited(0), /positive safe integer/i);
  assert.throws(limited(Number.MAX_SAFE_INTEGER), /positive safe integer.*<=/i);
  const probe = nodeProbe(out, `process.stdout.write('token="${marker}"'.repeat(100))`, {
    pathValue: '', maxOutputBytes: 32, allowUnauthenticatedFixture: true,
  });
  assert.strictEqual(probe.status, 'BLOCKED');
  assert.strictEqual(probe.output_limited, true);
  assert.doesNotMatch(JSON.stringify(probe), new RegExp(marker));
  assert.ok(probe.output_limit_bytes <= 32);
});

tt('Cursor consumer probe does not inherit arbitrary credential environment', 1, (out) => {
  const key = 'DHPK_CURSOR_PROBE_SECRET_MARKER';
  withEnv(key, 'credential-value-should-not-cross-boundary', () => {
    const probe = nodeProbe(out, `process.stdout.write(JSON.stringify({ type: 'status', code: process.env.${key} ? 'present' : 'absent' }))`, {
      allowUnauthenticatedFixture: true,
    });
    assert.strictEqual(probe.status, 'PASS');
    assert.doesNotMatch(JSON.stringify(probe), /credential-value-should-not-cross-boundary/);
    assert.match(probe.diagnostic, /absent/);
  });
});

tt('Cursor consumer probe clones only allowlisted login files into a disposable HOME', 2, (out, hostHome) => {
  const observation = path.join(out, 'session-observation.json');
  write(path.join(hostHome, '.config', 'cursor', 'auth.json'), '{"token":"fixture"}\n');
  write(path.join(hostHome, '.cursor', 'cli-config.json'), '{"account":"fixture"}\n');
  write(path.join(hostHome, '.config', 'cursor', 'unlisted.json'), 'must-not-copy\n');
  const probe = nodeProbe(out, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const home = process.env.HOME;",
    `const xdgConfigHome = process.env.XDG_CONFIG_HOME; const result = { home, hostHome: ${JSON.stringify(hostHome)}, xdgConfigHome, auth: fs.existsSync(path.join(home, '.config/cursor/auth.json')), xdgAuth: fs.existsSync(path.join(xdgConfigHome, 'cursor/auth.json')), cli: fs.existsSync(path.join(home, '.cursor/cli-config.json')), unlisted: fs.existsSync(path.join(home, '.config/cursor/unlisted.json')), authMode: fs.statSync(path.join(home, '.config/cursor/auth.json')).mode & 0o777, cliMode: fs.statSync(path.join(home, '.cursor/cli-config.json')).mode & 0o777 };`,
    `fs.writeFileSync(${JSON.stringify(observation)}, JSON.stringify(result));`,
  ].join(''), { hostHome, pathValue: '', allowUnauthenticatedFixture: true, cwd: out });
  assert.strictEqual(probe.status, 'PASS', JSON.stringify(probe));
  const result = readJson(observation);
  assert.notStrictEqual(result.home, hostHome);
  assert.strictEqual(result.xdgConfigHome, path.join(result.home, '.config'));
  assert.strictEqual(result.auth, true);
  assert.strictEqual(result.xdgAuth, true);
  assert.strictEqual(result.cli, true);
  assert.strictEqual(result.unlisted, false);
  assert.strictEqual(result.authMode, 0o600);
  assert.strictEqual(result.cliMode, 0o600);
  assert.doesNotMatch(JSON.stringify(probe), /fixture/);
  assert.strictEqual(fs.existsSync(result.home), false, 'disposable Cursor HOME survived the probe');
});

tt('Cursor authentication-required output is BLOCKED and API-key-only auth is ignored', 2, (out, hostHome) => {
  withEnv('CURSOR_API_KEY', 'api-key-must-not-authenticate', () => {
    const probe = nodeProbe(out, "process.stderr.write('Authentication required\\n'); process.exit(1)", {
      hostHome, pathValue: '', allowUnauthenticatedFixture: true,
    });
    assert.strictEqual(probe.status, 'BLOCKED', JSON.stringify(probe));
    assert.match(probe.reason, /authentication|login/i);
    assert.doesNotMatch(JSON.stringify(probe), /api-key-must-not-authenticate/);
  });
});

tt('release Cursor probes cannot bypass authentication with fixture overrides', 2, (out, hostHome) => {
  const probe = nodeProbe(out, "process.stdout.write('fixture response')", {
    hostHome, allowUnauthenticatedFixture: true, requirePackageChallenge: true, networkMode: 'disabled', timeoutMs: 500,
  });
  assert.strictEqual(probe.status, 'BLOCKED', JSON.stringify(probe));
  assert.match(probe.reason, /login|auth\.json/i);
});

tt('release Cursor probes require auth.json even when cli-config.json exists', 2, (out, hostHome) => {
  write(path.join(hostHome, '.cursor', 'cli-config.json'), '{"account":"fixture"}\n');
  const probe = nodeProbe(out, "process.stdout.write('fixture response')", {
    hostHome, requirePackageChallenge: true, networkMode: 'disabled', timeoutMs: 500,
  });
  assert.strictEqual(probe.status, 'BLOCKED', JSON.stringify(probe));
  assert.match(probe.reason, /auth\.json|login/i);
});

tt('release Cursor probes classify a silent client as BLOCKED before the timeout when auth is missing', 2, (out, hostHome) => {
  const probe = nodeProbe(out, 'setTimeout(() => {}, 1000)', {
    hostHome, requirePackageChallenge: true, networkMode: 'disabled', timeoutMs: 40,
  });
  assert.strictEqual(probe.status, 'BLOCKED', JSON.stringify(probe));
  assert.match(probe.reason, /auth\.json|login/i);
});

tt('Cursor consumer probe rejects relative executable paths', 1, (out) => {
  const probe = runCursorConsumerProbe({ packageRoot: out, executable: 'bin/cursor-agent', args: ['--version'], timeoutMs: 500 });
  assert.strictEqual(probe.status, 'UNAVAILABLE');
  assert.match(probe.reason, /absolute path/i);
});

tt('Cursor consumer probe rejects an explicit desktop cursor executable', 1, (out) => {
  const desktop = path.join(out, 'cursor');
  fs.writeFileSync(desktop, '#!/bin/sh\nprintf desktop\n', { mode: 0o755 });
  const probe = runCursorConsumerProbe({ packageRoot: out, executable: desktop, args: ['--version'], timeoutMs: 500 });
  assert.strictEqual(probe.status, 'UNAVAILABLE', JSON.stringify(probe));
  assert.match(probe.reason, /desktop|cursor-agent/i);
});

test('Cursor PATH resolution is anchored before the probe changes cwd', () => {
  if (process.platform === 'win32') return;
  const root = tmpDir();
  const packageRoot = path.join(root, 'package');
  const status = (code) => `#!/bin/sh\nprintf '%s\\n' '{"type":"status","code":"${code}"}'\n`;
  const previousCwd = process.cwd();
  write(path.join(root, 'trusted-bin', 'cursor-agent'), status('trusted'), 0o755);
  write(path.join(packageRoot, 'bin', 'cursor-agent'), status('package-controlled'), 0o755);
  try {
    process.chdir(root);
    const probe = runCursorConsumerProbe({
      packageRoot, pathValue: 'trusted-bin', args: ['--version'], allowUnauthenticatedFixture: true,
    });
    assert.strictEqual(probe.status, 'PASS');
    assert.match(probe.diagnostic, /trusted/);
    assert.doesNotMatch(probe.diagnostic, /package-controlled/);
  } finally {
    process.chdir(previousCwd);
    rm(root);
  }
});

tt('Cursor consumer runtime resolution ignores the desktop cursor binary', 1, (root) => {
  const bin = path.join(root, 'bin');
  write(path.join(bin, 'cursor'), '#!/bin/sh\nprintf desktop\n', 0o755);
  const probe = runCursorConsumerProbe({ packageRoot: root, pathValue: bin, args: ['--version'] });
  assert.strictEqual(probe.status, 'UNAVAILABLE');
  assert.match(probe.reason, /cursor-agent/i);
});

tt('Cursor session cloning rejects symlinked allowlist ancestors', 3, (out, hostHome, outside) => {
  write(path.join(outside, 'cursor', 'auth.json'), '{"token":"outside"}\n');
  fs.symlinkSync(path.join(outside, 'cursor'), path.join(hostHome, '.config'), 'dir');
  const probe = nodeProbe(out, "process.stdout.write('ok')", { hostHome, pathValue: '', allowUnauthenticatedFixture: true });
  assert.strictEqual(probe.status, 'PASS', JSON.stringify(probe));
  assert.deepStrictEqual(probe.session_files, []);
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
