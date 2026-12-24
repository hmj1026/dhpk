'use strict';

require('./_lib/ungated-installer');
const { test, run, assert } = require('./_lib/tinytest');
const { copyDereferenced } = require('./_lib/copy-dereferenced');

// Behavioral coverage for install-codex-skills.sh (install-codex-skills-reconciliation).
// Every installer invocation remains a real child process so exit status,
// stdout JSON, process-group cleanup, and cwd restoration stay under test.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseFrontmatter } = require('../scripts/lib/agent-plugin-package');
const { extractMetadata } = require('../scripts/ci/_lib/frontmatter');
const fixtures = require('./_lib/native-installer-lifecycle-fixture');

const {
  ROOT, runInstaller, projectRoot, copyDistributionInventory, completeTreeFingerprint,
  rewriteAgentAsHistoricalManagedSymlink, firstRuntimeSupportSkillName, firstNativeManagedSkill,
  runtimeSupportSkillNames, CODEX_STUB_BIN,
} = fixtures;

const rm = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
const out = (r) => `${r.stdout}\n${r.stderr}`;
const rd = (p) => fs.readFileSync(p, 'utf8');
const rj = (p) => JSON.parse(rd(p));
const wj = (p, v) => fs.writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);
const mkTmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const succeeds = (r) => { assert.strictEqual(r.status, 0, out(r)); return r; };
const fails = (r) => { assert.notStrictEqual(r.status, 0, out(r)); return r; };
const using = (dirs, fn) => { try { return fn(); } finally { rm(...dirs); } };
const receiptOf = (scratch) => path.join(scratch, '.codex', '.dhpk-installed.json');
const skillsDir = (scratch) => path.join(scratch, '.codex', 'skills');
const firstIn = (scratch, dir) => fs.readdirSync(path.join(scratch, '.codex', dir))[0];
const inventoryOf = (plugin) => path.join(plugin, 'manifests', 'distribution-inventory.json');
const copyPluginJson = (plugin) => {
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), path.join(plugin, '.claude-plugin', 'plugin.json'));
};
const LEGACY_RECEIPT = { fingerprint_algorithm: 'tree-merkle-v1', plugin_version: 'legacy', mode: 'copy', installed_at: '2020-01-01T00:00:00Z' };

// Runs fn(scratch) against a fresh project, always cleaning up the project and extra dirs.
const withScratch = (fn, extra = []) => {
  const scratch = projectRoot();
  return using([scratch, ...extra], () => fn(scratch));
};
// Physical plugin fixture: codex/ + plugin.json (+ inventory). skills: 'all' | 'tdd' | 'none'.
function makePlugin(prefix, { skills = 'all', inventory = true } = {}) {
  const fakePlugin = mkTmp(prefix);
  copyDereferenced(path.join(ROOT, 'codex'), path.join(fakePlugin, 'codex'));
  if (skills !== 'all') rm(path.join(fakePlugin, 'codex', 'skills'));
  if (skills === 'tdd') {
    fs.mkdirSync(path.join(fakePlugin, 'codex', 'skills'), { recursive: true });
    copyDereferenced(path.join(ROOT, 'skills', 'tdd-workflow'), path.join(fakePlugin, 'codex', 'skills', 'tdd-workflow'));
  }
  copyPluginJson(fakePlugin);
  if (inventory) copyDistributionInventory(fakePlugin);
  return fakePlugin;
}
const withPlugin = (prefix, fn, opts, extra = []) => withScratch(
  (scratch) => {
    const fakePlugin = makePlugin(prefix, opts);
    return using([fakePlugin], () => fn(scratch, fakePlugin));
  }, extra);
// Installs a copy-mode baseline from the plugin fixture.
const baseline = (scratch, fakePlugin, args = ['--copy', '--force']) => succeeds(runInstaller(scratch, args, fakePlugin));
const editInventory = (plugin, fn) => { const inv = rj(inventoryOf(plugin)); fn(inv); wj(inventoryOf(plugin), inv); };
const retiredSkill = (over = {}) => ({
  id: 'retired-helper',
  name: 'dhpk-retired-helper',
  canonicalPath: 'skills/dhpk-retired-helper',
  retiredIn: '0.47.0',
  reasonCode: 'test-retirement',
  priorSurfaces: ['claude-core'],
  replacements: [{ kind: 'skill', id: 'tdd', mode: 'test-successor' }],
  rollback: { release: '0.46.1' },
  ...over,
});
const retiredFromRow = (entry) => retiredSkill({ id: entry.id, name: entry.name, canonicalPath: entry.path, priorSurfaces: entry.surfaces });

