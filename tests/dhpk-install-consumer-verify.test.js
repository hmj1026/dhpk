'use strict';

// Behavioral tests for top-level `dhpk-install verify` (structural phase, #1861).

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const {
  UPGRADE_PLAN_PHASES,
  buildUpgradePlan,
  consumerVerifyReport,
  formatConsumerVerifyReport,
  SEVERITY_CLASSIFICATION,
} = require('../scripts/lib/dhpk-install-consumer-verify');
const { completeSurfaceRemediation } = require('../scripts/lib/dhpk-install-status-remediation');
const { remediation } = require('../scripts/lib/plan-boundary-envelope');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function writeFile(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
}

function writeJson(file, value) {
  writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

function runInstallCli(args, { home, codexHome, binDir, env = {}, cwd = ROOT } = {}) {
  const pathEnv = binDir ? `${binDir}:/usr/bin:/bin` : '/usr/bin:/bin';
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      ...(home ? { HOME: home } : {}),
      ...(codexHome ? { CODEX_HOME: codexHome } : {}),
      ...(home ? { DHPK_INSTALL_HISTORY_FILE: path.join(home, 'history.jsonl') } : {}),
      PATH: pathEnv,
      ...env,
    },
  });
}

function parseJson(result, label) {
  assert.strictEqual(result.error, undefined, `${label}: ${result.stderr}`);
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    assert.fail(`${label}: expected JSON stdout (${error.message})\nstatus=${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
  return null;
}

function setupCleanEnv(label) {
  const root = makeTempDir(`dhpk-consumer-verify-${label}-`);
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const codexHome = path.join(home, '.codex');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { root, project, home, codexHome };
}

function setupStaleCursor(label) {
  const fixture = setupCleanEnv(label);
  const { project } = fixture;
  const install = runInstallCli([
    'cursor', 'install', '--project-root', project, '--mode', 'copy', '--skill', 'harness-setup', '--yes',
  ], fixture);
  assert.strictEqual(install.status, 0, `${install.stderr}\n${install.stdout}`);

  const receiptPath = path.join(project, '.cursor', '.dhpk-installed.json');
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  receipt.selectionFingerprint = 'stale-receipt-test';
  writeJson(receiptPath, receipt);
  return fixture;
}

test('testConsumerVerify_StaleProjectReceipt_ListsUpgradeRequiredAndExitsNonZero', () => {
  const fixture = setupStaleCursor('stale-receipt');
  const res = runInstallCli([
    'verify', '--project-root', fixture.project, '--offline', '--json',
  ], fixture);
  assert.strictEqual(res.status, 1, `expected drift exit 1, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  const report = parseJson(res, 'stale project receipt');
  assert.strictEqual(report.schema, 'dhpk.consumer-verify.v1');
  assert.strictEqual(report.consumerProbe, 'NOT_RUN');
  assert.strictEqual(report.structural.pass, false);
  assert.strictEqual(report.structural.verdict, 'DRIFT');
  assert.ok(
    report.classified.upgradeRequired.some((item) => item.surface === 'cursor' && item.code === 'SURFACE_STALE'),
    `expected cursor SURFACE_STALE in upgradeRequired: ${JSON.stringify(report.classified.upgradeRequired)}`,
  );
});

test('testConsumerVerify_AllCurrent_PassesWithNotRunProbe', () => {
  const { project, home, codexHome } = setupCleanEnv('all-current');
  const cacheInstall = path.join(home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', SOURCE_VERSION);
  writeJson(path.join(cacheInstall, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: SOURCE_VERSION });
  writeJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'dhpk@dhpk': [{
        scope: 'user',
        installPath: cacheInstall,
        version: SOURCE_VERSION,
        gitCommitSha: 'a'.repeat(40),
      }],
    },
  });
  writeJson(path.join(home, '.claude', 'settings.json'), {
    enabledPlugins: { 'dhpk@dhpk': true },
  });

  const res = runInstallCli([
    'verify', '--project-root', project, '--offline', '--json',
  ], { home, codexHome });
  assert.strictEqual(res.status, 0, `${res.stderr}\n${res.stdout}`);
  const report = parseJson(res, 'all current');
  assert.strictEqual(report.schema, 'dhpk.consumer-verify.v1');
  assert.strictEqual(report.consumerProbe, 'NOT_RUN');
  assert.strictEqual(report.structural.pass, true);
  assert.strictEqual(report.structural.verdict, 'CURRENT');
  assert.strictEqual(report.structural.surfaces.claude.state, 'CURRENT');
  assert.deepStrictEqual(report.classified.upgradeRequired, []);
  assert.deepStrictEqual(report.classified.policyViolations, []);

  const humanRes = runInstallCli([
    'verify', '--project-root', project, '--offline',
  ], { home, codexHome });
  assert.strictEqual(humanRes.status, 0, humanRes.stderr);
  assert.match(humanRes.stdout, /dhpk-install verify/);
  assert.match(humanRes.stdout, /NOT_RUN/);
  assert.match(humanRes.stdout, /CURRENT/);
});

