'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { snapshotTree } = require('./_lib/snapshot-tree');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { setup, updateAll, runCli, parseJson, leftoverReceipt } = require('./_lib/dhpk-install-update-fixtures');
const { PLUGIN_LIST_QUERY, stubCodex, queryCount } = require('./_lib/dhpk-install-probe-stub');
const { runUntilKilled } = require('./_lib/run-until-killed');
const { consumerVerifyReport } = require('../scripts/lib/dhpk-install-consumer-verify');
const { DEFAULT_TAIL_BYTES } = require('../scripts/lib/host-cli-probe');
const { normalizeConsumerEvidence } = require('../scripts/lib/release-evidence');
const { HELP_CATALOG_HEADER, entryName } = require('../skills/flow-guide/scripts/usage-card');

// --- consumer probe ---

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const PROBE = '../scripts/lib/dhpk-install-consumer-probe';
const SOURCE_VERSION = require('../package.json').version;
const HOSTS = [
  { host: 'claude', cli: 'claude', surfaces: ['claude'], args: ['-p', '/dhpk:flow-guide help'] },
  { host: 'codex', cli: 'codex', surfaces: ['codex-native'], args: ['exec', '$flow-guide help'] },
  { host: 'agy', cli: 'agy', surfaces: ['agy-plugin'], args: ['--print-timeout', '119s', '-p', '/flow-guide help'] },
];
const CURSOR_SURFACES = ['agent-plugin', 'cursor'];

function writeFile(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}

function writeJson(file, data) {
  writeFile(file, JSON.stringify(data));
}

function fixture({ claude = false } = {}) {
  const root = makeTempDir('dhpk-consumer-probe-');
  const [project, home, state, bin, log] = ['project', 'home', 'state', 'bin', 'log'].map((name) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory);
    return directory;
  });
  fs.mkdirSync(path.join(project, '.git'));
  const env = {
    HOME: home,
    CODEX_HOME: path.join(home, '.codex'),
    XDG_STATE_HOME: state,
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    XDG_DATA_HOME: path.join(home, 'data'),
    PATH: bin,
    DHPK_INSTALL_HISTORY_FILE: path.join(state, 'history.jsonl'),
    DHPK_TEST_PROBE_LOG: log,
    DHPK_TEST_PROBE_PROJECT: project,
  };
  if (claude) {
    const plugins = path.join(home, '.claude', 'plugins');
    const installPath = path.join(plugins, 'cache', 'dhpk', 'dhpk', SOURCE_VERSION);
    writeJson(path.join(installPath, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: SOURCE_VERSION });
    writeJson(path.join(plugins, 'installed_plugins.json'), {
      version: 2,
      plugins: { 'dhpk@dhpk': [{ scope: 'user', installPath, version: SOURCE_VERSION, gitCommitSha: 'a'.repeat(40) }] },
    });
    writeJson(path.join(home, '.claude', 'settings.json'), { enabledPlugins: { 'dhpk@dhpk': true } });
  }
  return { project, home, state, bin, log, env };
}

function fakeHost({ bin, env }, cli, { stdout = HELP_CATALOG_HEADER, exitCode = 0, body = '', mode = 0o700 } = {}) {
  writeFile(path.join(bin, cli), [
    '#!/bin/sh',
    '[ "$PWD" = "$DHPK_TEST_PROBE_PROJECT" ] || exit 99',
    `printf '%s\\n' "$@" >> "$DHPK_TEST_PROBE_LOG/${cli}"`,
    body,
    `printf '%s\\n' "\${DHPK_TEST_OUTPUT_${cli.replaceAll('-', '_')}}"`,
    `exit ${exitCode}`,
    '',
  ].join('\n'), mode);
  env[`DHPK_TEST_OUTPUT_${cli.replaceAll('-', '_')}`] = stdout;
}

