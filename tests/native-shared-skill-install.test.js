'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { snapshot: snapshotTree } = require('./_lib/adapter-journal-sweep');
const { syncHostSkillBindings, unbindHostSkills } = require('../scripts/lib/shared-projection-lifecycle');
const { fingerprint } = require('../scripts/lib/distribution-projection-contract');
const {
  validateRelocatableAgentsSkillsProjection,
  rollbackAgentsSkillsProjection,
  materializeRelocatableAgentsSkillsProjection,
} = require('../scripts/lib/project-agent-projection-publisher');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'install-native-shared-skills.js');
const SAMPLE_SKILL = '.agents/skills/dhpk-sample/SKILL.md';
const OTHER_SKILL = '.agents/skills/dhpk-other/SKILL.md';
const RECEIPT = '.agents/.dhpk-installed.json';
const LINK_TARGET = '../../.agents/skills/dhpk-sample';
const UNUSED = { sourceRoot: '/tmp/dhpk-native-shared-unused-source', projectRoot: '/tmp/dhpk-native-shared-unused-project' };

const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
};
const sha = (value) => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const tmpDir = (prefix = 'dhpk-native-shared-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rm = (...dirs) => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const exists = (...parts) => fs.existsSync(path.join(...parts));
const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const readJson = (...parts) => JSON.parse(read(...parts));
const inventoryPath = (sourceRoot) => path.join(sourceRoot, 'manifests', 'distribution-inventory.json');
const readInventory = (sourceRoot) => readJson(inventoryPath(sourceRoot));
const writeJson = (file, value) => write(file, `${JSON.stringify(value, null, 2)}\n`);
const editInventory = (sourceRoot, mutate) => {
  const inventory = readInventory(sourceRoot);
  mutate(inventory);
  writeJson(inventoryPath(sourceRoot), inventory);
  return inventory;
};
const skillMd = (name, description, title) => ['---', `name: ${name}`, `description: ${description}`, '---', '', `# ${title}`, ''].join('\n');
const onlyIds = (inventory, ids) => ({
  ...inventory,
  skills: inventory.skills.filter((entry) => ids.includes(entry.id)),
  project_agent_projection: {
    ...inventory.project_agent_projection,
    profiles: {
      ...inventory.project_agent_projection.profiles,
      'portable-core': { ...inventory.project_agent_projection.profiles['portable-core'], stable_ids: ids },
    },
  },
});
const expectValid = (projectRoot) => {
  const checked = validateRelocatableAgentsSkillsProjection({ projectRoot });
  assert.strictEqual(checked.ok, true, (checked.errors || []).join('\n'));
};
const expectOk = (result) => assert.strictEqual(result.ok, true, result.error && result.error.message);
const sync = (sourceRoot, projectRoot, host, ids, extra = {}) => syncHostSkillBindings({
  sourceRoot, projectRoot, host, selectedStableIds: ids, declaredSelection: true, ...extra,
});

// ADR-0042: a host emits native-link bindings only for an explicit non-PASS override.
function probeRecord(platform, label, status) {
  const adapter = { id: `${platform}-project-discovery`, version: '1.0.0' };
  return {
    stage: 'CONSUMER',
    producer: 'consumer-platform-probe',
    adapter,
    surfaceResults: [{
      surface: `${platform}-project`,
      status,
      adapter,
      commands: [{ cmd: `node scripts/release/consumer-platform-probe.js --platform ${platform}-project`, exitCode: status === 'PASS' ? 0 : 1 }],
      environment: { CI: 'true', DHPK_CONSUMER_PROBE_NETWORK: 'disabled' },
      artifacts: [],
      diagnostics: [],
      reasons: [`bounded ${label} project probe ${status}`],
      checkedClaims: ['project-artifact-structure', `${platform}-project-discovery`, 'consumer-route'],
    }],
  };
}
const codexProbeRecord = (status) => probeRecord('codex', 'Codex', status);
const cursorPassProbe = () => probeRecord('cursor', 'Cursor', 'PASS');

function fixture(cursorSurfaces = ['cursor-sync', 'cursor-plugin', 'codex-sync']) {
  const sourceRoot = tmpDir('dhpk-native-shared-src-');
  write(path.join(sourceRoot, 'skills', 'dhpk-sample', 'SKILL.md'), skillMd('dhpk-sample', 'Sample', 'Sample skill'));
  const host = (surface, shape, id) => ({ surface, evidence_source: 'entry_surfaces', shape, transform: { id, version: '1' } });
  writeJson(inventoryPath(sourceRoot), {
    schema: 'dhpk.distribution-inventory.v2',
    skills: [{ id: 'sample', name: 'dhpk-sample', path: 'skills/dhpk-sample', lifecycle: 'promoted', surfaces: cursorSurfaces }],
    project_agent_projection: {
      schema: 'dhpk.project-agent-projection.v1',
      scope: 'project',
      owner: 'dhpk.project-agent-projection',
      managed_root: '.agents/skills',
      receipt: RECEIPT,
      profiles: {
        'portable-core': {
          version: 'portable-core-v1',
          compatibility_mode: 'portable-core',
          stable_ids: ['sample'],
          hosts: ['agy', 'claude', 'codex', 'cursor'],
        },
      },
      hosts: {
        claude: host('claude-core', 'project-skill-directory', 'claude-project-skill'),
        codex: host('codex-sync', 'project-skill-directory', 'codex-project-skill'),
        cursor: host('cursor-plugin', 'project-skill-directory', 'cursor-project-skill'),
        agy: host('agy-plugin', 'project-skill-direct-file', 'agy-project-direct-file'),
      },
      dependencies: {},
    },
  });
  return sourceRoot;
}

function dualFixture() {
  const sourceRoot = fixture();
  write(path.join(sourceRoot, 'skills', 'dhpk-other', 'SKILL.md'), skillMd('dhpk-other', 'Other', 'Other skill'));
  editInventory(sourceRoot, (inventory) => {
    inventory.skills.push({ id: 'other', name: 'dhpk-other', path: 'skills/dhpk-other', lifecycle: 'promoted', surfaces: ['codex-sync'] });
    inventory.project_agent_projection.profiles['portable-core'].stable_ids = ['other', 'sample'];
  });
  return sourceRoot;
}

const addOverlappingModule = (sourceRoot) => editInventory(sourceRoot, (inventory) => {
  inventory.modules = [{ ...inventory.skills[0], path: 'modules/sample' }];
  inventory.project_agent_projection.profiles['portable-core'].stable_ids = ['skill:sample', 'other'];
});

function hiddenVisibleFixture() {
  const sourceRoot = fixture();
  const renamedVisiblePath = path.join(sourceRoot, 'skills', 'dhpk-visible');
  fs.renameSync(path.join(sourceRoot, 'skills', 'dhpk-sample'), renamedVisiblePath);
  write(path.join(renamedVisiblePath, 'SKILL.md'), skillMd('dhpk-visible', 'Visible Codex skill', 'Visible Codex skill'));
  write(path.join(sourceRoot, 'skills', 'dhpk-hidden', 'SKILL.md'), skillMd('dhpk-hidden', 'Hidden Codex support skill', 'Hidden Codex support skill'));
  editInventory(sourceRoot, (inventory) => {
    inventory.skills[0] = {
      ...inventory.skills[0], id: 'visible', name: 'dhpk-visible', path: 'skills/dhpk-visible', discoveryVisible: true,
    };
    inventory.skills.push({
      id: 'hidden', name: 'dhpk-hidden', path: 'skills/dhpk-hidden', lifecycle: 'promoted', surfaces: ['codex-sync'], discoveryVisible: false,
    });
    inventory.project_agent_projection.profiles['portable-core'].stable_ids = ['hidden', 'visible'];
  });
  return sourceRoot;
}

function seedClaudeAndCodexProjection(sourceRoot, projectRoot, extra = {}) {
  const inventory = editInventory(sourceRoot, (value) => value.skills[0].surfaces.push('claude-core'));
  materializeRelocatableAgentsSkillsProjection({
    sourceRoot,
    projectRoot,
    inventory,
    profileId: 'portable-core',
    requestedHosts: ['claude', 'codex'],
    selectedStableIds: ['sample'],
    declaredSelection: true,
    hostSelections: { claude: ['sample'], codex: ['sample'] },
    ...extra,
  });
  return inventory;
}

function corruptV3ClaudeDiscovery(projectRoot, { target = '../../.agents/skills/dhpk-sample', seal = true } = {}) {
  const receiptPath = path.join(projectRoot, RECEIPT);
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  receipt.hostBindings.claude.discovery.sourceRoot = '.agents/skills';
  receipt.bindings = JSON.parse(JSON.stringify(receipt.hostBindings));
  receipt.bindingPaths.claude = receipt.bindingPaths.claude.map((binding) => ({ ...binding, target }));
  delete receipt.receiptFingerprint;
  if (seal) receipt.receiptFingerprint = sha(receipt);
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  const claudeLink = path.join(projectRoot, '.claude', 'skills', 'dhpk-sample');
  fs.unlinkSync(claudeLink);
  fs.symlinkSync(target, claudeLink, 'dir');
  return { receiptPath, receipt, claudeLink };
}

function withRoots(make, fn) {
  const sourceRoot = make();
  const projectRoot = tmpDir();
  try { return fn(sourceRoot, projectRoot); } finally { rm(sourceRoot, projectRoot); }
}
const st = (name, fn, make = fixture) => test(name, () => withRoots(make, fn));

function expectNativeLink(result, projectRoot, host) {
  const nativeSkill = path.join(projectRoot, `.${host}`, 'skills', 'dhpk-sample');
  assert.ok(exists(projectRoot, SAMPLE_SKILL));
  assert.ok(fs.lstatSync(nativeSkill).isSymbolicLink());
  assert.strictEqual(fs.readlinkSync(nativeSkill), LINK_TARGET);
  assert.strictEqual(result.receipt.hostBindings[host].bindingShape, 'native-link');
  assert.deepStrictEqual(result.receipt.bindingPaths[host], [{ path: `.${host}/skills/dhpk-sample`, target: LINK_TARGET }]);
}

st('syncHostSkillBindings materializes shared skills and Cursor native-link bindings', (sourceRoot, projectRoot) => {
  expectNativeLink(sync(sourceRoot, projectRoot, 'cursor', ['sample']), projectRoot, 'cursor');
});

st('syncHostSkillBindings records direct bindings when a PASS probe record is injected', (sourceRoot, projectRoot) => {
  const result = sync(sourceRoot, projectRoot, 'cursor', ['sample'], { consumerEvidence: cursorPassProbe() });
  assert.strictEqual(result.receipt.hostBindings.cursor.bindingShape, 'direct');
  assert.deepStrictEqual(result.receipt.bindingPaths.cursor || [], []);
  assert.ok(!exists(projectRoot, '.cursor', 'skills', 'dhpk-sample'));
  assert.ok(exists(projectRoot, SAMPLE_SKILL));
});

test('syncHostSkillBindings rejects an unsupported Host', () => {
  assert.throws(
    () => syncHostSkillBindings({ ...UNUSED, host: 'claude', selectedStableIds: ['sample'] }),
    /unsupported native shared-skill Host/,
  );
});

for (const scenario of ['initial selection', 'prior Host selection', 'remaining Host selection']) {
  st(`native shared lifecycle treats ${scenario} as a skill when a module shares its ID`, (sourceRoot, projectRoot) => {
    if (scenario === 'initial selection') addOverlappingModule(sourceRoot);
    let result = sync(sourceRoot, projectRoot, 'cursor', ['sample']);
    if (scenario !== 'initial selection') {
      if (scenario === 'prior Host selection') addOverlappingModule(sourceRoot);
      result = sync(sourceRoot, projectRoot, 'codex', ['other']);
      if (scenario === 'remaining Host selection') {
        addOverlappingModule(sourceRoot);
        result = unbindHostSkills({ sourceRoot, projectRoot, host: 'codex' });
        expectOk(result);
        assert.strictEqual(result.receipt.hostBindings.codex, undefined);
      } else {
        assert.deepStrictEqual(result.receipt.hostBindings.codex.selectedStableIds, ['other']);
        assert.ok(exists(projectRoot, OTHER_SKILL));
      }
    }
    assert.deepStrictEqual(result.receipt.hostBindings.cursor.selectedStableIds, ['sample']);
    const expectedIds = scenario === 'prior Host selection' ? ['other', 'sample'] : ['sample'];
    assert.deepStrictEqual(result.receipt.selectedIds, expectedIds);
    assert.deepStrictEqual(result.receipt.emittedIds, expectedIds);
    assert.deepStrictEqual(result.receipt.entries.map((entry) => entry.stableId).sort(), expectedIds);
    assert.ok(read(projectRoot, SAMPLE_SKILL).includes('# Sample skill'));
    assert.strictEqual(fs.readlinkSync(path.join(projectRoot, '.cursor/skills/dhpk-sample')), LINK_TARGET);
    expectValid(projectRoot);
  }, dualFixture);
}

st('syncHostSkillBindings binds Codex directly to the Shared Project Projection by default', (sourceRoot, projectRoot) => {
  const result = sync(sourceRoot, projectRoot, 'codex', ['sample'], { env: {} });
  assert.ok(exists(projectRoot, SAMPLE_SKILL));
  assert.ok(!exists(projectRoot, '.codex', 'skills', 'dhpk-sample'));
  assert.strictEqual(result.receipt.hostBindings.codex.bindingShape, 'direct');
  assert.deepStrictEqual(result.receipt.bindingPaths.codex || [], []);
});

st('syncHostSkillBindings materializes Codex native-link bindings for a non-PASS override', (sourceRoot, projectRoot) => {
  expectNativeLink(sync(sourceRoot, projectRoot, 'codex', ['sample'], { consumerEvidence: codexProbeRecord('FAIL') }), projectRoot, 'codex');
});

st('syncHostSkillBindings unions shared skills and preserves the first Host bindings', (sourceRoot, projectRoot) => {
  const cursor = sync(sourceRoot, projectRoot, 'cursor', ['sample']);
  const cursorBindings = JSON.parse(JSON.stringify(cursor.receipt.hostBindings.cursor));
  const cursorPaths = JSON.parse(JSON.stringify(cursor.receipt.bindingPaths.cursor));
  const second = sync(sourceRoot, projectRoot, 'codex', ['other']);
  assert.ok(exists(projectRoot, SAMPLE_SKILL));
  assert.ok(exists(projectRoot, OTHER_SKILL));
  assert.ok(fs.lstatSync(path.join(projectRoot, '.cursor', 'skills', 'dhpk-sample')).isSymbolicLink());
  assert.ok(!exists(projectRoot, '.codex', 'skills', 'dhpk-other'));
  assert.strictEqual(second.receipt.hostBindings.codex.bindingShape, 'direct');
  assert.ok(!exists(projectRoot, '.cursor', 'skills', 'dhpk-other'));
  assert.ok(!exists(projectRoot, '.codex', 'skills', 'dhpk-sample'));
  assert.deepStrictEqual(second.receipt.hostBindings.cursor, cursorBindings);
  assert.deepStrictEqual(second.receipt.bindingPaths.cursor, cursorPaths);
  assert.deepStrictEqual(second.receipt.hostBindings.codex.selectedStableIds, ['other']);
  const again = sync(sourceRoot, projectRoot, 'codex', ['other']);
  assert.deepStrictEqual(again.receipt.hostBindings.cursor, cursorBindings);
  assert.deepStrictEqual(again.receipt.hostBindings.codex.selectedStableIds, ['other']);
}, dualFixture);

st('syncHostSkillBindings keeps a hidden Codex skill materialized across another Host lifecycle', (sourceRoot, projectRoot) => {
  const hiddenSkill = path.join(projectRoot, '.agents', 'skills', 'dhpk-hidden', 'SKILL.md');
  const visibleSkill = path.join(projectRoot, '.agents', 'skills', 'dhpk-visible', 'SKILL.md');
  const foreignSkill = path.join(projectRoot, '.agents', 'skills', 'user-owned', 'README.md');
  const codex = sync(sourceRoot, projectRoot, 'codex', ['hidden', 'visible']);
  assert.deepStrictEqual(codex.receipt.hostBindings.codex.selectedStableIds, ['hidden', 'visible']);
  assert.deepStrictEqual(codex.receipt.hostBindings.codex.bindings.map((binding) => binding.stableId), ['visible']);
  assert.ok(fs.existsSync(hiddenSkill), 'Codex hidden selection should be materialized initially');

  write(foreignSkill, '# User-owned skill\n');
  const cursor = sync(sourceRoot, projectRoot, 'cursor', ['visible']);
  assert.deepStrictEqual(cursor.receipt.hostBindings.codex.selectedStableIds, ['hidden', 'visible']);
  assert.ok(fs.existsSync(hiddenSkill), 'installing Cursor should retain the selected Codex hidden skill');
  assert.ok(fs.existsSync(visibleSkill), 'installing Cursor should retain the visible skill');
  assert.strictEqual(fs.readFileSync(foreignSkill, 'utf8'), '# User-owned skill\n');

  expectOk(unbindHostSkills({ sourceRoot, projectRoot, host: 'cursor' }));
  assert.ok(fs.existsSync(hiddenSkill), 'removing Cursor should retain the selected Codex hidden skill');
  assert.ok(fs.existsSync(visibleSkill), 'removing Cursor should retain the visible skill');
  assert.strictEqual(fs.readFileSync(foreignSkill, 'utf8'), '# User-owned skill\n');
}, hiddenVisibleFixture);

st('syncHostSkillBindings recreates missing Host dests without --update', (sourceRoot, projectRoot) => {
  const options = { consumerEvidence: codexProbeRecord('FAIL') };
  sync(sourceRoot, projectRoot, 'codex', ['sample'], options);
  const nativeSkill = path.join(projectRoot, '.codex', 'skills', 'dhpk-sample');
  fs.rmSync(nativeSkill, { force: true });
  const again = sync(sourceRoot, projectRoot, 'codex', ['sample'], options);
  assert.ok(fs.lstatSync(nativeSkill).isSymbolicLink());
  assert.strictEqual(fs.readlinkSync(nativeSkill), LINK_TARGET);
  assert.deepStrictEqual(again.receipt.hostBindings.codex.selectedStableIds, ['sample']);
});

st('unbindHostSkills drops one Host and keeps skills the other Host still binds', (sourceRoot, projectRoot) => {
  sync(sourceRoot, projectRoot, 'cursor', ['sample']);
  sync(sourceRoot, projectRoot, 'codex', ['other']);
  const receiptPath = path.join(projectRoot, RECEIPT);
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  const cursorBinding = { ...receipt.hostBindings.cursor, selectedStableIds: ['other', 'sample'], emittedStableIds: ['sample'] };
  const { receiptFingerprint: previousFingerprint, ...payload } = receipt;
  const hostBindings = { ...payload.hostBindings, cursor: cursorBinding };
  const expanded = { ...payload, hostBindings, bindings: hostBindings };
  writeJson(receiptPath, { ...expanded, receiptFingerprint: sha(expanded) });
  expectValid(projectRoot);
  write(path.join(projectRoot, '.agents', 'skills', 'foreign', 'README.md'), '# keep\n');
  const result = unbindHostSkills({ sourceRoot, projectRoot, host: 'cursor' });
  expectOk(result);
  assert.ok(!exists(projectRoot, '.cursor', 'skills', 'dhpk-sample'));
  assert.ok(!exists(projectRoot, SAMPLE_SKILL));
  assert.ok(exists(projectRoot, OTHER_SKILL));
  assert.ok(!exists(projectRoot, '.codex', 'skills', 'dhpk-other'));
  assert.strictEqual(read(projectRoot, '.agents/skills/foreign/README.md'), '# keep\n');
  assert.strictEqual(result.receipt.hostBindings.cursor, undefined);
  assert.deepStrictEqual(result.receipt.hostBindings.codex.selectedStableIds, ['other']);
  expectValid(projectRoot);
}, dualFixture);

test('unbindHostSkills rejects invalid current inventories before retirement removal', () => {
  const mutations = [
    (inventory) => ({ ...inventory, skills: [], project_agent_projection: { ...inventory.project_agent_projection, profiles: {} } }),
    (inventory) => ({ ...inventory, skills: inventory.skills.filter((entry) => entry.id === 'other'), project_agent_projection: { ...inventory.project_agent_projection, profiles: {} } }),
    (inventory) => ({ ...inventory, skills: inventory.skills.map((entry) => ({ ...entry, path: undefined })) }),
    (inventory) => ({ ...inventory, skills: inventory.skills.filter((entry) => entry.id === 'other') }),
    (inventory) => ({ ...inventory, skills: [...inventory.skills, inventory.skills[0]] }),
  ];
  for (const mutate of mutations) {
    withRoots(dualFixture, (sourceRoot, projectRoot) => {
      sync(sourceRoot, projectRoot, 'cursor', ['sample']);
      sync(sourceRoot, projectRoot, 'codex', ['sample']);
      const beforeReceipt = read(projectRoot, RECEIPT);
      const beforeSkill = read(projectRoot, SAMPLE_SKILL);
      write(path.join(projectRoot, '.agents', 'skills', 'foreign', 'README.md'), '# keep\n');
      assert.throws(() => unbindHostSkills({ sourceRoot, projectRoot, host: 'codex', inventory: mutate(readInventory(sourceRoot)) }));
      assert.strictEqual(read(projectRoot, RECEIPT), beforeReceipt);
      assert.strictEqual(read(projectRoot, SAMPLE_SKILL), beforeSkill);
      assert.strictEqual(fs.readlinkSync(path.join(projectRoot, '.cursor', 'skills', 'dhpk-sample')), LINK_TARGET);
      assert.ok(!exists(projectRoot, '.codex', 'skills', 'dhpk-sample'));
      assert.strictEqual(read(projectRoot, '.agents/skills/foreign/README.md'), '# keep\n');
    });
  }
});

st('syncHostSkillBindings prunes retired selections while preserving another Host active bindings', (sourceRoot, projectRoot) => {
  syncHostSkillBindings({ sourceRoot, projectRoot, host: 'cursor', selectedStableIds: ['sample', 'other'] });
  const receiptPath = path.join(projectRoot, RECEIPT);
  const previous = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  previous.hostBindings.cursor.discovery.paths.push('.cursor/skills/dhpk-sample.md', '.cursor/custom/keep');
  previous.bindings = previous.hostBindings;
  delete previous.receiptFingerprint;
  previous.receiptFingerprint = fingerprint(previous);
  write(receiptPath, JSON.stringify(previous));
  write(path.join(projectRoot, '.cursor', 'custom', 'keep'), '# consumer-owned\n');
  writeJson(inventoryPath(sourceRoot), onlyIds(readInventory(sourceRoot), ['other']));

  const result = syncHostSkillBindings({ sourceRoot, projectRoot, host: 'codex', selectedStableIds: ['other'], update: true });
  const cursor = result.receipt.hostBindings.cursor;
  assert.deepStrictEqual(result.receipt.selectedIds, ['other']);
  assert.deepStrictEqual(result.receipt.emittedIds, ['other']);
  assert.deepStrictEqual(cursor.selectedStableIds, ['other']);
  assert.deepStrictEqual(cursor.emittedStableIds, ['other']);
  assert.deepStrictEqual(cursor.bindings.map((binding) => binding.stableId), ['other']);
  assert.deepStrictEqual(result.receipt.bindingPaths.cursor, [{ path: '.cursor/skills/dhpk-other', target: '../../.agents/skills/dhpk-other' }]);
  assert.ok(cursor.discovery.paths.includes('.cursor/custom/keep'));
  assert.ok(!cursor.discovery.paths.includes('.cursor/skills/dhpk-sample.md'));
  assert.strictEqual(read(projectRoot, '.cursor/custom/keep'), '# consumer-owned\n');
  assert.ok(fs.lstatSync(path.join(projectRoot, '.cursor', 'skills', 'dhpk-other')).isSymbolicLink());
  expectValid(projectRoot);
}, dualFixture);

st('unbindHostSkills prunes a retired skill when removing an unbound Host', (sourceRoot, projectRoot) => {
  const foreignFile = path.join(projectRoot, '.agents', 'skills', 'user-owned', 'README.md');
  sync(sourceRoot, projectRoot, 'cursor', ['sample', 'other']);
  writeJson(inventoryPath(sourceRoot), onlyIds(readInventory(sourceRoot), ['other']));
  write(foreignFile, '# keep\n');

  const result = unbindHostSkills({ sourceRoot, projectRoot, host: 'codex' });
  const cursor = result.receipt.hostBindings.cursor;
  expectOk(result);
  assert.ok(!exists(projectRoot, '.cursor', 'skills', 'dhpk-sample'));
  assert.ok(!exists(projectRoot, SAMPLE_SKILL));
  assert.ok(fs.lstatSync(path.join(projectRoot, '.cursor', 'skills', 'dhpk-other')).isSymbolicLink());
  assert.ok(exists(projectRoot, OTHER_SKILL));
  assert.strictEqual(fs.readFileSync(foreignFile, 'utf8'), '# keep\n');
  assert.deepStrictEqual(result.receipt.selectedIds, ['other']);
  assert.deepStrictEqual(result.receipt.emittedIds, ['other']);
  assert.deepStrictEqual(result.receipt.entries.map((entry) => entry.stableId), ['other']);
  assert.deepStrictEqual(cursor.selectedStableIds, ['other']);
  assert.deepStrictEqual(cursor.emittedStableIds, ['other']);
  assert.deepStrictEqual(cursor.bindings.map((binding) => binding.stableId), ['other']);
  assert.deepStrictEqual(result.receipt.bindingPaths.cursor, [{ path: '.cursor/skills/dhpk-other', target: '../../.agents/skills/dhpk-other' }]);
  assert.ok(result.receipt.managedPaths.every((managedPath) => !managedPath.includes('dhpk-sample')));
  expectValid(projectRoot);
}, dualFixture);

st('retirement reconciliation keeps hidden skills and independent Claude discovery with an empty remaining Host', (sourceRoot, projectRoot) => {
  const initial = readInventory(sourceRoot);
  const inventory = { ...initial, skills: initial.skills.map((entry) => ({ ...entry, surfaces: [...entry.surfaces, 'claude-core'] })) };
  write(path.join(sourceRoot, 'skills', 'dhpk-retired', 'SKILL.md'), '---\nname: dhpk-retired\ndescription: Retired\n---\n# Retired\n');
  const oldInventory = {
    ...inventory,
    skills: [...inventory.skills, { id: 'retired', name: 'dhpk-retired', path: 'skills/dhpk-retired', lifecycle: 'promoted', surfaces: ['agy-plugin', 'cursor-plugin', 'codex-sync'] }],
    project_agent_projection: {
      ...inventory.project_agent_projection,
      profiles: { 'portable-core': { ...inventory.project_agent_projection.profiles['portable-core'], stable_ids: ['hidden', 'retired', 'visible'] } },
    },
  };
  const previous = materializeRelocatableAgentsSkillsProjection({
    sourceRoot, projectRoot, inventory: oldInventory, requestedHosts: ['agy', 'claude', 'codex', 'cursor'],
    declaredSelection: true, selectedStableIds: ['hidden', 'retired', 'visible'],
    hostSelections: { agy: ['retired'], claude: ['visible'], codex: ['hidden', 'visible'], cursor: ['retired'] },
  });
  const result = unbindHostSkills({ sourceRoot, projectRoot, inventory, host: 'cursor' });
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.receipt.emittedIds, ['hidden', 'visible']);
  assert.deepStrictEqual(result.receipt.hostBindings.agy.emittedStableIds, []);
  assert.strictEqual(result.receipt.bindingPaths.agy, undefined);
  assert.deepStrictEqual(result.receipt.hostBindings.codex.emittedStableIds, ['hidden', 'visible']);
  assert.deepStrictEqual(result.receipt.hostBindings.claude.emittedStableIds, ['visible']);
  assert.deepStrictEqual(result.receipt.hostBindings.claude.discovery.paths, ['.claude/skills/dhpk-visible']);
  assert.strictEqual(result.receipt.hostBindings.codex.bindingShape, previous.receipt.hostBindings.codex.bindingShape);
  assert.ok(exists(projectRoot, '.agents/skills/dhpk-hidden/SKILL.md'));
  assert.ok(!exists(projectRoot, '.claude', 'skills', 'dhpk-hidden'));
  expectValid(projectRoot);
}, hiddenVisibleFixture);