// The production inventory is alias-free for renamed public skills, while the
// installer still reads a small legacy-name projection when reconciling an
// old receipt. Keep that projection in an isolated physical plugin fixture so
// these tests exercise the oldName ledger without touching codex/ symlinks in
// the repository checkout.
function tddRenamePlugin() {
  const fakePlugin = mkTmp('dhpk-ics-tdd-rename-plugin-');
  const currentName = 'tdd-workflow';
  const legacyName = 'dhpk-tdd-workflow';
  const skillDir = path.join(fakePlugin, 'codex', 'skills', currentName);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---\nname: ${currentName}\ndescription: Synthetic legacy-name fixture.\n---\n\nFixture skill.\n`);
  copyPluginJson(fakePlugin);
  fs.mkdirSync(path.join(fakePlugin, 'scripts', 'lib'), { recursive: true });
  fs.copyFileSync(
    path.join(ROOT, 'scripts', 'lib', 'portable-skill-metadata.js'),
    path.join(fakePlugin, 'scripts', 'lib', 'portable-skill-metadata.js'),
  );
  fs.mkdirSync(path.join(fakePlugin, 'manifests'), { recursive: true });
  fs.writeFileSync(inventoryOf(fakePlugin), JSON.stringify({
    skills: [{
      id: 'tdd',
      name: currentName,
      path: `skills/${currentName}`,
      // This is the installer-facing migration projection. The canonical
      // inventory carries the same relationship in renamed_skill_names and
      // does not publish an active alias.
      legacy_names: [legacyName],
      lifecycle: 'promoted',
      surfaces: ['codex-sync'],
    }],
    renamed_skill_names: [{
      id: 'tdd',
      oldName: legacyName,
      oldPath: `skills/${legacyName}`,
      newName: currentName,
      newPath: `skills/${currentName}`,
      rollback: { release: '0.62.4' },
    }],
    supporting_assets: [],
  }, null, 2));
  return { fakePlugin, currentName, legacyName };
}

// Runs fn against a scratch project installed from the tdd rename plugin.
function withRename(fn, extra = []) {
  const { fakePlugin, currentName, legacyName } = tddRenamePlugin();
  return withScratch((scratch) => {
    baseline(scratch, fakePlugin);
    const names = {
      scratch, fakePlugin, currentName, legacyName, receiptPath: receiptOf(scratch),
      currentTarget: path.join(skillsDir(scratch), currentName),
      legacyTarget: path.join(skillsDir(scratch), legacyName),
    };
    return fn(names);
  }, [fakePlugin, ...extra]);
}
// Rewrites the receipt as a schema-2 receipt that owns the legacy destination.
function toLegacyReceipt({ receiptPath, currentName, legacyName, legacyTarget }, { pluginVersion = 'legacy', sourceFingerprint = 'legacy', fingerprint = true } = {}) {
  const receipt = rj(receiptPath);
  const entry = receipt.managed_entries.skills[currentName];
  assert.ok(entry, `expected initial receipt entry for ${currentName}`);
  delete receipt.managed_entries.skills[currentName];
  Object.assign(entry, {
    destination: `skills/${legacyName}`,
    source: `skills/${legacyName}`,
    ownership_marker: `copy:skills/${legacyName}`,
  });
  if (fingerprint) {
    entry.destination_fingerprint = completeTreeFingerprint(legacyTarget);
    entry.fingerprint = entry.destination_fingerprint;
  }
  Object.assign(receipt, { schema_version: 2, plugin_version: pluginVersion, source_fingerprint: sourceFingerprint });
  receipt.managed_entries.skills[legacyName] = entry;
  wj(receiptPath, receipt);
}

function rewriteSkillAsHistoricalManagedSymlink(project, skillName, pluginRoot = ROOT) {
  const codex = path.join(project, '.codex');
  const receiptPath = path.join(codex, '.dhpk-installed.json');
  const receipt = rj(receiptPath);
  const relative = `skills/${skillName}`;
  const source = path.join(pluginRoot, 'codex', relative);
  const destination = path.join(codex, relative);
  const linkTarget = path.resolve(source);
  rm(destination);
  fs.symlinkSync(linkTarget, destination, 'dir');
  const entry = receipt.managed_entries.skills[skillName];
  assert.ok(entry, `receipt must own ${skillName} before synthesizing history`);
  Object.assign(entry, { mode: 'symlink', destination_target: linkTarget, ownership_marker: `symlink:${relative}` });
  delete entry.metadata_projection;
  wj(receiptPath, receipt);
  return { receiptPath, source, destination, relative, linkTarget };
}

function recoveryJournal(project, receipt, pid, run, { mutations = [], adoptions = [] } = {}) {
  const relative = `.dhpk-transaction-${run}.json`;
  wj(path.join(project, '.codex', relative), {
    run,
    pid,
    relative,
    phase: 'active',
    started: true,
    plugin_version: receipt.plugin_version,
    fingerprint_algorithm: 'tree-merkle-v1',
    source_fingerprint: receipt.source_fingerprint,
    receipt_snapshot_present: true,
    receipt_snapshot: receipt,
    prunes: [],
    mutations,
    adoptions,
  });
}

// Every entry's type, mode and content, so "changes nothing" is byte-exact.
function treeState(root) {
  const lines = [];
  const visit = (current, relative) => {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) lines.push(`link:${relative}:${fs.readlinkSync(current)}`);
    else if (stat.isDirectory()) {
      lines.push(`dir:${relative}`);
      for (const child of fs.readdirSync(current).sort()) visit(path.join(current, child), `${relative}/${child}`);
    } else lines.push(`file:${relative}:${stat.mode & 0o777}:${fs.readFileSync(current).toString('base64')}`);
  };
  visit(root, '.');
  return lines;
}

test('copy mode materializes skills/agents and records the install manifest', () => {
  withScratch((scratch) => {
    succeeds(runInstaller(scratch, ['--copy', '--force']));
    const codex = path.join(scratch, '.codex');
    const skillName = firstNativeManagedSkill(scratch);
    assert.ok(fs.readdirSync(path.join(codex, 'agents')).length > 0, 'expected copied Codex agents');
    assert.ok(!fs.lstatSync(path.join(codex, 'skills', skillName)).isSymbolicLink(), 'copy mode must materialize runtime-support files');
    const manifest = rj(receiptOf(scratch));
    assert.strictEqual(manifest.schema_version, 3);
    for (const kind of ['skills', 'agents', 'supporting_assets']) assert.ok(manifest.managed_entries && manifest.managed_entries[kind]);
    const supporting = manifest.managed_entries.supporting_assets['dhpk/agent-traps/_common/prompt-defense.md'];
    assert.ok(supporting, 'expected the Codex prompt-defense trap sheet to be receipt-managed');
    assert.strictEqual(supporting.destination, 'dhpk/agent-traps/_common/prompt-defense.md');
    assert.strictEqual(supporting.source, 'dhpk/agent-traps/_common/prompt-defense.md');
    assert.strictEqual(supporting.mode, 'copy');
    assert.ok(fs.existsSync(path.join(codex, supporting.destination)),
      'receipt-managed Codex supporting assets must materialize in the clean project');
    assert.match(supporting.source_fingerprint, /^[a-f0-9]{64}$/);
    const skillEntry = manifest.managed_entries.skills[skillName];
    assert.strictEqual(skillEntry.destination, `skills/${skillName}`);
    assert.strictEqual(skillEntry.source, `skills/${skillName}`);
    assert.strictEqual(skillEntry.mode, 'copy');
    for (const key of ['source_fingerprint', 'destination_fingerprint', 'fingerprint']) assert.match(skillEntry[key], /^[a-f0-9]{64}$/);
    assert.ok(typeof skillEntry.id === 'string' && skillEntry.id.length > 0);
    assert.strictEqual(skillEntry.name, skillName);
    assert.ok(skillEntry.ownership_marker);
    assert.strictEqual(manifest.mode, 'copy');
    assert.strictEqual(manifest.plugin_version, JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin/plugin.json'))).version);
  });
});

test('default mode materializes portable skills and Codex agent role files', () => {
  withScratch((scratch) => {
    succeeds(runInstaller(scratch, ['--force']));
    const codex = path.join(scratch, '.codex');
    const skillName = firstNativeManagedSkill(scratch);
    const agentName = firstIn(scratch, 'agents');
    const receipt = rj(receiptOf(scratch));
    assert.ok(fs.lstatSync(path.join(codex, 'skills', skillName)).isDirectory(),
      'default mode must materialize a physical portable skill tree');
    assert.ok(fs.lstatSync(path.join(codex, 'agents', agentName)).isFile(),
      'Codex agent role TOMLs must be physical files for runtime discovery');
    assert.strictEqual(receipt.mode, 'symlink');
    assert.strictEqual(receipt.managed_entries.skills[skillName].mode, 'copy');
    assert.strictEqual(receipt.managed_entries.skills[skillName].metadata_projection, 'portable-skill-metadata.v1');
    assert.strictEqual(receipt.managed_entries.agents[agentName].mode, 'copy');
  });
});

test('ordinary update migrates a historical managed agent symlink only once', () => {
  withScratch((scratch) => {
    succeeds(runInstaller(scratch, ['--force']));
    const agentName = firstIn(scratch, 'agents');
    const skillTarget = path.join(skillsDir(scratch), firstIn(scratch, 'skills'));
    const skillSource = fs.realpathSync(skillTarget);
    const historical = rewriteAgentAsHistoricalManagedSymlink(scratch, agentName);

    const planned = runInstaller(scratch, ['--update', '--plan', '--json', '--force']);
    assert.strictEqual(planned.status, 1, out(planned));
    const plan = JSON.parse(planned.stdout);
    assert.deepStrictEqual(plan.updates.map((entry) => entry.path), [historical.relative]);
    assert.deepStrictEqual(plan.collisions, []);

    succeeds(runInstaller(scratch, ['--update', '--force']));
    assert.ok(fs.lstatSync(historical.destination).isFile(), 'managed role must migrate to a physical file');
    assert.strictEqual(rd(historical.destination), rd(historical.source));
    assert.strictEqual(fs.realpathSync(skillTarget), skillSource, 'unrelated skill symlink must remain unchanged');
    const receipt = rj(historical.receiptPath);
    assert.strictEqual(receipt.mode, 'symlink');
    assert.strictEqual(receipt.managed_entries.agents[agentName].mode, 'copy');
    assert.strictEqual(receipt.reconciliation.updated, 1);

    succeeds(runInstaller(scratch, ['--update', '--force']));
    const repeatedReceipt = rj(historical.receiptPath);
    assert.strictEqual(repeatedReceipt.reconciliation.updated, 0);
    assert.strictEqual(repeatedReceipt.reconciliation.backed_up, 0);
  });
});

test('explicit legacy migration rematerializes exact agent symlinks as physical files', () => {
  withScratch((scratch) => {
    succeeds(runInstaller(scratch, ['--force']));
    const agentName = firstIn(scratch, 'agents');
    const historical = rewriteAgentAsHistoricalManagedSymlink(scratch, agentName);
    const legacyReceipt = rj(historical.receiptPath);
    Object.assign(legacyReceipt, { schema_version: 2, plugin_version: 'legacy', source_fingerprint: 'legacy' });
    wj(historical.receiptPath, legacyReceipt);

    succeeds(runInstaller(scratch, ['--migrate', '--update', '--force']));
    assert.ok(fs.lstatSync(historical.destination).isFile(),
      'legacy migration must not record copy ownership while leaving an agent symlink');
    const receipt = rj(historical.receiptPath);
    assert.strictEqual(receipt.schema_version, 3);
    assert.strictEqual(receipt.managed_entries.agents[agentName].mode, 'copy');
  });
});

test('ordinary update preserves a retargeted historical agent symlink as a collision', () => {
  const outside = mkTmp('dhpk-agent-retarget-');
  withScratch((scratch) => {
    succeeds(runInstaller(scratch, ['--force']));
    const agentName = firstIn(scratch, 'agents');
    const replacement = path.join(outside, agentName);
    fs.copyFileSync(path.join(ROOT, 'codex', 'agents', agentName), replacement);
    const historical = rewriteAgentAsHistoricalManagedSymlink(scratch, agentName, replacement);

    const planned = runInstaller(scratch, ['--update', '--plan', '--json', '--force']);
    assert.strictEqual(planned.status, 1, out(planned));
    const collision = JSON.parse(planned.stdout).collisions.find((entry) => entry.path === historical.relative);
    assert.ok(collision, planned.stdout);
    assert.strictEqual(collision.ownership, 'unowned-collision');

    const updated = fails(runInstaller(scratch, ['--update', '--force']));
    assert.match(out(updated), /--adopt/);
    assert.ok(fs.lstatSync(historical.destination).isSymbolicLink());
    assert.strictEqual(fs.realpathSync(historical.destination), replacement);
  }, [outside]);
});

test('copy-mode legacy migration preserves a receipt-owned retargeted symlink with identical content', () => {
  const userOwned = mkTmp('dhpk-ics-migrate-identical-target-');
  withRename((n) => {
    const source = path.join(n.fakePlugin, 'codex', 'skills', n.currentName);
    const replacement = path.join(userOwned, n.currentName);
    fs.renameSync(n.currentTarget, n.legacyTarget);
    copyDereferenced(source, replacement);
    rm(n.legacyTarget);
    fs.symlinkSync(replacement, n.legacyTarget, 'dir');
    toLegacyReceipt(n, { fingerprint: false });

    const migrated = succeeds(runInstaller(n.scratch, ['--copy', '--migrate', '--force'], n.fakePlugin));
    assert.ok(fs.lstatSync(n.legacyTarget).isSymbolicLink(), 'retargeted legacy symlink must be preserved');
    assert.strictEqual(fs.realpathSync(n.legacyTarget), fs.realpathSync(replacement));
    assert.ok(rj(n.receiptPath).orphaned_entries[`skills/${n.legacyName}`], 'retargeted legacy path must be recorded as orphaned');
    assert.match(out(migrated), /legacy conflict|orphaned|preserved/i);
  }, [userOwned]);
});

test('skill sources fail closed when distribution metadata is missing', () => {
  withPlugin('dhpk-ics-missing-metadata-plugin-', (scratch, fakePlugin) => {
    const res = fails(runInstaller(scratch, ['--copy', '--force'], fakePlugin));
    assert.match(out(res), /skill metadata|distribution inventory|id|name/i);
    assert.ok(!fs.existsSync(receiptOf(scratch)), 'metadata validation must fail before writing a schema-v3 receipt');
  }, { skills: 'tdd', inventory: false });
});

test('skill sources fail closed when distribution metadata is incomplete', () => {
  withPlugin('dhpk-ics-incomplete-metadata-plugin-', (scratch, fakePlugin) => {
    fs.mkdirSync(path.join(fakePlugin, 'manifests'), { recursive: true });
    fs.writeFileSync(inventoryOf(fakePlugin), JSON.stringify({
      skills: [{ name: 'tdd-workflow', legacy_names: ['dhpk-tdd-workflow'] }],
      supporting_assets: [],
    }));
    const res = fails(runInstaller(scratch, ['--copy', '--force'], fakePlugin));
    assert.match(out(res), /skill metadata|id|incomplete|distribution inventory/i);
    assert.ok(!fs.existsSync(receiptOf(scratch)), 'incomplete metadata must fail before writing a schema-v3 receipt');
  }, { skills: 'tdd', inventory: false });
});

for (const brokenSource of [false, true]) {
  test(`${brokenSource ? 'broken' : 'external'} source symlink is rejected before receipt mutation`, () => {
    const outside = mkTmp('dhpk-ics-source-symlink-outside-');
    withPlugin('dhpk-ics-source-symlink-plugin-', (scratch, fakePlugin) => {
      baseline(scratch, fakePlugin);
      const malicious = 'flow-guide';
      assert.ok(fs.readdirSync(path.join(fakePlugin, 'codex', 'skills')).includes(malicious), 'fixture needs a selected common skill source');
      const outsideSource = path.join(outside, malicious);
      fs.mkdirSync(outsideSource, { recursive: true });
      fs.writeFileSync(path.join(outsideSource, 'escaped.txt'), 'outside source\n');
      const maliciousSource = path.join(fakePlugin, 'codex', 'skills', malicious);
      rm(maliciousSource);
      const sourceLinkTarget = brokenSource ? path.join(fakePlugin, 'codex/skills/missing-target') : outsideSource;
      fs.symlinkSync(sourceLinkTarget, maliciousSource, 'dir');

      const receiptBefore = rd(receiptOf(scratch));
      const updated = fails(runInstaller(scratch, ['--copy', '--update', '--force'], fakePlugin));
      assert.match(out(updated), brokenSource ? /broken symlink/i : /(source|symlink|outside|escape)/i);
      assert.ok(fs.lstatSync(maliciousSource).isSymbolicLink());
      assert.strictEqual(fs.readlinkSync(maliciousSource), sourceLinkTarget);
      assert.strictEqual(rd(receiptOf(scratch)), receiptBefore, 'source validation must fail before receipt mutation');
    }, {}, [outside]);
  });
}

test('malformed retirement metadata fails closed before receipt mutation', () => {
  withPlugin('dhpk-ics-retirement-metadata-plugin-', (scratch, fakePlugin) => {
    baseline(scratch, fakePlugin);
    editInventory(fakePlugin, (inventory) => {
      inventory.retired_skills = [retiredSkill({
        replacements: [{ kind: 'skill', id: 'tdd', mode: 'test-successor', unexpected: 'must-not-leak' }],
      })];
    });
    const receiptBefore = rd(receiptOf(scratch));
    const updated = fails(runInstaller(scratch, ['--copy', '--update', '--force'], fakePlugin));
    assert.match(out(updated), /(retirement|metadata|unknown|not allowed)/i);
    assert.strictEqual(rd(receiptOf(scratch)), receiptBefore, 'malformed metadata must not mutate the receipt');
  });
});

test('agent retirement successors must exist in the inventory-owned roster', () => {
  withPlugin('dhpk-ics-agent-roster-plugin-', (scratch, fakePlugin) => {
    baseline(scratch, fakePlugin);
    editInventory(fakePlugin, (inventory) => {
      inventory.retired_skills = [retiredSkill({
        replacements: [{ kind: 'agent', id: 'not-an-agent', mode: 'playwright-journey' }],
      })];
    });
    const receiptBefore = rd(receiptOf(scratch));
    const updated = fails(runInstaller(scratch, ['--copy', '--update', '--force'], fakePlugin));
    assert.match(out(updated), /inventory-owned active agent|agent.*roster/i);
    assert.strictEqual(rd(receiptOf(scratch)), receiptBefore, 'invalid agent successor must not mutate the receipt');
  });
});

for (const brokenSymlink of [false, true]) {
  test(`retirement prune restores ${brokenSymlink ? 'a broken symlink' : 'a directory'} when a later destination path fails preflight`, () => {
    const external = mkTmp('dhpk-ics-prune-rollback-outside-');
    const fakePlugin = mkTmp('dhpk-ics-prune-rollback-plugin-');
    withScratch((scratch) => {
      copyDereferenced(path.join(ROOT, 'codex'), path.join(fakePlugin, 'codex'));
      const fixtureSkills = path.join(fakePlugin, 'codex', 'skills');
      for (const name of fs.readdirSync(fixtureSkills)) {
        const skillRoot = path.join(fixtureSkills, name);
        if (fs.lstatSync(skillRoot).isSymbolicLink()) {
          const resolvedSource = fs.realpathSync(skillRoot);
          fs.rmSync(skillRoot);
          copyDereferenced(resolvedSource, skillRoot);
        }
        assert.ok(fs.lstatSync(skillRoot).isDirectory(), 'fixture skill roots must be physical directories');
        assert.ok(fs.realpathSync(skillRoot).startsWith(`${fakePlugin}${path.sep}`), 'fixture skill roots must remain inside the plugin');
      }
      copyPluginJson(fakePlugin);
      copyDistributionInventory(fakePlugin);
      succeeds(runInstaller(scratch, [...(brokenSymlink ? [] : ['--copy']), '--force', '--skill', 'legacy-code-characterization'], fakePlugin));

      const retired = 'legacy-characterization-tests';
      editInventory(fakePlugin, (inventory) => {
        const retiredEntry = inventory.skills.find((entry) => entry.name === retired);
        inventory.skills = inventory.skills.filter((entry) => entry.name !== retired);
        inventory.retired_skills = [retiredFromRow(retiredEntry)];
      });

      const externalDhpk = path.join(external, 'dhpk');
      fs.mkdirSync(externalDhpk, { recursive: true });
      fs.writeFileSync(path.join(externalDhpk, 'keep.txt'), 'external keep\n');
      const dhpkLink = path.join(scratch, '.codex', 'dhpk');
      rm(dhpkLink);
      fs.symlinkSync(externalDhpk, dhpkLink, 'dir');
      const retiredTarget = path.join(skillsDir(scratch), retired);
      const brokenLinkTarget = path.join(fakePlugin, 'codex', 'skills', retired);
      if (brokenSymlink) {
        rewriteSkillAsHistoricalManagedSymlink(scratch, retired, fakePlugin);
        assert.ok(fs.lstatSync(retiredTarget).isSymbolicLink());
        assert.strictEqual(fs.readlinkSync(retiredTarget), brokenLinkTarget);
      }
      rm(path.join(fakePlugin, 'codex', 'skills', retired));
      if (brokenSymlink) assert.ok(!fs.existsSync(retiredTarget), 'retired source removal must leave a dangling managed link');
      const journalsBefore = fs.readdirSync(path.join(scratch, '.codex'));
      const receiptPath = receiptOf(scratch);
      const receiptBefore = rd(receiptPath);

      const updated = fails(runInstaller(scratch, ['--copy', '--migrate', '--update', '--force'], fakePlugin));
      if (brokenSymlink) {
        assert.doesNotThrow(() => fs.lstatSync(retiredTarget), 'retired broken symlink must be restored');
        assert.ok(fs.lstatSync(retiredTarget).isSymbolicLink());
        assert.strictEqual(fs.readlinkSync(retiredTarget), brokenLinkTarget);
        // The rollback finishes: no Projection Journal or Host journal is left in flight.
        assert.ok(!fs.existsSync(path.join(scratch, '.agents', '.dhpk-projection-journal.json')), [
          'retirement rollback must not leave an unfinished Projection Journal',
          updated.stderr.split(scratch).join('<project>').split(fakePlugin).join('<plugin>').split(external).join('<external>').slice(-6000),
        ].join('\n'));
        const newJournals = fs.readdirSync(path.join(scratch, '.codex')).filter((name) =>
          /^\.dhpk-transaction-.*\.json$/.test(name) && !journalsBefore.includes(name));
        assert.deepStrictEqual(newJournals, [], 'the JS installer writes no Host journal');
      } else {
        assert.ok(fs.existsSync(retiredTarget), 'retirement target must be restored after later preflight failure');
      }
      assert.strictEqual(rd(receiptPath), receiptBefore, 'failed transaction must retain the prior receipt');
      assert.strictEqual(rd(path.join(externalDhpk, 'keep.txt')), 'external keep\n');
      if (brokenSymlink) {
        fs.unlinkSync(dhpkLink);
        succeeds(runInstaller(scratch, ['--copy', '--migrate', '--update', '--force'], fakePlugin));
        assert.ok(!fs.existsSync(retiredTarget));
        assert.throws(() => fs.lstatSync(retiredTarget), { code: 'ENOENT' });
      }
    }, [fakePlugin, external]);
  });
}

// Recovering a dhpk 0.72/0.73 Host journal (adoption, mutation, prune rollback)
// is retired (issue #1321): every such journal fails closed before anything is
// touched, however its lists are shaped.
test('an active Host journal with rollback lists fails closed naming dhpk 0.74.x and changes nothing', () => {
  withPlugin('dhpk-ics-recovery-plugin-', (scratch, fakePlugin) => {
    const relative = 'skills/tdd-workflow';
    const codexRoot = path.join(scratch, '.codex');
    const destination = path.join(codexRoot, relative);
    const installed = baseline(scratch, fakePlugin);
    const receipt = rj(receiptOf(scratch));
    const run = `20990101T000002Z-${installed.pid}`;
    const backupRelative = `.dhpk-backups/${run}/${relative}`;
    const backup = path.join(codexRoot, backupRelative);
    rm(destination);
    fs.writeFileSync(destination, 'published transaction bytes\n');
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, 'regular rollback copy\n');
    const zero = '0'.repeat(64);
    recoveryJournal(scratch, receipt, installed.pid, run, {
      mutations: [{ relative, destination: relative, backup: backupRelative, expected: zero }],
      adoptions: [{ relative, destination: relative, backup: backupRelative, quarantine: null, expected_source: receipt.source_fingerprint, expected_destination: zero, published: null, phase: 'prepared' }],
    });
    const before = treeState(scratch);

    for (const args of [['--copy', '--update', '--force'], ['--recover']]) {
      const refused = runInstaller(scratch, args, fakePlugin);
      assert.strictEqual(refused.status, 2, out(refused));
      assert.match(out(refused), /dhpk 0\.74\.x/);
      assert.match(out(refused), /--recover/);
      assert.deepStrictEqual(treeState(scratch), before, `${args.join(' ')} must change nothing`);
    }
  });
});

test('supporting-only installs remain compatible without skill metadata', () => {
  withPlugin('dhpk-ics-supporting-only-plugin-', (scratch, fakePlugin) => {
    succeeds(runInstaller(scratch, ['--copy', '--force'], fakePlugin));
    const receipt = rj(receiptOf(scratch));
    assert.deepStrictEqual(receipt.managed_entries.skills, {});
    assert.ok(Object.keys(receipt.managed_entries.agents).length > 0);
  }, { skills: 'none', inventory: false });
});

test('copy mode excludes ignored Python bytecode from projection and fingerprints', () => {
  withPlugin('dhpk-ics-bytecode-plugin-', (scratch, fakePlugin) => {
    const libParts = ['codex', 'skills', 'code-trace', 'scripts', 'fixture_runtime_lib'];
    const bytecodeDir = path.join(fakePlugin, ...libParts, '__pycache__');
    const bytecode = path.join(bytecodeDir, 'fixture.pyc');
    const standaloneBytecode = path.join(fakePlugin, ...libParts, 'standalone-fixture.pyc');
    // cpSync keeps nested directory symlinks (codex/skills/code-trace ->
    // skills/code-trace) even with dereference, so materialize a real copy.
    const skillDir = path.join(fakePlugin, 'codex', 'skills', 'code-trace');
    if (fs.lstatSync(skillDir).isSymbolicLink()) {
      const source = fs.realpathSync(skillDir);
      fs.rmSync(skillDir);
      fs.cpSync(source, skillDir, { recursive: true });
    }
    fs.mkdirSync(bytecodeDir, { recursive: true });
    // The bytecode fixture must land in the scratch plugin, never in the
    // canonical skills/ tree: a leak races concurrent source fingerprints.
    for (const target of [bytecodeDir, path.dirname(standaloneBytecode)]) {
      const real = fs.realpathSync(target);
      assert.ok(real.startsWith(`${fakePlugin}${path.sep}`), `bytecode fixture escapes the scratch plugin via ${real}`);
    }
    fs.writeFileSync(bytecode, 'fixture-bytecode-v1\n');
    fs.writeFileSync(standaloneBytecode, 'standalone-bytecode-v1\n');

    baseline(scratch, fakePlugin);
    const before = rj(receiptOf(scratch));
    const copiedBytecode = path.join(scratch, '.codex', 'skills', 'code-trace', 'scripts', 'fixture_runtime_lib', '__pycache__', 'fixture.pyc');
    const copiedStandaloneBytecode = path.join(scratch, '.codex', 'skills', 'code-trace', 'scripts', 'fixture_runtime_lib', 'standalone-fixture.pyc');
    assert.ok(!fs.existsSync(copiedBytecode), 'copy mode must omit ignored Python bytecode');
    assert.ok(!fs.existsSync(copiedStandaloneBytecode), 'copy mode must omit standalone .pyc files');

    fs.writeFileSync(bytecode, 'fixture-bytecode-v2\n');
    fs.writeFileSync(standaloneBytecode, 'standalone-bytecode-v2\n');
    baseline(scratch, fakePlugin, ['--copy', '--update', '--force']);
    const after = rj(receiptOf(scratch));
    assert.strictEqual(after.source_fingerprint, before.source_fingerprint,
      'ignored bytecode changes must not alter the source fingerprint');
    assert.ok(!fs.existsSync(copiedBytecode), 'update mode must continue omitting ignored Python bytecode');
    assert.ok(!fs.existsSync(copiedStandaloneBytecode), 'update mode must continue omitting standalone .pyc files');
  });
});

test('copy update cleans legacy bytecode from a historical pre-projection receipt', () => {
  withScratch((scratch) => {
    succeeds(runInstaller(scratch, ['--copy', '--force']));
    const receiptPath = receiptOf(scratch);
    const receipt = rj(receiptPath);
    const skillName = firstNativeManagedSkill(scratch);
    const skillTarget = path.join(skillsDir(scratch), skillName);
    const legacyBytecode = path.join(skillTarget, 'scripts', 'fixture_runtime_lib', '__pycache__', 'legacy.pyc');
    fs.mkdirSync(path.dirname(legacyBytecode), { recursive: true });
    fs.writeFileSync(legacyBytecode, 'legacy-bytecode\n');

    const entry = receipt.managed_entries.skills[skillName];
    assert.ok(entry, 'expected the native runtime-support receipt entry to exist');
    entry.destination_fingerprint = completeTreeFingerprint(skillTarget);
    entry.fingerprint = entry.destination_fingerprint;
    delete entry.metadata_projection;
    wj(receiptPath, receipt);

    succeeds(runInstaller(scratch, ['--copy', '--update', '--force']));
    assert.ok(!fs.existsSync(legacyBytecode), 'legacy ignored bytecode must be removed by a managed update');
    const after = rj(receiptPath);
    assert.strictEqual(after.reconciliation.state, 'current');
    assert.strictEqual(after.reconciliation.skipped_collision, 0);
    assert.ok(after.reconciliation.updated >= 1, 'legacy bytecode should trigger a clean destination refresh');
  });
});

test('default mode copies skill trees and --update preserves edited copied content', () => {
  withScratch((scratch) => {
    succeeds(runInstaller(scratch, ['--force']));
    const skillName = firstNativeManagedSkill(scratch);
    const skillTarget = path.join(skillsDir(scratch), skillName);
    assert.ok(fs.lstatSync(skillTarget).isDirectory());
    assert.ok(!fs.lstatSync(skillTarget).isSymbolicLink());

    succeeds(runInstaller(scratch, ['--copy', '--update', '--force']));
    const skillFile = path.join(skillTarget, 'SKILL.md');
    fs.writeFileSync(skillFile, 'stale target\n');
    const updated = fails(runInstaller(scratch, ['--copy', '--update', '--force']));
    assert.match(out(updated), /--adopt/);
    assert.strictEqual(rd(skillFile), 'stale target\n',
      'edited copied content must be preserved as a remaining collision, not overwritten');
    const manifest = rj(receiptOf(scratch));
    assert.strictEqual(manifest.mode, 'copy');
    assert.notStrictEqual(manifest.reconciliation.state, 'current');
  });
});

test('same plugin version but changed source content is not treated as up-to-date', () => {
  withPlugin('dhpk-ics-plugin-', (scratch, fakePlugin) => {
    baseline(scratch, fakePlugin);
    const sourceFiles = [];
    const collect = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fp = path.join(dir, entry.name);
        if (entry.isDirectory()) collect(fp);
        else if (entry.isFile()) sourceFiles.push(fp);
      }
    };
    const sourceSkills = path.join(fakePlugin, 'codex', 'skills');
    collect(sourceSkills);
    assert.ok(sourceFiles.length > 0, 'fixture plugin must contain a regular Codex skill file');
    const sourceFile = sourceFiles[0];
    fs.appendFileSync(sourceFile, '\nsource changed without version bump\n');
    const targetFile = path.join(skillsDir(scratch), path.relative(sourceSkills, sourceFile));
    baseline(scratch, fakePlugin);
    assert.strictEqual(rd(targetFile), rd(sourceFile));
  }, { skills: 'tdd' });
});

test('re-running without --update when version and source fingerprint are unchanged is a reported no-op', () => {
  const { fakePlugin } = tddRenamePlugin();
  withScratch((scratch) => {
    baseline(scratch, fakePlugin);
    const before = rd(receiptOf(scratch));
    // No --update this time — the idempotency check should short-circuit
    // before touching .codex/ at all.
    const second = succeeds(runInstaller(scratch, ['--copy'], fakePlugin));
    assert.match(second.stdout, /already up-to-date/);
    assert.strictEqual(rd(receiptOf(scratch)), before, 'manifest must be untouched by a reported no-op run');
  }, [fakePlugin]);
});

test('--update does not back up unchanged receipt-owned destinations', () => {
  withScratch((scratch) => {
    succeeds(runInstaller(scratch, ['--copy', '--force']));
    succeeds(runInstaller(scratch, ['--copy', '--update', '--force']));
    const manifest = rj(receiptOf(scratch));
    assert.strictEqual(manifest.reconciliation.updated, 0, JSON.stringify(manifest.reconciliation));
    assert.strictEqual(manifest.reconciliation.backed_up, 0, JSON.stringify(manifest.reconciliation));
    assert.deepStrictEqual(manifest.reconciliation.evidence.backups, []);
    assert.strictEqual(manifest.reconciliation.state, 'current');
    assert.strictEqual(manifest.reconciliation.complete, true);
  });
});

test('managed-target replacement: re-sync replaces a historical managed skill symlink with a physical tree', () => {
  withScratch((scratch) => {
    succeeds(runInstaller(scratch, ['--force']));
    const skillName = firstNativeManagedSkill(scratch);
    const target = path.join(skillsDir(scratch), skillName);
    const historical = rewriteSkillAsHistoricalManagedSymlink(scratch, skillName);
    assert.ok(fs.lstatSync(target).isSymbolicLink(), 'fixture must reproduce the historical managed symlink');

    // Switching to copy --update must replace that exact managed symlink
    // target with a real materialized directory, not merge into it or fail
    // because a symlink already occupies the path.
    succeeds(runInstaller(scratch, ['--copy', '--update', '--force']));
    assert.ok(!fs.lstatSync(target).isSymbolicLink(), 'copy --update must replace the prior symlink target with a real directory');
    assert.ok(fs.existsSync(path.join(target, 'SKILL.md')), 'replaced managed target must contain real skill content');
    const rawMetadata = extractMetadata(rd(path.join(historical.source, 'SKILL.md'))).values;
    const projectedMetadata = parseFrontmatter(rd(path.join(target, 'SKILL.md'))).metadata;
    assert.strictEqual(projectedMetadata['dhpk-next'], JSON.stringify(rawMetadata['dhpk-next']));
    assert.strictEqual(projectedMetadata['dhpk-modes'], JSON.stringify(rawMetadata['dhpk-modes']));
  });
});

test('hybrid mode adopts a new plugin root while keeping agent roles physical', () => {
  const secondPlugin = makePlugin('dhpk-ics-plugin-v2-');
  withPlugin('dhpk-ics-plugin-v1-', (scratch, firstPlugin) => {
    succeeds(runInstaller(scratch, ['--force'], firstPlugin));
    const skillTarget = path.join(skillsDir(scratch), firstIn(scratch, 'skills'));
    const agentName = firstIn(scratch, 'agents');
    const target = path.join(scratch, '.codex', 'agents', agentName);
    assert.ok(!fs.lstatSync(skillTarget).isSymbolicLink(), 'default skill projection must be physical');
    assert.ok(fs.lstatSync(target).isFile(), 'agent role must be a physical file');
    const secondAgent = path.join(secondPlugin, 'codex', 'agents', agentName);
    fs.appendFileSync(secondAgent, '\n# second plugin source\n');
    succeeds(runInstaller(scratch, ['--update', '--force'], secondPlugin));
    assert.ok(!fs.lstatSync(skillTarget).isSymbolicLink(), 'updated skill projection must remain physical');
    assert.ok(fs.lstatSync(target).isFile(), 'updated agent role must remain a physical file');
    assert.strictEqual(rd(target), rd(secondAgent));
  }, {}, [secondPlugin]);
});

test('path-safe install handles apostrophes in plugin and project roots', () => {
  const baseProject = mkTmp('dhpk-ics-apostrophe-project-');
  const basePlugin = mkTmp('dhpk-ics-apostrophe-plugin-');
  const scratch = `${baseProject}'project`;
  const fakePlugin = `${basePlugin}'plugin`;
  fs.renameSync(baseProject, scratch);
  fs.renameSync(basePlugin, fakePlugin);
  fs.mkdirSync(path.join(scratch, '.git'));
  using([scratch, fakePlugin], () => {
    copyDereferenced(path.join(ROOT, 'codex'), path.join(fakePlugin, 'codex'));
    copyPluginJson(fakePlugin);
    copyDistributionInventory(fakePlugin);
    baseline(scratch, fakePlugin);
    const second = succeeds(runInstaller(scratch, ['--copy'], fakePlugin));
    assert.match(second.stdout, /already up-to-date/);
  });
});

