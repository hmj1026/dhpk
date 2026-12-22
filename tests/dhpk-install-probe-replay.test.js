'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const {
  setup, updateAll, installCodexSync,
} = require('./_lib/dhpk-install-update-fixtures');

const { PLUGIN_LIST_QUERY, stubCodex, queryCount } = require('./_lib/dhpk-install-probe-stub');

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

test('update --all refreshes host queries after a mutating update', () => {
  const env = setup('probe-after-mutation');
  installCodexSync(env);
  // A pending receipt makes the codex-sync update write something.
  const receipt = path.join(env.project, '.codex', '.dhpk-installed.json');
  fs.writeFileSync(receipt, JSON.stringify({ ...JSON.parse(fs.readFileSync(receipt, 'utf8')), plugin_version: '0.0.1' }));
  const log = stubCodex(env, { afterMutation: true });

  const report = updateAll(env, { mode: '--yes' });

  assert.strictEqual(report.mutation.performed, true, JSON.stringify(report.rows));
  assert.strictEqual(queryCount(log, PLUGIN_LIST_QUERY, ''), 2, fs.readFileSync(log, 'utf8'));
  assert.strictEqual(queryCount(log, PLUGIN_LIST_QUERY, 'codex'), 1);
  assert.strictEqual(queryCount(log, 'debug prompt-input'), 2);
  assert.strictEqual(report.status.surfaces['codex-native'].cli.status, 'ENABLED');
});

test('update --all dry-run still blocks codex-sync when a native plugin is enabled', () => {
  const env = setup('probe-shared-sync-enabled-native');
  installCodexSync(env);
  const log = stubCodex(env, { enabled: true });

  const report = updateAll(env);
  const row = report.rows.find((item) => item.surface === 'codex-sync');

  assert.strictEqual(row.result, 'BLOCKED', JSON.stringify(row));
  assert.strictEqual(row.reasonCode, 'CODEX_NATIVE_PLUGIN_ENABLED', JSON.stringify(row));
  assert.strictEqual(queryCount(log, PLUGIN_LIST_QUERY), 1, fs.readFileSync(log, 'utf8'));
});

run('dhpk-install-probe-replay');