test('testConsumerVerify_UserScopeCursorOnly_FailsOnlyWhenProjectSurfaceExpected', () => {
  const { project, home, codexHome } = setupCleanEnv('user-cursor-only');
  writeJson(path.join(home, '.cursor', 'plugins', 'local', 'dhpk-agent', 'plugin.json'), {
    name: 'dhpk-agent',
    version: SOURCE_VERSION,
  });

  const defaultRes = runInstallCli([
    'verify', '--project-root', project, '--offline', '--json',
  ], { home, codexHome });
  assert.strictEqual(defaultRes.status, 0, `${defaultRes.stderr}\n${defaultRes.stdout}`);
  const defaultReport = parseJson(defaultRes, 'user-scope cursor default');
  assert.strictEqual(defaultReport.schema, 'dhpk.consumer-verify.v1');
  assert.strictEqual(defaultReport.structural.pass, true);
  assert.deepStrictEqual(defaultReport.classified.policyViolations, []);

  const expectedRes = runInstallCli([
    'verify', '--project-root', project, '--offline', '--expect-project-surfaces', 'cursor', '--json',
  ], { home, codexHome });
  assert.strictEqual(expectedRes.status, 1, `expected drift exit 1, got ${expectedRes.status}\nstdout:\n${expectedRes.stdout}\nstderr:\n${expectedRes.stderr}`);
  const expectedReport = parseJson(expectedRes, 'user-scope cursor expected');
  assert.strictEqual(expectedReport.structural.pass, false);
  assert.strictEqual(expectedReport.structural.verdict, 'DRIFT');
  assert.ok(
    expectedReport.classified.policyViolations.some(
      (item) => item.surface === 'cursor' && item.code === 'EXPECTED_PROJECT_SURFACE_ABSENT' && item.severity === 'drift',
    ),
    `expected cursor EXPECTED_PROJECT_SURFACE_ABSENT in policyViolations: ${JSON.stringify(expectedReport.classified.policyViolations)}`,
  );
});

test('testConsumerVerify_UnconfiguredOptionalSurfaceAbsent_ListsOptionalAndExitsZero', () => {
  const { project, home, codexHome } = setupCleanEnv('absent');
  const res = runInstallCli([
    'verify', '--project-root', project, '--offline', '--json',
  ], { home, codexHome });
  assert.strictEqual(res.status, 0, `${res.stderr}\n${res.stdout}`);
  const report = parseJson(res, 'optional surfaces absent');
  assert.strictEqual(report.schema, 'dhpk.consumer-verify.v1');
  assert.strictEqual(report.structural.pass, true);
  assert.strictEqual(report.consumerProbe, 'NOT_RUN');
  const absentNames = report.classified.optionalSurfacesAbsent.map((item) => item.surface).sort();
  assert.deepStrictEqual(
    absentNames,
    ['agent-plugin', 'agy-plugin', 'claude', 'codex-native', 'codex-sync', 'cursor'],
  );
});

test('testConsumerVerify_ExpectProjectSurfacesInvalidArgs_Exits64', () => {
  const badSurfaceCases = [
    { args: ['verify', '--expect-project-surfaces', 'bogus'], bad: 'bogus' },
    { args: ['verify', '--expect-project-surfaces', 'codex-native'], bad: 'codex-native' },
    { args: ['verify', '--expect-project-surfaces=agy-plugin'], bad: 'agy-plugin' },
  ];
  for (const { args, bad } of badSurfaceCases) {
    const res = runInstallCli(args, {});
    assert.strictEqual(res.status, 64, `${args.join(' ')}: ${res.stderr}`);
    assert.strictEqual(res.stdout, '', `${args.join(' ')}: stdout must be empty`);
    assert.ok(res.stderr.includes(bad), `stderr should name '${bad}': ${res.stderr}`);
    assert.match(res.stderr, /claude/);
    assert.match(res.stderr, /codex-sync/);
    assert.match(res.stderr, /agent-plugin/);
    assert.match(res.stderr, /cursor/);
  }

  const emptyCases = [
    ['verify', '--expect-project-surfaces'],
    ['verify', '--expect-project-surfaces', ''],
    ['verify', '--expect-project-surfaces='],
    ['verify', '--expect-project-surfaces', 'cursor,'],
    ['verify', '--expect-project-surfaces', ','],
  ];
  for (const args of emptyCases) {
    const res = runInstallCli(args, {});
    assert.strictEqual(res.status, 64, `${args.join(' ')}: ${res.stderr}`);
    assert.strictEqual(res.stdout, '', `${args.join(' ')}: stdout must be empty`);
    assert.match(res.stderr, /^dhpk-install: /);
  }
});

