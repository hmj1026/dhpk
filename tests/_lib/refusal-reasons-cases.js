'use strict';

// Refusal reasons and recovery of one project sync surface. Each surface has its
// own test file to stay under the CI limit.

const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./tinytest');
const { setup, runLifecycle, runCli, updateAll } = require('./dhpk-install-update-fixtures');
const { snapshotTree } = require('./install-codex-skills-fixtures');

const actions = ['uninstall', 'install', 'update', 'update --migrate', 'update --reset'];
const ledger = '.agents/.dhpk-installed.json';
const skill = '.agents/skills/change-verdict/SKILL.md';
const remove = (file) => fs.rmSync(file, { recursive: true });
const states = {
  missing: (at) => remove(at(skill)),
  edited: (at) => fs.appendFileSync(at(skill), 'changed'),
  link(at) {
    const dir = path.dirname(at(skill));
    remove(dir);
    fs.symlinkSync('missing', dir, 'dir');
  },
  ledger: (at) => remove(at(ledger)),
  manifest(at) {
    remove(at(ledger));
    remove(at('.agents/skills/.dhpk-projection.json'));
  },
  agents: (at) => remove(at('.agents')),
  invalid: (at) => fs.writeFileSync(at(ledger), '{'),
  unreadable: (at) => fs.chmodSync(at(ledger), 0),
  foreign(at) {
    const dir = path.dirname(at(skill));
    remove(dir);
    fs.mkdirSync(dir);
    fs.writeFileSync(at(skill), 'foreign');
  },
};
// The reason code of each refusal. `null` means exit 0: codex-sync restores a removed `.agents`.
const expectedCodes = {
  missing: 'MANAGED_CONTENT_MISSING',
  edited: 'MANAGED_CONTENT_CHANGED',
  link: 'UNSAFE_PATH',
  ledger: 'SHARED_LEDGER_MISSING',
  manifest: 'SHARED_LEDGER_MISSING',
  agents: { 'codex-sync': null, cursor: 'SHARED_LEDGER_MISSING' },
  invalid: 'INVALID_RECEIPT',
  unreadable: 'INVALID_RECEIPT',
  foreign: 'MANAGED_CONTENT_CHANGED',
};
const statesWithoutLedger = ['ledger', 'manifest', 'agents'];

function expectedCode(surface, state, action) {
  if (action === 'uninstall' && statesWithoutLedger.includes(state)) return null;
  const code = expectedCodes[state];
  return typeof code === 'string' ? code : code[surface];
}

// snapshotTree reads each file, so an unreadable ledger is opened for the snapshot only.
function snapshotProject(env, state) {
  if (state !== 'unreadable') return snapshotTree(env.project);
  const file = path.join(env.project, ledger);
  fs.chmodSync(file, 0o644);
  const snapshot = snapshotTree(env.project);
  fs.chmodSync(file, 0);
  return snapshot;
}

function installedTemplate(surface) {
  const template = setup(surface);
  const result = runLifecycle(template, [surface, 'install', '--mode', 'copy', '--yes']);
  assert.strictEqual(result.exitCode, 0, `${surface} template install`);
  return template;
}

function recover(env, entry) {
  for (const dir of ['.agents/skills', '.cursor/skills']) {
    const source = path.join(env.project, dir);
    assert.strictEqual(entry.summary.includes(dir), fs.existsSync(source));
    if (fs.existsSync(source)) fs.renameSync(source, path.join(env.root, path.dirname(dir)));
  }
  assert.match(entry.command, /update --migrate --mode copy/);
  const result = runCli(entry.command.split(' ').slice(1), env);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(env.project, ledger)));
  const host = entry.command.includes('codex-sync') ? '.codex' : '.cursor';
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(env.project, host, '.dhpk-installed.json'))).mode, 'copy');
}

function assertAbsent(env, surface) {
  const status = runLifecycle(env, [surface, 'status', '--strict']);
  const row = status.surfaces[surface];
  assert.strictEqual(row.state, 'ABSENT');
  assert.strictEqual(status.exitCode, 0);
  return row;
}

