'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { writeOwnedAgyInstall } = require('./_lib/agy-owned-install-fixture');
const {
  ROOT,
  setup,
  updateAll,
  runCli,
  SOURCE_VERSION,
  runLifecycle,
  leftoverReceipt,
  writeFile,
} = require('./_lib/dhpk-install-update-fixtures');
const { textListing, writeJson } = require('./_lib/claude-status-fixtures');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');

// Issue #2242: `dhpk-install update --all` updates every installed surface,
// skips absent ones, and keeps going after a surface failure.

const CANONICAL_AGY = path.join('.gemini', 'config', 'plugins', 'dhpk');

test('update --all dry-run plans no new version for the retired AGY install', () => {
  const env = setup('planned-version');
  writeOwnedAgyInstall(path.join(env.home, CANONICAL_AGY), { version: '0.0.1' });

  const report = updateAll(env);
  const row = report.rows.find((item) => item.surface === 'agy-plugin');

  assert.ok(row, JSON.stringify(report.rows));
  assert.deepStrictEqual([row.result, row.action], ['RETIRED', 'No action (RETIRED_ROUTE)']);
  assert.deepStrictEqual([row.oldVersion, row.newVersion], ['0.0.1', '0.0.1']);
});

test('update --all without dry-run keeps the existing four-column header', () => {
  const env = setup('non-dry-header');
  const result = runCli([
    'update', '--all', '--yes', '--project-root', env.project,
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  assert.strictEqual(result.stdout.split('\n')[0], 'surface\toldVersion\tnewVersion\tresult');
});

test('update --all skips Grok Build when there is no client', () => {
  const env = setup('no-grok');

  const report = updateAll(env);

  assert.ok(report.skipped.includes('grok'), JSON.stringify(report));
  assert.deepStrictEqual(report.hostActions.filter((item) => item.surface === 'grok'), []);
});

test('package.json exposes setup:update', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.scripts['setup:update'], 'node scripts/dhpk-install.js update --all --yes');
});

// --- claude ---

// Issues #2242, #2403 and #2404: `dhpk-install update --all` on Claude plugin
// installations.

