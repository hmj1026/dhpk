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

const builtPackages = new Map();
function agyPackage(version = '0.0.1') {
  if (builtPackages.has(version)) return builtPackages.get(version);
  const root = setup('retired-agy-source').root;
  const source = path.join(root, 'source');
  writeFile(path.join(source, 'agents', 'sample.md'), '---\nname: sample\ndescription: Sample\ntools: []\nmodel: inherit\n---\n');
  writeFile(path.join(source, 'rules', 'sample.md'), `# Rule ${version}\n`);
  writeFile(path.join(source, 'skills', 'sample', 'SKILL.md'), '---\nname: sample\ndescription: Sample\n---\n');
  const builtPackage = path.join(root, 'package');
  materializeAgyPluginPackage({
    root: source,
    inventory: {
      schema: 'dhpk.distribution-inventory.v2',
      skills: [{ id: 'sample', path: 'skills/sample', surfaces: ['agy-plugin'] }],
      modules: [],
      surface_membership: { 'agy-plugin': ['sample'] },
      agy_plugin: { agents: ['sample.md'], rules: ['rules/sample.md'] },
    },
    outDir: builtPackage, version, sourceVersion: version, sourceCommit: 'a'.repeat(40),
  });
  builtPackages.set(version, builtPackage);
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
  writeFile(path.join(target, 'provenance.json'), JSON.stringify({ schema: 'dhpk.portable-core-package.v1' }));
  writeFile(path.join(target, 'skills', 'sample', 'SKILL.md'), '# native\n');
  return target;
}

function statusOf(env, surface) {
  return runLifecycle(env, [surface, 'status', '--offline']).surfaces[surface];
}

const commandsOf = (entries) => entries.map((entry) => entry.command).filter(Boolean);
const driftCodes = (report) => report.diagnostics.filter((item) => item.severity === 'drift').map((item) => item.code);
const uninstallTail = (target) => `uninstall --target ${target}`;

// A printed command runs as printed and is not refused. `agy` is a stub on PATH
// that records its arguments.
function runPrinted(env, command) {
  const stub = path.join(env.binDir, 'agy');
  writeFile(stub, '#!/bin/sh\necho "$*" >> "$HOME/agy-calls.log"\n');
  fs.chmodSync(stub, 0o755);
  const result = spawnSync('bash', ['-c', command], {
    cwd: env.project, encoding: 'utf8', timeout: 60000,
    env: {
      ...process.env, HOME: env.home, DHPK_NO_INSTALL_HISTORY: '1',
      PATH: `${env.binDir}${path.delimiter}${process.env.PATH}`,
    },
  });
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /RETIRED_ROUTE/, command);
  return result;
}

// The arguments of each `agy` call, one line per call.
const agyCalls = (env) => fs.readFileSync(path.join(env.home, 'agy-calls.log'), 'utf8').trim().split('\n');
const AGY_INSTALL_CALL = `plugin install ${path.join(ROOT, 'dist', 'plugin')}`;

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
    assert.strictEqual(runPrinted(env, commands[1]).status, 0);
    assert.deepStrictEqual(agyCalls(env), [AGY_INSTALL_CALL]);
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
    assertNoRetiredAction(commandsOf(report.remediation), shown);
    assert.strictEqual(runPrinted(env, commandsOf(report.remediation)[0]).status, 0);
    assert.deepStrictEqual(agyCalls(env), ['plugin uninstall dhpk', AGY_INSTALL_CALL]);
  }
});

test('an AGY manifest without the package receipt is not the native install', () => {
  const env = setup('retired-agy-manifest-only');
  writeFile(path.join(env.home, CANONICAL, '.antigravity-plugin', 'plugin.json'),
    JSON.stringify({ name: 'dhpk', version: SOURCE_VERSION }));
  const report = statusOf(env, 'agy-plugin');
  assert.deepStrictEqual([report.state, report.classification], ['BLOCKED', 'LEGACY_UNBOUND']);
});

