#!/usr/bin/env node
'use strict';

// ADR-0045: status, update --all and reset tell a retired AGY or Cursor package
// install from the native one, and remove nothing.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, assert, run } = require('./_lib/tinytest');
const { setup, runLifecycle, writeFile, SOURCE_VERSION, ROOT } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const { materializeAgyPluginPackage } = require('../scripts/lib/agy-plugin-package');
const { installAgyPlugin } = require('../scripts/lib/agy-plugin-install');
const { retiredRoute } = require('../scripts/lib/retired-install-routes');

const CANONICAL = '.gemini/config/plugins/dhpk';
const LEGACY = '.gemini/antigravity-cli/plugins/dhpk';
const INSTALLER = /install-agy-plugin\.js/;
const NATIVE_AGY = retiredRoute('agy-plugin', 'install').steps[0].command;
const NATIVE_CURSOR = retiredRoute('cursor', 'install').steps[0].command;

let builtPackage = null;
function agyPackage() {
  if (builtPackage) return builtPackage;
  const root = setup('retired-agy-source').root;
  const source = path.join(root, 'source');
  writeFile(path.join(source, 'agents', 'sample.md'), '---\nname: sample\ndescription: Sample\ntools: []\nmodel: inherit\n---\n');
  writeFile(path.join(source, 'rules', 'sample.md'), '# Rule\n');
  writeFile(path.join(source, 'skills', 'sample', 'SKILL.md'), '---\nname: sample\ndescription: Sample\n---\n');
  builtPackage = path.join(root, 'package');
  materializeAgyPluginPackage({
    root: source,
    inventory: {
      schema: 'dhpk.distribution-inventory.v2',
      skills: [{ id: 'sample', path: 'skills/sample', surfaces: ['agy-plugin'] }],
      modules: [],
      surface_membership: { 'agy-plugin': ['sample'] },
      agy_plugin: { agents: ['sample.md'], rules: ['rules/sample.md'] },
    },
    outDir: builtPackage, version: '0.0.1', sourceVersion: '0.0.1', sourceCommit: 'a'.repeat(40),
  });
  return builtPackage;
}

function ownedInstall(env, relative = CANONICAL) {
  const target = path.join(env.home, relative);
  installAgyPlugin({ sourceRoot: agyPackage(), targetRoot: target, mode: 'install' });
  return target;
}

function nativeInstall(env, version = SOURCE_VERSION) {
  const target = path.join(env.home, CANONICAL);
  writeFile(path.join(target, '.antigravity-plugin', 'plugin.json'), JSON.stringify({ name: 'dhpk', version }));
  writeFile(path.join(target, 'skills', 'sample', 'SKILL.md'), '# native\n');
  return target;
}

function statusOf(env, surface) {
  return runLifecycle(env, [surface, 'status', '--offline']).surfaces[surface];
}

const commandsOf = (entries) => entries.map((entry) => entry.command).filter(Boolean);
const driftCodes = (report) => report.diagnostics.filter((item) => item.severity === 'drift').map((item) => item.code);
const uninstallTail = (target) => `uninstall --target ${target}`;

// A printed installer command runs as printed and is not refused.
function runPrinted(env, command) {
  const result = spawnSync('bash', ['-c', command], {
    cwd: env.project, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HOME: env.home, DHPK_NO_INSTALL_HISTORY: '1' },
  });
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /RETIRED_ROUTE/, command);
  return result;
}

