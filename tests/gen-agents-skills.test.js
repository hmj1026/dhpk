'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { selectPortableSkills } = require('../scripts/lib/agent-plugin-package');
const {
  materializeAgentsSkillsProjection,
  validateAgentsSkillsProjection,
} = require('../scripts/lib/agents-skills-package');
const { fingerprint } = require('../scripts/lib/distribution-projection-contract');

const ROOT = path.join(__dirname, '..');
const GENERATOR = path.join(ROOT, 'scripts', 'ci', 'gen-agents-skills.js');
const VALIDATOR = path.join(ROOT, 'scripts', 'ci', 'validate-agents-skills.js');
const RECEIPT = '.dhpk-projection.json';

const rm = (...dirs) => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
function using(prefixes, fn, base = os.tmpdir()) {
  const dirs = prefixes.map((prefix) => fs.mkdtempSync(path.join(base, prefix)));
  try { return fn(...dirs); } finally { rm(...dirs); }
}
function withDir(dir, fn) {
  try { return fn(dir); } finally { rm(dir); }
}
function put(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), 'utf8'));
const readText = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const exists = (...parts) => fs.existsSync(path.join(...parts));
const absent = (...parts) => assert.strictEqual(exists(...parts), false);
const sha256Of = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const outputOf = (result) => `${result.stdout || ''}\n${result.stderr || ''}`;
const invokeCli = (script, args, cwd = ROOT, env) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', ...(env ? { env } : {}) });
const readReceipt = (outDir) => readJson(outDir, RECEIPT);
const skillMd = (name, description, title) => ['---', `name: ${name}`, `description: '${description}'`, '---', `# ${title}`, ''].join('\n');
const projectArgs = (projectRoot, ...extra) => ['--source-root', ROOT, '--project-root', projectRoot, '--profile', 'portable-core', ...extra];

function expectedAgentPluginSkillIds() {
  const inventory = readJson(ROOT, 'manifests', 'distribution-inventory.json');
  return selectPortableSkills(inventory, 'agent-plugin').map((skill) => skill.id).sort();
}

test('gen-agents-skills CLI materializes a project-local compatibility tree', () => withDir(fs.mkdtempSync(path.join(ROOT, '.dhpk-test-scratch-agents-skills-cli-')), (scratch) => {
  const outDir = path.join(scratch, 'skills');
  const result = invokeCli(GENERATOR, ['--repo-root', ROOT, '--out-dir', outDir]);
  assert.strictEqual(result.status, 0, result.stderr);
  const receipt = readReceipt(outDir);
  const selectedIds = expectedAgentPluginSkillIds();
  assert.deepStrictEqual(receipt.selectedIds, selectedIds,
    'projection receipt must match the current Agent Plugin selection');
  assert.match(result.stdout, new RegExp(`wrote ${selectedIds.length} selected skills`));
  const skillPath = 'flow-guide/SKILL.md';
  const skillFile = path.join(outDir, skillPath);
  assert.strictEqual(receipt.schema, 'dhpk.agents-skills-projection.v1');
  assert.strictEqual(receipt.selectionSurface, 'agent-plugin');
  assert.ok(receipt.selectedIds.includes('flow-guide'), 'receipt must bind the selected skill identity');
  assert.ok(receipt.managedPaths.includes(skillPath), 'receipt must own the representative generated path');
  assert.match(receipt.generatedFingerprints[skillPath], /^[a-f0-9]{64}$/,
    'receipt must fingerprint the generated skill file');
  assert.ok(fs.existsSync(skillFile));
  assert.match(fs.readFileSync(skillFile, 'utf8'), /^name: flow-guide$/m);
  assert.ok(exists(outDir, 'flow-guide.md'));
}));

