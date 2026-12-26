#!/usr/bin/env node
'use strict';

// ADR-0045: the public entries of the retired agy-plugin and agent-plugin
// surfaces. The table itself is covered by
// tests/retired-install-routes.test.js.

const fs = require('node:fs');
const path = require('node:path');
const { test, assert, run } = require('./_lib/tinytest');
const { setup, runCli, runLifecycle, parseJson } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/snapshot-tree');
const { retiredRoute } = require('../scripts/lib/retired-install-routes');

const PACKAGE_SURFACES = ['agy-plugin', 'agent-plugin'];
const PACKAGE_COMMANDS = [['plan'], ['verify'], ['install'], ['update'], ['update', '--reset'], ['update', '--reset', '--yes']];

// The uninstall of `agent-plugin` is not retired, and it has no default scope.
const scopeFlags = (surface) => (surface === 'agent-plugin' ? ['--scope', 'user'] : []);
// A temporary directory that cannot exist: a project copy would fail.
const noCopy = (env) => ({ ...env, extraEnv: { TMPDIR: path.join(env.root, 'absent', 'tmp') } });
const snapshot = (env) => `${snapshotTree(env.project)}\n${snapshotTree(env.home)}`;

function assertRefused(result, label) {
  assert.strictEqual(result.status, 2, `${label}\n${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}${result.stderr}`, /RETIRED_ROUTE/, label);
}

test('dhpk-install refuses each write and plan of the AGY and Agent Plugin surfaces', () => {
  for (const surface of PACKAGE_SURFACES) {
    const env = setup('retired-package-cli');
    const before = snapshot(env);
    for (const [action, ...flags] of PACKAGE_COMMANDS) {
      const label = `${surface} ${action} ${flags.join(' ')}`;
      // The process contract is checked once per surface; the rest run in process.
      const args = [surface, action, ...flags];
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

test('the help of the AGY and Agent Plugin surfaces lists status and the route of the Host only', () => {
  for (const surface of PACKAGE_SURFACES) {
    const env = setup('retired-package-help');
    const { status, stdout } = runCli([surface, '--help'], env);
    assert.strictEqual(status, 0);
    assert.match(stdout, /^actions: status$/m);
    assert.match(stdout, surface === 'agy-plugin'
      ? /native route of Antigravity CLI[\s\S]*agy plugin install /
      : /no supported native route for Cursor/);
    if (surface === 'agent-plugin') assert.doesNotMatch(stdout, /cp -R|Use the native route/);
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

run('retired-package-entries');
