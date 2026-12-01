'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const {
  compileDistribution,
  materializeDistribution,
  verifyDistribution,
} = require('../scripts/lib/distribution-compiler');
const {
  VERDICTS,
  SYMLINK_POLICIES,
  createEvidenceResult,
  createDistributionPlan,
  fingerprint,
  normalizeExternalSkillPackages,
  externalSkillPackagesFingerprint,
} = require('../scripts/lib/distribution-projection-contract');
const { ProjectionArtifactStore } = require('../scripts/lib/projection-artifact-store');
const { compareDistributionProjections } = require('../scripts/lib/distribution-projection-parity');
const { generateClaudeSkillRoots, compileClaudeProjection } = require('../scripts/lib/claude-projection-adapter');
const { materializeAgentPluginPackage, compileAgentPluginPackage } = require('../scripts/lib/agent-plugin-package');
const { materializeNativePackage, compileNativePackage, resolveCodexNativeProfileSelection } = require('../scripts/lib/codex-native-package');
const { materializeCursorPackage, compileCursorPackage } = require('../scripts/lib/cursor-plugin-package');
const { compileMarketplacePublicationView } = require('../scripts/lib/marketplace-selection');
const { normalizeSkillUsage, usageFingerprint } = require('../scripts/lib/skill-usage');

const ROOT = path.join(__dirname, '..');
const loadRoot = (...parts) => JSON.parse(fs.readFileSync(path.join(ROOT, ...parts), 'utf8'));
const ok = (result) => assert.strictEqual(result.ok, true, result.error && result.error.message);
const stableIds = (compiled) => compiled.value.entries.map((entry) => entry.stableId);
const ID = { id: 'agent-plugin', version: '1' };
const tmp = (prefix) => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
function using(prefixes, fn) {
  const dirs = prefixes.map(tmp);
  try { return fn(...dirs); } finally { dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })); }
}

const sm = (...more) => ({ source: 'surface_membership', precedence: ['surface_membership', ...more] });
const surfaceSpec = (name, selectionPolicy) => ({
  adapter: name,
  owner: name,
  symlink_policy: 'forbid',
  verification_stages: ['structural'],
  ...(selectionPolicy ? { selection_policy: selectionPolicy } : {}),
});
const contract = (surfaces) => ({
  schema: 'dhpk.distribution-projection-contract.v1',
  compiler: { id: 'distribution-compiler', version: '1' },
  symlink_policies: ['forbid'],
  surfaces,
});
const fixtureSkill = (id, ...surfaces) => ({ id, path: `skills/${id}`, surfaces });
const inventory = () => ({
  skills: [fixtureSkill('b', 'agent-plugin'), fixtureSkill('a', 'agent-plugin')],
  modules: [],
  surface_membership: { 'agent-plugin': ['b', 'a'] },
  projection_contract: contract({ 'agent-plugin': surfaceSpec('agent-plugin', sm()) }),
});
const compileAgent = (source = inventory()) => compileDistribution({ inventory: source, surface: 'agent-plugin' });
const planEntries = (internalCharacterization, entries, surface = 'agent-plugin') => compileDistribution({ internalCharacterization, surface, entries });
const outputs = (...stable) => ({ outputs: stable.map((id) => ({ stableId: id, destination: `skills/${id}`, content: id })) });
const recordingStore = (published, extra) => ({
  begin: () => ({
    write: (output) => published.push(output),
    publish: () => ({ outputs: published.slice(), ...extra }),
    abort: () => {},
  }),
});

test('compileDistribution produces a frozen, deterministic plan from inventory policy', () => {
  const first = compileAgent();
  const second = compileAgent();
  ok(first);
  ok(second);
  assert.strictEqual(first.value.planFingerprint, second.value.planFingerprint);
  assert.deepStrictEqual(stableIds(first), ['a', 'b']);
  assert.ok(Object.isFrozen(first.value));
  assert.ok(Object.isFrozen(first.value.entries));
});

test('compiler resolves declared surface membership and records selected IDs', () => {
  const source = inventory();
  source.surface_membership['agent-plugin'] = ['a'];
  source.skills.push(fixtureSkill('not-selected', 'agent-plugin'));
  const compiled = compileAgent(source);
  ok(compiled);
  assert.deepStrictEqual(stableIds(compiled), ['a']);
  assert.deepStrictEqual(compiled.value.selectedStableIds, ['a']);
});

test('legacy inventory compilation keeps the requested surface filter', () => {
  const compiled = compileAgent({ skills: [fixtureSkill('agent', 'agent-plugin'), fixtureSkill('cursor', 'cursor-plugin')], modules: [] });
  ok(compiled);
  assert.deepStrictEqual(stableIds(compiled), ['agent']);
});

test('output plans retain canonical selection identity separately from output intents', () => {
  const compiled = compileDistribution({
    surface: 'agent-plugin',
    entries: [{ id: 'manifest:plugin', source: 'generated/plugin.json', destination: 'plugin.json' }],
    selectedStableIds: ['canonical-skill'],
    selectionPolicy: sm(),
    selectionEntries: [{ id: 'canonical-skill', source: 'skills/canonical', destination: 'skills/canonical' }],
  });
  ok(compiled);
  assert.deepStrictEqual(compiled.value.selectedStableIds, ['canonical-skill']);
  assert.deepStrictEqual(compiled.value.selectionEntries.map((entry) => entry.stableId), ['canonical-skill']);
  assert.strictEqual(compiled.value.selectionPolicy.source, 'surface_membership');
  assert.deepStrictEqual(stableIds(compiled), ['manifest:plugin']);
});

test('public compilation rejects raw entries without normalized selection identity', () => {
  const entries = [{ id: 'ambient', path: 'skills/ambient' }];
  const compiled = compileDistribution({ surface: 'agent-plugin', entries });
  assert.strictEqual(compiled.ok, false);
  assert.strictEqual(compiled.error.code, 'MISSING_NORMALIZED_SELECTION');
  const legacy = compileDistribution({ internalCharacterization: false, selectionMode: 'legacy', surface: 'agent-plugin', entries });
  assert.strictEqual(legacy.ok, false);
  assert.strictEqual(legacy.error.code, 'MISSING_NORMALIZED_SELECTION');
});