test('testConsumerVerify_ReadOnly_FixtureTreeByteIdentical', () => {
  const { root, project, home, codexHome } = setupCleanEnv('readonly');
  writeJson(path.join(home, '.cursor', 'plugins', 'local', 'dhpk-agent', 'plugin.json'), {
    name: 'dhpk-agent',
    version: SOURCE_VERSION,
  });
  const treeHash = () => createHash('sha256').update(snapshotTree(root)).digest('hex');
  const before = treeHash();

  const passRes = runInstallCli([
    'verify', '--project-root', project, '--offline', '--json',
  ], { home, codexHome });
  assert.strictEqual(passRes.status, 0, passRes.stderr);
  assert.strictEqual(treeHash(), before, 'verify pass must not mutate fixture tree');

  const failRes = runInstallCli([
    'verify', '--project-root', project, '--offline', '--expect-project-surfaces', 'cursor', '--json',
  ], { home, codexHome });
  assert.strictEqual(failRes.status, 1, failRes.stderr);
  assert.strictEqual(treeHash(), before, 'verify failure must not mutate fixture tree');
});

test('testConsumerVerify_HelpAndDocs_DistinguishVerifyMeanings', () => {
  const helpRes = runInstallCli(['--help'], {});
  assert.strictEqual(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /dhpk install verify/);
  assert.match(helpRes.stdout, /<surface> verify/);
  assert.match(helpRes.stdout, /plan and distribution check/i);
  assert.match(helpRes.stdout, /consumer structural acceptance/i);

  const verifyHelpRes = runInstallCli(['verify', '--help'], {});
  assert.strictEqual(verifyHelpRes.status, 0, verifyHelpRes.stderr);
  assert.match(verifyHelpRes.stdout, /--expect-project-surfaces/);
  assert.match(verifyHelpRes.stdout, /--strict.*parity/i);

  for (const docRel of ['docs/platform-installation.md', 'docs/platform-installation.zh-TW.md']) {
    const content = fs.readFileSync(path.join(ROOT, docRel), 'utf8');
    assert.ok(content.includes('dhpk-install verify'), `${docRel} must mention dhpk-install verify`);
    assert.ok(content.includes('<surface> verify'), `${docRel} must mention <surface> verify`);
    assert.ok(content.includes('dhpk.consumer-verify.v1'), `${docRel} must mention dhpk.consumer-verify.v1`);
    assert.ok(content.includes('--strict'), `${docRel} must document --strict parity`);
  }
});

test('testConsumerVerify_StrictFlag_MatchesDefaultOnFailingFixture', () => {
  const { project, home, codexHome } = setupCleanEnv('strict-parity');
  const defaultRes = runInstallCli([
    'verify', '--project-root', project, '--offline', '--expect-project-surfaces', 'cursor', '--json',
  ], { home, codexHome });
  const strictRes = runInstallCli([
    'verify', '--project-root', project, '--offline', '--expect-project-surfaces', 'cursor', '--strict', '--json',
  ], { home, codexHome });

  assert.strictEqual(defaultRes.status, 1, defaultRes.stderr);
  assert.strictEqual(strictRes.status, defaultRes.status, 'verify --strict must match verify exit code');

  const defaultReport = parseJson(defaultRes, 'verify default');
  const strictReport = parseJson(strictRes, 'verify --strict');
  assert.strictEqual(defaultReport.strict, false);
  assert.strictEqual(strictReport.strict, true);
  assert.deepStrictEqual({ ...strictReport, strict: false }, defaultReport);
});