test('update --all dry-run reports a current Claude plugin as current only when its CLI is available', () => {
  const env = setup('claude-current');
  const installPath = path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', SOURCE_VERSION);
  writeJson(path.join(installPath, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: SOURCE_VERSION });
  writeJson(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2, plugins: { 'dhpk@dhpk': [{ scope: 'user', version: SOURCE_VERSION, installPath }] },
  });
  const claudeRow = () => updateAll(env).rows.find((item) => item.surface === 'claude');

  assert.strictEqual(claudeRow().result, 'UNAVAILABLE', JSON.stringify(claudeRow()));

  const listing = { id: 'dhpk@dhpk', version: SOURCE_VERSION, scope: 'user', enabled: true, installPath };
  fs.writeFileSync(path.join(env.binDir, 'claude'), [
    '#!/bin/sh',
    'case "$*" in',
    `  "plugin list --json") printf '%s' '${JSON.stringify([listing])}' ;;`,
    `  "plugin list") printf '%s' '${textListing([listing])}' ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  env.path = `${env.binDir}${path.delimiter}${NODE_BASH_ONLY_PATH}`;
  assert.strictEqual(claudeRow().result, 'CURRENT', JSON.stringify(updateAll(env).status.surfaces.claude.diagnostics));
});

// #2403 and #2404: a fake `claude` that logs each call with its cwd and, on
// `plugin update`, rewrites the registry record of that ID and scope.
const OLD_VERSION = '0.0.1';

function fakeClaudeSource(env) {
  return [
    `#!${process.execPath}`,
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const { textListing } = require(${JSON.stringify(path.join(__dirname, '_lib', 'claude-status-fixtures'))});`,
    `const registry = ${JSON.stringify(registryFile(env))};`,
    `const behaviorFile = ${JSON.stringify(path.join(env.root, 'behavior.json'))};`,
    "const behavior = JSON.parse(fs.readFileSync(behaviorFile, 'utf8'));",
    'const args = process.argv.slice(2);',
    "const command = args.join(' ');",
    '// A host still lists its plugin when the registry file cannot be parsed.',
    `const fallback = { plugins: { 'dhpk@dhpk': [{ scope: 'user', version: ${JSON.stringify(OLD_VERSION)} }] } };`,
    "const read = () => { try { return JSON.parse(fs.readFileSync(registry, 'utf8')); } catch (_) { return fallback; } };",
    "const applies = (record) => record.scope !== 'project' && record.scope !== 'local' || record.projectPath === process.cwd();",
    "if (command.startsWith('plugin list')) {",
    '  const listing = Object.entries(read().plugins).flatMap(([id, records]) => records.filter(applies)',
    "    .map((record) => ({ id, enabled: true, ...record, ...behavior.folder[id + ':' + record.scope] })));",
    "  process.stdout.write(args.includes('--json') ? JSON.stringify(listing) : textListing(listing));",
    '  process.exit(0);',
    '}',
    "if (command === '--version') process.exit(0);",
    `fs.appendFileSync(${JSON.stringify(path.join(env.root, 'claude.log'))}, command + '\\t' + process.cwd() + '\\n');`,
    "if (args[1] === 'marketplace' && !behavior.keepFolder) fs.writeFileSync(behaviorFile, JSON.stringify({ ...behavior, folder: {} }));",
    "if (args[1] === 'update') {",
    "  const key = args[2] + ':' + args[4];",
    "  if (behavior.fail.includes(key)) { process.stderr.write('host refused ' + key); process.exit(1); }",
    '  if (!behavior.noop.includes(key)) {',
    '    const document = read();',
    '    for (const record of document.plugins[args[2]]) {',
    `      if (record.scope === args[4] && applies(record)) record.version = ${JSON.stringify(SOURCE_VERSION)};`,
    '    }',
    '    fs.writeFileSync(registry, JSON.stringify(document));',
    '  }',
    '}',
    '',
  ].join('\n');
}

function registryFile(env) {
  return path.join(env.home, '.claude', 'plugins', 'installed_plugins.json');
}

// `stale` lists the `id:scope` copies that the host loads from an old folder;
// a marketplace update drops them unless `keepFolder` is set.
function installClaude(env, records, { fail = [], noop = [], stale = [], keepFolder = false } = {}) {
  const readFrom = path.join(env.root, 'folder-copy');
  const folder = Object.fromEntries(stale.map((key) => [key, { readFromFolder: readFrom, readFrom, folderVersion: OLD_VERSION }]));
  if (stale.length > 0) writeJson(path.join(readFrom, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: OLD_VERSION });
  const plugins = {};
  records.forEach(([id, scope, version, projectPath = env.project], index) => {
    const installPath = path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', id.split('@')[0], `${index}`);
    writeJson(path.join(installPath, '.claude-plugin', 'plugin.json'), { name: id.split('@')[0], version });
    plugins[id] = [...(plugins[id] || []), {
      scope, version, installPath, ...(scope === 'user' ? {} : { projectPath }),
    }];
  });
  writeJson(registryFile(env), { version: 2, plugins });
  writeJson(path.join(env.root, 'behavior.json'), { fail, noop, folder, keepFolder });
  fs.writeFileSync(path.join(env.binDir, 'claude'), fakeClaudeSource(env), { mode: 0o755 });
  env.path = `${env.binDir}${path.delimiter}${NODE_BASH_ONLY_PATH}`;
}

function claudeCalls(env) {
  const log = path.join(env.root, 'claude.log');
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => line.split('\t'));
}

function claudeRowOf(report) {
  const row = report.rows.find((item) => item.surface === 'claude');
  assert.ok(row, JSON.stringify(report.rows));
  return row;
}

const MARKETPLACE_CALL = 'plugin marketplace update dhpk --json';

function updateCall(id, scope) {
  return `plugin update ${id} --scope ${scope} --json -y`;
}

function staleThreeTargets(env, behavior) {
  const other = path.join(env.root, 'other-project');
  fs.mkdirSync(path.join(other, '.git'), { recursive: true });
  installClaude(env, [
    ['dhpk@dhpk', 'user', OLD_VERSION],
    ['dhpk@dhpk', 'project', OLD_VERSION],
    ['dhpk-stacks@dhpk', 'project', OLD_VERSION],
    ['dhpk-stacks@dhpk', 'local', OLD_VERSION, other],
  ], behavior);
}

const THREE_UPDATES = [
  updateCall('dhpk@dhpk', 'user'),
  updateCall('dhpk@dhpk', 'project'),
  updateCall('dhpk-stacks@dhpk', 'project'),
];

test('update --all updates every stale Claude installation of the project root and no other', () => {
  const env = setup('claude-scopes');
  staleThreeTargets(env);
  assert.notStrictEqual(process.cwd(), env.project);

  const preview = claudeRowOf(updateAll(env));
  assert.strictEqual(preview.result, 'PLANNED', JSON.stringify(preview));
  assert.deepStrictEqual([preview.oldVersion, preview.newVersion], [OLD_VERSION, SOURCE_VERSION]);
  assert.deepStrictEqual(claudeCalls(env), []);

  const report = updateAll(env, { mode: '--yes' });
  const row = claudeRowOf(report);

  assert.strictEqual(row.result, 'UPDATED', JSON.stringify(row));
  assert.deepStrictEqual([row.oldVersion, row.newVersion], [OLD_VERSION, SOURCE_VERSION]);
  assert.strictEqual(report.mutation.performed, true);
  const [marketplace, ...updates] = claudeCalls(env);
  assert.strictEqual(marketplace[0], MARKETPLACE_CALL);
  assert.deepStrictEqual(updates, THREE_UPDATES.map((call) => [call, env.project]));
  const stacks = JSON.parse(fs.readFileSync(registryFile(env), 'utf8')).plugins['dhpk-stacks@dhpk'];
  assert.strictEqual(stacks.find((record) => record.scope === 'local').version, OLD_VERSION);
});

// A project file named `claude` in a PATH entry before the real CLI.
function plantProjectClaude(env) {
  const inside = path.join(env.project, 'bin');
  const marker = path.join(env.root, 'project-claude-ran');
  writeFile(path.join(inside, 'claude'), `#!/bin/sh\necho ran >> '${marker}'\n`);
  fs.chmodSync(path.join(inside, 'claude'), 0o755);
  return { inside, marker };
}

test('testUpdateAll_ProjectClaudeBeforeGlobalOnPath_RunsOnlyTheGlobalCli', () => {
  const env = setup('claude-project-first');
  installClaude(env, [['dhpk@dhpk', 'user', OLD_VERSION]]);
  const { inside, marker } = plantProjectClaude(env);
  env.path = `${inside}${path.delimiter}${env.path}`;

  assert.strictEqual(claudeRowOf(updateAll(env)).result, 'PLANNED');
  const row = claudeRowOf(updateAll(env, { mode: '--yes' }));

  assert.strictEqual(fs.existsSync(marker), false, 'the project file named claude must not run');
  assert.strictEqual(row.result, 'UPDATED', JSON.stringify(row));
  assert.deepStrictEqual(claudeCalls(env).map(([call]) => call), [MARKETPLACE_CALL, updateCall('dhpk@dhpk', 'user')]);
});

test('testUpdateAll_ClaudeIsVersionManagerShim_UnavailableWithShimReason', () => {
  const env = setup('claude-shim');
  installClaude(env, [['dhpk@dhpk', 'user', OLD_VERSION]]);
  const shims = path.join(env.home, 'shims');
  const marker = path.join(env.home, 'shim-ran');
  fs.mkdirSync(shims, { recursive: true });
  fs.writeFileSync(path.join(shims, 'claude'),
    `#!/usr/bin/env bash\n# asdf-plugin: claude 2.1.0\necho ran > '${marker}'\nexec asdf exec "claude" "$@"\n`, { mode: 0o755 });
  const { updateClaudeSurface } = require('../scripts/lib/dhpk-install-claude-update');

  const outcome = updateClaudeSurface(
    { projectRoot: env.project, dryRun: true },
    { HOME: env.home, PATH: `${shims}${path.delimiter}${NODE_BASH_ONLY_PATH}` },
  );

  assert.deepStrictEqual([outcome.result, outcome.reasonCode], ['UNAVAILABLE', 'CLI_VERSION_MANAGER_SHIM'], JSON.stringify(outcome));
  assert.match(outcome.reason, /shim of a version manager .*put the directory of the real claude on PATH/);
  assert.strictEqual(fs.existsSync(marker), false, 'the shim must not run');
});

test('testUpdateAll_OnlyProjectClaudeOnPath_UnavailableWithInsideProjectReason', () => {
  const env = setup('claude-project-only');
  installClaude(env, [['dhpk@dhpk', 'user', OLD_VERSION]]);
  const { inside, marker } = plantProjectClaude(env);
  const { updateClaudeSurface } = require('../scripts/lib/dhpk-install-claude-update');

  const outcome = updateClaudeSurface(
    { projectRoot: env.project, dryRun: true },
    { HOME: env.home, PATH: `${inside}${path.delimiter}${NODE_BASH_ONLY_PATH}` },
  );

  assert.deepStrictEqual([outcome.result, outcome.reasonCode], ['UNAVAILABLE', 'CLI_INSIDE_PROJECT'], JSON.stringify(outcome));
  assert.strictEqual(fs.existsSync(marker), false, 'the project file named claude must not run');
});

test('testUpdateAll_EnvShebangClaude_EveryStartUsesOutsideInterpreterAndPath', () => {
  const env = setup('claude-env-shebang');
  installClaude(env, [['dhpk@dhpk', 'user', OLD_VERSION]]);
  const { updateClaudeSurface } = require('../scripts/lib/dhpk-install-claude-update');
  const inside = path.join(env.project, 'bin');
  const interpreterDir = path.join(env.root, 'interpreter');
  const marker = path.join(env.root, 'project-interpreter-ran');
  const ran = path.join(env.root, 'outside-interpreter-ran');
  writeFile(path.join(inside, 'dhpk-fake-interp'), `#!/bin/sh\necho ran >> '${marker}'\n`);
  writeFile(path.join(interpreterDir, 'dhpk-fake-interp'), [
    '#!/bin/sh',
    `printf '%s|%s|%s\\n' "$1" "$2 $3" "$PATH" >> '${ran}'`,
    `exec '${process.execPath}' "$@"`,
    '',
  ].join('\n'));
  for (const directory of [inside, interpreterDir]) fs.chmodSync(path.join(directory, 'dhpk-fake-interp'), 0o755);
  // The global CLI is a link, and each start must use its PATH spelling.
  const script = path.join(env.root, 'claude-script');
  const candidate = path.join(env.binDir, 'claude');
  writeFile(script, fakeClaudeSource(env).replace(`#!${process.execPath}`, '#!/usr/bin/env dhpk-fake-interp'));
  fs.chmodSync(script, 0o755);
  fs.rmSync(candidate);
  fs.symlinkSync(script, candidate);
  const childPath = `${env.path}${path.delimiter}${interpreterDir}`;

  const outcome = updateClaudeSurface(
    { projectRoot: env.project, yes: true },
    { HOME: env.home, PATH: `${inside}${path.delimiter}${childPath}` },
    { sourceVersion: SOURCE_VERSION },
  );

  assert.strictEqual(fs.existsSync(marker), false, 'the project interpreter must not run');
  assert.strictEqual(outcome.result, 'UPDATED', JSON.stringify(outcome));
  const starts = ['--version ', 'plugin marketplace', 'plugin update'];
  assert.deepStrictEqual(
    fs.readFileSync(ran, 'utf8').trim().split('\n'),
    starts.map((args) => `${candidate}|${args}|${childPath}`),
  );
});

// A Grok Build that loads the copy of Claude Code at the version of the registry.
function installGrokOverClaude(env) {
  const source = [
    `#!${process.execPath}`,
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const command = process.argv.slice(2).join(' ');",
    "if (command === '--version') process.stdout.write('grok 2.0.25 (stub)\\n');",
    "if (command === 'plugin list --json') process.stdout.write('[]');",
    "if (command === 'inspect --json') {",
    `  const [{ version }] = JSON.parse(fs.readFileSync(${JSON.stringify(registryFile(env))}, 'utf8')).plugins['dhpk@dhpk'];`,
    `  const copy = path.join(${JSON.stringify(path.join(env.root, 'grok-copy'))}, version);`,
    "  fs.mkdirSync(path.join(copy, '.claude-plugin'), { recursive: true });",
    "  fs.writeFileSync(path.join(copy, '.claude-plugin', 'plugin.json'), JSON.stringify({ version, agents: [] }));",
    "  const plugin = { name: 'dhpk', scope: 'user', path: copy, enabled: true, trusted: true };",
    '  process.stdout.write(JSON.stringify({ plugins: [plugin], agents: [] }));',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(env.binDir, 'grok'), source, { mode: 0o755 });
}

test('update --all judges the Grok row after the Claude update of the same run', () => {
  for (const [label, flags] of [['update', []], ['reset', ['--reset']]]) {
    const env = setup(`grok-after-claude-${label}`);
    installClaude(env, [['dhpk@dhpk', 'user', OLD_VERSION]]);
    installGrokOverClaude(env);

    const result = runCli(['update', '--all', '--yes', ...flags, '--project-root', env.project, '--json'], env);

    const report = JSON.parse(result.stdout);
    const row = report.rows.find((item) => item.surface === 'grok');
    assert.deepStrictEqual(
      [row.result, row.reasonCode, row.oldVersion, row.newVersion],
      ['CURRENT', null, OLD_VERSION, SOURCE_VERSION],
      `${label}: ${result.stdout}`,
    );
    assert.deepStrictEqual(report.hostActions.filter((item) => item.surface === 'grok'), [], label);
  }
});

test('update --all blocks a Claude installation that a successful host command left behind', () => {
  const env = setup('claude-unchanged');
  installClaude(env, [['dhpk@dhpk', 'user', OLD_VERSION]], { noop: ['dhpk@dhpk:user'] });

  const report = updateAll(env, { mode: '--yes' });
  const row = claudeRowOf(report);

  assert.deepStrictEqual([row.result, row.reasonCode], ['BLOCKED', 'VERSION_NOT_REACHED'], JSON.stringify(row));
  assert.match(row.reason, /dhpk@dhpk \(user\)/);
  assert.strictEqual(report.mutation.performed, false);
});

test('update --all updates the remaining Claude installations after one fails', () => {
  const env = setup('claude-one-fails');
  staleThreeTargets(env, { fail: ['dhpk@dhpk:user'], noop: ['dhpk-stacks@dhpk:project'] });

  const report = updateAll(env, { mode: '--yes' });
  const row = claudeRowOf(report);

  assert.deepStrictEqual([row.result, row.reasonCode], ['BLOCKED', 'PLUGIN_UPDATE_FAILED'], JSON.stringify(row));
  assert.match(row.reason, /dhpk@dhpk \(user\): host refused/);
  assert.match(row.reason, /dhpk-stacks@dhpk \(project\)/);
  assert.doesNotMatch(row.reason, /dhpk@dhpk \(project\)/);
  assert.deepStrictEqual(claudeCalls(env).slice(1).map(([call]) => call), THREE_UPDATES);
  assert.strictEqual(report.mutation.performed, true);
});

test('update --all names the reason of a blocked row on stderr in text form', () => {
  const env = setup('claude-text-reason');
  installClaude(env, [['dhpk@dhpk', 'user', OLD_VERSION]], { fail: ['dhpk@dhpk:user'] });

  const result = runCli(['update', '--all', '--yes', '--project-root', env.project], env);

  assert.strictEqual(result.status, 2, result.stderr);
  assert.match(result.stderr, /^dhpk-install: PLUGIN_UPDATE_FAILED: .*dhpk@dhpk \(user\): host refused/m);
  assert.match(result.stdout, /^claude\t\S+\t\S+\tBLOCKED$/m);
});

test('update --all leaves current surfaces and their receipts untouched', () => {
  const env = setup('all-current');
  leftoverReceipt(env, '.codex');
  leftoverReceipt(env, '.cursor');
  installClaude(env, [['dhpk@dhpk', 'user', SOURCE_VERSION], ['dhpk-stacks@dhpk', 'project', SOURCE_VERSION]]);
  const receipts = () => ['.codex', '.cursor']
    .map((host) => fs.readFileSync(path.join(env.project, host, '.dhpk-installed.json')));
  const before = receipts();

  for (const mode of ['--dry-run', '--yes']) {
    const report = updateAll(env, { mode });
    const results = Object.fromEntries(report.rows.map((row) => [row.surface, row.result]));
    assert.deepStrictEqual([results.claude, results['codex-native'], results.cursor], ['CURRENT', 'RETIRED', 'RETIRED'], mode);
    assert.strictEqual(report.mutation.performed, false, mode);
  }
  assert.deepStrictEqual(receipts(), before);
  assert.deepStrictEqual(claudeCalls(env), []);
});

test('update --all does not downgrade a Claude installation newer than the source', () => {
  const env = setup('claude-newer');
  installClaude(env, [['dhpk@dhpk', 'user', '999.0.0']]);

  assert.strictEqual(claudeRowOf(updateAll(env, { mode: '--yes' })).result, 'CURRENT');
  assert.deepStrictEqual(claudeCalls(env), []);
});

test('update --all judges Claude updates by the host exit status when the source version is unknown', () => {
  const env = setup('claude-unknown-source');
  installClaude(env, [['dhpk@dhpk', 'user', OLD_VERSION]], { noop: ['dhpk@dhpk:user'] });

  const row = claudeRowOf(updateAll(env, { mode: '--yes', sourceVersion: null }));

  assert.strictEqual(row.result, 'UPDATED', JSON.stringify(row));
  assert.deepStrictEqual(claudeCalls(env).map(([call]) => call), [MARKETPLACE_CALL, updateCall('dhpk@dhpk', 'user')]);
});

test('update --all runs no Claude update on an invalid plugin registry', () => {
  const env = setup('claude-invalid-registry');
  installClaude(env, [['dhpk@dhpk', 'user', OLD_VERSION]]);
  leftoverReceipt(env);
  writeFile(registryFile(env), '{not-json\n');

  const report = updateAll(env, { mode: '--yes' });

  assert.strictEqual(claudeRowOf(report).result, 'BLOCKED', JSON.stringify(report.rows));
  assert.deepStrictEqual(claudeCalls(env), []);
});

test('update --all refreshes a current Claude installation whose loaded copy is stale', () => {
  const env = setup('claude-stale-folder');
  installClaude(env, [['dhpk@dhpk', 'user', SOURCE_VERSION]], { stale: ['dhpk@dhpk:user'] });

  assert.strictEqual(claudeRowOf(updateAll(env)).result, 'PLANNED');
  assert.deepStrictEqual(claudeCalls(env), []);

  const report = updateAll(env, { mode: '--yes' });

  assert.strictEqual(claudeRowOf(report).result, 'UPDATED', JSON.stringify(report.rows));
  assert.strictEqual(report.mutation.performed, true);
  assert.deepStrictEqual(claudeCalls(env).map(([call]) => call), [MARKETPLACE_CALL, updateCall('dhpk@dhpk', 'user')]);
});

test('update --all blocks a stale loaded copy that the host commands leave behind', () => {
  const env = setup('claude-kept-folder');
  installClaude(env, [['dhpk@dhpk', 'user', SOURCE_VERSION]], { stale: ['dhpk@dhpk:user'], keepFolder: true });

  const report = updateAll(env, { mode: '--yes' });
  const row = claudeRowOf(report);

  assert.deepStrictEqual([row.result, row.reasonCode], ['BLOCKED', 'VERSION_NOT_REACHED'], JSON.stringify(row));
  assert.match(row.reason, /dhpk@dhpk \(user\).*\/plugin marketplace update dhpk/);
  assert.strictEqual(report.mutation.performed, false);
  assert.strictEqual(report.exitCode, 2);
});

test('update --all reports a stale Claude installation it does not update as host-owned', () => {
  for (const [id, scope] of [['dhpk-lite@dhpk', 'user'], ['dhpk@dhpk', 'managed']]) {
    const env = setup(`claude-host-owned-${scope}`);
    installClaude(env, [[id, scope, OLD_VERSION]]);

    for (const mode of ['--dry-run', '--yes']) {
      const row = claudeRowOf(updateAll(env, { mode }));
      assert.strictEqual(row.result, 'HOST_OWNED', `${mode} ${JSON.stringify(row)}`);
      assert.ok(row.reason.includes(`${id} (${scope})`), row.reason);
    }
    assert.deepStrictEqual(claudeCalls(env), []);
  }
});

test('update --all --yes reports a missing claude CLI even when Claude is current', () => {
  const env = setup('claude-missing-cli');
  installClaude(env, [['dhpk@dhpk', 'user', SOURCE_VERSION]]);
  fs.rmSync(path.join(env.binDir, 'claude'));

  const row = claudeRowOf(updateAll(env, { mode: '--yes' }));

  assert.deepStrictEqual([row.result, row.reasonCode], ['UNAVAILABLE', 'CLI_NOT_FOUND'], JSON.stringify(row));
});

// --- cursor ---

// `dhpk-install update --all` on the Cursor surface.

function installCursorUser(env) {
  writeJson(path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk', '.cursor-plugin', 'plugin.json'), {
    name: 'dhpk',
    version: SOURCE_VERSION,
  });
}

function writeStaleCursorCache(env) {
  const stale = path.join(env.home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'stalehash');
  writeJson(path.join(stale, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: '0.0.1' });
  return stale;
}

test('update --all gives a leftover project sync receipt a RETIRED row on each Host', () => {
  const env = setup('leftover-rows');
  leftoverReceipt(env, '.codex');
  leftoverReceipt(env, '.cursor');

  for (const mode of ['--dry-run', '--yes']) {
    const report = updateAll(env, { mode });
    for (const surface of ['codex-native', 'cursor']) {
      const row = report.rows.find((item) => item.surface === surface);
      assert.deepStrictEqual([row?.result, row?.reasonCode], ['RETIRED', 'RETIRED_ROUTE'], `${mode} ${surface}`);
      assert.match(row.remediation[0].summary, /This release cannot uninstall it/);
    }
    assert.strictEqual(report.mutation.performed, false, mode);
  }
  assert.strictEqual(fs.readFileSync(path.join(env.project, '.codex', '.dhpk-installed.json'), 'utf8'), '{}\n');
});

test('update --all --yes keeps the stale Cursor cache host-owned', () => {
  const env = setup('cursor-update-all');
  installCursorUser(env);
  const stale = writeStaleCursorCache(env);

  const report = updateAll(env, { mode: '--yes' });
  const row = report.rows.find((item) => item.surface === 'cursor');

  assert.strictEqual(row.result, 'RETIRED', JSON.stringify(row));
  assert.ok(!report.skipped.includes('cursor'));
  assert.ok(fs.existsSync(stale), stale);
});

test('update --all prints the stale cache step and ignores the cache otherwise', () => {
  for (const userPackage of [true, false]) {
    const env = setup(`cursor-cache-only-${userPackage}`);
    if (userPackage) installCursorUser(env);
    const without = updateAll(env, { mode: '--yes' });
    writeStaleCursorCache(env);

    const report = updateAll(env, { mode: '--yes' });
    const row = report.rows.find((item) => item.surface === 'cursor');

    assert.strictEqual(report.exitCode, without.exitCode, JSON.stringify(report.rows));
    assert.deepStrictEqual(report.reasonCodes, without.reasonCodes);
    assert.match(cursorActions(report), /Plugins\/Marketplace UI/);
    assert.strictEqual(report.skipped.includes('cursor'), !userPackage);
    if (userPackage) assert.deepStrictEqual([row.result, row.reasonCode], ['RETIRED', 'RETIRED_ROUTE'], JSON.stringify(row));
    else assert.strictEqual(row, undefined);
  }
});

test('update --all accepts a home that holds only the retired dhpk package', () => {
  for (const mode of ['--dry-run', '--yes']) {
    const env = setup('cursor-retired-dhpk');
    writeJson(path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk', '.cursor-plugin', 'plugin.json'), {
      name: 'dhpk', version: '0.0.1',
    });

    const report = updateAll(env, { mode });
    const row = report.rows.find((item) => item.surface === 'cursor');

    assert.strictEqual(report.exitCode, 0, JSON.stringify(report.rows));
    assert.deepStrictEqual([row.result, row.reasonCode], ['RETIRED', 'RETIRED_ROUTE'], JSON.stringify(row));
    assert.ok(row.remediation.some((entry) => /#grok-build/.test(entry.summary)), JSON.stringify(row));
    assert.strictEqual(report.rows.find((item) => item.surface === 'agent-plugin'), undefined);
  }
});

// The retired user-level Cursor packages (ADR-0045).
function installStaleCursorPackages(env) {
  const local = path.join(env.home, '.cursor', 'plugins', 'local');
  writeJson(path.join(local, 'dhpk-cursor', '.cursor-plugin', 'plugin.json'), { name: 'dhpk-cursor', version: '0.0.1' });
  writeJson(path.join(local, 'dhpk-agent', 'plugin.json'), { name: 'dhpk-agent', version: '0.0.1' });
}

function cursorActions(report) {
  return report.hostActions.filter((item) => item.surface === 'cursor').map((item) => item.action).join('\n');
}

test('update --all retires a package-only surface and keeps the cache action', () => {
  const env = setup('cursor-packages');
  installStaleCursorPackages(env);

  const report = updateAll(env, { mode: '--yes' });
  const row = report.rows.find((item) => item.surface === 'cursor');

  assert.deepStrictEqual([row.result, row.reasonCode], ['RETIRED', 'RETIRED_ROUTE'], JSON.stringify(row));
  assert.match(row.remediation[0].summary, /dhpk-cursor.*dhpk-agent/);
  assert.strictEqual(cursorActions(report), '');
  assert.notStrictEqual(report.exitCode, 0);

  // A cache copy that matches a local package version is not CACHE_DRIFT.
  writeJson(path.join(env.home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'hash', '.claude-plugin', 'plugin.json'), {
    name: 'dhpk', version: '0.0.2',
  });
  const withCache = updateAll(env);
  assert.strictEqual(withCache.rows.find((item) => item.surface === 'cursor').result, 'RETIRED');
  assert.match(cursorActions(withCache), /Plugins\/Marketplace UI/);
});

run('dhpk-install-update-all');