test('compiler fails closed when a migrated surface lacks a valid selection policy', () => {
  const source = inventory();
  const spec = source.projection_contract.surfaces['agent-plugin'];
  delete spec.selection_policy;
  const missing = compileAgent(source);
  assert.strictEqual(missing.ok, false);
  assert.strictEqual(missing.error.code, 'INVALID_SELECTION_POLICY');

  spec.selection_policy = { source: 'ambient-directory', precedence: ['ambient-directory'] };
  const unknown = compileAgent(source);
  assert.strictEqual(unknown.ok, false);
  assert.strictEqual(unknown.error.code, 'INVALID_SELECTION_POLICY');
});

test('compiler uses the inventory-owned AGY selection policy', () => {
  const source = inventory();
  source.skills = [fixtureSkill('agy-selected', 'agy-plugin'), fixtureSkill('agy-unselected', 'agy-plugin')];
  source.surface_membership = { 'agy-plugin': ['agy-selected'] };
  source.projection_contract.surfaces['agy-plugin'] = surfaceSpec('agy-plugin', sm('entry_surfaces'));

  const compiled = compileDistribution({ inventory: source, surface: 'agy-plugin' });
  ok(compiled);
  assert.deepStrictEqual(compiled.value.selectedStableIds, ['agy-selected']);
  assert.deepStrictEqual(stableIds(compiled), ['agy-selected']);
});

test('compiler fails closed when AGY selection policy is omitted', () => {
  const source = inventory();
  source.projection_contract.surfaces['agy-plugin'] = surfaceSpec('agy-plugin');
  source.surface_membership = { 'agy-plugin': ['a'] };
  const compiled = compileDistribution({ inventory: source, surface: 'agy-plugin' });
  assert.strictEqual(compiled.ok, false);
  assert.strictEqual(compiled.error.code, 'INVALID_SELECTION_POLICY');
});

test('profile compilation keeps only surface entries while retaining canonical profile identity', () => {
  const source = inventory();
  source.skills = [fixtureSkill('agy-selected', 'agy-plugin'), fixtureSkill('other-surface', 'agent-plugin')];
  source.surface_membership = { 'agy-plugin': ['agy-selected'] };
  source.projection_contract.surfaces['agy-plugin'] = surfaceSpec('agy-plugin', sm());
  const compiled = compileDistribution({
    inventory: source,
    surface: 'agy-plugin',
    profileSelection: {
      profileId: 'minimal',
      selectedStableIds: ['agy-selected', 'other-surface'],
      selectionFingerprint: 'a'.repeat(64),
      compatibilityMode: 'profile',
      selectionPolicyVersion: 'fixture-v1',
    },
  });
  ok(compiled);
  assert.deepStrictEqual(compiled.value.selectedStableIds, ['agy-selected', 'other-surface']);
  assert.deepStrictEqual(stableIds(compiled), ['agy-selected']);
});

test('compiler preserves Native Codex entry allowlist over other membership maps', () => {
  const source = {
    skills: [fixtureSkill('native', 'codex-native'), fixtureSkill('broadened', 'agent-plugin')],
    modules: [],
    surface_membership: { 'codex-native': ['native', 'broadened'] },
    projection_contract: contract({
      'codex-native': surfaceSpec('codex-native', { source: 'entry_surfaces', precedence: ['entry_surfaces'] }),
    }),
  };
  const compiled = compileDistribution({ inventory: source, surface: 'codex-native' });
  ok(compiled);
  assert.deepStrictEqual(stableIds(compiled), ['native']);
});

test('compileDistribution rejects duplicate IDs, invalid entries, and unsupported symlink policies', () => {
  const duplicate = planEntries(true, [{ id: 'same', path: 'skills/a' }, { id: 'same', path: 'skills/b' }]);
  assert.strictEqual(duplicate.ok, false);
  assert.strictEqual(duplicate.error.code, 'DUPLICATE_STABLE_ID');

  const invalidLink = planEntries(true, [{ id: 'a', path: 'skills/a', symlinkPolicy: 'absolute' }]);
  assert.strictEqual(invalidLink.ok, false);
  assert.strictEqual(invalidLink.error.code, 'INVALID_SYMLINK_POLICY');
  assert.deepStrictEqual([...SYMLINK_POLICIES].sort(), ['contained-relative', 'declared-source-relative', 'forbid']);
});

test('materializeDistribution binds published outputs to the plan and aborts on adapter failure', () => {
  const compiled = compileAgent();
  assert.strictEqual(compiled.ok, true);
  const writes = [];
  let aborted = false;
  const store = {
    begin: () => ({
      write: (output) => writes.push(output),
      publish: () => ({ outputs: writes.slice(), artifactFingerprint: 'artifact-1' }),
      abort: () => { aborted = true; },
    }),
  };
  const artifact = materializeDistribution(compiled.value, { identity: ID, render: () => outputs('a', 'b') }, store);
  ok(artifact);
  assert.strictEqual(artifact.value.planFingerprint, compiled.value.planFingerprint);
  assert.strictEqual(artifact.value.artifactFingerprint, 'artifact-1');

  const failed = materializeDistribution(compiled.value, {
    render: () => { throw new Error('render failed'); },
  }, store);
  assert.strictEqual(failed.ok, false);
  assert.strictEqual(failed.error.code, 'MATERIALIZATION_FAILED');
  assert.strictEqual(aborted, true);
});

test('verifyDistribution returns stage-bound evidence and keeps the verdict vocabulary closed', () => {
  const compiled = compileAgent();
  const artifact = { planFingerprint: compiled.value.planFingerprint, artifactFingerprint: 'artifact-1' };
  const evidence = verifyDistribution('consumer-runtime', artifact, {
    identity: ID,
    verify: () => ({ verdict: 'UNAVAILABLE', observations: ['client missing'] }),
  });
  ok(evidence);
  assert.strictEqual(evidence.value.stage, 'consumer-runtime');
  assert.strictEqual(evidence.value.verdict, 'UNAVAILABLE');
  assert.deepStrictEqual([...VERDICTS].sort(), ['BLOCKED', 'FAIL', 'NOT_CONFIGURED', 'NOT_RUN', 'PASS', 'SKIP_INCOMPATIBLE', 'UNAVAILABLE']);

  const aggregateAttempt = createEvidenceResult({ stage: 'package', verdict: 'INSTALL_PASS' });
  assert.strictEqual(aggregateAttempt.ok, false);
  assert.strictEqual(aggregateAttempt.error.code, 'INVALID_VERDICT');
});