test('inventory supporting sources reject unsafe paths before materialization', () => {
  withPlugin('dhpk-ics-inventory-', (scratch, fakePlugin) => {
    fs.mkdirSync(path.join(fakePlugin, 'manifests'), { recursive: true });
    fs.writeFileSync(path.join(fakePlugin, 'private.txt'), 'must not escape the mapped file boundary\n');
    for (const source of ['.', 'codex\\supporting']) {
      const inventory = rj(path.join(ROOT, 'manifests', 'distribution-inventory.json'));
      inventory.supporting_assets = [{ id: 'bad-source', source, destination: 'dhpk/root-copy' }];
      fs.writeFileSync(inventoryOf(fakePlugin), JSON.stringify(inventory));
      const res = runInstaller(scratch, ['--copy', '--force'], fakePlugin);
      assert.notStrictEqual(res.status, 0, `${source}: ${out(res)}`);
      assert.ok(!fs.existsSync(path.join(scratch, '.codex', 'dhpk', 'root-copy', 'private.txt')),
        `${source} must never copy outside the mapped file boundary`);
    }
  });
});

// Pre-creates a user-owned directory at the first runtime-support skill path.
function userOwnedSkill(scratch, content) {
  const skillName = firstRuntimeSupportSkillName();
  const target = path.join(skillsDir(scratch), skillName);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'user-owned.txt'), content);
  return { skillName, target };
}