function assertNoRetiredAction(commands, label) {
  for (const command of commands) {
    assert.doesNotMatch(command, /distribution build|install-agy-plugin\.js'? (plan|install|update|migrate)|--source/, label);
    const [, surface, action] = /^dhpk-install ([a-z-]+) ([a-z]+)/.exec(command) || [];
    if (surface) assert.strictEqual(retiredRoute(surface, action), null, command);
  }
}

test('a receipt-owned AGY install is retired, and the printed uninstall removes it', () => {
  for (const relative of [CANONICAL, LEGACY]) {
    const env = setup('retired-agy-owned');
    const target = ownedInstall(env, relative);
    const before = snapshotTree(env.home);
    const report = statusOf(env, 'agy-plugin');
    assert.strictEqual(report.state, 'STALE', relative);
    assert.deepStrictEqual(driftCodes(report), ['RETIRED_ROUTE'], relative);
    const commands = commandsOf(report.remediation);
    assert.ok(commands[0].endsWith(uninstallTail(target)), commands[0]);
    assert.strictEqual(commands[1], NATIVE_AGY);
    assertNoRetiredAction(commands, relative);
    assert.strictEqual(snapshotTree(env.home), before, 'status writes nothing');
    assert.strictEqual(runPrinted(env, commands[0]).status, 0);
    assert.strictEqual(statusOf(env, 'agy-plugin').state, 'ABSENT', relative);
  }
});

test('the native AGY package is CURRENT and the installer removes none of it', () => {
  const env = setup('retired-agy-native');
  const target = path.join(env.home, CANONICAL);
  fs.cpSync(path.join(ROOT, 'dist', 'plugin'), target, { recursive: true });
  const before = snapshotTree(env.home);
  const report = statusOf(env, 'agy-plugin');
  assert.deepStrictEqual([report.state, report.installed, driftCodes(report)], ['CURRENT', true, []]);
  assert.deepStrictEqual(report.diagnostics, []);
  const uninstall = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'ci', 'install-agy-plugin.js'), 'uninstall', '--target', target], {
    encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: env.home, DHPK_NO_INSTALL_HISTORY: '1' },
  });
  assert.strictEqual(uninstall.status, 1, uninstall.stderr);
  assert.strictEqual(snapshotTree(env.home), before);
});

test('an older native AGY package drifts with the native replacement step', () => {
  for (const [version, shown] of [['0.0.1', '0.0.1'], [null, 'unknown']]) {
    const env = setup('retired-agy-native-drift');
    nativeInstall(env, version);
    const report = statusOf(env, 'agy-plugin');
    assert.deepStrictEqual([report.state, driftCodes(report)], ['DRIFT', ['VERSION_DRIFT']]);
    assert.match(report.diagnostics[0].message, new RegExp(`version ${shown} `));
    assert.ok(commandsOf(report.remediation)[0].endsWith(NATIVE_AGY.replace('agy plugin install', '&& agy plugin install')));
    assertNoRetiredAction(commandsOf(report.remediation), shown);
  }
});

test('a changed, unreadable or doubled AGY target stays BLOCKED and names the uninstall per root', () => {
  const states = {
    MODIFIED_MANAGED: (env) => {
      const target = ownedInstall(env);
      fs.appendFileSync(path.join(target, 'rules', 'sample.md'), 'changed\n');
      return [target];
    },
    INVALID_RECEIPT: (env) => {
      const target = path.join(env.home, CANONICAL);
      writeFile(path.join(target, 'provenance.json'), '{');
      return [target];
    },
    AMBIGUOUS_TARGETS: (env) => [ownedInstall(env), ownedInstall(env, LEGACY)],
  };
  for (const [code, prepare] of Object.entries(states)) {
    const env = setup('retired-agy-blocked');
    const roots = prepare(env);
    const report = statusOf(env, 'agy-plugin');
    assert.strictEqual(report.state, 'BLOCKED', code);
    assert.ok(report.diagnostics.some((item) => item.code === code), code);
    const commands = commandsOf(report.remediation);
    for (const root of roots) assert.ok(commands.some((command) => command.endsWith(uninstallTail(root))), `${code} ${root}`);
    assertNoRetiredAction(commands, code);
    commands.filter((command) => INSTALLER.test(command)).forEach((command) => runPrinted(env, command));
  }
});

const PACKAGES = {
  'dhpk-agent': ['plugin.json'],
  'dhpk-cursor': ['.cursor-plugin', 'plugin.json'],
};

function cursorPackages(env) {
  return Object.entries(PACKAGES).map(([name, manifest]) => {
    const directory = path.join(env.home, '.cursor', 'plugins', 'local', name);
    writeFile(path.join(directory, ...manifest), JSON.stringify({ name, version: '0.0.1' }));
    return directory;
  });
}

