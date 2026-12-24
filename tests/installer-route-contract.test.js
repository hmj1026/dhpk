'use strict';

const { test, run, assert } = require('./_lib/tinytest');

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { completeSurfaceRemediation } = require('../scripts/lib/dhpk-install-status-remediation');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');

// The native steps depend on what the home holds, so the runs get an empty one.
const HOME = makeTempDir('dhpk-route-home-');

function invoke(args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, HOME } });
}

test('Agent Plugin and AGY help list the kept wrapper action', () => {
  for (const surface of ['agent-plugin', 'agy-plugin']) {
    const result = invoke([surface, '--help']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`usage: dhpk install ${surface}`));
    assert.match(result.stdout, /^actions: status$/m);
  }
});

test('unsupported writes remain parseable and return structured blocking results', () => {
  for (const args of [['agent-plugin', 'uninstall', '--scope', 'user', '--json'], ['agy-plugin', 'uninstall', '--json']]) {
    const result = invoke(args);
    assert.strictEqual(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.lifecycle.verdict, 'BLOCKED');
    assert.ok(report.diagnostics.some((diagnostic) => diagnostic.code === 'NOT_IMPLEMENTED'));
  }
});

test('cursor status refuses a source that is no dhpk checkout', () => {
  const result = invoke(['cursor', 'status', '--source', path.join(ROOT, 'absent-source'), '--offline', '--json']);
  assert.strictEqual(result.status, 2, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout).summary.blockedReasons, ['INVALID_SOURCE']);
});

test('agent-plugin version drift remediation names the linked checkout rebuild', () => {
  const report = completeSurfaceRemediation({
    surface: 'agent-plugin',
    diagnostics: [{ code: 'VERSION_DRIFT', severity: 'drift', affectedPaths: [] }],
    remediation: [],
  }, { projectRoot: '/tmp/project', root: ROOT });
  assert.ok(report.remediation.some((entry) => /matrix/.test(entry.summary)));
});

test('AGY and Agent Plugin plans are refused with the native step', () => {
  for (const surface of ['agy-plugin', 'agent-plugin']) {
    const result = invoke([surface, 'plan', ...(surface === 'agent-plugin' ? ['--scope', 'user'] : []), '--json']);
    assert.strictEqual(result.status, 2, `${surface}: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.deepStrictEqual(report.reasonCodes, ['RETIRED_ROUTE']);
    assert.ok(report.remediation.some((entry) => /dist\/plugin/.test(entry.command || '')), result.stdout);
  }
});

test('AGY drift remediation names the native step, not a package preview', () => {
  const report = completeSurfaceRemediation({
    surface: 'agy-plugin',
    diagnostics: [{ code: 'VERSION_DRIFT', severity: 'drift', affectedPaths: [] }],
    remediation: [],
  }, { projectRoot: '/tmp/project', root: ROOT });
  const commands = report.remediation.map((entry) => entry.command || '');
  assert.ok(commands.some((command) => command.includes('agy plugin install ')), commands.join('\n'));
  assert.ok(!commands.some((command) => command.includes('install-agy-plugin.js')), commands.join('\n'));
});

run('installer-route-contract');