test('materializeDistribution integrates the real store and rejects adapter output outside the plan', () => using(['dhpk-projection-contract-'], (root) => {
  const compiled = compileAgent();
  const result = materializeDistribution(compiled.value, {
    identity: ID,
    render: () => ({ outputs: [{ stableId: 'unknown', destination: 'skills/unknown', content: 'x' }] }),
  }, new ProjectionArtifactStore({ root }));
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'UNPLANNED_OUTPUT');
  assert.deepStrictEqual(fs.readdirSync(root), []);
}));

test('materializeDistribution aborts when an adapter injects an unplanned staged file', () => using(['dhpk-projection-injection-'], (root) => {
  const compiled = compileAgent();
  const result = materializeDistribution(compiled.value, {
    identity: ID,
    render: (_plan, { session }) => {
      fs.writeFileSync(path.join(session.stageRoot, 'injected.txt'), 'bypass\n');
      return outputs('a', 'b');
    },
  }, new ProjectionArtifactStore({ root }));
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'UNEXPECTED_STAGED_ENTRY');
  assert.strictEqual(fs.existsSync(path.join(root, 'published')), false);
  assert.deepStrictEqual(fs.readdirSync(root), []);
}));

test('materializeDistribution rejects incomplete plans and materializes link intents', () => using(['dhpk-link-intent-'], (root) => {
  const compiled = planEntries(true, [
    { id: 'one', path: 'links/one', symlinkPolicy: 'contained-relative' },
    { id: 'two', path: 'two' },
  ], 'codex-sync');
  assert.strictEqual(compiled.ok, true);
  const incomplete = materializeDistribution(compiled.value, {
    render: () => ({ outputs: [{ stableId: 'one', destination: 'links/one', content: 'not-a-link' }] }),
  }, {
    begin: () => ({ write: () => {}, publish: () => ({ outputs: [], links: [] }), abort: () => {} }),
  });
  assert.strictEqual(incomplete.ok, false);
  assert.strictEqual(incomplete.error.code, 'INCOMPLETE_OUTPUTS');
  assert.deepStrictEqual(incomplete.error.stableIds, ['two']);

  const linkPlan = planEntries(true, [{ id: 'link', path: 'links/one', symlinkPolicy: 'contained-relative' }], 'codex-sync');
  const linked = materializeDistribution(linkPlan.value, {
    identity: { id: 'codex-sync', version: '1' },
    render: () => ({ links: [{ stableId: 'link', destination: 'links/one', target: '../target' }], outputs: [] }),
  }, new ProjectionArtifactStore({ root }));
  ok(linked);
  assert.strictEqual(linked.value.links.length, 1);
  assert.strictEqual(fs.readlinkSync(path.join(root, 'published/links/one')), '../target');
}));

test('compiler and verifier fail with stable boundary errors', () => {
  const noInventory = compileDistribution({ surface: 'agent-plugin' });
  assert.strictEqual(noInventory.ok, false);
  assert.strictEqual(noInventory.error.code, 'INVALID_INPUT');
  const compiled = compileAgent();
  assert.strictEqual(materializeDistribution(null, {}, {}).error.code, 'INVALID_PLAN');
  assert.strictEqual(materializeDistribution(compiled.value, {}, {}).error.code, 'INVALID_ADAPTER');
  assert.strictEqual(materializeDistribution(compiled.value, { render: () => ({ outputs: [] }) }, {}).error.code, 'INVALID_STORE');
  assert.strictEqual(verifyDistribution('unknown', {}, {}).error.code, 'INVALID_STAGE');
  assert.strictEqual(verifyDistribution('package', {}, {}).error.code, 'INVALID_ARTIFACT');
  assert.strictEqual(verifyDistribution('package', { planFingerprint: 'p' }, {}).error.code, 'INVALID_ADAPTER');
  const failed = verifyDistribution('package', { planFingerprint: 'p', artifactFingerprint: 'a' }, {
    identity: { id: 'test', version: '1' },
    verify: () => { throw new Error('consumer failed'); },
  });
  assert.strictEqual(failed.ok, true);
  assert.strictEqual(failed.value.verdict, 'FAIL');
});

const gitnexus = (stableIdList) => ({
  id: 'gitnexus', owner: 'upstream',
  repository: 'https://github.com/abhigyanpatwari/GitNexus',
  policy: 'protect-existing', license_review: 'open',
  stable_ids: stableIdList,
});
const planA = { surface: 'agent-plugin', entries: [{ id: 'a', path: 'skills/a' }] };

test('distribution plans bind a normalized external ownership fingerprint when supplied', () => {
  const ledger = [gitnexus(['gitnexus-refactoring', 'gitnexus-cli'])];
  const first = createDistributionPlan({ ...planA, external_skill_packages: ledger });
  const second = createDistributionPlan({
    ...planA,
    external_skill_packages: [{ ...ledger[0], stable_ids: [...ledger[0].stable_ids].reverse() }],
  });
  ok(first);
  ok(second);
  assert.strictEqual(first.value.externalSkillPackagesFingerprint, externalSkillPackagesFingerprint(ledger));
  assert.strictEqual(first.value.externalSkillPackagesFingerprint, second.value.externalSkillPackagesFingerprint);
  assert.strictEqual(first.value.planFingerprint, second.value.planFingerprint);
  assert.deepStrictEqual(normalizeExternalSkillPackages(ledger), [gitnexus(['gitnexus-cli', 'gitnexus-refactoring'])]);
  assert.strictEqual(first.value.externalSkillPackagesFingerprint, fingerprint(normalizeExternalSkillPackages(ledger)));
});

test('legacy plans omit the optional ownership binding and retain their old fingerprint shape', () => {
  const first = createDistributionPlan(planA);
  const second = createDistributionPlan({ ...planA });
  ok(first);
  ok(second);
  assert.strictEqual(first.value.externalSkillPackagesFingerprint, undefined);
  assert.strictEqual(second.value.externalSkillPackagesFingerprint, undefined);
  assert.strictEqual(first.value.planFingerprint, second.value.planFingerprint);
});