test('gen-agents-skills CLI lists each Released Entry when it rewrites a marker-less 1.1.0 receipt', () => withDir(fs.mkdtempSync(path.join(ROOT, '.dhpk-test-scratch-agents-skills-cli-released-')), (scratch) => {
  const outDir = path.join(scratch, 'skills');
  const generate = () => invokeCli(GENERATOR, ['--repo-root', ROOT, '--out-dir', outDir]);
  assert.strictEqual(generate().status, 0);
  const receiptPath = path.join(outDir, RECEIPT);
  const receipt = readReceipt(outDir);
  const digest = 'b'.repeat(64);
  put(path.join(outDir, 'zz-old', 'SKILL.md'), 'old\n');
  put(path.join(outDir, 'zz-old.md'), 'shim\n');
  delete receipt.fingerprint_algorithm;
  receipt.entries = receipt.entries.map((entry) => ({ ...entry, sourceFingerprint: digest }));
  receipt.entries.push({
    id: 'zz-old', name: 'zz-old', source: 'skills/zz-old', sourceFingerprint: digest,
    sourceFiles: [{ path: 'SKILL.md', digest: sha256Of('old\n') }], cursorPath: 'zz-old/SKILL.md', agyPath: 'zz-old.md',
  });
  receipt.managedPaths = [...receipt.managedPaths, 'zz-old.md', 'zz-old/SKILL.md'].sort();
  receipt.generatedFingerprints['zz-old.md'] = sha256Of('shim\n');
  receipt.generatedFingerprints['zz-old/SKILL.md'] = sha256Of('old\n');
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt)}\n`);

  const result = generate();
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /released 1 entry \(files kept on disk\): zz-old/);
  const rewritten = readReceipt(outDir);
  assert.strictEqual(rewritten.fingerprint_algorithm, 'tree-merkle-v1');
  assert.ok(!rewritten.entries.some((entry) => entry.name === 'zz-old'));
  assert.ok(exists(outDir, 'zz-old', 'SKILL.md'));
}));

test('gen-agents-skills CLI --update keeps unmanaged skill directories and prints the preserved line', () => using(['dhpk-agents-skills-cli-preserve-'], (root) => {
  const skillFile = path.join(root, RETIREMENT_ACTIVE.path, 'SKILL.md');
  const outDir = path.join(root, '.agents', 'skills');
  const activeSkill = (title) => skillMd(RETIREMENT_ACTIVE.name, 'Active fixture skill.', title);
  put(path.join(root, 'manifests', 'distribution-inventory.json'), `${JSON.stringify(retirementInventory([RETIREMENT_ACTIVE]))}\n`);
  put(skillFile, activeSkill('Active skill'));
  const seeded = invokeCli(GENERATOR, ['--repo-root', root]);
  assert.strictEqual(seeded.status, 0, `${seeded.stdout}\n${seeded.stderr}`);
  assert.doesNotMatch(seeded.stdout, /preserved/);

  seedForeignEntries(outDir);
  put(skillFile, activeSkill('Active skill v2'));

  const updated = invokeCli(GENERATOR, ['--repo-root', root, '--update']);
  assert.strictEqual(updated.status, 0, `${updated.stdout}\n${updated.stderr}`);
  assert.match(updated.stdout, /preserved 2 unmanaged entries \(kept as-is\): gitnexus-cli, notes\.md/);
  assert.match(readText(outDir, RETIREMENT_ACTIVE.name, 'SKILL.md'), /# Active skill v2/);
  assert.strictEqual(readText(outDir, 'gitnexus-cli', 'SKILL.md'), '# third-party\n');
  assert.strictEqual(fs.statSync(path.join(outDir, 'gitnexus-cli', 'scripts', 'run.sh')).mode & 0o777, 0o755);
  assert.strictEqual(readText(outDir, 'notes.md'), '# notes\n');
  assert.deepStrictEqual(fs.readdirSync(path.join(root, '.agents')), ['skills']);
  assert.ok(!JSON.stringify(readReceipt(outDir)).includes('gitnexus'));
  const checked = invokeCli(VALIDATOR, ['--repo-root', root, '--out-dir', outDir]);
  assert.strictEqual(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
}));

test('gen-agents-skills CLI can materialize outside the canonical source checkout', () => using(['dhpk-agents-skills-cli-project-'], (projectRoot) => {
  const result = invokeCli(GENERATOR, projectArgs(projectRoot, '--claude-plugin-state', 'inactive'));
  assert.strictEqual(result.status, 0, result.stderr);
  const agentRoot = path.join(projectRoot, '.agents');
  const receipt = readJson(agentRoot, '.dhpk-installed.json');
  const skillPath = 'flow-guide/SKILL.md';
  const skillFile = path.join(agentRoot, 'skills', skillPath);
  assert.strictEqual(receipt.schema, 'dhpk.project-agent-projection-receipt.v3');
  assert.ok(receipt.selectedIdentities.some((entry) => entry.entityKind === 'skill' && entry.stableId === 'library-author'));
  assert.ok(receipt.emittedIdentities.every((entry) => entry.entityKind === 'skill'));
  assert.strictEqual(receipt.profileId, 'portable-core');
  assert.match(receipt.profileFingerprint, /^[a-f0-9]{64}$/);
  assert.match(receipt.selectionFingerprint, /^[a-f0-9]{64}$/);
  assert.ok(receipt.selectedIds.includes('flow-guide'));
  assert.ok(receipt.emittedIds.includes('flow-guide'));
  assert.ok(receipt.managedPaths.includes(skillPath));
  assert.match(receipt.generatedFingerprints[skillPath], /^[a-f0-9]{64}$/);
  assert.ok(fs.existsSync(skillFile));
  assert.match(fs.readFileSync(skillFile, 'utf8'), /^name: flow-guide$/m);
}));

const INACTIVE = ['--claude-plugin-state', 'inactive'];
const validateProject = (projectRoot) => invokeCli(VALIDATOR, ['--source-root', ROOT, '--project-root', projectRoot]);

test('gen-agents-skills CLI updates a v1 receipt with a retired selected-only identity', () => using(['dhpk-agents-skills-retired-v1-'], (projectRoot) => {
  const args = projectArgs(projectRoot, ...INACTIVE, '--host', 'codex');
  const seeded = invokeCli(GENERATOR, args);
  assert.strictEqual(seeded.status, 0, seeded.stderr);
  const receiptPath = path.join(projectRoot, '.agents', '.dhpk-installed.json');
  const legacy = readJson(receiptPath);
  legacy.schema = 'dhpk.project-agent-projection-receipt.v1';
  delete legacy.selectedIdentities;
  delete legacy.emittedIdentities;
  legacy.entries = legacy.entries.map(({ entityKind, ...entry }) => entry);
  legacy.sourceFingerprints = Object.fromEntries(legacy.entries.map((entry) => [entry.stableId, entry.sourceFingerprint]));
  legacy.selectedIds.push('retired-selected-only-fixture');
  delete legacy.receiptFingerprint;
  legacy.receiptFingerprint = fingerprint(legacy);
  fs.writeFileSync(receiptPath, JSON.stringify(legacy));

  const updated = invokeCli(GENERATOR, [...args, '--update']);
  assert.strictEqual(updated.status, 0, updated.stderr);
  const receipt = readJson(receiptPath);
  assert.strictEqual(receipt.schema, 'dhpk.project-agent-projection-receipt.v3');
  assert.ok(!receipt.selectedIds.includes('retired-selected-only-fixture'));
  assert.ok(!receipt.selectedIdentities.some((entry) => entry.stableId === 'retired-selected-only-fixture'));
  assert.ok(receipt.emittedIdentities.some((entry) => entry.entityKind === 'skill' && entry.stableId === 'flow-guide'));
  const checked = validateProject(projectRoot);
  assert.strictEqual(checked.status, 0, checked.stderr);
}));

test('gen-agents-skills CLI updates a v2 receipt with preserved legacy Claude bindings', () => using(['dhpk-agents-skills-preserved-claude-v2-'], (projectRoot) => {
  const args = projectArgs(projectRoot, ...INACTIVE, '--host', 'claude', '--host', 'codex');
  const receiptPath = path.join(projectRoot, '.agents', '.dhpk-installed.json');
  const seeded = invokeCli(GENERATOR, args);
  assert.strictEqual(seeded.status, 0, seeded.stderr);
  const legacy = readJson(receiptPath);
  legacy.schema = 'dhpk.project-agent-projection-receipt.v2';
  legacy.hostBindings.claude.discovery.sourceRoot = '.agents/skills';
  legacy.hostBindings.claude.discovery.paths.forEach((entry, index) => {
    legacy.bindingPaths.claude[index].target = legacy.bindingPaths.claude[index].target
      .replace('../../.agents/claude-skills/', '../../.agents/skills/');
    const bindingPath = path.join(projectRoot, entry);
    fs.unlinkSync(bindingPath);
    fs.symlinkSync(legacy.bindingPaths.claude[index].target, bindingPath);
  });
  legacy.bindings.claude = JSON.parse(JSON.stringify(legacy.hostBindings.claude));
  delete legacy.receiptFingerprint;
  legacy.receiptFingerprint = fingerprint(legacy);
  fs.writeFileSync(receiptPath, JSON.stringify(legacy));

  const updated = invokeCli(GENERATOR, [...args, '--update']);
  assert.strictEqual(updated.status, 0, outputOf(updated));
  const migrated = readJson(receiptPath);
  assert.strictEqual(migrated.schema, 'dhpk.project-agent-projection-receipt.v3');
  assert.strictEqual(migrated.hostBindings.claude.discovery.sourceRoot, '.agents/claude-skills');
  assert.ok(migrated.bindingPaths.claude.every(({ target }) => target.startsWith('../../.agents/claude-skills/')));
  const checked = validateProject(projectRoot);
  assert.strictEqual(checked.status, 0, outputOf(checked));
}));

function withClaudeSkillsAlias(target, fn) {
  return using(['dhpk-agents-skills-cli-alias-'], (projectRoot) => {
    fs.mkdirSync(path.join(projectRoot, '.agents', 'skills'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, 'elsewhere'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, '.claude'), { recursive: true });
    fs.symlinkSync(target, path.join(projectRoot, '.claude', 'skills'), 'dir');
    return fn(projectRoot);
  });
}
const projectProjection = (projectRoot, hosts) => invokeCli(GENERATOR, projectArgs(
  projectRoot, ...INACTIVE, ...hosts.flatMap((host) => ['--host', host]), '--update',
));

test('gen-agents-skills CLI explains a .claude/skills directory alias of the managed root', () => withClaudeSkillsAlias('../.agents/skills', (projectRoot) => {
  const result = projectProjection(projectRoot, ['claude', 'codex', 'cursor', 'agy']);
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /directory symlink to a managed skill root/);
  assert.match(result.stderr, /omit --host claude/);
  assert.strictEqual(exists(projectRoot, '.agents', '.dhpk-installed.json'), false,
    'a refused projection must not write the lifecycle receipt');
  assert.deepStrictEqual(fs.readdirSync(path.join(projectRoot, '.agents', 'skills')), [],
    'a refused projection must not publish managed skills through the alias');
}));

test('gen-agents-skills CLI keeps refusing a .claude/skills symlink to an unmanaged directory', () => withClaudeSkillsAlias('../elsewhere', (projectRoot) => {
  const result = projectProjection(projectRoot, ['claude', 'codex']);
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /is a symlink at candidate path/);
  assert.doesNotMatch(result.stderr, /managed skill root/);
  assert.deepStrictEqual(fs.readdirSync(path.join(projectRoot, 'elsewhere')), []);
}));

test('gen-agents-skills CLI projects non-Claude hosts beside a .claude/skills directory alias', () => withClaudeSkillsAlias('../.agents/skills', (projectRoot) => {
  const result = projectProjection(projectRoot, ['codex', 'cursor', 'agy']);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(fs.lstatSync(path.join(projectRoot, '.claude', 'skills')).isSymbolicLink(),
    'the consumer-owned alias must be left in place');
  assert.ok(exists(projectRoot, '.claude', 'skills', 'flow-guide', 'SKILL.md'),
    'the alias exposes the shared artifact to Claude without per-skill bindings');
}));

function helpCase(script, prefix, flags) {
  return using([prefix], (root) => {
    const sourceRoot = path.join(root, 'source-without-inventory');
    const projectRoot = path.join(root, 'project');
    fs.mkdirSync(sourceRoot);
    fs.mkdirSync(projectRoot);
    fs.writeFileSync(path.join(projectRoot, 'keep.txt'), 'preserve this project content\n');
    const snapshot = () => ({
      sourceEntries: fs.readdirSync(sourceRoot).sort(),
      inventoryExists: exists(sourceRoot, 'manifests', 'distribution-inventory.json'),
      projectEntries: fs.readdirSync(projectRoot).sort(),
      marker: readText(projectRoot, 'keep.txt'),
    });
    const before = snapshot();
    const results = ['--help', '-h'].map((flag) => ({
      flag,
      result: invokeCli(script, ['--source-root', sourceRoot, '--project-root', projectRoot, flag], root),
    }));
    assert.deepStrictEqual(snapshot(), before, 'help must leave the source and project trees unchanged');
    assert.deepStrictEqual(results.map(({ result }) => result.status), [0, 0],
      results.map(({ flag, result }) => `${flag}: ${result.stderr || result.stdout}`).join('\n'));
    for (const { flag, result } of results) {
      const output = outputOf(result);
      assert.match(output, /usage:/i, `${flag} should print usage`);
      for (const supportedFlag of flags) assert.ok(output.includes(supportedFlag), `${flag} help should list ${supportedFlag}`);
      assert.ok(!output.includes('--target-dir'), `${flag} help should not list the stale --target-dir option`);
    }
    return results;
  });
}

test('gen-agents-skills CLI help aliases succeed without inventory or lifecycle side effects', () => {
  const results = helpCase(GENERATOR, 'dhpk-gen-agents-skills-help-', [
    '-h', '--help', '--repo-root', '--source-root', '--project-root', '--out-dir', '--profile', '--host',
    '--update', '--preserve-unmanaged', '--adopt', '--repair', '--uninstall', '--rollback',
    '--claude-plugin-state',
  ]);
  assert.ok(!/adopt[^\n]*unmanaged|ownership/i.test(results[0].result.stdout.split('\n').find((line) => line.includes('--preserve-unmanaged')) || ''),
    'help must not imply the option acquires ownership');
});

test('validate-agents-skills CLI help aliases succeed without inventory or lifecycle side effects', () => {
  helpCase(VALIDATOR, 'dhpk-validate-agents-skills-help-', ['-h', '--help', '--repo-root', '--source-root', '--project-root', '--out-dir']);
});

test('gen-agents-skills CLI still exits nonzero for unknown options', () => using(['dhpk-gen-agents-skills-unknown-'], (projectRoot) => {
  const result = invokeCli(GENERATOR, projectArgs(projectRoot, '--unknown-option'));
  assert.notStrictEqual(result.status, 0, outputOf(result));
}));

test('validate-agents-skills CLI still exits nonzero for unknown options', () => withDir(fs.mkdtempSync(path.join(ROOT, '.dhpk-test-scratch-agents-skills-validator-unknown-')), (tempRoot) => {
  const outDir = path.join(tempRoot, 'projection');
  const generated = invokeCli(GENERATOR, ['--repo-root', ROOT, '--out-dir', outDir]);
  assert.strictEqual(generated.status, 0, outputOf(generated));
  const result = invokeCli(VALIDATOR, ['--repo-root', ROOT, '--out-dir', outDir, '--unknown-option']);
  assert.notStrictEqual(result.status, 0, outputOf(result));
}));

const fixtureSkillEntry = (id, name) => ({ id, name, path: `skills/${name}`, lifecycle: 'promoted', surfaces: ['agent-plugin'] });
const RETIREMENT_ACTIVE = fixtureSkillEntry('active', 'dhpk-active-skill');
const RETIREMENT_RETIRED = fixtureSkillEntry('retired', 'dhpk-retired-skill');
const RETIRED_NAME = RETIREMENT_RETIRED.name;

const retirementRecord = (overrides = {}) => ({
  id: RETIREMENT_RETIRED.id,
  name: RETIRED_NAME,
  canonicalPath: RETIREMENT_RETIRED.path,
  priorSurfaces: ['agent-plugin'],
  retiredIn: '0.54.0',
  reasonCode: 'test-retirement',
  replacements: [{ kind: 'skill', id: RETIREMENT_ACTIVE.id, mode: 'fixture-successor' }],
  rollback: { release: '0.53.0' },
  ...overrides,
});

function retirementInventory(skills, retiredSkills = []) {
  return {
    schema: 'dhpk.distribution-inventory.v2',
    skills,
    surface_membership: {
      'agent-plugin': skills.filter((skill) => skill.surfaces.includes('agent-plugin')).map((skill) => skill.id),
    },
    retired_skills: retiredSkills,
  };
}

function retirementSnapshotTree(directory) {
  const entries = [];
  const walk = (current, relative) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(current, entry.name);
      const child = path.posix.join(relative, entry.name);
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) entries.push([child, `symlink:${fs.readlinkSync(absolute)}`]);
      else if (stat.isDirectory()) walk(absolute, child);
      else entries.push([child, fs.readFileSync(absolute, 'utf8')]);
    }
  };
  walk(directory, '');
  return entries;
}

function retirementMakeFixture({ previouslySelected = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-agents-skills-retirement-'));
  const outDir = path.join(root, '.agents', 'skills');
  const priorInventory = retirementInventory(previouslySelected ? [RETIREMENT_ACTIVE, RETIREMENT_RETIRED] : [RETIREMENT_ACTIVE]);
  const currentInventory = retirementInventory([RETIREMENT_ACTIVE], [retirementRecord()]);

  put(path.join(root, RETIREMENT_ACTIVE.path, 'SKILL.md'), skillMd(RETIREMENT_ACTIVE.name, 'Active fixture skill.', 'Active skill'));
  put(path.join(root, RETIREMENT_ACTIVE.path, 'references', 'guide.md'), '# Active guide\n');
  put(path.join(root, RETIREMENT_RETIRED.path, 'SKILL.md'), skillMd(RETIRED_NAME, 'Retired fixture skill.', 'Retired skill'));
  put(path.join(root, RETIREMENT_RETIRED.path, 'references', 'guide.md'), '# Retired guide\n');
  put(path.join(root, RETIREMENT_RETIRED.path, 'scripts', 'check.sh'), '#!/bin/sh\n');

  materializeAgentsSkillsProjection({ root, inventory: priorInventory, outDir });

  if (previouslySelected) {
    const receipt = readReceipt(outDir);
    receipt.selectedIds = receipt.selectedIds.filter((id) => id !== RETIREMENT_RETIRED.id);
    fs.writeFileSync(path.join(outDir, RECEIPT), `${JSON.stringify(receipt)}\n`);
  }

  rm(path.join(root, RETIREMENT_RETIRED.path));
  return { root, outDir, currentInventory };
}

function withRetirement(fn, options) {
  const fixture = retirementMakeFixture(options);
  try { return fn(fixture); } finally { rm(fixture.root); }
}

const retirementMaterializeCurrent = (fixture, options = {}) => materializeAgentsSkillsProjection({
  root: fixture.root,
  inventory: fixture.currentInventory,
  outDir: fixture.outDir,
  allowCanonicalChanges: true,
  ...options,
});
const validateCurrent = (fixture, outDir = fixture.outDir) => validateAgentsSkillsProjection({ root: fixture.root, inventory: fixture.currentInventory, outDir });
const retiredPath = (fixture, ...parts) => path.join(fixture.outDir, RETIRED_NAME, ...parts);
const retiredShim = (fixture) => path.join(fixture.outDir, `${RETIRED_NAME}.md`);
const isRetiredManaged = (managedPath) => managedPath === `${RETIRED_NAME}.md` || managedPath.startsWith(`${RETIRED_NAME}/`);

function assertRejectedWithoutPublication(fixture, diagnostic) {
  const before = retirementSnapshotTree(fixture.outDir);
  const receiptPath = path.join(fixture.outDir, RECEIPT);
  const receiptBefore = fs.readFileSync(receiptPath, 'utf8');

  assert.throws(() => retirementMaterializeCurrent(fixture), diagnostic);

  assert.deepStrictEqual(retirementSnapshotTree(fixture.outDir), before, 'a rejected retirement must preserve all installed bytes and paths');
  assert.strictEqual(fs.readFileSync(receiptPath, 'utf8'), receiptBefore, 'a rejected retirement must preserve the receipt');
}

test('owned unchanged retired output is removed from the package and receipt', () => withRetirement((fixture) => {
  const oldReceipt = readReceipt(fixture.outDir);
  const oldEntry = oldReceipt.entries.find((entry) => entry.id === RETIREMENT_RETIRED.id);
  assert.ok(oldEntry, 'the carried retired identity must have a receipt entry');
  assert.ok(Array.isArray(oldEntry.sourceFiles), 'the receipt must retain its source manifest');
  assert.ok(oldReceipt.managedPaths.includes(`${RETIRED_NAME}/SKILL.md`));
  assert.ok(oldReceipt.generatedFingerprints[`${RETIRED_NAME}/SKILL.md`]);
  assert.ok(!oldReceipt.selectedIds.includes(RETIREMENT_RETIRED.id), 'the carried retired identity is absent from current selection');

  put(path.join(fixture.root, RETIREMENT_ACTIVE.path, 'references', 'guide.md'), '# Updated active guide\n');

  const result = retirementMaterializeCurrent(fixture);

  assert.deepStrictEqual(result.selectedIds, [RETIREMENT_ACTIVE.id]);
  assert.strictEqual(fs.existsSync(retiredPath(fixture)), false);
  assert.strictEqual(fs.existsSync(retiredShim(fixture)), false);
  assert.strictEqual(readText(fixture.outDir, RETIREMENT_ACTIVE.name, 'references', 'guide.md'), '# Updated active guide\n');

  const receipt = readReceipt(fixture.outDir);
  assert.deepStrictEqual(receipt.selectedIds, [RETIREMENT_ACTIVE.id]);
  assert.ok(!receipt.entries.some((entry) => entry.id === RETIREMENT_RETIRED.id));
  assert.ok(!receipt.managedPaths.some(isRetiredManaged));
  assert.ok(!Object.keys(receipt.generatedFingerprints).some(isRetiredManaged));
  assert.strictEqual(validateCurrent(fixture).ok, true);

  const firstUpdate = retirementSnapshotTree(fixture.outDir);
  retirementMaterializeCurrent(fixture);
  assert.deepStrictEqual(retirementSnapshotTree(fixture.outDir), firstUpdate, 'reconciliation remains deterministic on repeat');
}));

test('retirement keeps an unmanaged sibling while removing the retired output', () => withRetirement((fixture) => {
  const sibling = path.join(fixture.outDir, 'third-party-skill', 'SKILL.md');
  const note = path.join(fixture.outDir, 'third-party.md');
  put(sibling, '# third-party\n');
  put(note, '# note\n');
  const result = retirementMaterializeCurrent(fixture);
  assert.deepStrictEqual(result.preservedUnmanaged, ['third-party-skill', 'third-party.md']);
  assert.strictEqual(fs.existsSync(retiredPath(fixture)), false);
  assert.strictEqual(fs.existsSync(retiredShim(fixture)), false);
  assert.strictEqual(fs.readFileSync(sibling, 'utf8'), '# third-party\n');
  assert.strictEqual(fs.readFileSync(note, 'utf8'), '# note\n');
  assert.ok(!JSON.stringify(readReceipt(fixture.outDir)).includes('third-party'));
  assert.strictEqual(validateCurrent(fixture).ok, true);
}));

test('modified retired output is reported and preserved without publication', () => withRetirement((fixture) => {
  const changedPath = retiredPath(fixture, 'references', 'guide.md');
  put(changedPath, '# Local modification\n');
  assertRejectedWithoutPublication(fixture, /modified|fingerprint|conflict|orphan/i);
  assert.strictEqual(fs.readFileSync(changedPath, 'utf8'), '# Local modification\n');
}));

test('retargeted retired output is reported and preserved without publication', () => withRetirement((fixture) => using(['dhpk-agents-skills-retirement-'], (outside) => {
  const target = path.join(outside, 'keep.md');
  const retiredGuide = retiredPath(fixture, 'references', 'guide.md');
  put(target, '# Outside user content\n');
  fs.rmSync(retiredGuide);
  fs.symlinkSync(target, retiredGuide);
  assertRejectedWithoutPublication(fixture, /symlink|retarget|conflict|orphan/i);
  assert.strictEqual(fs.lstatSync(retiredGuide).isSymbolicLink(), true);
  assert.strictEqual(fs.readlinkSync(retiredGuide), target);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), '# Outside user content\n');
})));

test('missing receipt-owned retired output is reported without publication', () => withRetirement((fixture) => {
  const missingPath = retiredPath(fixture, 'references', 'guide.md');
  fs.rmSync(missingPath);
  assertRejectedWithoutPublication(fixture, /missing|conflict|orphan/i);
  assert.strictEqual(fs.existsSync(missingPath), false);
}));

test('unrecorded content inside a retired directory is reported and preserved', () => withRetirement((fixture) => {
  const unrecorded = retiredPath(fixture, 'local-notes.md');
  put(unrecorded, '# Keep this local file\n');
  assertRejectedWithoutPublication(fixture, /unrecorded|unowned|orphan|conflict/i);
  assert.strictEqual(fs.readFileSync(unrecorded, 'utf8'), '# Keep this local file\n');
}));

test('retired ledger identity mismatches cannot authorize deleting installed output', () => {
  for (const [field, value] of [['id', 'other-id'], ['name', 'dhpk-other-skill'], ['canonicalPath', 'skills/dhpk-other-skill']]) {
    withRetirement((fixture) => {
      fixture.currentInventory.retired_skills[0] = { ...fixture.currentInventory.retired_skills[0], [field]: value };
      assertRejectedWithoutPublication(fixture, /ledger|mismatch|conflict|orphan/i);
      assert.strictEqual(fs.existsSync(retiredShim(fixture)), true);
    });
  }
});

test('never-selected retired paths remain unowned and are preserved', () => withRetirement((fixture) => {
  const retiredSkill = retiredPath(fixture, 'SKILL.md');
  const shim = retiredShim(fixture);
  put(retiredSkill, '# User-owned skill file\n');
  put(shim, '# User-owned shim\n');
  assertRejectedWithoutPublication(fixture, /unowned|ownership|orphan|conflict/i);
  assert.strictEqual(fs.readFileSync(retiredSkill, 'utf8'), '# User-owned skill file\n');
  assert.strictEqual(fs.readFileSync(shim, 'utf8'), '# User-owned shim\n');
}, { previouslySelected: false }));

test('partial retirement publication failure restores retired paths and receipt', () => withRetirement((fixture) => {
  const before = retirementSnapshotTree(fixture.outDir);
  const originalRenameSync = fs.renameSync;
  let injected = false;
  try {
    fs.renameSync = function renameWithRetirementFailure(from, to) {
      const publishingTree = path.resolve(String(to)) === path.resolve(fixture.outDir) && !injected;
      if (publishingTree) {
        injected = true;
        throw new Error('injected retirement publish failure');
      }
      return originalRenameSync.call(this, from, to);
    };

    assert.throws(() => retirementMaterializeCurrent(fixture), /injected retirement publish failure/);
    assert.ok(injected, 'failure injection must occur while the new tree replaces the old one');
    fs.renameSync = originalRenameSync;
    assert.deepStrictEqual(retirementSnapshotTree(fixture.outDir), before);
  } finally {
    fs.renameSync = originalRenameSync;
  }
}));

test('Claude and Cursor prior surfaces do not block receipt-owned cleanup', () => withRetirement((fixture) => {
  fixture.currentInventory.retired_skills[0] = retirementRecord({ priorSurfaces: ['claude-core', 'cursor-sync'] });
  const result = retirementMaterializeCurrent(fixture);
  const receipt = readReceipt(fixture.outDir);
  const checked = validateCurrent(fixture);

  assert.deepStrictEqual(result.selectedIds, [RETIREMENT_ACTIVE.id]);
  assert.strictEqual(fs.existsSync(retiredPath(fixture)), false);
  assert.strictEqual(fs.existsSync(retiredShim(fixture)), false);
  assert.ok(!receipt.entries.some((entry) => entry.id === RETIREMENT_RETIRED.id));
  assert.strictEqual(checked.ok, true, checked.errors.join('; '));
}));

test('malformed retired receipt proofs are rejected before publication', () => {
  const corruptions = [
    ['missing sourceFiles', (entry) => { delete entry.sourceFiles; }],
    ['null sourceFiles', (entry) => { entry.sourceFiles = null; }],
    ['null sourceFiles item', (entry) => { entry.sourceFiles[0] = null; }],
    ['bad digest', (entry) => { entry.sourceFiles[0].digest = 'bad'; }],
    ['duplicate path', (entry) => { entry.sourceFiles.push({ ...entry.sourceFiles[0] }); }],
    ['unsafe path', (entry) => { entry.sourceFiles.push({ path: '../escape', digest: '0'.repeat(64) }); }],
    ['missing SKILL.md', (entry) => { entry.sourceFiles = entry.sourceFiles.filter((file) => file.path !== 'SKILL.md'); }],
    ['managed set mismatch', (entry, receipt) => { receipt.managedPaths = receipt.managedPaths.filter((file) => file !== `${RETIRED_NAME}/SKILL.md`); }],
    ['source fingerprint mismatch', (entry) => { entry.sourceFingerprint = '0'.repeat(64); }],
  ];
  const failures = [];
  for (const [label, corrupt] of corruptions) {
    withRetirement((fixture) => {
      const receipt = readReceipt(fixture.outDir);
      corrupt(receipt.entries.find((entry) => entry.id === RETIREMENT_RETIRED.id), receipt);
      fs.writeFileSync(path.join(fixture.outDir, RECEIPT), `${JSON.stringify(receipt)}\n`);
      try {
        assertRejectedWithoutPublication(fixture, /manifest|receipt|source|fingerprint|path|conflict|orphan|escapes/i);
      } catch (error) {
        failures.push(`${label}: ${error.message}`);
      }
    });
  }
  assert.deepStrictEqual(failures, []);
});

test('modified, missing, and symlinked retired shims are preserved', () => {
  for (const kind of ['modified', 'missing', 'symlink']) {
    withRetirement((fixture) => using(['dhpk-agents-skills-retirement-'], (outside) => {
      const shim = retiredShim(fixture);
      const target = path.join(outside, 'keep.md');
      if (kind === 'modified') put(shim, '# Local shim edit\n');
      if (kind === 'missing') fs.rmSync(shim);
      if (kind === 'symlink') { put(target, '# Keep target\n'); fs.rmSync(shim); fs.symlinkSync(target, shim); }
      assertRejectedWithoutPublication(fixture, /shim|modified|missing|symlink|fingerprint|conflict|orphan|receipt/i);
      if (kind === 'modified') assert.strictEqual(fs.readFileSync(shim, 'utf8'), '# Local shim edit\n');
      if (kind === 'missing') assert.strictEqual(fs.existsSync(shim), false);
      if (kind === 'symlink') assert.strictEqual(fs.readFileSync(target, 'utf8'), '# Keep target\n');
    }));
  }
});

test('foreign Python cache artifacts inside retired output are preserved', () => withRetirement((fixture) => {
  const cacheFiles = [
    [retiredPath(fixture, '__pycache__', 'local.cpython-312.pyc'), 'local pycache bytes'],
    [retiredPath(fixture, 'local.pyc'), 'local pyc bytes'],
  ];
  for (const [file, bytes] of cacheFiles) put(file, bytes);
  assertRejectedWithoutPublication(fixture, /unrecorded|unowned|orphan|conflict/i);
  for (const [file, bytes] of cacheFiles) assert.strictEqual(fs.readFileSync(file, 'utf8'), bytes);
}));

// Historical identities and paths from the parent of removal commit 096cba21.
const HISTORICAL_GITNEXUS = ['cli', 'debugging', 'exploring', 'guide', 'impact-analysis', 'refactoring']
  .map((suffix) => ({ id: `gitnexus-${suffix}`, name: `dhpk-gitnexus-${suffix}`, path: `skills/dhpk-gitnexus-${suffix}` }));
const GITNEXUS_IDS = HISTORICAL_GITNEXUS.map((entry) => entry.id);

function gitnexusUpgradeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-agents-skills-retirement-'));
  const outDir = path.join(root, '.agents', 'skills');
  const historicSkills = HISTORICAL_GITNEXUS.map((entry) => ({ ...entry, lifecycle: 'promoted', surfaces: ['agent-plugin'] }));
  for (const skill of [RETIREMENT_ACTIVE, ...historicSkills]) {
    put(path.join(root, skill.path, 'SKILL.md'), `---\nname: ${skill.name}\ndescription: Upgrade fixture\n---\n# ${skill.name}\n`);
    put(path.join(root, skill.path, 'references', 'guide.md'), '# Fixture resource\n');
  }
  materializeAgentsSkillsProjection({ root, outDir, inventory: retirementInventory([RETIREMENT_ACTIVE, ...historicSkills]) });
  const historicalReceipt = readReceipt(outDir);
  for (const skill of historicSkills) rm(path.join(root, skill.path));
  const current = readJson(ROOT, 'manifests', 'distribution-inventory.json');
  const currentInventory = retirementInventory([RETIREMENT_ACTIVE], current.retired_skills.filter((entry) => GITNEXUS_IDS.includes(entry.id)));
  return { root, outDir, currentInventory, historicalReceipt };
}

