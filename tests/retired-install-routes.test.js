#!/usr/bin/env node
'use strict';

// ADR-0045: the project sync of codex-sync and cursor is retired. One table
// decides it, and every write, plan and reset ends with RETIRED_ROUTE.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, assert, run } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { setup, runCli, parseJson, writeFile } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const { readEvidence } = require('../scripts/maintainer/native-route/evidence');
const { ROUTES, KEPT_ACTIONS, retiredRoute } = require('../scripts/lib/retired-install-routes');

const ROOT = path.join(__dirname, '..');
const SURFACES = ['codex-sync', 'cursor'];
const OPERATIONS = require('../manifests/distribution-inventory.json').installation_contract.operations;
const GUIDE = fs.readFileSync(path.join(ROOT, 'docs', 'platform-installation.md'), 'utf8');
const EVIDENCE = path.join('manifests', 'native-route-evidence.json');

function evidenceProblems(root) {
  const { hosts } = readEvidence(root);
  return Object.values(ROUTES)
    .filter(({ host }) => hosts[host]?.result !== 'PASS')
    .map(({ host }) => `${host}: no PASS record of the native route`);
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

test('the table holds the two project sync surfaces and three kept actions', () => {
  assert.deepStrictEqual(Object.keys(ROUTES), SURFACES);
  assert.deepStrictEqual([...KEPT_ACTIONS], ['uninstall', 'status', 'recover']);
  assert.ok(Object.isFrozen(ROUTES) && Object.isFrozen(KEPT_ACTIONS));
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
  for (const surface of ['claude', 'codex-native', 'agent-plugin', 'agy-plugin', 'toString', null]) {
    assert.strictEqual(retiredRoute(surface, 'install'), null, String(surface));
  }
});

test('every Host of the table has a PASS record, and the check names a Host without one', () => {
  assert.deepStrictEqual(evidenceProblems(ROOT), []);
  for (const { host } of Object.values(ROUTES)) {
    const failed = evidenceCopy((evidence) => { evidence.hosts[host].result = 'FAIL'; });
    const absent = evidenceCopy((evidence) => { delete evidence.hosts[host]; });
    for (const root of [failed, absent]) {
      assert.deepStrictEqual(evidenceProblems(root), [`${host}: no PASS record of the native route`]);
    }
  }
  assert.strictEqual(evidenceProblems(makeTempDir('dhpk-no-evidence-')).length, SURFACES.length);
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

run('retired-install-routes');
