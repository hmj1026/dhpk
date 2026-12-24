#!/usr/bin/env node
'use strict';

// ADR-0045: the project sync of codex-sync and cursor, the custom AGY installer
// and the agent-plugin surface are retired. One table decides it, and every
// write, plan and reset ends with RETIRED_ROUTE.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, assert, run } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { setup, runCli, parseJson,writeFile, SOURCE_VERSION } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const { ungatedEnv } = require('./_lib/ungated-preload');
const { markHolderDead } = require('./_lib/adapter-journal-sweep');
const { SimulatedCrash } = require('../scripts/lib/projection-journal');
const { applyProjectSync } = require('../scripts/lib/install-adapters/project-sync');
const { parseRequest } = require('../scripts/lib/dhpk-install-lifecycle');
const { readEvidence } = require('../scripts/maintainer/native-route/evidence');
const { ROUTES, KEPT_ACTIONS, RETIRED_PACKAGES, retiredRoute } = require('../scripts/lib/retired-install-routes');

const ROOT = path.join(__dirname, '..');
const SURFACES = ['codex-sync', 'cursor'];
const PACKAGE_SURFACES = ['agy-plugin', 'agent-plugin'];
const TABLE_ROWS = () => [...Object.values(ROUTES), ...Object.values(RETIRED_PACKAGES)];
const OPERATIONS = require('../manifests/distribution-inventory.json').installation_contract.operations;
const GUIDE = fs.readFileSync(path.join(ROOT, 'docs', 'platform-installation.md'), 'utf8');
const EVIDENCE = path.join('manifests', 'native-route-evidence.json');

function evidenceProblems(root) {
  const { hosts } = readEvidence(root);
  return [...new Set(TABLE_ROWS().map(({ host }) => host))]
    .filter((host) => hosts[host]?.result !== 'PASS')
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
  assert.deepStrictEqual(Object.keys(ROUTES), [...SURFACES, ...PACKAGE_SURFACES]);
  assert.deepStrictEqual([...KEPT_ACTIONS], ['uninstall', 'status', 'recover']);
  assert.deepStrictEqual(Object.values(ROUTES).map((route) => [...route.keptActions]),
    [[...KEPT_ACTIONS], [...KEPT_ACTIONS], ['uninstall', 'rollback', 'status'], ['status']]);
  assert.deepStrictEqual(Object.values(ROUTES).map((route) => route.host), ['codex', 'cursor', 'agy', 'cursor']);
  assert.deepStrictEqual(Object.entries(RETIRED_PACKAGES).map(([name, row]) => [name, row.host]),
    [['dhpk-agent', 'cursor'], ['dhpk-cursor', 'cursor']]);
  assert.ok([ROUTES, KEPT_ACTIONS, RETIRED_PACKAGES].every(Object.isFrozen));
});

test('the AGY and Agent Plugin rows refuse every action but their kept ones', () => {
  for (const surface of PACKAGE_SURFACES) {
    for (const action of ['plan', 'verify', 'install', 'update', 'migrate']) {
      const refusal = retiredRoute(surface, action);
      assert.strictEqual(refusal.reasonCode, 'RETIRED_ROUTE', `${surface} ${action}`);
      assert.doesNotMatch(refusal.message, /project sync/);
    }
    for (const action of ROUTES[surface].keptActions) assert.strictEqual(retiredRoute(surface, action), null, action);
  }
  assert.deepStrictEqual(retiredRoute('agy-plugin', 'install').steps.map((step) => step.command),
    [`agy plugin install ${path.join(ROOT, 'dist', 'plugin')}`]);
  assert.deepStrictEqual(retiredRoute('agent-plugin', 'install').steps, retiredRoute('cursor', 'install').steps);
});

test('every action but a kept one is refused with the native steps of the Host', () => {
  for (const surface of SURFACES) {
    for (const action of new Set([...OPERATIONS, 'plan', 'verify', 'migrate'])) {
      const refusal = retiredRoute(surface, action);
      if (KEPT_ACTIONS.includes(action)) {
        assert.strictEqual(refusal, null, `${surface} ${action}`);
        continue;
      }
      assert.strictEqual(refusal.reasonCode, 'RETIRED_ROUTE', `${surface} ${action}`);
      assert.match(refusal.message, surface === 'cursor' ? /Cursor/ : /Codex/);
      assert.ok(refusal.steps.some((step) => step.command), `${surface} ${action}`);
    }
  }
});