test('testConsumerVerify_SyntheticSeverityClassification_ExplicitTableAndUnknownFail', () => {
  const makeStatusReport = (diagnostics) => ({
    projectRoot: '/tmp/synthetic-project',
    strict: false,
    offline: true,
    source: { version: SOURCE_VERSION, commitSha: 'a'.repeat(40), root: ROOT },
    summary: { verdict: 'CURRENT' },
    surfaces: {},
    diagnostics,
  });

  // (a) unknown code at severity 'drift' lands in policyViolations and gives exit 1
  const driftReport = consumerVerifyReport(makeStatusReport([
    { surface: 'cursor', scope: 'project', code: 'CUSTOM_DRIFT', severity: 'drift', message: 'custom drift' },
  ]));
  assert.strictEqual(driftReport.exitCode, 1);
  assert.strictEqual(driftReport.structural.verdict, 'DRIFT');
  assert.strictEqual(driftReport.structural.pass, false);
  assert.strictEqual(driftReport.classified.policyViolations.length, 1);
  assert.strictEqual(driftReport.classified.policyViolations[0].code, 'CUSTOM_DRIFT');

  // (b) unknown code at severity 'blocked' gives exit 2
  const blockedReport = consumerVerifyReport(makeStatusReport([
    { surface: 'claude', scope: 'user', code: 'CUSTOM_BLOCKED', severity: 'blocked', message: 'custom blocked' },
  ]));
  assert.strictEqual(blockedReport.exitCode, 2);
  assert.strictEqual(blockedReport.lifecycle.verdict, 'BLOCKED');
  assert.strictEqual(blockedReport.structural.verdict, 'BLOCKED');
  assert.strictEqual(blockedReport.structural.pass, false);
  assert.strictEqual(blockedReport.classified.policyViolations.length, 1);
  assert.strictEqual(blockedReport.classified.policyViolations[0].code, 'CUSTOM_BLOCKED');

  // (c) diagnostic with an unknown severity is a failing finding and gives exit 1 (or 2 if blocked present)
  const unknownSevReport = consumerVerifyReport(makeStatusReport([
    { surface: 'cursor', scope: 'project', code: 'UNKNOWN_SEV_CODE', severity: 'mystery', message: 'unknown severity' },
  ]));
  assert.strictEqual(unknownSevReport.exitCode, 1);
  assert.strictEqual(unknownSevReport.structural.verdict, 'DRIFT');
  assert.strictEqual(unknownSevReport.structural.pass, false);
  assert.strictEqual(unknownSevReport.classified.policyViolations.length, 1);
  assert.ok(unknownSevReport.structural.driftReasons.includes('UNKNOWN_SEV_CODE'));

  const unknownPlusBlockedReport = consumerVerifyReport(makeStatusReport([
    { surface: 'cursor', scope: 'project', code: 'UNKNOWN_SEV_CODE', severity: 'mystery', message: 'unknown severity' },
    { surface: 'claude', scope: 'user', code: 'CUSTOM_BLOCKED', severity: 'blocked', message: 'custom blocked' },
  ]));
  assert.strictEqual(unknownPlusBlockedReport.exitCode, 2);

  // (d) notice lands in expectedNotices and gives exit 0
  const noticeReport = consumerVerifyReport(makeStatusReport([
    { surface: 'claude', scope: 'user', code: 'SOME_NOTICE', severity: 'notice', message: 'just a notice' },
  ]));
  assert.strictEqual(noticeReport.exitCode, 0);
  assert.strictEqual(noticeReport.structural.pass, true);
  assert.strictEqual(noticeReport.classified.expectedNotices.length, 1);
  assert.strictEqual(noticeReport.classified.expectedNotices[0].code, 'SOME_NOTICE');
  assert.deepStrictEqual(noticeReport.classified.policyViolations, []);
});

test('testConsumerVerify_StatusSeverities_AllClassifiedInTable', () => {
  assert.ok(SEVERITY_CLASSIFICATION && Object.isFrozen(SEVERITY_CLASSIFICATION), 'SEVERITY_CLASSIFICATION must be a frozen object');
  const statusSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'dhpk-install-status.js'), 'utf8');
  const severities = new Set();
  for (const match of statusSrc.matchAll(/severity:\s*'([a-zA-Z0-9_-]+)'/g)) {
    severities.add(match[1]);
  }
  assert.ok(severities.size > 0, 'expected at least one severity literal in dhpk-install-status.js');
  for (const sev of severities) {
    assert.ok(
      Object.hasOwn(SEVERITY_CLASSIFICATION, sev),
      `severity '${sev}' emitted by dhpk-install-status.js must be classified in SEVERITY_CLASSIFICATION`,
    );
  }
});

function runUpgradePlan(fixture, ...options) {
  return runInstallCli(['verify', '--project-root', fixture.project, '--offline', '--upgrade-plan', ...options], fixture);
}