test('plans can derive the ownership binding from an inventory without changing legacy callers', () => {
  const result = createDistributionPlan({ ...planA, inventory: { external_skill_packages: [gitnexus(['gitnexus-cli'])] } });
  ok(result);
  assert.match(result.value.externalSkillPackagesFingerprint, /^[a-f0-9]{64}$/);
});

// Moved source suite: distribution-compiler.test.js
{
  const compilerInventory = () => ({ skills: [fixtureSkill('compiler-skill', 'agent-plugin')], modules: [] });
  const compilerOutput = (content) => ({ stableId: 'compiler-skill', destination: 'skills/compiler-skill', content });
  function publish(plan, output, artifactFingerprint) {
    const published = [];
    const artifact = materializeDistribution(plan, { identity: ID, render: () => ({ outputs: [output] }) },
      recordingStore(published, { links: [], artifactFingerprint }));
    return { published, artifact };
  }

  test('compiler creates a plan, materializes it, and verifies a consumer stage', () => {
    const planResult = compileAgent(compilerInventory());
    ok(planResult);
    assert.deepStrictEqual(planResult.value.selectedStableIds, ['compiler-skill']);
    assert.deepStrictEqual(stableIds(planResult), ['compiler-skill']);

    const expectedOutput = compilerOutput('compiler output for consumer verification');
    const { published, artifact: artifactResult } = publish(planResult.value, expectedOutput, 'artifact-compiler');
    ok(artifactResult);
    assert.deepStrictEqual(published, [expectedOutput]);
    assert.deepStrictEqual(artifactResult.value.outputs, [expectedOutput]);
    assert.strictEqual(artifactResult.value.artifactFingerprint, 'artifact-compiler');
    assert.strictEqual(artifactResult.value.planFingerprint, planResult.value.planFingerprint);

    const consumer = {
      identity: ID,
      verify: (stage, artifact) => {
        const output = artifact && Array.isArray(artifact.outputs) ? artifact.outputs.find((entry) => entry.stableId === 'compiler-skill') : null;
        const passed = stage === 'package' && artifact.planFingerprint === planResult.value.planFingerprint && output
          && output.destination === 'skills/compiler-skill' && output.content === 'compiler output for consumer verification';
        return { verdict: passed ? 'PASS' : 'FAIL', observations: [passed ? 'published compiler output verified' : 'published compiler output did not match'] };
      },
    };
    const evidence = verifyDistribution('package', artifactResult.value, consumer);
    ok(evidence);
    assert.strictEqual(evidence.value.verdict, 'PASS');
    assert.strictEqual(evidence.value.stage, 'package');
    assert.strictEqual(evidence.value.planFingerprint, planResult.value.planFingerprint);
    assert.strictEqual(evidence.value.artifactFingerprint, artifactResult.value.artifactFingerprint);

    const changedOutput = {
      ...artifactResult.value,
      outputs: artifactResult.value.outputs.map((output) => ({ ...output, content: 'tampered compiler output' })),
    };
    const rejectedEvidence = verifyDistribution('package', changedOutput, consumer);
    ok(rejectedEvidence);
    assert.strictEqual(rejectedEvidence.value.verdict, 'FAIL');
  });

  test('compiler carries external ownership provenance through artifact and evidence', () => {
    const ledger = [{ ...gitnexus(['gitnexus-context']), repository: 'https://github.com/abhijeetmaharana/gitnexus' }];
    const planResult = compileAgent({ ...compilerInventory(), external_skill_packages: ledger });
    ok(planResult);
    const ownershipFingerprint = '24a0603c6b49c2acebe6352318303253790c9010f39db9b4a93d6da154013b70';
    assert.strictEqual(planResult.value.externalSkillPackagesFingerprint, ownershipFingerprint);

    const expectedOutput = compilerOutput('compiler ownership fixture output');
    const { published, artifact: artifactResult } = publish(planResult.value, expectedOutput, 'artifact-ownership');
    ok(artifactResult);
    assert.deepStrictEqual(published, [expectedOutput]);
    assert.deepStrictEqual(artifactResult.value.outputs, [expectedOutput]);
    assert.strictEqual(artifactResult.value.planFingerprint, planResult.value.planFingerprint);
    assert.strictEqual(artifactResult.value.externalSkillPackagesFingerprint, ownershipFingerprint);

    const evidence = verifyDistribution('package', artifactResult.value, {
      identity: ID,
      verify: (stage, artifact) => ({
        verdict: stage === 'package' && artifact.planFingerprint === planResult.value.planFingerprint
          && artifact.externalSkillPackagesFingerprint === ownershipFingerprint
          && artifact.outputs[0].content === 'compiler ownership fixture output' ? 'PASS' : 'FAIL',
        observations: ['external ownership and published output checked'],
      }),
    });
    ok(evidence);
    assert.strictEqual(evidence.value.planFingerprint, planResult.value.planFingerprint);
    assert.strictEqual(evidence.value.externalSkillPackagesFingerprint, ownershipFingerprint);
  });
}