st('retirement reconciliation prunes selected-only IDs without reclassifying direct bindings', (sourceRoot, projectRoot) => {
  const oldInventory = readInventory(sourceRoot);
  const installed = materializeRelocatableAgentsSkillsProjection({
    sourceRoot, projectRoot, inventory: oldInventory, requestedHosts: ['cursor'],
    cursorBinding: { bindingShape: 'direct', reason: 'verified-consumer-discovery' },
  });
  assert.deepStrictEqual(installed.receipt.hostBindings.cursor.selectedStableIds, ['other', 'sample']);
  assert.deepStrictEqual(installed.receipt.hostBindings.cursor.emittedStableIds, ['sample']);
  assert.deepStrictEqual(installed.receipt.entries.map((entry) => entry.stableId), ['sample']);
  const result = unbindHostSkills({ sourceRoot, projectRoot, inventory: onlyIds(oldInventory, ['sample']), host: 'codex' });
  const cursor = result.receipt.hostBindings.cursor;
  assert.deepStrictEqual(cursor.selectedStableIds, ['sample']);
  assert.deepStrictEqual(cursor.emittedStableIds, ['sample']);
  assert.strictEqual(cursor.bindingShape, 'direct');
  assert.strictEqual(cursor.bindingReason, 'verified-consumer-discovery');
  assert.deepStrictEqual(result.receipt.bindingPaths.cursor, []);
  assert.ok(!exists(projectRoot, '.cursor', 'skills', 'dhpk-sample'));
  expectValid(projectRoot);
}, dualFixture);