function runProjectRemediation(command, fixture) {
  const prefix = 'dhpk-install ';
  assert.ok(command.startsWith(prefix), command);
  // The fixture has one path argument. Keep it intact even under a spaced TMPDIR.
  const marker = ' --project-root ';
  const [action, projectArg] = command.slice(prefix.length).split(marker);
  assert.ok([fixture.project, `'${fixture.project.replace(/'/g, "'\\''")}'`].includes(projectArg), command);
  return runInstallCli([...action.split(' '), '--project-root', fixture.project], fixture);
}

test('testUpgradePlan_StaleCursorReceipt_EmitsMigrationAndBecomesReady', () => {
  const fixture = setupStaleCursor('plan-cursor');
  const result = runUpgradePlan(fixture, '--json');
  assert.strictEqual(result.status, 1, result.stderr);
  const { upgradePlan } = parseJson(result, 'stale cursor upgrade plan');
  assert.strictEqual(upgradePlan.verdict, 'CHANGES_PENDING');
  assert.deepStrictEqual(upgradePlan.steps.map(({ order, surface, kind }) => [order, surface, kind]), [
    [1, 'cursor', 'update'],
    [2, null, 'verify'],
  ]);
  assert.match(upgradePlan.steps[0].command, / --migrate\b/);
  assert.match(upgradePlan.steps[1].command, /^dhpk-install verify --project-root /);
  const human = runUpgradePlan(fixture);
  assert.strictEqual(human.status, 1, human.stderr);
  assert.match(human.stdout, /CHANGES_PENDING[\s\S]*cursor[\s\S]*--migrate[\s\S]*dhpk-install verify --project-root/);

  const update = runProjectRemediation(upgradePlan.steps[0].command, fixture);
  assert.strictEqual(update.status, 0, `${update.stderr}\n${update.stdout}`);
  const after = runUpgradePlan(fixture, '--json');
  assert.strictEqual(after.status, 0, after.stderr);
  assert.deepStrictEqual(parseJson(after, 'after cursor upgrade').upgradePlan, {
    verdict: 'READY', steps: [], blockers: [],
  });
});

test('testUpgradePlan_BlockedAndStaleSurfaces_ListsBlockerAndKeepsStaleSteps', () => {
  const fixture = setupStaleCursor('plan-blocked-and-stale');
  writeFile(path.join(fixture.project, '.claude', 'dhpk', '.dhpk-asset-receipt.json'), '{not-json');
  const before = snapshotTree(fixture.root);

  const result = runUpgradePlan(fixture, '--json');
  const report = parseJson(result, 'blocked and stale upgrade plan');
  assert.strictEqual(report.structural.surfaces.claude.state, 'BLOCKED');
  const diagnostic = report.classified.policyViolations.find(({ surface, code }) => (
    surface === 'claude' && code === 'INVALID_ASSET_RECEIPT'
  ));
  assert.strictEqual(diagnostic?.severity, 'blocked');
  assert.strictEqual(report.upgradePlan.verdict, 'BLOCKED');
  assert.ok(report.upgradePlan.blockers.some(({ surface }) => surface === 'claude'), 'expected Claude blocker');
  const update = report.upgradePlan.steps.find(({ surface, kind }) => surface === 'cursor' && kind === 'update');
  assert.match(update?.command ?? '', /^dhpk-install cursor update --migrate\b/);
  assert.strictEqual(result.status, 2, result.stderr);
  assert.strictEqual(snapshotTree(fixture.root), before, 'the project and home trees must be byte-identical');
});

test('testUpgradePlan_CurrentInstallation_ReturnsReadyAndExitsZero', () => {
  const fixture = setupCleanEnv('plan-current');
  writeJson(path.join(fixture.home, '.cursor', 'plugins', 'local', 'dhpk-agent', 'plugin.json'), {
    name: 'dhpk-agent',
    version: SOURCE_VERSION,
  });
  const result = runUpgradePlan(fixture, '--json');
  assert.strictEqual(result.status, 0, result.stderr);
  const report = parseJson(result, 'current upgrade plan');
  assert.strictEqual(report.structural.verdict, 'CURRENT');
  assert.deepStrictEqual(report.upgradePlan, { verdict: 'READY', steps: [], blockers: [] });
});

function statusDiagnostic(surface, code, entries, severity = 'drift') {
  return { surface, code, severity, remediation: entries };
}

