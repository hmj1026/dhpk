'use strict';

const { test, run, assert } = require('./_lib/tinytest');

const fs = require('node:fs');
const path = require('node:path');
const {
  setup, updateAll, runCli, parseJson, leftoverReceipt,
} = require('./_lib/dhpk-install-update-fixtures');

const { PLUGIN_LIST_QUERY, stubCodex, queryCount } = require('./_lib/dhpk-install-probe-stub');
const { runUntilKilled } = require('./_lib/run-until-killed');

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

run('dhpk-install-probe-cache');