// Moved source suite: distribution-projection-parity.test.js
{
  function subject(ownershipFingerprint = undefined) {
    const plan = {
      schema: 'dhpk.distribution-projection-contract.v1',
      surface: 'claude-profile',
      profile: { id: 'minimal' },
      planFingerprint: 'plan-parity-fixture',
      selectedStableIds: ['fixture'],
      entries: [{
        stableId: 'fixture', source: 'skills/fixture/SKILL.md', destination: 'skills/fixture/SKILL.md', sourceFingerprint: 'source-fixture',
        owner: 'fixture', transform: { id: 'identity', version: '1' }, expectedFingerprint: 'output-fixture',
      }],
    };
    const artifact = {
      planFingerprint: plan.planFingerprint,
      artifactFingerprint: 'artifact-parity-fixture',
      outputs: [{ stableId: 'fixture', destination: 'skills/fixture/SKILL.md', expectedFingerprint: 'output-fixture' }],
    };
    if (ownershipFingerprint !== undefined) {
      plan.externalSkillPackagesFingerprint = ownershipFingerprint;
      artifact.externalSkillPackagesFingerprint = ownershipFingerprint;
    }
    return { surface: plan.surface, profile: { id: 'minimal' }, plan, artifact };
  }
  const compare = (expected, actual, stage = 'structural') => compareDistributionProjections({ expected, actual, stage });
  const diagnosticsOf = (result) => result.diagnostics.join('\n');

  test('projection parity emits canonical structural evidence for equivalent declared inputs', () => {
    const expected = subject();
    const equivalent = compare(expected, subject());
    assert.strictEqual(equivalent.ok, true);
    assert.strictEqual(equivalent.evidence.verdict, 'PASS');
    assert.deepStrictEqual(equivalent.mismatches, []);
    assert.deepStrictEqual(equivalent.diagnostics, []);

    const changedSource = subject();
    changedSource.plan = {
      ...changedSource.plan,
      entries: changedSource.plan.entries.map((entry) => ({ ...entry, sourceFingerprint: 'source-drift' })),
    };
    const drift = compare(expected, changedSource);
    assert.strictEqual(drift.ok, false);
    assert.strictEqual(drift.evidence.verdict, 'FAIL');
    assert.ok(drift.mismatches.some((mismatch) => mismatch.field === 'sourceFingerprint'));
    assert.match(diagnosticsOf(drift), /sourceFingerprint|source fingerprint|source drift/i);
  });

  test('projection parity rejects an output fingerprint drift without reading budget state', () => {
    const actual = subject();
    actual.artifact = { ...actual.artifact, outputs: [{ ...actual.artifact.outputs[0], expectedFingerprint: 'drifted' }] };
    const result = compare(subject(), actual);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.evidence.verdict, 'FAIL');
    assert.match(diagnosticsOf(result), /fingerprint|stale/i);
  });

  test('projection parity rejects duplicate stable IDs and unsupported runtime stages', () => {
    const duplicate = subject();
    duplicate.artifact = {
      ...duplicate.artifact,
      outputs: [...duplicate.artifact.outputs, { ...duplicate.artifact.outputs[0] }],
    };
    const duplicateResult = compare(subject(), duplicate);
    assert.strictEqual(duplicateResult.ok, false);
    assert.ok(duplicateResult.mismatches.some((mismatch) => mismatch.type === 'duplicate'));

    const runtimeResult = compare(subject(), subject(), 'consumer-runtime');
    assert.strictEqual(runtimeResult.ok, false);
    assert.strictEqual(runtimeResult.evidence.verdict, 'NOT_CONFIGURED');
    assert.match(diagnosticsOf(runtimeResult), /structural-only|not configured/i);
  });

  test('projection parity binds outer surface and profile labels to their compiler plan', () => {
    const surfaceDrift = subject();
    surfaceDrift.plan = { ...surfaceDrift.plan, surface: 'codex-native' };
    const surfaceResult = compare(subject(), surfaceDrift);
    assert.strictEqual(surfaceResult.ok, false);
    assert.match(diagnosticsOf(surfaceResult), /surface identity|surface drift/i);

    const profileDrift = subject();
    profileDrift.plan = { ...profileDrift.plan, profile: { id: 'other' } };
    const profileResult = compare(subject(), profileDrift);
    assert.strictEqual(profileResult.ok, false);
    assert.match(diagnosticsOf(profileResult), /profile identity/i);
  });

  test('projection parity rejects external ownership ledger drift and records provenance', () => {
    const result = compare(subject('ownership-a'), subject('ownership-b'));
    assert.strictEqual(result.ok, false);
    assert.ok(result.mismatches.some((mismatch) => mismatch.field === 'externalSkillPackagesFingerprint'));
    assert.match(diagnosticsOf(result), /external ownership|externalSkillPackagesFingerprint|ownership/i);
    assert.strictEqual(result.externalSkillPackagesFingerprint, 'ownership-a');
    assert.strictEqual(result.evidence.externalSkillPackagesFingerprint, 'ownership-a');
    assert.strictEqual(result.receipt.externalSkillPackagesFingerprint, 'ownership-a');
  });

  test('projection parity rejects a stale ownership fingerprint between a plan and its artifact', () => {
    const expected = subject('ownership-current');
    expected.artifact = { ...expected.artifact, externalSkillPackagesFingerprint: 'ownership-stale' };
    const result = compare(expected, subject('ownership-current'));
    assert.strictEqual(result.ok, false);
    assert.match(diagnosticsOf(result), /ownership|fingerprint|stale/i);
  });
}

