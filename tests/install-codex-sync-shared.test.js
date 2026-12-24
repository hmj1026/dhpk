'use strict';

require('./_lib/ungated-installer');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const {
  runInstaller: runCodexInstaller,
  projectRoot,
  completeTreeFingerprint,
} = require('./_lib/install-codex-skills-fixtures');

const { write, skillBody, fakePlugin } = require('./_lib/shared-projection-plugin');
const { loadLegacyFixture, restoreTree } = require('./_lib/legacy-journal-fixtures');

const REPO = path.join(__dirname, '..');
const CURSOR_HOOK = path.join(REPO, 'scripts', 'hooks', 'install-cursor-harness.sh');
const DHPK_INSTALL = path.join(REPO, 'scripts', 'dhpk-install.js');
const RECOVERY_DOC = /docs\/platform-installation\.md#recover-receipt-owned-shared-skills/i;
const SKIPPED_CHECKOUT = /Shared Project Projection install skipped:.*canonical source checkout/;
const OVERLAP_ERROR = /PROJECT_ROOT_OVERLAP|relocatable projectRoot must not overlap/;

function runCursorInstaller(project, args, pluginRoot, extraEnv) {
  return spawnSync('bash', [CURSOR_HOOK, ...args], {
    cwd: project,
    env: { ...process.env, DHPK_INSTALLER_ROOT: pluginRoot, ...(extraEnv || {}) },
    encoding: 'utf8',
    timeout: 20000,
  });
}

function outputOf(result) {
  return `${result.stdout}\n${result.stderr}`;
}

function ok(result) {
  assert.strictEqual(result.status, 0, outputOf(result));
  return result;
}

function fails(result) {
  assert.notStrictEqual(result.status, 0, outputOf(result));
  return result;
}

const removeAll = (...dirs) => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
const has = (...segments) => fs.existsSync(path.join(...segments));
const readJson = (...segments) => JSON.parse(fs.readFileSync(path.join(...segments), 'utf8'));
const readProjection = (root) => readJson(root, '.agents', '.dhpk-installed.json');
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const codexOnlyNative = (root) => path.join(root, '.codex', 'skills', 'dhpk-codex-only');
const PLAN_ARGS = ['--copy', '--update', '--plan', '--json', '--force'];

function cleaned(dirs, body) {
  try {
    return body();
  } finally {
    removeAll(...dirs);
  }
}

function withScratch(body) {
  const scratch = projectRoot();
  const plugin = fakePlugin();
  return cleaned([scratch, plugin], () => body(scratch, plugin));
}

function withProject(make, body) {
  const project = make();
  return cleaned([project], () => body(project));
}

function recoverCli(scratch, ...extra) {
  return spawnSync(process.execPath, [DHPK_INSTALL, '--recover', '--project-root', scratch, ...extra], { encoding: 'utf8' });
}

const sharedSkillRecoveryEntrypoints = [
  { host: 'codex', skillName: 'dhpk-codex-only', run: runCodexInstaller },
  { host: 'cursor', skillName: 'dhpk-portable', run: runCursorInstaller },
];

function prepareManagedSkillSymlinkScenario(entrypoint) {
  const project = projectRoot();
  const plugin = fakePlugin();
  const externalRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-931-recovery-')));
  try {
    ok(runCursorInstaller(project, ['--copy', '--force'], plugin));
    ok(runCodexInstaller(project, ['--copy', '--force'], plugin));

    const receiptPath = path.join(project, '.agents', '.dhpk-installed.json');
    const receiptText = fs.readFileSync(receiptPath, 'utf8');
    const receipt = JSON.parse(receiptText);
    const relative = `${entrypoint.skillName}/SKILL.md`;
    assert.deepStrictEqual(receipt.managedPaths.filter((item) => item.startsWith(`${entrypoint.skillName}/`)), [relative], 'the fixture skill should have one current-receipt-owned file');
    const expectedDigest = receipt.generatedFingerprints[relative];
    const managedSkill = path.join(project, '.agents', 'skills', entrypoint.skillName);
    const originalFile = path.join(managedSkill, 'SKILL.md');
    const originalStat = fs.lstatSync(originalFile);
    assert.ok(originalStat.isFile() && !originalStat.isSymbolicLink(), 'managed source must be a physical file');
    assert.strictEqual(sha256(originalFile), expectedDigest, 'fixture content must match the fingerprint in the current receipt');

    const preservedSkill = path.join(externalRoot, 'receipt-matching-copy');
    fs.cpSync(managedSkill, preservedSkill, { recursive: true });
    const preservedFile = path.join(preservedSkill, 'SKILL.md');
    const preservedStat = fs.lstatSync(preservedFile);
    assert.ok(preservedStat.isFile() && !preservedStat.isSymbolicLink(), 'recovery copy must contain physical files');
    assert.strictEqual(sha256(preservedFile), expectedDigest, 'recovery copy must match the current receipt fingerprint');
    assert.strictEqual(has(project, '.agents', '.dhpk-installed.transaction.json'), false, 'the recovery scenario must not have a pending projection transaction');

    assert.strictEqual(fs.lstatSync(codexOnlyNative(project), { throwIfNoEntry: false }), undefined);
    const nativeBindings = { cursor: path.join(project, '.cursor', 'skills', 'dhpk-portable') };
    const nativeBindingTargets = Object.fromEntries(Object.entries(nativeBindings).map(([host, binding]) => [host, fs.readlinkSync(binding)]));
    const foreignSkill = path.join(externalRoot, 'custom-skill');
    write(path.join(foreignSkill, 'README.md'), '# Consumer-owned skill\n');
    fs.rmSync(managedSkill, { recursive: true, force: true });
    fs.symlinkSync(foreignSkill, managedSkill, 'dir');

    const otherSkillName = entrypoint.host === 'codex' ? 'dhpk-portable' : 'dhpk-codex-only';
    return {
      project,
      plugin,
      externalRoot,
      foreignSkill,
      managedSkill,
      otherHost: entrypoint.host === 'codex' ? 'cursor' : 'codex',
      otherSkill: path.join(project, '.agents', 'skills', otherSkillName),
      preservedSkill,
      receiptPath,
      receiptText,
      receipt,
      expectedDigest,
      nativeBindings,
      nativeBindingTargets,
    };
  } catch (error) {
    removeAll(project, plugin, externalRoot);
    throw error;
  }
}

function withManagedSkillScenario(entrypoint, body) {
  const scenario = prepareManagedSkillSymlinkScenario(entrypoint);
  return cleaned([scenario.project, scenario.plugin, scenario.externalRoot], () => body(scenario));
}

function updateSharedSkillThrough(entrypoint, project, plugin) {
  return entrypoint.run(project, ['--copy', '--migrate', '--update', '--force'], plugin);
}

function oldInventoryWithRetiredSkill(inventory) {
  return {
    ...inventory,
    skills: [...inventory.skills, { id: 'retired', name: 'dhpk-retired', path: 'skills/dhpk-retired', lifecycle: 'promoted', surfaces: ['codex-sync', 'codex-native', 'cursor-sync', 'cursor-plugin'], legacy_names: [] }],
    project_agent_projection: {
      ...inventory.project_agent_projection,
      profiles: { 'portable-core': { ...inventory.project_agent_projection.profiles['portable-core'], stable_ids: ['codex-only', 'portable', 'retired'] } },
    },
  };
}

const RETIRED_SURFACES = ['skills', 'codex/skills', 'cursor/skills'];

