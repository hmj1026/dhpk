#!/usr/bin/env node
'use strict';

// ADR-0045: the public entries of the retired AGY installer and of the
// agy-plugin and agent-plugin surfaces. The table itself is covered by
// tests/retired-install-routes.test.js.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, assert, run } = require('./_lib/tinytest');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { setup, runCli, runLifecycle, parseJson } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const { retiredRoute } = require('../scripts/lib/retired-install-routes');

const AGY_CLI = path.join(__dirname, '..', 'scripts', 'ci', 'install-agy-plugin.js');
const PACKAGE_SURFACES = ['agy-plugin', 'agent-plugin'];
const PACKAGE_COMMANDS = [['plan'], ['verify'], ['install'], ['update'], ['update', '--reset'], ['update', '--reset', '--yes']];

// `agent-plugin` has no default scope.
const scopeFlags = (surface) => (surface === 'agent-plugin' ? ['--scope', 'user'] : []);
// A temporary directory that cannot exist: a project copy would fail.
const noCopy = (env) => ({ ...env, extraEnv: { TMPDIR: path.join(env.root, 'absent', 'tmp') } });
const snapshot = (env) => `${snapshotTree(env.project)}\n${snapshotTree(env.home)}`;

function assertRefused(result, label) {
  assert.strictEqual(result.status, 2, `${label}\n${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}${result.stderr}`, /RETIRED_ROUTE/, label);
}

function runAgy(env, args, extra = {}) {
  return spawnSync(process.execPath, [AGY_CLI, ...args], {
    cwd: env.project, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HOME: env.home, XDG_STATE_HOME: env.xdgState, PATH: NODE_BASH_ONLY_PATH, ...extra },
  });
}

const historyRecords = (env) => fs.readFileSync(path.join(env.xdgState, 'dhpk', 'install-history.jsonl'), 'utf8')
  .trim().split('\n').map((line) => JSON.parse(line));

test('dhpk-install refuses each write and plan of the AGY and Agent Plugin surfaces', () => {
  for (const surface of PACKAGE_SURFACES) {
    const env = setup('retired-package-cli');
    const before = snapshot(env);
    for (const [action, ...flags] of PACKAGE_COMMANDS) {
      const label = `${surface} ${action} ${flags.join(' ')}`;
      // The process contract is checked once per surface; the rest run in process.
      const args = [surface, action, ...flags, ...scopeFlags(surface)];
      if (action === 'install') assertRefused(runCli([...args, '--project-root', env.project], noCopy(env)), label);
      const report = runLifecycle(env, args);
      assert.strictEqual(report.exitCode, 2, label);
      assert.deepStrictEqual([report.verdict, report.reasonCodes], ['BLOCKED', ['RETIRED_ROUTE']], label);
      assert.deepStrictEqual(report.remediation.map((entry) => entry.command),
        retiredRoute(surface, action).steps.map((step) => step.command), label);
    }
    assert.strictEqual(snapshot(env), before, surface);
    assert.ok(!fs.existsSync(path.join(env.home, '.gemini')), 'nothing is installed');
  }
});

test('the help of the AGY and Agent Plugin surfaces lists status and the native route only', () => {
  for (const surface of PACKAGE_SURFACES) {
    const env = setup('retired-package-help');
    const { status, stdout } = runCli([surface, '--help'], env);
    assert.strictEqual(status, 0);
    assert.match(stdout, /^actions: status$/m);
    assert.match(stdout, surface === 'agy-plugin'
      ? /native route of Antigravity CLI[\s\S]*agy plugin install /
      : /native route of Cursor[\s\S]*cp -R/);
    assert.doesNotMatch(stdout, /\b(plan|install|update) \||--reset|uninstall|project sync/);
  }
});

test('uninstall of both surfaces stays NOT_IMPLEMENTED, and AGY prints no command with nothing installed', () => {
  for (const surface of PACKAGE_SURFACES) {
    const env = setup('retired-package-uninstall');
    const result = runCli([surface, 'uninstall', ...scopeFlags(surface), '--project-root', env.project, '--json'], env);
    assert.strictEqual(result.status, 2, result.stdout);
    const report = parseJson(result, surface);
    assert.deepStrictEqual(report.diagnostics.map((item) => item.code), ['NOT_IMPLEMENTED']);
    if (surface !== 'agy-plugin') continue;
    const [entry] = report.remediation;
    assert.strictEqual(report.remediation.length, 1);
    assert.deepStrictEqual([entry.kind, entry.command], ['manual-inspection', null]);
    assert.match(entry.summary, /nothing to uninstall/);
  }
});

test('the AGY installer refuses plan, install, update and migrate before it reads the source', () => {
  const env = setup('retired-agy-cli');
  const before = snapshot(env);
  const native = retiredRoute('agy-plugin', 'install').steps[0].command;
  for (const action of ['plan', 'install', 'update', 'migrate']) {
    const result = runAgy(env, [action, '--source', path.join(env.root, 'no-source'), '--json']);
    assertRefused(result, action);
    const report = parseJson(result, action);
    assert.deepStrictEqual([report.status, report.reasonCode, report.verdict], ['BLOCKED', 'RETIRED_ROUTE', 'BLOCKED']);
    assert.deepStrictEqual(report.remediation.map((entry) => entry.command), [native], action);
    assert.ok(Array.isArray(report.blockers) && Array.isArray(report.affectedPaths), action);
    const record = historyRecords(env).at(-1);
    assert.deepStrictEqual([record.action, record.exitCode, record.verdict, record.reasonCodes],
      [action, 2, 'BLOCKED', ['RETIRED_ROUTE']]);
  }
  const text = runAgy(env, ['install'], { DHPK_NO_INSTALL_HISTORY: '1' });
  assertRefused(text, 'text');
  assert.ok(text.stderr.includes(native), text.stderr);
  assert.strictEqual(snapshot(env), before, 'nothing is written to the project or the home');
});

test('the AGY installer keeps status, uninstall, rollback and its usage errors', () => {
  const env = setup('retired-agy-kept');
  for (const action of ['status', 'uninstall', 'rollback']) {
    const result = runAgy(env, [action, '--json']);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /RETIRED_ROUTE/, action);
  }
  for (const args of [['repair'], ['install', '--unknown']]) assert.strictEqual(runAgy(env, args).status, 64, args.join(' '));
});

run('retired-package-entries');