function upgradeStatus(diagnostics) {
  return {
    projectRoot: '/tmp/project with spaces',
    summary: { verdict: diagnostics.some(({ severity }) => severity === 'blocked') ? 'BLOCKED' : 'DRIFT' },
    surfaces: Object.fromEntries(diagnostics.map(({ surface, severity, remediation: entries }) => [
      surface, { state: severity === 'blocked' ? 'BLOCKED' : 'STALE', remediation: entries },
    ])),
    diagnostics,
  };
}

test('testBuildUpgradePlan_UnorderedStatus_EmitsSerializedUpdatesThenHostSteps', () => {
  const agyHint = 'Build with bin/dhpk distribution build agy-plugin first.';
  const claudeRecheck = remediation('manual-inspection', 'Check the result.', {
    command: "dhpk-install claude status --project-root '/tmp/project with spaces' --json",
  });
  const statusReport = upgradeStatus([
    statusDiagnostic('cursor', 'SURFACE_STALE', [remediation('update', 'Update Cursor.', { command: 'dhpk-install cursor update' })]),
    statusDiagnostic('claude', 'VERSION_DRIFT', [remediation('manual-inspection', 'Update in Claude Code.'), claudeRecheck]),
    statusDiagnostic('agy-plugin', 'SURFACE_STALE', [remediation('update', agyHint, { command: 'node scripts/ci/install-agy-plugin.js update' })]),
    statusDiagnostic('codex-sync', 'SURFACE_STALE', [remediation('update', 'Update Codex sync.', { command: 'dhpk-install codex-sync update' })]),
  ]);
  const plan = buildUpgradePlan(statusReport);
  assert.strictEqual(plan.verdict, 'CHANGES_PENDING');
  assert.deepStrictEqual(plan.steps.map(({ order, phase, surface, kind, hostSide, command, expectedExit, serialization }) => (
    [order, phase, surface, kind, hostSide, command, expectedExit, serialization]
  )), [
    [1, 'project-sync', 'codex-sync', 'update', false, 'dhpk-install codex-sync update', 0, 'project-install-lock'],
    [2, 'project-sync', 'cursor', 'update', false, 'dhpk-install cursor update', 0, 'project-install-lock'],
    [3, 'user-scope', 'agy-plugin', 'update', false, 'node scripts/ci/install-agy-plugin.js update', 0, null],
    [4, 'host-side', 'claude', 'manual-inspection', true, null, null, null],
    [5, 'verify', null, 'verify', false, "dhpk-install verify --project-root '/tmp/project with spaces'", 0, null],
  ]);
  for (const step of plan.steps.slice(0, 2)) {
    assert.match(step.summary, /serially/);
    assert.match(step.summary, /DHPK_INSTALL_LOCK_WAIT_SECONDS/);
  }
  assert.strictEqual(plan.steps[2].summary, agyHint);
  assert.match(plan.steps[3].summary, /dhpk-install cannot/);
  const shuffled = { ...statusReport, surfaces: Object.fromEntries(Object.entries(statusReport.surfaces).reverse()) };
  assert.deepStrictEqual(buildUpgradePlan(shuffled), plan);
});

test('testBuildUpgradePlan_StatusRemediationCommands_AllClassified', () => {
  const cases = [
    ['codex-sync', 'SURFACE_STALE', 0],
    ['cursor', 'SURFACE_STALE', 0],
    ['agy-plugin', 'SURFACE_STALE', 0],
    ['agy-plugin', 'VERSION_DRIFT', 1],
    ['claude', 'VERSION_DRIFT', 0],
  ];
  for (const [surface, code, expectedExit] of cases) {
    const { diagnostics, remediation: entries } = completeSurfaceRemediation({
      surface,
      diagnostics: [statusDiagnostic(surface, code, [])],
    }, {
      root: '/tmp/dhpk checkout',
      projectRoot: '/tmp/project with spaces',
      plan: { requires_structural_migration: surface === 'cursor' },
      ...(['codex-sync', 'cursor'].includes(surface) ? { skillIds: [] } : {}),
    });
    const { steps } = buildUpgradePlan(upgradeStatus(diagnostics));
    const commands = entries.map(({ command }) => command).filter(Boolean);
    assert.ok(commands.length > 0, `${surface} ${code}: expected a status remediation command`);
    for (const command of commands) {
      const step = steps.find((candidate) => candidate.command === command);
      const [executable, , action] = command.split(' ');
      if (executable === 'dhpk-install' && action === 'status') {
        assert.strictEqual(step, undefined, `status recheck must be omitted: ${command}`);
      } else {
        assert.ok(step, `expected an upgrade step for: ${command}`);
        assert.strictEqual(step.expectedExit, expectedExit, `${command}: expected exit ${expectedExit}, got ${step.expectedExit}`);
      }
    }
  }
});