for (const entrypoint of sharedSkillRecoveryEntrypoints) {
  test(`${entrypoint.host} migrates a 0.65.x v1 receipt and retires another Host stale selection`, () => {
    const { fingerprint } = require('../scripts/lib/distribution-projection-contract');
    const project = projectRoot();
    const plugin = fakePlugin();
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-legacy-installer-home-'));
    const isolatedState = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-legacy-installer-state-'));
    return cleaned([project, plugin, isolatedHome, isolatedState], () => {
      const env = { HOME: isolatedHome, XDG_STATE_HOME: isolatedState };
      write(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'dhpk', version: '0.65.9' }));
      const inventoryPath = path.join(plugin, 'manifests', 'distribution-inventory.json');
      const inventory = readJson(inventoryPath);
      write(inventoryPath, JSON.stringify(oldInventoryWithRetiredSkill(inventory)));
      const profilesPath = path.join(plugin, 'manifests', 'profile-projection-sets.json');
      const profiles = readJson(profilesPath);
      write(profilesPath, JSON.stringify({ ...profiles, profiles: { common: { cursor: ['portable', 'retired'], 'codex-sync': ['codex-only', 'retired'] } } }));
      for (const surface of RETIRED_SURFACES) {
        write(path.join(plugin, surface, 'dhpk-retired', 'SKILL.md'), skillBody('dhpk-retired', 'Retired'));
      }
      for (const previousEntrypoint of sharedSkillRecoveryEntrypoints) {
        ok(previousEntrypoint.run(project, ['--copy', '--force'], plugin, env));
      }
      const receiptPath = path.join(project, '.agents', '.dhpk-installed.json');
      const legacy = readJson(receiptPath);
      legacy.schema = 'dhpk.project-agent-projection-receipt.v1';
      delete legacy.selectedIdentities;
      delete legacy.emittedIdentities;
      legacy.entries = legacy.entries.map(({ entityKind, ...entry }) => entry);
      legacy.sourceFingerprints = Object.fromEntries(legacy.entries.map((entry) => [entry.stableId, entry.sourceFingerprint]));
      legacy.selectedIds.push('retired-selected-only');
      legacy.rollback = null;
      delete legacy.claudeManagedRoot;
      delete legacy.claudeManagedPaths;
      delete legacy.claudeGeneratedFingerprints;
      delete legacy.receiptFingerprint;
      legacy.receiptFingerprint = fingerprint(legacy);
      write(receiptPath, JSON.stringify(legacy));
      write(inventoryPath, JSON.stringify(inventory));
      write(profilesPath, JSON.stringify(profiles));
      write(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'dhpk', version: '9.9.9' }));
      removeAll(...RETIRED_SURFACES.map((surface) => path.join(plugin, surface, 'dhpk-retired')));
      write(path.join(project, '.agents', 'skills', 'consumer-owned', 'README.md'), '# keep\n');

      ok(entrypoint.run(project, ['--copy', '--migrate', '--update', '--force'], plugin, env));

      const receipt = readJson(receiptPath);
      assert.strictEqual(receipt.schema, 'dhpk.project-agent-projection-receipt.v3');
      assert.deepStrictEqual(receipt.selectedIds, ['codex-only', 'portable']);
      assert.deepStrictEqual(receipt.emittedIds, ['codex-only', 'portable']);
      assert.ok(!receipt.selectedIdentities.some((identity) => identity.stableId === 'retired-selected-only'));
      const otherHost = entrypoint.host === 'codex' ? 'cursor' : 'codex';
      const otherId = entrypoint.host === 'codex' ? 'portable' : 'codex-only';
      const otherName = entrypoint.host === 'codex' ? 'dhpk-portable' : 'dhpk-codex-only';
      assert.deepStrictEqual(receipt.hostBindings[otherHost].selectedStableIds, [otherId]);
      assert.deepStrictEqual(receipt.hostBindings[otherHost].emittedStableIds, [otherId]);
      assert.deepStrictEqual(receipt.hostBindings[otherHost].bindings.map((binding) => binding.stableId), [otherId]);
      if (otherHost === 'cursor') {
        assert.deepStrictEqual(receipt.bindingPaths.cursor, [{ path: `.cursor/skills/${otherName}`, target: `../../.agents/skills/${otherName}` }]);
        assert.ok(fs.lstatSync(path.join(project, '.cursor', 'skills', otherName)).isSymbolicLink());
      } else {
        assert.strictEqual(receipt.hostBindings.codex.bindingShape, 'direct');
        assert.deepStrictEqual(receipt.bindingPaths.codex || [], []);
        assert.strictEqual(fs.lstatSync(path.join(project, '.codex', 'skills', otherName), { throwIfNoEntry: false }), undefined);
      }
      assert.ok(!has(project, '.agents', 'skills', 'dhpk-retired'));
      assert.ok(!has(project, `.${otherHost}`, 'skills', 'dhpk-retired'));
      assert.strictEqual(fs.readFileSync(path.join(project, '.agents', 'skills', 'consumer-owned', 'README.md'), 'utf8'), '# keep\n');
      assert.deepStrictEqual(fs.readdirSync(isolatedHome), []);
    });
  });

  test(`${entrypoint.host} symlink and missing-content diagnostics point to receipt recovery`, () => withManagedSkillScenario(entrypoint, (scenario) => {
    const foreignBefore = snapshotTree(scenario.externalRoot);
    const collision = updateSharedSkillThrough(entrypoint, scenario.project, scenario.plugin);
    const symlinkWasPreserved = fs.lstatSync(scenario.managedSkill).isSymbolicLink();
    const symlinkTarget = fs.readlinkSync(scenario.managedSkill);
    const receiptAfterCollision = fs.readFileSync(scenario.receiptPath, 'utf8');

    fs.unlinkSync(scenario.managedSkill);
    const missing = updateSharedSkillThrough(entrypoint, scenario.project, scenario.plugin);

    fails(collision);
    assert.match(outputOf(collision), RECOVERY_DOC);
    assert.match(outputOf(collision), /preserve the symlink and its target/i);
    assert.match(outputOf(collision), /current receipt fingerprints/i);
    assert.ok(symlinkWasPreserved, 'failed collision check must leave the consumer link in place');
    assert.strictEqual(symlinkTarget, scenario.foreignSkill);
    assert.strictEqual(receiptAfterCollision, scenario.receiptText);

    fails(missing);
    assert.match(outputOf(missing), new RegExp(`expected SHA-256:\\s*${scenario.expectedDigest}`, 'i'));
    assert.match(outputOf(missing), RECOVERY_DOC);
    assert.strictEqual(fs.readFileSync(scenario.receiptPath, 'utf8'), scenario.receiptText);
    assert.strictEqual(fs.existsSync(scenario.managedSkill), false, 'missing-content retry must not invent files');
    assert.strictEqual(snapshotTree(scenario.externalRoot), foreignBefore, 'foreign target and saved copy must remain unchanged');
  }));

  test(`${entrypoint.host} accepts only matching current-receipt recovery content`, () => withManagedSkillScenario(entrypoint, (scenario) => {
    const otherSkillBefore = snapshotTree(scenario.otherSkill);
    const otherBindingBefore = JSON.stringify(scenario.receipt.hostBindings[scenario.otherHost]);
    const otherBindingPathsBefore = JSON.stringify(scenario.receipt.bindingPaths[scenario.otherHost]);
    const agentsRoot = path.join(scenario.project, '.agents');
    fails(updateSharedSkillThrough(entrypoint, scenario.project, scenario.plugin));
    const preservedLink = path.join(scenario.externalRoot, 'preserved-symlink');
    fs.renameSync(scenario.managedSkill, preservedLink);
    const preservedLinkTarget = fs.readlinkSync(preservedLink);
    assert.strictEqual(preservedLinkTarget, scenario.foreignSkill);
    const externalBefore = snapshotTree(scenario.externalRoot);
    fails(updateSharedSkillThrough(entrypoint, scenario.project, scenario.plugin));
    assert.strictEqual(fs.readFileSync(scenario.receiptPath, 'utf8'), scenario.receiptText);

    assert.ok(fs.lstatSync(agentsRoot).isDirectory(), 'shared root must be physical');
    assert.ok(fs.lstatSync(path.dirname(scenario.managedSkill)).isDirectory(), 'receipt-owned parent must be physical');
    fs.mkdirSync(scenario.managedSkill);
    assert.ok(fs.lstatSync(scenario.managedSkill).isDirectory(), 'restored skill directory must be physical');
    const restoredFile = path.join(scenario.managedSkill, 'SKILL.md');
    const savedFile = path.join(scenario.preservedSkill, 'SKILL.md');
    fs.copyFileSync(savedFile, restoredFile);
    assert.ok(fs.lstatSync(restoredFile).isFile(), 'restored receipt-owned file must be physical');
    fs.appendFileSync(restoredFile, '\n# Mismatched recovery copy\n');
    const mismatchedState = snapshotTree(agentsRoot);
    const mismatch = fails(updateSharedSkillThrough(entrypoint, scenario.project, scenario.plugin));
    assert.match(outputOf(mismatch), /fingerprint|modified|changed/i);
    assert.strictEqual(snapshotTree(agentsRoot), mismatchedState, 'rejected recovery must preserve the mismatched content and receipt');
    assert.strictEqual(snapshotTree(scenario.externalRoot), externalBefore, 'rejected recovery must preserve the foreign target and saved copy');
    assert.ok(fs.lstatSync(scenario.managedSkill).isDirectory(), 'rejected recovery must leave the physical managed directory');
    assert.ok(fs.lstatSync(restoredFile).isFile(), 'rejected recovery must leave the physical managed file');
    fs.copyFileSync(savedFile, restoredFile);
    assert.strictEqual(sha256(restoredFile), scenario.expectedDigest, 'restored file must match the current receipt');
    ok(updateSharedSkillThrough(entrypoint, scenario.project, scenario.plugin));
    assert.match(outputOf(mismatch), RECOVERY_DOC);
    const receiptAfterRecovery = readJson(scenario.receiptPath);
    assert.deepStrictEqual(receiptAfterRecovery.hostBindings[scenario.otherHost], JSON.parse(otherBindingBefore));
    assert.deepStrictEqual(receiptAfterRecovery.bindingPaths[scenario.otherHost], JSON.parse(otherBindingPathsBefore));
    assert.strictEqual(snapshotTree(scenario.otherSkill), otherSkillBefore, 'the other Host skill content must remain intact');
    assert.strictEqual(snapshotTree(scenario.externalRoot), externalBefore, 'recovery must leave consumer-owned content untouched');
    assert.strictEqual(fs.readlinkSync(preservedLink), preservedLinkTarget, 'the saved consumer symlink target must remain unchanged');
    assert.strictEqual(has(scenario.project, '.agents', '.dhpk-installed.transaction.json'), false);
    assert.deepStrictEqual(Object.fromEntries(Object.entries(scenario.nativeBindings).map(([host, binding]) => [host, fs.readlinkSync(binding)])), scenario.nativeBindingTargets);
  }));
}

