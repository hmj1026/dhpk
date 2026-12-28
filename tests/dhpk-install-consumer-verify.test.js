'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { packageRemediation } = require('../scripts/lib/retired-install-routes');
const { snapshotTree } = require('./_lib/snapshot-tree');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const {
  UPGRADE_PLAN_PHASES,
  buildUpgradePlan,
  consumerVerifyReport,
  formatConsumerVerifyReport,
  SEVERITY_CLASSIFICATION,
} = require('../scripts/lib/dhpk-install-consumer-verify');
const { completeSurfaceRemediation } = require('../scripts/lib/dhpk-install-status-remediation');
const { remediation } = require('../scripts/lib/plan-boundary-envelope');

// --- consumer verify ---

// Behavioral tests for top-level `dhpk-install verify` (structural phase, #1861).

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

// A project that a retired Cursor project sync left its receipt in.
function setupLeftoverCursor(label) {
  const fixture = setupCleanEnv(label);
  writeJson(path.join(fixture.project, '.cursor', '.dhpk-installed.json'), {});
  return fixture;
}

test('testConsumerVerify_LeftoverProjectReceipt_ListsUpgradeRequiredAndExitsNonZero', () => {
  const fixture = setupLeftoverCursor('leftover-receipt');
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
    report.classified.upgradeRequired.some((item) => item.surface === 'cursor' && item.code === 'RETIRED_ROUTE'),
    `expected cursor RETIRED_ROUTE in upgradeRequired: ${JSON.stringify(report.classified.upgradeRequired)}`,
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

// A user-level install that status accepts: the retired local `dhpk` package of
// the Cursor app is a notice (ADR-0059).
function writeNativeCursor(home) {
  writeJson(path.join(home, '.cursor', 'plugins', 'local', 'dhpk', '.cursor-plugin', 'plugin.json'), {
    name: 'dhpk',
    version: SOURCE_VERSION,
  });
}

test('testConsumerVerify_NoClaudeProjectInstall_FailsOnlyWhenProjectSurfaceExpected', () => {
  const { project, home, codexHome } = setupCleanEnv('user-cursor-only');
  writeNativeCursor(home);

  const defaultRes = runInstallCli([
    'verify', '--project-root', project, '--offline', '--json',
  ], { home, codexHome });
  assert.strictEqual(defaultRes.status, 0, `${defaultRes.stderr}\n${defaultRes.stdout}`);
  const defaultReport = parseJson(defaultRes, 'user-scope cursor default');
  assert.strictEqual(defaultReport.schema, 'dhpk.consumer-verify.v1');
  assert.strictEqual(defaultReport.structural.pass, true);
  assert.deepStrictEqual(defaultReport.classified.policyViolations, []);

  const expectedRes = runInstallCli([
    'verify', '--project-root', project, '--offline', '--expect-project-surfaces', 'claude', '--json',
  ], { home, codexHome });
  assert.strictEqual(expectedRes.status, 1, `expected drift exit 1, got ${expectedRes.status}\nstdout:\n${expectedRes.stdout}\nstderr:\n${expectedRes.stderr}`);
  const expectedReport = parseJson(expectedRes, 'claude project install expected');
  assert.strictEqual(expectedReport.structural.pass, false);
  assert.strictEqual(expectedReport.structural.verdict, 'DRIFT');
  assert.ok(
    expectedReport.classified.policyViolations.some(
      (item) => item.surface === 'claude' && item.code === 'EXPECTED_PROJECT_SURFACE_ABSENT' && item.severity === 'drift',
    ),
    `expected claude EXPECTED_PROJECT_SURFACE_ABSENT in policyViolations: ${JSON.stringify(expectedReport.classified.policyViolations)}`,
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
    ['agent-plugin', 'agy-plugin', 'claude', 'codex-native', 'cursor'],
  );
});

test('testConsumerVerify_ExpectProjectSurfacesInvalidArgs_Exits64', () => {
  const badSurfaceCases = [
    { args: ['verify', '--expect-project-surfaces', 'bogus'], bad: 'bogus' },
    // No release can make a project install of Cursor any more.
    { args: ['verify', '--expect-project-surfaces', 'cursor'], bad: 'cursor' },
    { args: ['verify', '--expect-project-surfaces', 'codex-native'], bad: 'codex-native' },
    { args: ['verify', '--expect-project-surfaces=agy-plugin'], bad: 'agy-plugin' },
    { args: ['verify', '--expect-project-surfaces', 'agent-plugin'], bad: 'agent-plugin' },
  ];
  for (const { args, bad } of badSurfaceCases) {
    const res = runInstallCli(args, {});
    assert.strictEqual(res.status, 64, `${args.join(' ')}: ${res.stderr}`);
    assert.strictEqual(res.stdout, '', `${args.join(' ')}: stdout must be empty`);
    assert.ok(res.stderr.includes(bad), `stderr should name '${bad}': ${res.stderr}`);
    assert.match(res.stderr, /allowed: claude$/m);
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
  writeNativeCursor(home);
  const treeHash = () => createHash('sha256').update(snapshotTree(root)).digest('hex');
  const before = treeHash();

  const passRes = runInstallCli([
    'verify', '--project-root', project, '--offline', '--json',
  ], { home, codexHome });
  assert.strictEqual(passRes.status, 0, passRes.stderr);
  assert.strictEqual(treeHash(), before, 'verify pass must not mutate fixture tree');

  const failRes = runInstallCli([
    'verify', '--project-root', project, '--offline', '--expect-project-surfaces', 'claude', '--json',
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
    'verify', '--project-root', project, '--offline', '--expect-project-surfaces', 'claude', '--json',
  ], { home, codexHome });
  const strictRes = runInstallCli([
    'verify', '--project-root', project, '--offline', '--expect-project-surfaces', 'claude', '--strict', '--json',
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

// The one Cursor step has a summary and no command (#2542).
const NO_CURSOR_ROUTE = /^This release has no supported native route for Cursor: /;

test('testUpgradePlan_LeftoverCursorReceipt_SaysThereIsNoCursorRouteAndBecomesReady', () => {
  const fixture = setupLeftoverCursor('plan-cursor');
  const result = runUpgradePlan(fixture, '--json');
  assert.strictEqual(result.status, 1, result.stderr);
  const { upgradePlan } = parseJson(result, 'leftover cursor upgrade plan');
  assert.strictEqual(upgradePlan.verdict, 'CHANGES_PENDING');
  assert.deepStrictEqual(upgradePlan.steps.map(({ order, phase, surface, kind }) => [order, phase, surface, kind]), [
    [1, 'user-scope', 'cursor', 'manual-inspection'],
    [2, 'user-scope', 'cursor', 'manual-inspection'],
    [3, 'verify', null, 'verify'],
  ]);
  assert.strictEqual(upgradePlan.steps[0].command, null);
  assert.strictEqual(upgradePlan.steps[1].command, null);
  assert.match(upgradePlan.steps[1].summary, NO_CURSOR_ROUTE);
  assert.match(upgradePlan.steps[2].command, /^dhpk-install verify --project-root /);
  const human = runUpgradePlan(fixture);
  assert.strictEqual(human.status, 1, human.stderr);
  assert.match(human.stdout, /CHANGES_PENDING[\s\S]*cannot uninstall[\s\S]*dhpk-install verify --project-root/);
  // The step shows its summary, and no empty command line follows it.
  assert.match(human.stdout, /^ {2}2\. cursor — This release has no supported native route for Cursor: [^\n]+\n {2}3\. verify — /m);

  fs.rmSync(path.join(fixture.project, '.cursor'), { recursive: true });
  const after = runUpgradePlan(fixture, '--json');
  assert.strictEqual(after.status, 0, after.stderr);
  assert.deepStrictEqual(parseJson(after, 'after the receipt is gone').upgradePlan, {
    verdict: 'READY', steps: [], blockers: [],
  });
});

test('testUpgradePlan_BlockedAndStaleSurfaces_ListsBlockerAndKeepsStaleSteps', () => {
  const fixture = setupLeftoverCursor('plan-blocked-and-stale');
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
  const cursorStep = report.upgradePlan.steps.find(({ surface, summary }) => surface === 'cursor' && NO_CURSOR_ROUTE.test(summary));
  assert.deepStrictEqual([cursorStep?.kind, cursorStep?.command], ['manual-inspection', null]);
  assert.strictEqual(result.status, 2, result.stderr);
  assert.strictEqual(snapshotTree(fixture.root), before, 'the project and home trees must be byte-identical');
});

test('testUpgradePlan_RetiredDhpkPackage_PlansRemovalByHandAndExitsZero', () => {
  const fixture = setupCleanEnv('plan-current');
  writeNativeCursor(fixture.home);
  const result = runUpgradePlan(fixture, '--json');
  assert.strictEqual(result.status, 0, result.stderr);
  const report = parseJson(result, 'current upgrade plan');
  assert.strictEqual(report.structural.verdict, 'CURRENT');
  assert.strictEqual(report.upgradePlan.verdict, 'CHANGES_PENDING');
  assert.deepStrictEqual(report.upgradePlan.steps.map(({ surface, command }) => [surface, Boolean(command)]),
    [['cursor', false], ['cursor', false], [null, true]]);
  assert.match(report.upgradePlan.steps[1].summary, NO_CURSOR_ROUTE);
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

test('testBuildUpgradePlan_CacheDriftNotice_IsAnExpectedNoticeAndPlansNoChange', () => {
  const status = upgradeStatus([
    statusDiagnostic('cursor', 'CACHE_DRIFT', [remediation('manual-inspection', 'Use the Cursor UI.')], 'notice'),
  ]);
  const statusReport = { ...status, summary: { verdict: 'CURRENT' } };

  assert.deepStrictEqual(buildUpgradePlan(statusReport), { verdict: 'READY', steps: [], blockers: [] });
  const { classified } = consumerVerifyReport(statusReport);
  assert.deepStrictEqual(classified.upgradeRequired, []);
  assert.deepStrictEqual(classified.expectedNotices.map(({ code }) => code), ['CACHE_DRIFT']);
});

test('testBuildUpgradePlan_UnorderedStatus_EmitsSerializedUpdatesThenHostSteps', () => {
  const agyHint = 'Build with bin/dhpk distribution build agy-plugin first.';
  const claudeRecheck = remediation('manual-inspection', 'Check the result.', {
    command: "dhpk-install claude status --project-root '/tmp/project with spaces' --json",
  });
  const statusReport = upgradeStatus([
    statusDiagnostic('cursor', 'VERSION_DRIFT', [remediation('update', 'Update Cursor.', { command: 'dhpk-install cursor update' })]),
    statusDiagnostic('claude', 'VERSION_DRIFT', [remediation('manual-inspection', 'Update in Claude Code.'), claudeRecheck]),
    statusDiagnostic('agy-plugin', 'VERSION_DRIFT', [remediation('update', agyHint, { command: 'node scripts/tool.js update' })]),
  ]);
  const plan = buildUpgradePlan(statusReport);
  assert.strictEqual(plan.verdict, 'CHANGES_PENDING');
  assert.deepStrictEqual(plan.steps.map(({ order, phase, surface, kind, hostSide, command, expectedExit, serialization }) => (
    [order, phase, surface, kind, hostSide, command, expectedExit, serialization]
  )), [
    [1, 'user-scope', 'cursor', 'update', false, 'dhpk-install cursor update', 0, null],
    [2, 'user-scope', 'agy-plugin', 'update', false, 'node scripts/tool.js update', 0, null],
    [3, 'host-side', 'claude', 'manual-inspection', true, null, null, null],
    [4, 'verify', null, 'verify', false, "dhpk-install verify --project-root '/tmp/project with spaces'", 0, null],
  ]);
  assert.strictEqual(plan.steps[1].summary, agyHint);
  assert.match(plan.steps[2].summary, /dhpk-install cannot/);
  const shuffled = { ...statusReport, surfaces: Object.fromEntries(Object.entries(statusReport.surfaces).reverse()) };
  assert.deepStrictEqual(buildUpgradePlan(shuffled), plan);
});

test('testBuildUpgradePlan_StatusRemediationCommands_AllClassified', () => {
  // `commanded` is false where status has no command to give: Cursor (#2542).
  const cases = [
    ['cursor', 'RETIRED_ROUTE', null, false],
    ['agy-plugin', 'RETIRED_ROUTE', null, true],
    ['agy-plugin', 'VERSION_DRIFT', null, true],
    ['claude', 'VERSION_DRIFT', 0, true],
  ];
  for (const [surface, code, expectedExit, commanded] of cases) {
    const { diagnostics, remediation: entries } = completeSurfaceRemediation({
      surface,
      diagnostics: [{ ...statusDiagnostic(surface, code, []), affectedPaths: ['/tmp/dhpk agy/plugins/dhpk'] }],
    }, {
      root: '/tmp/dhpk checkout',
      projectRoot: '/tmp/project with spaces',
    });
    const { steps } = buildUpgradePlan(upgradeStatus(diagnostics));
    const commands = entries.map(({ command }) => command).filter(Boolean);
    assert.strictEqual(commands.length > 0, commanded, `${surface} ${code}: status remediation commands ${commands.join()}`);
    // An entry without a command is a step too, with its summary.
    for (const { summary } of entries.filter(({ command }) => !command)) {
      const step = steps.find((candidate) => candidate.command === null && candidate.summary.startsWith(summary));
      assert.ok(step, `${surface} ${code}: expected an upgrade step for: ${summary}`);
    }
    for (const command of commands) {
      const step = steps.find((candidate) => candidate.command === command);
      const [executable, , action] = command.split(' ');
      if (executable === 'dhpk-install' && action === 'status') {
        assert.strictEqual(step, undefined, `status recheck must be omitted: ${command}`);
      } else {
        assert.ok(step, `expected an upgrade step for: ${command}`);
        // dhpk does not know the exit status of a client or shell command.
        const expected = executable === 'dhpk-install' ? expectedExit : null;
        assert.strictEqual(step.expectedExit, expected, `${command}: expected exit ${expected}, got ${step.expectedExit}`);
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
    statusDiagnostic('agy-plugin', 'VERSION_DRIFT', [remediation('update', 'Update AGY.', { command: 'agy plugin update dhpk' })]),
  ]);
  statusReport.diagnostics.push(statusDiagnostic('cursor', 'VERSION_DRIFT', [remediation('manual-inspection', 'Inspect Cursor version.')]));
  const plan = buildUpgradePlan(statusReport);
  assert.strictEqual(plan.verdict, 'BLOCKED');
  assert.deepStrictEqual(plan.blockers, [{ surface: 'cursor', remediation: blockedEntries }]);
  assert.deepStrictEqual(plan.steps.map(({ surface, kind }) => [surface, kind]), [
    ['agy-plugin', 'update'],
    [null, 'verify'],
  ]);
});

test('testUpgradePlan_ReadOnly_PreservesFixtureBytesAndLegacyJson', () => {
  const stale = setupLeftoverCursor('plan-readonly');
  const before = snapshotTree(stale.root);
  const planned = runUpgradePlan(stale, '--json');
  assert.strictEqual(planned.status, 1, planned.stderr);
  assert.strictEqual(parseJson(planned, 'read-only plan').mutation.performed, false);
  assert.strictEqual(snapshotTree(stale.root), before, 'the project and home trees must be byte-identical');

  const current = setupCleanEnv('plan-legacy-json');
  writeNativeCursor(current.home);
  const legacy = runInstallCli(['verify', '--project-root', current.project, '--offline', '--json'], current);
  assert.strictEqual(legacy.status, 0, legacy.stderr);
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, HOME: current.home } });
  assert.strictEqual(git.status, 0, git.stderr);
  const absent = { state: 'ABSENT', installed: false, projectInstalled: false };
  const installed = { state: 'CURRENT', installed: true, projectInstalled: false };
  const localPackage = path.join(current.home, '.cursor', 'plugins', 'local', 'dhpk');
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
        claude: absent, 'codex-native': absent, 'agent-plugin': absent, cursor: installed, 'agy-plugin': absent,
        // Offline asks no client, so Grok Build is unknown and not absent.
        grok: { state: 'UNAVAILABLE', installed: false, projectInstalled: false },
      },
      reasonCodes: [],
      blockedReasons: [],
      driftReasons: [],
    },
    classified: {
      upgradeRequired: [{
        surface: 'cursor',
        scope: 'user',
        code: 'RETIRED_ROUTE',
        severity: 'notice',
        message: `Retired Cursor packages are installed (ADR-0059): ${localPackage}. `
          + 'This release has no supported native route for Cursor.',
        remediation: packageRemediation([localPackage]),
        affectedPaths: [localPackage],
      }],
      policyViolations: [],
      optionalSurfacesAbsent: ['claude', 'codex-native', 'agent-plugin', 'agy-plugin'].map((surface) => ({ surface, state: 'ABSENT' })),
      expectedNotices: [{
        surface: 'codex-native',
        scope: 'user',
        code: 'CODEX_PROBE_NOT_RUN',
        severity: 'notice',
        message: 'codex plugin list probe not run (offline), so dhpk@dhpk is reported ABSENT from the registry alone; re-run without --offline to query the CLI',
      }, {
        surface: 'grok',
        scope: 'user',
        code: 'GROK_UNAVAILABLE',
        severity: 'warning',
        message: '--offline starts no client, so Grok Build was not asked.',
      }],
    },
    consumerProbe: 'NOT_RUN',
    mutation: { performed: false },
    reasonCodes: [],
  };
  assert.strictEqual(legacy.stdout, `${JSON.stringify(expected, null, 2)}\n`);
});

test('testUpgradePlan_PhaseContract_MarksCodexNativeExperimentalAndHostSide', () => {
  assert.deepStrictEqual(UPGRADE_PLAN_PHASES, ['user-scope', 'host-side', 'verify']);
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

test('testUpgradePlan_HelpAndDocs_DescribeReadOnlyFlag', () => {
  for (const args of [['--help'], ['verify', '--help']]) {
    const result = runInstallCli(args);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /--upgrade-plan/);
  }
  for (const file of ['docs/platform-installation.md', 'docs/platform-installation.zh-TW.md']) {
    const [section] = fs.readFileSync(path.join(ROOT, file), 'utf8').split('id="unified-lifecycle-cli"')[1].split('id="dhpk-install-on-path"');
    assert.match(section, /--upgrade-plan/);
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

// --- closed stdout ---

// Issue #2411: a reader that closes the output early must not turn
// dhpk-install into an EPIPE stack trace with exit 1.

const CLOSED_STDOUT_CLI = path.join(__dirname, '..', 'scripts', 'dhpk-install.js');
const HAS_DEV_FULL = fs.existsSync('/dev/full');

function setup(label) {
  const root = fs.realpathSync(makeTempDir(`dhpk-2411-${label}-`));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { project, home };
}

function writeFileClosedStdout(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// `closed` names the output stream whose reader goes away. It is destroyed in
// the same tick as the spawn, long before the child can write to it.
function runCli(env, args, { closed = null, stdout = 'pipe' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLOSED_STDOUT_CLI, ...args], {
      cwd: env.project,
      stdio: ['ignore', stdout, 'pipe'],
      timeout: 60000,
      env: {
        HOME: env.home,
        CODEX_HOME: path.join(env.home, '.codex'),
        XDG_STATE_HOME: path.join(env.home, '.state'),
        PATH: NODE_BASH_ONLY_PATH,
        DHPK_NO_INSTALL_HISTORY: '1',
      },
    });
    const output = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) {
      if (!child[name]) continue;
      if (name === closed) child[name].destroy();
      else child[name].on('data', (chunk) => { output[name] += chunk; });
    }
    child.on('error', reject);
    child.on('close', (status, signal) => resolve({ status, signal, ...output }));
  });
}

async function assertStatusSurvivesClosedStdout(env, args, expected) {
  const open = await runCli(env, args);
  assert.strictEqual(open.status, expected, `open stdout: ${open.stdout}${open.stderr}`);
  const shut = await runCli(env, args, { closed: 'stdout' });
  assert.strictEqual(shut.stderr, '', 'closed stdout: stderr must be empty');
  assert.strictEqual(shut.status, expected, `closed stdout: signal=${shut.signal}`);
}

function strictStatusArgs(env) {
  return ['claude', 'status', '--offline', '--strict', '--json', '--project-root', env.project];
}

test('--help with a closed stdout exits 0 and prints nothing on stderr', async () => {
  await assertStatusSurvivesClosedStdout(setup('help'), ['--help'], 0);
});

test('a DRIFT status with a closed stdout keeps exit 1', async () => {
  const env = setup('drift');
  writeFileClosedStdout(
    path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', '0.0.1', '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'dhpk', version: '0.0.1' }),
  );
  await assertStatusSurvivesClosedStdout(env, strictStatusArgs(env), 1);
});

test('a BLOCKED status with a closed stdout keeps exit 2', async () => {
  const env = setup('blocked');
  writeFileClosedStdout(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), '{not json');
  await assertStatusSurvivesClosedStdout(env, strictStatusArgs(env), 2);
});

test('a usage error with a closed stderr keeps exit 64', async () => {
  const env = setup('stderr');
  const args = ['no-such-surface', 'status'];
  assert.strictEqual((await runCli(env, args)).status, 64);
  assert.strictEqual((await runCli(env, args, { closed: 'stderr' })).status, 64);
});

if (HAS_DEV_FULL) {
  test('a stream error other than EPIPE is still thrown', async () => {
    const fd = fs.openSync('/dev/full', 'w');
    try {
      const result = await runCli(setup('full'), ['--help'], { stdout: fd });
      assert.notStrictEqual(result.status, 0);
      assert.match(result.stderr, /ENOSPC/);
    } finally {
      fs.closeSync(fd);
    }
  });
}

run('dhpk-install-consumer-verify');