// Moved source suite: distribution-rollback-proof.test.js
// Rollback uses the previous checked-in inventory revision. Snapshot the
// canonical source before either generation to protect its unchanged bytes.
{
  const priorInventory = loadRoot('manifests', 'distribution-inventory.json');
  const canonicalSourcePath = path.join(ROOT, 'skills', 'python', 'references', 'fastapi.md');
  const canonicalSourceBytesBeforeGeneration = fs.readFileSync(canonicalSourcePath);
  const priorGenerated = generateClaudeSkillRoots(priorInventory);

  function snapshotTree(root, relative = '') {
    const snapshot = {};
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = path.posix.join(relative, entry.name);
      const absolute = path.join(root, child);
      if (entry.isDirectory()) Object.assign(snapshot, snapshotTree(root, child));
      else if (entry.isFile()) snapshot[child] = { mode: fs.statSync(absolute).mode & 0o7777, content: fs.readFileSync(absolute) };
      else snapshot[child] = { type: entry.isSymbolicLink() ? 'symlink' : 'other' };
    }
    return snapshot;
  }

  // Simulate a later change: deprecate the Python family skill. The v2 topology
  // registers one flat Claude root, so the root remains while the generated
  // promoted skill-id set drops the deprecated entry.
  const laterInventory = JSON.parse(JSON.stringify(priorInventory));
  const pythonSkill = laterInventory.skills.find((s) => s.id === 'python');
  pythonSkill.lifecycle = 'deprecated';
  pythonSkill.deprecation = {
    since: '2026-07-27',
    compatibilityWindowEnds: '2026-10-27',
    migrationNote: 'Rollback-proof fixture only — not a real deprecation.',
  };
  const laterGenerated = generateClaudeSkillRoots(laterInventory);

  // Wraps a real store so the second staged write throws; every adapter test reuses it.
  function failingStore(realStore, message, decorate = (error) => error) {
    return {
      begin(plan) {
        const session = realStore.begin(plan);
        const write = session.write;
        let writes = 0;
        session.write = (entry) => {
          writes += 1;
          if (writes === 2) throw decorate(new Error(message));
          return write(entry);
        };
        return session;
      },
    };
  }
  const leftoverStages = (outputParent) => fs.readdirSync(outputParent).filter((entry) => entry.startsWith('.projection-stage-'));
  const stableSkill = (root, { description = true, bin = false } = {}) => {
    const skillRoot = path.join(root, 'skills', 'dhpk-stable');
    fs.mkdirSync(path.join(skillRoot, ...(bin ? ['bin'] : [])), { recursive: true });
    fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), `---\nname: dhpk-stable\n${description ? 'description: Stable\n' : ''}---\n\nStable body.\n`);
    if (bin) {
      const script = path.join(skillRoot, 'bin', 'run.sh');
      fs.writeFileSync(script, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.chmodSync(script, 0o755);
    }
  };
  const stableInventory = (surface, extra = {}) => ({
    skills: [{ id: 'stable', name: 'dhpk-stable', path: 'skills/dhpk-stable', lifecycle: 'promoted', surfaces: [surface], ...extra }],
  });
  const read = (...parts) => fs.readFileSync(path.join(...parts));
  const runMode = (output) => fs.statSync(path.join(output, 'skills', 'dhpk-stable', 'bin', 'run.sh')).mode & 0o7777;

  test('the later (deprecated) inventory revision drops the skill from promotion without removing the flat root', () => {
    assert.ok(priorGenerated.roots.includes('./skills/'));
    assert.ok(laterGenerated.roots.includes('./skills/'));
    assert.ok(priorGenerated.generatedSkillIds.includes('python'));
    assert.ok(!laterGenerated.generatedSkillIds.includes('python'));
  });


  test('rollback: regenerating from the prior revision again reproduces the original root set, without any canonical source having been touched', () => {
    assert.deepStrictEqual(fs.readFileSync(canonicalSourcePath), canonicalSourceBytesBeforeGeneration);

    const rolledBackGenerated = generateClaudeSkillRoots(priorInventory);
    assert.deepStrictEqual(fs.readFileSync(canonicalSourcePath), canonicalSourceBytesBeforeGeneration);
    assert.ok(rolledBackGenerated.generatedSkillIds.includes('python'));
    assert.deepStrictEqual(rolledBackGenerated, priorGenerated);
    assert.ok(rolledBackGenerated.roots.includes('./skills/'));
    assert.notDeepStrictEqual(rolledBackGenerated.generatedSkillIds, laterGenerated.generatedSkillIds);
  });

  test('failed Claude inventory reconciliation retains the previously accepted generated view', () => using(['dhpk-claude-rollback-source-', 'dhpk-claude-rollback-output-'], (root, outputParent) => {
    const output = path.join(outputParent, 'claude');
    const inventory = {
      schema: 'dhpk.distribution-inventory.v1',
      skills: [{ id: 'stable', path: 'skills/dhpk-stable', lifecycle: 'promoted', surfaces: ['claude-core'] }],
      modules: [],
    };
    const projection = compileClaudeProjection({ inventory });
    ok(projection);
    const store = new ProjectionArtifactStore({ root: outputParent, sourceRoot: root, publishRoot: output });
    const first = materializeDistribution(projection.plan, projection.adapter, store);
    ok(first);
    const before = snapshotTree(output);

    const failed = materializeDistribution(projection.plan, projection.adapter, failingStore(store, 'synthetic Claude inventory staging failure'));
    assert.strictEqual(failed.ok, false);
    assert.match(failed.error.message, /synthetic Claude inventory staging failure/);
    assert.deepStrictEqual(snapshotTree(output), before);
    assert.deepStrictEqual(leftoverStages(outputParent), []);
  }));

  test('failed Agent Plugin staging retains the previously accepted package tree', () => using(['dhpk-agent-rollback-source-', 'dhpk-agent-rollback-output-'], (root, outputParent) => {
    const output = path.join(outputParent, 'agent');
    stableSkill(root);
    const inventory = stableInventory('agent-plugin');
    materializeAgentPluginPackage({ inventory, root, outDir: output, sourceCommit: 'fixture-source' });
    const beforeManifest = read(output, 'plugin.json');
    const beforeSkill = read(output, 'skills', 'dhpk-stable', 'SKILL.md');
    const beforeTree = snapshotTree(output);

    const realStore = new ProjectionArtifactStore({ root: outputParent, sourceRoot: root, publishRoot: output });
    assert.throws(
      () => materializeAgentPluginPackage({ inventory, root, outDir: output, artifactStore: failingStore(realStore, 'synthetic Agent Plugin staging failure') }),
      /synthetic Agent Plugin staging failure/,
    );
    assert.deepStrictEqual(read(output, 'plugin.json'), beforeManifest);
    assert.deepStrictEqual(read(output, 'skills', 'dhpk-stable', 'SKILL.md'), beforeSkill);
    assert.deepStrictEqual(snapshotTree(output), beforeTree);
    assert.deepStrictEqual(leftoverStages(outputParent), []);
  }));

  test('failed Codex native staging retains the previously accepted package tree and diagnostic cause', () => using(['dhpk-codex-rollback-source-', 'dhpk-codex-rollback-output-'], (root, outputParent) => {
    const output = path.join(outputParent, 'dhpk');
    stableSkill(root, { description: false, bin: true });
    const inventory = stableInventory('codex-native');
    materializeNativePackage({ inventory, root, outDir: output, name: 'dhpk', version: '1.0.0', sourceCommit: '1'.repeat(40) });
    const beforeManifest = read(output, '.codex-plugin', 'plugin.json');
    const beforeSkill = read(output, 'skills', 'dhpk-stable', 'SKILL.md');
    const beforeTree = snapshotTree(output);
    const beforeMode = runMode(output);

    const realStore = new ProjectionArtifactStore({ root: outputParent, sourceRoot: root, publishRoot: output });
    const artifactStore = failingStore(realStore, 'synthetic Codex native staging failure', (error) => {
      error.projectionCode = 'CODEX_NATIVE_STAGE_FAILED';
      return error;
    });
    assert.throws(
      () => materializeNativePackage({ inventory, root, outDir: output, artifactStore }),
      /synthetic Codex native staging failure/,
    );
    assert.deepStrictEqual(read(output, '.codex-plugin', 'plugin.json'), beforeManifest);
    assert.deepStrictEqual(read(output, 'skills', 'dhpk-stable', 'SKILL.md'), beforeSkill);
    assert.deepStrictEqual(snapshotTree(output), beforeTree);
    assert.strictEqual(runMode(output), beforeMode);
    assert.deepStrictEqual(leftoverStages(outputParent), []);
  }));

  test('failed Cursor staging retains the previously accepted package tree and executable modes', () => using(['dhpk-cursor-rollback-source-', 'dhpk-cursor-rollback-output-'], (root, outputParent) => {
    const output = path.join(outputParent, 'dhpk-cursor');
    stableSkill(root, { bin: true });
    const inventory = stableInventory('cursor-plugin');
    materializeCursorPackage({ inventory, root, outDir: output, sourceCommit: '1'.repeat(40) });
    const beforeTree = snapshotTree(output);
    const beforeMode = runMode(output);

    const realStore = new ProjectionArtifactStore({ root: outputParent, sourceRoot: root, publishRoot: output });
    assert.throws(
      () => materializeCursorPackage({ inventory, root, outDir: output, artifactStore: failingStore(realStore, 'synthetic Cursor staging failure') }),
      /synthetic Cursor staging failure/,
    );
    assert.deepStrictEqual(snapshotTree(output), beforeTree);
    assert.strictEqual(runMode(output), beforeMode);
    assert.deepStrictEqual(leftoverStages(outputParent), []);
  }));
}