function writeCodexEvidence(dir, status) {
  const file = path.join(dir, 'codex-consumer-evidence.json');
  write(file, `${JSON.stringify({
    stage: 'CONSUMER',
    producer: 'consumer-platform-probe',
    adapter: { id: 'codex-project-discovery', version: '1.0.0' },
    surfaceResults: [{
      surface: 'codex-project',
      status,
      adapter: { id: 'codex-project-discovery', version: '1.0.0' },
      commands: [{
        cmd: 'node scripts/release/consumer-platform-probe.js --platform codex-project',
        exitCode: status === 'PASS' ? 0 : 1,
      }],
      environment: { CI: 'true', DHPK_CONSUMER_PROBE_NETWORK: 'disabled' },
      artifacts: [],
      diagnostics: [],
      reasons: [status === 'PASS' ? 'bounded Codex project probe PASS' : 'Codex project probe failed'],
      checkedClaims: ['project-artifact-structure', 'codex-project-discovery', 'consumer-route'],
    }],
  })}\n`);
  return file;
}

function skillEntries(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).sort();
}

function assertOnlySymlinks(skillsRoot) {
  for (const name of skillEntries(skillsRoot)) {
    assert.ok(fs.lstatSync(path.join(skillsRoot, name)).isSymbolicLink(), `${name} must be a native-link, not a copied directory`);
  }
}

test('fresh Codex install defaults to direct Shared Project Projection discovery and keeps native agents', () => withScratch((scratch, plugin) => {
  const planReport = JSON.parse(runCodexInstaller(scratch, ['--copy', '--plan', '--json', '--force'], plugin).stdout);
  assert.strictEqual(planReport.codexBindingShape, 'direct');
  assert.match(String(planReport.codexBindingReason || ''), /ADR-0042/);

  ok(runCodexInstaller(scratch, ['--copy', '--force'], plugin));
  const shared = path.join(scratch, '.agents', 'skills', 'dhpk-codex-only');
  assert.ok(has(shared, 'SKILL.md'));
  assert.ok(!fs.lstatSync(shared).isSymbolicLink());
  assert.ok(!fs.existsSync(codexOnlyNative(scratch)), 'direct discovery must not emit per-skill .codex/skills/<name> links');
  assert.ok(!has(scratch, '.codex', 'skills', 'dhpk-portable'));
  assert.ok(has(scratch, '.codex', 'agents', 'explorer.toml'));
  const receipt = readJson(scratch, '.codex', '.dhpk-installed.json');
  assert.ok(!receipt.managed_entries.skills || !receipt.managed_entries.skills['dhpk-codex-only']);
  const projection = readProjection(scratch);
  assert.strictEqual(projection.hostBindings.codex.bindingShape, 'direct');
  assert.deepStrictEqual(projection.bindingPaths.codex || [], []);
  assert.deepStrictEqual(projection.hostBindings.codex.selectedStableIds, ['codex-only']);
  const rerun = ok(runCodexInstaller(scratch, ['--copy', '--force'], plugin));
  assert.match(outputOf(rerun), /already up-to-date/);
  assert.deepStrictEqual(readProjection(scratch).hostBindings.codex, projection.hostBindings.codex);
}));

test('an explicit non-PASS Codex Consumer Evidence override emits native-link bindings', () => withScratch((scratch, plugin) => {
  const overrideEnv = { DHPK_CODEX_CONSUMER_EVIDENCE: writeCodexEvidence(scratch, 'FAIL') };
  const planned = runCodexInstaller(scratch, ['--copy', '--plan', '--json', '--force'], plugin, overrideEnv);
  assert.strictEqual(JSON.parse(planned.stdout).codexBindingShape, 'native-link');

  ok(runCodexInstaller(scratch, ['--copy', '--force'], plugin, overrideEnv));
  assert.strictEqual(fs.readlinkSync(codexOnlyNative(scratch)), '../../.agents/skills/dhpk-codex-only');
  assertOnlySymlinks(path.join(scratch, '.codex', 'skills'));
  assert.strictEqual(readProjection(scratch).hostBindings.codex.bindingShape, 'native-link');
}));

test('Codex --update retires native-link bindings left by an earlier install and keeps shared content', () => withScratch((scratch, plugin) => {
  ok(runCodexInstaller(scratch, ['--copy', '--force'], plugin, { DHPK_CODEX_CONSUMER_EVIDENCE: writeCodexEvidence(scratch, 'FAIL') }));
  const nativeSkill = codexOnlyNative(scratch);
  assert.ok(fs.lstatSync(nativeSkill).isSymbolicLink());
  const shared = path.join(scratch, '.agents', 'skills', 'dhpk-codex-only');
  const sharedBefore = snapshotTree(shared);

  ok(runCodexInstaller(scratch, ['--copy', '--update', '--force'], plugin));
  assert.strictEqual(fs.lstatSync(nativeSkill, { throwIfNoEntry: false }), undefined);
  assert.strictEqual(snapshotTree(shared), sharedBefore);
  const projection = readProjection(scratch);
  assert.strictEqual(projection.hostBindings.codex.bindingShape, 'direct');
  assert.deepStrictEqual(projection.bindingPaths.codex || [], []);
  assert.ok(has(scratch, '.codex', 'agents', 'explorer.toml'));
  assert.strictEqual(has(scratch, '.agents', '.dhpk-installed.transaction.json'), false);
}));

test('injected Codex discovery PASS binds declared skills as direct Host Bindings', () => withScratch((scratch, plugin) => {
  ok(runCodexInstaller(scratch, ['--copy', '--force'], plugin, { DHPK_CODEX_CONSUMER_EVIDENCE: writeCodexEvidence(scratch, 'PASS') }));
  assert.ok(has(scratch, '.agents', 'skills', 'dhpk-codex-only', 'SKILL.md'));
  assert.ok(!fs.existsSync(codexOnlyNative(scratch)));
  assert.strictEqual(readProjection(scratch).hostBindings.codex.bindingShape, 'direct');
}));

test('Cursor then Codex unions shared skills and leaves the first Host bindings unchanged', () => withScratch((scratch, plugin) => {
  ok(runCursorInstaller(scratch, ['--copy', '--force'], plugin));
  const before = readProjection(scratch);
  const cursorBindings = JSON.parse(JSON.stringify(before.hostBindings.cursor));
  const cursorPaths = JSON.parse(JSON.stringify(before.bindingPaths.cursor));
  ok(runCodexInstaller(scratch, ['--copy', '--force'], plugin));
  assert.ok(has(scratch, '.agents', 'skills', 'dhpk-portable', 'SKILL.md'));
  assert.ok(has(scratch, '.agents', 'skills', 'dhpk-codex-only', 'SKILL.md'));
  assert.ok(fs.lstatSync(path.join(scratch, '.cursor', 'skills', 'dhpk-portable')).isSymbolicLink());
  assert.ok(!fs.existsSync(codexOnlyNative(scratch)));
  assert.ok(!has(scratch, '.cursor', 'skills', 'dhpk-codex-only'));
  assert.ok(!has(scratch, '.codex', 'skills', 'dhpk-portable'));
  const after = readProjection(scratch);
  assert.deepStrictEqual(after.hostBindings.cursor, cursorBindings);
  assert.deepStrictEqual(after.bindingPaths.cursor, cursorPaths);
  assert.strictEqual(after.hostBindings.codex.bindingShape, 'direct');
  assert.deepStrictEqual(after.hostBindings.codex.selectedStableIds, ['codex-only']);
  ok(runCodexInstaller(scratch, ['--copy', '--force'], plugin));
  const rerun = readProjection(scratch);
  assert.deepStrictEqual(rerun.hostBindings.cursor, cursorBindings);
  assert.deepStrictEqual(rerun.hostBindings.codex.selectedStableIds, ['codex-only']);
}));

