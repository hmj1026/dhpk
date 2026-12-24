'use strict';

const { test, assert, run } = require('./_lib/tinytest');
require('./_lib/ungated-installer');

const fs = require('node:fs');
const path = require('node:path');
const { setup, runLifecycle } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const { loadLegacyFixture, restoreTree } = require('./_lib/legacy-journal-fixtures');

function clone(template) {
  const env = setup('legacy');
  fs.cpSync(template.project, env.project, { recursive: true, verbatimSymlinks: true });
  return env;
}

function install(env, surface) {
  assert.strictEqual(runLifecycle(env, [surface, 'install', '--mode', 'copy', '--yes']).exitCode, 0);
  return env;
}

function absent(env, surface) {
  const status = runLifecycle(env, [surface, 'status', '--strict']);
  assert.strictEqual(status.surfaces[surface].state, 'ABSENT');
  assert.strictEqual(status.exitCode, 0);
  return status.surfaces[surface];
}

function oldReceipt(file, algorithm) {
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...receipt, fingerprint_algorithm: algorithm }));
}

const codex = install(setup('codex'), 'codex-sync');
const cursor = install(setup('cursor'), 'cursor');
const both = install(clone(codex), 'cursor');

for (const host of ['codex', 'cursor']) {
  const surface = host === 'codex' ? 'codex-sync' : 'cursor';
  const other = host === 'codex' ? 'cursor' : 'codex-sync';
  const own = host === 'codex' ? codex : cursor;
  const opposite = host === 'codex' ? cursor : codex;
  const receipt = `.${host}/.dhpk-installed.json`;
  for (const scenario of ['single', 'both', 'invalid']) {
    test(`${surface} uninstall with a legacy ledger (${scenario})`, () => {
      const env = clone(scenario === 'both' ? both : own);
      const ledger = path.join(env.project, '.agents/.dhpk-installed.json');
      const skills = path.join(env.project, '.agents/skills');
      const before = snapshotTree(skills);
      const algorithm = scenario === 'both' ? 'unsupported' : undefined;
      oldReceipt(path.join(env.project, receipt), algorithm);
      if (scenario === 'both') oldReceipt(path.join(env.project, `.${other.split('-')[0]}/.dhpk-installed.json`), algorithm);
      if (scenario === 'invalid') fs.writeFileSync(ledger, '{');
      else oldReceipt(ledger, algorithm);
      const original = fs.readFileSync(ledger, 'utf8');
      const tree = snapshotTree(env.project);
      const first = runLifecycle(env, [surface, 'uninstall', '--yes']);
      if (scenario === 'invalid') {
        assert.strictEqual(first.exitCode, 2);
        assert.strictEqual(first.reasonCodes[0], 'INVALID_RECEIPT');
        assert.ok(snapshotTree(env.project) === tree);
        return;
      }
      assert.strictEqual(first.exitCode, 0, first.reasonCodes.join());
      assert.ok(!fs.existsSync(path.join(env.project, receipt)));
      assert.ok(snapshotTree(skills) === before);
      if (scenario === 'both') {
        assert.ok(fs.readFileSync(ledger, 'utf8') === original);
        assert.strictEqual(first.installer.stdout.filter((line) => line.includes(other) && line.includes('uninstall')).length, 1);
        assert.strictEqual(runLifecycle(env, [other, 'uninstall', '--yes']).exitCode, 0);
        assert.ok(snapshotTree(skills) === before);
        absent(env, other);
      }
      assert.ok(!fs.existsSync(ledger));
      const last = scenario === 'both' ? other : surface;
      const backups = path.join(env.project, `.${last.split('-')[0]}/.dhpk-backups`);
      assert.ok(fs.readdirSync(backups).some((id) => {
        const dir = path.join(backups, id);
        const archived = path.join(dir, 'shared-receipt.json');
        return fs.existsSync(path.join(dir, 'receipt.json')) && fs.existsSync(archived)
          && fs.readFileSync(archived, 'utf8') === original;
      }));
      const row = absent(env, surface);
      assert.strictEqual(row.diagnostics.filter(({ code }) => code === 'LEFTOVER_ENTRIES').length, 1);
      if (scenario === 'single') {
        const stdout = first.installer.stdout.join('\n');
        assert.ok(stdout.includes('shared-receipt.json'), stdout);
        assert.ok(stdout.includes('outside the project before reinstalling'), stdout);
        const blocked = runLifecycle(env, [surface, 'install', '--mode', 'copy', '--yes']);
        assert.strictEqual(blocked.exitCode, 2);
        assert.strictEqual(blocked.reasonCodes[0], 'SHARED_LEDGER_MISSING');
        assert.strictEqual(blocked.remediation[0].kind, 'reinstall');
        const cmd = blocked.remediation[0].command;
        assert.ok(cmd.includes(`dhpk-install ${surface} install`), cmd);
        assert.ok(cmd.includes('--mode copy'), cmd);
        assert.ok(cmd.includes('--yes'), cmd);
        assert.ok(!cmd.includes('update --migrate'), cmd);
        for (const dir of ['.agents/skills', '.cursor/skills']) {
          const src = path.join(env.project, dir);
          if (fs.existsSync(src)) fs.renameSync(src, path.join(env.root, `moved-${dir.replace(/\//g, '-')}`));
        }
        const unowned = runLifecycle(env, [surface, 'install', '--mode', 'copy', '--yes']);
        assert.strictEqual(unowned.exitCode, 2);
        assert.strictEqual(unowned.reasonCodes[0], 'UNOWNED_COLLISION');
        assert.ok(unowned.remediation[0].command.startsWith(`dhpk-install ${surface} plan`), unowned.remediation[0].command);
        const hostDir = path.join(env.project, `.${host}`);
        for (const name of fs.readdirSync(hostDir).filter((entry) => !entry.startsWith('.dhpk'))) {
          fs.renameSync(path.join(hostDir, name), path.join(env.root, `moved-${host}-${name}`));
        }
        const reinstalled = runLifecycle(env, [surface, 'install', '--mode', 'copy', '--yes']);
        assert.strictEqual(reinstalled.exitCode, 0, reinstalled.reasonCodes.join());
        assert.ok(fs.existsSync(ledger));
      }
    });
  }

  const { before } = loadLegacyFixture(`python-${host}-host-journal`);
  const name = Object.keys(before).find((key) => key.includes('/.dhpk-transaction-'));
  const journal = JSON.parse(before[name].text);
  assert.strictEqual(journal.phase, 'committed');
  for (const scenario of ['kept', 'other', 'active', 'malformed']) {
    test(`${surface} host journal with ${scenario}`, () => {
      const env = clone(scenario === 'kept' ? own : opposite);
      restoreTree({ [name]: before[name] }, env.project, { '@@PROJECT@@': env.project });
      if (scenario === 'kept') {
        const agents = path.join(env.project, `.${host}/agents`);
        const target = path.join(agents, fs.readdirSync(agents)[0]);
        fs.unlinkSync(target);
        fs.writeFileSync(target, 'changed');
        assert.strictEqual(runLifecycle(env, [surface, 'uninstall', '--yes']).exitCode, 0);
        absent(env, surface);
        return;
      }
      if (scenario === 'active' || scenario === 'malformed') {
        const change = scenario === 'active' ? { phase: 'active' } : { pid: -1 };
        fs.writeFileSync(path.join(env.project, name), JSON.stringify({ ...journal, ...change }));
        const status = runLifecycle(env, [surface, 'status', '--strict']);
        assert.strictEqual(status.surfaces[surface].state, 'BLOCKED');
        assert.strictEqual(status.exitCode, 2);
        return;
      }
      const tree = snapshotTree(env.project);
      const result = runLifecycle(env, [surface, 'uninstall', '--yes']);
      assert.strictEqual(result.exitCode, 0);
      assert.match(result.installer.stdout.join(' '), /nothing installed/);
      assert.ok(snapshotTree(env.project) === tree);
    });
  }
}

run('dhpk-install-legacy-uninstall');