test('testBuildUpgradePlan_BlockedSurface_KeepsRemediationAndOtherSurfaceSteps', () => {
  const blockedEntries = [
    remediation('manual-inspection', 'Resolve the Cursor blocker.'),
    remediation('manual-inspection', 'Check the result.', { command: 'dhpk-install cursor status --json' }),
  ];
  const statusReport = upgradeStatus([
    statusDiagnostic('cursor', 'COLLISION', blockedEntries, 'blocked'),
    statusDiagnostic('codex-sync', 'SURFACE_STALE', [remediation('update', 'Update Codex sync.', { command: 'dhpk-install codex-sync update' })]),
  ]);
  statusReport.diagnostics.push(statusDiagnostic('cursor', 'VERSION_DRIFT', [remediation('manual-inspection', 'Inspect Cursor version.')]));
  const plan = buildUpgradePlan(statusReport);
  assert.strictEqual(plan.verdict, 'BLOCKED');
  assert.deepStrictEqual(plan.blockers, [{ surface: 'cursor', remediation: blockedEntries }]);
  assert.deepStrictEqual(plan.steps.map(({ surface, kind }) => [surface, kind]), [
    ['codex-sync', 'update'],
    [null, 'verify'],
  ]);
});

test('testUpgradePlan_ReadOnly_PreservesFixtureBytesAndLegacyJson', () => {
  const stale = setupStaleCursor('plan-readonly');
  const before = snapshotTree(stale.root);
  const planned = runUpgradePlan(stale, '--json');
  assert.strictEqual(planned.status, 1, planned.stderr);
  assert.strictEqual(parseJson(planned, 'read-only plan').mutation.performed, false);
  assert.strictEqual(snapshotTree(stale.root), before, 'the project and home trees must be byte-identical');

  const current = setupCleanEnv('plan-legacy-json');
  writeJson(path.join(current.home, '.cursor', 'plugins', 'local', 'dhpk-agent', 'plugin.json'), {
    name: 'dhpk-agent', version: SOURCE_VERSION,
  });
  const legacy = runInstallCli(['verify', '--project-root', current.project, '--offline', '--json'], current);
  assert.strictEqual(legacy.status, 0, legacy.stderr);
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, HOME: current.home } });
  assert.strictEqual(git.status, 0, git.stderr);
  const absent = { state: 'ABSENT', installed: false, projectInstalled: false };
  const installed = { state: 'CURRENT', installed: true, projectInstalled: false };
  const expected = {
    schema: 'dhpk.consumer-verify.v1',
    projectRoot: current.project,
    strict: false,
    offline: true,
    expectProjectSurfaces: [],
    source: { version: SOURCE_VERSION, commitSha: git.stdout.trim(), root: ROOT },
    lifecycle: { verdict: 'INSTALL_PASS' },
    structural: {
      verdict: 'CURRENT',
      pass: true,
      surfaces: {
        claude: absent, 'codex-sync': absent, 'codex-native': absent, 'agent-plugin': installed, cursor: installed, 'agy-plugin': absent,
      },
      reasonCodes: [],
      blockedReasons: [],
      driftReasons: [],
    },
    classified: {
      upgradeRequired: [],
      policyViolations: [],
      optionalSurfacesAbsent: ['claude', 'codex-sync', 'codex-native', 'agy-plugin'].map((surface) => ({ surface, state: 'ABSENT' })),
      expectedNotices: [{
        surface: 'codex-native',
        scope: 'user',
        code: 'CODEX_PROBE_NOT_RUN',
        severity: 'notice',
        message: 'codex plugin list probe not run (offline), so dhpk@dhpk is reported ABSENT from the registry alone; re-run without --offline to query the CLI',
      }],
    },
    consumerProbe: 'NOT_RUN',
    mutation: { performed: false },
    reasonCodes: [],
  };
  assert.strictEqual(legacy.stdout, `${JSON.stringify(expected, null, 2)}\n`);
});