test('fresh sync preserves an unowned copy collision and continues with other entries', () => {
  withScratch((scratch) => {
    const { skillName, target } = userOwnedSkill(scratch, 'keep me\n');
    const res = succeeds(runInstaller(scratch, ['--copy', '--force']));
    assert.match(out(res), /collision/i);
    assert.strictEqual(rd(path.join(target, 'user-owned.txt')), 'keep me\n');
    const manifest = rj(receiptOf(scratch));
    assert.ok(!manifest.managed_entries.skills[skillName], 'unowned collision must not enter receipt inventory');
    assert.ok(Object.keys(manifest.managed_entries.skills).find((name) => name !== skillName), 'non-conflicting skill should still be installed');
  });
});

test('fresh sync beside the stable-id name installs the public name without creating aliases', () => {
  withScratch((scratch) => {
    const generic = path.join(skillsDir(scratch), 'tdd');
    fs.mkdirSync(generic, { recursive: true });
    fs.writeFileSync(path.join(generic, 'global.md'), 'Matt/global skill\n');
    const res = succeeds(runInstaller(scratch, ['--copy', '--force']));
    assert.strictEqual(rd(path.join(generic, 'global.md')), 'Matt/global skill\n');
    assert.ok(fs.existsSync(path.join(skillsDir(scratch), 'tdd-workflow', 'SKILL.md')));
    assert.ok(!fs.existsSync(path.join(skillsDir(scratch), 'tdd', 'SKILL.md')));
    assert.doesNotMatch(out(res), /legacy conflict/i,
      'the stable-id directory is not a compatibility alias or collision for the public name');
    assert.ok(!rj(receiptOf(scratch)).managed_entries.skills.tdd, 'generic legacy alias must never enter the dhpk receipt');
  });
});