test('historical GitNexus projection upgrades through the current retirement ledger', () => {
  const fixture = gitnexusUpgradeFixture();
  try {
    retirementMaterializeCurrent(fixture);
    const validation = validateCurrent(fixture);
    assert.deepStrictEqual(validation.errors, [], 'upgraded projection must validate without stale ownership');
    const receipt = readReceipt(fixture.outDir);
    const retiredPaths = fixture.historicalReceipt.entries
      .filter((entry) => GITNEXUS_IDS.includes(entry.id))
      .flatMap((entry) => fixture.historicalReceipt.managedPaths.filter((relative) => (
        relative === `${entry.name}.md` || relative.startsWith(`${entry.name}/`)
      )));
    assert.ok(retiredPaths.length > 0, 'historical receipt must contain retired paths');
    for (const relative of retiredPaths) {
      assert.ok(!exists(fixture.outDir, relative), relative);
      assert.ok(!receipt.managedPaths.includes(relative), relative);
      assert.ok(!Object.hasOwn(receipt.generatedFingerprints, relative), relative);
    }
    assert.ok(!receipt.entries.some((entry) => GITNEXUS_IDS.includes(entry.id)));
    retirementMaterializeCurrent(fixture);
    assert.deepStrictEqual(validateCurrent(fixture).errors, []);
    const freshOut = path.join(fixture.root, 'fresh', 'skills');
    materializeAgentsSkillsProjection({ root: fixture.root, outDir: freshOut, inventory: fixture.currentInventory });
    assert.deepStrictEqual(validateCurrent(fixture, freshOut).errors, []);
  } finally {
    rm(fixture.root);
  }
});