test('the retired Cursor packages are named for removal by hand, then the native step', () => {
  for (const surface of ['cursor', 'agent-plugin']) {
    const env = setup('retired-cursor-packages');
    const directories = cursorPackages(env);
    const before = snapshotTree(env.home);
    const report = statusOf(env, surface);
    assert.strictEqual(report.state, 'DRIFT', surface);
    assert.deepStrictEqual(driftCodes(report), ['RETIRED_ROUTE'], surface);
    const [drift] = report.diagnostics.filter((item) => item.severity === 'drift');
    assert.strictEqual(drift.scope, 'user');
    for (const directory of directories) assert.ok(report.remediation[0].summary.includes(directory), directory);
    assert.deepStrictEqual(commandsOf(report.remediation), [NATIVE_CURSOR]);
    assert.doesNotMatch(JSON.stringify([report.diagnostics, report.remediation]), /\bbuild|release archive|rm -/i);
    assert.strictEqual(snapshotTree(env.home), before);
    assert.strictEqual(runPrinted(env, NATIVE_CURSOR).status, 0, surface);
  }
});

test('no AGY directory and no Cursor package are ABSENT', () => {
  const env = setup('retired-absent');
  for (const surface of ['agy-plugin', 'agent-plugin']) assert.strictEqual(statusOf(env, surface).state, 'ABSENT');
});

const ALL_MODES = [['--dry-run'], ['--yes'], ['--reset', '--yes']];
const rowOf = (report, surface) => report.rows.find((row) => row.surface === surface);
const updateAllWith = (env, flags) => runLifecycle(env, ['update', '--all', ...flags]);

// The checkout has no on-demand package, so a build or an installer run fails.
test('update --all and its reset leave a receipt-owned AGY install and the Cursor packages in place', () => {
  for (const relative of [CANONICAL, LEGACY]) {
    const env = setup('retired-update-all-owned');
    const target = ownedInstall(env, relative);
    cursorPackages(env);
    const before = snapshotTree(env.home);
    for (const flags of ALL_MODES) {
      const report = updateAllWith(env, flags);
      for (const surface of ['agy-plugin', 'agent-plugin', 'cursor']) {
        const row = rowOf(report, surface);
        assert.deepStrictEqual([row.result, row.reasonCode], ['RETIRED', 'RETIRED_ROUTE'], `${surface} ${flags.join(' ')}`);
        assertNoRetiredAction(commandsOf(row.remediation), `${surface} ${flags.join(' ')}`);
      }
      assert.strictEqual(report.verdict === 'BLOCKED', false, flags.join(' '));
      assert.ok(commandsOf(rowOf(report, 'agy-plugin').remediation)[0].endsWith(uninstallTail(target)), flags.join(' '));
      assert.ok(commandsOf(rowOf(report, 'cursor').remediation).includes(NATIVE_CURSOR), flags.join(' '));
      assert.strictEqual(snapshotTree(env.home), before, flags.join(' '));
    }
  }
});

test('update --all never blocks the native AGY package and names its replacement when it is older', () => {
  for (const [version, expected] of [[SOURCE_VERSION, ['CURRENT', null]], ['0.0.1', ['HOST_OWNED', 'VERSION_DRIFT']]]) {
    const env = setup('retired-update-all-native');
    nativeInstall(env, version);
    const before = snapshotTree(env.home);
    for (const flags of ALL_MODES) {
      const row = rowOf(updateAllWith(env, flags), 'agy-plugin');
      assert.deepStrictEqual([row.result, row.reasonCode], expected, `${version} ${flags.join(' ')}`);
      assert.strictEqual(snapshotTree(env.home), before, flags.join(' '));
    }
  }
});

test('update --all keeps a changed AGY target BLOCKED', () => {
  const env = setup('retired-update-all-blocked');
  const target = ownedInstall(env);
  fs.appendFileSync(path.join(target, 'rules', 'sample.md'), 'changed\n');
  for (const flags of ALL_MODES) {
    const row = rowOf(updateAllWith(env, flags), 'agy-plugin');
    assert.deepStrictEqual([row.result, row.reasonCode], ['BLOCKED', 'MODIFIED_MANAGED'], flags.join(' '));
  }
});

run('retired-package-status');