test('a resolved collision is retried on the next idempotent sync', () => {
  withScratch((scratch) => {
    const { skillName, target } = userOwnedSkill(scratch, 'resolve me\n');
    succeeds(runInstaller(scratch, ['--copy', '--force']));
    rm(target);
    succeeds(runInstaller(scratch, ['--copy', '--force']));
    assert.ok(fs.existsSync(path.join(target, 'SKILL.md')));
    assert.ok(rj(receiptOf(scratch)).managed_entries.skills[skillName]);
  });
});

test('legacy receipt and unowned symlink are fail-closed until explicit --migrate --update', () => {
  const external = mkTmp('dhpk-ics-external-');
  withScratch((scratch) => {
    const skillName = firstRuntimeSupportSkillName();
    const target = path.join(skillsDir(scratch), skillName);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(external, target, 'dir');
    fs.writeFileSync(receiptOf(scratch), JSON.stringify({
      fingerprint_algorithm: 'tree-merkle-v1', plugin_version: '0.1.0', mode: 'symlink', installed_at: '2020-01-01T00:00:00Z',
    }));
    const before = rd(receiptOf(scratch));
    const res = fails(runInstaller(scratch, ['--force']));
    assert.match(out(res), /stale.*receipt|STALE_RECEIPT/i);
    assert.match(out(res), /--migrate --update/);
    assert.ok(fs.lstatSync(target).isSymbolicLink());
    assert.strictEqual(fs.realpathSync(target), external);
    assert.strictEqual(rd(receiptOf(scratch)), before);
    const migrated = fails(runInstaller(scratch, ['--migrate', '--update', '--force']));
    assert.match(out(migrated), /--adopt/);
    const manifest = rj(receiptOf(scratch));
    assert.strictEqual(manifest.schema_version, 3);
    assert.ok(!manifest.managed_entries.skills[skillName]);
  }, [external]);
});

