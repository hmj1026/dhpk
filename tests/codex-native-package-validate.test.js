'use strict';

// Phase 4 characterization: reproduce GitHub issue #88's exact failure shape as
// static, pre-install checks: a parent-relative manifest `skills` field (the marketplace
// wrapper's actual bug — `plugins/dhpk/.codex-plugin/plugin.json` resolves
// `../../codex/skills/`, escaping its own package directory) and a same-directory
// field whose package tree still contains a symlink (the native manifest's actual
// bug — `codex/skills/*` symlinks back to `../../skills/<name>`, which a clean
// marketplace cache install does not preserve). Both must be rejected BEFORE a
// candidate is ever staged for install, distinguishing static/repo-local manifest
// resolution (these checks) from installed-cache materialization proof (task 3.3).

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const {
  compileNativePackage,
  fingerprintDir,
  materializeNativePackage,
  resolveCodexNativeProfileSelection,
  validateNativeCandidate,
  validateNativeMembership,
  verifyNativePackage,
} = require('../scripts/lib/codex-native-package');
const { compileMarketplacePublicationView } = require('../scripts/lib/marketplace-selection');
const { buildSkillRoutingProjection } = require('../scripts/lib/skill-routing-projection');
const { createInstallationReceiptIdentity } = require('../scripts/lib/platform-provenance');
const { resolveCapabilitySelection } = require('../scripts/lib/capability-bundle-selection');
const { probeCodexPluginState, CODEX_NATIVE_PLUGIN_ID, normalizeActivationOverride } = require('../scripts/lib/host-observation');

const ROOT = path.join(__dirname, '..');
const NATIVE = ['claude-core', 'codex-native'];
const OBSERVED_AT = '2026-08-13T00:00:00.000Z';

const tmp = (prefix) => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
const rm = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
function using(prefixes, fn) {
  const dirs = prefixes.map(tmp);
  try { return fn(...dirs); } finally { rm(...dirs); }
}
function put(file, content, options) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, options);
}
const fm = (name) => `---\nname: ${name}\n---\n`;
const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), 'utf8'));
const loadRoot = (...parts) => readJson(ROOT, ...parts);
const sk = (id, name, lifecycle, surfaces, extra = {}) => ({ id, name, path: `skills/${name}`, lifecycle, surfaces, ...extra });
const tddSkill = (surfaces = NATIVE) => sk('tdd', 'tdd-workflow', 'promoted', surfaces);
const judgeSkill = (surfaces) => sk('skill-judge', 'dhpk-skill-quality-judge', 'promoted', surfaces);
const hello = { skills: [sk('hello', 'hello-skill', 'promoted', ['codex-native'])] };
const exists = (...parts) => fs.existsSync(path.join(...parts));
const commonIdsOf = (selection) => selection.skills.filter((entry) => entry.selection === 'common' && entry.kind === 'entry')
  .map((entry) => entry.id).sort();
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

function withPkg(fn) {
  return using(['dhpk-native-candidate-'], (dir) => {
    put(path.join(dir, 'skills', 'hello-skill', 'SKILL.md'), fm('hello-skill'));
    return fn(dir);
  });
}
const candidate = (dir, field = './skills/') => validateNativeCandidate({ manifestSkillsField: field, packageRoot: dir });
const member = (candidateSkillNames, skills) => validateNativeMembership({ candidateSkillNames, inventory: { skills } });
const seedProvenance = (dir) => fs.writeFileSync(path.join(dir, 'provenance.json'), `${JSON.stringify({
  fingerprintAlgorithm: 'tree-merkle-v1',
  routingProjection: buildSkillRoutingProjection({ inventory: hello, surface: 'codex-native' }),
})}\n`);
function minimalSelection(inventory) {
  const skillIds = inventory.profile_policy.required_core_ids.slice().sort();
  const resolved = resolveCapabilitySelection({
    inventory,
    profileId: 'minimal',
    profiles: { profiles: { minimal: { skillIds, modules: [] } } },
  });
  assert.ok(resolved.ok, resolved.error && resolved.error.message);
  return resolved.value;
}

test('rejects a parent-relative manifest skills field (the wrapper bug: ../../codex/skills/)', () => withPkg((dir) => {
  const result = candidate(dir, '../../codex/skills/');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => /parent-relative/i.test(e)));
}));

test('rejects an absolute manifest skills field escaping the package root', () => withPkg((dir) => {
  const result = candidate(dir, '/etc/skills/');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => /escapes|parent-relative|absolute/i.test(e)), result.errors.join('\n'));
}));

test('rejects a same-directory candidate that still contains a symlink (the native mirror bug)', () => withPkg((dir) => {
  // Reproduce the real bug shape: a skill entry that is a symlink back out of
  // the package, exactly like codex/skills/tdd-workflow -> ../../skills/tdd-workflow today.
  put(path.join(dir, 'canonical-elsewhere', 'tdd', 'SKILL.md'), fm('tdd'));
  fs.symlinkSync(path.join('..', '..', 'canonical-elsewhere', 'tdd'), path.join(dir, 'skills', 'tdd-workflow'));
  const result = candidate(dir);
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => /symlink/i.test(e) && /tdd/.test(e)), result.errors.join('\n'));
}));

test('rejects a symlinked skills root even when its lexical path is inside the package', () => withPkg((dir) => using(['dhpk-native-outside-skills-'], (outside) => {
  fs.rmSync(path.join(dir, 'skills'), { recursive: true, force: true });
  put(path.join(outside, 'hello-skill', 'SKILL.md'), fm('hello-skill'));
  fs.symlinkSync(outside, path.join(dir, 'skills'), 'dir');
  const result = candidate(dir);
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => /skills.*symlink|realpath.*inside/i.test(e)), result.errors.join('\n'));
})));

test('accepts a same-directory candidate whose package tree is entirely physical files', () => withPkg((dir) => {
  const result = candidate(dir);
  assert.deepStrictEqual(result.errors, []);
  assert.ok(result.ok);
}));

test('rejects a candidate containing a promoted-but-non-native skill, naming the extra skill', () => {
  const result = member(['tdd-workflow', 'dhpk-skill-quality-judge'], [tddSkill(), judgeSkill(['claude-core'])]);
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => /skill-judge/.test(e) && /not in the codex-native/i.test(e)), result.errors.join('\n'));
});

