'use strict';

require('./_lib/ungated-installer');

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const {
  setup, updateAll, runCli, parseJson, installCodexSync,
} = require('./_lib/dhpk-install-update-fixtures');

const { PLUGIN_LIST_QUERY, stubCodex, queryCount } = require('./_lib/dhpk-install-probe-stub');

function stubLinkedCodex(env, options) {
  const log = stubCodex(env, options);
  const link = path.join(env.binDir, 'codex');
  fs.renameSync(link, link + '.js');
  fs.symlinkSync('codex.js', link);
  return log;
}

test('update --all dry-run runs each symlinked Codex query once per process', () => {
  const env = setup('probe-cache');
  installCodexSync(env);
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

test('update --all reports one cached timeout with the existing diagnostic', () => {
  const env = setup('probe-timeout');
  installCodexSync(env);
  const log = stubLinkedCodex(env, { timeout: true });

  const report = updateAll(env);
  const diagnostic = report.status.surfaces['codex-native'].diagnostics
    .find((item) => item.code === 'CODEX_PROBE_TIMEOUT');

  assert.ok(diagnostic, JSON.stringify(report.status.surfaces['codex-native'].diagnostics));
  assert.ok(diagnostic.probe.durationMs >= 100, JSON.stringify(diagnostic.probe));
  assert.strictEqual(queryCount(log, PLUGIN_LIST_QUERY), 1, fs.readFileSync(log, 'utf8'));
});

run('dhpk-install-probe-cache');