test('GitNexus retirement preserves edited historical output without publication', () => {
  const fixture = gitnexusUpgradeFixture();
  try {
    const edited = path.join(fixture.outDir, 'dhpk-gitnexus-cli', 'SKILL.md');
    fs.appendFileSync(edited, '\nUser changes\n');
    assertRejectedWithoutPublication(fixture, /modified|fingerprint|conflict|orphan/i);
    assert.match(fs.readFileSync(edited, 'utf8'), /User changes/);
  } finally {
    rm(fixture.root);
  }
});

// Public identities from 586aad13^ manifests/distribution-inventory.json.
// The receipt directory is the public name, which is not always the stable id.
const CONSOLIDATED_0660 = [
  { id: 'dep-audit', name: 'dep-audit', path: 'skills/dep-audit' },
  { id: 'review-pending', name: 'review-pending', path: 'skills/review-pending' },
  { id: 'opsx-load-context', name: 'dhpk-opsx-load-context', path: 'skills/dhpk-opsx-load-context' },
  { id: 'opsx-post-obs', name: 'dhpk-opsx-post-observation', path: 'skills/dhpk-opsx-post-observation' },
  { id: 'js-static-check-strategy', name: 'js-static-check-strategy', path: 'skills/js-static-check-strategy' },
];

test('gen-agents-skills --update prunes 0.66.0 consolidated skills and validation passes', () => using(['dhpk-agents-skills-retirement-'], (historicalRoot) => {
  const historicalOut = path.join(historicalRoot, '.agents', 'skills');
  const skills = CONSOLIDATED_0660.map((entry) => ({ ...entry, lifecycle: 'promoted', surfaces: ['agent-plugin'] }));
  for (const skill of skills) put(path.join(historicalRoot, skill.path, 'SKILL.md'), skillMd(skill.name, 'Consolidated fixture skill.', skill.name));
  materializeAgentsSkillsProjection({ root: historicalRoot, outDir: historicalOut, inventory: retirementInventory(skills) });
  // Canonical --update only plans retirements when the output stays inside the
  // source checkout. This scratch directory is not the developer .agents tree.
  withDir(fs.mkdtempSync(path.join(ROOT, '.dhpk-test-scratch-agents-skills-0660-')), (scratch) => {
    const outDir = path.join(scratch, 'skills');
    fs.cpSync(historicalOut, outDir, { recursive: true });
    const before = readReceipt(outDir);
    for (const skill of CONSOLIDATED_0660) {
      const entry = before.entries.find((candidate) => candidate.id === skill.id);
      assert.ok(entry, `${skill.id} must start in the fixture receipt`);
      assert.strictEqual(entry.name, skill.name);
      assert.strictEqual(entry.source, skill.path);
      assert.ok(before.managedPaths.includes(`${skill.name}.md`));
      assert.ok(before.managedPaths.includes(`${skill.name}/SKILL.md`));
      assert.ok(exists(outDir, skill.name, 'SKILL.md'));
    }

    const updated = invokeCli(GENERATOR, ['--repo-root', ROOT, '--out-dir', outDir, '--update']);
    assert.strictEqual(updated.status, 0, outputOf(updated));
    const receipt = readReceipt(outDir);
    for (const skill of CONSOLIDATED_0660) {
      assert.ok(!receipt.entries.some((entry) => entry.id === skill.id), skill.id);
      assert.ok(!receipt.selectedIds.includes(skill.id), skill.id);
      assert.ok(!receipt.managedPaths.includes(`${skill.name}.md`), `${skill.name}.md`);
      assert.ok(!receipt.managedPaths.includes(`${skill.name}/SKILL.md`), `${skill.name}/SKILL.md`);
      assert.strictEqual(exists(outDir, `${skill.name}.md`), false, `${skill.name}.md`);
      assert.strictEqual(exists(outDir, skill.name), false, skill.name);
    }

    const checked = invokeCli(VALIDATOR, ['--repo-root', ROOT, '--out-dir', outDir]);
    assert.strictEqual(checked.status, 0, checked.stderr || checked.stdout);
    assert.match(checked.stdout, /^PASS \[agents-skills\]:/);
    assert.doesNotMatch(outputOf(checked), /unverified ownership/);
  });
}));