test('accepts an approved optional-lifecycle native exception alongside promoted native skills', () => {
  const php = sk('php-pro', 'dhpk-php-runtime-router', 'optional', ['claude-module', 'codex-native']);
  const result = member(['tdd-workflow', 'dhpk-php-runtime-router'], [tddSkill(), php]);
  assert.deepStrictEqual(result.errors, []);
  assert.ok(result.ok);
});

test('rejects a candidate missing a codex-native skill that the inventory expects', () => {
  const result = member(['tdd-workflow'], [tddSkill(), judgeSkill(NATIVE)]);
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => /skill-judge/.test(e) && /missing/i.test(e)), result.errors.join('\n'));
});

test('excludes a deprecated codex-native skill from the expected membership set', () => {
  const old = sk('old-skill', 'dhpk-old-skill', 'deprecated', NATIVE, {
    path: 'skills/old-skill',
    deprecation: { since: '2026-01-01', compatibilityWindowEnds: '2026-04-01', migrationNote: 'retired' },
  });
  const result = member(['tdd-workflow'], [tddSkill(), old]);
  assert.deepStrictEqual(result.errors, []);
  assert.ok(result.ok);
});

test('native structural verification returns stage-bound evidence instead of a lifecycle aggregate', () => withPkg((dir) => {
  // A native package must name its fingerprint recipe (remove-legacy-tree-fingerprints).
  seedProvenance(dir);
  const result = verifyNativePackage({ packageRoot: dir, inventory: hello, stage: 'structural', observedAt: OBSERVED_AT });
  assert.strictEqual(result.ok, true, result.error && result.error.message);
  assert.strictEqual(result.evidence.stage, 'structural');
  assert.strictEqual(result.evidence.verdict, 'PASS');
  assert.strictEqual(result.evidence.observedAt, OBSERVED_AT);
  assert.ok(!Object.prototype.hasOwnProperty.call(result, 'lifecycle'));
}));

test('verifyNativePackage checks per-skill tree-merkle-v1 hashes in fingerprints.json when present', () => withPkg((dir) => {
  seedProvenance(dir);
  const verify = (fingerprints) => {
    fs.writeFileSync(path.join(dir, 'fingerprints.json'), typeof fingerprints === 'string' ? fingerprints : JSON.stringify(fingerprints));
    return verifyNativePackage({ packageRoot: dir, inventory: hello, stage: 'structural' });
  };
  const expectedHash = fingerprintDir(path.join(dir, 'skills', 'hello-skill'), { algorithm: 'tree-merkle-v1' });
  const pass = verify({ 'hello-skill': expectedHash });
  assert.strictEqual(pass.ok, true, pass.errors.join('\n'));

  const drifted = verify({ 'hello-skill': '0'.repeat(64) });
  assert.strictEqual(drifted.ok, false);
  assert.strictEqual(drifted.structural.ok, false);
  assert.ok(drifted.errors.some((e) => /fingerprint drifted.*hello-skill/i.test(e)), drifted.errors.join('\n'));

  const missing = verify({});
  assert.strictEqual(missing.ok, false);
  assert.ok(missing.errors.some((e) => /missing fingerprint entry.*hello-skill/i.test(e)), missing.errors.join('\n'));

  const malformed = verify('{bad json');
  assert.strictEqual(malformed.ok, false);
  assert.ok(malformed.errors.some((e) => /fingerprints\.json is not valid JSON/i.test(e)), malformed.errors.join('\n'));
}));

