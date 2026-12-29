'use strict';

const { test, assert, run } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const {
  setup,
  runCli,
  parseJson,
  writeFile,
  leftoverReceipt,
  SOURCE_VERSION,
  runLifecycle,
  ROOT: PACKAGE_STATUS_ROOT,
} = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/snapshot-tree');
const { writeOwnedAgyInstall } = require('./_lib/agy-owned-install-fixture');
const { readEvidence } = require('../scripts/maintainer/native-route/evidence');
const {
  ROUTES,
  RETIRED_PACKAGES,
  retiredRoute,
  nativeRemediation,
  LAST_UNINSTALL_RELEASE,
} = require('../scripts/lib/retired-install-routes');
const { observeAgyInstallCandidate } = require('../scripts/lib/agy-plugin-install');

// --- install routes ---

// ADR-0045: the project sync of codex-sync and cursor, the custom AGY installer
// and the agent-plugin surface are retired. One table decides it, and every
// write, plan and reset ends with RETIRED_ROUTE.

const ROOT = path.join(__dirname, '..');
const REFUSING_SURFACES = ['cursor', 'agy-plugin', 'agent-plugin'];
const TABLE_ROWS = () => [...Object.values(ROUTES), ...Object.values(RETIRED_PACKAGES)];
// ADR-0059: the package for the Cursor app is retired, so its rows print one step without a command.
const NO_CURSOR_ROUTE = 'This release has no supported native route for Cursor: the package for the '
  + 'Cursor app is retired. Use Grok Build, see docs/platform-installation.md#grok-build.';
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
  assert.deepStrictEqual(
    Object.entries(RETIRED_PACKAGES).map(([name, row]) => [name, row.host, row.severity, [...row.surfaces]]),
    [['dhpk', 'cursor', 'notice', ['cursor']],
      ['dhpk-agent', 'cursor', 'drift', ['cursor', 'agent-plugin']],
      ['dhpk-cursor', 'cursor', 'drift', ['cursor', 'agent-plugin']]]);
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
    const commands = [...route.steps.map((step) => step.command), route.updateCommand].filter(Boolean);
    // A Host without a command has no native section (ADR-0059).
    if (commands.length === 0) continue;
    const lines = guideLines(route.host);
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

test('status reports the local dhpk package as retired at any version, with no copy command', () => {
  const env = setup('retired-cursor-local');
  const manifest = path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk', '.cursor-plugin', 'plugin.json');
  for (const version of [SOURCE_VERSION, '0.0.1']) {
    writeFile(manifest, JSON.stringify({ name: 'dhpk', version }));
    const report = parseJson(runCli(['cursor', 'status', '--offline', '--project-root', env.project, '--json'], env), 'native').surfaces.cursor;
    assert.deepStrictEqual([report.scopes.user.installed, report.scopes.user.installedVersion], [true, version]);
    assert.deepStrictEqual(report.diagnostics.map((item) => [item.code, item.severity]), [['RETIRED_ROUTE', 'notice']]);
    assert.ok(report.remediation.some((entry) => entry.summary === NO_CURSOR_ROUTE), JSON.stringify(report.remediation));
    assert.doesNotMatch(report.remediation.map((entry) => entry.command || '').join('\n'), CURSOR_COPY);
  }
});

// --- package entries ---

// ADR-0045: the public entries of the retired agy-plugin and agent-plugin
// surfaces. The table itself is covered by
// tests/retired-install-routes.test.js.

const PACKAGE_SURFACES = ['agy-plugin', 'agent-plugin'];
const PACKAGE_COMMANDS = [['plan'], ['verify'], ['install'], ['update'], ['update', '--reset'], ['update', '--reset', '--yes']];

// A temporary directory that cannot exist: a project copy would fail.
const noCopy = (env) => ({ ...env, extraEnv: { TMPDIR: path.join(env.root, 'absent', 'tmp') } });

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
    const result = runCli([surface, 'uninstall', '--project-root', env.project, '--json'], env);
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

// --- package status ---

// ADR-0045: status, update --all and reset tell a retired AGY or Cursor package
// install from the native one, and remove nothing.

const CANONICAL = '.gemini/config/plugins/dhpk';
const LEGACY = '.gemini/antigravity-cli/plugins/dhpk';
// The one Cursor step: a sentence without a command (#2542).
const CURSOR_STEP = retiredRoute('cursor', 'install').steps[0].summary;

