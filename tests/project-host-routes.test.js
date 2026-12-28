'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const { makeTempDir } = require('./_lib/temp-dir');
const { snapshot: snapshotTree } = require('./_lib/adapter-journal-sweep');
const { failures } = require('../scripts/release/native-route-gate');
const { validateEvidence } = require('../scripts/maintainer/native-route/evidence');
const { collectFileMapClosure } = require('../scripts/lib/installer-modules');
const policy = require('../scripts/lib/shared-projection-bindings');
const { projectOverlapsSource, projectIsSource } = require('../scripts/lib/host-observation');

// --- native route gate ---

// Release gate over manifests/native-route-evidence.json: only the result and
// the date of each native Host decide, and no text of the file is printed.

const ROOT = path.join(__dirname, '..');
const GATE = path.join(ROOT, 'scripts', 'release', 'native-route-gate.js');
const EVIDENCE = path.join(ROOT, 'manifests', 'native-route-evidence.json');
const HOSTS = ['codex', 'agy', 'grok'];
const MARKER = 'UNTRUSTED-TEXT-MARKER';
const DAY_MS = 24 * 60 * 60 * 1000;
// Late in the UTC day, and shortly after the end of February.
const NOW = new Date('2026-03-15T23:59:59Z');

function daysAgo(days) {
  return new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
}

