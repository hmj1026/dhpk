#!/usr/bin/env node
'use strict';

// ADR-0045: status, update --all and reset tell a retired AGY or Cursor package
// install from the native one, and remove nothing.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, assert, run } = require('./_lib/tinytest');
const { setup, runLifecycle, writeFile, SOURCE_VERSION, ROOT } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/snapshot-tree');
const { materializeAgyPluginPackage } = require('../scripts/lib/agy-plugin-package');
const { installAgyPlugin } = require('../scripts/lib/agy-plugin-install');
const { retiredRoute, LAST_UNINSTALL_RELEASE } = require('../scripts/lib/retired-install-routes');

const CANONICAL = '.gemini/config/plugins/dhpk';
const LEGACY = '.gemini/antigravity-cli/plugins/dhpk';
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
const summariesOf = (entries) => entries.map((entry) => entry.summary).join('\n');

// A custom AGY install gets no runnable removal: the entry says to back it up
// and names the last release that can uninstall it.
function assertManualRemoval(entries, target, label) {
  assert.deepStrictEqual(commandsOf(entries), [], label);
  const text = summariesOf(entries);
  assert.ok(text.includes(target) && /[Bb]ack up/.test(text) && text.includes(LAST_UNINSTALL_RELEASE), `${label}: ${text}`);
}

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

test('a receipt-owned AGY install is retired, and no command is printed for it', () => {
  for (const relative of [CANONICAL, LEGACY]) {
    const env = setup('retired-agy-owned');
    const target = ownedInstall(env, relative);
    const before = snapshotTree(env.home);
    const report = statusOf(env, 'agy-plugin');
    assert.strictEqual(report.state, 'STALE', relative);
    assert.deepStrictEqual(driftCodes(report), ['RETIRED_ROUTE'], relative);
    assertManualRemoval(report.remediation, target, relative);
    assert.strictEqual(snapshotTree(env.home), before, 'status writes nothing');
  }
});

test('the native AGY package is CURRENT', () => {
  const env = setup('retired-agy-native');
  const target = path.join(env.home, CANONICAL);
  fs.cpSync(path.join(ROOT, 'dist', 'plugin'), target, { recursive: true });
  const report = statusOf(env, 'agy-plugin');
  assert.deepStrictEqual([report.state, report.installed, driftCodes(report)], ['CURRENT', true, []]);
  assert.deepStrictEqual(report.diagnostics, []);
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
    owned: [(env) => ownedInstall(env), null],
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
    assert.deepStrictEqual(agyCalls(env), ['plugin uninstall dhpk']);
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
    const reports = {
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
    assert.match(JSON.stringify(reports['dhpk-install update'].remediation), /[Bb]ack up/, state);
    assert.strictEqual(snapshotTree(env.home), before, state);
  }
});

test('a refused AGY update names the steps for the installed state', () => {
  const states = {
    absent: [() => {}, [/^agy plugin install /]],
    owned: [(env) => ownedInstall(env), []],
    native: [(env) => nativeInstall(env), [/^agy plugin uninstall dhpk && agy plugin install /]],
    both: [(env) => [nativeInstall(env), ownedInstall(env, LEGACY)], []],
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

test('a changed, unreadable or doubled AGY target stays BLOCKED and names each owned root', () => {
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
    assert.deepStrictEqual(commandsOf(report.remediation), [], code);
    for (const root of roots) assertManualRemoval(report.remediation, root, `${code} ${root}`);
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
      assertManualRemoval(rowOf(report, 'agy-plugin').remediation, target, flags.join(' '));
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