st('unbindHostSkills removes an entirely retired projection using a valid current profile', (sourceRoot, projectRoot) => {
  sync(sourceRoot, projectRoot, 'cursor', ['sample']);
  const inventory = onlyIds(readInventory(sourceRoot), ['other']);
  write(path.join(projectRoot, '.agents', 'skills', 'foreign', 'README.md'), '# keep\n');
  const result = unbindHostSkills({ sourceRoot, projectRoot, host: 'codex', inventory });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.state, 'REMOVED');
  assert.ok(!exists(projectRoot, RECEIPT));
  assert.ok(!exists(projectRoot, '.agents', 'skills', 'dhpk-sample'));
  assert.ok(!exists(projectRoot, '.cursor', 'skills', 'dhpk-sample'));
  assert.strictEqual(read(projectRoot, '.agents/skills/foreign/README.md'), '# keep\n');
}, dualFixture);

test('retirement reconciliation preserves rollback and blocks modified retired assets', () => {
  for (const damage of ['none', 'content', 'link']) {
    withRoots(dualFixture, (sourceRoot, projectRoot) => {
      sync(sourceRoot, projectRoot, 'cursor', ['sample', 'other']);
      sync(sourceRoot, projectRoot, 'codex', ['other']);
      const inventory = onlyIds(readInventory(sourceRoot), ['other']);
      const receiptPath = path.join(projectRoot, RECEIPT);
      const retiredFile = path.join(projectRoot, SAMPLE_SKILL);
      const retiredLink = path.join(projectRoot, '.cursor', 'skills', 'dhpk-sample');
      if (damage === 'content') fs.appendFileSync(retiredFile, '\nUser edit\n');
      if (damage === 'link') {
        fs.unlinkSync(retiredLink);
        fs.symlinkSync('../../foreign', retiredLink);
      }
      const beforeReceipt = fs.readFileSync(receiptPath, 'utf8');
      const beforeContent = fs.readFileSync(retiredFile, 'utf8');
      const beforeLink = fs.readlinkSync(retiredLink);
      if (damage !== 'none') {
        assert.throws(() => unbindHostSkills({ sourceRoot, projectRoot, inventory, host: 'codex' }));
        assert.strictEqual(fs.readFileSync(receiptPath, 'utf8'), beforeReceipt);
        assert.strictEqual(fs.readFileSync(retiredFile, 'utf8'), beforeContent);
        assert.strictEqual(fs.readlinkSync(retiredLink), beforeLink);
        return;
      }
      const result = unbindHostSkills({ sourceRoot, projectRoot, inventory, host: 'codex' });
      assert.strictEqual(result.ok, true);
      assert.deepStrictEqual(Object.keys(result.receipt.hostBindings), ['cursor']);
      assert.deepStrictEqual(result.receipt.hostBindings.cursor.emittedStableIds, ['other']);
      rm(sourceRoot);
      const restored = rollbackAgentsSkillsProjection({ projectRoot });
      assert.strictEqual(restored.ok, true, JSON.stringify(restored.error));
      assert.strictEqual(fs.readFileSync(retiredFile, 'utf8'), beforeContent);
      assert.strictEqual(fs.readlinkSync(retiredLink), beforeLink);
      expectValid(projectRoot);
      assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(receiptPath, 'utf8')).hostBindings).sort(), ['codex', 'cursor']);
    });
  }
});