// #1344: receipt-less initialization beside third-party entries.
function seedForeignEntries(outDir) {
  put(path.join(outDir, 'gitnexus-cli', 'SKILL.md'), '# third-party\n');
  put(path.join(outDir, 'gitnexus-cli', 'scripts', 'run.sh'), '#!/bin/sh\n');
  fs.chmodSync(path.join(outDir, 'gitnexus-cli', 'scripts', 'run.sh'), 0o755);
  put(path.join(outDir, 'notes.md'), '# notes\n');
}

function withPreserveFixture(prefix, fn) {
  return using([prefix], (root) => {
    const outDir = path.join(root, '.agents', 'skills');
    put(path.join(root, 'manifests', 'distribution-inventory.json'), `${JSON.stringify(retirementInventory([RETIREMENT_ACTIVE]))}\n`);
    put(path.join(root, RETIREMENT_ACTIVE.path, 'SKILL.md'), skillMd(RETIREMENT_ACTIVE.name, 'Active fixture skill.', 'Active skill'));
    seedForeignEntries(outDir);
    return fn({ root, outDir });
  });
}

function assertPreservedInitialization({ root, outDir }, result) {
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /preserved 2 unmanaged entries \(kept as-is\): gitnexus-cli, notes\.md/);
  assert.strictEqual(readText(outDir, 'gitnexus-cli', 'SKILL.md'), '# third-party\n');
  assert.strictEqual(fs.statSync(path.join(outDir, 'gitnexus-cli', 'scripts', 'run.sh')).mode & 0o777, 0o755);
  assert.strictEqual(readText(outDir, 'notes.md'), '# notes\n');
  assert.ok(exists(outDir, RETIREMENT_ACTIVE.name, 'SKILL.md'));
  assert.ok(!JSON.stringify(readReceipt(outDir)).includes('gitnexus'), 'foreign entries stay out of the receipt');
  assert.deepStrictEqual(fs.readdirSync(path.join(root, '.agents')), ['skills']);
}