test('testStatusRemediation_StaleCursorSelection_UsesStructuralMigrationField', () => {
  const fixture = setupStaleCursor('status-migrate');
  const status = runInstallCli(['status', '--all', '--project-root', fixture.project, '--offline', '--json'], fixture);
  assert.strictEqual(status.status, 0, status.stderr);
  const surface = parseJson(status, 'stale Cursor status').surfaces.cursor;
  const entry = surface.remediation.find(({ kind }) => kind === 'update');
  assert.deepStrictEqual(Object.keys(entry).sort(), ['command', 'kind', 'releasesEntries', 'summary', 'transitionVersion']);
  assert.match(entry.command, / --migrate\b/);
  const installerPlan = runInstallCli(['cursor', 'plan', '--project-root', fixture.project, '--json'], fixture);
  assert.strictEqual(parseJson(installerPlan, 'Cursor installer plan').plan.requires_structural_migration, true);
  const planned = parseJson(runUpgradePlan(fixture, '--json'), 'Cursor upgrade plan');
  assert.strictEqual(planned.upgradePlan.steps[0].command, entry.command);
  const update = runProjectRemediation(entry.command, fixture);
  assert.strictEqual(update.status, 0, `${update.stderr}\n${update.stdout}`);
});

test('testUpgradePlan_PhaseContract_MarksCodexNativeExperimentalAndHostSide', () => {
  assert.deepStrictEqual(UPGRADE_PLAN_PHASES, ['project-sync', 'user-scope', 'host-side', 'verify']);
  assert.ok(Object.isFrozen(UPGRADE_PLAN_PHASES));
  const doc = 'docs/platform-installation.md#cross-host-installation-matrix';
  const statusReport = upgradeStatus([
    statusDiagnostic('agent-plugin', 'VERSION_DRIFT', [remediation('manual-inspection', 'Update the agent plugin on the host.')]),
    statusDiagnostic('codex-native', 'VERSION_DRIFT', [remediation('manual-inspection', `See ${doc}.`)]),
    statusDiagnostic('claude', 'VERSION_DRIFT', [remediation('manual-inspection', 'Update Claude on the host.')]),
  ]);
  const report = consumerVerifyReport(statusReport, { upgradePlan: true });
  const hostSteps = report.upgradePlan.steps.filter(({ phase }) => phase === 'host-side');
  assert.deepStrictEqual(hostSteps.map(({ surface }) => surface), ['claude', 'codex-native', 'agent-plugin']);
  const native = hostSteps[1];
  assert.strictEqual(native.hostSide, true);
  assert.strictEqual(native.command, null);
  assert.strictEqual(native.expectedExit, null);
  assert.match(native.summary, /Experimental/);
  assert.ok(native.summary.includes(doc));
  const text = formatConsumerVerifyReport(report);
  assert.match(text, /codex-native.*\[host-side\]/);
  assert.doesNotMatch(text, /codex plugin|NOT_IMPLEMENTED/);
});

test('testUpgradePlan_HelpAndDocs_DescribeReadOnlyFlagAndLock', () => {
  for (const args of [['--help'], ['verify', '--help']]) {
    const result = runInstallCli(args);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /--upgrade-plan/);
  }
  for (const file of ['docs/platform-installation.md', 'docs/platform-installation.zh-TW.md']) {
    const [section] = fs.readFileSync(path.join(ROOT, file), 'utf8').split('id="unified-lifecycle-cli"')[1].split('id="dhpk-install-on-path"');
    assert.match(section, /--upgrade-plan/);
    assert.match(section, /DHPK_INSTALL_LOCK_WAIT_SECONDS/);
  }
});

test('testConsumerVerify_AffectedPaths_PreservedOnStatusDiagnostics', () => {
  const paths = ['.agents/skills/harness-setup/SKILL.md'];
  const report = consumerVerifyReport({
    projectRoot: '/tmp/synthetic-project',
    strict: true,
    offline: true,
    source: { version: SOURCE_VERSION, commitSha: 'a'.repeat(40), root: ROOT },
    summary: { verdict: 'BLOCKED' },
    surfaces: { 'codex-sync': { state: 'BLOCKED', installed: true, scopes: { project: { installed: true } } } },
    diagnostics: [{
      surface: 'codex-sync',
      scope: 'project',
      code: 'MANAGED_CONTENT_MISSING',
      severity: 'blocked',
      message: 'receipt-owned file is missing',
      affectedPaths: paths,
      remediation: [remediation('manual-inspection', 'Restore the physical file.')],
    }],
  });
  assert.strictEqual(report.structural.pass, false);
  assert.ok(report.structural.reasonCodes.includes('MANAGED_CONTENT_MISSING'));
  const finding = report.classified.policyViolations.find((item) => item.code === 'MANAGED_CONTENT_MISSING');
  assert.deepStrictEqual(finding.affectedPaths, paths);
  assert.ok(finding.remediation.length > 0);
});

run('dhpk-install-consumer-verify');