test('--update prunes only unchanged removed sources and preserves edited/unrelated targets', () => {
  withPlugin('dhpk-ics-prune-plugin-', (scratch, fakePlugin) => {
    baseline(scratch, fakePlugin);
    const skills = fs.readdirSync(path.join(fakePlugin, 'codex', 'skills'));
    const removed = 'change-verdict';
    const edited = 'flow-guide';
    assert.ok(skills.includes(removed) && skills.includes(edited), 'fixture needs selected common skills');
    rm(path.join(fakePlugin, 'codex', 'skills', removed));
    const editedTarget = path.join(skillsDir(scratch), edited);
    fs.writeFileSync(path.join(editedTarget, 'user-edit.txt'), 'edited\n');
    const unrelatedTarget = path.join(skillsDir(scratch), 'project-owned-skill');
    fs.mkdirSync(unrelatedTarget, { recursive: true });
    fs.writeFileSync(path.join(unrelatedTarget, 'keep.txt'), 'keep\n');
    const updated = fails(runInstaller(scratch, ['--copy', '--update', '--force'], fakePlugin));
    assert.match(out(updated), /--adopt/);
    assert.match(out(updated), /pruned/i);
    assert.ok(!fs.existsSync(path.join(skillsDir(scratch), removed)), 'unchanged removed source should be pruned');
    assert.strictEqual(rd(path.join(editedTarget, 'user-edit.txt')), 'edited\n');
    assert.strictEqual(rd(path.join(unrelatedTarget, 'keep.txt')), 'keep\n');
    const manifest = rj(receiptOf(scratch));
    assert.ok(!manifest.managed_entries.skills[removed]);
    assert.ok(manifest.managed_entries.skills[edited]);
  });
});

