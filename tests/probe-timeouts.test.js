'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { setup, runLifecycle } = require('./_lib/dhpk-install-update-fixtures');
const { stubCodex } = require('./_lib/dhpk-install-probe-stub');
const {
  runUntilKilled,
  callWithOuterLimit,
  ANSWER_LIMIT_MS,
  OUTER_LIMIT_MS,
  CHILD_LIFETIME_MS,
} = require('./_lib/run-until-killed');
const { pollUntil, hasContent, processGone, processGroupGone, killRecorded } = require('./_lib/poll-until');
const { inspectStatus, formatStatusReport } = require('../scripts/lib/dhpk-install-status');
const { resolveCodexProbeTimeoutMs, classifyProbeOutcome } = require('../scripts/lib/host-observation');

// --- codex native probe timeout ---

// Status codex-native probe budget and timeout classification (#1613).

const ROOT = path.join(__dirname, '..');
const TIMEOUT_ENV_NAMES = ['DHPK_CODEX_PROBE_TIMEOUT_MS', 'DHPK_CODEX_PROBE_TIMEOUT_SECONDS'];

function timedOutResult() {
  return {
    status: null,
    signal: 'SIGKILL',
    error: Object.assign(new Error('spawnSync codex ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    stdout: '',
    stderr: '',
    pid: null,
  };
}

function okResult(payload) {
  return { status: 0, stdout: payload, stderr: '', pid: null };
}

// `onPluginList` receives the spawn options of the `codex plugin list` call
// and returns the fake spawn result for it.
// `userConfig` and `projectConfig` are config.toml text, or a function that
// creates the path; `null` makes it a directory, which cannot be read even as root.
function statusFor({
  env = {}, strict = false, registry = null, all = false, offline = false, userConfig, projectConfig, onPluginList,
}) {
  const root = makeTempDir('dhpk-codex-timeout-');
  const bin = path.join(root, 'bin');
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\n[ "$1" = plugin ] || exit 0\nwhile :; do :; done\n', { mode: 0o755 });
  if (registry) {
    fs.mkdirSync(path.join(home, '.codex', 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'plugins', 'installed_plugins.json'),
      typeof registry === 'string' ? registry : JSON.stringify(registry));
  }
  for (const [base, content] of [[home, userConfig], [project, projectConfig]]) {
    if (content === undefined) continue;
    const file = path.join(base, '.codex', 'config.toml');
    fs.mkdirSync(content === null ? file : path.dirname(file), { recursive: true });
    if (typeof content === 'function') content(file);
    else if (content !== null) fs.writeFileSync(file, content);
  }
  const spawn = (_command, args, options) => {
    if (args[0] === 'plugin') return onPluginList(options);
    // A readable `debug prompt-input` listing with no skills.
    return okResult(JSON.stringify([{ content: [{ type: 'input_text', text: '<skills_instructions>\n### Skill roots\n### Available skills\n</skills_instructions>' }] }]));
  };
  try {
    return inspectStatus({
      request: { surface: 'codex-native', projectRoot: project, strict, all, offline },
      root: ROOT,
      inventory: null,
      profiles: null,
      sourceVersion: '1.0.0',
      env: { HOME: home, PATH: `${bin}${path.delimiter}${NODE_BASH_ONLY_PATH}`, ...env },
      spawn: onPluginList ? spawn : undefined,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a hanging CLI is neither absent nor configured', () => {
  const report = statusFor({ strict: true, env: { DHPK_CODEX_PROBE_TIMEOUT_MS: '80' } });
  const { consumerVerifyReport } = require('../scripts/lib/dhpk-install-consumer-verify');
  const { selectProbeHosts } = require('../scripts/lib/dhpk-install-consumer-probe');
  const verify = consumerVerifyReport(report);
  assert.match(report.diagnostics.find(d => d.code === 'CODEX_PROBE_TIMEOUT').message,
    /codex plugin list --json --marketplace dhpk probe timed out after [0-9]+ ms/);
  assert.strictEqual(report.exitCode, 0);
  assert.strictEqual(verify.exitCode, 0);
  assert.ok(verify.structural.pass);
  assert.deepStrictEqual(verify.classified.optionalSurfacesAbsent, []);
  assert.strictEqual(report.summary.counts.unavailable, 1);
  assert.strictEqual(report.summary.counts.absent, 0);
  assert.deepStrictEqual(selectProbeHosts(report), []);
});

function recordedBudget(env) {
  let timeout = null;
  statusFor({
    env,
    onPluginList: (options) => {
      timeout = options.timeout;
      return okResult('{"installed":[],"available":[]}');
    },
  });
  return timeout;
}

test('status codex-native probe defaults to a 30 second budget', () => {
  assert.strictEqual(recordedBudget({}), 30000);
});

test('status codex-native probe honors DHPK_CODEX_PROBE_TIMEOUT_MS', () => {
  assert.strictEqual(recordedBudget({ DHPK_CODEX_PROBE_TIMEOUT_MS: '45000' }), 45000);
});

test('status codex-native probe honors DHPK_CODEX_PROBE_TIMEOUT_SECONDS', () => {
  assert.strictEqual(recordedBudget({ DHPK_CODEX_PROBE_TIMEOUT_SECONDS: '12' }), 12000);
});

test('status codex-native probe ignores invalid timeout values', () => {
  for (const bad of ['nope', '0', '-5']) {
    assert.strictEqual(recordedBudget({ DHPK_CODEX_PROBE_TIMEOUT_MS: bad }), 30000, `MS=${bad}`);
    assert.strictEqual(recordedBudget({ DHPK_CODEX_PROBE_TIMEOUT_SECONDS: bad }), 30000, `SECONDS=${bad}`);
  }
});

test('the shared resolver lets milliseconds win over seconds', () => {
  const env = { DHPK_CODEX_PROBE_TIMEOUT_MS: '1500', DHPK_CODEX_PROBE_TIMEOUT_SECONDS: '9' };
  assert.strictEqual(resolveCodexProbeTimeoutMs(env), 1500);
  assert.strictEqual(recordedBudget(env), 1500);
  assert.strictEqual(resolveCodexProbeTimeoutMs({ DHPK_CODEX_PROBE_TIMEOUT_MS: 'nope', DHPK_CODEX_PROBE_TIMEOUT_SECONDS: '9' }), 9000);
  assert.deepStrictEqual(TIMEOUT_ENV_NAMES.map((name) => resolveCodexProbeTimeoutMs({ [name]: '0' })), [30000, 30000]);
});

test('the resolver bounds overrides to plain decimal values up to one hour', () => {
  const ms = (value) => resolveCodexProbeTimeoutMs({ DHPK_CODEX_PROBE_TIMEOUT_MS: value });
  const seconds = (value) => resolveCodexProbeTimeoutMs({ DHPK_CODEX_PROBE_TIMEOUT_SECONDS: value });
  assert.strictEqual(ms('3600000'), 3600000);
  assert.strictEqual(seconds('3600'), 3600000);
  for (const bad of ['3600001', '9007199254741000', '0x10', '1e3', '1.5', ' ', '+5', '-5']) {
    assert.strictEqual(ms(bad), 30000, `MS=${bad}`);
  }
  for (const bad of ['3601', '9007199254741', '0x10', '1e3', '1.5']) {
    assert.strictEqual(seconds(bad), 30000, `SECONDS=${bad}`);
  }
  assert.strictEqual(resolveCodexProbeTimeoutMs({ DHPK_CODEX_PROBE_TIMEOUT_MS: '9007199254741000', DHPK_CODEX_PROBE_TIMEOUT_SECONDS: '9' }), 9000);
  assert.doesNotThrow(() => recordedBudget({ DHPK_CODEX_PROBE_TIMEOUT_SECONDS: '9007199254741' }));
  assert.strictEqual(recordedBudget({ DHPK_CODEX_PROBE_TIMEOUT_SECONDS: '9007199254741' }), 30000);
});

test('classifyProbeOutcome separates a timeout from other failures', () => {
  const timeout = classifyProbeOutcome({ timedOut: true, exitCode: null });
  assert.strictEqual(timeout.status, 'PROBE_TIMEOUT');
  assert.strictEqual(timeout.reason, 'host-cli-timeout');
  const failure = classifyProbeOutcome({ timedOut: false, exitCode: 1 });
  assert.strictEqual(failure.status, 'PROBE_FAILED');
});

test('a timed-out probe leaves codex-native UNAVAILABLE and non-blocking, even with --strict', () => {
  const report = statusFor({ strict: true, onPluginList: timedOutResult });
  const surface = report.surfaces['codex-native'];
  assert.strictEqual(surface.state, 'UNAVAILABLE');
  assert.strictEqual(surface.cli.status, 'PROBE_TIMEOUT');
  assert.notStrictEqual(report.summary.verdict, 'BLOCKED');
  assert.strictEqual(report.exitCode, 0);
  assert.ok(!surface.diagnostics.some((d) => d.code === 'CODEX_PROBE_FAILED'));
  assert.ok(!surface.diagnostics.some((d) => d.severity === 'blocked' || d.severity === 'drift'));
  assert.deepStrictEqual(report.summary.blockedReasons, []);
});

test('the timeout diagnostic names the budget, the elapsed time and both override variables', () => {
  const report = statusFor({ env: { DHPK_CODEX_PROBE_TIMEOUT_MS: '2500' }, onPluginList: timedOutResult });
  const surface = report.surfaces['codex-native'];
  const diagnostic = surface.diagnostics.find((d) => d.code === 'CODEX_PROBE_TIMEOUT');
  assert.ok(diagnostic, JSON.stringify(surface.diagnostics));
  assert.strictEqual(diagnostic.severity, 'warning');
  assert.match(diagnostic.message, /2500 ?ms/);
  assert.match(diagnostic.message, /DHPK_CODEX_PROBE_TIMEOUT_MS/);
  assert.match(diagnostic.message, /DHPK_CODEX_PROBE_TIMEOUT_SECONDS/);
  assert.ok(Number.isInteger(diagnostic.probe.durationMs));
  const remediation = JSON.stringify(surface.remediation);
  assert.match(remediation, /DHPK_CODEX_PROBE_TIMEOUT_MS/);
  assert.match(remediation, /DHPK_CODEX_PROBE_TIMEOUT_SECONDS/);
  assert.deepStrictEqual(report.remediation, surface.remediation);
});

test('a timed-out probe still reports installed when the registry lists dhpk@dhpk', () => {
  const report = statusFor({
    registry: { installed: [{ pluginId: 'dhpk@dhpk', version: '1.0.0', scope: 'user' }] },
    onPluginList: timedOutResult,
  });
  const surface = report.surfaces['codex-native'];
  assert.strictEqual(surface.installed, true);
  assert.notStrictEqual(surface.state, 'BLOCKED');
  assert.notStrictEqual(report.summary.verdict, 'BLOCKED');
});

test('a non-zero exit still reports BLOCKED CODEX_PROBE_FAILED', () => {
  const report = statusFor({ strict: true, onPluginList: () => ({ status: 3, stdout: '', stderr: 'boom', pid: null }) });
  const surface = report.surfaces['codex-native'];
  assert.strictEqual(surface.state, 'BLOCKED');
  assert.ok(surface.diagnostics.some((d) => d.code === 'CODEX_PROBE_FAILED' && d.severity === 'blocked'));
  assert.strictEqual(report.exitCode, 2);
});

test('an unparseable payload still reports BLOCKED CODEX_PROBE_UNPARSEABLE', () => {
  const report = statusFor({ onPluginList: () => okResult('not json') });
  const surface = report.surfaces['codex-native'];
  assert.strictEqual(surface.state, 'BLOCKED');
  assert.ok(surface.diagnostics.some((d) => d.code === 'CODEX_PROBE_UNPARSEABLE' && d.severity === 'blocked'));
});

// Every codex-native ABSENT result says why (#1858).

const missingCli = () => ({
  status: null,
  signal: null,
  error: Object.assign(new Error('spawnSync codex ENOENT'), { code: 'ENOENT' }),
  stdout: '',
  stderr: '',
  pid: null,
});
const listsNothing = () => okResult('{"installed":[],"available":[]}');

const ABSENT_CASES = [
  { name: 'CLI lists no dhpk@dhpk', opts: { onPluginList: listsNothing }, status: 'AVAILABLE', code: 'CODEX_CLI_LISTED_NO_DHPK', message: /no dhpk@dhpk.*codex plugin add dhpk@dhpk/ },
  { name: 'CLI not found', opts: { onPluginList: missingCli }, status: 'CLI_NOT_INSTALLED', code: 'CODEX_CLI_NOT_FOUND', message: /not found/ },
  { name: 'probe not run (offline)', opts: { offline: true, onPluginList: listsNothing }, cwd: false, status: 'NOT_RUN', code: 'CODEX_PROBE_NOT_RUN', message: /offline/ },
];

function assertNoDhpkNotice(surface) {
  const notice = surface.diagnostics.find((d) => d.code === 'CODEX_CLI_LISTED_NO_DHPK');
  assert.strictEqual(notice?.severity, 'notice',
    `cli=${surface.cli?.status} diagnostics=${surface.diagnostics.map((d) => d.code).join(',')}`);
  return notice;
}

test('a stub without timeoutMs may answer late and still be read (#2535)', () => {
  const env = setup('slow-stub');
  stubCodex(env);
  const stub = path.join(env.binDir, 'codex');
  fs.writeFileSync(stub, fs.readFileSync(stub, 'utf8').replace('\n', '\n/bin/sleep 0.3\n'));
  assertNoDhpkNotice(runLifecycle(env, ['codex-native', 'status']).surfaces['codex-native']);
});

for (const receipt of ['missing', 'present']) {
  test(`ABSENT native plugin is named with a leftover project sync receipt ${receipt}`, () => {
    const env = setup('native-notice');
    stubCodex(env);
    if (receipt === 'present') {
      fs.mkdirSync(path.join(env.project, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(env.project, '.codex', '.dhpk-installed.json'), 'invalid-receipt');
    }
    for (const all of [false, true]) {
      const args = all ? ['status', '--all'] : ['codex-native', 'status'];
      const report = runLifecycle(env, [...args, '--strict']);
      // A leftover receipt is drift, which --strict counts.
      assert.strictEqual(report.exitCode, receipt === 'present' ? 1 : 0);
      const surface = report.surfaces['codex-native'];
      assert.strictEqual(surface.state, receipt === 'present' ? 'DRIFT' : 'ABSENT');
      assert.strictEqual(surface.installed, false);
      const notice = assertNoDhpkNotice(surface);
      assert.match(notice.message, /codex plugin add dhpk@dhpk/);
      assert.doesNotMatch(notice.message, /codex-sync|invalid-receipt/);
    }
  });
}

for (const item of ABSENT_CASES) {
  test(`ABSENT codex-native carries a non-blocking diagnostic when ${item.name}`, () => {
    for (const all of [false, true]) {
      const report = statusFor({ ...item.opts, all, strict: true });
      const surface = report.surfaces['codex-native'];
      assert.strictEqual(surface.state, 'ABSENT', `all=${all}`);
      assert.strictEqual(surface.cli.status, item.status);
      const diagnostic = surface.diagnostics.find((d) => d.code === item.code);
      assert.ok(diagnostic, JSON.stringify(surface.diagnostics));
      assert.ok(['notice', 'warning'].includes(diagnostic.severity));
      assert.match(diagnostic.message, item.message);
      assert.strictEqual(surface.cli.cwd, item.cwd === false ? null : report.projectRoot);
      assert.ok(!surface.diagnostics.some((d) => d.severity === 'blocked' || d.severity === 'drift'));
      assert.ok(!report.summary.blockedReasons.includes(item.code));
      assert.ok(!report.summary.driftReasons.includes(item.code));
    }
  });

  test(`status codex-native and --all agree when ${item.name}`, () => {
    const codes = (report) => report.surfaces['codex-native'].diagnostics.map((d) => d.code).sort();
    const single = statusFor({ ...item.opts });
    const all = statusFor({ ...item.opts, all: true });
    assert.strictEqual(single.surfaces['codex-native'].state, all.surfaces['codex-native'].state);
    assert.deepStrictEqual(codes(single), codes(all));
  });
}

test('a registry record suppresses the ABSENT probe diagnostics', () => {
  const report = statusFor({
    registry: { installed: [{ pluginId: 'dhpk@dhpk', version: '1.0.0', scope: 'user' }] },
    onPluginList: listsNothing,
  });
  const surface = report.surfaces['codex-native'];
  assert.notStrictEqual(surface.state, 'ABSENT');
  const codes = surface.diagnostics.map((d) => d.code);
  assert.deepStrictEqual(codes.filter((c) => /^CODEX_CLI_|^CODEX_PROBE_NOT_RUN$/.test(c)), []);
});

test('a timed-out probe records the probe cwd', () => {
  const report = statusFor({ onPluginList: timedOutResult });
  assert.strictEqual(report.surfaces['codex-native'].cli.cwd, report.projectRoot);
});

test('the probe runs from the project root recorded in cli.cwd', () => {
  let probeCwd = null;
  const report = statusFor({ onPluginList: (options) => { probeCwd = options.cwd; return listsNothing(); } });
  assert.strictEqual(probeCwd, report.surfaces['codex-native'].cli.cwd);
});

test('the text report prints the CLI probe status for codex-native in both modes', () => {
  for (const item of ABSENT_CASES) {
    for (const all of [false, true]) {
      const report = statusFor({ ...item.opts, all });
      const text = formatStatusReport(report);
      assert.match(text, new RegExp(`cli-probe: status=${item.status} cwd=`), `${item.name} all=${all}`);
      assert.ok(text.includes(`cwd=${item.cwd === false ? 'n/a' : report.projectRoot}`));
    }
  }
});

test('status codex-native reads the plugin without waiting for the remote catalog', () => {
  const env = setup('scoped-list');
  stubCodex(env, { enabled: true });
  const report = runLifecycle(env, ['codex-native', 'status']);
  const surface = report.surfaces['codex-native'];
  assert.strictEqual(surface.cli.status, 'ENABLED', JSON.stringify(surface.diagnostics));
  assert.strictEqual(surface.state, 'CURRENT', JSON.stringify(surface.diagnostics));
});

// A broken dhpk marketplace snapshot (#2413).

const UPGRADE = 'codex plugin marketplace upgrade dhpk';

function snapshotStderr(marketplace = 'dhpk') {
  return [
    'WARNING: proceeding, even though we could not update PATH',
    'Error: failed to load configured marketplace snapshot(s):',
    `- \`${marketplace}\` at /codex/.tmp/marketplaces/${marketplace}: marketplace root does not contain a supported manifest`,
    '',
  ].join('\n');
}

const failsWith = (stderr) => () => ({ status: 1, stdout: '', stderr, pid: null });

function snapshotStatus(options = {}) {
  return statusFor({ strict: true, onPluginList: failsWith(snapshotStderr()), ...options });
}

function snapshotDiagnostic(report) {
  return report.surfaces['codex-native'].diagnostics.find((d) => d.code === 'CODEX_MARKETPLACE_SNAPSHOT_INVALID');
}

function upgradeEntries(report) {
  return report.surfaces['codex-native'].remediation.filter((entry) => entry.command === UPGRADE);
}

test('a snapshot error without a dhpk@dhpk record is a warning and UNAVAILABLE', () => {
  const unrelated = '[marketplaces.dhpk]\nsource = "x"\n\n[plugins."other@dhpk"]\nenabled = true\n';
  for (const options of [{}, { userConfig: unrelated, projectConfig: unrelated }]) {
    const report = snapshotStatus(options);
    const surface = report.surfaces['codex-native'];
    const diagnostic = snapshotDiagnostic(report);
    assert.strictEqual(diagnostic?.severity, 'warning', JSON.stringify(surface.diagnostics));
    assert.match(diagnostic.message, /no manifest/);
    assert.match(diagnostic.message, /No dhpk@dhpk plugin is configured, so this does not block/);
    assert.match(diagnostic.message, /Error: failed to load configured marketplace snapshot\(s\): - `dhpk` at/);
    assert.doesNotMatch(diagnostic.message, /\n|WARNING:/);
    assert.strictEqual(surface.state, 'UNAVAILABLE');
    assert.strictEqual(report.exitCode, 0);
    assert.strictEqual(upgradeEntries(report).length, 1, JSON.stringify(surface.remediation));
    assert.match(upgradeEntries(report)[0].summary, /codex plugin marketplace remove dhpk/);
    assert.match(formatStatusReport(report), /Run `codex plugin marketplace upgrade dhpk`\. CLI error: /);
  }
});

test('verify and the consumer probes treat the snapshot warning like a probe timeout', () => {
  const report = snapshotStatus();
  const { consumerVerifyReport } = require('../scripts/lib/dhpk-install-consumer-verify');
  const { selectProbeHosts } = require('../scripts/lib/dhpk-install-consumer-probe');
  const verify = consumerVerifyReport(report);
  assert.strictEqual(verify.exitCode, 0);
  assert.ok(verify.structural.pass);
  assert.deepStrictEqual(verify.classified.optionalSurfacesAbsent, []);
  assert.strictEqual(report.summary.counts.unavailable, 1);
  assert.strictEqual(report.summary.counts.absent, 0);
  assert.deepStrictEqual(selectProbeHosts(report), []);
});

test('a snapshot error stays BLOCKED with a record or when its absence cannot be confirmed', () => {
  const entry = '[plugins."dhpk@dhpk"]\nenabled = true\n';
  const cases = {
    'user entry': { userConfig: entry },
    'project entry': { projectConfig: entry },
    'registry record': { registry: { installed: [{ pluginId: 'dhpk@dhpk', version: '1.0.0', scope: 'user' }] } },
    'unreadable user config': { userConfig: null },
    'unreadable project config': { projectConfig: null },
    // Sparse, and over the 4 MiB read limit.
    'oversized project config': {
      projectConfig: (file) => { fs.writeFileSync(file, ''); fs.truncateSync(file, 4 * 1024 * 1024 + 1); },
    },
    'invalid registry': { registry: '{broken' },
  };
  for (const [name, options] of Object.entries(cases)) {
    const report = snapshotStatus(options);
    const surface = report.surfaces['codex-native'];
    assert.strictEqual(snapshotDiagnostic(report)?.severity, 'blocked', name);
    assert.match(snapshotDiagnostic(report).message, /marketplace root does not contain a supported manifest/, name);
    assert.strictEqual(surface.state, 'BLOCKED', name);
    assert.strictEqual(report.exitCode, 2, name);
    assert.strictEqual(upgradeEntries(report).length, 1, `${name}: ${JSON.stringify(surface.remediation)}`);
    assert.match(formatStatusReport(report), /Run `codex plugin marketplace upgrade dhpk`\. CLI error: /, name);
  }
  assert.ok(snapshotStatus({ registry: '{broken' }).surfaces['codex-native'].diagnostics
    .some((d) => d.code === 'INVALID_CODEX_PLUGIN_REGISTRY' && d.severity === 'blocked'));
});

test('a linked config.toml without an entry still gives the warning', () => {
  const linked = (file) => {
    fs.writeFileSync(`${file}.real`, 'model = "x"\n');
    fs.symlinkSync(`${file}.real`, file);
  };
  const report = snapshotStatus({ userConfig: linked, projectConfig: linked });
  assert.strictEqual(snapshotDiagnostic(report)?.severity, 'warning');
  assert.strictEqual(report.exitCode, 0);
});

test('any other probe failure stays CODEX_PROBE_FAILED and shows the CLI error', () => {
  for (const stderr of [snapshotStderr('other'), 'note\nError: something else broke\n  detail line\n']) {
    const report = snapshotStatus({ onPluginList: failsWith(stderr) });
    const surface = report.surfaces['codex-native'];
    const diagnostic = surface.diagnostics.find((d) => d.code === 'CODEX_PROBE_FAILED');
    assert.strictEqual(diagnostic.severity, 'blocked');
    assert.match(diagnostic.message, /probe failed \(host-cli-failed\): Error: /);
    assert.doesNotMatch(diagnostic.message, /\n/);
    assert.strictEqual(snapshotDiagnostic(report), undefined);
    assert.strictEqual(report.exitCode, 2);
  }
  const silent = snapshotStatus({ onPluginList: failsWith('') }).surfaces['codex-native'];
  assert.match(silent.diagnostics.find((d) => d.code === 'CODEX_PROBE_FAILED').message, /probe failed \(host-cli-failed\)$/);
});

test('the CLI error is redacted and length-bounded', () => {
  const secret = `ghp_${'a1'.repeat(18)}`;
  const report = snapshotStatus({
    onPluginList: failsWith(`Error: denied ${secret} token=hunter2value \u001b[31m${'x'.repeat(500)}\n`),
  });
  const text = JSON.stringify(report);
  assert.ok(!text.includes(secret) && !text.includes('hunter2value'), 'secret leaked');
  const { message } = report.surfaces['codex-native'].diagnostics.find((d) => d.code === 'CODEX_PROBE_FAILED');
  assert.match(message, /<redacted-token>.*\\u001b.*\(truncated\)$/);
  assert.ok(message.length < 450, String(message.length));
});

// --- run until killed ---

// Runs the helper on a child that is killed at every limit and gets far enough
// from `reachedAt` on. Returns the limits that were tried and the outcome.
function attempts(limitMs, reachedAt) {
  const tried = [];
  const outcome = () => runUntilKilled({
    limitMs,
    run: (limit) => { tried.push(limit); return { limit }; },
    killed: () => true,
    reached: (result) => result.limit >= reachedAt,
  });
  return { tried, outcome };
}

test('the first attempt that got far enough is returned with its limit', () => {
  const { tried, outcome } = attempts(150, 0);
  assert.deepStrictEqual(outcome(), { result: { limit: 150 }, limit: 150 });
  assert.deepStrictEqual(tried, [150]);
});

test('a kill that came too early is retried at 2000 and then 8000 ms', () => {
  const { tried, outcome } = attempts(150, 8000);
  assert.strictEqual(outcome().limit, 8000);
  assert.deepStrictEqual(tried, [150, 2000, 8000]);
});

test('only limits above the first one are retried', () => {
  const { tried, outcome } = attempts(2000, Infinity);
  assert.throws(outcome, /did not get far enough in 8000 ms/);
  assert.deepStrictEqual(tried, [2000, 8000]);
});

test('a child that was not killed fails at once and names ANSWER_LIMIT_MS', () => {
  let runs = 0;
  assert.throws(() => runUntilKilled({
    limitMs: 150,
    run: () => { runs += 1; },
    killed: () => false,
    reached: () => true,
  }), /ANSWER_LIMIT_MS/);
  assert.strictEqual(runs, 1);
});

// The message of the failure of a case whose every attempt returns `result`.
function failureOf(result, killed) {
  try {
    runUntilKilled({ limitMs: 8000, run: () => result, killed: () => killed, reached: () => false });
  } catch (error) {
    return error.message;
  }
  return assert.fail('the case did not fail');
}

test('both failures show the status, signal and end of the output of the child', () => {
  const child = { status: 7, signal: 'SIGKILL', stdout: `${'x'.repeat(5000)}last-out`, stderr: Buffer.from('last-err') };
  for (const killed of [false, true]) {
    const message = failureOf(child, killed);
    for (const part of ['status=7', 'signal=SIGKILL', 'last-out', 'last-err']) assert.ok(message.includes(part), message);
    assert.ok(message.length < 2000, String(message.length));
  }
});

test('both failures show the head and the end of a long JSON of a result of another shape', () => {
  for (const killed of [false, true]) {
    const message = failureOf({ report: 'first-part', rest: 'x'.repeat(5000), reason: 'last-part' }, killed);
    assert.ok(message.includes('first-part'), message);
    assert.ok(message.includes('last-part'), message);
    assert.ok(message.length < 2000, String(message.length));
    assert.ok(failureOf(undefined, killed).includes('undefined'));
  }
});

test('a missing reached is a TypeError before the child runs', () => {
  let runs = 0;
  assert.throws(() => runUntilKilled({
    limitMs: 150,
    run: () => { runs += 1; },
    killed: () => true,
  }), TypeError);
  assert.strictEqual(runs, 0);
});

test('the outer limit leaves room for an answer case to end first', () => {
  assert.strictEqual(ANSWER_LIMIT_MS, 30000);
  assert.strictEqual(OUTER_LIMIT_MS, 45000);
});

test('a child that must be killed outlives every limit that waits for its end', () => {
  assert.ok(CHILD_LIFETIME_MS >= 10 * OUTER_LIMIT_MS, String(CHILD_LIFETIME_MS));
});

function fixtureModule() {
  const file = path.join(makeTempDir('dhpk-outer-call-'), 'calls.js');
  fs.writeFileSync(file, [
    "exports.answer = async (value) => ({ value, error: Object.assign(new Error('late'), { code: 'ETIMEDOUT' }) });",
    // Blocks without a child, so the kill leaves no process behind.
    "exports.block = () => { for (;;); };",
  ].join('\n'));
  return file;
}

test('a call in an outer limit returns the result with the code of an Error', () => {
  assert.deepStrictEqual(callWithOuterLimit(fixtureModule(), 'answer', [{ a: 1 }]),
    { value: { a: 1 }, error: { code: 'ETIMEDOUT', message: 'late' } });
});

test('a call that stays blocked fails at the outer limit', () => {
  assert.throws(() => callWithOuterLimit(fixtureModule(), 'block', [], 500), /block did not return within 500 ms/);
});

// --- poll until ---

function fakeClock() {
  const clock = { time: 0, pauses: [] };
  clock.now = () => clock.time;
  clock.pause = (ms) => {
    clock.pauses.push(ms);
    clock.time += ms;
  };
  return clock;
}

test('pollUntil returns true on the first call without pausing', () => {
  const clock = fakeClock();
  let calls = 0;
  const result = pollUntil(() => { calls += 1; return true; }, { timeoutMs: 1000, intervalMs: 10, now: clock.now, pause: clock.pause });
  assert.strictEqual(result, true);
  assert.strictEqual(calls, 1);
  assert.deepStrictEqual(clock.pauses, []);
});

test('pollUntil returns true after several polls, pausing the interval between them', () => {
  const clock = fakeClock();
  let calls = 0;
  const result = pollUntil(() => { calls += 1; return calls === 4; }, { timeoutMs: 1000, intervalMs: 10, now: clock.now, pause: clock.pause });
  assert.strictEqual(result, true);
  assert.strictEqual(calls, 4);
  assert.deepStrictEqual(clock.pauses, [10, 10, 10]);
});

test('pollUntil returns false once the deadline passes', () => {
  const clock = fakeClock();
  let calls = 0;
  const result = pollUntil(() => { calls += 1; return false; }, { timeoutMs: 100, intervalMs: 30, now: clock.now, pause: clock.pause });
  assert.strictEqual(result, false);
  assert.strictEqual(calls, 5);
  assert.strictEqual(clock.time, 120);
});

test('hasContent is false for a missing and an empty file, and true after a write', () => {
  const file = path.join(makeTempDir('dhpk-has-content-'), 'signal');
  assert.strictEqual(hasContent(file), false);
  fs.writeFileSync(file, '');
  assert.strictEqual(hasContent(file), false);
  fs.writeFileSync(file, 'ready');
  assert.strictEqual(hasContent(file), true);
});

test('pollUntil propagates a predicate error', () => {
  const clock = fakeClock();
  assert.throws(
    () => pollUntil(() => { throw new Error('predicate failed'); }, { now: clock.now, pause: clock.pause }),
    /predicate failed/,
  );
});

test('pollUntil rejects limits that are not positive safe integers', () => {
  for (const bad of [0, -1, NaN, 1.5, '10', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => pollUntil(() => true, { timeoutMs: bad }), RangeError);
    assert.throws(() => pollUntil(() => true, { intervalMs: bad }), RangeError);
  }
});

test('processGone and processGroupGone report the current process as not gone', () => {
  assert.strictEqual(processGone(process.pid), false);
  if (process.platform !== 'win32') {
    // A group id equal to this pid exists only if this process leads a group; ESRCH or alive are both valid.
    assert.strictEqual(typeof processGroupGone(process.pid), 'boolean');
  }
});

test('processGone and processGroupGone report an unused pid as gone', () => {
  const unused = 2 ** 22 + 12345;
  assert.strictEqual(processGone(unused), true);
  if (process.platform !== 'win32') assert.strictEqual(processGroupGone(unused), true);
});

test('processGone and processGroupGone throw TypeError for an invalid pid', () => {
  for (const bad of [0, -1, NaN, '123', 1.5, null]) {
    assert.throws(() => processGone(bad), TypeError);
    assert.throws(() => processGroupGone(bad), TypeError);
  }
});

test('killRecorded ends the recorded processes and ignores ended ones and a missing file', async () => {
  const pidFile = path.join(makeTempDir('dhpk-kill-recorded-'), 'pids');
  killRecorded(pidFile);
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${CHILD_LIFETIME_MS})`], { stdio: 'ignore' });
  const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve(signal)));
  fs.writeFileSync(pidFile, `${2 ** 22 + 12345}\n${child.pid}\n`);
  killRecorded(pidFile);
  assert.strictEqual(await closed, 'SIGKILL');
});

run('probe-timeouts');
