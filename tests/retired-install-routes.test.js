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
const { setup, runCli, runLifecycle, parseJson, writeFile, SOURCE_VERSION } = require('./_lib/dhpk-install-update-fixtures');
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
const AGY_CLI = path.join(ROOT, 'scripts', 'ci', 'install-agy-plugin.js');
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

function runAgy(env, args, extra = {}) {
  return spawnSync(process.execPath, [AGY_CLI, ...args], {
    cwd: env.project, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HOME: env.home, XDG_STATE_HOME: env.xdgState, PATH: NODE_BASH_ONLY_PATH, ...extra },
  });
}

const PACKAGE_COMMANDS = [['plan'], ['verify'], ['install'], ['update'], ['update', '--reset'], ['update', '--reset', '--yes']];

// `agent-plugin` has no default scope.
const scopeFlags = (surface) => (surface === 'agent-plugin' ? ['--scope', 'user'] : []);

test('dhpk-install refuses each write and plan of the AGY and Agent Plugin surfaces', () => {
  for (const surface of PACKAGE_SURFACES) {
    const env = setup('retired-package-cli');
    const before = snapshot(env);
    for (const [action, ...flags] of PACKAGE_COMMANDS) {
      const label = `${surface} ${action} ${flags.join(' ')}`;
      const result = runCli([surface, action, ...flags, ...scopeFlags(surface), '--project-root', env.project, '--json'], noCopy(env));
      assertRefused(result, label);
      const report = parseJson(result, label);
      assert.deepStrictEqual([report.verdict, report.reasonCodes], ['BLOCKED', ['RETIRED_ROUTE']], label);
      assert.deepStrictEqual(report.remediation.map((entry) => entry.command),
        retiredRoute(surface, action).steps.map((step) => step.command), label);
    }
    assert.strictEqual(snapshot(env), before, surface);
    assert.ok(!fs.existsSync(path.join(env.home, '.gemini')), 'nothing is installed');
  }
});

test('the help of the AGY and Agent Plugin surfaces lists status and the native route only', () => {
  for (const surface of PACKAGE_SURFACES) {
    const env = setup('retired-package-help');
    const { status, stdout } = runCli([surface, '--help'], env);
    assert.strictEqual(status, 0);
    assert.match(stdout, /^actions: status$/m);
    assert.match(stdout, surface === 'agy-plugin' ? /native route of Antigravity CLI[\s\S]*agy plugin install / : /native route of Cursor[\s\S]*cp -R/);
    assert.doesNotMatch(stdout, /\b(plan|install|update) \||--reset|uninstall|project sync/);
  }
});

test('uninstall of both surfaces stays NOT_IMPLEMENTED, and AGY names the installer command', () => {
  for (const surface of PACKAGE_SURFACES) {
    const env = setup('retired-package-uninstall');
    const result = runCli([surface, 'uninstall', ...scopeFlags(surface), '--project-root', env.project, '--json'], env);
    assert.strictEqual(result.status, 2, result.stdout);
    const report = parseJson(result, surface);
    assert.deepStrictEqual(report.diagnostics.map((item) => item.code), ['NOT_IMPLEMENTED']);
    if (surface !== 'agy-plugin') continue;
    const [entry] = report.remediation;
    assert.ok(entry.command.endsWith(`uninstall --target ${path.join(env.home, '.gemini/config/plugins/dhpk')}`), entry.command);
    assert.match(entry.command, /scripts\/ci\/install-agy-plugin\.js/);
  }
});

const historyRecords =(env) => fs.readFileSync(path.join(env.xdgState, 'dhpk', 'install-history.jsonl'), 'utf8')
  .trim().split('\n').map((line) => JSON.parse(line));