test('--migrate adopts exact legacy copies but never overwrites mismatches', () => {
  withScratch((scratch) => {
    const names = runtimeSupportSkillNames();
    const skillName = names[0];
    const exactTarget = path.join(skillsDir(scratch), skillName);
    fs.mkdirSync(path.dirname(exactTarget), { recursive: true });
    copyDereferenced(path.join(ROOT, 'codex', 'skills', skillName), exactTarget);
    const mismatch = names[1] || 'user-owned-skill';
    const mismatchTarget = path.join(skillsDir(scratch), mismatch);
    fs.mkdirSync(mismatchTarget, { recursive: true });
    fs.writeFileSync(path.join(mismatchTarget, 'user-owned.txt'), 'do not replace\n');
    fs.writeFileSync(receiptOf(scratch), JSON.stringify(LEGACY_RECEIPT));
    succeeds(runInstaller(scratch, ['--copy', '--migrate', '--force']));
    const manifest = rj(receiptOf(scratch));
    assert.strictEqual(manifest.schema_version, 3);
    assert.ok(manifest.managed_entries.skills[skillName], 'exact source match should be adopted');
    assert.ok(!manifest.managed_entries.skills[mismatch], 'mismatched legacy destination must remain unowned');
    assert.strictEqual(rd(path.join(mismatchTarget, 'user-owned.txt')), 'do not replace\n');
  });
});

test('legacy migration remains available after stale inspection', () => {
  withScratch((scratch) => {
    const skillName = firstRuntimeSupportSkillName();
    const target = path.join(skillsDir(scratch), skillName);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    copyDereferenced(path.join(ROOT, 'codex', 'skills', skillName), target);
    fs.writeFileSync(receiptOf(scratch), JSON.stringify(LEGACY_RECEIPT));
    const normal = fails(runInstaller(scratch, ['--copy', '--force']));
    assert.match(out(normal), /stale.*receipt|STALE_RECEIPT/i);
    succeeds(runInstaller(scratch, ['--copy', '--migrate', '--update', '--force']));
    assert.ok(rj(receiptOf(scratch)).managed_entries.skills[skillName], 'exact legacy copy should become receipt-owned after explicit migration');
  });
});

test('--migrate renames a receipt-owned unchanged legacy skill destination to its current public name', () => {
  withRename((n) => {
    fs.renameSync(n.currentTarget, n.legacyTarget);
    const legacyBytecode = path.join(n.legacyTarget, 'scripts', 'fixture_runtime_lib', '__pycache__', 'legacy.pyc');
    fs.mkdirSync(path.dirname(legacyBytecode), { recursive: true });
    fs.writeFileSync(legacyBytecode, 'legacy-bytecode\n');
    toLegacyReceipt(n);

    const migrated = succeeds(runInstaller(n.scratch, ['--copy', '--migrate', '--force'], n.fakePlugin));
    assert.ok(!fs.existsSync(n.legacyTarget), 'unchanged legacy destination must be removed');
    assert.ok(!fs.existsSync(legacyBytecode), 'legacy migration must not preserve ignored bytecode');
    assert.ok(fs.existsSync(path.join(n.currentTarget, 'SKILL.md')));
    const after = rj(n.receiptPath);
    assert.strictEqual(after.schema_version, 3);
    const entry = after.managed_entries.skills[n.currentName];
    assert.ok(entry, 'current public name must own the migrated destination');
    assert.strictEqual(entry.id, 'tdd');
    assert.strictEqual(entry.name, n.currentName);
    assert.strictEqual(entry.destination, `skills/${n.currentName}`);
    assert.strictEqual(after.reconciliation.state, 'current');
    assert.strictEqual(after.reconciliation.skipped_collision, 0);
    assert.ok(!after.managed_entries.skills[n.legacyName]);
    assert.match(out(migrated), /migrat|updated/i);
  });
});

test('--migrate preserves an edited old name and a third-party canonical destination', () => {
  const outside = mkTmp('dhpk-ics-tdd-rename-third-party-');
  withRename((n) => {
    fs.renameSync(n.currentTarget, n.legacyTarget);
    fs.appendFileSync(path.join(n.legacyTarget, 'SKILL.md'), '\nedited old destination\n');
    fs.writeFileSync(path.join(outside, 'third-party.txt'), 'do not replace\n');
    fs.symlinkSync(outside, n.currentTarget, 'dir');
    toLegacyReceipt(n);

    const migrated = succeeds(runInstaller(n.scratch, ['--copy', '--migrate', '--force'], n.fakePlugin));
    assert.strictEqual(rd(path.join(n.legacyTarget, 'SKILL.md')).includes('edited old destination'), true);
    assert.ok(fs.lstatSync(n.currentTarget).isSymbolicLink(), 'third-party canonical destination must remain a symlink');
    assert.strictEqual(fs.realpathSync(n.currentTarget), outside);
    assert.strictEqual(rd(path.join(outside, 'third-party.txt')), 'do not replace\n');
    const after = rj(n.receiptPath);
    assert.ok(after.orphaned_entries[`skills/${n.legacyName}`], 'edited legacy destination must be orphaned');
    assert.ok(after.orphaned_entries[`skills/${n.currentName}`] || after.reconciliation.evidence.paths.collisions.includes(`skills/${n.currentName}`),
      'third-party canonical destination must be recorded as a collision');
    assert.match(out(migrated), /legacy conflict|orphaned|collision|preserved/i);
  }, [outside]);
});

test('pre-consolidation receipts report an explicit stale state and stay untouched until migration/update', () => {
  withRename((n) => {
    fs.renameSync(n.currentTarget, n.legacyTarget);
    toLegacyReceipt(n, { pluginVersion: 'pre-consolidation', sourceFingerprint: 'pre-consolidation-fingerprint', fingerprint: false });
    const before = rd(n.receiptPath);

    const blocked = fails(runInstaller(n.scratch, ['--copy', '--force'], n.fakePlugin));
    assert.match(out(blocked), /stale.*receipt|STALE_RECEIPT/i);
    assert.match(out(blocked), /--migrate --update/);
    assert.strictEqual(rd(n.receiptPath), before, 'stale inspection must not rewrite the receipt before explicit migration');
    assert.ok(fs.existsSync(n.legacyTarget), 'legacy destination must remain recoverable while stale');
    assert.ok(!fs.existsSync(n.currentTarget), 'canonical destination must not be created during stale inspection');

    succeeds(runInstaller(n.scratch, ['--copy', '--migrate', '--update', '--force'], n.fakePlugin));
    assert.ok(fs.existsSync(path.join(n.currentTarget, 'SKILL.md')));
    assert.ok(!fs.existsSync(n.legacyTarget));
    const after = rj(n.receiptPath);
    assert.strictEqual(after.schema_version, 3);
    assert.strictEqual(after.reconciliation.state, 'current');
    assert.strictEqual(after.reconciliation.complete, true);
    assert.ok(after.reconciliation.migrated >= 1);
    assert.ok(JSON.stringify(after.reconciliation.evidence).includes(`skills/${n.currentName}`));
    assert.ok(JSON.stringify(after.reconciliation.evidence).includes(`skills/${n.legacyName}`));
  });
});