test('Codex --plan sees declared shared-skill source drift without --update', () => withScratch((scratch, plugin) => {
  ok(runCodexInstaller(scratch, ['--copy', '--force'], plugin));
  const current = ok(runCodexInstaller(scratch, ['--copy', '--force', '--plan', '--json'], plugin));
  assert.strictEqual(JSON.parse(current.stdout).state, 'current');
  fs.writeFileSync(
    path.join(plugin, 'skills', 'dhpk-codex-only', 'SKILL.md'),
    skillBody('dhpk-codex-only', 'Codex only edited'),
  );
  const planned = fails(runCodexInstaller(scratch, ['--copy', '--force', '--plan', '--json'], plugin));
  const report = JSON.parse(planned.stdout);
  assert.notStrictEqual(report.state, 'current');
  assert.match((report.reasons || []).join('\n'), /source fingerprint/);
  const unchanged = fails(runCodexInstaller(scratch, ['--copy', '--force'], plugin));
  assert.match(outputOf(unchanged), /SOURCE_DRIFT|explicit update authority|source fingerprint/);
}));

function snapshotTree(root) {
  const lines = [];
  function walk(current) {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) lines.push(`${rel}->${fs.readlinkSync(full)}`);
      else if (stat.isDirectory()) walk(full);
      else lines.push(`${rel}:${sha256(full)}`);
    }
  }
  if (fs.existsSync(root)) walk(root);
  return lines.join('\n');
}

// A fresh install whose Codex skill is moved back to a native copy (the legacy layout).
function legacyNativeCopy(scratch, plugin) {
  ok(runCodexInstaller(scratch, ['--copy', '--force'], plugin));
  const nativeSkill = codexOnlyNative(scratch);
  removeAll(path.join(scratch, '.agents'), nativeSkill);
  fs.cpSync(path.join(plugin, 'skills', 'dhpk-codex-only'), nativeSkill, { recursive: true });
  const receiptPath = path.join(scratch, '.codex', '.dhpk-installed.json');
  return { nativeSkill, receiptPath, receipt: readJson(receiptPath) };
}

function writeReceipt(receiptPath, receipt) {
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
}

function recordNativeOwnership({ receiptPath, receipt }, fingerprint) {
  receipt.managed_entries.skills = receipt.managed_entries.skills || {};
  receipt.managed_entries.skills['dhpk-codex-only'] = {
    destination: 'skills/dhpk-codex-only',
    source: 'skills/dhpk-codex-only',
    mode: 'copy',
    source_fingerprint: fingerprint,
    destination_fingerprint: fingerprint,
    fingerprint,
    ownership_marker: 'copy:skills/dhpk-codex-only',
  };
  writeReceipt(receiptPath, receipt);
}

function planLegacyRow(scratch, plugin) {
  const planned = runCodexInstaller(scratch, PLAN_ARGS, plugin);
  const report = JSON.parse(planned.stdout);
  const row = (report.legacyNativeSkills || []).find((entry) => entry.path === 'skills/dhpk-codex-only');
  assert.ok(row, planned.stdout);
  return { planned, report, row };
}

function assertNativeCopyKept(nativeSkill) {
  assert.ok(!fs.lstatSync(nativeSkill).isSymbolicLink());
  assert.ok(has(nativeSkill, 'SKILL.md'));
}

test('receipt-owned native Codex skill copies stay until --update', () => withScratch((scratch, plugin) => {
  const legacy = legacyNativeCopy(scratch, plugin);
  const { nativeSkill, receiptPath } = legacy;
  recordNativeOwnership(legacy, completeTreeFingerprint(nativeSkill));

  ok(runCodexInstaller(scratch, ['--copy', '--force'], plugin));
  assertNativeCopyKept(nativeSkill);

  ok(runCodexInstaller(scratch, ['--copy', '--update', '--force'], plugin));
  assert.strictEqual(fs.lstatSync(nativeSkill, { throwIfNoEntry: false }), undefined);
  assert.ok(has(scratch, '.agents', 'skills', 'dhpk-codex-only', 'SKILL.md'));
  const nextReceipt = readJson(receiptPath);
  assert.ok(!nextReceipt.managed_entries.skills || !nextReceipt.managed_entries.skills['dhpk-codex-only']);
  assert.strictEqual(readProjection(scratch).hostBindings.codex.bindingShape, 'direct');
}));

test('--plan --json reports a legacy Codex native skill copy as migrate without writing', () => withScratch((scratch, plugin) => {
  const legacy = legacyNativeCopy(scratch, plugin);
  recordNativeOwnership(legacy, completeTreeFingerprint(legacy.nativeSkill));
  const before = snapshotTree(scratch);
  const { planned, row } = planLegacyRow(scratch, plugin);
  fails(planned);
  assert.strictEqual(row.handling, 'migrate');
  assert.strictEqual(before, snapshotTree(scratch));
}));