const listing = (outDir) => fs.readdirSync(outDir, { recursive: true }).sort();

test('gen-agents-skills CLI refuses a receipt-less tree by default and names --preserve-unmanaged', () => withPreserveFixture('dhpk-agents-skills-cli-noreceipt-', (fixture) => {
  const before = listing(fixture.outDir);
  const result = invokeCli(GENERATOR, ['--repo-root', fixture.root, '--update']);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /NO_OWNER_RECEIPT|no \.dhpk-projection\.json receipt/);
  assert.match(result.stderr, /--preserve-unmanaged/);
  assert.deepStrictEqual(listing(fixture.outDir), before);
}));

test('gen-agents-skills CLI --update --preserve-unmanaged initializes beside foreign entries and repeats', () => withPreserveFixture('dhpk-agents-skills-cli-preserve-init-', (fixture) => {
  assertPreservedInitialization(fixture, invokeCli(GENERATOR, ['--repo-root', fixture.root, '--update', '--preserve-unmanaged']));
  assertPreservedInitialization(fixture, invokeCli(GENERATOR, ['--repo-root', fixture.root, '--update']));
  const checked = invokeCli(VALIDATOR, ['--repo-root', fixture.root, '--out-dir', fixture.outDir]);
  assert.strictEqual(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
}));

test('gen-agents-skills CLI --preserve-unmanaged still refuses a reserved-name collision and leaves the tree unchanged', () => withPreserveFixture('dhpk-agents-skills-cli-preserve-collision-', (fixture) => {
  put(path.join(fixture.outDir, RETIREMENT_ACTIVE.name.toUpperCase(), 'SKILL.md'), '# user\n');
  const before = listing(fixture.outDir);
  const result = invokeCli(GENERATOR, ['--repo-root', fixture.root, '--update', '--preserve-unmanaged']);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /OWNERSHIP_REFUSED/);
  assert.deepStrictEqual(listing(fixture.outDir), before);
}));

