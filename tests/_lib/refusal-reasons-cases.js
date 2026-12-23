'use strict';

// Refusal reasons, recovery and unowned files of one project sync surface. Each
// surface has its own test files to stay under the CI limit.

const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./tinytest');
const { setup, runLifecycle, runCli, updateAll } = require('./dhpk-install-update-fixtures');
const { snapshotTree } = require('./install-codex-skills-fixtures');
const { JOURNAL, markHolderDead } = require('./adapter-journal-sweep');
const { SimulatedCrash } = require('../../scripts/lib/projection-journal');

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
  const other = surface === 'cursor' ? 'codex-sync' : 'cursor';
  test(`${surface} reports a broken project link while absent`, () => {
    const env = setup('broken');
    const skills = path.join(env.project, host, 'skills');
    fs.mkdirSync(skills, { recursive: true });
    fs.symlinkSync('missing', path.join(skills, 'x'));
    const row = assertAbsent(env, surface);
    const links = row.diagnostics.filter(({ code }) => code === 'BROKEN_LINK');
    assert.strictEqual(links.length, 1);
    assert.strictEqual(links[0].severity, 'notice');
  });
  for (const step of [1, 30]) {
    test(`${surface} recovers a first install interrupted after step ${step}`, () => {
      const env = setup('interrupted');
      const installerHooks = {
        afterStep(current) {
          if (current === step) throw new SimulatedCrash(step);
        },
        rethrow: () => true,
      };
      assert.throws(() => runLifecycle(env, [surface, 'install', '--yes'], { installerHooks }), SimulatedCrash);
      markHolderDead(env.project);
      assert.ok(fs.existsSync(path.join(env.project, JOURNAL)));
      const before = snapshotTree(env.project);
      assertAbsent(env, other);
      const noop = runLifecycle(env, [other, 'uninstall', '--yes']);
      assert.strictEqual(noop.exitCode, 0);
      assert.match(noop.installer.stdout.join(' '), /nothing installed/);
      assert.ok(snapshotTree(env.project) === before);
      const status = runLifecycle(env, [surface, 'status', '--strict']);
      assert.strictEqual(status.surfaces[surface].state, 'BLOCKED');
      assert.strictEqual(status.exitCode, 2);
      assert.ok(status.surfaces[surface].diagnostics.some(({ code }) => code === 'INTERRUPTED_PROJECTION_JOURNAL'));
      const result = runLifecycle(env, [surface, 'uninstall', '--yes']);
      assert.strictEqual(result.exitCode, 0, result.reasonCodes.join());
      assert.ok(!fs.existsSync(path.join(env.project, JOURNAL)));
      assert.ok(!/^(file|link):/m.test(snapshotTree(env.project)));
      assertAbsent(env, surface);
    });
  }
  for (const scenario of ['missing', 'unsupported', 'refused']) {
    test(`${surface} releases host entries and unbinds shared skills (${scenario})`, () => {
      const env = setup('release');
      fs.cpSync(template.project, env.project, { recursive: true, verbatimSymlinks: true });
      if (scenario === 'unsupported') {
        assert.strictEqual(runLifecycle(env, [other, 'install', '--mode', 'copy', '--yes']).exitCode, 0);
      }
      const dir = path.join(env.project, host);
      const file = path.join(dir, '.dhpk-installed.json');
      const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...receipt, fingerprint_algorithm: scenario === 'unsupported' ? 'other' : undefined }));
      const shared = path.join(env.project, ledger);
      const bindings = () => fs.existsSync(shared) ? JSON.parse(fs.readFileSync(shared, 'utf8')).hostBindings : {};
      const otherHost = other === 'cursor' ? 'cursor' : 'codex';
      const previous = bindings()[otherHost];
      if (scenario === 'unsupported') assert.ok(previous);
      if (scenario === 'refused') fs.appendFileSync(path.join(env.project, skill), 'changed');
      const before = snapshotTree(env.project);
      const agents = snapshotTree(path.join(dir, 'agents'));
      const result = runLifecycle(env, [surface, 'uninstall', '--yes']);
      if (scenario === 'refused') {
        assert.strictEqual(result.exitCode, 2);
        assert.strictEqual(result.reasonCodes[0], 'MANAGED_CONTENT_CHANGED');
        assert.ok(snapshotTree(env.project) === before);
        return;
      }
      assert.strictEqual(result.exitCode, 0, result.reasonCodes.join());
      assert.ok(!fs.existsSync(file));
      const row = assertAbsent(env, surface);
      assert.ok(!bindings()[host.slice(1)]);
      assert.deepStrictEqual(bindings()[otherHost], previous);
      assert.ok(snapshotTree(path.join(dir, 'agents')) === agents);
      const count = snapshotTree(dir).split('\n').filter((line) => /^(file|link):/.test(line) && !line.includes('/.dhpk-backups/')).length;
      const notices = row.diagnostics.filter(({ code }) => code === 'LEFTOVER_ENTRIES');
      assert.strictEqual(notices.length, 1);
      assert.strictEqual(notices[0].message, `${host} holds ${count} files or links that no dhpk install manages`);
    });
  }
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
    const env = installedTemplate(other);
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
  // #2454: a failure after argument parsing ends with exit status 2 and a report.
  if (process.getuid?.() !== 0) {
    for (const action of ['status', 'update --reset --dry-run', 'update --reset --yes']) {
      test(`${surface} unreadable host directory ${action} reports EACCES`, () => {
        const env = setup('runtime-failure');
        fs.cpSync(template.project, env.project, { recursive: true, verbatimSymlinks: true });
        env.extraEnv = { DHPK_NO_INSTALL_HISTORY: '' };
        const dir = path.join(env.project, host);
        const before = snapshotTree(env.project);
        const args = [surface, ...action.split(' '), '--project-root', env.project];
        let json;
        let text;
        fs.chmodSync(dir, 0);
        try {
          json = runCli([...args, '--json'], env);
          text = runCli(args, env);
        } finally {
          fs.chmodSync(dir, 0o755);
        }
        assert.strictEqual(json.status, 2, json.stderr);
        const report = JSON.parse(json.stdout);
        assert.strictEqual(report.reasonCodes[0], 'EACCES');
        assert.strictEqual(report.ok, false);
        assert.strictEqual(report.verdict, 'BLOCKED');
        assert.strictEqual(report.lifecycle.verdict, 'BLOCKED');
        assert.deepStrictEqual(report.diagnostics.map(({ code }) => code), ['EACCES']);
        assert.match(report.diagnostics[0].message, /permission denied/);
        assert.strictEqual(report.remediation.length, 1);
        assert.ok(report.remediation[0].summary.includes(dir), report.remediation[0].summary);
        assert.ok(!/\n\s+at /.test(json.stdout), json.stdout);
        const name = action.split(' ')[0];
        assert.strictEqual(text.status, 2);
        assert.strictEqual(text.stdout, `BLOCKED: ${surface} ${name} (EACCES)\n`);
        assert.match(text.stderr, /^dhpk-install: EACCES: permission denied/);
        assert.ok(snapshotTree(env.project) === before);
        const history = path.join(env.xdgState, 'dhpk', 'install-history.jsonl');
        const records = fs.existsSync(history)
          ? fs.readFileSync(history, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
          : [];
        const expected = [surface, name, 2, 'EACCES'].join(' ');
        assert.deepStrictEqual(
          records.map((item) => [item.surface, item.action, item.exitCode, ...item.reasonCodes].join(' ')),
          name === 'status' ? [] : [expected, expected],
        );
      });
    }
  }
}

