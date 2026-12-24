'use strict';

// CLI-level coverage for scripts/release/consumer-gate.js. Stubs the `claude`
// and `codex` binaries (same pattern as tests/release-runner.test.js) so
// this suite NEVER touches the real global Claude plugin cache or a real
// Codex install — consumer-gate.js is only ever run for real inside the
// tag-triggered release.yml job, on an ephemeral, clean CI runner.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'release', 'consumer-gate.js');
const {
  discoverCodexSurface,
  discoverCodexSurfaces,
  fingerprintDir,
  fingerprintPath,
  fingerprintProjectSkill,
  readConsumerEvidenceFileBounded,
  redactEvidence,
} = require(CLI);
const { inspectCodexDiscovery } = require('../scripts/lib/host-observation');
const { normalizeConsumerEvidence } = require('../scripts/lib/release-evidence');

function mkBinStub(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), body, { mode: 0o755 });
}

function withConsumerGateBin(fn) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-gate-bin-'));
  try {
    return fn(bin);
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

// PATH containing real node/bash but deliberately excluding wherever the
// real `claude` CLI lives, so "claude absent" is genuinely absent rather
// than relying on ordering against the host's real PATH.
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');

// The installation checks compare the installed version with the target; use the real
// repo's own current version so these tests don't depend on a fixture tree.
const REAL_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;

function runCli(env, extraArgs = []) {
  return runCliAtRoot(ROOT, env, extraArgs);
}

function runCliAtRoot(root, env = {}, extraArgs = []) {
  return spawnSync('node', [CLI, '--version', REAL_VERSION, '--repo-root', root, ...extraArgs], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function runRequirements(requirements, env = {}, extraArgs = []) {
  return runRequirementsAtRoot(ROOT, requirements, env, extraArgs);
}

function runRequirementsAtRoot(root, requirements, env = {}, extraArgs = []) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-requirements-'));
  const file = path.join(directory, 'requirements.json');
  try {
    fs.writeFileSync(file, JSON.stringify(requirements));
    return runCliAtRoot(root, env, ['--requirements', file, ...extraArgs]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function makeConfiguredScopeRoot(markerPaths = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-scope-'));
  for (const relative of markerPaths) {
    const source = path.join(ROOT, relative);
    const destination = path.join(root, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
  }
  return root;
}

// A root whose Codex native smoke test passes, with a stub `codex` on PATH: an
// installation PASS without a live Codex binary.
function withCodexNativeRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-codex-native-gate-fixture-'));
  try {
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'tests', 'codex-native-install-smoke.test.js'),
      "console.log('controlled Codex native installation fixture');\n",
    );
    return withConsumerGateBin((bin) => {
      mkBinStub(bin, 'codex', `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(path.join(bin, 'codex-argv.log'))}
if [ "$1" = "--version" ]; then echo 'codex-cli fixture'; fi
exit 0
`);
      return fn(root, bin);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// One codex-native requirements check against that root. `calls` collects the
// arguments that the stub `codex` received.
function runCodexRequirements(check, env = {}, calls = []) {
  return withCodexNativeRoot((root, bin) => {
    const result = runRequirementsAtRoot(root, {
      schema: 'dhpk.consumer-requirements.v1',
      selectedSurfaces: ['codex-native'],
      checks: [{ surface: 'codex-native', host: 'codex', ...check }],
    }, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}`, ...env });
    calls.push(...fs.readFileSync(path.join(bin, 'codex-argv.log'), 'utf8').trim().split('\n'));
    return result;
  });
}

function recordingClaudeScript(logFile, {
  listVersion = REAL_VERSION,
  installExit = 0,
  uninstallExit = 0,
  marketplaceRemoveExit = 0,
} = {}) {
  return `#!/bin/sh
LOG=${JSON.stringify(logFile)}
printf '%s\\n' "$*" >> "$LOG"
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace add" ]; then exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace remove" ] || [ "$1 $2 $3" = "plugin marketplace rm" ]; then
  if [ ! -d "$PWD" ]; then echo 'MARKETPLACE_REMOVE_CWD_MISSING' >> "$LOG"; exit 1; fi
  printf 'MARKETPLACE_REMOVE_CWD=%s\\n' "$PWD" >> "$LOG"
  exit ${marketplaceRemoveExit}
fi
if [ "$1 $2" = "plugin install" ]; then exit ${installExit}; fi
if [ "$1 $2" = "plugin uninstall" ] || [ "$1 $2" = "plugin remove" ]; then
  if [ ! -d "$PWD" ]; then echo 'UNINSTALL_CWD_MISSING' >> "$LOG"; exit 1; fi
  printf 'UNINSTALL_CWD=%s\\n' "$PWD" >> "$LOG"
  exit ${uninstallExit}
fi
if [ "$1 $2" = "plugin list" ]; then echo '[{"id":"dhpk@dhpk","version":"${listVersion}","scope":"project","installPath":"'"$PWD"'"}]'; exit 0; fi
exit 0
`;
}

function assertClaudeProjectTeardown(logText, stage) {
  assert.match(logText, /plugin uninstall dhpk@dhpk/, logText);
  assert.match(logText, /plugin marketplace remove dhpk/, logText);
  assert.match(logText, /--scope project/, logText);
  assert.ok(stage.commands.some((c) => /plugin uninstall/.test(c.cmd)), JSON.stringify(stage.commands));
  assert.ok(stage.commands.some((c) => /marketplace remove/.test(c.cmd)), JSON.stringify(stage.commands));
  const uninstallCwd = /UNINSTALL_CWD=(.+)/.exec(logText);
  assert.ok(uninstallCwd, logText);
  assert.ok(!fs.existsSync(uninstallCwd[1].trim()), `temp project still exists: ${uninstallCwd[1]}`);
  assert.doesNotMatch(logText, /UNINSTALL_CWD_MISSING|MARKETPLACE_REMOVE_CWD_MISSING/);
}

test('keeps Claude and native Codex UNAVAILABLE when their CLIs are absent', () => {
  const env = { PATH: NODE_BASH_ONLY_PATH };
  const claudeStage = JSON.parse(runCli(env, ['--surface', 'claude-core']).stdout);
  assert.strictEqual(claudeStage.verdict, 'BLOCKED', JSON.stringify(claudeStage));
  assert.strictEqual(claudeStage.acceptance.verdict, 'BLOCKED');
  assert.strictEqual(claudeStage.surfaceResults[0].surface, 'claude');
  assert.strictEqual(claudeStage.surfaceResults[0].status, 'UNAVAILABLE');
  assert.ok(claudeStage.failureReasons.some((reason) => /claude/i.test(reason)));

  const nativeStage = JSON.parse(runCli(env, ['--surface', 'codex-native']).stdout);
  assert.strictEqual(nativeStage.verdict, 'BLOCKED', JSON.stringify(nativeStage));
  assert.strictEqual(nativeStage.acceptance.verdict, 'BLOCKED');
  assert.strictEqual(nativeStage.surfaceResults[0].surface, 'codex-native');
  assert.strictEqual(nativeStage.surfaceResults[0].status, 'UNAVAILABLE');
  assert.ok(nativeStage.failureReasons.some((reason) => /native.*codex|codex.*native/i.test(reason)));
});

test('configured Claude with a missing CLI keeps raw UNAVAILABLE and typed BLOCKED installation evidence', () => {
  const root = makeConfiguredScopeRoot(['.claude-plugin/plugin.json']);
  try {
    const result = runCliAtRoot(root, { PATH: NODE_BASH_ONLY_PATH });
    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    const raw = stage.surfaceResults.find((entry) => entry.surface === 'claude');
    assert.strictEqual(raw.status, 'UNAVAILABLE');

    const normalized = normalizeConsumerEvidence(stage);
    assert.strictEqual(normalized.schemaVersion, 2);
    const row = normalized.surfaceResults.find((entry) => entry.surface === 'claude');
    const installation = normalized.acceptance.requiredChecks.find((check) => check.id === 'install.claude');
    assert.strictEqual(row.status, 'UNAVAILABLE');
    assert.ok(row.installationEvidence, JSON.stringify(row));
    assert.strictEqual(row.installationEvidence.status, 'BLOCKED');
    assert.match(row.installationEvidence.reason, /claude CLI not found on PATH/i);
    assert.strictEqual(installation.status, 'BLOCKED');
    assert.strictEqual(installation.evidenceRef, 'surfaceResults.claude.installationEvidence');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('each public consumer surface round-trips through final evidence normalization', () => {
  const surfaces = [
    ['claude-core', 'claude'],
    ['codex-native', 'codex-native'],
  ];
  for (const [selectedSurface, expectedSurface] of surfaces) {
    const result = runCli({ PATH: NODE_BASH_ONLY_PATH }, ['--surface', selectedSurface]);
    assert.ok([0, 1].includes(result.status), `${selectedSurface}: ${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    assert.deepStrictEqual(stage.surfaceResults.map((surface) => surface.surface), [expectedSurface]);
    assert.doesNotThrow(
      () => normalizeConsumerEvidence(stage),
      `${selectedSurface} final consumer evidence should normalize`,
    );
  }
});

test('default installation acceptance passes both configured contracts', () => {
  withCodexNativeRoot((root, bin) => {
    for (const relative of ['.claude-plugin', 'skills', 'agents', 'modules']) {
      fs.cpSync(path.join(ROOT, relative), path.join(root, relative), { recursive: true, verbatimSymlinks: true });
    }
    fs.mkdirSync(path.join(root, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(root, '.codex', 'config.toml'), '\n');
    mkBinStub(bin, 'claude', recordingClaudeScript(path.join(bin, 'claude-argv.log')));

    const res = runCliAtRoot(root, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}` });
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
    assert.strictEqual(stage.acceptance.verdict, 'PASS');
    assert.strictEqual(res.status, 0);
    const expectedSurfaces = ['claude', 'codex-native'];
    assert.deepStrictEqual(stage.surfaceResults.map((row) => row.surface), expectedSurfaces);
    assert.deepStrictEqual(stage.acceptance.requiredChecks.map((check) => check.surface), expectedSurfaces);
    assert.ok(stage.acceptance.requiredChecks.every((check) => check.kind === 'installation' && check.status === 'PASS'));
    assert.ok(stage.surfaceResults.every((result) => result.stage === 'CONSUMER'));
    assert.ok(stage.commands.some((c) => /claude plugin validate .* --strict/.test(c.cmd) && c.exitCode === 0), JSON.stringify(stage));
  });
});

test('requirements select a deterministic surface and accept a passing installation contract', () => {
  const res = runCodexRequirements({
    id: 'codex-receipt',
    capability: 'installation-contract',
    trigger: 'loader-change',
    reason: 'Confirm the package installation contract.',
    question: 'Did the package contract pass?',
    evidenceKind: 'contract',
    authorization: { authorized: false },
  });
  assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.strictEqual(stage.acceptance.verdict, 'PASS', JSON.stringify(stage));
  assert.deepStrictEqual(stage.surfaceResults.map((result) => result.surface), ['codex-native']);
  assert.ok(stage.acceptance.requiredChecks.some((check) => (
    check.id === 'requirement.codex-receipt'
      && check.status === 'PASS'
      && check.evidenceRef === 'surfaceResults.codex-native.requirementEvidence.check1'
  )), JSON.stringify(stage.acceptance));
  const normalized = normalizeConsumerEvidence(stage);
  assert.deepStrictEqual(normalized.acceptance, stage.acceptance);
});

test('unsupported native capabilities stay BLOCKED without invoking native adapters', () => {
  const calls = [];
  const res = runCodexRequirements({
    id: 'agent-dispatch-runtime',
    capability: 'named-agent-dispatch',
    trigger: 'role-registration-change',
    reason: 'Verify native named-role dispatch.',
    question: 'Can the host discover the registered role?',
    evidenceKind: 'native',
    authorization: { authorized: true },
  }, { CI: 'true', DHPK_CONSUMER_PROBE_EXECUTE: '1' }, calls);
  assert.strictEqual(res.status, 1, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
  assert.ok(stage.acceptance.requiredChecks.some((check) => (
    check.id === 'requirement.agent-dispatch-runtime' && check.status === 'BLOCKED'
  )), JSON.stringify(stage.acceptance));
  assert.deepStrictEqual(calls, ['--version'], 'native requirement invoked the client');
});

test('explicit-native upgrades a contract request and unauthorized loaders do not inherit execution opt-ins', () => {
  const calls = [];
  const res = runCodexRequirements({
    id: 'codex-loader-native',
    capability: 'package-loader',
    trigger: 'explicit-native',
    reason: 'Explicitly verify package loading.',
    question: 'Did Codex load the challenged package?',
    evidenceKind: 'contract',
    authorization: { authorized: false },
  }, { CI: 'true', DHPK_CONSUMER_PROBE_EXECUTE: '1' }, calls);

  assert.strictEqual(res.status, 1, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  const check = stage.acceptance.requiredChecks.find((entry) => entry.id === 'requirement.codex-loader-native');
  const evidence = stage.surfaceResults.find((entry) => entry.surface === 'codex-native').requirementEvidence.check1;
  assert.strictEqual(check.status, 'BLOCKED', JSON.stringify(check));
  assert.strictEqual(check.kind, 'native');
  assert.strictEqual(evidence.requestedEvidenceKind, 'contract');
  assert.strictEqual(evidence.evidenceKind, 'native');
  assert.strictEqual(evidence.authorized, false);
  assert.strictEqual(evidence.checkKey, 'codex-native:package-loader:native');
  assert.strictEqual(evidence.outcomeReason, 'native execution is not authorized');
  assert.deepStrictEqual(calls, ['--version'], 'CI and inherited execute flags must not run an unauthorized loader');
});

test('a removed surface named by --surface is a usage error that names it', () => {
  for (const surface of ['agent-plugin', 'cursor-plugin', 'agy-plugin']) {
    const res = runCli({ PATH: NODE_BASH_ONLY_PATH }, ['--surface', surface]);
    assert.strictEqual(res.status, 2, res.stdout + res.stderr);
    assert.ok(res.stderr.includes(`unknown surface '${surface}'`), res.stderr);
    assert.strictEqual(res.stdout, '');
  }
});

test('a requirements file that names a removed surface ends with a usage error that names it', () => {
  const check =(surface, host) => ({
    id: 'removed-surface', surface, host, capability: 'installation-contract', trigger: 'loader-change',
    reason: 'Name a removed surface.', question: 'Is it refused?',
    evidenceKind: 'contract', authorization: { authorized: false },
  });
  const cases = [
    ['codex-sync', { selectedSurfaces: ['codex-sync'], checks: [check('codex-sync', 'codex')] }],
    ['cursor-sync', { checks: [check('cursor-sync', 'cursor')] }],
    ['codex-sync', { selectedSurfaces: ['claude-core', 'codex-sync'], checks: [check('claude-core', 'claude')] }],
    ['agent-plugin', { selectedSurfaces: ['agent-plugin'], checks: [check('agent-plugin', 'cursor')] }],
    ['cursor-plugin', { checks: [check('cursor-plugin', 'cursor')] }],
    ['agy-plugin', { selectedSurfaces: ['claude-core', 'agy-plugin'], checks: [check('claude-core', 'claude')] }],
  ];
  for (const [surface, body] of cases) {
    const res = runRequirements({ schema: 'dhpk.consumer-requirements.v1', ...body }, { PATH: NODE_BASH_ONLY_PATH });
    assert.strictEqual(res.status, 2, res.stdout + res.stderr);
    assert.ok(res.stderr.includes(`names the removed consumer surface '${surface}'`), res.stderr);
    assert.strictEqual(res.stdout, '');
  }
});

test('requirements reject malformed schemas and conflicting CLI surface scope before adapters', () => {
  const malformed = runRequirements({ schema: 'unknown', checks: [] }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(malformed.status, 2, malformed.stdout + malformed.stderr);
  assert.match(malformed.stderr, /requirements.*schema/i);

  const validCheck = {
    id: 'codex-native', surface: 'codex-native', host: 'codex', capability: 'named-agent-dispatch',
    trigger: 'explicit-native', reason: 'Check native dispatch.', question: 'Can it dispatch?',
    evidenceKind: 'native', authorization: { authorized: true },
  };
  const mismatched = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['codex-native'],
    checks: [validCheck],
  }, { PATH: NODE_BASH_ONLY_PATH }, ['--surface', 'claude-core']);
  assert.strictEqual(mismatched.status, 2, mismatched.stdout + mismatched.stderr);
  assert.match(mismatched.stderr, /surface.*conflict/i);

  const wrongHost = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['codex-native'],
    checks: [{ ...validCheck, host: 'cursor' }],
  }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(wrongHost.status, 2, wrongHost.stdout + wrongHost.stderr);
  assert.match(wrongHost.stderr, /host.*surface/i);

  const dottedId = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['codex-native'],
    checks: [{ ...validCheck, id: 'codex.roles.native' }],
  }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(dottedId.status, 2, dottedId.stdout + dottedId.stderr);
  assert.match(dottedId.stderr, /id.*invalid/i);

  const oversized = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['codex-native'],
    checks: [validCheck],
    ignored: 'x'.repeat(65 * 1024),
  }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(oversized.status, 2, oversized.stdout + oversized.stderr);
  assert.match(oversized.stderr, /bound/i);
});

test('out-of-scope explicit native requirements remain required without invoking their adapter', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'codex-argv.log');
    const codexHome = path.join(bin, 'empty-codex-home');
    fs.mkdirSync(codexHome);
    mkBinStub(bin, 'codex', `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 0\n`);
    const res = runRequirements({
      schema: 'dhpk.consumer-requirements.v1',
      selectedSurfaces: ['claude-core'],
      checks: [{
        id: 'claude-contract', surface: 'claude-core', host: 'claude', capability: 'sync',
        trigger: 'new-host', reason: 'Check the Claude package.', question: 'Did it pass?',
        evidenceKind: 'contract', authorization: { authorized: false },
      }, {
        id: 'codex-native', surface: 'codex-native', host: 'codex', capability: 'runtime',
        trigger: 'explicit-native', reason: 'Check native dispatch.', question: 'Can it dispatch?',
        evidenceKind: 'native', authorization: { authorized: true },
      }],
    }, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}`, CODEX_HOME: codexHome });
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
    assert.ok(stage.acceptance.requiredChecks.some((check) => (
      check.id === 'requirement.codex-native' && check.status === 'BLOCKED'
    )), JSON.stringify(stage.acceptance));
    assert.ok(stage.acceptance.excludedChecks.every((check) => check.id !== 'requirement.codex-native'));
    assert.deepStrictEqual(stage.surfaceResults.map((result) => result.surface), ['claude', 'codex-native']);
    assert.strictEqual(fs.existsSync(log), false, 'unselected Codex adapter ran');
  });
});

test('activation-defect requirements cannot pass from installation evidence alone', () => {
  const res = runCodexRequirements({
    id: 'codex-activation-defect',
    capability: 'installation-contract',
    trigger: 'activation-defect',
    reason: 'A known activation defect is under investigation.',
    question: 'Does the native loader activate the package?',
    evidenceKind: 'contract',
    authorization: { authorized: false },
  });
  assert.strictEqual(res.status, 1, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
  assert.ok(stage.acceptance.requiredChecks.some((check) => (
    check.id === 'requirement.codex-activation-defect' && check.status === 'BLOCKED'
  )), JSON.stringify(stage.acceptance));
  assert.strictEqual(stage.surfaceResults[0].installationEvidence.status, 'PASS');
});

test('unsupported contract capabilities stay required and BLOCKED', () => {
  const res = runCodexRequirements({
    id: 'codex-custom-loader',
    capability: 'custom-loader-activation',
    trigger: 'loader-change',
    reason: 'Verify custom loader activation.',
    question: 'Does this loader activate?',
    evidenceKind: 'contract',
    authorization: { authorized: false },
  });
  assert.strictEqual(res.status, 1, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.ok(stage.acceptance.requiredChecks.some((check) => (
    check.id === 'requirement.codex-custom-loader' && check.status === 'BLOCKED'
  )), JSON.stringify(stage.acceptance));
});

test('default scope runs configured targets and excludes unconfigured Hosts without probing them', () => {
  const configuredRoot = makeConfiguredScopeRoot([
    '.claude-plugin',
    'skills',
    'agents',
    'modules',
  ]);
  try {
    withConsumerGateBin((bin) => {
      const codexLog = path.join(bin, 'codex-argv.log');
      mkBinStub(bin, 'claude', recordingClaudeScript(path.join(bin, 'claude-argv.log')));
      mkBinStub(bin, 'codex', `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(codexLog)}\nexit 0\n`);

      const result = runCliAtRoot(configuredRoot, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}` });
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      const stage = JSON.parse(result.stdout);
      assert.strictEqual(stage.acceptance.verdict, 'PASS', JSON.stringify(stage.acceptance));
      assert.deepStrictEqual(stage.surfaceResults.map((entry) => entry.surface), ['claude']);
      assert.deepStrictEqual(stage.acceptance.requiredChecks.map((check) => check.surface), ['claude']);
      assert.ok(stage.acceptance.excludedChecks.some((check) => (
        check.surface === 'codex-native' && check.status === 'NOT_CONFIGURED'
      )), JSON.stringify(stage.acceptance.excludedChecks));
      assert.strictEqual(fs.existsSync(codexLog), false, 'unconfigured Codex adapters were invoked');
    });
  } finally {
    fs.rmSync(configuredRoot, { recursive: true, force: true });
  }
});

test('default scope with no configured target blocks without invoking adapters', () => {
  const emptyRoot = makeConfiguredScopeRoot();
  try {
    const result = runCliAtRoot(emptyRoot, { PATH: NODE_BASH_ONLY_PATH });
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    const stage = JSON.parse(result.stdout);
    assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
    assert.deepStrictEqual(stage.surfaceResults, []);
    assert.deepStrictEqual(stage.commands, []);
    assert.ok(stage.acceptance.requiredChecks.some((check) => (
      check.id === 'scope.configuration'
        && check.surface === 'consumer-scope'
        && check.status === 'BLOCKED'
        && check.evidenceRef === null
    )), JSON.stringify(stage.acceptance));
    assert.strictEqual(stage.acceptance.excludedChecks.length, 2, JSON.stringify(stage.acceptance));
    assert.ok(stage.acceptance.excludedChecks.every((check) => check.status === 'NOT_CONFIGURED'));
    assert.doesNotThrow(() => normalizeConsumerEvidence(stage));
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('an explicit surface runs its adapter even when no default configuration marker exists', () => {
  const emptyRoot = makeConfiguredScopeRoot();
  try {
    const result = runCliAtRoot(emptyRoot, { PATH: NODE_BASH_ONLY_PATH }, ['--surface', 'codex-native']);
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    const stage = JSON.parse(result.stdout);
    assert.deepStrictEqual(stage.surfaceResults.map((entry) => entry.surface), ['codex-native']);
    assert.strictEqual(stage.surfaceResults[0].status, 'UNAVAILABLE');
    assert.ok(stage.acceptance.requiredChecks.some((check) => check.surface === 'codex-native'));
    assert.ok(!stage.acceptance.excludedChecks.some((check) => check.surface === 'codex-native'));
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('successful Codex native smoke evidence round-trips through final consumer normalization', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-codex-native-gate-fixture-'));
  try {
    const tests = path.join(root, 'tests');
    fs.mkdirSync(tests, { recursive: true });
    fs.writeFileSync(
      path.join(tests, 'codex-native-install-smoke.test.js'),
      "console.log('controlled Codex native installation fixture');\n",
    );
    withConsumerGateBin((bin) => {
      mkBinStub(bin, 'codex', `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi
exit 0
`);
      const result = runCliAtRoot(root, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'codex-native']);
      assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const stage = JSON.parse(result.stdout);
      assert.strictEqual(stage.surfaceResults[0].status, 'PASS', JSON.stringify(stage));
      assert.strictEqual(stage.surfaceResults[0].installationEvidence.status, 'PASS', JSON.stringify(stage));
      const normalized = normalizeConsumerEvidence(stage);
      assert.strictEqual(normalized.acceptance.requiredChecks[0].evidenceRef, 'surfaceResults.codex-native.installationEvidence');
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('authorized explicit-native installation-contract checks remain BLOCKED when unsupported', () => {
  const res = runCodexRequirements({
    id: 'native-trigger-check',
    capability: 'installation-contract',
    trigger: 'explicit-native',
    reason: 'Verify the explicitly requested native behavior.',
    question: 'Was the native behavior observed?',
    evidenceKind: 'contract',
    authorization: { authorized: true },
  });
  assert.strictEqual(res.status, 1, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
  assert.deepStrictEqual(
    stage.acceptance.requiredChecks.filter((check) => check.id.startsWith('requirement.'))
      .map((check) => check.status),
    ['BLOCKED'],
  );
});

test('valid hyphenated requirement IDs normalize without dangling evidence references', () => {
  const res = runCodexRequirements({
    id: 'token-mapping',
    capability: 'installation-contract',
    trigger: 'loader-change',
    reason: 'Confirm the loader mapping contract.',
    question: 'Does the installed contract include the mapping?',
    evidenceKind: 'contract',
    authorization: { authorized: false },
  });
  assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.doesNotThrow(() => normalizeConsumerEvidence(stage));
  assert.strictEqual(
    stage.acceptance.requiredChecks.find((check) => check.id === 'requirement.token-mapping').status,
    'PASS',
  );
});

test('requirements FIFO inputs are rejected promptly without blocking the gate', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-fifo-'));
  const fifo = path.join(directory, 'requirements.json');
  try {
    const created = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
    assert.strictEqual(created.status, 0, created.stdout + created.stderr);
    const result = spawnSync(process.execPath, [
      CLI,
      '--version',
      REAL_VERSION,
      '--repo-root',
      ROOT,
      '--requirements',
      fifo,
    ], {
      encoding: 'utf8',
      env: { ...process.env, PATH: NODE_BASH_ONLY_PATH },
      timeout: 1500,
    });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /requirements file could not be read/i);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Claude strict validation uses a consumer-shaped staged package without the development root instructions', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-validation.log');
    const installedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-installed-cache-'));
    try {
      mkBinStub(bin, 'claude', `#!/bin/sh
LOG=${JSON.stringify(log)}
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then
  printf 'VALIDATE_CWD=%s\\n' "$PWD" >> "$LOG"
  printf 'VALIDATE_MANIFEST=%s\\n' "$3" >> "$LOG"
  printf 'VALIDATE_FLAG=%s\\n' "$4" >> "$LOG"
  case "$PWD" in
    *dhpk-claude-validation-*)
  for path in .claude-plugin/plugin.json skills agents modules; do
    if [ ! -e "$PWD/$path" ]; then printf 'MISSING=%s\\n' "$path" >> "$LOG"; exit 2; fi
  done
  if [ -e "$PWD/CLAUDE.md" ]; then printf 'ROOT_CLAUDE_PRESENT=1\\n' >> "$LOG"; exit 3; fi
      ;;
  esac
  exit 0
fi
if [ "$1 $2 $3" = "plugin marketplace add" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then echo '[{"id":"dhpk@dhpk","version":"${REAL_VERSION}","scope":"project","installPath":${JSON.stringify(installedRoot)}}]'; exit 0; fi
if [ "$1 $2" = "plugin uninstall" ] || [ "$1 $2" = "plugin remove" ]; then exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace remove" ] || [ "$1 $2 $3" = "plugin marketplace rm" ]; then exit 0; fi
exit 0
`);
      const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      const stage = JSON.parse(res.stdout);
      assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));

      const logText = fs.readFileSync(log, 'utf8');
      const validationCwd = /^VALIDATE_CWD=(.+)$/m.exec(logText);
      const validationManifest = /^VALIDATE_MANIFEST=(.+)$/m.exec(logText);
      const validationFlag = /^VALIDATE_FLAG=(.+)$/m.exec(logText);
      assert.ok(validationCwd, logText);
      assert.ok(validationManifest, logText);
      assert.ok(validationFlag, logText);
      assert.strictEqual(validationFlag[1], '--strict');
      // macOS may render /var/folders as /private/var/folders in $PWD while
      // Node retains the lexical temp path in the argv; compare the unique
      // stage directory rather than the symlinked prefix.
      assert.strictEqual(
        path.basename(path.dirname(path.dirname(validationManifest[1]))),
        path.basename(validationCwd[1]),
      );
      assert.match(validationManifest[1], /[\\/]\.claude-plugin[\\/]plugin\.json$/);
      assert.notStrictEqual(validationCwd[1], ROOT);
      assert.match(validationCwd[1], /[\\/]dhpk-claude-validation-/);
      assert.doesNotMatch(logText, /MISSING=|ROOT_CLAUDE_PRESENT/);
    } finally {
      fs.rmSync(installedRoot, { recursive: true, force: true });
    }
  });
});

test('fails closed when Claude omits the installed cache path', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace add" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then echo '[{"id":"dhpk@dhpk","version":"${REAL_VERSION}","scope":"project"}]'; exit 0; fi
if [ "$1 $2" = "plugin uninstall" ] || [ "$1 $2" = "plugin remove" ]; then exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace remove" ] || [ "$1 $2 $3" = "plugin marketplace rm" ]; then exit 0; fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0, res.stdout + res.stderr);
    const stage = JSON.parse(res.stdout);
    const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
    assert.strictEqual(claude.status, 'FAIL', JSON.stringify(stage));
    assert.match(claude.reasons.join('\n'), /installPath|installed-cache.*NOT RUN/i);
    assert.ok(claude.commands.some((command) => command.status === 'NOT RUN' && /<installed>/.test(command.cmd)), JSON.stringify(stage));
  });
});

test('Claude consumer gate validates the installed cache manifest after marketplace install', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-installed-validation.log');
    const installedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-installed-cache-'));
    try {
      mkBinStub(bin, 'claude', `#!/bin/sh
LOG=${JSON.stringify(log)}
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then
  printf 'VALIDATE_CWD=%s\\n' "$PWD" >> "$LOG"
  printf 'VALIDATE_MANIFEST=%s\\n' "$3" >> "$LOG"
  exit 0
fi
if [ "$1 $2 $3" = "plugin marketplace add" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then
  echo '[{"id":"dhpk@dhpk","version":"${REAL_VERSION}","scope":"project","installPath":${JSON.stringify(installedRoot)}}]'
  exit 0
fi
if [ "$1 $2" = "plugin uninstall" ] || [ "$1 $2" = "plugin remove" ]; then exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace remove" ] || [ "$1 $2 $3" = "plugin marketplace rm" ]; then exit 0; fi
exit 0
`);
      const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      const stage = JSON.parse(res.stdout);
      assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
      assert.ok(stage.commands.some((command) => command.cmd === 'claude plugin validate <installed>/.claude-plugin/plugin.json --strict' && command.exitCode === 0), JSON.stringify(stage));
      const logText = fs.readFileSync(log, 'utf8');
      assert.strictEqual((logText.match(/^VALIDATE_MANIFEST=/gm) || []).length, 2, logText);
      assert.match(logText, new RegExp(`VALIDATE_CWD=.*${path.basename(installedRoot)}`));
    } finally {
      fs.rmSync(installedRoot, { recursive: true, force: true });
    }
  });
});

test('fails when the stubbed claude CLI reports a version mismatch after install', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin marketplace" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then echo '[{"id":"dhpk@dhpk","version":"0.0.1"}]'; exit 0; fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'FAIL');
    assert.ok(stage.failureReasons.some((r) => /0\.0\.1/.test(r)));
  });
});

test('selects the project-scoped Claude installation when a stale user installation is listed first', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin marketplace" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then
  echo '[{"id":"dhpk@dhpk","version":"0.44.0","scope":"user"},{"id":"dhpk@dhpk","version":"${REAL_VERSION}","scope":"project","projectPath":"'"$PWD"'","installPath":"'"$PWD"'"}]'
  exit 0
fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
    const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
    assert.ok(claude, JSON.stringify(stage));
    assert.strictEqual(claude.status, 'PASS', JSON.stringify(claude));
  });
});

test('rejects an explicitly user-scoped Claude installation when project scope is absent', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin marketplace" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then
  echo '[{"id":"dhpk@dhpk","version":"${REAL_VERSION}","scope":"user"}]'
  exit 0
fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0, res.stdout + res.stderr);
    const stage = JSON.parse(res.stdout);
    const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
    assert.ok(claude, JSON.stringify(stage));
    assert.strictEqual(claude.status, 'FAIL', JSON.stringify(stage));
    assert.match(claude.reasons.join('\n'), /not present|scope|project/i);
  });
});

test('blocks the consumer gate when official Claude strict validation fails', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin marketplace" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then echo 'skills/dhpk-ios-platform/SKILL.md: YAML frontmatter failed to parse' >&2; exit 1; fi
if [ "$1 $2" = "plugin list" ]; then echo '[{"id":"dhpk@dhpk","version":"${REAL_VERSION}"}]'; exit 0; fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'FAIL', JSON.stringify(stage));
    assert.ok(stage.failureReasons.some((r) => /official.*strict|claude.*validate|ios-platform/i.test(r)), JSON.stringify(stage));
    assert.ok(stage.commands.some((c) => /claude plugin validate .* --strict/.test(c.cmd) && c.exitCode !== 0), JSON.stringify(stage));
  });
});

test('consumer gate resolves a relative repository root before entering its sandbox', () => {
  const res = spawnSync('node', [CLI, '--version', REAL_VERSION, '--repo-root', '.', '--surface', 'claude-core'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PATH: NODE_BASH_ONLY_PATH },
  });
  assert.strictEqual(res.status, 1, `${res.stdout}\n${res.stderr}`);
  const stage = JSON.parse(res.stdout);
  assert.strictEqual(stage.verdict, 'BLOCKED', JSON.stringify(stage));
});

test('consumer gate rejects a missing --surface value instead of running every probe', () => {
  const res = spawnSync('node', [CLI, '--version', REAL_VERSION, '--surface'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PATH: NODE_BASH_ONLY_PATH },
  });
  assert.strictEqual(res.status, 2, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stderr, /surface|value|required/i);
});

test('Codex surface discovery includes both skill and agent inventories', () => {
  const surfaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-surface-'));
  try {
    fs.mkdirSync(path.join(surfaceRoot, 'skills', 'demo-skill'), { recursive: true });
    fs.writeFileSync(path.join(surfaceRoot, 'skills', 'demo-skill', 'SKILL.md'), 'skill\n');
    fs.mkdirSync(path.join(surfaceRoot, 'agents', 'demo-agent'), { recursive: true });
    fs.writeFileSync(path.join(surfaceRoot, 'agents', 'demo-agent', 'AGENT.md'), 'agent\n');
    const entries = discoverCodexSurface({
      root: surfaceRoot,
      surfaceRoot,
      label: 'project-local',
      version: '1.0.0',
      manifest: {
        schema_version: 2,
        plugin_version: '1.0.0',
        managed_entries: {
          skills: { 'demo-skill': { destination_fingerprint: require(CLI).fingerprintPath(path.join(surfaceRoot, 'skills', 'demo-skill')) } },
          agents: { 'demo-agent': { destination_fingerprint: require(CLI).fingerprintPath(path.join(surfaceRoot, 'agents', 'demo-agent')) } },
        },
      },
    });
    assert.deepStrictEqual(entries.map((entry) => `${entry.kind}:${entry.id}`), ['agents:demo-agent', 'skills:demo-skill']);
    assert.ok(entries.every((entry) => entry.owned && entry.current));
  } finally {
    fs.rmSync(surfaceRoot, { recursive: true, force: true });
  }
});

test('Codex native-link Host Bindings count as owned project-local skills', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-native-link-owned-'));
  try {
    const project = path.join(root, 'project');
    const shared = path.join(project, '.agents', 'skills', 'demo-skill');
    const dest = path.join(project, '.codex', 'skills', 'demo-skill');
    const nativeRoot = path.join(root, 'dist', 'plugin');
    const nativeSkill = path.join(nativeRoot, 'skills', 'demo-skill');
    fs.mkdirSync(shared, { recursive: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.mkdirSync(nativeSkill, { recursive: true });
    fs.writeFileSync(path.join(shared, 'SKILL.md'), '# demo\n');
    fs.writeFileSync(path.join(nativeSkill, 'SKILL.md'), '# demo\n');
    fs.symlinkSync('../../.agents/skills/demo-skill', dest);
    fs.writeFileSync(path.join(project, '.codex', '.dhpk-installed.json'), `${JSON.stringify({
      schema_version: 3,
      plugin_version: '1.0.0',
      managed_entries: { skills: {}, agents: {}, supporting_assets: { x: {} } },
    })}\n`);
    fs.writeFileSync(path.join(project, '.agents', '.dhpk-installed.json'), `${JSON.stringify({
      hostBindings: {
        codex: {
          bindingShape: 'native-link',
          bindings: [{
            shape: 'native-link',
            path: '.codex/skills/demo-skill',
            target: '../../.agents/skills/demo-skill',
          }],
        },
      },
    })}\n`);

    const surfaces = discoverCodexSurfaces({
      root,
      project,
      version: '1.0.0',
      nativeRoot,
    });
    const skill = surfaces.project.find((entry) => entry.kind === 'skills' && entry.id === 'demo-skill');
    assert.ok(skill, JSON.stringify(surfaces.project));
    assert.strictEqual(skill.owned, true);
    assert.strictEqual(skill.current, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('project-local skill fingerprints use the native canonical contract while retaining receipt ownership', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-canonical-skill-'));
  try {
    const sourceSkill = path.join(root, 'source', 'skills', 'demo-skill');
    const project = path.join(root, 'project');
    const projectSkill = path.join(project, '.codex', 'skills', 'demo-skill');
    const native = path.join(root, 'native');
    const nativeSkill = path.join(native, 'skills', 'demo-skill');
    fs.mkdirSync(path.join(sourceSkill, '__pycache__'), { recursive: true });
    fs.mkdirSync(nativeSkill, { recursive: true });
    fs.mkdirSync(path.dirname(projectSkill), { recursive: true });
    fs.writeFileSync(path.join(sourceSkill, 'SKILL.md'), '# demo\n');
    fs.writeFileSync(path.join(nativeSkill, 'SKILL.md'), '# demo\n');
    fs.writeFileSync(path.join(sourceSkill, '__pycache__', 'fixture.pyc'), Buffer.from('generated bytecode'));
    fs.symlinkSync(sourceSkill, projectSkill, 'dir');

    const projectEntries = discoverCodexSurface({
      root,
      surfaceRoot: path.join(project, '.codex'),
      label: 'project-local',
      version: '1.0.0',
      allowedRoots: [root],
      fingerprintFnByKind: { skills: fingerprintProjectSkill },
      ownershipFingerprintFn: fingerprintPath,
      manifest: {
        schema_version: 3,
        plugin_version: '1.0.0',
        managed_entries: {
          skills: {
            'demo-skill': {
              destination_fingerprint: fingerprintPath(projectSkill, { allowedRoots: [root] }),
            },
          },
        },
      },
    });
    const nativeEntries = discoverCodexSurface({
      root,
      surfaceRoot: native,
      label: 'native-experimental',
      version: '1.0.0',
      provenance: { valid: true, current: true },
      expectedFingerprints: { 'demo-skill': fingerprintDir(nativeSkill) },
      fingerprintFn: fingerprintDir,
      expectedFingerprintFn: fingerprintDir,
    });
    const report = inspectCodexDiscovery({
      project: projectEntries,
      native: nativeEntries,
      precedence: ['project-local'],
    });

    assert.strictEqual(projectEntries[0].owned, true);
    assert.strictEqual(projectEntries[0].fingerprint, fingerprintDir(nativeSkill));
    assert.strictEqual(report.verdict, 'PASS');
    assert.strictEqual(report.duplicates.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('consumer Codex fingerprints include destination Python bytecode integrity', () => {
  const surfaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-bytecode-'));
  try {
    const target = path.join(surfaceRoot, 'skills', 'demo-skill');
    const cache = path.join(target, '__pycache__');
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(target, 'SKILL.md'), 'skill\n');
    const bytecode = path.join(cache, 'fixture.pyc');
    fs.writeFileSync(bytecode, Buffer.from('bytecode-v1'));
    const before = fingerprintPath(target);
    fs.writeFileSync(bytecode, Buffer.from('bytecode-v2'));
    assert.notStrictEqual(fingerprintPath(target), before,
      'consumer ownership must detect a changed destination bytecode file');
    assert.notStrictEqual(before, '');
  } finally {
    fs.rmSync(surfaceRoot, { recursive: true, force: true });
  }
});

test('project-local fingerprinting rejects symlinks that resolve outside approved roots', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-project-link-'));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-outside-link-'));
  try {
    const target = path.join(projectRoot, '.codex', 'skills', 'demo-skill');
    const outside = path.join(outsideRoot, 'demo-skill');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'SKILL.md'), 'outside\n');
    fs.symlinkSync(outside, target, 'dir');
    const entries = discoverCodexSurface({
      root: projectRoot,
      surfaceRoot: path.join(projectRoot, '.codex'),
      label: 'project-local',
      version: '1.0.0',
      allowedRoots: [projectRoot],
      fingerprintFnByKind: { skills: fingerprintProjectSkill },
      ownershipFingerprintFn: fingerprintPath,
    });
    assert.strictEqual(entries.length, 1);
    assert.match(entries[0].fingerprintError, /approved root|outside|symlink/i);
    assert.strictEqual(entries[0].owned, false);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('project-local fingerprinting rejects a symlinked surface ancestor', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-project-ancestor-'));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-outside-ancestor-'));
  try {
    const outsideSkills = path.join(outsideRoot, 'skills');
    fs.mkdirSync(path.join(outsideSkills, 'demo-skill'), { recursive: true });
    fs.writeFileSync(path.join(outsideSkills, 'demo-skill', 'SKILL.md'), 'outside\n');
    fs.mkdirSync(path.join(projectRoot, '.codex'), { recursive: true });
    fs.symlinkSync(outsideSkills, path.join(projectRoot, '.codex', 'skills'), 'dir');
    assert.throws(() => discoverCodexSurface({
      root: projectRoot,
      surfaceRoot: path.join(projectRoot, '.codex'),
      label: 'project-local',
      version: '1.0.0',
      allowedRoots: [projectRoot],
      fingerprintFnByKind: { skills: fingerprintProjectSkill },
      ownershipFingerprintFn: fingerprintPath,
    }), /approved root|outside|symlink/i);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('native surface fingerprinting rejects a symlinked skill root', () => {
  const nativeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-native-link-'));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-native-outside-'));
  try {
    const target = path.join(nativeRoot, 'skills', 'demo-native');
    const outside = path.join(outsideRoot, 'demo-native');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'SKILL.md'), 'outside\n');
    fs.symlinkSync(outside, target, 'dir');
    const entries = discoverCodexSurface({
      root: nativeRoot,
      surfaceRoot: nativeRoot,
      label: 'native-experimental',
      version: '1.0.0',
      fingerprintFn: fingerprintDir,
      expectedFingerprintFn: fingerprintDir,
    });
    assert.strictEqual(entries.length, 1);
    assert.match(entries[0].fingerprintError, /symlink/i);
    assert.strictEqual(entries[0].owned, false);
  } finally {
    fs.rmSync(nativeRoot, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('native surface fingerprinting rejects a symlinked ancestor', () => {
  const nativeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-native-ancestor-'));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-native-outside-ancestor-'));
  try {
    const outsideSkills = path.join(outsideRoot, 'skills');
    fs.mkdirSync(path.join(outsideSkills, 'demo-native'), { recursive: true });
    fs.writeFileSync(path.join(outsideSkills, 'demo-native', 'SKILL.md'), 'outside\n');
    fs.symlinkSync(outsideSkills, path.join(nativeRoot, 'skills'), 'dir');
    assert.throws(() => discoverCodexSurface({
      root: nativeRoot,
      surfaceRoot: nativeRoot,
      label: 'native-experimental',
      version: '1.0.0',
      fingerprintFn: fingerprintDir,
      expectedFingerprintFn: fingerprintDir,
    }), /symlink/i);
  } finally {
    fs.rmSync(nativeRoot, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('consumer fingerprint traversal rejects excessive directory depth before unbounded recursion', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-fingerprint-depth-'));
  try {
    let current = root;
    for (let depth = 0; depth < 4; depth += 1) {
      current = path.join(current, `level-${depth}`);
      fs.mkdirSync(current);
    }
    fs.writeFileSync(path.join(current, 'SKILL.md'), 'bounded\n');
    assert.throws(
      () => fingerprintPath(root, { maxDepth: 2 }),
      /maximum directory depth/i,
    );
    assert.throws(
      () => fingerprintPath(root, { maxBytes: 1 }),
      /byte budget/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('native surface ownership requires a tracked content fingerprint, not provenance shape alone', () => {
  const surfaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-native-surface-'));
  try {
    const target = path.join(surfaceRoot, 'skills', 'demo-native');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'SKILL.md'), 'native\n');
    const actual = fingerprintDir(target);
    const valid = discoverCodexSurface({
      root: surfaceRoot,
      surfaceRoot,
      label: 'native-experimental',
      version: '1.0.0',
      provenance: { valid: true, current: true },
      expectedFingerprints: { 'demo-native': actual },
      fingerprintFn: fingerprintPath,
      expectedFingerprintFn: fingerprintDir,
    });
    assert.strictEqual(valid[0].owned, true);
    const tampered = discoverCodexSurface({
      root: surfaceRoot,
      surfaceRoot,
      label: 'native-experimental',
      version: '1.0.0',
      provenance: { valid: true, current: true },
      expectedFingerprints: { 'demo-native': '0'.repeat(64) },
      fingerprintFn: fingerprintPath,
      expectedFingerprintFn: fingerprintDir,
    });
    assert.strictEqual(tampered[0].owned, false);
  } finally {
    fs.rmSync(surfaceRoot, { recursive: true, force: true });
  }
});

test('consumer failure evidence redacts sandbox and repository paths', () => {
  const privateText = `installer failed at ${path.join(os.tmpdir(), 'private-project')} from ${ROOT}/dist/plugin Authorization: Bearer AUTH_MARKER_SHOULD_NOT_LEAK postgres://u:DB_MARKER@db.example`;
  const redacted = redactEvidence(privateText, ROOT);
  assert.doesNotMatch(redacted, new RegExp(os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(redacted, new RegExp(ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(redacted, /<sandbox>/);
  assert.match(redacted, /<repo>/);
  assert.doesNotMatch(redacted, /AUTH_MARKER_SHOULD_NOT_LEAK|DB_MARKER/);
});

test('consumer failure evidence keeps repository identity when the checkout is under the sandbox', () => {
  const sandboxRoot = path.join(os.tmpdir(), `dhpk-redaction-repo-${process.pid}`);
  const privateText = `installer failed at ${path.join(os.tmpdir(), 'private-project')} from ${sandboxRoot}/dist/plugin`;
  const redacted = redactEvidence(privateText, sandboxRoot);
  assert.match(redacted, /<sandbox>/);
  assert.match(redacted, /<repo>\/dist\/plugin/);
});

test('Claude consumer-gate uninstalls the project-scope plugin before deleting the temp project', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-argv.log');
    mkBinStub(bin, 'claude', recordingClaudeScript(log));
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
    assert.strictEqual(stage.surfaceResults[0].installationEvidence.status, 'PASS', JSON.stringify(stage));
    assert.doesNotThrow(() => normalizeConsumerEvidence(stage));
    assertClaudeProjectTeardown(fs.readFileSync(log, 'utf8'), stage);
  });
});

test('Claude consumer-gate still tears down after a project-scope install failure', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-argv.log');
    mkBinStub(bin, 'claude', recordingClaudeScript(log, { installExit: 1 }));
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'FAIL', JSON.stringify(stage));
    assert.ok(stage.failureReasons.some((r) => /plugin install exited/i.test(r)), JSON.stringify(stage));
    assertClaudeProjectTeardown(fs.readFileSync(log, 'utf8'), stage);
  });
});

test('Claude registry teardown failure records WARN without failing the selected surface', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-argv.log');
    mkBinStub(bin, 'claude', recordingClaudeScript(log, { uninstallExit: 1 }));
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
    assert.strictEqual(res.status, 0);
    assertClaudeProjectTeardown(fs.readFileSync(log, 'utf8'), stage);
    assert.ok(stage.commands.some((c) => /plugin uninstall/.test(c.cmd) && c.exitCode !== 0), JSON.stringify(stage.commands));
    assert.ok(
      (stage.surfaceResults[0].warnings || []).some((warning) => /uninstall|teardown/i.test(warning)),
      JSON.stringify(stage.surfaceResults[0]),
    );
    assert.ok(
      !(stage.failureReasons || []).some((r) => /uninstall|marketplace remove|teardown/i.test(r)),
      JSON.stringify(stage.failureReasons),
    );
  });
});

test('restricted Claude installation evidence stays NOT_RUN without resolving or invoking the CLI', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-argv.log');
    mkBinStub(bin, 'claude', recordingClaudeScript(log));
    const result = runCli(
      { PATH: `${bin}:${NODE_BASH_ONLY_PATH}` },
      ['--surface', 'claude-core', '--skip-claude-reinstall'],
    );

    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    const claude = stage.surfaceResults.find((row) => row.surface === 'claude');
    assert.strictEqual(stage.schemaVersion, 2, JSON.stringify(stage));
    assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
    assert.strictEqual(claude.status, 'NOT_RUN', JSON.stringify(claude));
    assert.strictEqual(claude.installationEvidence.status, 'BLOCKED', JSON.stringify(claude));
    assert.strictEqual(claude.runtimeEvidence.status, 'NOT_RUN', JSON.stringify(claude));
    assert.deepStrictEqual(claude.commands, []);
    assert.deepStrictEqual(claude.artifacts, []);
    assert.strictEqual(claude.adapter.version, null);
    assert.ok(stage.acceptance.requiredChecks.some((check) => (
      check.id === 'install.claude' && check.status === 'BLOCKED'
    )), JSON.stringify(stage.acceptance));
    assert.strictEqual(fs.existsSync(log), false, 'restricted Claude check resolved or invoked the CLI');
  });
});

test('restricted configured Claude selection returns typed BLOCKED without probing another host', () => {
  const configuredRoot = makeConfiguredScopeRoot([
    '.claude-plugin', 'skills', 'agents', 'modules',
  ]);
  try {
    withConsumerGateBin((bin) => {
      const log = path.join(bin, 'claude-argv.log');
      mkBinStub(bin, 'claude', recordingClaudeScript(log));
      const result = runCliAtRoot(configuredRoot, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, [
        '--skip-claude-reinstall',
      ]);

      assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
      const stage = JSON.parse(result.stdout);
      const claude = stage.surfaceResults.find((row) => row.surface === 'claude');
      assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
      assert.deepStrictEqual(stage.surfaceResults.map((row) => row.surface), ['claude']);
      assert.strictEqual(claude.status, 'NOT_RUN', JSON.stringify(claude));
      assert.strictEqual(claude.installationEvidence.status, 'BLOCKED', JSON.stringify(claude));
      assert.strictEqual(fs.existsSync(log), false, 'configured restriction resolved or invoked Claude');
    });
  } finally {
    fs.rmSync(configuredRoot, { recursive: true, force: true });
  }
});

test('restricted Claude requirements preserve an independently passing selected Codex result', () => {
  withCodexNativeRoot((root, bin) => {
    const log = path.join(bin, 'claude-argv.log');
    mkBinStub(bin, 'claude', recordingClaudeScript(log));
    const result = runRequirementsAtRoot(root, {
      schema: 'dhpk.consumer-requirements.v1',
      selectedSurfaces: ['claude-core', 'codex-native'],
      checks: [{
        id: 'claude-install',
        surface: 'claude-core',
        host: 'claude',
        capability: 'installation-contract',
        trigger: 'loader-change',
        reason: 'Confirm the selected Claude installation contract.',
        question: 'Did the selected Claude installation contract pass?',
        evidenceKind: 'contract',
        authorization: { authorized: false },
      }],
    }, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--skip-claude-reinstall']);

    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    const claude = stage.surfaceResults.find((row) => row.surface === 'claude');
    const codex = stage.surfaceResults.find((row) => row.surface === 'codex-native');
    assert.strictEqual(stage.schemaVersion, 2, JSON.stringify(stage));
    assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
    assert.deepStrictEqual(stage.surfaceResults.map((row) => row.surface), ['claude', 'codex-native']);
    assert.strictEqual(claude.status, 'NOT_RUN', JSON.stringify(claude));
    assert.strictEqual(claude.installationEvidence.status, 'BLOCKED', JSON.stringify(claude));
    assert.strictEqual(claude.runtimeEvidence.status, 'NOT_RUN', JSON.stringify(claude));
    assert.strictEqual(codex.installationEvidence.status, 'PASS', JSON.stringify(codex));
    assert.ok(stage.acceptance.requiredChecks.some((check) => (
      check.id === 'requirement.claude-install' && check.status === 'BLOCKED'
    )), JSON.stringify(stage.acceptance));
    assert.ok(stage.acceptance.requiredChecks.some((check) => (
      check.id === 'install.codex-native' && check.status === 'PASS'
    )), JSON.stringify(stage.acceptance));
    assert.strictEqual(fs.existsSync(log), false, 'requirements restriction resolved or invoked Claude');
  });
});

test('withConsumerGateBin removes the stub PATH dir after success', () => {
  let captured;
  const result = withConsumerGateBin((bin) => {
    captured = bin;
    assert.ok(fs.existsSync(bin));
    fs.writeFileSync(path.join(bin, 'marker'), 'x');
    return 'ok';
  });
  assert.strictEqual(result, 'ok');
  assert.ok(captured);
  assert.ok(!fs.existsSync(captured), `leftover stub dir: ${captured}`);
});

test('withConsumerGateBin removes the stub PATH dir after a thrown error', () => {
  let captured;
  assert.throws(() => {
    withConsumerGateBin((bin) => {
      captured = bin;
      throw new Error('boom');
    });
  }, /boom/);
  assert.ok(captured);
  assert.ok(!fs.existsSync(captured), `leftover stub dir after throw: ${captured}`);
});

test('records the resolved Claude CLI version in consumer evidence', () => {
  withConsumerGateBin((bin) => {
    const version = '2.1.274 (Claude Code)';
    const installedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-installed-cache-'));
    try {
      mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '${version}'; exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace add" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then echo '[{"id":"dhpk@dhpk","version":"${REAL_VERSION}","scope":"project","installPath":"${installedRoot}"}]'; exit 0; fi
if [ "$1 $2" = "plugin uninstall" ] || [ "$1 $2 $3" = "plugin marketplace remove" ]; then exit 0; fi
exit 0
`);
      const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
      const stage = JSON.parse(res.stdout);
      const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
      assert.strictEqual(claude.status, 'PASS', JSON.stringify(stage));
      assert.strictEqual(claude.adapter.version, version, JSON.stringify(claude));
      assert.deepStrictEqual(claude.versionDiscovery, {
        cmd: 'claude --version',
        status: 'PASS',
        exitCode: 0,
        version,
      });
      assert.ok(stage.commands.some((command) => command.claudeVersion === version), JSON.stringify(stage.commands));
    } finally {
      fs.rmSync(installedRoot, { recursive: true, force: true });
    }
  });
});

test('records unavailable Claude CLI discovery without inventing a version', () => {
  const res = runCli({ PATH: NODE_BASH_ONLY_PATH }, ['--surface', 'claude-core']);
  assert.strictEqual(res.status, 1, `${res.stdout}\n${res.stderr}`);
  const stage = JSON.parse(res.stdout);
  const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
  assert.strictEqual(stage.verdict, 'BLOCKED');
  assert.strictEqual(stage.acceptance.verdict, 'BLOCKED');
  assert.strictEqual(claude.status, 'UNAVAILABLE', JSON.stringify(stage));
  assert.strictEqual(claude.adapter.version, null, JSON.stringify(claude));
  assert.strictEqual(claude.versionDiscovery.status, 'UNAVAILABLE', JSON.stringify(claude));
  assert.strictEqual(claude.versionDiscovery.version, null, JSON.stringify(claude));
  assert.ok(claude.versionDiscovery.diagnostic, JSON.stringify(claude));
});

test('fails closed on malformed Claude CLI version output', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-argv.log');
    mkBinStub(bin, 'claude', `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = "--version" ]; then echo 'version unavailable'; exit 0; fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const stage = JSON.parse(res.stdout);
    const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
    assert.strictEqual(claude.status, 'FAIL', JSON.stringify(stage));
    assert.strictEqual(claude.adapter.version, null, JSON.stringify(claude));
    assert.strictEqual(claude.versionDiscovery.status, 'FAIL', JSON.stringify(claude));
    assert.strictEqual(claude.versionDiscovery.version, null, JSON.stringify(claude));
    assert.match(claude.versionDiscovery.diagnostic, /version|format|malformed/i);
    assert.strictEqual(fs.readFileSync(log, 'utf8').trim(), '--version');
  });
});

test('records a failed Claude CLI version command explicitly', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'version probe failed' >&2; exit 7; fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const stage = JSON.parse(res.stdout);
    const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
    assert.strictEqual(claude.status, 'FAIL', JSON.stringify(stage));
    assert.strictEqual(claude.adapter.version, null, JSON.stringify(claude));
    assert.strictEqual(claude.versionDiscovery.status, 'FAIL', JSON.stringify(claude));
    assert.strictEqual(claude.versionDiscovery.exitCode, 7, JSON.stringify(claude));
    assert.strictEqual(claude.versionDiscovery.version, null, JSON.stringify(claude));
  });
});

test('retains Claude CLI version evidence when a consumer probe fails', () => {
  withConsumerGateBin((bin) => {
    const version = '2.1.274 (Claude Code)';
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '${version}'; exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace add" ]; then exit 1; fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const stage = JSON.parse(res.stdout);
    const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
    assert.strictEqual(claude.status, 'FAIL', JSON.stringify(stage));
    assert.strictEqual(claude.adapter.version, version, JSON.stringify(claude));
    assert.strictEqual(claude.versionDiscovery.status, 'PASS', JSON.stringify(claude));
    assert.ok(claude.reasons.some((reason) => /marketplace add/i.test(reason)), JSON.stringify(claude));
  });
});

test('--evidence is an unknown argument and the named file never reaches the output', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-evidence-'));
  const supplied = path.join(directory, 'evidence.json');
  const marker = 'EVIDENCE-CONTENT-MARKER';
  try {
    fs.writeFileSync(supplied, marker);
    for (const extraArgs of [['--evidence', supplied], ['--evidence']]) {
      const res = runCli({ PATH: NODE_BASH_ONLY_PATH }, extraArgs);
      assert.strictEqual(res.status, 2, `${res.stdout}\n${res.stderr}`);
      assert.match(res.stderr, /unknown argument '--evidence'/);
      assert.doesNotMatch(`${res.stdout}\n${res.stderr}`, new RegExp(marker));
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('bounded evidence reader rejects symlink, FIFO and oversized inputs', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-evidence-reader-'));
  const target = path.join(directory, 'target.json');
  const link = path.join(directory, 'link.json');
  const fifo = path.join(directory, 'fifo.json');
  const oversized = path.join(directory, 'oversized.json');
  try {
    fs.writeFileSync(target, '{}');
    fs.symlinkSync(target, link);
    const created = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
    assert.strictEqual(created.status, 0, created.stdout + created.stderr);
    fs.writeFileSync(oversized, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
    assert.strictEqual(readConsumerEvidenceFileBounded(target).toString('utf8'), '{}');
    assert.throws(() => readConsumerEvidenceFileBounded(link), /physical regular file/);
    assert.throws(() => readConsumerEvidenceFileBounded(fifo), /physical regular file/);
    assert.throws(() => readConsumerEvidenceFileBounded(oversized), /4 MiB size bound/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function listRepositoryFiles() {
  const listed = spawnSync('git', ['-C', ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr || listed.error}`);
  return listed.stdout.split('\0').filter(Boolean);
}

// Copies a fixed file list rather than walking the live root: other test files
// running in parallel create and delete repo-root scratch dirs
// (`.agents-skills-*`), and a tree walk that lists one then lstat()s it after
// deletion fails with ENOENT (#1284). An entry that vanishes between listing
// and copying is such a scratch path, so it is skipped.
function copyRepositoryTree(destination, { listFiles = listRepositoryFiles } = {}) {
  for (const relative of listFiles()) {
    if (relative.startsWith('.dhpk-')) continue;
    const source = path.join(ROOT, relative);
    const target = path.join(destination, relative);
    let stat;
    try {
      stat = fs.lstatSync(source);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      if (stat.isSymbolicLink()) {
        fs.symlinkSync(fs.readlinkSync(source), target);
      } else {
        fs.copyFileSync(source, target);
        fs.chmodSync(target, stat.mode & 0o7777);
      }
    } catch (error) {
      if (error.code === 'ENOENT' && !fs.existsSync(source)) continue;
      throw error;
    }
  }
}

test('copyRepositoryTree copies a fixed file list and skips entries that vanished before copying', () => {
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-copy-'));
  try {
    copyRepositoryTree(destination, {
      listFiles: () => ['package.json', 'scripts/release/release-verify.sh', '.agents-skills-validate-gone/x', '.dhpk-local/state.json'],
    });
    assert.deepStrictEqual(fs.readdirSync(destination).sort(), ['package.json', 'scripts']);
    assert.strictEqual(fs.readFileSync(path.join(destination, 'package.json'), 'utf8'), fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const script = path.join(destination, 'scripts', 'release', 'release-verify.sh');
    assert.strictEqual(fs.statSync(script).mode & 0o777, fs.statSync(path.join(ROOT, 'scripts', 'release', 'release-verify.sh')).mode & 0o777, 'file modes must survive the copy');
  } finally {
    fs.rmSync(destination, { recursive: true, force: true });
  }
});

run('consumer-gate-cli');