st('unbindHostSkills fails closed when remaining shared content was modified', (sourceRoot, projectRoot) => {
  sync(sourceRoot, projectRoot, 'cursor', ['sample']);
  sync(sourceRoot, projectRoot, 'codex', ['other']);
  fs.appendFileSync(path.join(projectRoot, OTHER_SKILL), '\n# edited\n');
  assert.throws(() => unbindHostSkills({ sourceRoot, projectRoot, host: 'cursor' }), /modified|fingerprint|ownership/i);
  assert.ok(exists(projectRoot, '.cursor', 'skills', 'dhpk-sample'));
  assert.ok(exists(projectRoot, OTHER_SKILL));
}, dualFixture);

st('unbindHostSkills blocks a corrupt receipt and leaves the install in place', (sourceRoot, projectRoot) => {
  sync(sourceRoot, projectRoot, 'codex', ['sample']);
  const receipt = path.join(projectRoot, RECEIPT);
  assert.ok(exists(projectRoot, SAMPLE_SKILL));
  fs.writeFileSync(receipt, '{ corrupted receipt');
  const result = unbindHostSkills({ sourceRoot, projectRoot, host: 'codex' });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.state, 'BLOCKED');
  assert.strictEqual(result.code, 'INVALID_RECEIPT');
  assert.ok(exists(projectRoot, SAMPLE_SKILL));
  assert.strictEqual(fs.readFileSync(receipt, 'utf8'), '{ corrupted receipt');
});