test('npm run sync:local-skills -- --preserve-unmanaged delivers the option to the generator step', () => withPreserveFixture('dhpk-agents-skills-cli-sync-wrapper-', (fixture) => {
  const npm = (extra) => spawnSync('npm', ['run', '--silent', 'sync:local-skills', '--', '--repo-root', fixture.root, ...extra], { cwd: ROOT, encoding: 'utf8' });
  const refused = npm([]);
  assert.notStrictEqual(refused.status, 0);
  assert.match(refused.stderr, /--preserve-unmanaged/);
  const result = npm(['--preserve-unmanaged']);
  assertPreservedInitialization(fixture, result);
  assert.match(result.stdout, /PASS \[agents-skills\]/, 'the validator step also accepts the forwarded option');
  assertPreservedInitialization(fixture, npm([]));
}));

test('gen-agents-skills CLI rejects --preserve-unmanaged for a consumer projection', () => withPreserveFixture('dhpk-agents-skills-cli-preserve-consumer-', (fixture) => {
  const result = invokeCli(GENERATOR, ['--repo-root', fixture.root, '--project-root', fixture.root, '--preserve-unmanaged']);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /--preserve-unmanaged[^]*(in-checkout|project-root)/);
}));

// ADR-0039: the CLI resolves the official Claude plugin state once and hands the
// result to the publisher. A fake `claude` first on PATH keeps these tests
// independent of the machine that runs them.
function withPluginState(prefix, fn, { payloadFor } = {}) {
  return using([prefix], (tmpRoot) => {
    const root = fs.realpathSync(tmpRoot);
    const projectRoot = path.join(root, 'project');
    const pluginRoot = path.join(root, 'plugin');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(projectRoot);
    fs.mkdirSync(binDir);
    const skillBody = Buffer.from('---\nname: flow-guide\ndescription: fixture\n---\n');
    put(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'dhpk', version: '1.0.0' }));
    put(path.join(pluginRoot, 'skills', 'flow-guide', 'SKILL.md'), skillBody);
    put(path.join(pluginRoot, 'provenance.json'), JSON.stringify({
      schema: 'dhpk.claude-marketplace-catalog.v1',
      selectionDigest: 'fixture',
      publicEntryIds: ['flow-guide'],
      hostOnlyIds: [],
      files: [{
        skillId: 'flow-guide', ownerId: 'flow-guide', sourcePath: 'skills/flow-guide/SKILL.md',
        destination: 'skills/flow-guide/SKILL.md', kind: 'entry', sha256: sha256Of(skillBody),
      }],
    }));
    const payloadPath = path.join(root, 'payload.txt');
    const logPath = path.join(root, 'claude-calls.log');
    const payload = payloadFor ? payloadFor({ pluginRoot, projectRoot }) : 'not json';
    fs.writeFileSync(payloadPath, typeof payload === 'string' ? payload : JSON.stringify(payload));
    const fake = path.join(binDir, 'claude');
    fs.writeFileSync(fake, [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      "fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() })}\\n`);",
      "process.stdout.write(fs.readFileSync(process.env.FAKE_CLAUDE_PAYLOAD, 'utf8'));",
      '',
    ].join('\n'));
    fs.chmodSync(fake, 0o755);
    const env = {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      FAKE_CLAUDE_LOG: logPath,
      FAKE_CLAUDE_PAYLOAD: payloadPath,
    };
    delete env.DHPK_CLAUDE_PLUGIN_STATE;
    return fn({ root, projectRoot, pluginRoot, logPath, env });
  });
}