// Consolidated from tests/codex-native-activation.test.js; helpers stay local.
{
  const mockEnv = codexStubEnv('exit 99');
  const probe = (options = {}) => probeCodexPluginState({ ...options, env: { ...mockEnv, ...options.env } });
  const reply = (result) => ({ spawn: () => result });
  const jsonReply = (payload) => reply({ status: 0, stdout: JSON.stringify(payload), stderr: '' });
  const empty = { installed: [], available: [] };
  function captureProbeTimeout(options = {}) {
    let timeout;
    const result = probe({
      spawn: (_cmd, _args, spawnOptions) => {
        timeout = spawnOptions.timeout;
        return { status: 0, stdout: JSON.stringify(empty), stderr: '' };
      },
      ...options,
    });
    return { result, timeout };
  }

  test('codex missing from PATH reports NOT_INSTALLED', () => {
    const spawn = () => {
      const error = new Error('spawn codex ENOENT');
      error.code = 'ENOENT';
      return { error, status: null, pid: undefined };
    };
    assert.strictEqual(probe({ spawn, env: { PATH: '' } }).status, 'NOT_INSTALLED');
  });

  test('enabled native plugin reports ENABLED with version', () => {
    const result = probe(jsonReply({ installed: [
      { pluginId: 'unrelated-plugin@marketplace', enabled: true, version: '9.9.9' },
      { pluginId: 'dhpk@dhpk', enabled: true, version: '0.57.0' },
    ], available: [] }));
    assert.strictEqual(result.status, 'ENABLED');
    assert.strictEqual(result.pluginId, 'dhpk@dhpk');
    assert.strictEqual(result.version, '0.57.0');
  });

  const statusCases = [
    ['disabled native plugin reports DISABLED', jsonReply({ installed: [{ pluginId: CODEX_NATIVE_PLUGIN_ID, enabled: false }], available: [] }), 'DISABLED'],
    ['no matching plugin entry reports AVAILABLE', jsonReply(empty), 'AVAILABLE'],
    ['non-zero exit reports UNAVAILABLE', reply({ status: 1, stdout: '', stderr: 'boom' }), 'UNAVAILABLE'],
    ['timeout reports UNAVAILABLE', reply({
      status: null,
      stdout: '',
      stderr: '',
      error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      pid: 4242,
    }), 'UNAVAILABLE'],
  ];
  for (const [name, options, status] of statusCases) test(name, () => assert.strictEqual(probe(options).status, status));

  const timeoutCases = [
    ['live probe waits 30 seconds by default so remote marketplace queries can finish', { env: {} }, 30000],
    ['DHPK_CODEX_PROBE_TIMEOUT_MS overrides the default live-probe budget', { env: { DHPK_CODEX_PROBE_TIMEOUT_MS: '45000' } }, 45000],
    ['DHPK_CODEX_PROBE_TIMEOUT_SECONDS is accepted when the millisecond override is unset', { env: { DHPK_CODEX_PROBE_TIMEOUT_SECONDS: '12' } }, 12000],
    ['an explicit timeoutMs option outranks the environment override', { env: { DHPK_CODEX_PROBE_TIMEOUT_MS: '45000' }, timeoutMs: 1200 }, 1200],
    ['invalid probe timeout environment values keep the 30 second default', { env: { DHPK_CODEX_PROBE_TIMEOUT_MS: 'nope', DHPK_CODEX_PROBE_TIMEOUT_SECONDS: '0' } }, 30000],
  ];
  for (const [name, options, expected] of timeoutCases) {
    test(name, () => {
      const { result, timeout } = captureProbeTimeout(options);
      assert.strictEqual(result.status, 'AVAILABLE');
      assert.strictEqual(timeout, expected);
    });
  }

  const unavailableCases = [
    ['non-JSON stdout reports UNAVAILABLE', reply({ status: 0, stdout: 'not json', stderr: '' })],
    ['missing installed array reports UNAVAILABLE', jsonReply({ available: [] })],
    ['non-boolean enabled field reports UNAVAILABLE', jsonReply({ installed: [{ pluginId: CODEX_NATIVE_PLUGIN_ID, enabled: 'yes' }], available: [] })],
  ];
  for (const [name, options] of unavailableCases) test(name, () => assert.strictEqual(probe(options).status, 'UNAVAILABLE'));

  function codexStubEnv(script) {
    const bin = tmp('dhpk-codex-activation-stub-');
    process.on('exit', () => rm(bin));
    fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH || ''}` };
  }

  test('a real codex exit 124 stays UNAVAILABLE with the inner exit code, timeout flag, and stderr tail', () => {
    const result = probe({ env: codexStubEnv('echo "codex plugin list deadline" >&2\nexit 124') });
    assert.strictEqual(result.status, 'UNAVAILABLE');
    assert.strictEqual(result.probe.exitCode, 124);
    assert.strictEqual(result.probe.timedOut, true);
    assert.ok(Number.isInteger(result.probe.durationMs));
    assert.match(result.probe.stderrTail, /codex plugin list deadline/);
  });

  test('a real hung codex is killed at the probe timeout with partial stderr kept', () => {
    const result = probe({ env: codexStubEnv('echo "listing marketplaces" >&2\nsleep 30'), timeoutMs: 300 });
    assert.strictEqual(result.status, 'UNAVAILABLE');
    assert.strictEqual(result.probe.timedOut, true);
    assert.strictEqual(result.probe.exitCode, null);
    assert.strictEqual(result.probe.signal, 'SIGKILL');
    assert.ok(result.probe.durationMs >= 250 && result.probe.durationMs < 10000, String(result.probe.durationMs));
    assert.match(result.probe.stderrTail, /listing marketplaces/);
  });

  test('normalizeActivationOverride accepts auto/enabled/inactive and rejects anything else', () => {
    for (const value of ['auto', 'enabled', 'inactive']) assert.strictEqual(normalizeActivationOverride(value), value);
    assert.throws(() => normalizeActivationOverride('bogus'), /native-activation/);
  });
}

// Consolidated from tests/codex-native-experimental-gate.test.js.
test('the marketplace-target wrapper plugin.json now passes native-candidate structural validation (./skills/, no parent-relative escape)', () => {
  const manifest = loadRoot('plugins', 'dhpk', '.codex-plugin', 'plugin.json');
  const result = candidate(path.join(ROOT, 'plugins', 'dhpk'), manifest.skills);
  assert.deepStrictEqual(result.errors, []);
  assert.ok(result.ok);
});

test('the tracked package contains exactly the public catalog and no Host-only entry', () => {
  const inventory = loadRoot('manifests', 'distribution-inventory.json');
  const selection = loadRoot('manifests', 'marketplace-selection.json');
  const publicationView = compileMarketplacePublicationView({ inventory, selection });
  const packageRoot = path.join(ROOT, 'plugins', 'dhpk');
  const candidateSkillNames = fs.readdirSync(path.join(packageRoot, 'skills'));
  const provenance = readJson(packageRoot, 'provenance.json');
  const expectedPublicIds = publicationView.publicEntries.map((entry) => entry.id).sort();
  const expectedNames = publicationView.publicEntries.map((entry) => entry.name || entry.id).sort();
  const result = validateNativeMembership({ candidateSkillNames, inventory, publicationView });

  assert.deepStrictEqual(publicationView.errors, []);
  assert.strictEqual(expectedPublicIds.length, 17);
  assert.deepStrictEqual(result.errors, []);
  assert.ok(result.ok);
  assert.deepStrictEqual(candidateSkillNames.sort(), expectedNames);
  assert.deepStrictEqual(provenance.selectedSkillIds, expectedPublicIds);
  assert.deepStrictEqual(provenance.marketplacePublication.publicEntryIds, expectedPublicIds);
  assert.deepStrictEqual(provenance.marketplacePublication.hostOnlyIds, []);
  assert.strictEqual(provenance.marketplacePublication.selectionDigest, publicationView.selectionDigest);
});

// Consolidated from tests/codex-plugin-manifest.test.js.
{
  const claudePlugin = loadRoot('.claude-plugin', 'plugin.json');
  const wrapperDir = path.join(ROOT, 'plugins', 'dhpk');
  const wrapperManifest = readJson(wrapperDir, '.codex-plugin', 'plugin.json');
  const marketplace = loadRoot('.agents', 'plugins', 'marketplace.json');

  test('the repo root is not a Codex plugin root', () => {
    assert.ok(!exists(ROOT, '.codex-plugin'), 'root .codex-plugin must stay retired');
  });

  test('plugins/dhpk .codex-plugin/plugin.json has a semver version matching .claude-plugin/plugin.json', () => {
    assert.match(wrapperManifest.version, /^\d+\.\d+\.\d+$/, `version='${wrapperManifest.version}'`);
    assert.strictEqual(wrapperManifest.version, claudePlugin.version);
  });

  test('plugins/dhpk skills path resolves to the package skills directory', () => {
    const result = candidate(wrapperDir, wrapperManifest.skills);
    assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
    assert.ok(result.ok);
    assert.strictEqual(wrapperManifest.skills, './skills/');
  });

  test('marketplace.json plugin entry names the wrapper and carries no version key', () => {
    const entry = marketplace.plugins && marketplace.plugins[0];
    assert.ok(entry, 'marketplace.json has no plugins[0]');
    assert.strictEqual(entry.name, wrapperManifest.name);
    assert.ok(!('version' in entry), 'Codex marketplace entry must not carry a version key');
  });

  test('marketplace.json source.path resolves exactly to the Portable Core package', () => {
    // ADR-0045: Codex installs dist/plugin; plugins/dhpk stays only for the directory submission until retirement.
    const portableCore = path.join(ROOT, 'dist', 'plugin');
    const sourcePath = fs.realpathSync(path.join(ROOT, marketplace.plugins[0].source.path.replace(/^\.\//, '')));
    assert.strictEqual(
      sourcePath,
      fs.realpathSync(portableCore),
      'source.path must resolve exactly to the Portable Core package at dist/plugin',
    );
    const codexManifest = JSON.parse(fs.readFileSync(path.join(portableCore, '.codex-plugin', 'plugin.json'), 'utf8'));
    assert.strictEqual(codexManifest.name, marketplace.plugins[0].name);
    assert.strictEqual(codexManifest.skills, './skills/');
  });
}

// Consolidated from tests/gen-codex-native-package.test.js.
// Coverage for scripts/ci/gen-codex-native-package.js and materializeNativePackage().
// Verifies the generated candidate is entirely physical files, scoped to the
// explicit codex-native inventory surface (not lifecycle=promoted), deterministic
// across two runs, and carries a per-skill source fingerprint plus provenance.
{
  const compile = (inventory, out, root = ROOT) => compileNativePackage({ inventory, root, outDir: out, version: '1.2.3', sourceCommit: 'abc123' });
  const materialize = (inventory, out, extra = {}) => materializeNativePackage({ inventory, root: ROOT, outDir: out, ...extra });
  const tddOnly = { skills: [tddSkill()] };
  const tddNative = { skills: [sk('tdd', 'tdd-workflow', 'promoted', ['codex-native'])] };

  test('native compiler plan preserves explicit selection, public identity, and generated output intent', () => using(['dhpk-native-compile-'], (out) => {
    const inventory = { skills: [tddSkill(), sk('not-native', 'dhpk-not-native', 'promoted', ['claude-core'])] };
    const projection = compile(inventory, out);
    const destinations = projection.plan.entries.map((entry) => entry.destination);
    assert.strictEqual(projection.plan.surface, 'codex-native');
    assert.deepStrictEqual(projection.selectedSkillIds, ['tdd']);
    assert.deepStrictEqual(projection.selectedSkillNames, ['tdd-workflow']);
    assert.deepStrictEqual(projection.provenance.routingProjection, projection.routingProjection);
    assert.strictEqual(projection.routingProjection.surface, 'codex-native');
    assert.ok(destinations.includes('skills/tdd-workflow/SKILL.md'));
    assert.ok(destinations.includes('.codex-plugin/plugin.json'));
    assert.ok(!destinations.some((destination) => destination.includes('dhpk-not-native')));
    assert.ok(Object.isFrozen(projection.plan));
  }));

  test('native compiler materializes non-invokable support without granting capability selection', () => using(['dhpk-native-runtime-support-'], (out) => {
    const inventory = {
      skills: [
        sk('tdd', 'tdd-workflow', 'promoted', ['codex-native']),
        sk('support', 'flow-guide', 'optional', ['codex-native'], { invokable: false }),
      ],
      internal_runtime_skills: { 'codex-native': ['support'] },
    };
    const projection = compile(inventory, out);
    assert.deepStrictEqual(projection.selectedSkillIds, ['tdd']);
    assert.deepStrictEqual(projection.materializedSkillIds, ['support', 'tdd']);
    assert.deepStrictEqual(projection.provenance.selectedSkillIds, ['tdd']);
    assert.deepStrictEqual(projection.provenance.runtimeSupportStableIds, ['support']);
    assert.ok(projection.plan.entries.some((entry) => entry.destination === 'skills/flow-guide/SKILL.md'));
    assert.ok(!projection.plan.selectedStableIds.includes('support'));
  }));

  test('generation without a marketplace manifest preserves legacy inventory-surface membership', () => using(['dhpk-native-legacy-source-', 'dhpk-native-byte-equivalence-'], (legacyRoot, out) => {
    const inventory = loadRoot('manifests', 'distribution-inventory.json');
    const tracked = path.join(ROOT, 'plugins', 'dhpk');
    const trackedManifest = readJson(tracked, '.codex-plugin', 'plugin.json');
    const trackedProvenance = readJson(tracked, 'provenance.json');
    fs.mkdirSync(path.join(legacyRoot, 'manifests'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), path.join(legacyRoot, 'manifests', 'distribution-inventory.json'));
    fs.cpSync(path.join(ROOT, 'skills'), path.join(legacyRoot, 'skills'), { recursive: true });
    materializeNativePackage({
      inventory,
      root: legacyRoot,
      outDir: out,
      name: trackedManifest.name,
      version: trackedManifest.version,
      sourceCommit: trackedProvenance.sourceCommit,
    });
    const inventoryById = new Map(inventory.skills.map((entry) => [entry.id, entry]));
    const surfaceIds = inventory.skills.filter((entry) => entry.lifecycle !== 'deprecated'
      && Array.isArray(entry.surfaces) && entry.surfaces.includes('codex-native')).map((entry) => entry.id);
    const expectedIds = [...new Set([...surfaceIds, ...inventory.internal_runtime_skills['codex-native']])];
    const expectedNames = expectedIds.map((id) => inventoryById.get(id).name || id).sort();
    assert.deepStrictEqual(
      fs.readdirSync(path.join(out, 'skills')).sort(),
      expectedNames,
      'a source fixture without marketplace-selection.json must keep the inventory-surface root set',
    );
  }));

  test('explicit Codex profile selection remains separate from the default catalog', () => using(['dhpk-native-profile-'], (out) => {
    const inventory = loadRoot('manifests', 'distribution-inventory.json');
    const profileSelection = minimalSelection(inventory);
    materialize(inventory, out, { name: 'dhpk', version: '1.0.0', sourceCommit: 'a'.repeat(40), profileSelection });
    const provenance = readJson(out, 'provenance.json');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(provenance, 'marketplacePublication'), false);
    assert.strictEqual(provenance.profileId, 'minimal');
  }));

  test('Codex native generation requires the named profile for its exact 17-skill Public Plugin package', () => using(['dhpk-native-missing-profile-'], (out) => {
    const inventory = loadRoot('manifests', 'distribution-inventory.json');
    const profiles = loadRoot('manifests', 'install-profiles.json');
    const expectedIds = [
      'change-verdict', 'code-trace', 'create-pr', 'diff-review', 'doc-maintain', 'failure-diagnose', 'flow-drive', 'flow-guide',
      'git-smart-commit', 'git-worktree', 'lesson-learn', 'precommit',
      'proposal-analyze', 'release-creator', 'repo-verify', 'tdd', 'ui-ux-verify',
    ].sort();
    const profile = profiles.profiles['codex-native'];
    assert.ok(profile, 'the native package selection must be an active named profile');
    assert.deepStrictEqual(profile.skillIds.slice().sort(), expectedIds);
    assert.throws(() => compile(inventory, out), /profile selection.*required|requires.*profile/i);
  }));

  const materializeReal = (inventory, packageRoot, profileSelection) => materialize(inventory, packageRoot, {
    name: 'dhpk', version: '1.2.3', sourceCommit: 'a'.repeat(40), profileSelection,
  });

  test('native verifier rejects installation IDs that differ from physical package membership', () => using(['dhpk-native-receipt-set-'], (packageRoot) => {
    const inventory = loadRoot('manifests', 'distribution-inventory.json');
    const profileSelection = resolveCodexNativeProfileSelection({ root: ROOT, inventory });
    materializeReal(inventory, packageRoot, profileSelection);
    const provenancePath = path.join(packageRoot, 'provenance.json');
    const provenance = readJson(provenancePath);
    provenance.installation.selectedStableIds = provenance.installation.selectedStableIds.slice(1);
    writeJson(provenancePath, provenance);

    const result = verifyNativePackage({ packageRoot, inventory, sourceRoot: ROOT, profileSelection, stage: 'structural' });
    assert.strictEqual(result.ok, false, 'nested installation identity must match actual package IDs');
    assert.ok(result.errors.some((error) => /installation.*(selected|membership|package)/i.test(error)), result.errors.join('\n'));
  }));

  test('exact legacy compat-v1 Codex receipt is recognized without rewriting historical identities', () => using(['dhpk-native-legacy-receipt-'], (packageRoot) => {
    const inventory = loadRoot('manifests', 'distribution-inventory.json');
    const profileSelection = resolveCodexNativeProfileSelection({ root: ROOT, inventory });
    materializeReal(inventory, packageRoot, profileSelection);
    const provenancePath = path.join(packageRoot, 'provenance.json');
    const provenance = readJson(provenancePath);
    provenance.installation = createInstallationReceiptIdentity({
      surface: 'codex-native',
      scope: 'project',
      sourceVersion: provenance.sourceVersion,
      inventoryDigest: provenance.inventoryDigest,
      profileId: 'compat-v1',
      selectedStableIds: profileSelection.selectedStableIds,
      ownedRoots: ['plugins/dhpk'],
    });
    const originalPlanId = provenance.installation.planId;
    const originalRollbackIdentity = provenance.installation.rollbackIdentity;
    provenance.profileId = 'compat-v1';
    provenance.installation.profileId = 'compat-v1';
    writeJson(provenancePath, provenance);

    const verify = () => verifyNativePackage({ packageRoot, inventory, sourceRoot: ROOT, profileSelection, stage: 'structural' });
    const result = verify();
    assert.strictEqual(result.ok, true, result.errors.join('\n'));
    const accepted = readJson(provenancePath);
    assert.strictEqual(accepted.installation.planId, originalPlanId);
    assert.strictEqual(accepted.installation.rollbackIdentity, originalRollbackIdentity);

    const rejectMutation = (mutate, expectedMessage) => {
      const mutated = JSON.parse(JSON.stringify(accepted));
      mutate(mutated);
      writeJson(provenancePath, mutated);
      const rejected = verify();
      assert.strictEqual(rejected.ok, false, `invalid legacy identity must fail: ${expectedMessage}`);
      assert.ok(rejected.errors.some((error) => expectedMessage.test(error)), rejected.errors.join('\n'));
    };
    rejectMutation((c) => { c.installation.selectedStableIds.pop(); }, /selectedStableIds|exact Codex native package selection/);
    rejectMutation((c) => { c.installation.ownership.owner = 'plugins/other'; }, /installation owner/);
    rejectMutation((c) => { c.installation.scope = 'user'; }, /scope/);
    rejectMutation((c) => { c.installation.ownership.roots = ['plugins/other']; }, /ownership roots/);
  }));

  test('native materialization preserves executable source modes through the artifact store', () => using(['dhpk-native-mode-source-', 'dhpk-native-mode-output-'], (root, out) => {
    const skill = path.join(root, 'skills', 'dhpk-mode-skill');
    const executable = path.join(skill, 'bin', 'run.sh');
    put(path.join(skill, 'SKILL.md'), fm('dhpk-mode-skill'));
    put(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(executable, 0o755);
    materializeNativePackage({
      inventory: { skills: [{ id: 'mode', name: 'dhpk-mode-skill', path: 'skills/dhpk-mode-skill', surfaces: ['codex-native'] }] },
      root,
      outDir: out,
    });
    assert.strictEqual(fs.statSync(path.join(out, 'skills', 'dhpk-mode-skill', 'bin', 'run.sh')).mode & 0o777, 0o755);
  }));

  test('materialized candidate contains only the explicit codex-native surface, as real files — not every promoted skill', () => using(['dhpk-native-materialize-'], (out) => {
    const inventory = {
      skills: [tddSkill(), judgeSkill(['claude-core']), sk('vue-2-notes', 'vue-2-notes', 'optional', ['claude-module'])],
    };
    const result = materialize(inventory, out);
    assert.deepStrictEqual(result.skillIds, ['tdd']);
    assert.ok(exists(out, 'skills', 'tdd-workflow', 'SKILL.md'));
    // skill-judge is promoted but NOT codex-native — must be excluded.
    assert.ok(!exists(out, 'skills', 'dhpk-skill-quality-judge'));
    assert.ok(!exists(out, 'skills', 'vue-2-notes'));
    const validation = candidate(out, result.manifestSkillsField);
    assert.deepStrictEqual(validation.errors, []);
  }));

  test('an approved optional-lifecycle native exception is included alongside promoted native skills', () => using(['dhpk-native-optional-exception-'], (out) => {
    const inventory = { skills: [tddSkill(), sk('php', 'php', 'optional', ['claude-module', 'codex-native'])] };
    assert.deepStrictEqual(materialize(inventory, out).skillIds, ['php', 'tdd']);
  }));

  test('materialized native packages use public names for directories, frontmatter, fingerprints, and provenance while retaining stable IDs', () => using(['dhpk-native-public-name-'], (out) => {
    const result = materialize(tddOnly, out, { version: '1.2.3', sourceCommit: 'abc123' });
    const publicDir = path.join(out, 'skills', 'tdd-workflow');
    assert.deepStrictEqual(result.skillIds, ['tdd']);
    assert.deepStrictEqual(result.skillNames, ['tdd-workflow']);
    assert.ok(exists(publicDir, 'SKILL.md'));
    assert.ok(!exists(out, 'skills', 'tdd'), 'stable IDs must not become native directory names');
    assert.match(fs.readFileSync(path.join(publicDir, 'SKILL.md'), 'utf8'), /^name:\s*tdd-workflow/m);
    assert.deepStrictEqual(Object.keys(result.fingerprints), ['tdd-workflow']);
    assert.deepStrictEqual(result.provenance.selectedSkillIds, ['tdd']);
    assert.deepStrictEqual(result.provenance.selectedSkillNames, ['tdd-workflow']);
  }));

  test('native materialization rejects a skill whose frontmatter name differs from its public directory name', () => using(['dhpk-native-frontmatter-mismatch-root-', 'dhpk-native-frontmatter-mismatch-out-'], (root, out) => {
    put(path.join(root, 'skills', 'dhpk-example-skill', 'SKILL.md'), fm('legacy-example'));
    const inventory = { skills: [sk('example-skill', 'dhpk-example-skill', 'promoted', ['codex-native'])] };
    assert.throws(
      () => materializeNativePackage({ inventory, root, outDir: out }),
      /frontmatter.*dhpk-example-skill|public name.*dhpk-example-skill/i,
    );
  }));

  test('regenerating into an existing outDir removes a skill directory dropped from the codex-native surface', () => using(['dhpk-native-regenerate-drop-'], (out) => {
    materialize({ skills: [tddSkill(), sk('yii1', 'yii1', 'optional', ['claude-module', 'codex-native'])] }, out);
    assert.ok(exists(out, 'skills', 'yii1'));

    // yii1 is de-listed from codex-native between releases.
    const result = materialize(tddOnly, out);

    assert.deepStrictEqual(result.skillIds, ['tdd']);
    assert.ok(exists(out, 'skills', 'tdd-workflow'), 'tdd must remain');
    assert.ok(!exists(out, 'skills', 'yii1'), 'stale yii1 directory must be removed on regeneration');
    assert.deepStrictEqual(Object.keys(result.fingerprints), ['tdd-workflow']);
  }));

  test('rematerializing a selected skill removes files deleted from its canonical source', () => using(['dhpk-native-regenerate-file-root-', 'dhpk-native-regenerate-file-out-'], (root, out) => {
    const inventory = { skills: [sk('example', 'dhpk-example-skill', 'promoted', ['codex-native'])] };
    const source = path.join(root, 'skills', 'dhpk-example-skill');
    put(path.join(source, 'SKILL.md'), fm('dhpk-example-skill'));
    put(path.join(source, 'retired.md'), 'remove me\n');
    materializeNativePackage({ inventory, root, outDir: out });
    assert.ok(exists(out, 'skills', 'dhpk-example-skill', 'retired.md'));

    fs.rmSync(path.join(source, 'retired.md'));
    const result = materializeNativePackage({ inventory, root, outDir: out });
    assert.ok(!exists(out, 'skills', 'dhpk-example-skill', 'retired.md'),
      'a deleted canonical file must not survive in the selected destination');
    assert.deepStrictEqual(result.skillNames, ['dhpk-example-skill']);
    assert.ok(exists(out, 'provenance.json'));
  }));

  test('materialization rejects a symlinked output root instead of writing through it', () => using(['dhpk-native-symlink-root-'], (parent) => {
    const actual = path.join(parent, 'actual');
    fs.mkdirSync(actual);
    fs.symlinkSync(actual, path.join(parent, 'linked'), 'dir');
    assert.throws(() => materialize(tddNative, path.join(parent, 'linked')), /symlinked output root/i);
    assert.deepStrictEqual(fs.readdirSync(actual), []);
  }));

  test('materialization rejects a symlinked output ancestor before it can write outside the lexical root', () => using(['dhpk-native-symlink-ancestor-'], (parent) => {
    const external = path.join(parent, 'external');
    fs.mkdirSync(external);
    fs.symlinkSync(external, path.join(parent, 'plugins'), 'dir');
    assert.throws(() => materialize(tddNative, path.join(parent, 'plugins', 'dhpk')), /symlinked output root|symlinked output ancestor/i);
    assert.deepStrictEqual(fs.readdirSync(external), []);
  }));

  test('generation is deterministic: two materializations of the same inventory produce identical fingerprints and provenance', () => using(['dhpk-native-a-', 'dhpk-native-b-'], (outA, outB) => {
    const options = { version: '1.2.3', sourceCommit: 'abc123' };
    const a = materialize(tddOnly, outA, options);
    const b = materialize(tddOnly, outB, options);
    assert.deepStrictEqual(a.fingerprints, b.fingerprints);
    assert.deepStrictEqual(a.provenance, b.provenance);
    assert.strictEqual(fingerprintDir(path.join(outA, 'skills', 'tdd-workflow')), fingerprintDir(path.join(outB, 'skills', 'tdd-workflow')));
  }));

  test('fingerprint traversal rejects excessive directory depth before unbounded recursion', () => using(['dhpk-native-fingerprint-depth-'], (root) => {
    const deepest = path.join(root, 'level-0', 'level-1', 'level-2', 'level-3');
    put(path.join(deepest, 'SKILL.md'), 'bounded\n');
    assert.throws(() => fingerprintDir(root, { maxDepth: 2 }), /maximum directory depth/i);
    assert.throws(() => fingerprintDir(root, { maxBytes: 1 }), /byte budget/i);
  }));

  test('native projection uses one byte budget across all selected skills', () => using(['dhpk-native-aggregate-budget-', 'dhpk-native-aggregate-budget-out-'], (root, out) => {
    const names = ['dhpk-one', 'dhpk-two'];
    for (const name of names) put(path.join(root, 'skills', name, 'SKILL.md'), `${fm(name)}${'x'.repeat(180)}\n`);
    const inventory = { skills: names.map((name) => ({ id: name.slice(5), name, path: `skills/${name}`, surfaces: ['codex-native'] })) };
    assert.throws(
      () => compileNativePackage({ inventory, root, outDir: out, traversalOptions: { maxBytes: 700 } }),
      /byte budget/i,
    );
  }));

  test('native fingerprinting rejects symlink entries before following external targets', () => using(['dhpk-native-fingerprint-symlink-', 'dhpk-native-fingerprint-outside-'], (root, outside) => {
    fs.writeFileSync(path.join(outside, 'secret.md'), 'outside\n');
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'secret.md'));
    assert.throws(() => fingerprintDir(root), /symlink/i);
  }));

  test('native verifier rejects symlinked package roots and ancestors before reading the package', () => using(
    ['dhpk-native-verify-root-', 'dhpk-native-verify-parent-', 'dhpk-native-verify-link-'],
    (realParent, parentDir, linkDir) => {
      const packageRoot = path.join(realParent, 'package');
      fs.mkdirSync(packageRoot);
      const linkParent = path.join(parentDir, 'linked-parent');
      const rootLink = path.join(linkDir, 'root-link');
      fs.symlinkSync(realParent, linkParent, 'dir');
      fs.symlinkSync(packageRoot, rootLink, 'dir');
      for (const candidateRoot of [path.join(linkParent, 'package'), rootLink]) {
        const result = verifyNativePackage({ packageRoot: candidateRoot });
        assert.strictEqual(result.ok, false);
        assert.match(result.errors.join('\n'), /symlinked native package root ancestor|physical native package root/i);
      }
    },
  ));

  test('CLI generates the canonical Codex owner catalog with zero symlinks and provenance', () => using(['dhpk-native-cli-'], (out) => {
    const res = spawnSync('node', [path.join(ROOT, 'scripts', 'ci', 'gen-codex-native-package.js'), out], { encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);

    function findSymlinks(dir) {
      return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const fp = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) return [fp];
        return entry.isDirectory() ? findSymlinks(fp) : [];
      });
    }
    assert.deepStrictEqual(findSymlinks(out), []);
    assert.strictEqual(readJson(out, '.codex-plugin', 'plugin.json').skills, './skills/');

    const provenance = readJson(out, 'provenance.json');
    const inventory = loadRoot('manifests', 'distribution-inventory.json');
    const selection = loadRoot('manifests', 'marketplace-selection.json');
    const inventoryById = new Map(inventory.skills.map((entry) => [entry.id, entry]));
    const commonIds = commonIdsOf(selection);
    assert.deepStrictEqual(provenance.runtimeSupportStableIds, []);
    for (const id of ['agy-fast-worker', 'cli-dispatch-context', 'cli-transport', 'codex-bridge']) {
      assert.ok(!provenance.materializedSkillIds.includes(id), id);
    }
    const flowDrive = path.join(out, 'skills', 'flow-drive');
    assert.deepStrictEqual(fs.readdirSync(flowDrive).sort(), ['SKILL.md', 'agents', 'references']);
    assert.deepStrictEqual(fs.readdirSync(path.join(flowDrive, 'agents')), ['openai.yaml']);
    const references = fs.readdirSync(path.join(flowDrive, 'references')).sort();
    assert.ok(references.includes('migration.md'), 'Flow Drive retains its migration guide');
    const declaredChildren = selection.skills
      .filter((entry) => entry.owner === 'flow-drive' && entry.selection === 'common' && entry.kind !== 'entry')
      .map((entry) => inventoryById.get(entry.id).name)
      .sort();
    assert.deepStrictEqual(
      references.filter((name) => name !== 'migration.md').sort(),
      declaredChildren,
      'Flow Drive references may contain its declared curated children only',
    );
    assert.ok(!exists(flowDrive, 'scripts'), 'Flow Drive runtime scripts remain retired');
    assert.deepStrictEqual(provenance.marketplacePublication.publicEntryIds, commonIds);
    assert.deepStrictEqual(provenance.marketplacePublication.hostOnlyIds, []);
    assert.deepStrictEqual(provenance.selectedSkillIds, commonIds);
    assert.deepStrictEqual(
      fs.readdirSync(path.join(out, 'skills')).sort(),
      provenance.materializedSkillNames,
      'native directory names must equal sorted public names from materialized provenance',
    );
    assert.ok(provenance.sourceCommit && provenance.sourceCommit !== 'unknown');
    assert.ok(provenance.inventoryDigest);
    assert.ok(provenance.generatorVersion);
  }));
}

// Consolidated from tests/verify-codex-native-package.test.js.
// Coverage for scripts/ci/verify-codex-native-package.js — the deterministic
// generation gate and Phase 4 consumer-stage adapter: a fresh regeneration must match the tracked
// plugins/dhpk/ artifact's fingerprints, membership, manifest skills field,
// inventory digest, and generator version.
{
  const CLI = path.join(ROOT, 'scripts', 'ci', 'verify-codex-native-package.js');
  const pkgOf = (root) => path.join(root, 'plugins', 'dhpk');
  const cli = (root) => spawnSync('node', [CLI, '--repo-root', root], { encoding: 'utf8' });

  function withRepo(fn) {
    return using(['dhpk-native-drift-repo-'], (root) => {
      put(path.join(root, 'skills', 'tdd-workflow', 'SKILL.md'), fm('tdd-workflow'));
      const inventory = { skills: [tddSkill()] };
      put(path.join(root, 'manifests', 'distribution-inventory.json'), JSON.stringify(inventory));
      put(path.join(root, 'manifests', 'install-profiles.json'), JSON.stringify({ profiles: { 'codex-native': { skillIds: ['tdd'], modules: [] } } }));
      put(path.join(root, 'manifests', 'module-catalog.json'), JSON.stringify({ modules: [] }));
      return fn(root, inventory);
    });
  }
  const generate = (root, inventory, withProfile = true) => materializeNativePackage({
    inventory,
    root,
    outDir: pkgOf(root),
    name: 'dhpk',
    version: '1.0.0',
    sourceCommit: 'a'.repeat(40),
    ...(withProfile ? { profileSelection: resolveCodexNativeProfileSelection({ root, inventory }) } : {}),
  });

  test('passes when the tracked package matches a fresh generation from the same sources', () => withRepo((root, inventory) => {
    generate(root, inventory);
    const res = cli(root);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  }));

  test('fails and names the extra skill when the tracked package has drifted membership', () => withRepo((root, inventory) => {
    generate(root, inventory);
    // Simulate drift: inventory gains a new codex-native skill after the tracked package was generated.
    put(path.join(root, 'skills', 'extra-skill', 'SKILL.md'), fm('extra-skill'));
    const driftedInventory = {
      skills: [...inventory.skills, { id: 'extra-skill', path: 'skills/extra-skill', lifecycle: 'promoted', surfaces: NATIVE }],
    };
    fs.writeFileSync(path.join(root, 'manifests', 'distribution-inventory.json'), JSON.stringify(driftedInventory));

    const res = cli(root);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /membership drifted|missing skill from native candidate/);
    assert.match(res.stderr, /extra-skill/);
  }));

  test('fails when a canonical skill file changes content after the tracked package was generated', () => withRepo((root, inventory) => {
    generate(root, inventory);
    fs.writeFileSync(path.join(root, 'skills', 'tdd-workflow', 'SKILL.md'), `${fm('tdd-workflow')}changed content\n`);

    const res = cli(root);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /fingerprint drifted/);
  }));

  test('fails closed when the native provenance routing projection omits entries', () => withRepo((root, inventory) => {
    generate(root, inventory);
    const provenancePath = path.join(pkgOf(root), 'provenance.json');
    const provenance = readJson(provenancePath);
    delete provenance.routingProjection.entries;
    writeJson(provenancePath, provenance);

    const result = verifyNativePackage({ packageRoot: pkgOf(root), inventory, stage: 'structural' });

    assert.strictEqual(result.ok, false);
    assert.ok(result.routingParity.diagnostics.some((diagnostic) => /entries array/.test(diagnostic)));
  }));

  test('fails and identifies tracked frontmatter whose name differs from its public directory', () => withRepo((root, inventory) => {
    generate(root, inventory);
    fs.writeFileSync(path.join(pkgOf(root), 'skills', 'tdd-workflow', 'SKILL.md'), fm('tdd'));

    const res = cli(root);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /frontmatter.*tdd-workflow|public name.*tdd-workflow/i);
  }));

  test('default Codex generation publishes the canonical owner catalog and verifies against its source root', () => using(['dhpk-native-catalog-real-'], (packageRoot) => {
    const inventory = loadRoot('manifests', 'distribution-inventory.json');
    const selection = loadRoot('manifests', 'marketplace-selection.json');
    const priorReceipt = loadRoot('plugins', 'dhpk', 'provenance.json');
    const inventoryById = new Map(inventory.skills.map((entry) => [entry.id, entry]));
    const commonIds = commonIdsOf(selection);

    const profileSelection = resolveCodexNativeProfileSelection({ root: ROOT, inventory });
    const generated = materializeNativePackage({
      inventory,
      root: ROOT,
      outDir: packageRoot,
      name: 'dhpk',
      version: '1.0.0',
      sourceCommit: priorReceipt.sourceCommit,
      profileSelection,
    });
    const verified = verifyNativePackage({ packageRoot, inventory, sourceRoot: ROOT, profileSelection, stage: 'structural' });
    const provenance = readJson(packageRoot, 'provenance.json');
    const actualNames = fs.readdirSync(path.join(packageRoot, 'skills')).filter((name) => exists(packageRoot, 'skills', name, 'SKILL.md')).sort();

    assert.ok(verified.ok, verified.errors.join('\n'));
    assert.strictEqual(commonIds.length, 17);
    assert.deepStrictEqual(actualNames, commonIds.map((id) => inventoryById.get(id).name).sort());
    assert.deepStrictEqual(generated.skillIds, commonIds);
    assert.deepStrictEqual(provenance.marketplacePublication.publicEntryIds, commonIds);
    assert.deepStrictEqual(provenance.marketplacePublication.hostOnlyIds, []);
    assert.deepStrictEqual(provenance.selectedSkillIds, commonIds);
    assert.strictEqual(provenance.profileId, 'codex-native');
    assert.deepStrictEqual(provenance.selectedStableIds.slice().sort(), commonIds);
    assert.deepStrictEqual(provenance.installation.selectedStableIds.slice().sort(), commonIds);
  }));

  test('explicit Codex profile selection stays separate from the default catalog', () => using(['dhpk-native-profile-real-'], (packageRoot) => {
    const inventory = loadRoot('manifests', 'distribution-inventory.json');
    const profileSelection = minimalSelection(inventory);
    materializeNativePackage({ inventory, root: ROOT, outDir: packageRoot, name: 'dhpk', version: '1.0.0', sourceCommit: 'a'.repeat(40), profileSelection });
    const verified = verifyNativePackage({ packageRoot, inventory, sourceRoot: ROOT, profileSelection, stage: 'structural' });
    const provenance = readJson(packageRoot, 'provenance.json');
    assert.ok(verified.ok, verified.errors.join('\n'));
    assert.strictEqual(Object.prototype.hasOwnProperty.call(provenance, 'marketplacePublication'), false);
    assert.strictEqual(provenance.profileId, 'minimal');
  }));

  test('consumer-runtime verification preserves NOT_CONFIGURED without upgrading structural evidence', () => withRepo((root, inventory) => {
    generate(root, inventory, false);
    const result = verifyNativePackage({
      packageRoot: pkgOf(root),
      inventory,
      stage: 'consumer-runtime',
      observedAt: OBSERVED_AT,
      consumerAdapter: {
        identity: { id: 'codex-cli', version: 'not-installed' },
        verify: () => ({ verdict: 'NOT_CONFIGURED', diagnostics: ['codex CLI is not configured'] }),
      },
    });
    assert.strictEqual(result.ok, true, result.error && result.error.message);
    assert.strictEqual(result.evidence.stage, 'consumer-runtime');
    assert.strictEqual(result.evidence.verdict, 'NOT_CONFIGURED');
    assert.deepStrictEqual(result.evidence.diagnostics, ['codex CLI is not configured']);
  }));

  test('consumer-runtime verification stays NOT_CONFIGURED when no consumer adapter is supplied', () => withRepo((root, inventory) => {
    generate(root, inventory, false);
    const result = verifyNativePackage({ packageRoot: pkgOf(root), inventory, stage: 'consumer-runtime', observedAt: OBSERVED_AT });
    assert.strictEqual(result.ok, true, result.error && result.error.message);
    assert.strictEqual(result.evidence.stage, 'consumer-runtime');
    assert.strictEqual(result.evidence.verdict, 'NOT_CONFIGURED');
    assert.strictEqual(result.evidence.observedAt, OBSERVED_AT);
    assert.ok(result.evidence.claims.includes('Codex native consumer configuration'));
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'lifecycle'));
  }));
}

run('codex-native-package-validate');
