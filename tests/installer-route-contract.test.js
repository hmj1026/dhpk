'use strict';

const { test, run, assert } = require('./_lib/tinytest');

const fs = require('node:fs');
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

// A dhpk checkout as `--source` reads it: the inventory and the plugin name.
function checkout(pluginName) {
  const root = makeTempDir('dhpk-route-source-');
  fs.mkdirSync(path.join(root, 'manifests'));
  fs.mkdirSync(path.join(root, '.claude-plugin'));
  fs.copyFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), path.join(root, 'manifests', 'distribution-inventory.json'));
  fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: pluginName, version: '1.0.0' }));
  return root;
}

test('cursor status reports a leftover receipt with a source checkout that has no cursor/ tree', () => {
  const project = makeTempDir('dhpk-route-project-');
  const receipt = path.join(project, '.cursor', '.dhpk-installed.json');
  fs.mkdirSync(path.dirname(receipt));
  fs.writeFileSync(receipt, '{}');
  const result = invoke(['cursor', 'status', '--source', checkout('dhpk'), '--project-root', project, '--offline', '--json']);
  const report = JSON.parse(result.stdout);
  assert.ok(!report.summary.blockedReasons.includes('INVALID_SOURCE'), result.stdout);
  assert.ok(report.diagnostics.some((diagnostic) => (diagnostic.affectedPaths || []).some((file) => file.endsWith(path.join('.cursor', '.dhpk-installed.json')))), result.stdout);
});

test('cursor status refuses a source that is no dhpk checkout', () => {
  for (const source of [path.join(ROOT, 'absent-source'), checkout('other'), makeTempDir('dhpk-route-empty-')]) {
    const result = invoke(['cursor', 'status', '--source', source, '--offline', '--json']);
    assert.strictEqual(result.status, 2, result.stderr);
    assert.deepStrictEqual(JSON.parse(result.stdout).summary.blockedReasons, ['INVALID_SOURCE']);
  }
});

test('agent-plugin version drift remediation names the linked checkout rebuild', () => {
  const report = completeSurfaceRemediation({
    surface: 'agent-plugin',
    diagnostics: [{ code: 'VERSION_DRIFT', severity: 'drift', affectedPaths: [] }],
    remediation: [],
  }, { projectRoot: '/tmp/project', root: ROOT });
  assert.ok(report.remediation.some((entry) => /matrix/.test(entry.summary)));
});

// Cursor has no supported native route, so its step has no command (#2542).
test('AGY and Agent Plugin plans are refused with the step of their Host', () => {
  for (const surface of ['agy-plugin', 'agent-plugin']) {
    const result = invoke([surface, 'plan', ...(surface === 'agent-plugin' ? ['--scope', 'user'] : []), '--json']);
    assert.strictEqual(result.status, 2, `${surface}: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.deepStrictEqual(report.reasonCodes, ['RETIRED_ROUTE']);
    if (surface === 'agy-plugin') {
      assert.ok(report.remediation.some((entry) => /dist\/plugin/.test(entry.command || '')), result.stdout);
      continue;
    }
    assert.deepStrictEqual(report.remediation.map((entry) => [entry.kind, entry.command]),
      [['manual-inspection', null]], result.stdout);
    assert.match(report.remediation[0].summary, /^This release has no supported native route for Cursor: /);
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
