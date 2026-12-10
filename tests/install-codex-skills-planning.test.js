'use strict';
const { test, run, assert } = require('./_lib/tinytest');
const { copyDereferenced } = require('./_lib/copy-dereferenced');

// Behavioral coverage for install-codex-skills.sh (install-codex-skills-planning).
// Every installer invocation remains a real child process so exit status,
// stdout JSON, process-group cleanup, and cwd restoration stay under test.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fixtures = require('./_lib/native-installer-lifecycle-fixture');

const {
  ROOT, runInstaller, projectRoot, completeTreeFingerprint, materializeFixtureSkill,
  firstNativeManagedSkill, collisionFixture, transactionMetadataSnapshot, provenanceDriftPlanFixture
} = fixtures;

const PLAN = ['--copy', '--update', '--plan', '--json', '--force'];
const ZERO = '0'.repeat(64);
const rm = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
const out = (r) => `${r.stdout}\n${r.stderr}`;
const rd = (p) => fs.readFileSync(p, 'utf8');
const rj = (p) => JSON.parse(rd(p));
const wj = (p, v) => fs.writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);
const mkTmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const succeeds = (r) => { assert.strictEqual(r.status, 0, out(r)); return r; };
const fails = (r) => { assert.notStrictEqual(r.status, 0, out(r)); return r; };
const using = (dirs, fn) => { try { return fn(); } finally { rm(...dirs); } };
const toml = (name, model, effort, ins) => `name = "${name}"\nmodel = "${model}"\nmodel_reasoning_effort = "${effort}"\ndeveloper_instructions = "${ins}"\n`;
const inventoryOf = (plugin) => path.join(plugin, 'manifests', 'distribution-inventory.json');

// Installs into a fresh project and hands back its .codex paths.
function installed(args = ['--copy', '--force']) {
  const scratch = projectRoot();
  try { succeeds(runInstaller(scratch, args)); } catch (e) { rm(scratch); throw e; }
  const codexRoot = path.join(scratch, '.codex');
  return { scratch, codexRoot, receiptPath: path.join(codexRoot, '.dhpk-installed.json') };
}
const withInstalled = (fn, args) => {
  const inst = installed(args);
  return using([inst.scratch], () => fn(inst));
};

// Receipt + projection + transaction metadata snapshot, to assert read-only behavior.
const snap = (codexRoot, txRoot = codexRoot) => ({
  receipt: rd(path.join(codexRoot, '.dhpk-installed.json')),
  projection: completeTreeFingerprint(codexRoot),
  tx: transactionMetadataSnapshot(txRoot),
});
function assertSame(before, codexRoot, txRoot = codexRoot) {
  const after = snap(codexRoot, txRoot);
  assert.strictEqual(after.receipt, before.receipt);
  assert.strictEqual(after.projection, before.projection);
  assert.deepStrictEqual(after.tx, before.tx);
}

function agentTuningFixture() {
  const fakePlugin = mkTmp('dhpk-ics-agent-tuning-plugin-');
  copyDereferenced(ROOT, fakePlugin);
  const agents = path.join(fakePlugin, 'codex', 'agents');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, 'worker.toml'), toml('worker', 'gpt-6-luna', 'medium', 'upstream worker'));
  fs.writeFileSync(path.join(agents, 'terra.toml'), toml('terra', 'gpt-6.1-terra', 'medium', 'upstream terra'));
  const inventory = rj(inventoryOf(fakePlugin));
  inventory.agent_roster = [...new Set([...(inventory.agent_roster || []), 'worker', 'terra'])];
  wj(inventoryOf(fakePlugin), inventory);
  return { fakePlugin, workerSource: path.join(agents, 'worker.toml'), terraSource: path.join(agents, 'terra.toml') };
}

function agentProject(fixture, args) {
  const scratch = projectRoot();
  succeeds(runInstaller(scratch, args, fixture.fakePlugin));
  return scratch;
}
const agentTuningProject = (fixture) => agentProject(fixture, ['--copy', '--force']);

function withAgentFixture(args, fn) {
  const fixture = agentTuningFixture();
  const scratch = agentProject(fixture, args);
  return using([scratch, fixture.fakePlugin], () => fn(fixture, scratch));
}

function adoptArg(report, relative) {
  const collision = report.collisions.find((entry) => entry.path === relative);
  assert.ok(collision, `missing collision ${relative}: ${JSON.stringify(report.collisions)}`);
  return `--adopt=${relative}@${collision.destination_fingerprint}@${collision.source_fingerprint}`;
}
const adoptToken = (c) => `--adopt=${c.path}@${c.destination_fingerprint}@${c.source_fingerprint}`;

function withCollision(fn) {
  const fixture = collisionFixture();
  return using([fixture.scratch, fixture.fakePlugin], () => fn(fixture));
}
// Plans against a collision fixture and returns the reported collision for the fixture skill.
function collisionPlan(fixture) {
  const plan = fails(runInstaller(fixture.scratch, PLAN, fixture.fakePlugin));
  const report = JSON.parse(plan.stdout);
  return { report, collision: report.collisions.find((entry) => entry.path === `skills/${fixture.collision}`), plan };
}
const adoptRun = (fixture, collision, extra = []) => runInstaller(
  fixture.scratch, [...extra, '--update', adoptToken(collision), '--force'], fixture.fakePlugin);
const userOwnedKept = (fixture) => assert.ok(fs.existsSync(path.join(fixture.target, 'user-owned.txt')));