// The removal that each state of the AGY paths gets, from uninstall and status.
test('AGY uninstall names only a removal that works for the installed state', () => {
  const cases = {
    owned: [(env) => ownedInstall(env), 'installer'],
    native: [(env) => nativeInstall(env), 'agy'],
    modified: [(env) => fs.appendFileSync(path.join(ownedInstall(env), 'rules', 'sample.md'), 'changed\n'), null],
    unbound: [(env) => writeFile(path.join(env.home, CANONICAL, 'note.md'), 'x\n'), null],
    foreign: [(env) => writeFile(path.join(env.home, CANONICAL, '.git', 'HEAD'), 'x\n'), null],
  };
  for (const [state, [prepare, removal]] of Object.entries(cases)) {
    const env = setup('retired-agy-removal');
    prepare(env);
    const { remediation } = runLifecycle(env, ['agy-plugin', 'uninstall']);
    const commands = commandsOf(remediation);
    if (removal === null) {
      assert.deepStrictEqual(commands, [], state);
      assert.ok(remediation.some((entry) => entry.summary.includes(path.join(env.home, CANONICAL))), state);
      continue;
    }
    assert.strictEqual(commands.length, 1, state);
    assert.strictEqual(runPrinted(env, commands[0]).status, 0, state);
    if (removal === 'agy') assert.deepStrictEqual(agyCalls(env), ['plugin uninstall dhpk']);
    else assert.strictEqual(statusOf(env, 'agy-plugin').state, 'ABSENT', state);
  }
});

const INSTALLER_CLI = path.join(ROOT, 'scripts', 'ci', 'install-agy-plugin.js');
const RETIRED_ADVICE = /install-agy-plugin\.js'? (plan|install|update|migrate)|\b(migrat|retire the|AGY update|AGY install\b)/i;