// A run that left unowned files unchanged is refused with one next step (#2453).
function registerUnownedTests(surface) {
  const template = installedTemplate(surface);
  const host = surface === 'cursor' ? '.cursor' : '.codex';
  const unowned = () => {
    const env = setup('unowned');
    fs.cpSync(template.project, env.project, { recursive: true, verbatimSymlinks: true });
    remove(path.join(env.project, host, '.dhpk-installed.json'));
    return env;
  };
  const assertRefused = (env, report, label) => {
    assert.strictEqual(report.exitCode, 2, label);
    assert.strictEqual(report.reasonCodes[0], 'UNOWNED_COLLISION', label);
    assert.ok(!report.reasonCodes.includes('RECONCILIATION_INCOMPLETE'), label);
    assert.ok(!report.restoreCommand && !report.rows?.[0]?.restoreCommand, label);
    assert.strictEqual(report.remediation.length, 1, label);
    const [{ summary, command }] = report.remediation;
    assert.match(summary, /^\d+ unowned (entry was|entries were) left unchanged/, label);
    assert.strictEqual(command, `dhpk-install ${surface} plan --project-root ${env.project}`, label);
    return command;
  };
  // A run that fails after it skipped files keeps its own reason.
  if (process.getuid?.() !== 0) {
    for (const action of ['install', 'update', 'update --reset']) {
      test(`${surface} write failure after unowned files keeps its reason: ${action}`, () => {
        const env = unowned();
        const [name, ...flags] = action.split(' ');
        const args = name === 'install' ? [name, '--mode', 'copy'] : [name, ...flags];
        const dir = path.join(env.project, host);
        let report;
        fs.chmodSync(dir, 0o555);
        try {
          report = runLifecycle(env, [surface, ...args, '--yes']);
        } finally {
          fs.chmodSync(dir, 0o755);
        }
        assert.strictEqual(report.exitCode, 2, action);
        assert.deepStrictEqual(report.reasonCodes, ['EACCES'], action);
        assert.ok(report.remediation.length && report.remediation.every((entry) => !entry.command), action);
        if (action !== 'update --reset') return;
        assert.strictEqual(report.rows[0].reasonCode, 'EACCES');
        assert.strictEqual(report.rows[0].reason, 'EACCES');
        assert.strictEqual(report.rows[0].restoreCommand, `dhpk-install ${surface} install --yes --project-root ${env.project}`);
        assert.strictEqual(report.mutation.performed, false);
      });
    }
  }
  for (const mode of ['--dry-run', '--yes']) {
    test(`${surface} unowned files block the update --all ${mode} row with the plan command`, () => {
      const env = unowned();
      const row = updateAll(env, { mode }).rows.find((item) => item.surface === surface);
      assert.strictEqual(row.result, 'BLOCKED');
      assert.strictEqual(row.reasonCode, 'UNOWNED_COLLISION');
      assert.strictEqual(row.remediation?.[0]?.command, `dhpk-install ${surface} plan --project-root ${env.project}`);
    });
  }
  for (const action of ['install', 'install --dry-run', 'update', 'update --migrate', 'update --reset', 'update --reset --dry-run']) {
    test(`${surface} unowned files refuse ${action}`, () => {
      const env = unowned();
      const [name, ...flags] = action.split(' ');
      const args = name === 'install' ? [name, '--mode', 'copy', ...flags] : [name, ...flags];
      const report = runLifecycle(env, [surface, ...args, '--yes']);
      const command = assertRefused(env, report, `${surface} ${action} ${report.reasonCodes}`);
      const printed = runCli([...command.split(' ').slice(1), '--json'], env);
      assert.strictEqual(printed.status, 2, printed.stderr);
      const plan = JSON.parse(printed.stdout);
      assert.strictEqual(plan.reasonCodes[0], 'UNOWNED_COLLISION');
      // The plan lists the adopt text and does not send the reader back to itself.
      assert.ok(plan.remediation.length, action);
      assert.ok(plan.remediation.every((entry) => entry.command !== command), action);
      assert.ok(plan.blockers.every((item) => item.remediation.every((entry) => entry.command !== command)), action);
    });
  }
}

module.exports = { registerRefusalTests, registerUnownedTests };