test('agent tuning preserves local edits while updating managed siblings and supporting guidance', () => {
  withAgentFixture(['--copy', '--force'], (fixture, scratch) => {
    const codex = path.join(scratch, '.codex');
    const worker = path.join(codex, 'agents', 'worker.toml');
    const terra = path.join(codex, 'agents', 'local-terra.toml');
    const localWorker = toml('worker', 'gpt-6.1-sol', 'high', 'consumer tuning');
    const localTerra = toml('terra-local', 'gpt-6.1-terra', 'max', 'consumer role');
    fs.writeFileSync(worker, localWorker);
    fs.writeFileSync(terra, localTerra);
    const localGuidance = path.join(codex, 'local-guidance.md');
    fs.writeFileSync(localGuidance, 'consumer-only guidance\n');
    const guidanceKept = () => assert.strictEqual(rd(localGuidance), 'consumer-only guidance\n');
    fs.writeFileSync(fixture.workerSource, toml('worker', 'gpt-6.1-sol', 'xhigh', 'updated upstream worker'));
    fs.appendFileSync(path.join(fixture.fakePlugin, 'codex', 'agents', 'fixture-agent.toml'), 'description = "updated sibling"\n');
    const beforePlan = rd(worker);
    const before = snap(codex);
    const plan = fails(runInstaller(scratch, PLAN, fixture.fakePlugin));
    const report = JSON.parse(plan.stdout);
    assert.strictEqual(rd(worker), beforePlan);
    guidanceKept();
    assertSame(before, codex);
    assert.ok(report.collisions.some((entry) => entry.path === 'agents/worker.toml'));
    fails(runInstaller(scratch, ['--copy', '--update', '--force'], fixture.fakePlugin));
    assert.strictEqual(rd(worker), beforePlan);
    assert.match(rd(path.join(codex, 'agents', 'fixture-agent.toml')), /updated sibling/);
    guidanceKept();
    fails(runInstaller(scratch, ['--copy', '--update', '--force'], fixture.fakePlugin));
    assert.strictEqual(rd(worker), beforePlan);
    succeeds(runInstaller(scratch, ['--copy', '--update', adoptArg(report, 'agents/worker.toml'), '--force'], fixture.fakePlugin));
    assert.strictEqual(rd(worker), rd(fixture.workerSource));
    assert.strictEqual(rd(terra), localTerra);
    guidanceKept();
    const receipt = rj(path.join(codex, '.dhpk-installed.json'));
    assert.ok(receipt.managed_entries.agents['worker.toml']);
    assert.ok(receipt.reconciliation.evidence.paths.adopted.includes('agents/worker.toml'));
    const backup = receipt.reconciliation.evidence.backups.find((entry) => entry.original === 'agents/worker.toml');
    assert.ok(backup);
    assert.strictEqual(rd(path.join(scratch, backup.path)), localWorker);
    succeeds(runInstaller(scratch, ['--uninstall', '--force'], fixture.fakePlugin));
    assert.strictEqual(rd(terra), localTerra);
    guidanceKept();
  });
});

test('hybrid agent updates keep physical roles isolated from supporting symlinks', () => {
  withAgentFixture(['--force'], (fixture, scratch) => {
    const codex = path.join(scratch, '.codex');
    const worker = path.join(codex, 'agents', 'worker.toml');
    fs.appendFileSync(worker, '\n# local tuning\n');
    const support = path.join(codex, 'dhpk', 'agent-traps', '_common', 'prompt-defense.md');
    assert.ok(fs.lstatSync(support).isSymbolicLink(), 'hybrid supporting asset remains source-linked');
    fs.appendFileSync(fixture.workerSource, 'description = "new upstream"\n');
    const sourceAfter = rd(fixture.workerSource);
    fails(runInstaller(scratch, ['--update', '--force'], fixture.fakePlugin));
    assert.match(rd(worker), /local tuning/);
    assert.strictEqual(rd(fixture.workerSource), sourceAfter);
  });
});

test('retired edited agent remains orphaned and survives uninstall', () => {
  withAgentFixture(['--copy', '--force'], (fixture, scratch) => {
    const worker = path.join(scratch, '.codex', 'agents', 'worker.toml');
    fs.appendFileSync(worker, '\n# retained local tuning\n');
    fs.rmSync(fixture.workerSource);
    const inventory = rj(inventoryOf(fixture.fakePlugin));
    inventory.agent_roster = inventory.agent_roster.filter((name) => name !== 'worker');
    wj(inventoryOf(fixture.fakePlugin), inventory);
    fails(runInstaller(scratch, ['--update', '--force'], fixture.fakePlugin));
    const receipt = rj(path.join(scratch, '.codex', '.dhpk-installed.json'));
    assert.ok(receipt.orphaned_entries['agents/worker.toml']);
    succeeds(runInstaller(scratch, ['--uninstall', '--force'], fixture.fakePlugin));
    assert.strictEqual(rd(worker), `${toml('worker', 'gpt-6-luna', 'medium', 'upstream worker')}\n# retained local tuning\n`);
  });
});

for (const drift of ['destination', 'source']) {
  test(`agent adoption rejects a planned ${drift} change`, () => {
    withAgentFixture(['--copy', '--force'], (fixture, scratch) => {
      const worker = path.join(scratch, '.codex', 'agents', 'worker.toml');
      fs.writeFileSync(worker, toml('worker', 'gpt-6.1-sol', 'high', 'consumer tuning'));
      const report = JSON.parse(runInstaller(scratch, PLAN, fixture.fakePlugin).stdout);
      const receiptPath = path.join(scratch, '.codex', '.dhpk-installed.json');
      const receiptBeforeAdoption = rd(receiptPath);
      fs.appendFileSync(drift === 'destination' ? worker : fixture.workerSource, 'changed after plan\n');
      const adopted = fails(runInstaller(scratch, ['--copy', '--update', adoptArg(report, 'agents/worker.toml'), '--force'], fixture.fakePlugin));
      assert.match(out(adopted), /changed|fresh plan|preflight/i);
      assert.match(rd(worker), /consumer tuning/);
      assert.strictEqual(rd(receiptPath), receiptBeforeAdoption);
    });
  });
}

