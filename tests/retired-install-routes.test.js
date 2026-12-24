#!/usr/bin/env node
'use strict';

// ADR-0045: the project sync of codex-sync and cursor, the custom AGY installer
// and the agent-plugin surface are retired. One table decides it, and every
// write, plan and reset ends with RETIRED_ROUTE.

const fs = require('node:fs');
const path = require('node:path');
const { test, assert, run } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { setup, runCli, parseJson, writeFile, leftoverReceipt, SOURCE_VERSION } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/snapshot-tree');
const { readEvidence } = require('../scripts/maintainer/native-route/evidence');
const { ROUTES, RETIRED_PACKAGES, retiredRoute, nativeRemediation } = require('../scripts/lib/retired-install-routes');

const ROOT = path.join(__dirname, '..');
const REFUSING_SURFACES = ['cursor', 'agy-plugin', 'agent-plugin'];
const TABLE_ROWS = () => [...Object.values(ROUTES), ...Object.values(RETIRED_PACKAGES)];
// #2542: Cursor has no supported native route, so its rows print one step without a command.
const NO_CURSOR_ROUTE = 'This release has no supported native route for Cursor: '
  + 'docs/platform-installation.md#native-cursor describes the local package, which is not verified.';
const CURSOR_COPY = /cp -R|rm -rf|plugins\/local/;
const OPERATIONS = require('../manifests/distribution-inventory.json').installation_contract.operations;
const GUIDE = fs.readFileSync(path.join(ROOT, 'docs', 'platform-installation.md'), 'utf8');
const EVIDENCE = path.join('manifests', 'native-route-evidence.json');

function evidenceProblems(root) {
  const { hosts } = readEvidence(root);
  return [...new Set(TABLE_ROWS().map(({ host }) => host))]
    .filter((host) => host !== 'cursor' && hosts[host]?.result !== 'PASS')
    .map((host) => `${host}: no PASS record of the native route`);
}

function evidenceCopy(change) {
  const root = makeTempDir('dhpk-retired-evidence-');
  const evidence = JSON.parse(fs.readFileSync(path.join(ROOT, EVIDENCE), 'utf8'));
  change(evidence);
  fs.mkdirSync(path.join(root, 'manifests'));
  fs.writeFileSync(path.join(root, EVIDENCE), JSON.stringify(evidence));
  return root;
}