function ownedInstall(env, relative = CANONICAL) {
  return writeOwnedAgyInstall(path.join(env.home, relative));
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
const AGY_INSTALL_CALL = `plugin install ${path.join(PACKAGE_STATUS_ROOT, 'dist', 'plugin')}`;

function assertNoRetiredAction(commands, label) {
  for (const command of commands) {
    assert.doesNotMatch(command, /distribution build|install-agy-plugin\.js'? (plan|install|update|migrate)|--source/, label);
    const [, surface, action] = /^dhpk-install ([a-z-]+) ([a-z]+)/.exec(command) || [];
    if (surface) assert.strictEqual(retiredRoute(surface, action), null, command);
  }
}

test('the owned AGY install fixture is observed as AGY_OWNED', () => {
  const env = setup('retired-agy-fixture');
  const root = writeOwnedAgyInstall(path.join(env.home, CANONICAL));
  const observed = observeAgyInstallCandidate({ role: 'target', root });
  assert.strictEqual(observed.classification, 'AGY_OWNED', JSON.stringify(observed));
});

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
  fs.cpSync(path.join(PACKAGE_STATUS_ROOT, 'dist', 'plugin'), target, { recursive: true });
  const report = statusOf(env, 'agy-plugin');
  assert.deepStrictEqual([report.state, report.installed, driftCodes(report)], ['CURRENT', true, []]);
  assert.deepStrictEqual(report.diagnostics, []);
});

// AGY 1.6.4 moves the legacy `plugins` directory to `config/plugins` and links
// the old path to it. The link can also name only the package directory.
function linkLegacyToCanonical(env, level) {
  const [link, target] = [LEGACY, CANONICAL]
    .map((relative) => path.join(env.home, level === 'plugins' ? path.dirname(relative) : relative));
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link);
}

test('a legacy AGY path that links to the canonical one is the same install', () => {
  for (const level of ['plugins', 'package']) {
    const env = setup('retired-agy-migrated');
    const target = nativeInstall(env);
    linkLegacyToCanonical(env, level);
    const report = statusOf(env, 'agy-plugin');
    assert.deepStrictEqual([report.state, report.classification, report.diagnostics], ['CURRENT', 'NATIVE_PACKAGE', []], level);
    assert.strictEqual(report.scopes.user.installedVersion, SOURCE_VERSION, level);
    assert.deepStrictEqual(report.candidates.map((item) => [item.classification, item.installed]),
      [['NATIVE_PACKAGE', true], ['CANONICAL_ALIAS', false]], level);
    assert.strictEqual(report.candidates[1].aliasOf, target, level);
    const { remediation } = runLifecycle(env, ['agy-plugin', 'uninstall']);
    assert.deepStrictEqual(commandsOf(remediation), ['agy plugin uninstall dhpk'], level);
  }
});

test('a migrated custom AGY install stays retired and names its canonical root only', () => {
  const env = setup('retired-agy-migrated-owned');
  const target = ownedInstall(env);
  linkLegacyToCanonical(env, 'plugins');
  const report = statusOf(env, 'agy-plugin');
  assert.deepStrictEqual([report.state, driftCodes(report)], ['STALE', ['RETIRED_ROUTE']]);
  assert.deepStrictEqual(report.diagnostics[0].affectedPaths, [target]);
});

test('a legacy AGY link to a third directory is still a second target', () => {
  const env = setup('retired-agy-foreign-link');
  nativeInstall(env);
  const other = path.join(env.home, 'other', 'dhpk');
  writeFile(path.join(other, 'note.md'), 'x\n');
  const link = path.join(env.home, LEGACY);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(other, link);
  const report = statusOf(env, 'agy-plugin');
  assert.deepStrictEqual([report.state, report.classification], ['BLOCKED', 'AMBIGUOUS_TARGETS']);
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

test('the retired Cursor packages are named for removal by hand, then the Cursor step without a command', () => {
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
    assert.deepStrictEqual(commandsOf(report.remediation), []);
    assert.strictEqual(report.remediation.at(-1).summary, CURSOR_STEP);
    assert.doesNotMatch(JSON.stringify([report.diagnostics, report.remediation]), /(?<!grok[ -])\bbuild|release archive|rm -/i);
    assert.doesNotMatch(report.diagnostics[0].message, /takes dhpk through its native route/);
    assert.strictEqual(snapshotTree(env.home), before);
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
      assert.ok(rowOf(report, 'cursor').remediation.some((entry) => entry.summary === CURSOR_STEP), flags.join(' '));
      assert.deepStrictEqual(commandsOf(rowOf(report, 'cursor').remediation), [], flags.join(' '));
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

run('retired-install-routes');