// Installs, edits one agent, and turns the receipt into an orphan-only retired receipt.
function orphanedAgentProject(extra) {
  const inst = installed();
  try {
    const receipt = rj(inst.receiptPath);
    const agentName = Object.keys(receipt.managed_entries.agents)[0];
    fs.appendFileSync(path.join(inst.codexRoot, 'agents', agentName), '\n# user edit\n');
    fs.writeFileSync(inst.receiptPath, JSON.stringify({ ...receipt, profileId: 'minimal', ...extra }));
    succeeds(runInstaller(inst.scratch, ['--uninstall', '--force']));
  } catch (e) { rm(inst.scratch); throw e; }
  return { ...inst, agentName: Object.keys(rj(inst.receiptPath).orphaned_entries)[0].replace(/^agents\//, '') };
}

test('orphan-only retired receipt plans a fresh install without changing evidence', () => {
  const inst = orphanedAgentProject({ legacy_pending: true });
  using([inst.scratch], () => {
    const before = snap(inst.codexRoot, inst.scratch);
    const planned = runInstaller(inst.scratch, ['--plan', '--json', '--force']);
    assert.strictEqual(planned.status, 1, out(planned));
    const report = JSON.parse(planned.stdout);
    assert.strictEqual(report.profileId, 'common');
    assert.strictEqual(report.receipt_profile_id, 'minimal');
    assert.ok(!/--uninstall|--migrate/.test(report.next_action || ''), report.next_action);
    assertSame(before, inst.codexRoot, inst.scratch);
  });
});

test('invalid retired residue cannot bypass the profile gate', () => {
  const inst = orphanedAgentProject({});
  using([inst.scratch], () => {
    const { scratch, codexRoot, receiptPath, agentName } = inst;
    const base = { ...rj(receiptPath), legacy_pending: false };
    const relative = `agents/${agentName}`;
    const oldAgent = base.managed_entries.agents[agentName];
    fs.symlinkSync('agents', path.join(codexRoot, 'linked-parent'));
    fs.writeFileSync(path.join(codexRoot, 'file-parent'), '# keep\n');
    const withEntries = (managed) => ({ ...base, managed_entries: { ...base.managed_entries, ...managed } });
    const variants = [
      { ...base, profileId: 'unknown-profile' },
      { ...base, state: 'current' },
      { ...base, schema_version: 2 },
      { ...base, mode: 'unknown' },
      { ...base, legacy_pending: true },
      { ...base, legacy_pending: 'false' },
      { ...base, legacy_pending: 0 },
      { ...base, transaction_final: false },
      { ...base, transaction_final: 1 },
      { ...base, transaction_id: '' },
      { ...base, managed_entries: [] },
      withEntries({ unknown: { asset: { orphaned: true } } }),
      withEntries({ agents: [] }),
      withEntries({ agents: { [agentName]: { ...oldAgent, orphaned: false } } }),
      withEntries({ agents: { [agentName]: { ...oldAgent, orphaned: 'true' } } }),
      { ...base, orphaned_entries: {} },
      { ...base, orphaned_entries: [] },
      { ...base, orphaned_entries: { [relative]: { ...base.orphaned_entries[relative], destination: 'agents/other.toml' } } },
      { ...base, orphaned_entries: { '../escape.toml': { destination: '../escape.toml' } } },
      { ...base, orphaned_entries: { ...base.orphaned_entries, [`linked-parent/${agentName}`]: { destination: `linked-parent/${agentName}` } } },
      { ...base, orphaned_entries: { ...base.orphaned_entries, 'file-parent/asset': { destination: 'file-parent/asset' } } },
    ];
    for (const variant of variants) {
      fs.writeFileSync(receiptPath, JSON.stringify(variant));
      fs.rmSync(path.join(codexRoot, '.dhpk-install.lock'), { force: true });
      const before = snap(codexRoot, scratch);
      fails(runInstaller(scratch, ['--copy', '--force']));
      assertSame(before, codexRoot, scratch);
      assert.ok(!fs.existsSync(path.join(codexRoot, '.dhpk-install.lock')));
    }
  });
});

test('historical Codex profile receipts remain readable and block every live update', () => {
  withInstalled(({ scratch, codexRoot, receiptPath }) => {
    fs.rmSync(path.join(codexRoot, '.dhpk-install.lock'), { force: true });
    const cleanReceipt = rj(receiptPath);
    const profileManifest = rj(path.join(ROOT, 'manifests', 'install-profiles.json'));
    const stableIds = (profileId) => {
      const ids = [...profileManifest.legacy_profiles[profileId].skillIds];
      if (profileId !== 'minimal' && !ids.includes('harness-govern')) ids.push('harness-govern');
      return ids;
    };

    for (const profileId of ['minimal', 'full', 'compat-v1']) {
      assert.ok(profileManifest.legacy_profiles[profileId], `fixture must retain historical ${profileId} receipt metadata`);
      const selectedStableIds = stableIds(profileId);
      wj(receiptPath, {
        ...cleanReceipt,
        profileId,
        selectedStableIds,
        emittedStableIds: [...selectedStableIds],
        compatibilityMode: profileId === 'compat-v1' ? 'compat-v1' : 'profile',
      });
      const before = snap(codexRoot);
      const blockedArgs = profileId === 'full'
        ? ['--migrate', '--update', '--json', '--force']
        : ['--update', '--json', '--force'];
      const blocked = runInstaller(scratch, blockedArgs);
      assert.strictEqual(blocked.status, 2, out(blocked));
      const report = JSON.parse(blocked.stdout);
      assert.strictEqual(report.state, 'blocked');
      assert.strictEqual(report.reasonCode, 'LEGACY_PROFILE_UPDATE_UNSUPPORTED');
      assert.strictEqual(report.receipt_profile_id, profileId);
      assert.match(report.next_action, /--uninstall/);
      assert.strictEqual(rd(receiptPath), before.receipt,
        `${profileId} update must leave the old receipt byte-for-byte unchanged`);
      assert.strictEqual(completeTreeFingerprint(codexRoot), before.projection,
        `${profileId} update must leave the project projection unchanged`);
      assert.deepStrictEqual(transactionMetadataSnapshot(codexRoot), before.tx,
        `${profileId} update must not create or change transaction metadata`);
      assert.strictEqual(fs.existsSync(path.join(codexRoot, '.dhpk-install.lock')), false,
        `${profileId} update must be blocked before creating the project lock`);
    }

    const historicalIds = stableIds('full');
    wj(receiptPath, { ...cleanReceipt, profileId: 'full', selectedStableIds: historicalIds, emittedStableIds: [...historicalIds] });
    const beforePlan = rd(receiptPath);
    const projectionBeforePlan = completeTreeFingerprint(codexRoot);
    const planned = runInstaller(scratch, ['--update', '--plan', '--json', '--force']);
    // The plan reports the block the update stops at (#1584).
    assert.strictEqual(planned.status, 2, out(planned));
    const report = JSON.parse(planned.stdout);
    assert.strictEqual(report.verdict, 'BLOCKED');
    assert.strictEqual(report.reasonCode, 'LEGACY_PROFILE_UPDATE_UNSUPPORTED');
    assert.strictEqual(report.receipt_profile_id, 'full');
    assert.deepStrictEqual(report.receipt_selected_stable_ids, historicalIds,
      'planning must report the selection stored in the old receipt, including retired IDs');
    assert.strictEqual(rd(receiptPath), beforePlan, 'read-only planning must not rewrite the old receipt');
    assert.strictEqual(completeTreeFingerprint(codexRoot), projectionBeforePlan,
      'read-only planning must not alter the project projection');
  });
});

test('uninstall preserves exact historical selection in its receipt archive', () => {
  withInstalled(({ scratch, receiptPath }) => {
    const receipt = rj(receiptPath);
    const selectedStableIds = ['cli-dispatch-context', 'cli-transport', 'harness-govern'];
    Object.assign(receipt, {
      profileId: 'compat-v1',
      selectedStableIds,
      emittedStableIds: [...selectedStableIds],
      runtimeSupportStableIds: ['cli-dispatch-context', 'cli-transport'],
    });
    wj(receiptPath, receipt);
    succeeds(runInstaller(scratch, ['--uninstall', '--force']));
    assert.strictEqual(fs.existsSync(receiptPath), false,
      'uninstall should remove the live receipt after removing owned entries');
    const backups = path.join(scratch, '.codex', '.dhpk-backups');
    const archives = fs.readdirSync(backups)
      .map((r) => path.join(backups, r, 'receipt.json'))
      .filter((candidate) => fs.existsSync(candidate));
    assert.ok(archives.length > 0, 'uninstall should retain the original receipt archive');
    const archived = rj(archives[0]);
    assert.strictEqual(archived.profileId, 'compat-v1');
    assert.deepStrictEqual(archived.selectedStableIds, selectedStableIds,
      'uninstall must retain the receipt-owned historical selection exactly');
  });
});

test('--plan --json reports collision evidence without mutating projection or receipt', () => {
  withCollision((fixture) => {
    const beforeReceipt = rd(fixture.receiptPath);
    const beforeTarget = completeTreeFingerprint(fixture.target);
    const { report, collision, plan } = collisionPlan(fixture);
    assert.ok(collision, plan.stdout);
    assert.strictEqual(collision.ownership, 'unowned-collision');
    assert.match(collision.source_fingerprint, /^[a-f0-9]{64}$/);
    assert.match(collision.destination_fingerprint, /^[a-f0-9]{64}$/);
    assert.strictEqual(report.receipt_state, 'partial');
    assert.strictEqual(report.reconciliation_state, 'partial');
    assert.strictEqual(
      collision.action,
      `--adopt=skills/${fixture.collision}@${collision.destination_fingerprint}@${collision.source_fingerprint}`,
    );
    assert.match(report.next_action, /--adopt/);
    assert.match(report.next_action, /source-fingerprint/);
    assert.strictEqual(rd(fixture.receiptPath), beforeReceipt);
    assert.strictEqual(completeTreeFingerprint(fixture.target), beforeTarget);
  });
});

test('--update without --adopt exits non-zero and preserves the unowned collision', () => {
  withCollision((fixture) => {
    const beforeTarget = completeTreeFingerprint(fixture.target);
    const beforeReceipt = rd(fixture.receiptPath);
    const updated = fails(runInstaller(fixture.scratch, ['--copy', '--update', '--force'], fixture.fakePlugin));
    assert.match(out(updated), /--adopt/);
    assert.match(out(updated), /collision preserved|unowned-collision|requires_adoption/i);
    assert.strictEqual(completeTreeFingerprint(fixture.target), beforeTarget);
    const receipt = rj(fixture.receiptPath);
    assert.ok(['partial', JSON.parse(beforeReceipt).state].includes(receipt.state));
    assert.notStrictEqual(receipt.state, 'current');
  });
});

test('--plan --json reports a current projection without mutation', () => {
  withInstalled(({ scratch, receiptPath }) => {
    const before = rd(receiptPath);
    const planned = succeeds(runInstaller(scratch, PLAN));
    const report = JSON.parse(planned.stdout);
    assert.strictEqual(report.state, 'current');
    assert.deepStrictEqual(report.collisions, []);
    assert.strictEqual(rd(receiptPath), before);
  });
});

for (const drift of ['version', 'fingerprint', 'both']) {
  test(`metadata-only ${drift} provenance drift is stale, actionable, and read-only`, () => {
    const fixture = provenanceDriftPlanFixture(drift);
    using([fixture.scratch], () => {
      assert.notStrictEqual(fixture.planned.status, 0,
        `provenance drift must not pass preflight: ${out(fixture.planned)}`);
      const report = JSON.parse(fixture.planned.stdout);
      assert.strictEqual(report.state, 'stale');
      assert.strictEqual(report.receipt_state, 'current',
        'historical receipt state remains evidence but must not mask provenance drift');
      for (const key of ['collisions', 'missing', 'updates', 'retired']) assert.deepStrictEqual(report[key], []);
      assert.strictEqual(report.plugin_version, fixture.currentProvenance.pluginVersion);
      assert.strictEqual(report.source_fingerprint, fixture.currentProvenance.sourceFingerprint);
      assert.strictEqual(report.receipt_plugin_version, fixture.recordedProvenance.pluginVersion);
      assert.strictEqual(report.receipt_source_fingerprint, fixture.recordedProvenance.sourceFingerprint);
      assert.ok(Array.isArray(report.reasons), JSON.stringify(report));
      if (drift === 'version' || drift === 'both') {
        assert.match(report.reasons.join('\n'), /receipt plugin version differs from source/);
      }
      if (drift === 'fingerprint' || drift === 'both') {
        assert.match(report.reasons.join('\n'), /receipt source fingerprint differs from the current Codex source/);
      }
      assert.match(report.next_action, /--migrate --update/);
      assert.strictEqual(rd(fixture.receiptPath), fixture.before.receipt);
      assert.strictEqual(completeTreeFingerprint(fixture.codexRoot), fixture.before.projection);
      assert.deepStrictEqual(transactionMetadataSnapshot(fixture.codexRoot), fixture.before.transactionMetadata);
    });
  });
}

test('Cursor stale source diagnostics use the active surface label', () => {
  const scratch = projectRoot();
  const cursorEnv = {
    DHPK_HARNESS_KIND: 'cursor',
    DHPK_SRC_REL: 'cursor',
    DHPK_DEST_REL: '.cursor',
    DHPK_SOURCE_KINDS: 'skills,agents,rules,commands',
  };
  using([scratch], () => {
    succeeds(runInstaller(scratch, ['--copy', '--force'], ROOT, cursorEnv));
    const receiptPath = path.join(scratch, '.cursor', '.dhpk-installed.json');
    const receipt = rj(receiptPath);
    receipt.source_fingerprint = ZERO;
    wj(receiptPath, receipt);
    const planned = fails(runInstaller(scratch, ['--update', '--plan', '--json', '--force'], ROOT, cursorEnv));
    const report = JSON.parse(planned.stdout);
    assert.match(report.reasons.join('\n'), /receipt source fingerprint differs from the current Cursor source/);
    assert.doesNotMatch(report.reasons.join('\n'), /current Codex source/);
  });
});

for (const nonFiniteLiteral of ['NaN', '1e10000']) {
  test(`non-finite receipt provenance ${nonFiniteLiteral} stays fail-closed with strict JSON plan output`, () => {
    withInstalled(({ scratch, codexRoot, receiptPath }) => {
      const validReceipt = rd(receiptPath);
      const receiptBefore = validReceipt.replace(/"plugin_version": "[^"]+"/, `"plugin_version": ${nonFiniteLiteral}`);
      assert.notStrictEqual(receiptBefore, validReceipt, 'fixture must replace plugin_version');
      fs.writeFileSync(receiptPath, receiptBefore);
      const projectionBefore = completeTreeFingerprint(codexRoot);
      const planned = runInstaller(scratch, ['--update', '--plan', '--json', '--force']);
      assert.notStrictEqual(planned.status, 0, planned.stdout);
      const report = JSON.parse(planned.stdout);
      assert.match(report.reasons.join('\n'), /invalid JSON/);
      assert.strictEqual(report.receipt_plugin_version, null);
      assert.strictEqual(rd(receiptPath), receiptBefore);
      assert.strictEqual(completeTreeFingerprint(codexRoot), projectionBefore);
    }, ['--force']);
  });
}

for (const drift of ['version', 'fingerprint', 'both']) {
  test(`explicit migration/update repairs ${drift} provenance drift`, () => {
    const fixture = provenanceDriftPlanFixture(drift);
    using([fixture.scratch], () => {
      assert.notStrictEqual(fixture.planned.status, 0, fixture.planned.stdout);
      const beforeReceipt = JSON.parse(fixture.before.receipt);
      const skillName = firstNativeManagedSkill(fixture.scratch);
      const beforeEntry = beforeReceipt.managed_entries.skills[skillName];
      succeeds(runInstaller(fixture.scratch, ['--migrate', '--update', '--force']));
      const repaired = rj(fixture.receiptPath);
      const repairedEntry = repaired.managed_entries.skills[skillName];
      assert.strictEqual(repaired.plugin_version, fixture.currentProvenance.pluginVersion);
      assert.strictEqual(repaired.source_fingerprint, fixture.currentProvenance.sourceFingerprint);
      assert.strictEqual(repaired.mode, beforeReceipt.mode);
      assert.strictEqual(repairedEntry.mode, beforeEntry.mode);
      assert.strictEqual(repairedEntry.ownership_marker, beforeEntry.ownership_marker);

      const planned = succeeds(runInstaller(fixture.scratch, ['--update', '--plan', '--json', '--force']));
      const report = JSON.parse(planned.stdout);
      assert.strictEqual(report.state, 'current');
      for (const key of ['reasons', 'collisions', 'missing', 'updates', 'retired']) assert.deepStrictEqual(report[key], []);
    });
  });
}

const journalFixture = (inst, run) => ({
  target: path.join(inst.codexRoot, 'skills', 'tdd-workflow'),
  journalPath: path.join(inst.codexRoot, `.dhpk-transaction-${run}.json`),
});

test('--plan blocks on a dhpk 0.72/0.73 interrupted transaction, and the install refuses it too, without mutating state', () => {
  withInstalled((inst) => {
    const { scratch, receiptPath } = inst;
    const run = '20990101T000000Z-999999999';
    const { target, journalPath } = journalFixture(inst, run);
    const receiptBefore = rd(receiptPath);
    const targetBefore = completeTreeFingerprint(target);
    const receipt = JSON.parse(receiptBefore);
    const journalBefore = `${JSON.stringify({
      fingerprint_algorithm: 'tree-merkle-v1',
      run,
      pid: 2147483647,
      relative: `.dhpk-transaction-${run}.json`,
      phase: 'active',
      started: true,
      plugin_version: receipt.plugin_version,
      source_fingerprint: receipt.source_fingerprint,
      receipt_snapshot_present: true,
      receipt_snapshot: receipt,
      prunes: [],
      mutations: [],
      adoptions: [],
    }, null, 2)}\n`;
    fs.writeFileSync(journalPath, journalBefore);

    const planned = runInstaller(scratch, PLAN);
    assert.strictEqual(planned.status, 2, out(planned));
    const report = JSON.parse(planned.stdout);
    assert.strictEqual(report.state, 'blocked');
    assert.match(report.blocking_recovery.join('\n'), /dhpk 0\.74\.x/);
    assert.strictEqual(rd(receiptPath), receiptBefore);
    assert.strictEqual(completeTreeFingerprint(target), targetBefore);
    assert.strictEqual(rd(journalPath), journalBefore);

    // This release does not recover the journal either: it fails closed too.
    const refused = runInstaller(scratch, ['--copy', '--update', '--force']);
    assert.strictEqual(refused.status, 2, out(refused));
    assert.match(out(refused), /dhpk 0\.74\.x/);
    assert.strictEqual(rd(journalPath), journalBefore);
    assert.strictEqual(rd(receiptPath), receiptBefore);
  });
});

test('--plan blocks on malformed terminal transaction metadata without mutation', () => {
  withInstalled((inst) => {
    const run = '20990101T000001Z-999999998';
    const { target, journalPath } = journalFixture(inst, run);
    const receiptBefore = rd(inst.receiptPath);
    const targetBefore = completeTreeFingerprint(target);
    const journalBefore = `${JSON.stringify({
      run: 'different-run',
      relative: `.dhpk-transaction-${run}.json`,
      phase: 'committed',
    }, null, 2)}\n`;
    fs.writeFileSync(journalPath, journalBefore);

    const planned = runInstaller(inst.scratch, PLAN);
    assert.strictEqual(planned.status, 2, out(planned));
    const report = JSON.parse(planned.stdout);
    assert.strictEqual(report.state, 'blocked');
    assert.match(report.blocking_recovery.join('\n'), /malformed|self-bound|metadata/i);
    assert.strictEqual(rd(inst.receiptPath), receiptBefore);
    assert.strictEqual(completeTreeFingerprint(target), targetBefore);
    assert.strictEqual(rd(journalPath), journalBefore);
  });
});

test('explicit adoption backs up and receipt-owns only the selected collision', () => {
  withCollision((fixture) => {
    const siblingTarget = path.join(fixture.scratch, '.codex', 'skills', 'tdd-workflow');
    const siblingBefore = completeTreeFingerprint(siblingTarget);
    const { collision } = collisionPlan(fixture);
    succeeds(adoptRun(fixture, collision));
    const receipt = rj(fixture.receiptPath);
    assert.ok(receipt.managed_entries.skills[fixture.collision]);
    assert.ok(!fs.existsSync(path.join(fixture.target, 'user-owned.txt')));
    assert.ok(receipt.reconciliation.adopted >= 1, JSON.stringify(receipt.reconciliation));
    assert.ok(receipt.reconciliation.evidence.paths.adopted.includes(`skills/${fixture.collision}`));
    assert.strictEqual(completeTreeFingerprint(siblingTarget), siblingBefore,
      'path-scoped adoption must not rewrite an unrelated managed sibling');
    const backup = receipt.reconciliation.evidence.backups.find((item) => item.original === `skills/${fixture.collision}`);
    assert.ok(backup, JSON.stringify(receipt.reconciliation.evidence.backups));
    assert.strictEqual(backup.reason, 'explicit-adoption');
    assert.ok(fs.existsSync(path.join(fixture.scratch, backup.path)), `backup path missing: ${backup.path}`);
    assert.strictEqual(rd(path.join(fixture.scratch, backup.path, 'user-owned.txt')), 'keep me\n');
  });
});

test('adoption is path-scoped when multiple collisions are reported', () => {
  withCollision((fixture) => {
    const second = 'flow-guide';
    const receipt = rj(fixture.receiptPath);
    assert.ok(receipt.managed_entries.skills[second], `expected fixture receipt entry for ${second}`);
    delete receipt.managed_entries.skills[second];
    wj(fixture.receiptPath, receipt);
    const secondTarget = path.join(fixture.scratch, '.codex', 'skills', second);
    fs.writeFileSync(path.join(secondTarget, 'second-user-owned.txt'), 'keep second\n');

    const { report, collision, plan } = collisionPlan(fixture);
    assert.ok(collision && report.collisions.find((entry) => entry.path === `skills/${second}`), plan.stdout);
    succeeds(adoptRun(fixture, collision));
    const after = rj(fixture.receiptPath);
    assert.ok(after.managed_entries.skills[fixture.collision]);
    assert.ok(!after.managed_entries.skills[second]);
    assert.ok(fs.existsSync(path.join(secondTarget, 'second-user-owned.txt')));
    assert.strictEqual(after.reconciliation.state, 'partial');
    assert.ok(after.reconciliation.evidence.paths.collisions.includes(`skills/${second}`));
  });
});

test('explicit adoption defers a stale-owned sibling instead of updating it', () => {
  withCollision((fixture) => {
    const sibling = 'tdd-workflow';
    materializeFixtureSkill(fixture.fakePlugin, sibling);
    const siblingSource = path.join(fixture.fakePlugin, 'codex', 'skills', sibling, 'SKILL.md');
    const siblingTarget = path.join(fixture.scratch, '.codex', 'skills', sibling);
    const siblingBefore = completeTreeFingerprint(siblingTarget);
    const siblingReceiptBefore = rj(fixture.receiptPath).managed_entries.skills[sibling];
    fs.appendFileSync(siblingSource, '\nstale sibling source\n');

    const { report, collision, plan } = collisionPlan(fixture);
    assert.ok(collision, plan.stdout);
    assert.ok(report.updates.some((entry) => entry.path === `skills/${sibling}`), plan.stdout);

    succeeds(adoptRun(fixture, collision));
    const after = rj(fixture.receiptPath);
    assert.strictEqual(completeTreeFingerprint(siblingTarget), siblingBefore,
      'stale managed sibling must remain unchanged during path-scoped adoption');
    assert.deepStrictEqual(after.managed_entries.skills[sibling], siblingReceiptBefore,
      'stale managed sibling receipt entry must remain unchanged');
    assert.strictEqual(after.reconciliation.state, 'partial');
    assert.ok(after.reconciliation.evidence.paths.deferred.includes(`skills/${sibling}`));
  });
});

test('explicit adoption rejects a mode mismatch instead of rewriting the projection', () => {
  withCollision((fixture) => {
    const receipt = rj(fixture.receiptPath);
    receipt.mode = 'symlink';
    wj(fixture.receiptPath, receipt);
    const { collision } = collisionPlan(fixture);
    const rejected = adoptRun(fixture, collision, ['--copy']);
    assert.strictEqual(rejected.status, 2, out(rejected));
    assert.match(out(rejected), /mode mismatch|omit --copy/i);
    userOwnedKept(fixture);
  });
});

test('adoption aborts when the planned collision changes before mutation', () => {
  withCollision((fixture) => {
    const { collision } = collisionPlan(fixture);
    fs.writeFileSync(path.join(fixture.target, 'changed-after-plan.txt'), 'changed\n');
    const adopted = fails(adoptRun(fixture, collision));
    assert.match(out(adopted), /changed|fresh plan|preflight/i);
    assert.ok(fs.existsSync(path.join(fixture.target, 'changed-after-plan.txt')));
    assert.ok(!rj(fixture.receiptPath).managed_entries.skills[fixture.collision]);
  });
});

test('adoption aborts when the planned source changes before mutation', () => {
  withCollision((fixture) => {
    const { collision } = collisionPlan(fixture);
    fs.appendFileSync(path.join(fixture.fakePlugin, 'codex', 'skills', fixture.collision, 'SKILL.md'), '\nsource changed after plan\n');
    const adopted = fails(adoptRun(fixture, collision));
    assert.match(out(adopted), /changed|fresh plan|preflight/i);
    userOwnedKept(fixture);
  });
});

test('--plan and --adopt cannot be combined, and adoption requires --update', () => {
  withCollision((fixture) => {
    const token = `skills/${fixture.collision}@${ZERO}@${ZERO}`;
    const planned = runInstaller(fixture.scratch, ['--plan', '--json', `--adopt=${token}`, '--force'], fixture.fakePlugin);
    assert.strictEqual(planned.status, 64, out(planned));
    assert.match(out(planned), /cannot be combined|--plan.*--adopt/i);
    const withoutUpdate = runInstaller(fixture.scratch, ['--adopt', token, '--force'], fixture.fakePlugin);
    assert.strictEqual(withoutUpdate.status, 2, out(withoutUpdate));
    assert.match(out(withoutUpdate), /requires --update/i);
    userOwnedKept(fixture);
  });
});

test('adoption rejects a symlinked backup root without writing outside .codex', () => {
  const fixture = collisionFixture();
  const external = mkTmp('dhpk-ics-backup-external-');
  using([fixture.scratch, fixture.fakePlugin, external], () => {
    const { collision } = collisionPlan(fixture);
    fs.symlinkSync(external, path.join(fixture.scratch, '.codex', '.dhpk-backups'), 'dir');
    const adopted = fails(adoptRun(fixture, collision));
    assert.match(out(adopted), /escapes|containment|backup|symlink/i);
    assert.deepStrictEqual(fs.readdirSync(external), []);
    userOwnedKept(fixture);
  });
});

test('planning rejects a symlinked destination ancestor even when it points inside the project', () => {
  const fixture = collisionFixture();
  const alias = mkTmp('dhpk-ics-skills-alias-');
  using([fixture.scratch, fixture.fakePlugin, alias], () => {
    const originalSkills = path.join(fixture.scratch, '.codex', 'skills');
    const externalSkills = path.join(alias, 'skills');
    fs.renameSync(originalSkills, externalSkills);
    fs.symlinkSync(externalSkills, originalSkills, 'dir');
    const planned = fails(runInstaller(fixture.scratch, PLAN, fixture.fakePlugin));
    assert.match(out(planned), /symlinked parent|symlink|unsafe/i);
    assert.ok(fs.existsSync(path.join(externalSkills, fixture.collision, 'user-owned.txt')));
  });
});

test('adoption rejects traversal paths before writing outside the Codex root', () => {
  withCollision((fixture) => {
    const outside = path.join(fixture.scratch, 'outside-adoption.txt');
    fails(runInstaller(fixture.scratch, [
      '--copy', '--update', `--adopt=../outside-adoption.txt@${ZERO}`, '--force',
    ], fixture.fakePlugin));
    assert.ok(!fs.existsSync(outside));
    userOwnedKept(fixture);
  });
});

test('T1 golden: classifyReceipt emits multi-drift reasons in exact canonical order', () => {
  const fakePlugin = mkTmp('dhpk-ics-reasons-plugin-');
  const scratch = projectRoot();
  using([scratch, fakePlugin], () => {
    copyDereferenced(ROOT, fakePlugin);
    const inventory = rj(inventoryOf(fakePlugin));
    const flowSkill = inventory.skills.find((entry) => entry.name === 'flow-guide');
    assert.ok(flowSkill, 'fixture inventory must include flow-guide');
    flowSkill.legacy_names = ['legacy-flow'];
    wj(inventoryOf(fakePlugin), inventory);

    fs.mkdirSync(path.join(scratch, '.codex'), { recursive: true });
    const receiptPath = path.join(scratch, '.codex', '.dhpk-installed.json');
    const planReport = (expectedStatus = 1) => {
      const res = runInstaller(scratch, PLAN, fakePlugin);
      assert.strictEqual(res.status, expectedStatus, out(res));
      return JSON.parse(res.stdout);
    };

    wj(receiptPath, {
      fingerprint_algorithm: 'tree-merkle-v1',
      schema_version: 2,
      mode: 'copy',
      plugin_version: '0.0.1',
      source_fingerprint: ZERO,
      profileId: 'other-profile',
      selectionFingerprint: ZERO,
      legacy_pending: true,
      managed_entries: {
        skills: {
          'legacy-flow': { source: 'skills/legacy-flow', destination: 'skills/legacy-flow', mode: 'copy' },
          'unprovable-skill': {
            source: 'skills/unprovable-skill',
            destination: 'skills/unprovable-skill',
            mode: 'copy',
            fingerprint_algorithm: 'legacy',
          },
        },
        agents: {},
        supporting_assets: {},
      },
    });
    const multiReport = planReport();
    assert.deepStrictEqual(multiReport.reasons, [
      'receipt schema 2 requires schema-3 migration',
      'legacy Codex skill name legacy-flow shadows canonical flow-guide',
      'receipt has a pending legacy migration',
      'receipt plugin version differs from source',
      'receipt source fingerprint differs from the current Codex source',
      'receipt capability profile differs from the requested profile',
      'receipt capability selection fingerprint differs from the current selection',
      'receipt entries without a provable tree-merkle-v1 value are released: skills/unprovable-skill',
    ]);

    wj(receiptPath, {
      fingerprint_algorithm: 'tree-merkle-v1',
      schema_version: 3,
      mode: 'copy',
      plugin_version: multiReport.plugin_version,
      source_fingerprint: multiReport.source_fingerprint,
      managed_entries: [],
    });
    assert.deepStrictEqual(planReport().reasons, [
      'receipt is missing valid managed_entries or contains invalid JSON',
      'receipt has no current collection selection metadata',
    ]);
  });
});

test('T1 golden: classifyJournalEnvelope enforces exact error precedence order', () => {
  const scratch = projectRoot();
  using([scratch], () => {
    const runId = '20261102T000000Z-1234';
    const journalName = `.dhpk-transaction-${runId}.json`;
    const codexDir = path.join(scratch, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const journalPath = path.join(codexDir, journalName);
    const pre = `transaction journal ${runId}`;

    const doc = {
      relative: 'wrong.json',
      run: runId,
      pid: 1234,
      started: true,
      plugin_version: '0.0.1',
      receipt_snapshot_present: true,
      receipt_snapshot: null,
      receipt_archive: '../escape.json',
      prunes: 'bad',
      shared_projection: { transaction: 'wrong' },
      phase: 'bogus',
      source_fingerprint: 'bad',
      fingerprint_algorithm: 'sha256-v0',
    };
    // Each step applies a fix to the previous document, then expects the next error in precedence order.
    const steps = [
      [{}, `${pre} identity is malformed; manual recovery required`],
      [{ relative: journalName }, `${pre} receipt snapshot is malformed; manual recovery required`],
      [{ receipt_snapshot: {} }, `${pre} receipt archive is not transaction-bound; manual recovery required`],
      [{ receipt_archive: `.dhpk-backups/${runId}/receipt.json` }, `${pre} rollback lists are malformed; manual recovery required`],
      [{ prunes: [] }, `${pre} shared projection record is malformed; manual recovery required`],
      [{ shared_projection: { transaction: runId, phase: 'requested', host: 'codex' } }, `${pre} has unsupported phase 'bogus'; manual recovery required`],
      [{ phase: 'active' }, `${pre} source fingerprint is malformed; manual recovery required`],
      [{ source_fingerprint: ZERO },
        'fingerprint algorithm field \'fingerprint_algorithm\' must be "tree-merkle-v1" but the observed value is "sha256-v0"; '
          + '0.70.0 accepts only records written by 0.69.x or later; to continue, either upgrade through 0.69.x and run one install or update, or uninstall and reinstall'],
      [{ fingerprint_algorithm: 'tree-merkle-v1' },
        `${pre} was left active by a dhpk 0.72/0.73 installer; this release no longer recovers it. `
          + "Run this installer's --recover (or `dhpk-install --recover`) with dhpk 0.74.x, the last release line that recovers it, then retry"],
    ];
    for (const [fix, expectedError] of steps) {
      Object.assign(doc, fix);
      wj(journalPath, doc);
      const res = runInstaller(scratch, PLAN);
      assert.strictEqual(res.status, 2, out(res));
      const report = JSON.parse(res.stdout);
      assert.strictEqual(report.state, 'blocked');
      assert.ok(
        Array.isArray(report.blocking_recovery) && report.blocking_recovery.some((line) => line.includes(expectedError)),
        `expected blocking_recovery to include "${expectedError}", got:\n${JSON.stringify(report.blocking_recovery, null, 2)}`,
      );
    }
  });
});

test('T1 golden: --adopt validation locks verbatim error messages', () => {
  withCollision((fixture) => {
    const plan = runInstaller(fixture.scratch, PLAN, fixture.fakePlugin);
    assert.strictEqual(plan.status, 1, out(plan));
    const collision = JSON.parse(plan.stdout).collisions.find((entry) => entry.path === `skills/${fixture.collision}`);
    assert.ok(collision, plan.stdout);

    const assertAdoptError = (args, expectedError) => {
      const res = runInstaller(fixture.scratch, [...args, '--force'], fixture.fakePlugin);
      assert.strictEqual(res.status, 2, out(res));
      assert.ok(
        res.stderr.includes(`[install-codex-skills] ERROR: ${expectedError}`),
        `expected stderr to include "${expectedError}", got:\n${res.stderr}`,
      );
    };

    const p = collision.path;
    const validToken = `${p}@${collision.destination_fingerprint}@${collision.source_fingerprint}`;
    const upd = ['--copy', '--update'];
    assertAdoptError([`--adopt=${validToken}`], '--adopt requires --update');
    assertAdoptError([...upd, '--adopt=bad-token'], '--adopt requires path@destination-fingerprint@source-fingerprint from a fresh plan');
    assertAdoptError([...upd, `--adopt=${p}@bad-dest@${ZERO}`], `adoption destination fingerprint is invalid: ${p}`);
    assertAdoptError([...upd, `--adopt=${p}@${ZERO}@bad-source`], `adoption source fingerprint is invalid: ${p}`);
    assertAdoptError([...upd, `--adopt=skills/non-colliding@${ZERO}@${ZERO}`], 'adoption path was not reported as a collision: skills/non-colliding');

    const symTarget = path.join(fixture.scratch, '.codex', 'extra-dir');
    fs.mkdirSync(symTarget, { recursive: true });
    const innerLink = path.join(fixture.target, 'inner-link');
    fs.symlinkSync(symTarget, innerLink);
    assertAdoptError([...upd, `--adopt=${validToken}`], `adoption target contains a symlink: ${p}`);
    fs.rmSync(innerLink);

    fs.appendFileSync(path.join(fixture.target, 'user-owned.txt'), 'mutated\n');
    assertAdoptError([...upd, `--adopt=${validToken}`], `adoption preflight changed: ${p}; run a fresh plan`);
  });
});

run('install-codex-skills-planning');