const enabledPayload = ({ pluginRoot }) => [{ id: 'dhpk@dhpk', version: '1.0.0', scope: 'user', enabled: true, installPath: pluginRoot }];
const projectCli = (fixture, extra = [], envOverrides = {}) => invokeCli(
  GENERATOR, projectArgs(fixture.projectRoot, ...extra), ROOT, { ...fixture.env, ...envOverrides },
);
const claudeCalls = (fixture) => (fs.existsSync(fixture.logPath)
  ? fs.readFileSync(fixture.logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  : []);
const bindingOf = (fixture) => path.join(fixture.projectRoot, '.claude', 'skills', 'flow-guide');

test('testCli_stateFlagInactive_publishesAll', () => withPluginState('dhpk-cli-plugin-inactive-', (fixture) => {
  const result = projectCli(fixture, INACTIVE);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(fs.lstatSync(bindingOf(fixture)).isSymbolicLink());
  assert.strictEqual(claudeCalls(fixture).length, 0, 'the override must skip the Host probe');
  assert.match(result.stdout, /Claude plugin dhpk@dhpk: INACTIVE; withdrew 0, restored 0 project bindings/);
}, { payloadFor: enabledPayload }));

test('testCli_envStateInactive_honored', () => withPluginState('dhpk-cli-plugin-env-', (fixture) => {
  const result = projectCli(fixture, [], { DHPK_CLAUDE_PLUGIN_STATE: 'inactive' });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(fs.lstatSync(bindingOf(fixture)).isSymbolicLink());
  assert.strictEqual(claudeCalls(fixture).length, 0);
  const flagWins = projectCli(fixture, ['--claude-plugin-state', 'auto', '--update'], { DHPK_CLAUDE_PLUGIN_STATE: 'inactive' });
  assert.strictEqual(flagWins.status, 0, flagWins.stderr);
  assert.strictEqual(claudeCalls(fixture).length, 1, 'the flag takes precedence over the environment');
}, { payloadFor: enabledPayload }));

test('testCli_fakeClaudeEnabled_withdrawsAndPrintsSummary', () => withPluginState('dhpk-cli-plugin-enabled-', (fixture) => {
  const seeded = projectCli(fixture, INACTIVE);
  assert.strictEqual(seeded.status, 0, seeded.stderr);
  assert.ok(fs.lstatSync(bindingOf(fixture)).isSymbolicLink());
  const result = projectCli(fixture, ['--update']);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(fs.existsSync(bindingOf(fixture)), false,
    'the identity the enabled plugin provides is no longer bound by the project');
  assert.ok(exists(fixture.projectRoot, '.agents', 'skills', 'flow-guide', 'SKILL.md'));
  assert.match(result.stdout, /Claude plugin dhpk@dhpk: ENABLED; withdrew 1, restored 0 project bindings/);
  const calls = claudeCalls(fixture);
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0].args, ['plugin', 'list', '--json']);
  assert.strictEqual(calls[0].cwd, fs.realpathSync(fixture.projectRoot));
}, { payloadFor: enabledPayload }));

test('testCli_fakeClaudeMalformed_failsWithRecoveryText', () => withPluginState('dhpk-cli-plugin-malformed-', (fixture) => {
  const result = projectCli(fixture);
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /FAIL \[gen-agents-skills\]: Claude plugin state for .* could not be determined/);
  assert.match(result.stderr, /no Claude project binding was changed/);
  assert.match(result.stderr, /--claude-plugin-state inactive/);
  assert.match(result.stderr, /docs\/platform-installation\.md#claude-plugin-and-project-bindings/);
  assert.strictEqual(exists(fixture.projectRoot, '.claude'), false);
}));

test('testCli_hostCodexOnly_doesNotProbe', () => withPluginState('dhpk-cli-plugin-codex-', (fixture) => {
  const result = projectCli(fixture, ['--host', 'codex']);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(claudeCalls(fixture).length, 0);
  assert.doesNotMatch(result.stdout, /Claude plugin dhpk@dhpk/);
}));

test('testCli_invalidStateValue_fails', () => withPluginState('dhpk-cli-plugin-invalid-', (fixture) => {
  const result = projectCli(fixture, ['--claude-plugin-state', 'enabled']);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /--claude-plugin-state/);
  assert.strictEqual(exists(fixture.projectRoot, '.agents'), false);
  const envInvalid = projectCli(fixture, [], { DHPK_CLAUDE_PLUGIN_STATE: 'bogus' });
  assert.strictEqual(envInvalid.status, 1);
  assert.match(envInvalid.stderr, /--claude-plugin-state/);
}));

run('gen-agents-skills');