test('the AGY installer refuses plan, install, update and migrate before it reads the source', () => {
  const env = setup('retired-agy-cli');
  const before = snapshot(env);
  const native = retiredRoute('agy-plugin', 'install').steps[0].command;
  for (const action of ['plan', 'install', 'update', 'migrate']) {
    const result = runAgy(env, [action, '--source', path.join(env.root, 'no-source'), '--json']);
    assertRefused(result, action);
    const report = parseJson(result, action);
    assert.deepStrictEqual([report.status, report.reasonCode, report.verdict], ['BLOCKED', 'RETIRED_ROUTE', 'BLOCKED']);
    assert.deepStrictEqual(report.remediation.map((entry) => entry.command), [native], action);
    assert.ok(Array.isArray(report.blockers) && Array.isArray(report.affectedPaths), action);
    const record = historyRecords(env).at(-1);
    assert.deepStrictEqual([record.action, record.exitCode, record.verdict, record.reasonCodes],
      [action, 2, 'BLOCKED', ['RETIRED_ROUTE']]);
    const text = runAgy(env, [action], { DHPK_NO_INSTALL_HISTORY: '1' });
    assertRefused(text, action);
    assert.ok(text.stderr.includes(native), text.stderr);
  }
  assert.strictEqual(snapshot(env), before, 'nothing is written to the project or the home');
});

test('the AGY installer keeps status, uninstall, rollback and its usage errors', () => {
  const env = setup('retired-agy-kept');
  for (const action of ['status', 'uninstall', 'rollback']) {
    const result = runAgy(env, [action, '--json']);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /RETIRED_ROUTE/, action);
  }
  for (const args of [['repair'], ['install', '--unknown']]) assert.strictEqual(runAgy(env, args).status, 64, args.join(' '));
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

function markInstalled(env, surface) {
  writeFile(path.join(env.project, HOST_DIRS[surface], '.dhpk-installed.json'), '{}\n');
}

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
    markInstalled(env, surface);
    const before = snapshot(env);
    const result = runCli([surface, 'update', '--project-root', env.project], noCopy(env));
    assertRefused(result, surface);
    const uninstall = `dhpk-install ${surface} uninstall --project-root ${env.project}`;
    const at = result.stdout.indexOf(uninstall);
    assert.ok(at > 0 && at < result.stdout.indexOf(surface === 'cursor' ? 'cp -R' : 'codex plugin add'), result.stdout);
    assert.strictEqual(snapshot(env), before, surface);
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

const HOSTS = { 'codex-sync': 'codex', cursor: 'cursor' };

function install(env, surface) {
  const result = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'dhpk-install.js'), surface, 'install', '--mode', 'copy', '--yes', '--project-root', env.project,
  ], {
    encoding: 'utf8',
    timeout: 60000,
    env: ungatedEnv({
      ...process.env, HOME: env.home, CODEX_HOME: env.codexHome, PATH: NODE_BASH_ONLY_PATH,
      XDG_STATE_HOME: env.xdgState, DHPK_NO_INSTALL_HISTORY: '1',
    }),
  });
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

// One install per surface, copied into each state: an install is the slow part.
const templates = new Map();
function installed(env, surface) {
  if (!templates.has(surface)) {
    const template = setup('retired-template');
    install(template, surface);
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
      host: HOSTS[surface], pluginRoot: ROOT, projectRoot: env.project, mode: 'copy', modeExplicit: true,
      baseEnv: { ...process.env, HOME: env.home, CODEX_HOME: env.codexHome, PATH: '', DHPK_NO_INSTALL_HISTORY: '1' },
    }, { afterStep: (step) => { if (step === 30) throw new SimulatedCrash(step); }, rethrow: () => true }), SimulatedCrash);
    markHolderDead(env.project);
  },
  unreadable(env, surface) {
    installed(env, surface);
    fs.writeFileSync(receiptFile(env, surface), '{');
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

const WRITE_HINTS = /install-(codex-skills|cursor-harness)(\.sh)? --|Then install again|--transition/;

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

// The kept actions run in process: the entry contracts are covered above.
function keptRun(env, args, label) {
  const report = runLifecycle(env, args);
  const output = JSON.stringify(report, null, 2);
  assert.doesNotMatch(output, /"code": "(SURFACE_STALE|COLLISION|UNKNOWN_RECEIPT_PROFILE|UNMET_SKILL_DEPENDENCY)"/, label);
  assertNoRetiredCommand([output, ...(report.installer?.stderr || [])].join('\n'), `${label} ${args.join(' ')}`);
  return { report, output, status: report.exitCode ?? 0 };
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
      if (['interrupted', 'unreadableLedger', 'hostLink'].includes(state)) {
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