test('reconciliation evidence records updates, retired entries, backups, and unowned collisions without overwriting', () => {
  withPlugin('dhpk-ics-evidence-plugin-', (scratch, fakePlugin) => {
    baseline(scratch, fakePlugin, ['--copy', '--force', '--skill', 'code-simplify', '--skill', 'js-static-checks']);
    const inventory = rj(inventoryOf(fakePlugin));
    const codexRuntimeNames = new Set((inventory.internal_runtime_skills['codex-native'] || [])
      .map((stableId) => inventory.skills.find((entry) => entry.id === stableId))
      .filter(Boolean)
      .map((entry) => entry.name));
    const skillName = (stableId) => {
      const entry = inventory.skills.find((item) => item.id === stableId);
      assert.ok(entry && entry.surfaces.includes('codex-sync'), `fixture needs Codex-sync skill ${stableId}`);
      assert.ok(!codexRuntimeNames.has(entry.name), `${stableId} must be a public skill, not a runtime helper`);
      return entry.name;
    };
    const retired = skillName('code-simplify');
    const modifiedRetired = skillName('js-static-checks');
    const updated = skillName('flow-guide');
    const collision = skillName('tdd');
    const sourceNames = fs.readdirSync(path.join(fakePlugin, 'codex', 'skills'));
    for (const name of [retired, modifiedRetired, updated, collision]) {
      assert.ok(sourceNames.includes(name), `missing selected Codex source ${name}`);
    }
    rm(path.join(fakePlugin, 'codex', 'skills', retired), path.join(fakePlugin, 'codex', 'skills', modifiedRetired));

    const retiredRows = inventory.skills.filter((entry) => entry.name === retired || entry.name === modifiedRetired);
    inventory.skills = inventory.skills.filter((entry) => entry.name !== retired && entry.name !== modifiedRetired);
    inventory.retired_skills = retiredRows.map(retiredFromRow);
    wj(inventoryOf(fakePlugin), inventory);

    const retiredUserMarker = path.join(skillsDir(scratch), modifiedRetired, 'user-retired-edit.txt');
    fs.writeFileSync(retiredUserMarker, 'preserve retired edit\n');
    const updatedPath = path.join(fakePlugin, 'codex', 'skills', updated);
    if (fs.lstatSync(updatedPath).isSymbolicLink()) {
      rm(updatedPath);
      copyDereferenced(path.join(ROOT, 'skills', updated), updatedPath);
    }
    fs.appendFileSync(path.join(updatedPath, 'SKILL.md'), '\nsource update for evidence\n');

    const receiptPath = receiptOf(scratch);
    const receipt = rj(receiptPath);
    delete receipt.managed_entries.skills[collision];
    wj(receiptPath, receipt);
    const userMarker = path.join(skillsDir(scratch), collision, 'user-owned.txt');
    fs.writeFileSync(userMarker, 'do not overwrite\n');

    const receiptBeforePlan = rd(receiptPath);
    const planRun = runInstaller(scratch, ['--copy', '--update', '--migrate', '--plan', '--json', '--force'], fakePlugin);
    assert.notStrictEqual(planRun.status, 0, 'plan remains non-pass while an unowned collision requires adoption');
    const plan = JSON.parse(planRun.stdout);
    for (const name of [retired, modifiedRetired]) {
      const item = plan.retired.find((entry) => entry.name === name);
      assert.ok(item, `missing retired plan row for ${name}`);
      assert.strictEqual(item.retirement.retiredIn, '0.47.0');
      assert.strictEqual(item.retirement.reasonCode, 'test-retirement');
      assert.deepStrictEqual(item.retirement.replacements, [{ kind: 'skill', id: 'tdd', mode: 'test-successor' }]);
    }
    assert.strictEqual(rd(receiptPath), receiptBeforePlan, 'retirement plan must not mutate receipt');
    assert.strictEqual(rd(retiredUserMarker), 'preserve retired edit\n', 'retirement plan must not mutate destination');

    const updatedRun = fails(runInstaller(scratch, ['--copy', '--update', '--migrate', '--force'], fakePlugin));
    assert.match(out(updatedRun), /--adopt/);
    assert.strictEqual(rd(userMarker), 'do not overwrite\n');
    assert.ok(!fs.existsSync(path.join(skillsDir(scratch), retired)), 'unchanged receipt-owned retired entry must prune');
    assert.strictEqual(rd(retiredUserMarker), 'preserve retired edit\n', 'modified retired entry must be preserved');
    const after = rj(receiptPath);
    const reconciliation = after.reconciliation;
    for (const key of ['updated', 'retired', 'backed_up', 'skipped_collision', 'collided']) {
      assert.ok(reconciliation[key] >= 1, JSON.stringify(reconciliation));
    }
    assert.strictEqual(reconciliation.state, 'stale', 'a collision keeps explicit migration pending');
    assert.strictEqual(reconciliation.complete, false);
    const evidence = reconciliation.evidence;
    assert.strictEqual(evidence.paths.destination_root, '.codex');
    assert.ok(evidence.paths.updated.includes(`skills/${updated}`));
    assert.ok(evidence.paths.retired.includes(`skills/${retired}`));
    assert.ok(evidence.paths.collisions.includes(`skills/${collision}`));
    assert.ok(evidence.fingerprints.source);
    assert.ok(evidence.fingerprints.destinations[`skills/${updated}`]);
    assert.ok(evidence.backups.length >= 1);
    for (const backup of evidence.backups) {
      assert.ok(backup.path && backup.path.startsWith('.codex/.dhpk-backups/'), JSON.stringify(backup));
      assert.match(backup.path, /^\.codex\/\.dhpk-backups\/\d{8}T\d{6}Z-\d+\/.+$/, JSON.stringify(backup));
      assert.ok(fs.existsSync(path.join(scratch, backup.path)), `backup path missing: ${backup.path}`);
    }
    assert.ok(!after.managed_entries.skills[collision], 'unowned collision must remain outside receipt ownership');
    assert.ok(after.orphaned_entries[`skills/${modifiedRetired}`], 'modified retired path must be receipt-tracked as orphaned');
  });
});

function runDhpkInstall(args, stateHome) {
  const repo = path.join(__dirname, '..');
  return spawnSync(process.execPath, [path.join(repo, 'scripts', 'dhpk-install.js'), ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 90_000,
    env: {
      ...process.env,
      PATH: `${CODEX_STUB_BIN}:${process.env.PATH || ''}`,
      HOME: stateHome,
      XDG_STATE_HOME: stateHome,
    },
  });
}

function writeStaleReceipt(project, hostDir) {
  fs.mkdirSync(path.join(project, hostDir), { recursive: true });
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  const receiptPath = path.join(project, hostDir, '.dhpk-installed.json');
  const receipt = {
    fingerprint_algorithm: 'tree-merkle-v1',
    plugin_version: '0.1.0; rm -rf /',
    mode: 'copy; curl evil.example',
    installed_at: '2020-01-01T00:00:00Z',
  };
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt)}\n`);
  return receiptPath;
}

test('dhpk-install update stopped by STALE_RECEIPT names the --migrate command', () => {
  const state = mkTmp('dhpk-stale-state-');
  const root = mkTmp('dhpk-stale-root-');
  using([state, root], () => {
    const spaced = path.join(root, 'proj $(id)');
    const cursorProject = path.join(root, 'cursor-project');
    const spacedReceipt = writeStaleReceipt(spaced, '.codex');
    const cursorReceipt = writeStaleReceipt(cursorProject, '.cursor');
    const before = new Map([
      [spacedReceipt, rd(spacedReceipt)],
      [cursorReceipt, rd(cursorReceipt)],
    ]);
    const cases = [
      {
        args: ['codex-sync', 'update', '--project-root', spaced, '--mode', 'copy', '--yes', '--json'],
        command: `dhpk-install codex-sync update --migrate --mode copy --project-root '${spaced}'`,
      },
      {
        args: ['cursor', 'update', '--project-root', cursorProject, '--yes', '--json'],
        command: `dhpk-install cursor update --migrate --project-root ${cursorProject}`,
      },
    ];
    for (const item of cases) {
      const result = runDhpkInstall(item.args, state);
      let report;
      try {
        report = JSON.parse(result.stdout);
      } catch (error) {
        assert.fail(`stdout is not JSON (${error.message})\n${out(result)}`);
      }
      assert.strictEqual(result.status, 2, out(result));
      assert.strictEqual(report.verdict, 'BLOCKED', JSON.stringify(report));
      assert.ok(report.reasonCodes.includes('STALE_RECEIPT'), JSON.stringify(report.reasonCodes));
      assert.ok(Array.isArray(report.remediation) && report.remediation.length > 0, JSON.stringify(report.remediation));
      const entry = report.remediation.find((candidate) => candidate.command === item.command);
      assert.ok(entry, JSON.stringify(report.remediation));
      assert.ok(entry.command.includes('--migrate'), entry.command);
      for (const value of ['0.1.0; rm -rf /', 'copy; curl evil.example', 'curl evil']) {
        assert.ok(!entry.command.includes(value), entry.command);
        assert.ok(!entry.summary.includes(value), entry.summary);
      }
    }
    assert.strictEqual(rd(spacedReceipt), before.get(spacedReceipt));
    assert.strictEqual(rd(cursorReceipt), before.get(cursorReceipt));
  });
});

run('install-codex-skills-reconciliation');