st('syncHostSkillBindings repairs a fingerprint-valid v3 Claude discovery defect', (sourceRoot, projectRoot) => {
  const inventory = seedClaudeAndCodexProjection(sourceRoot, projectRoot);
  const corrupted = corruptV3ClaudeDiscovery(projectRoot);
  const { receiptFingerprint, ...payload } = corrupted.receipt;
  assert.strictEqual(receiptFingerprint, sha(payload));
  assert.strictEqual(validateRelocatableAgentsSkillsProjection({ projectRoot }).ok, false);

  const result = sync(sourceRoot, projectRoot, 'cursor', ['sample'], { inventory });

  assert.strictEqual(result.receipt.hostBindings.claude.discovery.sourceRoot, '.agents/claude-skills');
  assert.deepStrictEqual(result.receipt.bindingPaths.claude, [{
    path: '.claude/skills/dhpk-sample',
    target: '../../.agents/claude-skills/dhpk-sample',
  }]);
  assert.strictEqual(fs.readlinkSync(corrupted.claudeLink), '../../.agents/claude-skills/dhpk-sample');
  const { receiptFingerprint: repairedFingerprint, ...repairedPayload } = result.receipt;
  assert.strictEqual(repairedFingerprint, sha(repairedPayload));
  assert.strictEqual(validateRelocatableAgentsSkillsProjection({ projectRoot }).ok, true);
});