test('a hand-edited legacy Codex skill survives --update and migrates only with --adopt', () => withScratch((scratch, plugin) => {
  const legacy = legacyNativeCopy(scratch, plugin);
  const { nativeSkill } = legacy;
  fs.appendFileSync(path.join(nativeSkill, 'SKILL.md'), '\n# local edit\n');
  recordNativeOwnership(legacy, completeTreeFingerprint(path.join(plugin, 'skills', 'dhpk-codex-only')));
  const { report, row } = planLegacyRow(scratch, plugin);
  assert.strictEqual(row.handling, 'keep-modified');
  assert.match(String(row.action || ''), /--adopt=skills\/dhpk-codex-only@/);
  ok(runCodexInstaller(scratch, ['--copy', '--update', '--force'], plugin));
  assertNativeCopyKept(nativeSkill);
  assert.match(fs.readFileSync(path.join(nativeSkill, 'SKILL.md'), 'utf8'), /# local edit/);
  const collision = (report.collisions || []).find((entry) => entry.path === 'skills/dhpk-codex-only') || row;
  ok(runCodexInstaller(scratch, [
    '--copy',
    '--update',
    `--adopt=skills/dhpk-codex-only@${collision.destination_fingerprint}@${collision.source_fingerprint}`,
    '--force',
  ], plugin));
  assert.strictEqual(fs.lstatSync(nativeSkill, { throwIfNoEntry: false }), undefined);
  assert.ok(has(scratch, '.agents', 'skills', 'dhpk-codex-only', 'SKILL.md'));
  const checked = require('../scripts/lib/project-agent-projection-publisher')
    .validateRelocatableAgentsSkillsProjection({ projectRoot: scratch });
  assert.strictEqual(checked.ok, true, (checked.errors || []).join('\n'));
}));

test('unowned Codex native skill copies stay put and are reported as unowned', () => withScratch((scratch, plugin) => {
  const { nativeSkill, receiptPath, receipt } = legacyNativeCopy(scratch, plugin);
  if (receipt.managed_entries && receipt.managed_entries.skills) {
    delete receipt.managed_entries.skills['dhpk-codex-only'];
  }
  writeReceipt(receiptPath, receipt);
  assert.strictEqual(planLegacyRow(scratch, plugin).row.handling, 'unowned');
  ok(runCodexInstaller(scratch, ['--copy', '--update', '--force'], plugin));
  assertNativeCopyKept(nativeSkill);
}));

test('uninstalling Cursor leaves Codex-bound shared skills and Codex native assets', () => withScratch((scratch, plugin) => {
  ok(runCursorInstaller(scratch, ['--copy', '--force'], plugin));
  ok(runCodexInstaller(scratch, ['--copy', '--force'], plugin));
  write(path.join(scratch, '.agents', 'skills', 'foreign', 'keep.md'), '# keep\n');
  write(path.join(scratch, '.cursor', 'skills', 'unrelated', 'keep.txt'), 'keep\n');
  ok(runCursorInstaller(scratch, ['--uninstall', '--force'], plugin));
  assert.ok(!has(scratch, '.cursor', 'skills', 'dhpk-portable'));
  assert.ok(!has(scratch, '.agents', 'skills', 'dhpk-portable', 'SKILL.md'));
  assert.ok(!has(scratch, '.cursor', 'agents', 'reviewer.md'));
  assert.ok(has(scratch, '.cursor', 'skills', 'unrelated', 'keep.txt'));
  assert.ok(has(scratch, '.agents', 'skills', 'dhpk-codex-only', 'SKILL.md'));
  assert.ok(!fs.existsSync(codexOnlyNative(scratch)));
  assert.ok(has(scratch, '.codex', 'agents', 'explorer.toml'));
  assert.strictEqual(fs.readFileSync(path.join(scratch, '.agents', 'skills', 'foreign', 'keep.md'), 'utf8'), '# keep\n');
  const projection = readProjection(scratch);
  assert.strictEqual(projection.hostBindings.cursor, undefined);
  assert.strictEqual(projection.hostBindings.codex.bindingShape, 'direct');
  assert.deepStrictEqual(projection.hostBindings.codex.selectedStableIds, ['codex-only']);
}));

test('uninstalling the last Host removes shared skills and leaves unowned files', () => withScratch((scratch, plugin) => {
  ok(runCodexInstaller(scratch, ['--copy', '--force'], plugin));
  write(path.join(scratch, '.agents', 'skills', 'foreign', 'keep.md'), '# keep\n');
  write(path.join(scratch, '.codex', 'skills', 'unrelated', 'keep.txt'), 'keep\n');
  ok(runCodexInstaller(scratch, ['--uninstall', '--force'], plugin));
  assert.ok(!fs.existsSync(codexOnlyNative(scratch)));
  assert.ok(!has(scratch, '.agents', 'skills', 'dhpk-codex-only', 'SKILL.md'));
  assert.ok(!has(scratch, '.agents', '.dhpk-installed.json'));
  assert.ok(!has(scratch, '.codex', 'agents', 'explorer.toml'));
  assert.strictEqual(fs.readFileSync(path.join(scratch, '.agents', 'skills', 'foreign', 'keep.md'), 'utf8'), '# keep\n');
  assert.ok(has(scratch, '.codex', 'skills', 'unrelated', 'keep.txt'));
}));

function selfOverlapPlugin() {
  const plugin = fakePlugin();
  fs.mkdirSync(path.join(plugin, '.git'));
  return plugin;
}

function activeTransactionJournals(hostRoot) {
  if (!fs.existsSync(hostRoot)) return [];
  return fs.readdirSync(hostRoot).filter((name) => {
    if (!/^\.dhpk-transaction-\d{8}T\d{6}Z-\d+\.json$/.test(name)) return false;
    try {
      return readJson(hostRoot, name).phase === 'active';
    } catch {
      return true;
    }
  });
}

test('Codex --update inside the canonical source checkout skips relocatable Shared Project Projection', () => withProject(selfOverlapPlugin, (project) => {
  const first = ok(runCodexInstaller(project, ['--copy', '--force'], project));
  assert.match(outputOf(first), SKIPPED_CHECKOUT);
  assert.doesNotMatch(outputOf(first), OVERLAP_ERROR);
  assert.ok(!has(project, '.agents', '.dhpk-installed.json'));
  assert.ok(has(project, '.codex', 'agents', 'explorer.toml'));
  assert.ok(has(project, '.codex', 'skills', 'dhpk-codex-only', 'SKILL.md'));
  assert.ok(!fs.existsSync(codexOnlyNative(project))
    || !fs.lstatSync(codexOnlyNative(project)).isSymbolicLink()
    || fs.readlinkSync(codexOnlyNative(project)) !== '../../.agents/skills/dhpk-codex-only');
  assert.deepStrictEqual(activeTransactionJournals(path.join(project, '.codex')), []);

  const updated = ok(runCodexInstaller(project, ['--copy', '--update', '--force'], project));
  assert.match(outputOf(updated), SKIPPED_CHECKOUT);
  assert.ok(!has(project, '.agents', '.dhpk-installed.json'));
  assert.deepStrictEqual(activeTransactionJournals(path.join(project, '.codex')), []);

  const planned = runCodexInstaller(project, ['--copy', '--update', '--plan', '--json', '--force'], project);
  assert.notStrictEqual(planned.status, 2, outputOf(planned));
  const report = JSON.parse(planned.stdout);
  assert.notStrictEqual(report.state, 'blocked');
  assert.ok(!report.blocking_recovery);

  const removed = ok(runCodexInstaller(project, ['--uninstall', '--force'], project));
  assert.match(outputOf(removed), /Shared Project Projection uninstall skipped:.*canonical source checkout/);
  assert.doesNotMatch(outputOf(removed), OVERLAP_ERROR);
  assert.ok(!has(project, '.codex', 'agents', 'explorer.toml'));
  assert.ok(!has(project, '.agents', '.dhpk-installed.json'));
  assert.deepStrictEqual(activeTransactionJournals(path.join(project, '.codex')), []);
}));

// A source checkout whose inventory carries the review skill under its real
// identity. `.agents/skills` is always written by the public generator.
function reviewSkillCheckout() {
  const project = selfOverlapPlugin();
  const inventoryPath = path.join(project, 'manifests', 'distribution-inventory.json');
  const inventory = JSON.parse(fs.readFileSync(inventoryPath, 'utf8').replaceAll('"codex-only"', '"change-verdict"'));
  const skill = inventory.skills.find((entry) => entry.id === 'change-verdict');
  skill.name = 'change-verdict';
  skill.path = 'skills/change-verdict';
  fs.writeFileSync(inventoryPath, `${JSON.stringify({
    ...inventory, surface_membership: { 'agent-plugin': ['change-verdict'] },
  }, null, 2)}\n`);
  const profilesPath = path.join(project, 'manifests', 'profile-projection-sets.json');
  fs.writeFileSync(profilesPath, fs.readFileSync(profilesPath, 'utf8').replaceAll('"codex-only"', '"change-verdict"'));
  for (const surface of ['skills', 'codex/skills']) {
    fs.rmSync(path.join(project, surface, 'dhpk-codex-only'), { recursive: true, force: true });
    write(path.join(project, surface, 'change-verdict', 'SKILL.md'), skillBody('change-verdict', 'Change Verdict'));
  }
  return project;
}

function projectCompatibilitySkills(project) {
  ok(spawnSync(process.execPath, [
    path.join(REPO, 'scripts', 'ci', 'gen-agents-skills.js'), '--repo-root', project, '--update', '--preserve-unmanaged',
  ], { cwd: project, encoding: 'utf8', timeout: 20000 }));
}

function discoverableReviewSkills(project) {
  return ['.agents/skills', '.codex/skills']
    .map((root) => `${root}/change-verdict/SKILL.md`)
    .filter((relative) => fs.existsSync(path.join(project, relative)));
}

function addThirdPartyReview(project) {
  const owned = path.join(project, 'third-party', 'code-review');
  write(path.join(owned, 'SKILL.md'), skillBody('code-review', 'Third-party review'));
  const links = ['.agents', '.codex'].map((root) => path.join(project, root, 'skills', 'code-review'));
  for (const link of links) {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync('../../third-party/code-review', link, 'dir');
  }
  return () => [fs.readFileSync(path.join(owned, 'SKILL.md'), 'utf8'), ...links.map((link) => fs.readlinkSync(link))];
}

const AGENTS_REVIEW_SKILL = ['.agents/skills/change-verdict/SKILL.md'];

test('Codex --update leaves one review source after a two-source install and keeps third-party code-review', () => withProject(reviewSkillCheckout, (project) => {
  ok(runCodexInstaller(project, ['--copy', '--force'], project));
  projectCompatibilitySkills(project);
  const thirdParty = addThirdPartyReview(project);
  const before = thirdParty();
  const portable = completeTreeFingerprint(path.join(project, '.agents', 'skills', 'change-verdict'));
  assert.deepStrictEqual(discoverableReviewSkills(project), [
    '.agents/skills/change-verdict/SKILL.md', '.codex/skills/change-verdict/SKILL.md',
  ]);

  const updated = ok(runCodexInstaller(project, ['--copy', '--update', '--force'], project));
  assert.match(outputOf(updated), /retired=1/);
  assert.deepStrictEqual(discoverableReviewSkills(project), AGENTS_REVIEW_SKILL);
  assert.deepStrictEqual(thirdParty(), before);

  ok(runCodexInstaller(project, ['--copy', '--update', '--force'], project));
  assert.deepStrictEqual(discoverableReviewSkills(project), AGENTS_REVIEW_SKILL);
  assert.strictEqual(completeTreeFingerprint(path.join(project, '.agents', 'skills', 'change-verdict')), portable);
  assert.deepStrictEqual(thirdParty(), before);
}));

test('Codex fresh install beside the generated projection adds no second review source', () => withProject(reviewSkillCheckout, (project) => {
  projectCompatibilitySkills(project);
  ok(runCodexInstaller(project, ['--copy', '--force'], project));
  assert.deepStrictEqual(discoverableReviewSkills(project), AGENTS_REVIEW_SKILL);
}));

for (const { label, edited } of [
  { label: 'a user-modified Codex copy', edited: '.codex/skills/change-verdict/SKILL.md' },
  { label: 'the Codex copy when the projection was modified', edited: '.agents/skills/change-verdict/SKILL.md' },
]) {
  test(`Codex --update preserves ${label}`, () => withProject(reviewSkillCheckout, (project) => {
    ok(runCodexInstaller(project, ['--copy', '--force'], project));
    projectCompatibilitySkills(project);
    fs.appendFileSync(path.join(project, edited), '\nLocal note.\n');
    const content = fs.readFileSync(path.join(project, edited), 'utf8');

    const updated = runCodexInstaller(project, ['--copy', '--update'], project);
    assert.doesNotMatch(outputOf(updated), /retired=1/);
    assert.strictEqual(discoverableReviewSkills(project).length, 2, outputOf(updated));
    assert.strictEqual(fs.readFileSync(path.join(project, edited), 'utf8'), content);
    if (edited.startsWith('.agents/')) {
      assert.match(outputOf(updated), /COMPATIBILITY_PROJECTION_STALE: skills\/change-verdict kept: the projected files do not match/);
    }
  }));
}

// A source checkout whose compatibility projection covers several Codex
// skills, plus one Codex skill the projection does not carry.
const OVERLAPPING = ['change-verdict', 'code-trace', 'git-worktree', 'tdd-workflow'];
function overlapCheckout() {
  const project = selfOverlapPlugin();
  const inventoryPath = path.join(project, 'manifests', 'distribution-inventory.json');
  const inventory = readJson(inventoryPath);
  const codexSkills = [...OVERLAPPING, 'codex-local'];
  inventory.skills = inventory.skills.filter((entry) => entry.id !== 'codex-only').concat(codexSkills.map((name) => ({
    id: name, name, path: `skills/${name}`, lifecycle: 'promoted', surfaces: ['codex-sync', 'codex-native'], legacy_names: [],
  })));
  inventory.project_agent_projection.profiles['portable-core'].stable_ids = ['portable', ...codexSkills];
  inventory.surface_membership = { 'agent-plugin': OVERLAPPING.slice() };
  write(inventoryPath, `${JSON.stringify(inventory, null, 2)}\n`);
  const profilesPath = path.join(project, 'manifests', 'profile-projection-sets.json');
  const profiles = readJson(profilesPath);
  profiles.profiles.common['codex-sync'] = codexSkills.slice();
  write(profilesPath, `${JSON.stringify(profiles, null, 2)}\n`);
  for (const surface of ['skills', 'codex/skills']) {
    fs.rmSync(path.join(project, surface, 'dhpk-codex-only'), { recursive: true, force: true });
    for (const name of codexSkills) write(path.join(project, surface, name, 'SKILL.md'), skillBody(name, `Skill ${name}`));
  }
  return project;
}

function codexSkillNames(project) {
  return skillEntries(path.join(project, '.codex', 'skills'));
}

function handlingOf(report) {
  return Object.fromEntries((report.compatibilityRetirements || []).map((row) => [row.path, row.handling]));
}

test('Codex --update in a source checkout retires every proved overlapping copy and preserves the rest', () => withProject(overlapCheckout, (project) => {
  ok(runCodexInstaller(project, ['--copy', '--force'], project));
  projectCompatibilitySkills(project);
  const thirdParty = addThirdPartyReview(project);
  const thirdPartyBefore = thirdParty();
  const modified = path.join(project, '.codex', 'skills', 'code-trace', 'SKILL.md');
  fs.appendFileSync(modified, '\nLocal note.\n');
  const retargeted = path.join(project, '.codex', 'skills', 'git-worktree');
  fs.rmSync(retargeted, { recursive: true, force: true });
  fs.symlinkSync('../../third-party/code-review', retargeted, 'dir');
  const codexLocal = path.join(project, '.codex', 'skills', 'codex-local');
  const nonOverlapping = snapshotTree(codexLocal);
  const agentTomlPath = path.join(project, '.codex', 'agents', 'explorer.toml');
  const agentToml = fs.readFileSync(agentTomlPath, 'utf8');
  const projected = snapshotTree(path.join(project, '.agents', 'skills'));
  assert.deepStrictEqual(codexSkillNames(project), ['change-verdict', 'code-review', 'code-trace', 'codex-local', 'git-worktree', 'tdd-workflow']);

  const before = snapshotTree(project);
  const planned = runCodexInstaller(project, PLAN_ARGS, project);
  assert.strictEqual(snapshotTree(project), before, '--plan must not write');
  const report = JSON.parse(planned.stdout);
  assert.deepStrictEqual(handlingOf(report), {
    'skills/change-verdict': 'retire',
    'skills/code-trace': 'keep-modified',
    'skills/git-worktree': 'keep-modified',
    'skills/tdd-workflow': 'retire',
  });
  assert.deepStrictEqual(report.diagnostics || [], []);
  assert.notStrictEqual(report.state, 'current');

  const updated = runCodexInstaller(project, ['--copy', '--update', '--force'], project);
  assert.strictEqual(updated.status, 1, outputOf(updated));
  assert.match(outputOf(updated), /retired=2/);
  assert.match(outputOf(updated), /collision preserved: skills\/code-trace/);
  assert.match(outputOf(updated), /collision preserved: skills\/git-worktree/);
  assert.deepStrictEqual(codexSkillNames(project), ['code-review', 'code-trace', 'codex-local', 'git-worktree']);
  assert.match(fs.readFileSync(modified, 'utf8'), /Local note\./);
  assert.strictEqual(fs.readlinkSync(retargeted), '../../third-party/code-review');
  assert.strictEqual(snapshotTree(codexLocal), nonOverlapping);
  assert.deepStrictEqual(thirdParty(), thirdPartyBefore);
  assert.strictEqual(fs.readFileSync(agentTomlPath, 'utf8'), agentToml);
  assert.strictEqual(snapshotTree(path.join(project, '.agents', 'skills')), projected);
  const receipt = readJson(project, '.codex', '.dhpk-installed.json');
  assert.deepStrictEqual(Object.keys(receipt.managed_entries.skills).filter((name) => ['change-verdict', 'tdd-workflow'].includes(name)), []);
  assert.deepStrictEqual(activeTransactionJournals(path.join(project, '.codex')), []);

  const replanned = JSON.parse(runCodexInstaller(project, PLAN_ARGS, project).stdout);
  assert.deepStrictEqual((replanned.missing || []).map((item) => item.path).filter((relative) => /change-verdict|tdd-workflow/.test(relative)), []);
  const again = runCodexInstaller(project, ['--copy', '--update', '--force'], project);
  assert.match(outputOf(again), /retired=0/);
  assert.deepStrictEqual(codexSkillNames(project), ['code-review', 'code-trace', 'codex-local', 'git-worktree']);
}));

test('a stale compatibility projection keeps the overlapping Codex copy and reports COMPATIBILITY_PROJECTION_STALE', () => withProject(overlapCheckout, (project) => {
  ok(runCodexInstaller(project, ['--copy', '--force'], project));
  projectCompatibilitySkills(project);
  fs.appendFileSync(path.join(project, 'skills', 'change-verdict', 'SKILL.md'), '\nEdited after projection.\n');
  const copy = snapshotTree(path.join(project, '.codex', 'skills', 'change-verdict'));

  const report = JSON.parse(runCodexInstaller(project, PLAN_ARGS, project).stdout);
  const stale = (report.diagnostics || []).filter((item) => item.code === 'COMPATIBILITY_PROJECTION_STALE');
  assert.deepStrictEqual(stale.map((item) => item.path), ['skills/change-verdict']);
  assert.match(stale[0].action, /npm run sync:local-skills/);
  const handling = handlingOf(report);
  assert.strictEqual(handling['skills/change-verdict'], undefined);
  assert.strictEqual(handling['skills/tdd-workflow'], 'retire');

  const updated = ok(runCodexInstaller(project, ['--copy', '--update', '--force'], project));
  assert.match(outputOf(updated), /COMPATIBILITY_PROJECTION_STALE: skills\/change-verdict/);
  assert.match(outputOf(updated), /npm run sync:local-skills/);
  assert.strictEqual(snapshotTree(path.join(project, '.codex', 'skills', 'change-verdict')), copy);
  assert.ok(!has(project, '.codex', 'skills', 'tdd-workflow'));
}));

test('Cursor --update inside the canonical source checkout skips relocatable Shared Project Projection', () => withProject(selfOverlapPlugin, (project) => {
  const first = ok(runCursorInstaller(project, ['--copy', '--force'], project));
  assert.match(outputOf(first), SKIPPED_CHECKOUT);
  assert.doesNotMatch(outputOf(first), OVERLAP_ERROR);
  assert.ok(!has(project, '.agents', '.dhpk-installed.json'));
  assert.ok(has(project, '.cursor', 'agents', 'reviewer.md'));
  assert.ok(has(project, '.cursor', 'skills', 'dhpk-portable', 'SKILL.md'));
  assert.deepStrictEqual(activeTransactionJournals(path.join(project, '.cursor')), []);

  ok(runCursorInstaller(project, ['--copy', '--update', '--force'], project));
  assert.ok(!has(project, '.agents', '.dhpk-installed.json'));
  assert.deepStrictEqual(activeTransactionJournals(path.join(project, '.cursor')), []);

  const planned = runCursorInstaller(project, PLAN_ARGS, project);
  assert.notStrictEqual(planned.status, 2, outputOf(planned));
  assert.notStrictEqual(JSON.parse(planned.stdout).state, 'blocked');
}));

// --- Projection Journal: one commit point across installer and publisher (#1235, ADR-0033) ---


// --- Explicit recovery (REQ-6) ---

// The Python installer that wrote Host journals is gone, and this release no
// longer recovers the ones it left (issue #1321): an active or incomplete
// journal fails closed and names the dhpk 0.74.x line that still recovers it.
// The projects below are recordings of what it left
// (tests/fixtures/legacy-journals/README.md).

// The recorded committed install, with its last Host journal turned into an
// incomplete rollback that still owes one restore: `.codex/agents/explorer.toml`
// from its backup.
function incompleteRollbackScenario(scratch, plugin) {
  restoreInterrupted('before', scratch, plugin);
  const hostRoot = path.join(scratch, '.codex');
  const name = fs.readdirSync(hostRoot).filter((entry) => /^\.dhpk-transaction-.*\.json$/.test(entry)).sort().pop();
  const journalPath = path.join(hostRoot, name);
  const journal = readJson(journalPath);
  const relative = 'agents/explorer.toml';
  const backup = `.dhpk-backups/${journal.run}/${relative}`;
  const live = path.join(hostRoot, relative);
  const bytes = fs.readFileSync(live);
  write(path.join(hostRoot, backup), bytes);
  fs.rmSync(live);
  journal.phase = 'rollback_incomplete';
  // A rollback never starts past the commit point, so no committing record remains.
  delete journal.shared_projection;
  journal.prunes = [{ relative, destination: relative, backup }];
  journal.mutations = [];
  journal.adoptions = [];
  journal.receipt_snapshot_present = true;
  journal.receipt_snapshot = readJson(hostRoot, '.dhpk-installed.json');
  fs.writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  return journal.run;
}

function restoreInterrupted(which, scratch, plugin) {
  restoreTree(loadLegacyFixture('python-codex-host-journal')[which], scratch, { '@@PROJECT@@': scratch, '@@PLUGIN@@': plugin });
}

test('an incomplete rollback fails closed naming dhpk 0.74.x, with and without --recover, and changes nothing', () => withScratch((scratch, plugin) => {
  incompleteRollbackScenario(scratch, plugin);
  const before = snapshotTree(scratch);
  for (const args of [['--copy', '--force'], ['--recover']]) {
    const result = runCodexInstaller(scratch, args, plugin);
    assert.strictEqual(result.status, 2, outputOf(result));
    assert.match(outputOf(result), /dhpk 0\.74\.x/);
    assert.match(outputOf(result), /--recover/);
    assert.strictEqual(snapshotTree(scratch), before, `${args.join(' ')} must change nothing`);
  }
}));

test('dhpk-install --recover reports an incomplete installer rollback as LEGACY_HOST_JOURNAL without a command', () => withScratch((scratch, plugin) => {
  const run = incompleteRollbackScenario(scratch, plugin);
  const before = snapshotTree(scratch);
  const result = recoverCli(scratch, '--json');
  assert.strictEqual(result.status, 2, outputOf(result));
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.ok, false);
  assert.strictEqual(report.sharedProjection.state, 'SKIPPED');
  assert.strictEqual(report.installerJournals.length, 1);
  const [entry] = report.installerJournals;
  assert.strictEqual(entry.host, '.codex');
  assert.strictEqual(entry.run, run);
  assert.strictEqual(entry.phase, 'rollback_incomplete');
  assert.strictEqual(entry.code, 'LEGACY_HOST_JOURNAL');
  assert.ok(!('command' in entry), 'no command can replay a journal this release does not recover');
  assert.match(entry.action, /dhpk 0\.74\.x/);
  assert.strictEqual(snapshotTree(scratch), before);
  const text = recoverCli(scratch);
  assert.strictEqual(text.status, 2, outputOf(text));
  assert.ok(outputOf(text).includes(`.codex transaction ${run} is rollback_incomplete; recover it with dhpk 0.74.x --recover`), outputOf(text));
}));