function check(template, surface, state, action) {
  const env = setup('refusal');
  fs.cpSync(template.project, env.project, { recursive: true, verbatimSymlinks: true });
  states[state]((file) => path.join(env.project, file));
  const expected = expectedCode(surface, state, action);
  const before = expected && snapshotProject(env, state);
  const args = action === 'install' ? ['install', '--mode', 'copy'] : action.split(' ');
  const report = runLifecycle(env, [surface, ...args, '--yes']);
  const label = [surface, state, action, report.reasonCodes].join(' ');
  if (!expected) {
    assert.strictEqual(report.exitCode, 0, label);
    if (action === 'uninstall') assertAbsent(env, surface);
    return;
  }
  assert.strictEqual(report.exitCode, 2, label);
  assert.strictEqual(report.reasonCodes[0], expected, label);
  assert.ok(snapshotProject(env, state) === before, label);
  assert.ok(!report.restoreCommand && !report.rows?.[0]?.restoreCommand, label);
  assert.ok(report.remediation?.length, label);
  if (state === 'ledger' && action !== 'update') recover(env, report.remediation[0]);
}

function registerRefusalTests(surface) {
  const template = installedTemplate(surface);
  const host = surface === 'cursor' ? '.cursor' : '.codex';
  test(`${surface} uninstall refuses a linked host without a receipt`, () => {
    const env = setup('linked-host');
    fs.symlinkSync(env.home, path.join(env.project, host), 'dir');
    const result = runLifecycle(env, [surface, 'uninstall', '--yes']);
    assert.strictEqual(result.exitCode, 2);
    assert.deepStrictEqual(result.reasonCodes, ['INSTALL_FAILED']);
  });
  test(`${surface} project files alone give no project diagnostic`, () => {
    const env = setup('own');
    const rules = path.join(env.project, host, 'rules');
    fs.mkdirSync(rules, { recursive: true });
    fs.writeFileSync(path.join(rules, 'own.mdc'), 'own');
    const row = assertAbsent(env, surface);
    assert.deepStrictEqual(row.diagnostics.filter((item) => item.scope === 'project'), []);
  });
  if (process.getuid?.() !== 0) {
    test(`${surface} counts readable leftovers beside an unreadable directory`, () => {
      const env = setup('unreadable');
      const dir = path.join(env.project, host);
      fs.mkdirSync(path.join(dir, '.dhpk-backups'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'own'), 'own');
      const hidden = path.join(dir, 'hidden');
      fs.mkdirSync(hidden, { mode: 0 });
      try {
        const row = assertAbsent(env, surface);
        const notice = row.diagnostics.find(({ code }) => code === 'LEFTOVER_ENTRIES');
        assert.strictEqual(notice.message, `${host} holds 1 files or links that no dhpk install manages`);
      } finally {
        fs.chmodSync(hidden, 0o700);
      }
    });
  }
  test(`${surface} uninstall with only the other surface installed`, () => {
    const env = installedTemplate(surface === 'cursor' ? 'codex-sync' : 'cursor');
    const before = snapshotTree(env.project);
    const result = runLifecycle(env, [surface, 'uninstall', '--yes']);
    assert.strictEqual(result.exitCode, 0);
    assert.match(result.installer.stdout.join(' '), /nothing installed/i);
    assert.ok(snapshotTree(env.project) === before);
  });
  for (const state of ['receipt removed', 'agent replaced']) {
    test(`${surface} uninstall leaves status absent with ${state}`, () => {
      const env = setup('leftovers');
      fs.cpSync(template.project, env.project, { recursive: true, verbatimSymlinks: true });
      const dir = path.join(env.project, host);
      const agents = path.join(dir, 'agents');
      const name = fs.readdirSync(agents)[0];
      if (state === 'receipt removed') remove(path.join(dir, '.dhpk-installed.json'));
      else {
        remove(path.join(agents, name));
        fs.writeFileSync(path.join(agents, name), 'changed');
      }
      const result = runLifecycle(env, [surface, 'uninstall', '--yes']);
      assert.strictEqual(result.exitCode, 0);
      const row = assertAbsent(env, surface);
      if (state === 'agent replaced') {
        assert.ok(result.installer.stdout.join(' ').includes(name));
        const notices = row.diagnostics.filter(({ code }) => code === 'LEFTOVER_ENTRIES');
        assert.strictEqual(notices.length, 1);
        assert.strictEqual(notices[0].severity, 'notice');
        assert.strictEqual(notices[0].message, `${host} holds 1 files or links that no dhpk install manages`);
        const update = updateAll(env);
        assert.strictEqual(update.exitCode, 0);
        assert.ok(!update.rows.some((item) => item.surface === surface));
        remove(path.join(agents, name));
        assert.strictEqual(runLifecycle(env, [surface, 'uninstall', '--yes']).exitCode, 0);
        assert.ok(!fs.existsSync(path.join(dir, '.dhpk-installed.json')));
        const after = assertAbsent(env, surface);
        assert.ok(!after.diagnostics.some(({ code }) => code === 'LEFTOVER_ENTRIES'));
      }
    });
  }
  for (const kind of ['missing', 'link', 'file']) {
    test(`${surface} uninstall refuses a ${kind} project root`, () => {
      const env = setup('root');
      const project = path.join(env.root, kind);
      if (kind === 'link') fs.symlinkSync(env.project, project, 'dir');
      if (kind === 'file') fs.writeFileSync(project, 'file');
      const before = snapshotTree(env.root);
      const result = runLifecycle({ ...env, project }, [surface, 'uninstall', '--yes']);
      assert.strictEqual(result.exitCode, 2);
      assert.strictEqual(result.remediation.length, 1);
      assert.strictEqual(snapshotTree(env.root), before);
    });
  }
  test(`${surface} empty uninstall`, () => {
    const env = setup('empty');
    const before = snapshotTree(env.project);
    const result = runLifecycle(env, [surface, 'uninstall', '--yes']);
    assert.strictEqual(result.exitCode, 0);
    assert.match(result.installer.stdout.join(' '), /nothing installed/i);
    assert.strictEqual(snapshotTree(env.project), before);
  });
  test(`${surface} install over a foreign skill in an empty project`, () => {
    const env = setup('foreign');
    fs.mkdirSync(path.join(env.project, path.dirname(skill)), { recursive: true });
    fs.writeFileSync(path.join(env.project, skill), 'foreign');
    const before = snapshotTree(env.project);
    const result = runLifecycle(env, [surface, 'install', '--mode', 'copy', '--yes']);
    assert.strictEqual(result.exitCode, 2);
    assert.strictEqual(result.reasonCodes[0], 'GENERATED_PATH_COLLISION');
    assert.ok(result.remediation?.length);
    assert.strictEqual(snapshotTree(env.project), before);
  });
  test(`${surface} ledger recovery retains overlay`, () => {
    const env = setup('overlay');
    const install = runLifecycle(env, [surface, 'install', '--mode', 'copy', '--skill', 'merge-prep', '--yes']);
    assert.strictEqual(install.exitCode, 0);
    remove(path.join(env.project, ledger));
    const update = runLifecycle(env, [surface, 'update', '--migrate', '--mode', 'symlink', '--skill', 'code-simplify', '--yes']);
    assert.strictEqual(update.reasonCodes[0], 'SHARED_LEDGER_MISSING');
    assert.match(update.remediation[0].command, /--mode symlink --skill code-simplify --skill merge-prep /);
    const result = runLifecycle(env, [surface, 'update', '--reset', '--yes']);
    assert.strictEqual(result.reasonCodes[0], 'SHARED_LEDGER_MISSING');
    assert.ok(result.remediation[0].command.includes('--skill merge-prep'));
    recover(env, result.remediation[0]);
  });
  for (const state of Object.keys(states)) {
    for (const action of actions) {
      test(`${surface} ${state} ${action}`, () => check(template, surface, state, action));
    }
  }
}

module.exports = { registerRefusalTests };
