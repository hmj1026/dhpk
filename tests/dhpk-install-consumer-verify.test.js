'use strict';

// Behavioral tests for top-level `dhpk-install verify` (structural phase, #1861).

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');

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

test('testConsumerVerify_StaleProjectReceipt_ListsUpgradeRequiredAndExitsNonZero', () => {
  const { project, home, codexHome } = setupCleanEnv('stale-receipt');
  const cliOptions = { home, codexHome };
  const install = runInstallCli([
    'cursor', 'install', '--project-root', project, '--mode', 'copy', '--skill', 'harness-setup', '--yes',
  ], cliOptions);
  assert.strictEqual(install.status, 0, `${install.stderr}\n${install.stdout}`);

  const receiptPath = path.join(project, '.cursor', '.dhpk-installed.json');
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  receipt.selectionFingerprint = 'stale-receipt-test';
  writeJson(receiptPath, receipt);

  const res = runInstallCli([
    'verify', '--project-root', project, '--offline', '--json',
  ], cliOptions);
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
});

run('dhpk-install-consumer-verify');