function hostJournalProject(scratch, content) {
  fs.mkdirSync(path.join(scratch, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(scratch, '.codex', '.dhpk-transaction-20260101T000000Z-1.json'), content);
}

test('dhpk-install --recover with a blocking Host journal skips every mutating recovery and changes nothing', () => withScratch((scratch, plugin) => {
  restoreInterrupted('interrupted', scratch, plugin);
  // The recording also holds a v3 Publisher journal; unheld, recovery rolls it back.
  const publisherJournal = path.join(scratch, '.agents', '.dhpk-installed.transaction.json');
  const journal = readJson(publisherJournal);
  delete journal.hold;
  journal.phase = 'publishing';
  fs.writeFileSync(publisherJournal, `${JSON.stringify(journal, null, 2)}\n`);
  assert.ok(activeTransactionJournals(path.join(scratch, '.codex')).length > 0, 'the Host journal must be active');
  const before = snapshotTree(scratch);
  const result = recoverCli(scratch, '--json');
  assert.strictEqual(result.status, 2, outputOf(result));
  const report = JSON.parse(result.stdout);
  assert.strictEqual(snapshotTree(scratch), before, 'no mutating recovery may run while a Host journal blocks');
  assert.strictEqual(report.ok, false);
  assert.ok(report.installerJournals.some((entry) => entry.code === 'LEGACY_HOST_JOURNAL'), outputOf(result));
  assert.strictEqual(report.sharedProjection.state, 'SKIPPED', 'the skipped step must be marked, not shown as run');
  assert.strictEqual(report.projectionJournal.state, 'SKIPPED');
  assert.match(outputOf(recoverCli(scratch)), /shared projection: SKIPPED/);
  assert.strictEqual(snapshotTree(scratch), before);
}));

for (const [label, content] of [['an empty object', '{}'], ['an unknown phase', '{"phase":"weird"}'], ['a null phase', '{"phase":null}'], ['a numeric phase', '{"phase":3}']]) {
  test(`dhpk-install --recover blocks on a Host journal with ${label}`, () => withScratch((scratch) => {
    hostJournalProject(scratch, content);
    const before = snapshotTree(scratch);
    const result = recoverCli(scratch, '--json');
    assert.strictEqual(result.status, 2, outputOf(result));
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.ok, false);
    assert.strictEqual(report.installerJournals.length, 1, outputOf(result));
    assert.match(report.installerJournals[0].error, /unsupported phase/);
    assert.strictEqual(snapshotTree(scratch), before);
  }));
}