// The command lines of the native section of one Host, without comments.
function guideLines(host) {
  const start = GUIDE.indexOf(`<a id="native-${host}"></a>`);
  const end = GUIDE.indexOf('<a id="', start + 1);
  assert.ok(start >= 0, `guide section native-${host}`);
  return GUIDE.slice(start, end).split('\n').map((line) => line.replace(/\s+#.*$/, '').trim());
}

test('the table holds the retired surfaces, their kept actions and the Cursor packages', () => {
  assert.deepStrictEqual(Object.keys(ROUTES), ['codex-sync', ...REFUSING_SURFACES]);
  assert.deepStrictEqual(Object.values(ROUTES).map((route) => [...route.keptActions]),
    [[], ['status'], ['status'], ['status']]);
  assert.deepStrictEqual(Object.values(ROUTES).map((route) => route.host), ['codex', 'cursor', 'agy', 'cursor']);
  assert.deepStrictEqual(Object.entries(RETIRED_PACKAGES).map(([name, row]) => [name, row.host]),
    [['dhpk-agent', 'cursor'], ['dhpk-cursor', 'cursor']]);
  assert.ok([ROUTES, RETIRED_PACKAGES].every(Object.isFrozen));
});

test('every row refuses every action but status, with the steps of its Host', () => {
  for (const surface of REFUSING_SURFACES) {
    for (const action of new Set([...OPERATIONS, 'migrate'])) {
      const refusal = retiredRoute(surface, action);
      if (action === 'status') {
        assert.strictEqual(refusal, null, `${surface} ${action}`);
        continue;
      }
      assert.strictEqual(refusal.reasonCode, 'RETIRED_ROUTE', `${surface} ${action}`);
      assert.match(refusal.message, /Only status remains for this surface\./);
      assert.strictEqual(refusal.steps.some((step) => step.command), surface === 'agy-plugin', `${surface} ${action}`);
    }
  }
  assert.deepStrictEqual(retiredRoute('agy-plugin', 'install').steps.map((step) => step.command),
    [`agy plugin install ${path.join(ROOT, 'dist', 'plugin')}`]);
  assert.deepStrictEqual(retiredRoute('agent-plugin', 'install').steps, retiredRoute('cursor', 'install').steps);
});

test('the Codex steps are the native ones, and no retired route prints a Cursor copy command', () => {
  const commands = (surface) => retiredRoute(surface, 'install').steps.map((step) => step.command);
  assert.deepStrictEqual(commands('codex-sync'),
    ['codex plugin marketplace add hmj1026/dhpk', 'codex plugin add dhpk@dhpk', null]);
  assert.match(retiredRoute('codex-sync', 'install').steps[2].summary, /new Codex session.*\$dhpk-setup/);
  for (const surface of ['cursor', 'agent-plugin']) {
    const refusal = retiredRoute(surface, 'install');
    assert.deepStrictEqual(refusal.steps.map((step) => [step.summary, step.command]), [[NO_CURSOR_ROUTE, null]], surface);
    assert.match(refusal.message, /this release has no supported native route for Cursor\. Only status remains/);
    assert.doesNotMatch(refusal.message, /takes dhpk through its native route/);
  }
  assert.doesNotMatch(JSON.stringify(ROUTES), CURSOR_COPY);
});

// The kind follows from the route of the row, not from one step: the last Codex
// step has no command and is still part of a native route.
test('a step is a native-route entry only where the row has a native route', () => {
  const kinds = (surface) => nativeRemediation(surface).map((entry) => entry.kind);
  assert.deepStrictEqual(kinds('cursor'), ['manual-inspection']);
  assert.deepStrictEqual(kinds('agent-plugin'), ['manual-inspection']);
  assert.deepStrictEqual(kinds('codex-sync'), ['native-route', 'native-route', 'native-route']);
  assert.deepStrictEqual(kinds('agy-plugin'), ['native-route']);
});

test('a surface outside the table is not retired', () => {
  for (const surface of ['claude', 'codex-native', 'dhpk-agent', 'toString', null]) {
    assert.strictEqual(retiredRoute(surface, 'install'), null, String(surface));
  }
});

test('every Host of the table has a PASS record, and the check names a Host without one', () => {
  assert.deepStrictEqual(evidenceProblems(ROOT), []);
  for (const { host } of TABLE_ROWS().filter((row) => row.host !== 'cursor')) {
    const failed = evidenceCopy((evidence) => { evidence.hosts[host].result = 'FAIL'; });
    const absent = evidenceCopy((evidence) => { delete evidence.hosts[host]; });
    for (const root of [failed, absent]) {
      assert.deepStrictEqual(evidenceProblems(root), [`${host}: no PASS record of the native route`]);
    }
  }
  assert.strictEqual(evidenceProblems(makeTempDir('dhpk-no-evidence-')).length, 2);
});

test('every native command of the table is a line of the native section of the guide', () => {
  for (const route of Object.values(ROUTES)) {
    const lines = guideLines(route.host);
    const commands = [...route.steps.map((step) => step.command), route.updateCommand].filter(Boolean);
    for (const command of commands) {
      for (const part of command.split(' && ')) {
        assert.ok(lines.includes(part.replace('<source>/', '')), `${route.host}: ${part}`);
      }
    }
  }
});

const RETIRED_COMMANDS = [
  ['plan'], ['verify'], ['install'], ['update'], ['uninstall'], ['install', '--dry-run'], ['update', '--migrate'],
  ['update', '--reset'], ['update', '--reset', '--yes'], ['install', '--source', '/nonexistent'],
];

const snapshot = (env) => `${snapshotTree(env.project)}\n${snapshotTree(env.home)}`;

test('dhpk-install refuses each write and plan of cursor before any write', () => {
  const env = setup('retired-cli');
  const before = snapshot(env);
  for (const [action, ...flags] of RETIRED_COMMANDS) {
    const label = `cursor ${action} ${flags.join(' ')}`;
    const result = runCli(['cursor', action, ...flags, '--project-root', env.project, '--json'], env);
    assert.strictEqual(result.status, 2, `${label}\n${result.stdout}\n${result.stderr}`);
    const report = parseJson(result, label);
    assert.strictEqual(report.lifecycle.verdict, 'BLOCKED', label);
    assert.strictEqual(report.verdict, 'BLOCKED', label);
    assert.deepStrictEqual(report.reasonCodes, ['RETIRED_ROUTE'], label);
    // The uninstall starts with the last release that can do it, which has no command here.
    assert.deepStrictEqual(report.remediation.map((entry) => entry.command), [
      ...(action === 'uninstall' ? [null] : []),
      ...retiredRoute('cursor', action).steps.map((step) => step.command),
    ], label);
  }
  assert.strictEqual(snapshot(env), before);
});

test('a native or retired Cursor package on disk brings no Cursor command back', () => {
  const env = setup('retired-native-present');
  fs.mkdirSync(path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk'), { recursive: true });
  fs.mkdirSync(path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk-agent'));
  const printed = (args) => parseJson(runCli([...args, '--project-root', env.project, '--json'], env), args.join(' '));
  const reports = [
    printed(['cursor', 'install']),
    printed(['agent-plugin', 'install', '--scope', 'user']),
    printed(['agent-plugin', 'status', '--offline']).surfaces['agent-plugin'],
    printed(['cursor', 'status', '--offline']).surfaces.cursor,
  ];
  for (const report of reports) {
    const native = report.remediation.filter((entry) => entry.summary === NO_CURSOR_ROUTE);
    assert.deepStrictEqual(native.map((entry) => entry.command), [null], JSON.stringify(report.remediation));
    assert.doesNotMatch(report.remediation.map((entry) => entry.command || '').join('\n'), CURSOR_COPY);
  }
});

test('a usage error still ends with exit status 64', () => {
  const env = setup('retired-usage');
  for (const args of [['cursor', 'repair'], ['cursor', 'install', '--unknown']]) {
    assert.strictEqual(runCli(args, env).status, 64, args.join(' '));
  }
});

test('the help of cursor lists status and says that no native route is supported', () => {
  const env = setup('retired-help');
  for (const args of [['cursor', '--help'], ['cursor', 'install', '--help']]) {
    const { status, stdout } = runCli(args, env);
    assert.strictEqual(status, 0);
    assert.match(stdout, /^actions: status$/m);
    assert.ok(stdout.includes(`This surface is retired (ADR-0045).\n  ${NO_CURSOR_ROUTE}\n`), stdout);
    assert.doesNotMatch(stdout, CURSOR_COPY);
    assert.doesNotMatch(stdout, /\b(install|update|plan) \||--migrate|--reset|--skill|uninstall|recover/);
  }
});

test('update --all updates a Claude plugin beside leftover receipts', () => {
  const env = setup('retired-update-claude');
  leftoverReceipt(env, '.codex');
  leftoverReceipt(env, '.cursor');
  const installPath = path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', SOURCE_VERSION);
  writeFile(path.join(installPath, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'dhpk', version: SOURCE_VERSION }));
  const registry = path.join(env.home, '.claude', 'plugins', 'installed_plugins.json');
  const record = (version) => JSON.stringify({ version: 2, plugins: { 'dhpk@dhpk': [{ scope: 'user', version, installPath }] } });
  writeFile(registry, record('0.0.1'));
  // A fake client: it lists the registry, and `plugin update` moves the record.
  const client = path.join(env.binDir, 'claude');
  writeFile(client, [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    `const { textListing } = require(${JSON.stringify(path.join(__dirname, '_lib', 'claude-status-fixtures'))});`,
    `const registry = ${JSON.stringify(registry)};`,
    'const args = process.argv.slice(2);',
    "const list = Object.entries(JSON.parse(fs.readFileSync(registry, 'utf8')).plugins)",
    '  .flatMap(([id, records]) => records.map((item) => ({ id, enabled: true, ...item })));',
    "if (args[1] === 'list') process.stdout.write(args.includes('--json') ? JSON.stringify(list) : textListing(list));",
    `if (args[1] === 'update') fs.writeFileSync(registry, ${JSON.stringify(record(SOURCE_VERSION))});`,
  ].join('\n'));
  fs.chmodSync(client, 0o755);
  env.path = `${env.binDir}${path.delimiter}${NODE_BASH_ONLY_PATH}`;
  for (const [flag, status, claude] of [['--dry-run', 0, 'PLANNED'], ['--yes', 1, 'UPDATED']]) {
    const result = runCli(['update', '--all', flag, '--project-root', env.project, '--json'], env);
    const { rows } = parseJson(result, flag);
    assert.strictEqual(result.status, status, `${flag}\n${result.stdout}`);
    const resultOf = (surface) => rows.find((row) => row.surface === surface)?.result;
    assert.deepStrictEqual(['claude', 'codex-native', 'cursor'].map(resultOf), [claude, 'RETIRED', 'RETIRED'], JSON.stringify(rows));
  }
});

test('status reports the native Cursor package and points its drift to the guide', () => {
  const env = setup('retired-native-cursor');
  const manifest = path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk', '.cursor-plugin', 'plugin.json');
  const status = () => parseJson(runCli(['cursor', 'status', '--offline', '--project-root', env.project, '--json'], env), 'native').surfaces.cursor;
  writeFile(manifest, JSON.stringify({ name: 'dhpk', version: SOURCE_VERSION }));
  const current = status();
  assert.deepStrictEqual([current.scopes.user.installed, current.scopes.user.installedVersion], [true, SOURCE_VERSION]);
  assert.ok(!current.diagnostics.some((item) => item.code === 'VERSION_DRIFT'));
  writeFile(manifest, JSON.stringify({ name: 'dhpk', version: '0.0.1' }));
  const drifted = status();
  assert.ok(drifted.diagnostics.some((item) => item.code === 'VERSION_DRIFT'));
  assert.ok(drifted.remediation.some((entry) => /docs\/platform-installation\.md#native-cursor/.test(entry.summary)),
    JSON.stringify(drifted.remediation));
  assert.doesNotMatch(drifted.remediation.map((entry) => entry.command || '').join('\n'), CURSOR_COPY);
});

run('retired-install-routes');