st('unbindHostSkills repairs Claude discovery while removing another Host', (sourceRoot, projectRoot) => {
  const inventory = seedClaudeAndCodexProjection(sourceRoot, projectRoot);
  const corrupted = corruptV3ClaudeDiscovery(projectRoot);
  const result = unbindHostSkills({ sourceRoot, projectRoot, inventory, host: 'codex' });

  expectOk(result);
  assert.strictEqual(result.receipt.hostBindings.codex, undefined);
  assert.strictEqual(result.receipt.hostBindings.claude.discovery.sourceRoot, '.agents/claude-skills');
  assert.deepStrictEqual(result.receipt.bindingPaths.claude, [{
    path: '.claude/skills/dhpk-sample',
    target: '../../.agents/claude-skills/dhpk-sample',
  }]);
  assert.strictEqual(fs.readlinkSync(corrupted.claudeLink), '../../.agents/claude-skills/dhpk-sample');
  assert.strictEqual(validateRelocatableAgentsSkillsProjection({ projectRoot }).ok, true);
});

st('unbindHostSkills reports ABSENT only when the receipt is missing', (sourceRoot, projectRoot) => {
  const result = unbindHostSkills({ sourceRoot, projectRoot, host: 'codex' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.state, 'ABSENT');
  assert.deepStrictEqual(result.removedPaths, []);
});

st('unbindHostSkills blocks a non-file receipt without removing skills', (sourceRoot, projectRoot) => {
  sync(sourceRoot, projectRoot, 'codex', ['sample']);
  const receipt = path.join(projectRoot, RECEIPT);
  fs.rmSync(receipt);
  fs.mkdirSync(receipt);
  const result = unbindHostSkills({ sourceRoot, projectRoot, host: 'codex' });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.state, 'BLOCKED');
  assert.strictEqual(result.code, 'INVALID_RECEIPT');
  assert.ok(exists(projectRoot, SAMPLE_SKILL));
  assert.ok(fs.statSync(receipt).isDirectory());
});

st('unbindHostSkills removes shared content when the last Host unbinds', (sourceRoot, projectRoot) => {
  sync(sourceRoot, projectRoot, 'codex', ['sample']);
  write(path.join(projectRoot, '.agents', 'skills', 'foreign', 'keep.md'), '# keep\n');
  expectOk(unbindHostSkills({ sourceRoot, projectRoot, host: 'codex' }));
  assert.ok(!exists(projectRoot, '.codex', 'skills', 'dhpk-sample'));
  assert.ok(!exists(projectRoot, SAMPLE_SKILL));
  assert.ok(!exists(projectRoot, RECEIPT));
  assert.strictEqual(read(projectRoot, '.agents/skills/foreign/keep.md'), '# keep\n');
});