// `install-agy-plugin.js status` keeps its classification and exit code, and
// names the removal and the native route only.
test('the AGY installer status offers no retired action', () => {
  const cases = {
    current: [(env) => ownedInstall(env), '0.0.1', 0, 'AGY_OWNED'],
    stale: [(env) => ownedInstall(env), '0.0.2', 0, 'AGY_OWNED'],
    legacy: [(env) => ownedInstall(env, LEGACY), '0.0.1', 0, 'LEGACY_OWNED'],
    absent: [() => {}, '0.0.1', 0, 'ABSENT'],
    native: [(env) => nativeInstall(env), '0.0.1', 1, 'UNOWNED_TARGET'],
    modified: [(env) => fs.appendFileSync(path.join(ownedInstall(env), 'rules', 'sample.md'), 'changed\n'), '0.0.1', 1, 'OWNED_CHANGED'],
    ambiguous: [(env) => [ownedInstall(env), ownedInstall(env, LEGACY)], '0.0.1', 1, 'AMBIGUOUS_TARGETS'],
  };
  const removals = { current: 1, stale: 1, legacy: 1, absent: 0, native: 0, modified: 0, ambiguous: 2 };
  for (const [state, [prepare, version, exit, classification]] of Object.entries(cases)) {
    const env = setup('retired-agy-status');
    prepare(env);
    const result = spawnSync(process.execPath, [INSTALLER_CLI, 'status', '--source', agyPackage(version), '--json'], {
      encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: env.home, DHPK_NO_INSTALL_HISTORY: '1' },
    });
    assert.strictEqual(result.status, exit, `${state}\n${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.classification, classification, state);
    assert.doesNotMatch(JSON.stringify([report.next_action, report.remediation]), RETIRED_ADVICE, state);
    const commands = commandsOf(report.remediation);
    assertNoRetiredAction(commands, state);
    assert.strictEqual(commands.filter((command) => INSTALLER.test(command)).length, removals[state], state);
    assert.strictEqual(commands.includes(NATIVE_AGY), !['native', 'modified'].includes(state), state);
    if (state === 'native') assert.match(report.next_action, /native dhpk package is installed/);
    for (const command of commands) assert.strictEqual(runPrinted(env, command).status, 0, `${state} ${command}`);
  }
});

// `agy plugin install` replaces the directory at the canonical path without a
// question, so no entry may print it while that directory holds other files.
test('no entry prints the native AGY install over files that the installer does not own', () => {
  const modify = (env, relative) => fs.appendFileSync(path.join(ownedInstall(env, relative), 'rules', 'sample.md'), 'changed\n');
  const states = {
    modified: (env) => modify(env),
    'modified legacy': (env) => modify(env, LEGACY),
    unbound: (env) => writeFile(path.join(env.home, CANONICAL, 'note.md'), 'x\n'),
    foreign: (env) => writeFile(path.join(env.home, CANONICAL, '.git', 'HEAD'), 'x\n'),
    'invalid receipt': (env) => writeFile(path.join(env.home, CANONICAL, 'provenance.json'), '{'),
    'owned with a user file': (env) => writeFile(path.join(ownedInstall(env), 'rules', 'note.md'), 'mine\n'),
  };
  for (const [state, prepare] of Object.entries(states)) {
    const env = setup('retired-agy-overwrite');
    prepare(env);
    const before = snapshotTree(env.home);
    const installer = (action) => JSON.parse(spawnSync(process.execPath, [INSTALLER_CLI, action, '--source', agyPackage(), '--json'], {
      encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: env.home, DHPK_NO_INSTALL_HISTORY: '1' },
    }).stdout);
    const reports = {
      'installer status': installer('status'),
      'installer update': installer('update'),
      'dhpk-install status': statusOf(env, 'agy-plugin'),
      'dhpk-install update': runLifecycle(env, ['agy-plugin', 'update']),
      'update --all': rowOf(updateAllWith(env, ['--dry-run']), 'agy-plugin'),
    };
    // A BLOCKED row of `update --all` has no remediation of its own.
    for (const [entry, { remediation = [] }] of Object.entries(reports)) {
      const label = `${state}: ${entry}`;
      for (const command of commandsOf(remediation)) assert.doesNotMatch(command, /agy plugin/, label);
      assert.ok(entry === 'update --all' || remediation.length > 0, label);
    }
    for (const entry of ['installer status', 'installer update', 'dhpk-install update']) {
      assert.match(JSON.stringify(reports[entry].remediation), /[Bb]ack up/, `${state}: ${entry}`);
    }
    assert.strictEqual(snapshotTree(env.home), before, state);
  }
});

test('a refused AGY update names the steps for the installed state', () => {
  const states = {
    absent: [() => {}, [/^agy plugin install /]],
    owned: [(env) => ownedInstall(env), [INSTALLER, /^agy plugin install /]],
    native: [(env) => nativeInstall(env), [/^agy plugin uninstall dhpk && agy plugin install /]],
    both: [(env) => [nativeInstall(env), ownedInstall(env, LEGACY)], [INSTALLER, /^agy plugin uninstall dhpk && /]],
  };
  for (const [state, [prepare, expected]] of Object.entries(states)) {
    const env = setup('retired-agy-refusal');
    prepare(env);
    const commands = commandsOf(runLifecycle(env, ['agy-plugin', 'update']).remediation);
    assert.strictEqual(commands.length, expected.length, `${state} ${commands.join()}`);
    expected.forEach((pattern, index) => assert.match(commands[index], pattern, state));
    for (const command of commands) assert.strictEqual(runPrinted(env, command).status, 0, `${state} ${command}`);
  }
});

test('a changed, unreadable or doubled AGY target stays BLOCKED and names the uninstall per owned root', () => {
  const states = {
    MODIFIED_MANAGED: (env) => {
      const target = ownedInstall(env);
      fs.appendFileSync(path.join(target, 'rules', 'sample.md'), 'changed\n');
      return [];
    },
    INVALID_RECEIPT: (env) => {
      writeFile(path.join(env.home, CANONICAL, 'provenance.json'), '{');
      return [];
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
    assert.strictEqual(commands.length, roots.length, `${code} ${commands.join()}`);
    for (const root of roots) assert.ok(commands.some((command) => command.endsWith(uninstallTail(root))), `${code} ${root}`);
    assertNoRetiredAction(commands, code);
    for (const command of commands) assert.strictEqual(runPrinted(env, command).status, 0, `${code} ${command}`);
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