test('the Codex and Cursor steps are the native ones', () => {
  const commands = (surface) => retiredRoute(surface, 'install').steps.map((step) => step.command);
  assert.deepStrictEqual(commands('codex-sync'),
    ['codex plugin marketplace add hmj1026/dhpk', 'codex plugin add dhpk@dhpk', null]);
  assert.match(retiredRoute('codex-sync', 'install').steps[2].summary, /new Codex session.*\$dhpk-setup/);
  const [cursor] = commands('cursor');
  assert.ok(cursor.startsWith('mkdir -p ~/.cursor/plugins/local && cp -R '), cursor);
  assert.ok(cursor.includes(path.join(ROOT, 'dist', 'plugin')), cursor);
});

test('a surface outside the table is not retired', () => {
  for (const surface of ['claude', 'codex-native', 'dhpk-agent', 'toString', null]) {
    assert.strictEqual(retiredRoute(surface, 'install'), null, String(surface));
  }
});

test('every Host of the table has a PASS record, and the check names a Host without one', () => {
  assert.deepStrictEqual(evidenceProblems(ROOT), []);
  for (const { host } of TABLE_ROWS()) {
    const failed = evidenceCopy((evidence) => { evidence.hosts[host].result = 'FAIL'; });
    const absent = evidenceCopy((evidence) => { delete evidence.hosts[host]; });
    for (const root of [failed, absent]) {
      assert.deepStrictEqual(evidenceProblems(root), [`${host}: no PASS record of the native route`]);
    }
  }
  assert.strictEqual(evidenceProblems(makeTempDir('dhpk-no-evidence-')).length, 3);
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

const HOOKS = { 'codex-sync': 'install-codex-skills.sh', cursor: 'install-cursor-harness.sh' };
const HOST_DIRS = { 'codex-sync': '.codex', cursor: '.cursor' };
const RETIRED_COMMANDS = [
  ['plan'], ['verify'], ['install'], ['update'], ['install', '--dry-run'], ['update', '--migrate'],
  ['update', '--reset'], ['update', '--reset', '--yes'], ['install', '--source', '/nonexistent'],
];

// A temporary directory that cannot exist: a project copy would fail.
const noCopy = (env) => ({ ...env, extraEnv: { TMPDIR: path.join(env.root, 'absent', 'tmp') } });
const snapshot = (env) => `${snapshotTree(env.project)}\n${snapshotTree(env.home)}`;

function assertRefused(result, label) {
  assert.strictEqual(result.status, 2, `${label}\n${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}${result.stderr}`, /RETIRED_ROUTE/, label);
}

test('dhpk-install refuses each write and plan of a row before any copy or write', () => {
  for (const surface of SURFACES) {
    const env = setup('retired-cli');
    const before = snapshot(env);
    for (const [action, ...flags] of RETIRED_COMMANDS) {
      const label = `${surface} ${action} ${flags.join(' ')}`;
      const result = runCli([surface, action, ...flags, '--project-root', env.project, '--json'], noCopy(env));
      assertRefused(result, label);
      const report = parseJson(result, label);
      assert.strictEqual(report.lifecycle.verdict, 'BLOCKED', label);
      assert.strictEqual(report.verdict, 'BLOCKED', label);
      assert.deepStrictEqual(report.reasonCodes, ['RETIRED_ROUTE'], label);
      assert.deepStrictEqual(report.remediation.map((entry) => entry.command),
        retiredRoute(surface, action).steps.map((step) => step.command), label);
    }
    assert.strictEqual(snapshot(env), before, surface);
  }
});

test('the refusal names the uninstall first when the project has an install', () => {
  for (const surface of SURFACES) {
    const env = setup('retired-uninstall');
    writeFile(path.join(env.project, HOST_DIRS[surface], '.dhpk-installed.json'), '{}\n');
    const before = snapshot(env);
    const result = runCli([surface, 'update', '--project-root', env.project], noCopy(env));
    assertRefused(result, surface);
    const uninstall = `dhpk-install ${surface} uninstall --project-root ${env.project}`;
    const at = result.stdout.indexOf(uninstall);
    assert.ok(at > 0 && at < result.stdout.indexOf(surface === 'cursor' ? 'cp -R' : 'codex plugin add'), result.stdout);
    assert.strictEqual(snapshot(env), before, surface);
  }
});

test('the Cursor refusal replaces a native package that is already there', () => {
  const env = setup('retired-native-present');
  const commands = () => {
    const result = runCli(['cursor', 'install', '--project-root', env.project, '--json'], env);
    return parseJson(result, 'cursor install').remediation.map((entry) => entry.command);
  };
  assert.match(commands().join('\n'), /^mkdir -p ~\/\.cursor\/plugins\/local && cp -R /);
  fs.mkdirSync(path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk'), { recursive: true });
  const replace = /^rm -rf ~\/\.cursor\/plugins\/local\/dhpk && cp -R /;
  assert.match(commands().join('\n'), replace);
  assert.match(runShell(env, 'cursor', []).stderr, /rm -rf ~\/\.cursor\/plugins\/local\/dhpk && cp -R /);

  // The package rows print the same form: `cp -R` onto the directory would nest.
  fs.mkdirSync(path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk-agent'));
  const printed = (args) => parseJson(runCli([...args, '--project-root', env.project, '--json'], env), args.join(' '));
  const reports = [
    printed(['agent-plugin', 'install', '--scope', 'user']),
    printed(['agent-plugin', 'status', '--offline']).surfaces['agent-plugin'],
    printed(['cursor', 'status', '--offline']).surfaces.cursor,
  ];
  for (const report of reports) {
    const native = report.remediation.map((entry) => entry.command).filter((command) => /cp -R/.test(command || ''));
    assert.strictEqual(native.length, 1, JSON.stringify(report.remediation));
    assert.match(native[0], replace);
  }
});

test('a usage error still ends with exit status 64', () => {
  for (const surface of SURFACES) {
    const env = setup('retired-usage');
    for (const args of [[surface, 'repair'], [surface, 'install', '--unknown']]) {
      assert.strictEqual(runCli(args, env).status, 64, args.join(' '));
    }
  }
});

test('the help of a row lists the kept actions and the native route only', () => {
  for (const surface of SURFACES) {
    const env = setup('retired-help');
    for (const args of [[surface, '--help'], [surface, 'install', '--help']]) {
      const { status, stdout } = runCli(args, env);
      assert.strictEqual(status, 0);
      assert.match(stdout, /actions: uninstall \| status \| recover\n/);
      assert.match(stdout, surface === 'cursor' ? /native route of Cursor:/ : /native route of Codex:/);
      assert.match(stdout, surface === 'cursor' ? /cp -R/ : /codex plugin add dhpk@dhpk/);
      assert.doesNotMatch(stdout, /\b(install|update|plan) \||--migrate|--reset|--skill/);
    }
  }
});

function runShell(env, surface, args) {
  return spawnSync('bash', [path.join(ROOT, 'scripts', 'hooks', HOOKS[surface]), ...args], {
    cwd: env.project,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env, HOME: env.home, CODEX_HOME: env.codexHome, PATH: NODE_BASH_ONLY_PATH,
      XDG_STATE_HOME: env.xdgState, DHPK_NO_INSTALL_HISTORY: '1',
    },
  });
}

test('both shell entries refuse every form but --uninstall and --recover', () => {
  const forms = [[], ['--copy'], ['--update'], ['--migrate'], ['--plan'], ['--adopt', 'a@b@c'], ['--force']];
  for (const surface of SURFACES) {
    const env = setup('retired-shell');
    const before = snapshot(env);
    for (const form of forms) {
      const result = runShell(env, surface, form);
      assertRefused(result, `${surface} ${form.join(' ')}`);
      assert.match(result.stderr, surface === 'cursor' ? /cp -R/ : /codex plugin add dhpk@dhpk/);
      assert.strictEqual(result.stdout, '', form.join(' '));
    }
    const planned = runShell(env, surface, ['--plan', '--json']);
    assertRefused(planned, surface);
    const envelope = JSON.parse(planned.stdout);
    assert.deepStrictEqual([envelope.verdict, envelope.reasonCode], ['BLOCKED', 'RETIRED_ROUTE']);
    assert.strictEqual(snapshot(env), before, surface);
    for (const form of [['--uninstall'], ['--recover']]) {
      const result = runShell(env, surface, form);
      assert.doesNotMatch(`${result.stdout}${result.stderr}`, /RETIRED_ROUTE/, form[0]);
      assert.strictEqual(result.status, 0, `${surface} ${form[0]}\n${result.stderr}`);
    }
  }
});

test('the Codex adapter of the setup skill passes the refusal on as RETIRED_ROUTE', () => {
  const env = setup('retired-adapter');
  const artifact = path.join(env.root, 'artifact');
  fs.mkdirSync(path.join(artifact, 'codex'), { recursive: true });
  const adapter = path.join(ROOT, 'skills', 'harness-setup', 'scripts', 'install-codex-project.sh');
  const invoke = (args) => spawnSync('bash', [adapter, ...args], {
    cwd: env.project,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env, HOME: env.home, CODEX_HOME: env.codexHome, PATH: `${NODE_BASH_ONLY_PATH}:/usr/bin:/bin`,
      XDG_STATE_HOME: env.xdgState, DHPK_NO_INSTALL_HISTORY: '1',
    },
  });
  const refused = invoke(['--source-artifact', artifact, '--update']);
  assertRefused(refused, 'adapter');
  const outcome = JSON.parse(refused.stdout.trim().split('\n').pop());
  assert.deepStrictEqual([outcome.status, outcome.code], ['BLOCKED', 'RETIRED_ROUTE']);
  const usage = invoke(['--source-artifact']);
  assert.strictEqual(usage.status, 64);
  assert.match(usage.stderr, /--uninstall\|--recover/);
  assert.doesNotMatch(usage.stderr, /--copy|--update|--migrate|--plan|--skill|--adopt/);
});

// One install per surface, copied into each state: an install is the slow part.
const templates = new Map();
function installed(env, surface) {
  if (!templates.has(surface)) {
    const template = setup('retired-template');
    const result = spawnSync(process.execPath, [
      path.join(ROOT, 'scripts', 'dhpk-install.js'), surface, 'install', '--mode', 'copy', '--yes', '--project-root', template.project,
    ], {
      encoding: 'utf8',
      timeout: 60000,
      env: ungatedEnv({
        ...process.env, HOME: template.home, CODEX_HOME: template.codexHome, PATH: NODE_BASH_ONLY_PATH,
        XDG_STATE_HOME: template.xdgState, DHPK_NO_INSTALL_HISTORY: '1',
      }),
    });
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    templates.set(surface, template.project);
  }
  fs.cpSync(templates.get(surface), env.project, { recursive: true, verbatimSymlinks: true });
}

const receiptFile = (env, surface) => path.join(env.project, HOST_DIRS[surface], '.dhpk-installed.json');

const STATES = {
  current: installed,
  noAlgorithm(env, surface) {
    installed(env, surface);
    const receipt = JSON.parse(fs.readFileSync(receiptFile(env, surface), 'utf8'));
    delete receipt.fingerprint_algorithm;
    fs.writeFileSync(receiptFile(env, surface), JSON.stringify(receipt));
  },
  interrupted(env, surface) {
    assert.throws(() => applyProjectSync({
      host: ROUTES[surface].host,pluginRoot: ROOT, projectRoot: env.project, mode: 'copy', modeExplicit: true,
      baseEnv: { ...process.env, HOME: env.home, CODEX_HOME: env.codexHome, PATH: '', DHPK_NO_INSTALL_HISTORY: '1' },
    }, { afterStep: (step) => { if (step === 30) throw new SimulatedCrash(step); }, rethrow: () => true }), SimulatedCrash);
    markHolderDead(env.project);
  },
  unreadable(env, surface) {
    installed(env, surface);
    fs.writeFileSync(receiptFile(env, surface), '{');
  },
  arrayReceipt(env, surface) {
    installed(env, surface);
    fs.writeFileSync(receiptFile(env, surface), '[]');
  },
  unreadableLedger(env, surface) {
    installed(env, surface);
    fs.writeFileSync(path.join(env.project, '.agents', '.dhpk-installed.json'), '{');
  },
  hostLink(env, surface) {
    fs.mkdirSync(path.join(env.root, 'elsewhere'));
    fs.symlinkSync(path.join(env.root, 'elsewhere'), path.join(env.project, HOST_DIRS[surface]));
  },
  absent() {},
};

const WRITE_HINTS = /install-(codex-skills|cursor-harness)(\.sh)? --|Then install again|--transition|install or update|through 0\.69/;

// Every printed dhpk-install command must parse and must not be refused.
function assertNoRetiredCommand(output, label) {
  assert.doesNotMatch(output, WRITE_HINTS, label);
  for (const [command] of output.matchAll(/dhpk-install (?:[a-z-]+ [a-z]+|--recover)[^\n`"\\)]*/g)) {
    const argv = command.replace(/[.,;:]\s.*$/, '').trim().split(' ').slice(1);
    let request;
    assert.doesNotThrow(() => { request = parseRequest(argv); }, `${label}: ${command}`);
    assert.strictEqual(retiredRoute(request.surface, request.action), null, `${label}: ${command}`);
    assert.ok(!(request.reset && ROUTES[request.surface]), `${label}: ${command}`);
  }
}

// The kept actions run through the CLI in a child process. This process loaded
// the ungated preload for its builders, so nothing in it may answer for an entry.
function keptRun(env, args, label) {
  const result = runCli([...args, '--project-root', env.project, '--json'], env);
  const report = parseJson(result, label);
  const output = JSON.stringify(report, null, 2);
  assert.doesNotMatch(output, /"code": "(SURFACE_STALE|COLLISION|UNKNOWN_RECEIPT_PROFILE|UNMET_SKILL_DEPENDENCY)"/, label);
  assertNoRetiredCommand(`${output}\n${result.stderr}`, `${label} ${args.join(' ')}`);
  return { report, output, status: result.status };
}

for (const surface of SURFACES) {
  for (const [state, prepare] of Object.entries(STATES)) {
    test(`${surface} ${state}: status, uninstall and recover stay usable`, () => {
      const env = setup('retired-state');
      prepare(env, surface);
      const before = snapshotTree(env.project);
      const status = keptRun(env, [surface, 'status', '--offline'], state);
      assert.strictEqual(snapshotTree(env.project), before, 'status writes nothing');
      const report = status.report.surfaces[surface];
      const codes = report.diagnostics.map((item) => item.code);
      // Uninstall accepts an unreadable Host receipt, so status says the same.
      if (['current', 'noAlgorithm', 'unreadable'].includes(state)) {
        assert.strictEqual(status.status, 0, status.output);
        assert.strictEqual(report.state, 'STALE', status.output);
        assert.deepStrictEqual(report.diagnostics.filter((item) => item.severity === 'drift').map((item) => item.code),
          ['RETIRED_ROUTE']);
        assert.strictEqual(report.remediation[0].command, `dhpk-install ${surface} uninstall --project-root ${env.project}`);
      }
      if (state === 'absent') assert.strictEqual(report.state, 'ABSENT', status.output);
      if (state === 'unreadableLedger') assert.ok(codes.includes('INVALID_RECEIPT'), codes.join());
      if (['interrupted', 'arrayReceipt', 'unreadableLedger', 'hostLink'].includes(state)) {
        assert.strictEqual(report.state, 'BLOCKED', status.output);
        assert.ok(!codes.includes('RETIRED_ROUTE'), codes.join());
      }
      const uninstalled = keptRun(env, [surface, 'uninstall'], state);
      if (state === 'current' || state === 'noAlgorithm' || state === 'absent') {
        assert.strictEqual(uninstalled.status, 0, uninstalled.output);
      }
      keptRun(env, ['--recover'], state);
      const after = keptRun(env, [surface, 'status', '--offline'], state);
      if (state === 'noAlgorithm') assert.match(after.output, /clear [^\n]+ by hand before you use the native route/);
    });
  }
}

test('update --all updates the other surface and leaves each old project sync in place', () => {
  const env = setup('retired-update-all');
  SURFACES.forEach((surface) => installed(env, surface));
  const before = snapshotTree(env.project);
  for (const [flags, status] of [[['--dry-run'], 0], [['--yes'], 1], [['--reset', '--yes'], 1]]) {
    const result = runCli(['update', '--all', ...flags, '--project-root', env.project, '--json'], env);
    const report = parseJson(result, flags.join(' '));
    assert.strictEqual(result.status, status, `${flags.join(' ')}\n${result.stdout}`);
    for (const surface of SURFACES) {
      const row = report.rows.find((item) => item.surface === surface);
      assert.deepStrictEqual([row.result, row.reasonCode], ['RETIRED', 'RETIRED_ROUTE'], flags.join(' '));
      assert.strictEqual(row.remediation[0].command, `dhpk-install ${surface} uninstall --project-root ${env.project}`);
    }
    assert.strictEqual(snapshotTree(env.project), before, flags.join(' '));
    const text = runCli(['update', '--all', ...flags, '--project-root', env.project], env);
    assert.match(text.stdout, /dhpk-install codex-sync uninstall/, flags.join(' '));
    assert.match(text.stdout, /codex plugin add dhpk@dhpk/, flags.join(' '));
    assertNoRetiredCommand(text.stdout, flags.join(' '));
  }
});

test('update --all updates a Claude plugin beside the retired project syncs', () => {
  const env = setup('retired-update-claude');
  SURFACES.forEach((surface) => installed(env, surface));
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
    assert.deepStrictEqual(['claude', ...SURFACES].map(resultOf), [claude, 'RETIRED', 'RETIRED'], JSON.stringify(rows));
  }
});

test('status reports the native Cursor package and its replacement step', () => {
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
  assert.ok(drifted.remediation.some((entry) => /^rm -rf ~\/\.cursor\/plugins\/local\/dhpk && cp -R /.test(entry.command)),
    JSON.stringify(drifted.remediation));
});

run('retired-install-routes');