function invoke({ project, env }, args, flags = []) {
  const result = spawnSync(process.execPath, [CLI, ...args, '--project-root', project, '--offline', ...flags], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.ifError(result.error);
  return result;
}

function verify(setup, flags = [], expectedExit = 0) {
  const result = invoke(setup, ['verify'], ['--json', ...flags]);
  assert.strictEqual(result.status, expectedExit, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function probes(setup, surfaces, options = {}) {
  const { runConsumerProbes } = require(PROBE);
  return runConsumerProbes({
    statusReport: {
      projectRoot: setup.project,
      summary: { verdict: 'CURRENT' },
      surfaces: Object.fromEntries(surfaces.map((surface) => [surface, { state: 'CURRENT' }])),
    },
    env: setup.env,
    ...options,
  });
}

test('testConsumerVerify_NoProbeFlag_PreservesJsonAndSpawnsNoCanary', () => {
  const setup = fixture({ claude: true });
  for (const { cli } of HOSTS) fakeHost(setup, cli);
  const status = invoke(setup, ['status', '--all'], ['--json']);
  assert.strictEqual(status.status, 0, status.stderr);
  const { exitCode, ...expected } = consumerVerifyReport(JSON.parse(status.stdout));
  const result = invoke(setup, ['verify'], ['--json']);
  assert.strictEqual(result.status, exitCode, result.stderr);
  assert.strictEqual(result.stdout, `${JSON.stringify({ ...expected, reasonCodes: [] }, null, 2)}\n`);
  assert.deepStrictEqual(fs.readdirSync(setup.log), []);
});

test('testConsumerProbes_EchoedCanaryWithoutHelpHeader_FailsMarkerCheck', () => {
  for (const { cli, host, surfaces } of HOSTS) {
    const setup = fixture();
    fakeHost(setup, cli, { stdout: '', body: 'printf "%s\\n" "$@"' });
    const report = probes(setup, surfaces);
    const hostResults = report.consumerProbeSurfaces.filter(({ host: resultHost }) => resultHost === host);
    assert.strictEqual(report.consumerProbe, 'FAIL', host);
    assert.deepStrictEqual(hostResults.map(({ status, reasonCode }) => [status, reasonCode]), surfaces.map(() => ['FAIL', 'MARKER_MISSING']));
  }
});

test('testConsumerProbe_HeaderExportAndUsageCardOutput_Agree', () => {
  assert.strictEqual(typeof HELP_CATALOG_HEADER, 'string');
  assert.notStrictEqual(HELP_CATALOG_HEADER.trim(), '');
  const script = spawnSync(process.execPath, [path.join(ROOT, 'skills', 'flow-guide', 'scripts', 'usage-card.js')], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.ifError(script.error);
  assert.strictEqual(script.status, 0, script.stderr);
  assert.ok(script.stdout.startsWith(`${HELP_CATALOG_HEADER}\n`), 'header is the first usage-card output line');
});

test('testConsumerProbe_HeaderDoesNotAppearInAnyHostCanaryArgv', () => {
  assert.strictEqual(typeof HELP_CATALOG_HEADER, 'string');
  const { buildCanary } = require(PROBE);
  for (const { host } of HOSTS) {
    const { args } = buildCanary(host);
    assert.ok(args.every((arg) => !arg.includes(HELP_CATALOG_HEADER)), host);
  }
});

test('testConsumerProbes_RealUsageCardOutput_PassesAllHosts', () => {
  const script = spawnSync(process.execPath, [path.join(ROOT, 'skills', 'flow-guide', 'scripts', 'usage-card.js')], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.ifError(script.error);
  assert.strictEqual(script.status, 0, script.stderr);
  for (const { host, cli, surfaces } of HOSTS) {
    const setup = fixture();
    fakeHost(setup, cli, { stdout: script.stdout });
    const report = probes(setup, surfaces);
    assert.strictEqual(report.consumerProbe, 'PASS', host);
    assert.deepStrictEqual(
      report.consumerProbeSurfaces.map(({ status, reasonCode }) => [status, reasonCode]),
      surfaces.map(() => ['PASS', null]),
    );
  }
});

const PUBLIC_NAMES = require('../skills/flow-guide/references/codex-usage-catalog.json').entries.map(entryName);

function translatedCatalog(names) {
  return ['可用技能清單（唯讀）：', ...names.map((name) => `- ${name}：繁體中文摘要`)].join('\n');
}

function probeEveryHost(stdout) {
  return HOSTS.map(({ host, cli, surfaces }) => {
    const setup = fixture();
    fakeHost(setup, cli, { stdout });
    const report = probes(setup, surfaces);
    return { host, results: report.consumerProbeSurfaces.map(({ status, reasonCode }) => [status, reasonCode]), surfaces };
  });
}

test('testConsumerProbes_TranslatedCatalogWithEveryPublicName_PassesAllHosts', () => {
  assert.ok(PUBLIC_NAMES.length > 0);
  for (const { host, results, surfaces } of probeEveryHost(translatedCatalog(PUBLIC_NAMES))) {
    assert.deepStrictEqual(results, surfaces.map(() => ['PASS', null]), host);
  }
});

test('testConsumerProbes_TranslatedCatalogMissingOneName_FailsMarkerCheck', () => {
  for (const { host, results, surfaces } of probeEveryHost(translatedCatalog(PUBLIC_NAMES.slice(1)))) {
    assert.deepStrictEqual(results, surfaces.map(() => ['FAIL', 'MARKER_MISSING']), host);
  }
  for (const missing of PUBLIC_NAMES) {
    const setup = fixture();
    fakeHost(setup, 'claude', { stdout: translatedCatalog(PUBLIC_NAMES.filter((name) => name !== missing)) });
    const [entry] = probes(setup, ['claude']).consumerProbeSurfaces;
    assert.deepStrictEqual([entry.status, entry.reasonCode], ['FAIL', 'MARKER_MISSING'], missing);
  }
});

test('testConsumerProbes_TranslatedCatalogNameOnlyInsideHyphenatedWord_FailsMarkerCheck', () => {
  const [first, ...rest] = PUBLIC_NAMES;
  for (const wrapped of [`${first}-extra`, `pre-${first}`, `${first}2`, `x${first}`]) {
    for (const { host, results, surfaces } of probeEveryHost(translatedCatalog([wrapped, ...rest]))) {
      assert.deepStrictEqual(results, surfaces.map(() => ['FAIL', 'MARKER_MISSING']), `${host} ${wrapped}`);
    }
  }
});

test('testConsumerProbes_TranslatedCatalogWithNonzeroExit_KeepsExitFailure', () => {
  const setup = fixture();
  fakeHost(setup, 'claude', { stdout: translatedCatalog(PUBLIC_NAMES), exitCode: 7 });
  const [entry] = probes(setup, ['claude']).consumerProbeSurfaces;
  assert.deepStrictEqual([entry.status, entry.reasonCode], ['FAIL', 'PROBE_EXIT_FAILED']);
});

test('testFlowGuideHelp_RelaysUsageCardOutputAndNamesHeader', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'skills', 'flow-guide', 'SKILL.md'), 'utf8');
  const section = skill.split(/^## `help`\r?$/m)[1]?.split(/^## /m)[0] || '';
  assert.notStrictEqual(section, '', 'help section exists');
  assert.ok(section.includes(HELP_CATALOG_HEADER), 'help section names the exported header');
  assert.match(section, /relay the script output unchanged, starting with its first line/i);
});

test('testConsumerProbes_AllConfiguredSurfaces_PassOncePerHost', () => {
  const setup = fixture();
  for (const { cli } of HOSTS) fakeHost(setup, cli);
  const { consumerProbe, consumerProbeSurfaces } = probes(setup, HOSTS.flatMap(({ surfaces }) => surfaces));
  assert.strictEqual(consumerProbe, 'PASS');
  const evidence = normalizeConsumerEvidence({ stage: 'CONSUMER', environment: 'local', surfaceResults: consumerProbeSurfaces });
  assert.deepStrictEqual(
    evidence.surfaceResults.map(({ surface, host, status, exitCode }) => [surface, host, status, exitCode]).sort(),
    HOSTS.flatMap(({ host, surfaces }) => surfaces.map((surface) => [surface, host, 'PASS', 0])).sort(),
  );
  for (const { cli, args } of HOSTS) {
    assert.strictEqual(fs.readFileSync(path.join(setup.log, cli), 'utf8').trimEnd().split('\n').length, args.length, cli);
  }
});

for (const { host, cli, surfaces } of HOSTS) {
  const label = { claude: 'Claude', codex: 'Codex', agy: 'Agy' }[host];
  test(`testConsumerProbes_${label}NonzeroExitOrMissingMarker_Fails`, () => {
    const setup = fixture();
    fakeHost(setup, cli, { exitCode: 7 });
    const failedExit = probes(setup, surfaces);
    assert.strictEqual(failedExit.consumerProbe, 'FAIL');
    assert.deepStrictEqual(failedExit.consumerProbeSurfaces.map(({ exitCode }) => exitCode), surfaces.map(() => 7));

    fakeHost(setup, cli, { stdout: 'ordinary output' });
    const missingMarker = probes(setup, surfaces);
    assert.strictEqual(missingMarker.consumerProbe, 'FAIL');
    assert.deepStrictEqual(missingMarker.consumerProbeSurfaces.map(({ status, exitCode }) => [status, exitCode]), surfaces.map(() => ['FAIL', 0]));
  });

  test(`testConsumerProbes_${label}CliMissing_Blocks`, () => {
    const setup = fixture();
    const { consumerProbe, consumerProbeSurfaces } = probes(setup, surfaces);
    assert.strictEqual(consumerProbe, 'BLOCKED');
    for (const entry of consumerProbeSurfaces) {
      assert.strictEqual(entry.status, 'BLOCKED');
      assert.strictEqual(entry.reasonCode, 'CLI_NOT_FOUND');
      assert.strictEqual(entry.exitCode, null);
      assert.ok(entry.command.startsWith(`${cli} `));
    }
    assert.deepStrictEqual(fs.readdirSync(setup.log), []);
  });
}

test('testConsumerProbes_CodexRefusesUntrustedDirectory_BlocksWithOwnReason', () => {
  const refusal = 'echo "Not inside a trusted directory and --skip-git-repo-check was not specified." >&2';
  const outcome = (cli, surface, exitCode) => {
    const setup = fixture();
    fakeHost(setup, cli, { stdout: '', body: refusal, exitCode });
    const [entry] = probes(setup, [surface]).consumerProbeSurfaces;
    return [entry.status, entry.reasonCode, entry.exitCode];
  };
  assert.deepStrictEqual(outcome('codex', 'codex-native', 1), ['BLOCKED', 'DIRECTORY_NOT_TRUSTED', 1]);
  assert.deepStrictEqual(outcome('codex', 'codex-native', 0), ['FAIL', 'MARKER_MISSING', 0]);
  assert.deepStrictEqual(outcome('claude', 'claude', 1), ['FAIL', 'PROBE_EXIT_FAILED', 1]);
});

test('testConsumerProbes_FakeHostClis_ReceiveExactArgv', () => {
  const setup = fixture();
  for (const { cli } of HOSTS) fakeHost(setup, cli);
  const fallback = makeTempDir('dhpk-probe-path-');
  writeFile(path.join(fallback, 'codex'), '#!/bin/sh\nexit 99\n', 0o700);
  setup.env.PATH += path.delimiter + fallback;
  assert.strictEqual(probes(setup, HOSTS.flatMap(({ surfaces }) => surfaces)).consumerProbe, 'PASS');
  for (const { cli, args } of HOSTS) {
    assert.strictEqual(fs.readFileSync(path.join(setup.log, cli), 'utf8'), `${args.join('\n')}\n`, cli);
  }
});

test('testConsumerProbes_ConfiguredCursorSurfaces_RunNoCliAndKeepOverallResult', () => {
  const setup = fixture();
  fakeHost(setup, 'claude');
  fakeHost(setup, 'cursor-agent', { stdout: 'ordinary output' });
  const alone = probes(setup, CURSOR_SURFACES);
  assert.strictEqual(alone.consumerProbe, 'NOT_RUN');
  assert.deepStrictEqual(
    alone.consumerProbeSurfaces.map(({ surface, status, reasonCode, command }) => [surface, status, reasonCode, command]).sort(),
    CURSOR_SURFACES.map((surface) => [surface, 'NOT_RUN', 'NO_CLI_PROBE', null]),
  );
  assert.strictEqual(probes(setup, ['claude', ...CURSOR_SURFACES]).consumerProbe, 'PASS');
  assert.deepStrictEqual(fs.readdirSync(setup.log), ['claude']);
});

test('testConsumerVerify_TextOutput_NamesOnlySurfacesThatDidNotPass', () => {
  const setup = fixture({ claude: true });
  fakeHost(setup, 'claude', { stdout: 'ordinary output' });
  const failed = invoke(setup, ['verify'], ['--consumer-probe']);
  assert.strictEqual(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /^ {2}claude: FAIL \[MARKER_MISSING\]$/m);
  assert.match(failed.stdout, /^ {2}codex-native: NOT_RUN \[SURFACE_ABSENT\]$/m);

  fakeHost(setup, 'claude');
  const passed = invoke(setup, ['verify'], ['--consumer-probe']);
  assert.strictEqual(passed.status, 0, passed.stderr);
  assert.doesNotMatch(passed.stdout, /^ {2}claude: /m);
  assert.doesNotMatch(invoke(setup, ['verify']).stdout, /SURFACE_ABSENT/);
});

test('testConsumerVerify_AbsentSurfaces_SkipTheirHostClis', () => {
  const setup = fixture({ claude: true });
  for (const { cli } of HOSTS) fakeHost(setup, cli);
  const report = verify(setup, ['--consumer-probe']);
  const absent = Object.entries(report.structural.surfaces).filter(([, { state }]) => state === 'ABSENT').map(([surface]) => surface);
  assert.strictEqual(absent.length, 4);
  assert.deepStrictEqual(report.consumerProbeSurfaces.filter(({ status }) => status === 'NOT_RUN').map(({ surface }) => surface).sort(), absent.sort());
  assert.deepStrictEqual(fs.readdirSync(setup.log), ['claude']);
});

test('testConsumerVerify_StructuralBlocked_SkipsAllCanaries', () => {
  const setup = fixture({ claude: true });
  fakeHost(setup, 'claude');
  writeFile(path.join(setup.project, '.claude', 'dhpk', '.dhpk-asset-receipt.json'), '{not-json');
  const report = verify(setup, ['--consumer-probe'], 2);
  assert.strictEqual(report.structural.verdict, 'BLOCKED');
  assert.strictEqual(report.consumerProbe, 'NOT_RUN');
  assert.ok(report.consumerProbeSurfaces.every(({ status, reasonCode }) => status === 'NOT_RUN' && reasonCode === 'STRUCTURAL_BLOCKED'));
  assert.strictEqual(report.consumerProbeSurfaces.length, 5);
  assert.deepStrictEqual(fs.readdirSync(setup.log), []);
});

test('testConsumerVerify_FailedProbe_RaisesCleanStructuralExitToOne', () => {
  const setup = fixture({ claude: true });
  fakeHost(setup, 'claude', { exitCode: 7 });
  assert.strictEqual(verify(setup).structural.verdict, 'CURRENT');
  const report = verify(setup, ['--consumer-probe'], 1);
  assert.strictEqual(report.structural.verdict, 'CURRENT');
  assert.strictEqual(report.consumerProbe, 'FAIL');
});

test('testConsumerVerify_BlockedProbe_RaisesCleanStructuralExitAndKeepsEvidence', () => {
  const setup = fixture({ claude: true });
  assert.strictEqual(verify(setup).structural.verdict, 'CURRENT');
  const report = verify(setup, ['--consumer-probe'], 1);
  const entry = report.consumerProbeSurfaces.find(({ surface }) => surface === 'claude');
  assert.strictEqual(report.structural.verdict, 'CURRENT');
  assert.strictEqual(report.consumerProbe, 'BLOCKED');
  assert.strictEqual(entry.reasonCode, 'CLI_NOT_FOUND');
  assert.strictEqual(entry.command, "claude -p '/dhpk:flow-guide help'");
});

test('testConsumerVerify_PassOrNotRunProbe_PreservesStructuralExit', () => {
  const absent = fixture();
  const current = fixture({ claude: true });
  fakeHost(current, 'claude');
  for (const [setup, status] of [[absent, 'NOT_RUN'], [current, 'PASS']]) {
    for (const [flags, exitCode] of [[[], 0], [['--expect-project-surfaces', 'claude'], 1]]) {
      const baseline = verify(setup, flags, exitCode);
      const report = verify(setup, [...flags, '--consumer-probe'], exitCode);
      assert.strictEqual(baseline.consumerProbe, 'NOT_RUN');
      assert.strictEqual(report.consumerProbe, status);
      assert.deepStrictEqual(report.structural, baseline.structural);
    }
  }
});

test('testConsumerProbes_SecretAndLargeMultibyteOutput_RedactsAndBoundsTail', () => {
  const setup = fixture();
  const secret = 'synthetic-probe-secret-value';
  const padding = 'é'.repeat(DEFAULT_TAIL_BYTES / 2);
  fakeHost(setup, 'claude', { stdout: `${HELP_CATALOG_HEADER}\n${padding}\ntoken=${secret}` });
  const report = probes(setup, ['claude']);
  assert.strictEqual(report.consumerProbe, 'PASS', 'marker can precede the retained tail');
  const { stdoutTail } = report.consumerProbeSurfaces[0];
  assert.match(stdoutTail, /token: <redacted>/);
  assert.doesNotMatch(stdoutTail, new RegExp(secret));
  assert.ok(Buffer.byteLength(stdoutTail) <= DEFAULT_TAIL_BYTES, 'evidence limit is in bytes');
  assert.ok(!stdoutTail.includes('\ufffd'), 'tail starts on a UTF-8 boundary');

  fakeHost(setup, 'claude', { stdout: `${HELP_CATALOG_HEADER}\ntoken=\"${secret}${padding}\"` });
  const crossingTail = probes(setup, ['claude']).consumerProbeSurfaces[0].stdoutTail;
  assert.match(crossingTail, /token: <redacted>/, 'redact the assignment before truncating its beginning');
  assert.ok(!crossingTail.includes('é'));
});

test('testConsumerProbes_FullProbeRun_LeavesProjectHomeAndStateByteIdentical', () => {
  const setup = fixture({ claude: true });
  for (const { cli } of HOSTS) fakeHost(setup, cli);
  writeFile(path.join(setup.project, 'project.txt'), 'project data');
  writeFile(path.join(setup.state, 'history.jsonl'), '{"action":"install"}\n');
  const snapshot = () => [setup.project, setup.home, setup.state].map(snapshotTree);
  const before = snapshot();
  assert.strictEqual(probes(setup, HOSTS.flatMap(({ surfaces }) => surfaces)).consumerProbe, 'PASS');
  assert.strictEqual(verify(setup, ['--consumer-probe']).consumerProbe, 'PASS');
  assert.deepStrictEqual(snapshot(), before);
  const source = fs.readFileSync(require.resolve(PROBE), 'utf8');
  assert.doesNotMatch(source, /\b(?:writeFile|appendFile|mkdir|rm|cp)(?:Sync)?\b/);
});

test('testConsumerCanaries_DocumentedArgv_MatchesCodeAndLocalizedFlag', () => {
  const { buildCanary } = require(PROBE);
  const english = fs.readFileSync(path.join(ROOT, 'docs', 'platform-installation.md'), 'utf8');
  const chinese = fs.readFileSync(path.join(ROOT, 'docs', 'platform-installation.zh-TW.md'), 'utf8');
  const rows = [...english.matchAll(/^\| ([^|]+) \| `([^`]+)` \|$/gm)];
  assert.deepStrictEqual(rows.map(([, label]) => label.toLowerCase()).sort(), HOSTS.map(({ host }) => host).sort());
  for (const [, label, documented] of rows) {
    const { command, args } = buildCanary(label.toLowerCase());
    const argv = [command, ...args.map((arg) => arg.includes(' ') ? `'${arg}'` : arg)];
    assert.strictEqual(documented, argv.join(' '), label);
  }
  for (const doc of [english, chinese]) {
    assert.match(doc, /`dhpk-install verify --consumer-probe/);
    assert.match(doc, /`consumerProbeSurfaces`/);
    assert.match(doc, /`NO_CLI_PROBE`/);
    assert.match(doc, /`DIRECTORY_NOT_TRUSTED`/);
    assert.match(doc, /`CLI_INSIDE_PROJECT`/);
    assert.match(doc, /`CLI_VERSION_MANAGER_SHIM`/);
  }
});

test('testConsumerProbes_VersionManagerShim_BlocksBeforeRunner', () => {
  const setup = fixture();
  writeFile(path.join(setup.bin, 'mise'), '#!/bin/sh\n', 0o700);
  fs.symlinkSync('mise', path.join(setup.bin, 'claude'));
  writeFile(path.join(setup.bin, 'codex'), '#!/usr/bin/env bash\n# asdf-plugin: codex 1\nexec asdf exec "codex" "$@"\n', 0o700);
  const { consumerProbe, consumerProbeSurfaces } = probes(setup, ['claude', 'codex-native'], { run: () => assert.fail('must not spawn') });
  assert.strictEqual(consumerProbe, 'BLOCKED');
  assert.deepStrictEqual(consumerProbeSurfaces.map(({ status, reasonCode }) => [status, reasonCode]), [
    ['BLOCKED', 'CLI_VERSION_MANAGER_SHIM'], ['BLOCKED', 'CLI_VERSION_MANAGER_SHIM'],
  ]);
});

test('testConsumerProbes_NonExecutableFileOrDirectory_BlocksBeforeRunner', () => {
  const setup = fixture();
  fakeHost(setup, 'claude', { mode: 0o600 });
  fs.mkdirSync(path.join(setup.bin, 'codex'));
  const { consumerProbeSurfaces } = probes(setup, ['claude', 'codex-native'], { run: () => assert.fail('must not spawn') });
  assert.deepStrictEqual(consumerProbeSurfaces.map(({ status, reasonCode }) => [status, reasonCode]), [
    ['BLOCKED', 'CLI_NOT_EXECUTABLE'], ['BLOCKED', 'CLI_NOT_EXECUTABLE'],
  ]);
});

test('testConsumerProbes_RelativePathEntry_DoesNotResolveInsideProjectRoot', () => {
  const setup = fixture();
  setup.env.PATH = 'bin';
  writeFile(path.join(setup.project, 'bin', 'claude'), '', 0o700);
  const marker = path.join(setup.log, 'runner-called');
  const report = probes(setup, ['claude'], {
    run: () => {
      writeFile(marker, 'called');
      return { exitCode: 0, stdout: HELP_CATALOG_HEADER };
    },
  });
  assert.strictEqual(fs.existsSync(marker), false, 'relative PATH entry must not reach the Host runner');
  assert.strictEqual(report.consumerProbe, 'BLOCKED');
  assert.strictEqual(report.consumerProbeSurfaces[0].reasonCode, 'CLI_INSIDE_PROJECT');
});

const INSIDE_PROJECT_ENTRY = {
  surface: 'claude',
  host: 'claude',
  status: 'BLOCKED',
  command: "claude -p '/dhpk:flow-guide help'",
  exitCode: null,
  stdoutTail: '',
  reasonCode: 'CLI_INSIDE_PROJECT',
};

test('testConsumerProbes_ExecutableOnlyInsideProject_BlocksWithInsideProjectReason', () => {
  const setup = fixture();
  const inside = path.join(setup.project, 'bin');
  writeFile(path.join(inside, 'claude'), '', 0o700);
  fakeHost(setup, 'claude', { mode: 0o600 });
  for (const entries of [[inside], [inside, setup.bin]]) {
    setup.env.PATH = entries.join(path.delimiter);
    const report = probes(setup, ['claude'], { run: () => assert.fail('must not spawn') });
    assert.strictEqual(report.consumerProbe, 'BLOCKED');
    assert.deepStrictEqual(report.consumerProbeSurfaces, [INSIDE_PROJECT_ENTRY]);
  }
});

test('testConsumerProbes_SymlinkIntoProject_BlocksWithInsideProjectReason', () => {
  const setup = fixture();
  const target = path.join(setup.project, 'tools', 'claude');
  writeFile(target, '', 0o700);
  fs.symlinkSync(target, path.join(setup.bin, 'claude'));
  const report = probes(setup, ['claude'], { run: () => assert.fail('must not spawn') });
  assert.strictEqual(report.consumerProbe, 'BLOCKED');
  assert.deepStrictEqual(report.consumerProbeSurfaces, [INSIDE_PROJECT_ENTRY]);
});

test('testConsumerProbes_OtherSpellingOfProjectRoot_BlocksWithInsideProjectReason', () => {
  const setup = fixture();
  writeFile(path.join(setup.project, 'bin', 'claude'), '', 0o700);
  const alias = path.join(setup.home, 'alias');
  fs.symlinkSync(setup.project, alias);
  setup.env.PATH = path.join(alias, 'bin');
  const originalRealpath = fs.realpathSync;
  // A case-insensitive file system keeps the spelling of the caller in realpath.
  fs.realpathSync = (target, ...rest) => (
    String(target).startsWith(`${alias}${path.sep}`) ? target : originalRealpath(target, ...rest)
  );
  try {
    const report = probes(setup, ['claude'], { run: () => assert.fail('must not spawn') });
    assert.strictEqual(report.consumerProbe, 'BLOCKED');
    assert.deepStrictEqual(report.consumerProbeSurfaces, [INSIDE_PROJECT_ENTRY]);
  } finally {
    fs.realpathSync = originalRealpath;
  }
});

test('testConsumerProbes_FileIdentityUnreadable_BlocksBeforeRunner', () => {
  const setup = fixture();
  fakeHost(setup, 'claude');
  const originalStat = fs.statSync;
  fs.statSync = (target, options) => {
    if (options?.bigint) throw Object.assign(new Error('identity unreadable'), { code: 'EIO' });
    return originalStat(target, options);
  };
  try {
    const report = probes(setup, ['claude'], { run: () => assert.fail('must not spawn') });
    assert.strictEqual(report.consumerProbe, 'BLOCKED');
    assert.strictEqual(report.consumerProbeSurfaces[0].reasonCode, 'CLI_INSIDE_PROJECT');
  } finally {
    fs.statSync = originalStat;
  }
});

test('testConsumerProbes_ProjectLinkToOutsideProgram_BlocksWithInsideProjectReason', () => {
  const setup = fixture();
  const inside = path.join(setup.project, 'bin');
  fs.mkdirSync(inside, { recursive: true });
  fs.symlinkSync('/bin/sh', path.join(inside, 'claude'));
  setup.env.PATH = inside;
  const report = probes(setup, ['claude'], { run: () => assert.fail('must not spawn') });
  assert.strictEqual(report.consumerProbe, 'BLOCKED');
  assert.deepStrictEqual(report.consumerProbeSurfaces, [INSIDE_PROJECT_ENTRY]);
});

test('testConsumerProbes_InsideProjectThenOutsideEntry_RunsOutsideExecutable', () => {
  const setup = fixture();
  const inside = path.join(setup.project, 'bin');
  writeFile(path.join(inside, 'claude'), '', 0o700);
  fakeHost(setup, 'claude');
  setup.env.PATH = [inside, setup.bin].join(path.delimiter);
  const executables = [];
  const report = probes(setup, ['claude'], {
    run: (executable) => {
      executables.push(executable);
      return { exitCode: 0, stdout: HELP_CATALOG_HEADER };
    },
  });
  assert.strictEqual(report.consumerProbe, 'PASS');
  assert.deepStrictEqual(executables, [path.join(setup.bin, 'claude')]);
});

test('testConsumerProbes_SuccessfulHostRunner_RequestsProcessGroupCleanup', () => {
  const setup = fixture();
  fakeHost(setup, 'claude');
  const report = probes(setup, ['claude'], {
    run: (_executable, _args, options) => {
      assert.strictEqual(options.reapGroup, 'always');
      return { exitCode: 0, stdout: HELP_CATALOG_HEADER };
    },
  });
  assert.strictEqual(report.consumerProbe, 'PASS');
});

test('testConsumerProbes_TimedOutProbeAndMissingCli_AggregatesFail', () => {
  const setup = fixture();
  fakeHost(setup, 'claude', { body: 'exec /bin/sleep 5' });
  const { consumerProbe, consumerProbeSurfaces } = probes(setup, ['claude', 'codex-native'], { timeoutMs: 100 });
  assert.strictEqual(consumerProbe, 'FAIL');
  assert.deepStrictEqual(consumerProbeSurfaces.map(({ status, reasonCode }) => [status, reasonCode]), [
    ['FAIL', 'PROBE_TIMEOUT'], ['BLOCKED', 'CLI_NOT_FOUND'],
  ]);
});

test('testConsumerProbes_DefaultBudget_Passes120SecondsToRunner', () => {
  const setup = fixture();
  fakeHost(setup, 'claude');
  const budgets = [];
  const report = probes(setup, ['claude'], {
    run: (_executable, _args, options) => {
      budgets.push(options.timeoutMs);
      return { exitCode: 0, stdout: HELP_CATALOG_HEADER };
    },
  });
  assert.strictEqual(report.consumerProbe, 'PASS');
  assert.deepStrictEqual(budgets, [120000]);
});

test('testConsumerVerify_UpgradePlanAndProbeFlags_CombinesBothAndShowsHelp', () => {
  const setup = fixture({ claude: true });
  fakeHost(setup, 'claude');
  const planOnly = verify(setup, ['--upgrade-plan']);
  const combined = verify(setup, ['--consumer-probe', '--upgrade-plan']);
  assert.ok(planOnly.upgradePlan);
  assert.deepStrictEqual(combined.upgradePlan, planOnly.upgradePlan);
  assert.strictEqual(combined.consumerProbe, 'PASS');
  const text = invoke(setup, ['verify'], ['--consumer-probe', '--upgrade-plan']);
  assert.strictEqual(text.status, 0, text.stderr);
  assert.match(text.stdout, /consumerProbe=PASS/);
  assert.match(text.stdout, /Upgrade plan:/);
  for (const args of [['--help'], ['verify', '--help']]) {
    const help = spawnSync(process.execPath, [CLI, ...args], { env: setup.env, encoding: 'utf8' });
    assert.strictEqual(help.status, 0, help.stderr);
    assert.match(help.stdout, /--consumer-probe/);
  }
});

// A global CLI that is a link to an `env` script, with the interpreter name
// also in the project and the project directory first on PATH.
function interpreterSetup() {
  const setup = fixture();
  const root = path.dirname(setup.project);
  const inside = path.join(setup.project, 'bin');
  const interpreterDir = path.join(root, 'interpreter');
  const marker = path.join(root, 'project-interpreter-ran');
  const ran = path.join(root, 'outside-interpreter-ran');
  writeFile(path.join(inside, 'dhpk-fake-interp'), `#!/bin/sh\necho ran >> '${marker}'\n`, 0o755);
  writeFile(path.join(interpreterDir, 'dhpk-fake-interp'), [
    '#!/bin/sh',
    `printf '%s\\n' "$1" "$PATH" >> '${ran}'`,
    `printf '%s\\n' '${HELP_CATALOG_HEADER}'`,
    '',
  ].join('\n'), 0o755);
  writeFile(path.join(root, 'claude-script'), '#!/usr/bin/env dhpk-fake-interp\n', 0o755);
  const candidate = path.join(setup.bin, 'claude');
  fs.symlinkSync(path.join(root, 'claude-script'), candidate);
  setup.env.PATH = [inside, setup.bin, interpreterDir].join(path.delimiter);
  return { setup, candidate, marker, ran, childPath: [setup.bin, interpreterDir].join(path.delimiter) };
}

test('testConsumerProbes_EnvShebangCli_RunsOutsideInterpreterNotProjectOne', () => {
  const { setup, candidate, marker, ran, childPath } = interpreterSetup();
  const report = probes(setup, ['claude']);
  assert.strictEqual(fs.existsSync(marker), false, 'the project interpreter must not run');
  assert.strictEqual(fs.readFileSync(ran, 'utf8'), `${candidate}\n${childPath}\n`);
  assert.strictEqual(report.consumerProbe, 'PASS', JSON.stringify(report));
});

test('testConsumerProbes_LinkedCli_StartsPathSpellingWithPathOutsideProject', () => {
  const { setup, candidate, childPath } = interpreterSetup();
  const before = { ...setup.env };
  const seen = [];
  probes(setup, ['claude'], {
    run: (command, args, options) => {
      seen.push({ command, env: options.env });
      return { exitCode: 0, stdout: HELP_CATALOG_HEADER, stderr: '' };
    },
  });
  assert.deepStrictEqual(seen, [{ command: candidate, env: { ...before, PATH: childPath } }]);
  assert.deepStrictEqual(setup.env, before);
});

// --- probe replay ---

test('update --all cache reuses the original probe duration without reaping the process group twice', () => {
  const env = setup('probe-cache-timeout');
  fs.writeFileSync(path.join(env.binDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const processGroup = 24680;
  let spawnCalls = 0;
  const reaps = [];
  const spawn = (_command, args) => {
    if (args.join(' ') === PLUGIN_LIST_QUERY) {
      spawnCalls += 1;
      const error = Object.assign(new Error('probe timed out'), { code: 'ETIMEDOUT' });
      return {
        status: null, signal: 'SIGKILL', error, pid: processGroup,
        stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), probeDurationMs: 220,
      };
    }
    return { status: 0, signal: null, error: null, pid: undefined, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  };
  const originalKill = process.kill;
  process.kill = (pid, signal) => {
    if (pid === -processGroup && signal === 'SIGKILL') {
      reaps.push([pid, signal]);
      const error = new Error('already reaped');
      error.code = 'ESRCH';
      throw error;
    }
    return originalKill.call(process, pid, signal);
  };
  let result;
  try {
    result = updateAll({
      ...env,
      path: `${env.binDir}:${NODE_BASH_ONLY_PATH}`,
      extraEnv: { DHPK_CODEX_PROBE_TIMEOUT_MS: '300' },
    }, { spawn });
  } finally {
    process.kill = originalKill;
  }
  const diagnostic = result.status.surfaces['codex-native'].diagnostics
    .find((item) => item.code === 'CODEX_PROBE_TIMEOUT');

  assert.strictEqual(spawnCalls, 1);
  assert.ok(diagnostic, JSON.stringify(result.status.surfaces['codex-native'].diagnostics));
  assert.strictEqual(diagnostic.probe.durationMs, 220);
  assert.deepStrictEqual(reaps, [[-processGroup, 'SIGKILL']]);
});

test('update --all preserves an unparsable probe result when reusing it', () => {
  const env = setup('probe-unparseable');
  const log = stubCodex(env, { invalid: true });

  const report = updateAll(env);
  const diagnostic = report.status.surfaces['codex-native'].diagnostics
    .find((item) => item.code === 'CODEX_PROBE_UNPARSEABLE');

  assert.ok(diagnostic, JSON.stringify(report.status.surfaces['codex-native'].diagnostics));
  assert.strictEqual(queryCount(log, PLUGIN_LIST_QUERY), 1);
});

// --- probe cache ---

function stubLinkedCodex(env, options) {
  const log = stubCodex(env, options);
  const link = path.join(env.binDir, 'codex');
  fs.renameSync(link, link + '.js');
  fs.symlinkSync('codex.js', link);
  return log;
}

test('update --all dry-run runs each symlinked Codex query once per process', () => {
  const env = setup('probe-cache');
  leftoverReceipt(env);
  const log = stubLinkedCodex(env);

  for (let index = 0; index < 2; index += 1) {
    const result = runCli([
      'update', '--all', '--dry-run', '--project-root', env.project, '--json',
    ], env);
    assert.notStrictEqual(result.status, 64, result.stderr);
    parseJson(result, `probe cache ${index}`);
  }

  assert.strictEqual(queryCount(log, PLUGIN_LIST_QUERY), 2, fs.readFileSync(log, 'utf8'));
  assert.strictEqual(queryCount(log, PLUGIN_LIST_QUERY, 'codex'), 0);
  assert.strictEqual(queryCount(log, 'debug prompt-input'), 2);
});

const timeoutDiagnostic = (report) => report.status.surfaces['codex-native'].diagnostics
  .find((item) => item.code === 'CODEX_PROBE_TIMEOUT');

// `prepare` receives the stub file before dhpk runs it.
function assertOneCachedTimeout(prepare = () => {}) {
  const { result: { log, report } } = runUntilKilled({
    limitMs: 150,
    run: (timeoutMs) => {
      const env = setup('probe-timeout');
      leftoverReceipt(env);
      const log = stubLinkedCodex(env, { timeoutMs });
      prepare(path.join(env.binDir, 'codex'));
      return { log, report: updateAll(env) };
    },
    killed: ({ report }) => Boolean(timeoutDiagnostic(report)),
    reached: ({ log }) => fs.existsSync(log) && queryCount(log, PLUGIN_LIST_QUERY) >= 1,
  });
  const diagnostic = timeoutDiagnostic(report);

  assert.ok(diagnostic.probe.durationMs >= 100, JSON.stringify(diagnostic.probe));
  assert.strictEqual(queryCount(log, PLUGIN_LIST_QUERY), 1, fs.readFileSync(log, 'utf8'));
}

test('update --all reports one cached timeout with the existing diagnostic', () => {
  assertOneCachedTimeout();
});

test('the cached timeout case passes when the Codex stub starts 0.3 s late', () => {
  assertOneCachedTimeout((stub) => {
    const script = fs.readFileSync(stub, 'utf8');
    const late = script.replace('#!/bin/sh\n', '#!/bin/sh\n/bin/sleep 0.3\n');
    assert.notStrictEqual(late, script, 'the stub no longer starts with the line that the late start follows');
    fs.writeFileSync(stub, late);
  });
});

run('dhpk-install-consumer-probe');