test('unbindHostSkills rejects an unsupported Host', () => {
  assert.throws(() => unbindHostSkills({ ...UNUSED, host: 'claude' }), /unsupported native shared-skill Host/);
});

// ---- install-native-shared-skills CLI suite ----

const cliFixture = () => fixture(['cursor-sync', 'cursor-plugin']);
const cst = (name, fn) => st(name, fn, cliFixture);
const invoke = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 20000 });
const installArgs = (sourceRoot, projectRoot, host, extra = []) => [
  'install', '--source', sourceRoot, '--project-root', projectRoot, '--host', host,
  '--selected-id', 'sample', '--declared-selection', ...extra, '--json',
];
const uninstallArgs = (sourceRoot, projectRoot, host) => [
  'uninstall', '--source', sourceRoot, '--project-root', projectRoot, '--host', host, '--json',
];
const out = (result) => `${result.stdout}\n${result.stderr}`;
const expectCli = (result, status = 0) => assert.strictEqual(result.status, status, out(result));

cst('CLI uninstall of a corrupt receipt exits non-zero and does not report ABSENT', (sourceRoot, projectRoot) => {
  expectCli(invoke(installArgs(sourceRoot, projectRoot, 'cursor')));
  const receipt = path.join(projectRoot, RECEIPT);
  fs.writeFileSync(receipt, '{ corrupted receipt');
  const removed = invoke(uninstallArgs(sourceRoot, projectRoot, 'cursor'));
  assert.notStrictEqual(removed.status, 0, removed.stdout);
  const report = JSON.parse(removed.stdout);
  assert.strictEqual(report.ok, false);
  assert.strictEqual(report.state, 'BLOCKED');
  assert.ok(exists(projectRoot, SAMPLE_SKILL));
  assert.strictEqual(fs.readFileSync(receipt, 'utf8'), '{ corrupted receipt');
  assert.ok(!/ABSENT/.test(removed.stdout), removed.stdout);
  assert.ok(!/uninstalled/.test(out(removed)), out(removed));
});

cst('CLI installs Cursor native-link bindings from a declared selection', (sourceRoot, projectRoot) => {
  const result = invoke(installArgs(sourceRoot, projectRoot, 'cursor'));
  expectCli(result);
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.ok, true);
  assert.strictEqual(report.bindingShape, 'native-link');
  assert.deepStrictEqual(report.selectedIds, ['sample']);
  const nativeSkill = path.join(projectRoot, '.cursor', 'skills', 'dhpk-sample');
  assert.ok(fs.lstatSync(nativeSkill).isSymbolicLink());
  assert.strictEqual(fs.readlinkSync(nativeSkill), LINK_TARGET);
});

test('CLI usage fails closed when each required install argument is missing', () => {
  const sourceRoot = cliFixture();
  try {
    const bareInstall = invoke(['install', '--json']);
    assert.notStrictEqual(bareInstall.status, 0, out(bareInstall));
    assert.match(out(bareInstall), /usage: install-native-shared-skills/);
    for (const { name, option } of [
      { name: 'source', option: '--source' },
      { name: 'project root', option: '--project-root' },
      { name: 'selected id', option: '--selected-id' },
    ]) {
      const projectRoot = tmpDir(`dhpk-install-native-missing-${name.replaceAll(' ', '-')}-`);
      const args = installArgs(sourceRoot, projectRoot, 'cursor');
      const index = args.indexOf(option);
      assert.notStrictEqual(index, -1, `could not find ${name} argument`);
      args.splice(index, 2);
      try {
        const result = invoke(args);
        assert.notStrictEqual(result.status, 0, `${name}: ${out(result)}`);
        assert.match(out(result), /usage: install-native-shared-skills/);
        assert.deepStrictEqual(fs.readdirSync(projectRoot), [], `${name} failure mutated the project`);
      } finally {
        rm(projectRoot);
      }
    }
  } finally {
    rm(sourceRoot);
  }
});

cst('CLI explains how to resolve a conflicting skill symlink', (sourceRoot, projectRoot) => {
  fs.mkdirSync(path.join(projectRoot, '.agents', 'skills'), { recursive: true });
  fs.symlinkSync(sourceRoot, path.join(projectRoot, '.agents', 'skills', 'dhpk-sample'));
  const result = invoke(installArgs(sourceRoot, projectRoot, 'cursor'));
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /conflicting skill symlink|symlink at candidate/i);
  assert.match(result.stderr, /remove|adopt/i);
  assert.ok(fs.lstatSync(path.join(projectRoot, '.agents', 'skills', 'dhpk-sample')).isSymbolicLink());
});

cst('CLI classify and install honor an injected Cursor PASS probe record', (sourceRoot, projectRoot) => {
  const evidence = path.join(projectRoot, 'cursor-probe.json');
  write(evidence, `${JSON.stringify(cursorPassProbe())}\n`);
  const classified = invoke(['classify', '--json', '--consumer-evidence', evidence]);
  expectCli(classified);
  const classification = JSON.parse(classified.stdout);
  assert.strictEqual(classification.bindingShape, 'direct');
  assert.match(String(classification.reason || ''), /PASS/i);

  const result = invoke(installArgs(sourceRoot, projectRoot, 'cursor', ['--consumer-evidence', evidence]));
  expectCli(result);
  assert.strictEqual(JSON.parse(result.stdout).bindingShape, 'direct');
  assert.ok(!exists(projectRoot, '.cursor', 'skills', 'dhpk-sample'));
});

cst('CLI classify --host codex honors Codex PASS and ignores Cursor PASS', (sourceRoot, projectRoot) => {
  const codexEvidence = path.join(projectRoot, 'codex-probe.json');
  const cursorEvidence = path.join(projectRoot, 'cursor-probe.json');
  write(codexEvidence, `${JSON.stringify(probeRecord('codex', 'Codex', 'PASS'))}\n`);
  write(cursorEvidence, `${JSON.stringify(cursorPassProbe())}\n`);
  const classified = invoke(['classify', '--json', '--host', 'codex', '--consumer-evidence', codexEvidence]);
  expectCli(classified);
  assert.strictEqual(JSON.parse(classified.stdout).bindingShape, 'direct');
  const ignored = invoke(['classify', '--json', '--host', 'codex', '--consumer-evidence', cursorEvidence]);
  expectCli(ignored);
  assert.strictEqual(JSON.parse(ignored.stdout).bindingShape, 'native-link');
});