// Moved source suite: distribution-selection-plan-binding.test.js
{
  const INVENTORY = loadRoot('manifests', 'distribution-inventory.json');
  const SELECTION = loadRoot('manifests', 'marketplace-selection.json');
  const CODEX_NATIVE_PROFILE = resolveCodexNativeProfileSelection({ root: ROOT, inventory: INVENTORY });

  function expectedMarketplacePublication(surface) {
    // Codex native is the Public Plugin tree: the public catalog without a Host overlay.
    const publication = compileMarketplacePublicationView({
      inventory: INVENTORY,
      selection: SELECTION,
      hostSurface: surface === 'codex-native' ? undefined : surface,
    });
    assert.deepStrictEqual(publication.errors, [], `${surface} publication must compile`);
    return {
      publicEntryIds: publication.publicEntries.map((entry) => entry.id).sort(),
      hostOnlyIds: publication.hostOnly.map((entry) => entry.id).sort(),
    };
  }

  test('default marketplace adapters retain canonical publication identity and bind output plans', () => {
    const surfaces = [
      ['agent-plugin', (outDir) => compileAgentPluginPackage({ inventory: INVENTORY, root: ROOT, outDir })],
      ['cursor-plugin', (outDir) => compileCursorPackage({ inventory: INVENTORY, root: ROOT, outDir })],
      ['codex-native', (outDir) => compileNativePackage({ inventory: INVENTORY, root: ROOT, outDir, profileSelection: CODEX_NATIVE_PROFILE })],
    ];
    for (const [surface, compile] of surfaces) {
      using([`dhpk-selection-plan-${surface}-`], (outDir) => {
        const projection = compile(outDir);
        const expectedPublication = expectedMarketplacePublication(surface);
        const actualPublication = projection.provenance.marketplacePublication;
        assert.ok(actualPublication, `${surface} must record its canonical marketplace publication`);
        assert.deepStrictEqual(actualPublication.publicEntryIds, expectedPublication.publicEntryIds, `${surface} common public entries drifted from the canonical selection`);
        assert.deepStrictEqual(actualPublication.hostOnlyIds, expectedPublication.hostOnlyIds, `${surface} Host-only entries drifted from the canonical selection`);
        const expectedLocalIds = surface === 'cursor-plugin'
          ? expectedPublication.hostOnlyIds
          : [...expectedPublication.publicEntryIds, ...expectedPublication.hostOnlyIds].sort();
        assert.deepStrictEqual(projection.provenance.selectedSkillIds, expectedLocalIds, `${surface} local selected IDs drifted`);
        if (surface === 'cursor-plugin') {
          assert.deepStrictEqual(projection.provenance.sharedSkillIds, expectedPublication.publicEntryIds,
            'Cursor common entries must remain bound to the shared Agent package');
        }
        const native = surface === 'codex-native';
        assert.deepStrictEqual(
          projection.plan.selectedStableIds,
          native ? CODEX_NATIVE_PROFILE.selectedStableIds : projection.plan.entries.map((entry) => entry.stableId),
          native ? 'Codex native selected IDs must bind the exact named profile, independently of generated file IDs' : `${surface} output plan IDs must bind every emitted file`,
        );
      });
    }
  });
}