function runGate(args) {
  const res = spawnSync(process.execPath, [GATE, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: res.status, output: `${res.stdout}${res.stderr}` };
}

// A copy of the tracked evidence with every Host record dated `date`.
function withEvidence(date, mutate, fn) {
  const dir = makeTempDir('dhpk-native-route-gate-');
  try {
    const file = path.join(dir, 'evidence.json');
    const evidence = JSON.parse(fs.readFileSync(EVIDENCE, 'utf8'));
    for (const host of HOSTS) evidence.hosts[host].date = date;
    const content = mutate(evidence);
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(evidence));
    return fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function withCopy(mutate, fn) {
  return withEvidence(daysAgo(0), mutate, (file) => fn(runGate(['--file', file])));
}

function judge(host, date) {
  return withEvidence('2026-03-15', (evidence) => { evidence.hosts[host].date = date; },
    (file) => failures(file, NOW));
}

function assertOnlyNames(output, host) {
  for (const other of HOSTS.filter((name) => name !== host)) {
    assert.ok(!output.includes(other), `${other} must not be named: ${output}`);
  }
  assert.ok(output.includes(host), `${host} must be named: ${output}`);
}

test('the tracked evidence passes on the date of each record', () => {
  const { hosts } = JSON.parse(fs.readFileSync(EVIDENCE, 'utf8'));
  for (const host of HOSTS) {
    const found = failures(EVIDENCE, new Date(`${hosts[host].date}T00:00:00Z`));
    assert.deepStrictEqual(found.filter((line) => line.startsWith(`${host}:`)), []);
  }
});

test('the command line reads the tracked file by default and an explicit copy', () => {
  // The tracked records age, so only the age may fail here.
  const tracked = runGate([]);
  assert.ok([0, 1].includes(tracked.status), tracked.output);
  assert.doesNotMatch(tracked.output, /cannot be read|not valid JSON|no Host records|no record|not PASS|no valid date/);
  withCopy(() => undefined, (copy) => assert.strictEqual(copy.status, 0, copy.output));
});

test('the command line fails on an old record', () => {
  withCopy((evidence) => { evidence.hosts.agy.date = daysAgo(40); }, (res) => {
    assert.strictEqual(res.status, 1, res.output);
    assertOnlyNames(res.output, 'agy');
  });
});

test('a record of 30 days or of one day in the future passes', () => {
  for (const date of ['2026-02-13', '2026-03-16']) {
    assert.deepStrictEqual(judge('codex', date), [], date);
  }
});

for (const host of HOSTS) {
  test(`a record of 31 days names ${host} and its probe command`, () => {
    const found = judge(host, '2026-02-12');
    assert.deepStrictEqual(found, [
      `${host}: the evidence is more than 30 days old; run node scripts/maintainer/native-route-probe.js --host ${host} --write`,
    ]);
    assertOnlyNames(found.join('\n'), host);
  });
}

test('a record without a valid date fails', () => {
  const invalid = [undefined, 20260315, null, '', '2026-3-15', '2026-03-15T00:00:00Z', '2026-02-30', '2026-13-01', '2026-03-17'];
  for (const date of invalid) {
    assert.deepStrictEqual(judge('agy', date), ['agy: no valid date'], String(date));
  }
});

// #2542: the record of the retired Cursor CLI ran out on 2027-01-23.
test('fresh codex and agy records pass at a date after 2027-01-23', () => {
  const found = withEvidence('2027-02-20', () => undefined,
    (file) => failures(file, new Date('2027-03-01T00:00:00Z')));
  assert.deepStrictEqual(found, []);
});

test('the tracked evidence holds no cursor record, and one is refused as an unknown Host', () => {
  const evidence = JSON.parse(fs.readFileSync(EVIDENCE, 'utf8'));
  assert.deepStrictEqual(Object.keys(evidence.hosts), HOSTS);
  evidence.hosts.cursor = evidence.hosts.codex;
  assert.deepStrictEqual(validateEvidence(evidence), ['unknown Host: cursor']);
});

for (const host of HOSTS) {
  test(`a FAIL record fails the gate and names ${host}`, () => {
    withCopy((evidence) => { evidence.hosts[host].result = 'FAIL'; }, (res) => {
      assert.strictEqual(res.status, 1, res.output);
      assertOnlyNames(res.output, host);
    });
  });

  test(`a removed record fails the gate and names ${host}`, () => {
    withCopy((evidence) => { delete evidence.hosts[host]; }, (res) => {
      assert.strictEqual(res.status, 1, res.output);
      assertOnlyNames(res.output, host);
    });
  });
}

test('the gate prints no text of the evidence file', () => {
  withCopy((evidence) => {
    evidence.hosts.codex.result = MARKER;
    evidence.hosts.codex.clientVersion = MARKER;
    evidence.hosts.agy.date = MARKER;
    evidence.hosts[MARKER] = { result: 'FAIL' };
  }, (res) => {
    assert.strictEqual(res.status, 1, res.output);
    assert.ok(!res.output.includes(MARKER), res.output);
  });
});

test('results other than those of the native Hosts do not decide', () => {
  withCopy((evidence) => {
    evidence.hosts.codex.checks[0].result = 'FAIL';
    evidence.hosts.other = { result: 'FAIL' };
  }, (res) => assert.strictEqual(res.status, 0, res.output));
});

test('a malformed file fails without quoting it', () => {
  for (const content of [`{ ${MARKER}`, 'null', '[]', `"${MARKER}"`, '{}', `{"hosts":"${MARKER}"}`]) {
    withCopy(() => content, (res) => {
      assert.strictEqual(res.status, 1, `${content}: ${res.output}`);
      assert.ok(!res.output.includes(MARKER), res.output);
    });
  }
});

test('an unreadable file fails', () => {
  const dir = makeTempDir('dhpk-native-route-gate-');
  try {
    for (const file of [path.join(dir, 'absent.json'), dir]) {
      const res = runGate(['--file', file]);
      assert.strictEqual(res.status, 1, res.output);
      assert.match(res.output, /cannot be read/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a usage error never passes', () => {
  for (const args of [['--file'], ['--unknown']]) assert.strictEqual(runGate(args).status, 2, args.join(' '));
});

// --- native shared skill install ---

const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'install-native-shared-skills.js');
const FAIL = 'FAIL [install-native-shared-skills]: ';
const USAGE = 'usage: install-native-shared-skills.js recover --project-root <dir> [--json]';

const tmpDir = (prefix = 'dhpk-native-shared-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rm = (...dirs) => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
const invoke = (args, cwd = ROOT) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', timeout: 20000 });
const expectCli = (result, status = 0) => assert.strictEqual(result.status, status, `${result.stdout}\n${result.stderr}`);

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
    } finally {
      rm(held.projectRoot);
    }
  }
});

test('testCliRecover_projectWithoutJournal_reportsAbsentAndWritesNothing', () => {
  const projectRoot = tmpDir();
  try {
    const text = invoke(['recover', '--project-root', projectRoot]);
    expectCli(text);
    assert.strictEqual(text.stdout, 'install-native-shared-skills: recover: ABSENT\n');
    assert.strictEqual(text.stderr, '');
    const json = invoke(['recover', '--project-root', projectRoot, '--json']);
    expectCli(json);
    assert.strictEqual(json.stdout, '{"ok":true,"state":"ABSENT","code":null,"message":null}\n');
    assert.deepStrictEqual(fs.readdirSync(projectRoot), []);
  } finally {
    rm(projectRoot);
  }
});

test('testCliAction_retiredOrUnknown_failsWithUsageAndWritesNothing', () => {
  const projectRoot = tmpDir();
  const target = ['--project-root', projectRoot];
  const unknownAction = (word) => `unknown action: ${word}; ${USAGE}`;
  const cases = [
    ...['install', 'update', 'uninstall', 'classify', 'commit', 'abort', 'repair']
      .map((word) => [[word, ...target], unknownAction(word)]),
    ...['--source', '--host', '--selected-id', '--update', '--consumer-evidence', '--hold', '--transaction']
      .map((option) => [['recover', ...target, option, 'x'], `unknown argument: ${option}`]),
    [[], USAGE],
    [['--json'], USAGE],
    [target, USAGE],
    [['recover'], USAGE],
    [['recover', '--project-root'], USAGE],
    [['install', '--source', 'x'], unknownAction('install')],
    [['--source', 'x', 'install'], 'unknown argument: --source'],
  ];
  try {
    for (const [args, message] of cases) {
      const label = args.join(' ');
      const result = invoke(args, projectRoot);
      expectCli(result, 1);
      assert.strictEqual(result.stderr, `${FAIL}${message}\n`, label);
      assert.strictEqual(result.stdout, '', label);
      assert.deepStrictEqual(fs.readdirSync(projectRoot), [], label);
    }
  } finally {
    rm(projectRoot);
  }
});

// --- project agent host binding policy ---

const V3 = 'dhpk.project-agent-projection-receipt.v3';
const DIGEST = 'a'.repeat(64);

function selected(...pairs) {
  return pairs.map(([stableId, name]) => ({ stableId, name }));
}

function enabledProvision(identities, overrides = {}) {
  return {
    schema: 'dhpk.claude-plugin-provision.v1',
    status: 'ENABLED',
    source: 'claude-plugin-list',
    pluginId: 'dhpk@dhpk',
    pluginVersion: '1.0.0',
    catalogDigest: DIGEST,
    providedIdentities: identities,
    ...overrides,
  };
}

function descriptor(ids) {
  return {
    schema: 'dhpk.claude-plugin-provision.v1',
    status: 'ENABLED',
    pluginId: 'dhpk@dhpk',
    pluginVersion: '1.0.0',
    catalogDigest: DIGEST,
    pluginProvidedStableIds: ids,
  };
}

function previousReceiptWith(ids, extra = {}) {
  return {
    schema: V3,
    entries: [
      { stableId: 'tdd', name: 'tdd-workflow', ...(ids.includes('tdd') ? { claudePluginProvided: true } : {}) },
      { stableId: 'local-only', name: 'local-only', ...(ids.includes('local-only') ? { claudePluginProvided: true } : {}) },
    ],
    hostBindings: {
      claude: {
        emittedStableIds: ['local-only', 'tdd'],
        selectedStableIds: ['local-only', 'tdd'],
        ...(ids.length > 0 ? { pluginProvision: descriptor(ids) } : {}),
      },
    },
    ...extra,
  };
}

const SELECTION = selected(['tdd', 'tdd-workflow'], ['local-only', 'local-only']);

test('testPlan_enabledProvidedId_withdrawn', () => {
  const plan = policy.planClaudePluginWithdrawals({
    provision: enabledProvision([{ stableId: 'tdd', name: 'tdd-workflow' }]),
    previousReceipt: null,
    claudeSelectedEntries: SELECTION,
  });
  assert.strictEqual(plan.mode, 'observed');
  assert.deepStrictEqual(plan.withdrawnStableIds, ['tdd']);
  assert.strictEqual(plan.guardNewActivation, false);
  assert.deepStrictEqual(plan.descriptor, descriptor(['tdd']));
});

test('testPlan_enabledNotProvided_published', () => {
  const plan = policy.planClaudePluginWithdrawals({
    provision: enabledProvision([{ stableId: 'something-else', name: 'something-else' }]),
    previousReceipt: null,
    claudeSelectedEntries: SELECTION,
  });
  assert.deepStrictEqual(plan.withdrawnStableIds, []);
  assert.strictEqual(plan.descriptor, null);
});

test('testPlan_moduleEntityNeverWithdrawn', () => {
  const plan = policy.planClaudePluginWithdrawals({
    provision: enabledProvision([{ stableId: 'tdd', name: 'tdd-workflow' }]),
    previousReceipt: null,
    claudeSelectedEntries: [{ entityKind: 'module', stableId: 'tdd', name: 'tdd-workflow' }],
  });
  assert.deepStrictEqual(plan.withdrawnStableIds, []);
});

test('testPlan_sameNameDifferentIdentity_publishedAndReported', () => {
  const plan = policy.planClaudePluginWithdrawals({
    provision: enabledProvision([{ stableId: 'other-id', name: 'tdd-workflow' }]),
    previousReceipt: null,
    claudeSelectedEntries: SELECTION,
  });
  assert.deepStrictEqual(plan.withdrawnStableIds, []);
  assert.strictEqual(plan.conflicts.length, 1);
  assert.strictEqual(plan.conflicts[0].reason, 'SAME_NAME_DIFFERENT_IDENTITY');
  assert.strictEqual(plan.conflicts[0].name, 'tdd-workflow');
});

test('testPlan_pluginNameDiffers_withdrawnAndReportedAsInformational', () => {
  const plan = policy.planClaudePluginWithdrawals({
    provision: enabledProvision([{ stableId: 'tdd', name: 'tdd-renamed' }]),
    previousReceipt: null,
    claudeSelectedEntries: SELECTION,
  });
  assert.deepStrictEqual(plan.withdrawnStableIds, ['tdd']);
  assert.deepStrictEqual(plan.conflicts.map((conflict) => conflict.reason), ['PLUGIN_NAME_DIFFERS']);
});

test('testPlan_disabledAfterWithdraw_restores', () => {
  for (const status of ['DISABLED', 'NOT_APPLICABLE', 'ABSENT', 'INACTIVE']) {
    const plan = policy.planClaudePluginWithdrawals({
      provision: { status },
      previousReceipt: previousReceiptWith(['tdd']),
      claudeSelectedEntries: SELECTION,
    });
    assert.strictEqual(plan.mode, 'observed', status);
    assert.deepStrictEqual(plan.withdrawnStableIds, [], status);
    assert.strictEqual(plan.descriptor, null, status);
    assert.strictEqual(plan.guardNewActivation, false, status);
  }
});

test('testPlan_omittedProvision_carriesPreviousFlags', () => {
  const plan = policy.planClaudePluginWithdrawals({
    provision: undefined,
    previousReceipt: previousReceiptWith(['tdd']),
    claudeSelectedEntries: SELECTION,
  });
  assert.strictEqual(plan.mode, 'carry-forward');
  assert.deepStrictEqual(plan.withdrawnStableIds, ['tdd']);
  assert.strictEqual(plan.guardNewActivation, false);
  assert.deepStrictEqual(plan.descriptor, descriptor(['tdd']));
});

test('testPlan_omittedProvision_dropsFlagsForDeselectedIds', () => {
  const plan = policy.planClaudePluginWithdrawals({
    provision: undefined,
    previousReceipt: previousReceiptWith(['tdd']),
    claudeSelectedEntries: selected(['local-only', 'local-only']),
  });
  assert.deepStrictEqual(plan.withdrawnStableIds, []);
  assert.strictEqual(plan.descriptor, null);
});

test('testPlan_unknown_carriesForwardWithGuard', () => {
  const plan = policy.planClaudePluginWithdrawals({
    provision: { status: 'UNKNOWN', reason: 'CLAUDE_CLI_FAILED' },
    previousReceipt: previousReceiptWith(['tdd']),
    claudeSelectedEntries: SELECTION,
  });
  assert.strictEqual(plan.mode, 'carry-forward');
  assert.deepStrictEqual(plan.withdrawnStableIds, ['tdd']);
  assert.strictEqual(plan.guardNewActivation, true);
  assert.strictEqual(plan.reason, 'CLAUDE_CLI_FAILED');
});

test('testPlan_cliNotInstalledWithoutPriorWithdrawals_behavesLikeAbsent', () => {
  const plan = policy.planClaudePluginWithdrawals({
    provision: { status: 'CLI_NOT_INSTALLED' },
    previousReceipt: previousReceiptWith([]),
    claudeSelectedEntries: SELECTION,
  });
  assert.strictEqual(plan.mode, 'observed');
  assert.strictEqual(plan.guardNewActivation, false);
  assert.deepStrictEqual(plan.withdrawnStableIds, []);
});

test('testPlan_cliNotInstalledWithPriorWithdrawals_guards', () => {
  const plan = policy.planClaudePluginWithdrawals({
    provision: { status: 'CLI_NOT_INSTALLED' },
    previousReceipt: previousReceiptWith(['tdd']),
    claudeSelectedEntries: SELECTION,
  });
  assert.strictEqual(plan.mode, 'carry-forward');
  assert.strictEqual(plan.guardNewActivation, true);
  assert.deepStrictEqual(plan.withdrawnStableIds, ['tdd']);
});

test('testClaudeBindingEntries_filtersFlaggedEntries', () => {
  const entries = [
    { stableId: 'a', name: 'a', claudePluginProvided: true },
    { stableId: 'b', name: 'b' },
  ];
  assert.deepStrictEqual(policy.claudeProjectBindingEntries(entries).map((entry) => entry.stableId), ['b']);
  // The flag lives on the source entries; the candidate list may be a derived copy.
  assert.deepStrictEqual(
    policy.claudeProjectBindingEntries([{ stableId: 'a', name: 'a' }, { stableId: 'b', name: 'b' }], entries)
      .map((entry) => entry.stableId),
    ['b'],
  );
});

function validReceipt(ids = ['tdd']) {
  return previousReceiptWith(ids);
}

test('testValidateProvision_validFlagsAndDescriptor_accepted', () => {
  assert.doesNotThrow(() => policy.validateClaudePluginProvision(validReceipt(['tdd'])));
  assert.doesNotThrow(() => policy.validateClaudePluginProvision(validReceipt([])));
});

test('testValidateProvision_flagWithoutDescriptor_rejected', () => {
  const receipt = validReceipt(['tdd']);
  delete receipt.hostBindings.claude.pluginProvision;
  assert.throws(() => policy.validateClaudePluginProvision(receipt), /Claude plugin provision/);
});

test('testValidateProvision_descriptorWithoutFlags_rejected', () => {
  const receipt = validReceipt([]);
  receipt.hostBindings.claude.pluginProvision = descriptor(['tdd']);
  assert.throws(() => policy.validateClaudePluginProvision(receipt), /Claude plugin provision/);
});

test('testValidateProvision_descriptorIdsDisagreeWithFlags_rejected', () => {
  const receipt = validReceipt(['tdd']);
  receipt.hostBindings.claude.pluginProvision = descriptor(['local-only']);
  assert.throws(() => policy.validateClaudePluginProvision(receipt), /Claude plugin provision/);
});

test('testValidateProvision_flagNotTrue_rejected', () => {
  const receipt = validReceipt(['tdd']);
  receipt.entries[0].claudePluginProvided = 'yes';
  assert.throws(() => policy.validateClaudePluginProvision(receipt), /Claude plugin provision/);
});

test('testValidateProvision_flagOutsideClaudeBinding_rejected', () => {
  const receipt = validReceipt(['tdd']);
  receipt.hostBindings.claude.emittedStableIds = ['local-only'];
  receipt.hostBindings.claude.selectedStableIds = ['local-only'];
  assert.throws(() => policy.validateClaudePluginProvision(receipt), /Claude plugin provision/);
});

test('testValidateProvision_malformedDescriptor_rejected', () => {
  for (const mutate of [
    (value) => { value.status = 'DISABLED'; },
    (value) => { value.catalogDigest = 'nope'; },
    (value) => { value.pluginId = 'other@x'; },
    (value) => { value.pluginVersion = ''; },
  ]) {
    const receipt = validReceipt(['tdd']);
    mutate(receipt.hostBindings.claude.pluginProvision);
    assert.throws(() => policy.validateClaudePluginProvision(receipt), /Claude plugin provision/);
  }
});

test('testValidateProvision_legacyReceiptFlags_rejected', () => {
  const receipt = validReceipt(['tdd']);
  receipt.schema = 'dhpk.project-agent-projection-receipt.v2';
  assert.throws(() => policy.validateClaudePluginProvision(receipt), /Claude plugin provision/);
  const unflagged = validReceipt([]);
  unflagged.schema = 'dhpk.project-agent-projection-receipt.v2';
  assert.doesNotThrow(() => policy.validateClaudePluginProvision(unflagged));
});

test('testBindingsModule_staticRequireClosure_excludesPublisher', () => {
  const root = path.resolve(__dirname, '..');
  const files = {
    has: (id) => fs.existsSync(path.join(root, id)),
    get: (id) => ({ content: fs.readFileSync(path.join(root, id)) }),
  };
  const closure = collectFileMapClosure(files, ['scripts/lib/shared-projection-bindings.js']);
  assert.strictEqual(closure.includes('scripts/lib/project-agent-projection-publisher.js'), false);
  for (const name of ['syncHostSkillBindings', 'unbindHostSkills', 'recoverSharedProjection']) {
    assert.strictEqual(Object.hasOwn(policy, name), false, `${name} belongs to shared-projection-lifecycle.js`);
  }
});

// --- project source overlap ---

test('testProjectOverlapsSource_equalPaths_returnsTrue', () => {
  const dir = makeTempDir('dhpk-overlap-equal-');
  const source = path.join(dir, 'repo');
  fs.mkdirSync(source, { recursive: true });
  assert.strictEqual(projectOverlapsSource(source, source), true);
});

test('testProjectOverlapsSource_projectInsideSource_returnsTrue', () => {
  const dir = makeTempDir('dhpk-overlap-inside-');
  const source = path.join(dir, 'repo');
  const nested = path.join(source, 'packages', 'sub');
  fs.mkdirSync(nested, { recursive: true });
  assert.strictEqual(projectOverlapsSource(nested, source), true);
});

test('testProjectOverlapsSource_projectOutsideSource_returnsFalse', () => {
  const dir = makeTempDir('dhpk-overlap-outside-');
  const source = path.join(dir, 'repo');
  const other = path.join(dir, 'consumer');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  assert.strictEqual(projectOverlapsSource(other, source), false);
});

test('testProjectOverlapsSource_symlinkedPath_returnsExpectedOverlap', () => {
  const dir = makeTempDir('dhpk-overlap-symlink-');
  const source = path.join(dir, 'repo');
  const outside = path.join(dir, 'outside');
  const linkToSource = path.join(dir, 'repo-link');
  const linkToOutside = path.join(dir, 'outside-link');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(source, linkToSource);
  fs.symlinkSync(outside, linkToOutside);
  assert.strictEqual(projectOverlapsSource(linkToSource, source), true);
  assert.strictEqual(projectOverlapsSource(source, linkToSource), true);
  assert.strictEqual(projectOverlapsSource(linkToOutside, source), false);
});

test('testProjectOverlapsSource_projectIsParentOfSource_returnsTrue', () => {
  const dir = makeTempDir('dhpk-overlap-parent-');
  const source = path.join(dir, 'workspace', 'dhpk');
  fs.mkdirSync(source, { recursive: true });
  assert.strictEqual(projectOverlapsSource(path.join(dir, 'workspace'), source), true);
});

test('testProjectOverlapsSource_nonExistentPath_returnsDefinedResultWithoutThrowing', () => {
  const dir = makeTempDir('dhpk-overlap-missing-');
  const source = path.join(dir, 'repo');
  fs.mkdirSync(source, { recursive: true });
  assert.strictEqual(projectOverlapsSource(path.join(dir, 'does-not-exist'), source), false);
  assert.strictEqual(projectOverlapsSource(path.join(source, 'missing-child'), source), true);
  assert.strictEqual(projectOverlapsSource(path.join(dir, 'missing-a'), path.join(dir, 'missing-b')), false);
});

test('testProjectOverlapsSource_invalidAndRootPaths_returnsExpectedWithoutThrowing', () => {
  const dir = makeTempDir('dhpk-overlap-invalid-');
  const source = path.join(dir, 'repo');
  fs.mkdirSync(source, { recursive: true });
  assert.strictEqual(projectOverlapsSource(undefined, source), false);
  assert.strictEqual(projectOverlapsSource(source, undefined), false);
  assert.strictEqual(projectOverlapsSource('', source), false);
  assert.strictEqual(projectOverlapsSource('/', source), true);
});

test('testProjectIsSource_strictRealpathEquality_returnsTrueOnlyForSameDirectory', () => {
  const dir = makeTempDir('dhpk-is-source-');
  const parent = path.join(dir, 'workspace');
  const source = path.join(parent, 'repo');
  const child = path.join(source, 'nested');
  const sibling = path.join(parent, 'repo-other');
  const linkToSource = path.join(dir, 'repo-link');
  fs.mkdirSync(child, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  fs.symlinkSync(source, linkToSource);

  assert.strictEqual(projectIsSource(source, source), true);
  assert.strictEqual(projectIsSource(linkToSource, source), true);
  assert.strictEqual(projectIsSource(source, linkToSource), true);
  assert.strictEqual(projectIsSource(parent, source), false);
  assert.strictEqual(projectIsSource(child, source), false);
  assert.strictEqual(projectIsSource(sibling, source), false);
  assert.strictEqual(projectIsSource(path.join(dir, 'does-not-exist'), source), false);
  assert.strictEqual(projectIsSource(undefined, source), false);
  assert.strictEqual(projectIsSource(source, undefined), false);
  assert.strictEqual(projectIsSource('', source), false);
  assert.strictEqual(projectIsSource(source, ''), false);
});

run('project-host-routes');
