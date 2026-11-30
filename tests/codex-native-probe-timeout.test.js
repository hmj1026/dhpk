'use strict';

// Status codex-native probe budget and timeout classification (#1613).

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { inspectStatus } = require('../scripts/lib/dhpk-install-status');
const { resolveCodexProbeTimeoutMs, classifyProbeOutcome } = require('../scripts/lib/host-observation');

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

// `onPluginList` receives the spawn options of the `codex plugin list --json` call
// and returns the fake spawn result for it.
function statusFor({ env = {}, strict = false, registry = null, onPluginList }) {
  const root = makeTempDir('dhpk-codex-timeout-');
  const bin = path.join(root, 'bin');
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  if (registry) {
    fs.mkdirSync(path.join(home, '.codex', 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'plugins', 'installed_plugins.json'), JSON.stringify(registry));
  }
  const spawn = (_command, args, options) => {
    if (args[0] === 'plugin') return onPluginList(options);
    return okResult('[]');
  };
  try {
    return inspectStatus({
      request: { surface: 'codex-native', projectRoot: project, strict },
      root: ROOT,
      inventory: null,
      profiles: null,
      sourceVersion: '1.0.0',
      env: { HOME: home, PATH: `${bin}${path.delimiter}${NODE_BASH_ONLY_PATH}`, ...env },
      spawn,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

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

test('a timed-out probe leaves codex-native ABSENT and non-blocking, even with --strict', () => {
  const report = statusFor({ strict: true, onPluginList: timedOutResult });
  const surface = report.surfaces['codex-native'];
  assert.strictEqual(surface.state, 'ABSENT');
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

run('codex-native-probe-timeout');