cst('CLI installs Codex native-link bindings from a declared selection only for a non-PASS override', (sourceRoot, projectRoot) => {
  const directRoot = tmpDir('dhpk-install-native-codex-direct-');
  const evidence = path.join(sourceRoot, 'codex-probe.json');
  try {
    write(evidence, `${JSON.stringify(codexProbeRecord('FAIL'))}\n`);
    const direct = invoke(installArgs(sourceRoot, directRoot, 'codex'));
    expectCli(direct);
    assert.strictEqual(JSON.parse(direct.stdout).bindingShape, 'direct');
    assert.ok(!exists(directRoot, '.codex', 'skills', 'dhpk-sample'));
    const result = invoke(installArgs(sourceRoot, projectRoot, 'codex', ['--consumer-evidence', evidence]));
    expectCli(result);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.ok, true);
    assert.strictEqual(report.host, 'codex');
    assert.strictEqual(report.bindingShape, 'native-link');
    const nativeSkill = path.join(projectRoot, '.codex', 'skills', 'dhpk-sample');
    assert.ok(fs.lstatSync(nativeSkill).isSymbolicLink());
    assert.strictEqual(fs.readlinkSync(nativeSkill), LINK_TARGET);
  } finally {
    rm(directRoot);
  }
});

// The `--hold` producer and its commit/abort resolvers are removed (dhpk
// 0.75.0, #1321): a transaction a 0.72/0.73 installer left held fails closed.
function heldProject(name) {
  const { loadLegacyFixture, restoreTree } = require('./_lib/legacy-journal-fixtures');
  const projectRoot = tmpDir('dhpk-install-native-held-');
  const recording = loadLegacyFixture(name);
  restoreTree(recording.held, projectRoot, { '@@PROJECT@@': projectRoot, '@@SOURCE@@': path.join(projectRoot, '.no-source') });
  return { projectRoot, recording };
}

test('CLI recover fails closed on a held transaction and names the last recovering release', () => {
  for (const name of ['held-v3-install', 'held-v3-install-killed']) {
    const held = heldProject(name);
    try {
      const before = snapshotTree(held.projectRoot, held.projectRoot);
      const result = invoke(['recover', '--project-root', held.projectRoot, '--json']);
      expectCli(result, 1);
      const report = JSON.parse(result.stdout);
      assert.strictEqual(report.ok, false);
      assert.strictEqual(report.code, 'UNSAFE_TRANSACTION');
      assert.match(report.message, /dhpk 0\.74\.x/);
      assert.match(report.message, /--recover/);
      assert.deepStrictEqual(snapshotTree(held.projectRoot, held.projectRoot), before);
      for (const action of ['commit', 'abort']) {
        const removed = invoke([action, '--project-root', held.projectRoot, '--transaction', 'run-1', '--json']);
        assert.strictEqual(removed.status, 1, action);
        assert.match(removed.stderr, /unknown argument|--transaction/, action);
      }
      assert.deepStrictEqual(snapshotTree(held.projectRoot, held.projectRoot), before);
    } finally {
      rm(held.projectRoot);
    }
  }
});

cst('library entry points refuse a held publication request', (sourceRoot, projectRoot) => {
  const hold = { transactionId: 'run-1', host: 'codex' };
  assert.throws(
    () => sync(sourceRoot, projectRoot, 'codex', ['sample'], { hold }),
    (error) => error.projectionCode === 'INVALID_HOLD' && /no longer produced/.test(error.message),
  );
  assert.throws(
    () => unbindHostSkills({ sourceRoot, projectRoot, host: 'codex', hold }),
    (error) => error.projectionCode === 'INVALID_HOLD',
  );
  assert.deepStrictEqual(fs.readdirSync(projectRoot), [], 'a refused request must not write');
});

cst('CLI no longer accepts --hold', (sourceRoot, projectRoot) => {
  const refused = invoke([...installArgs(sourceRoot, projectRoot, 'codex'), '--hold', 'run-1']);
  assert.notStrictEqual(refused.status, 0, refused.stdout);
  assert.match(refused.stderr, /--hold/);
  assert.deepStrictEqual(fs.readdirSync(projectRoot), [], 'a refused run must not write');
});

cst('CLI uninstalls one Host and keeps the remaining Host bindings', (sourceRoot, projectRoot) => {
  expectCli(invoke(installArgs(sourceRoot, projectRoot, 'cursor')));
  expectCli(invoke(installArgs(sourceRoot, projectRoot, 'codex')));
  expectCli(invoke(uninstallArgs(sourceRoot, projectRoot, 'cursor')));
  assert.ok(!exists(projectRoot, '.cursor', 'skills', 'dhpk-sample'));
  assert.ok(!exists(projectRoot, '.codex', 'skills', 'dhpk-sample'));
  assert.ok(exists(projectRoot, SAMPLE_SKILL));
  const receipt = readJson(projectRoot, RECEIPT);
  assert.strictEqual(receipt.hostBindings.cursor, undefined);
  assert.deepStrictEqual(receipt.hostBindings.codex.selectedStableIds, ['sample']);
});

// ADR-0039: a Codex or Cursor install carries the Claude withdrawal forward; it
// never rebuilds the project binding the enabled official plugin already provides.
st('testCodexInstallAfterWithdraw_doesNotRebuildClaudeBinding', (sourceRoot, projectRoot) => {
  const inventory = seedClaudeAndCodexProjection(sourceRoot, projectRoot, {
    claudePluginProvision: {
      schema: 'dhpk.claude-plugin-provision.v1',
      status: 'ENABLED',
      source: 'claude-plugin-list',
      pluginId: 'dhpk@dhpk',
      pluginVersion: '1.0.0',
      catalogDigest: 'c'.repeat(64),
      providedIdentities: [{ stableId: 'sample', name: 'dhpk-sample' }],
    },
  });
  const claudeLink = path.join(projectRoot, '.claude', 'skills', 'dhpk-sample');
  assert.strictEqual(fs.existsSync(claudeLink), false, 'precondition: Claude binding is withdrawn');
  const result = sync(sourceRoot, projectRoot, 'codex', ['sample'], { update: true });
  assert.ok(result.receipt, 'install returns a receipt');
  assert.strictEqual(fs.existsSync(claudeLink), false, 'Codex install must not rebuild the withdrawn Claude binding');
  assert.strictEqual(result.receipt.hostBindings.codex.bindingShape, 'direct');
  const receipt = readJson(projectRoot, RECEIPT);
  assert.strictEqual(receipt.entries.find((entry) => entry.stableId === 'sample').claudePluginProvided, true);
  assert.deepStrictEqual(receipt.bindingPaths.claude || [], []);
  assert.strictEqual(validateRelocatableAgentsSkillsProjection({ sourceRoot, projectRoot, inventory }).ok, true);
});

run('native-shared-skill-install');