for (const phase of ['committed', 'rolled_back']) {
  test(`dhpk-install --recover ignores a ${phase} Host journal`, () => withScratch((scratch) => {
    hostJournalProject(scratch, JSON.stringify({ phase }));
    const result = recoverCli(scratch, '--json');
    assert.strictEqual(JSON.parse(result.stdout).installerJournals.length, 0, outputOf(result));
  }));
}

test('dhpk-install --recover reports the active journal of the recorded killed update as LEGACY_HOST_JOURNAL', () => withScratch((scratch, plugin) => {
  restoreInterrupted('interrupted', scratch, plugin);
  const [active] = activeTransactionJournals(path.join(scratch, '.codex'));
  assert.ok(active, 'the recording must hold an active Host journal');
  const before = snapshotTree(scratch);
  const result = recoverCli(scratch, '--json');
  assert.strictEqual(result.status, 2, outputOf(result));
  const entry = JSON.parse(result.stdout).installerJournals.find((item) => item.phase === 'active');
  assert.ok(entry, outputOf(result));
  assert.strictEqual(entry.code, 'LEGACY_HOST_JOURNAL');
  assert.ok(!('command' in entry));
  assert.strictEqual(snapshotTree(scratch), before, 'the refused recovery changes nothing');
}));

function runDhpkInstall(project, args, home) {
  return spawnSync(process.execPath, [DHPK_INSTALL, ...args], {
    cwd: project,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env,
      HOME: home,
      CODEX_HOME: path.join(home, '.codex'),
      XDG_STATE_HOME: path.join(home, 'xdg-state'),
      PATH: '/usr/bin:/bin',
    },
  });
}

