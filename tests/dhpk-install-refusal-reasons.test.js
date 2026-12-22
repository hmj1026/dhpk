'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { setup, runLifecycle, runCli } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');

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
    fs.mkdirSync(path.dirname(at(skill)), { recursive: true });
    fs.writeFileSync(at(skill), 'foreign');
  },
};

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

function check(template, surface, state, action) {
  const env = setup('refusal');
  if (state !== 'foreign') fs.cpSync(template.project, env.project, { recursive: true, verbatimSymlinks: true });
  states[state]((file) => path.join(env.project, file));
  const expected = {
    missing: 'MANAGED_CONTENT_MISSING',
    edited: 'MANAGED_CONTENT_CHANGED',
    ledger: 'SHARED_LEDGER_MISSING',
    invalid: 'INVALID_RECEIPT',
    link: 'UNSAFE_PATH',
  }[state];
  const before = expected && snapshotTree(env.project);
  const args = action === 'install' ? ['install', '--mode', 'copy'] : action.split(' ');
  const report = runLifecycle(env, [surface, ...args, '--yes']);
  const label = [surface, state, action, report.reasonCodes].join(' ');
  if (expected && !(state === 'ledger' && action === 'uninstall')) {
    assert.strictEqual(report.exitCode, 2, label);
    assert.strictEqual(report.reasonCodes[0], expected, label);
    assert.ok(snapshotTree(env.project) === before, label);
    assert.ok(!report.restoreCommand && !report.rows?.[0]?.restoreCommand, label);
    if (state === 'ledger' && action !== 'update') recover(env, report.remediation[0]);
  }
  if (!report.exitCode || (state === 'foreign' && report.reasonCodes.includes('ABSENT'))) return;
  assert.ok(report.reasonCodes.length && !report.reasonCodes.includes('INSTALL_FAILED'), label);
  assert.ok(report.remediation?.length, label);
}

for (const surface of ['codex-sync', 'cursor']) {
  const template = setup(surface);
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
    const before = snapshotTree(template.project);
    const result = runLifecycle(template, [surface, 'uninstall', '--yes']);
    assert.strictEqual(result.exitCode, 0);
    assert.match(result.installer.stdout.join(' '), /nothing installed/i);
    assert.strictEqual(snapshotTree(template.project), before);
  });
  test(`${surface} copy fixture`, () => {
    const result = runLifecycle(template, [surface, 'install', '--mode', 'copy', '--yes']);
    assert.strictEqual(result.exitCode, 0);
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

run('dhpk-install-refusal-reasons');