// Moved source suite: projection-usage-binding.test.js
{
  const usage = (summary = 'Trace the selected task with bounded evidence') => ({
    display_name: 'Fixture Skill',
    summary,
    syntax: '$fixture-skill <task>',
    input_kind: 'free-text',
    inputs: [{ id: 'task', syntax: '<task>', value_kind: 'string', required: true, summary: 'Task to trace' }],
    invocation_class: 'implicit-eligible',
    effect_authority: 'read-only',
    actions: [{ id: 'trace', summary: 'Trace the selected task', syntax: '$fixture-skill <task>', input_kind: 'free-text', effect_authority: 'read-only' }],
    options: [],
    examples: [{ prompt: '$fixture-skill OrderService', summary: 'Trace a fixture symbol' }],
  });
  const sourceSkill = {
    id: 'fixture', name: 'fixture-skill', invocation_class: 'implicit-eligible', lifecycle: 'promoted', owner: 'dhpk', path: 'skills/fixture-skill',
  };

  const usageInventory = (summary) => ({
    skills: [{ ...sourceSkill, surfaces: ['codex-native', 'agent-plugin'], source_fingerprint: 'source-fixture', usage: usage(summary) }],
    modules: [],
    surface_membership: { 'codex-native': ['fixture'], 'agent-plugin': ['fixture'] },
    projection_contract: contract({
      'codex-native': surfaceSpec('codex-native', sm()),
      'agent-plugin': surfaceSpec('agent-plugin', sm()),
    }),
    external_skill_packages: [],
  });

  function outputPlan(summary) {
    const normalized = normalizeSkillUsage({ skill: sourceSkill, usage: usage(summary) });
    const fixtureUsageFingerprint = usageFingerprint({ skill: sourceSkill, usage: usage(summary) });
    const transform = { id: 'fixture', version: '1' };
    return compileDistribution({
      surface: 'agent-plugin',
      inventory: usageInventory(summary),
      entries: [{
        id: 'skill:fixture:SKILL.md',
        skillId: 'fixture',
        publicName: 'fixture-skill',
        source: 'skills/fixture-skill/SKILL.md',
        destination: 'skills/fixture-skill/SKILL.md',
        owner: 'plugins/dhpk-agent',
        transform,
        content: 'fixture',
        expectedFingerprint: 'fixture-output',
        usage: normalized,
        usageFingerprint: fixtureUsageFingerprint,
        provenance: {
          inventoryRevision: 'revision-fixture', canonicalSource: 'skills/fixture-skill', sourceFingerprint: 'source-fixture', owner: 'dhpk',
          transform, lifecycle: 'promoted', publicName: 'fixture-skill', invocationClass: 'implicit-eligible',
        },
      }],
      selectionEntries: [{
        id: 'fixture', name: 'fixture-skill', skillId: 'fixture', source: 'skills/fixture-skill', destination: 'skills/fixture-skill',
        usage: normalized, usageFingerprint: fixtureUsageFingerprint,
      }],
      selectedStableIds: ['fixture'],
      selectionPolicy: sm(),
      inventoryFingerprint: 'inventory-fixture',
      inventoryRevision: 'revision-fixture',
      externalSkillPackagesFingerprint: 'external-fixture',
    });
  }

  test('distribution plans carry normalized usage and usage fingerprint for emitted skills', () => {
    const result = compileDistribution({ inventory: usageInventory(), surface: 'codex-native' });
    ok(result);
    const entry = result.value.entries[0];
    const expectedUsageFingerprint = '83811e67d594acdc3553a03c29018ea56ae45f932245cdee6f1b0257db22eb74';
    const expectedInventoryRevision = 'sha256:67d1c3842ee1070c2bd59bb1b7c6e8ee00fb1bb5026b63e59d11f961f8d489ab';
    assert.strictEqual(entry.usage.schema, undefined);
    assert.strictEqual(entry.usage.display_name, 'Fixture Skill');
    assert.strictEqual(entry.usage.summary, 'Trace the selected task with bounded evidence');
    assert.strictEqual(entry.usageFingerprint, expectedUsageFingerprint);
    assert.strictEqual(entry.usage.invocation_class, 'implicit-eligible');
    assert.strictEqual(entry.usageSchema, 'dhpk.skill-usage.v1');
    assert.strictEqual(result.value.usageSchema, 'dhpk.skill-usage.v1');
    assert.strictEqual(result.value.usageFingerprints.fixture, expectedUsageFingerprint);
    assert.strictEqual(result.value.inventoryRevision, expectedInventoryRevision);
    assert.strictEqual(entry.provenance.inventoryRevision, expectedInventoryRevision);
  });

  test('usage mutation changes the compiler selection and plan identities', () => {
    const first = compileDistribution({ inventory: usageInventory(), surface: 'codex-native' });
    const second = compileDistribution({ inventory: usageInventory('Trace the changed task with bounded evidence'), surface: 'codex-native' });
    ok(first);
    ok(second);
    assert.notStrictEqual(first.value.entries[0].usageFingerprint, second.value.entries[0].usageFingerprint);
    assert.notStrictEqual(first.value.planFingerprint, second.value.planFingerprint);
    assert.notStrictEqual(first.value.selectionFingerprint, second.value.selectionFingerprint);
  });

  test('materialization rejects adapter usage metadata that differs from the accepted plan', () => {
    const compiled = outputPlan();
    ok(compiled);
    const [entry] = compiled.value.entries;
    const artifact = materializeDistribution(compiled.value, {
      identity: { id: 'fixture', version: '1' },
      render: () => ({
        outputs: [{
          stableId: 'skill:fixture:SKILL.md',
          destination: 'skills/fixture-skill/SKILL.md',
          content: 'fixture',
          usage: { ...entry.usage, summary: 'Trace a different task with bounded evidence' },
          usageFingerprint: 'b'.repeat(64),
          provenance: entry.provenance,
        }],
      }),
    }, {
      begin: () => ({ write: () => {}, stage: () => ({ outputs: [], links: [], artifactFingerprint: 'artifact-fixture' }), abort: () => {} }),
    });
    assert.strictEqual(artifact.ok, false);
    assert.match(artifact.error.message, /metadata/i);
  });

  test('projection parity reports usage independently from provenance', () => {
    const compiled = outputPlan();
    ok(compiled);
    const plan = compiled.value;
    const drifted = 'c'.repeat(64);
    const artifact = {
      planFingerprint: plan.planFingerprint,
      artifactFingerprint: 'artifact-fixture',
      outputs: plan.entries.map(({ stableId, destination, usage, usageFingerprint: fp, provenance, expectedFingerprint }) => ({
        stableId, destination, usage, usageFingerprint: fp, provenance, expectedFingerprint,
      })),
    };
    const actual = {
      surface: 'agent-plugin',
      plan: {
        ...plan,
        entries: plan.entries.map((entry) => ({ ...entry, usageFingerprint: drifted })),
        selectionEntries: plan.selectionEntries.map((entry) => ({ ...entry, usageFingerprint: drifted })),
      },
      artifact,
    };
    const result = compareDistributionProjections({ expected: { surface: 'agent-plugin', plan, artifact }, actual, stage: 'structural' });
    assert.strictEqual(result.ok, false);
    assert.ok(result.mismatches.some((mismatch) => mismatch.field === 'usageFingerprint'));
    assert.ok(!result.mismatches.some((mismatch) => mismatch.type === 'provenance' || mismatch.field === 'provenance'));
    assert.ok(!result.diagnostics.some((diagnostic) => /provenance/i.test(diagnostic)));
  });
}

run('distribution-projection-contract');