function parseInstallJson(result, label) {
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    assert.fail(`${label}: expected JSON stdout (${error.message})\nstatus=${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
  return null;
}

function ownedSkill(project) {
  const receipt = readJson(project, '.agents', '.dhpk-installed.json');
  const relative = receipt.managedPaths.filter((item) => item.endsWith('/SKILL.md')).sort()[0];
  assert.ok(relative, 'install must record a receipt-owned skill');
  const skillName = relative.split('/')[0];
  return {
    relative,
    skillName,
    display: `.agents/skills/${relative}`,
    file: path.join(project, '.agents', 'skills', relative),
    dir: path.join(project, '.agents', 'skills', skillName),
    displays: receipt.managedPaths
      .filter((item) => item === skillName || item.startsWith(`${skillName}/`))
      .map((item) => `.agents/skills/${item}`),
  };
}

function pathsOf(report) {
  const collected = [];
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (Array.isArray(value.affectedPaths)) collected.push(...value.affectedPaths);
    if (Array.isArray(value.paths)) collected.push(...value.paths);
    for (const child of Object.values(value)) visit(child);
  };
  visit(report);
  return collected;
}

function assertNamesPath(report, relative, label) {
  assert.ok(pathsOf(report).some((item) => item === relative || item.endsWith(`/${relative}`)),
    `${label}: affected paths must name ${relative}\n${JSON.stringify(pathsOf(report))}`);
}

test('status, plan, and verify report missing, changed, and symlinked receipt-owned skills, and update keeps the reason', () => {
  const project = projectRoot();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-2057-home-'));
  const outside = path.join(home, 'secret-target');
  fs.writeFileSync(outside, 'SECRET_TARGET_CONTENT\n');
  return cleaned([project, home], () => {
    const install = runDhpkInstall(project, ['codex-sync', 'install', '--project-root', project, '--yes', '--json'], home);
    assert.strictEqual(install.status, 0, outputOf(install));
    const skill = ownedSkill(project);
    const backup = path.join(home, 'skill-backup');
    fs.cpSync(skill.dir, backup, { recursive: true });
    const restore = () => {
      fs.rmSync(skill.dir, { recursive: true, force: true });
      fs.cpSync(backup, skill.dir, { recursive: true });
    };
    const readOnly = (args) => runDhpkInstall(project, args, home);

    const healthyStatus = readOnly(['status', '--all', '--project-root', project, '--offline', '--strict', '--json']);
    assert.strictEqual(healthyStatus.status, 1, outputOf(healthyStatus));
    assert.deepStrictEqual(parseInstallJson(healthyStatus, 'healthy status').summary.driftReasons, ['RETIRED_ROUTE']);
    const healthyPlan = readOnly(['codex-sync', 'plan', '--project-root', project, '--json']);
    assert.strictEqual(healthyPlan.status, 0, outputOf(healthyPlan));
    assert.strictEqual(parseInstallJson(healthyPlan, 'healthy plan').verdict, 'READY');
    const healthyVerify = readOnly(['verify', '--project-root', project, '--offline', '--strict', '--json']);
    assert.strictEqual(healthyVerify.status, 1, outputOf(healthyVerify));
    assert.deepStrictEqual(parseInstallJson(healthyVerify, 'healthy verify').structural.reasonCodes, ['RETIRED_ROUTE']);
    const healthyUpdate = readOnly(['codex-sync', 'update', '--project-root', project, '--yes', '--json']);
    assert.strictEqual(healthyUpdate.status, 0, outputOf(healthyUpdate));
    assert.strictEqual(parseInstallJson(healthyUpdate, 'healthy update').verdict, 'INSTALL_PASS');

    fs.rmSync(skill.dir, { recursive: true });
    const missingStatus = readOnly(['status', '--all', '--project-root', project, '--offline', '--strict', '--json']);
    assert.notStrictEqual(missingStatus.status, 0, outputOf(missingStatus));
    const missingStatusReport = parseInstallJson(missingStatus, 'missing status');
    assert.strictEqual(missingStatusReport.summary.verdict, 'BLOCKED');
    assert.ok(missingStatusReport.diagnostics.some((item) => item.code === 'MANAGED_CONTENT_MISSING'));
    for (const display of skill.displays) assert.ok(pathsOf(missingStatusReport).includes(display), JSON.stringify(pathsOf(missingStatusReport)));
    const missingPlan = readOnly(['codex-sync', 'plan', '--project-root', project, '--json']);
    assert.notStrictEqual(missingPlan.status, 0, outputOf(missingPlan));
    const missingPlanReport = parseInstallJson(missingPlan, 'missing plan');
    assert.strictEqual(missingPlanReport.verdict, 'BLOCKED');
    assert.ok([].concat(missingPlanReport.reasonCodes || [], missingPlanReport.reasonCode).includes('MANAGED_CONTENT_MISSING'));
    assertNamesPath(missingPlanReport, skill.relative, 'missing plan');
    assert.ok(missingPlanReport.remediation.length > 0);
    const missingVerify = readOnly(['verify', '--project-root', project, '--offline', '--strict', '--json']);
    assert.notStrictEqual(missingVerify.status, 0, outputOf(missingVerify));
    const missingVerifyReport = parseInstallJson(missingVerify, 'missing verify');
    assert.strictEqual(missingVerifyReport.structural.pass, false);
    assert.ok(missingVerifyReport.structural.reasonCodes.includes('MANAGED_CONTENT_MISSING'));
    const missingFinding = missingVerifyReport.classified.policyViolations.find((item) => item.code === 'MANAGED_CONTENT_MISSING');
    assert.ok(missingFinding && missingFinding.affectedPaths.some((item) => item.endsWith(skill.relative)));

    restore();
    fs.appendFileSync(skill.file, '\n# local edit\n');
    for (const [label, args] of [
      ['changed status', ['status', '--all', '--project-root', project, '--offline', '--strict', '--json']],
      ['changed plan', ['codex-sync', 'plan', '--project-root', project, '--json']],
      ['changed verify', ['verify', '--project-root', project, '--offline', '--strict', '--json']],
    ]) {
      const result = readOnly(args);
      assert.notStrictEqual(result.status, 0, outputOf(result));
      const report = parseInstallJson(result, label);
      assert.ok(JSON.stringify(report).includes('MANAGED_CONTENT_CHANGED'), `${label}\n${result.stdout}`);
      assertNamesPath(report, skill.relative, label);
    }

    restore();
    fs.rmSync(skill.file);
    fs.symlinkSync(outside, skill.file);
    for (const [label, args] of [
      ['symlink status', ['status', '--all', '--project-root', project, '--offline', '--strict', '--json']],
      ['symlink plan', ['codex-sync', 'plan', '--project-root', project, '--json']],
      ['symlink verify', ['verify', '--project-root', project, '--offline', '--strict', '--json']],
    ]) {
      const result = readOnly(args);
      assert.notStrictEqual(result.status, 0, outputOf(result));
      const text = `${result.stdout}\n${result.stderr}`;
      assert.ok(!text.includes('SECRET_TARGET_CONTENT'), `${label} followed the symlink`);
      const report = parseInstallJson(result, label);
      // Status and verify report the uninstall run, which names the link itself.
      const code = label === 'symlink plan' ? 'MANAGED_CONTENT_MISSING' : 'UNSAFE_PATH';
      assert.ok(JSON.stringify(report).includes(code), `${label}\n${result.stdout}`);
      assertNamesPath(report, skill.relative, label);
    }
    assert.ok(fs.lstatSync(skill.file).isSymbolicLink());
    assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'SECRET_TARGET_CONTENT\n');

    restore();
    fs.rmSync(skill.dir, { recursive: true });
    const update = readOnly(['codex-sync', 'update', '--project-root', project, '--yes', '--json']);
    assert.notStrictEqual(update.status, 0, outputOf(update));
    const updateReport = parseInstallJson(update, 'missing update');
    assert.strictEqual(updateReport.verdict, 'BLOCKED');
    assert.ok(updateReport.reasonCodes.includes('MANAGED_CONTENT_MISSING'), JSON.stringify(updateReport.reasonCodes));
    assert.ok(!updateReport.reasonCodes.every((code) => code === 'INSTALL_FAILED'));
    assertNamesPath(updateReport, skill.relative, 'missing update');
    assert.ok(Array.isArray(updateReport.remediation) && updateReport.remediation.length > 0 && updateReport.remediation[0].summary);
    assert.strictEqual(fs.existsSync(skill.dir), false);
  });
});

run('install-codex-sync-shared');
