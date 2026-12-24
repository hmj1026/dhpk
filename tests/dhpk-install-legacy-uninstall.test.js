'use strict';

const { test, assert, run } = require('./_lib/tinytest');
require('./_lib/ungated-installer');

const fs = require('node:fs');
const path = require('node:path');
const { setup, runLifecycle } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const { loadLegacyFixture, restoreTree } = require('./_lib/legacy-journal-fixtures');
const { validateRelocatableAgentsSkillsProjection } = require('../scripts/lib/project-agent-projection-publisher');

const ROOT = path.join(__dirname, '..');

function clone(template) {
  const env = setup('legacy');
  fs.cpSync(template.project, env.project, { recursive: true, verbatimSymlinks: true });
  return env;
}

function install(env, surface, mode = 'copy') {
  assert.strictEqual(runLifecycle(env, [surface, 'install', '--mode', mode, '--yes']).exitCode, 0);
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

// A Host directory, or a recorded link, that was deleted by hand (#2487).
const templates = { copy: { codex, cursor, both } };
function templatesFor(mode) {
  if (!templates[mode]) {
    const codexOnly = install(setup('codex-link'), 'codex-sync', mode);
    templates[mode] = {
      codex: codexOnly,
      cursor: install(setup('cursor-link'), 'cursor', mode),
      both: install(clone(codexOnly), 'cursor', mode),
    };
  }
  return templates[mode];
}

const hostOf = (surface) => surface.split('-')[0];
const otherOf = (surface) => (surface === 'codex-sync' ? 'cursor' : 'codex-sync');
const inProject = (env, relative) => path.join(env.project, relative);
const hostDir = (env, surface) => inProject(env, `.${hostOf(surface)}`);
const ledgerOf = (env) => inProject(env, '.agents/.dhpk-installed.json');
const removeTree = (target) => fs.rmSync(target, { recursive: true, force: true });

function damaged(template) {
  const env = clone(template);
  const userSkill = inProject(env, '.agents/skills/user-own');
  fs.mkdirSync(userSkill, { recursive: true });
  fs.writeFileSync(path.join(userSkill, 'SKILL.md'), 'user content\n');
  return { env, userSkill, userTree: snapshotTree(userSkill) };
}

function uninstall(env, surface) {
  const result = runLifecycle(env, [surface, 'uninstall', '--yes']);
  assert.strictEqual(result.exitCode, 0, `${surface}: ${result.reasonCodes.join()} ${result.installer.stdout.join('\n')}`);
  return result;
}

function bindingsOf(env) {
  if (!fs.existsSync(ledgerOf(env))) return [];
  return Object.keys(JSON.parse(fs.readFileSync(ledgerOf(env), 'utf8')).hostBindings);
}

function recordedLinks(env) {
  const { bindingPaths } = JSON.parse(fs.readFileSync(ledgerOf(env), 'utf8'));
  return Object.values(bindingPaths).flat().map((binding) => inProject(env, binding.path));
}

function assertRemoved({ env, userSkill, userTree }, surface) {
  assert.ok(!bindingsOf(env).includes(hostOf(surface)), bindingsOf(env).join());
  const tree = snapshotTree(env.project);
  uninstall(env, surface);
  assert.ok(snapshotTree(env.project) === tree, 'second uninstall changed the project');
  absent(env, surface);
  assert.strictEqual(snapshotTree(userSkill), userTree);
}

function assertOtherBindingValid(env) {
  const report = validateRelocatableAgentsSkillsProjection({ sourceRoot: ROOT, projectRoot: env.project });
  assert.ok(report.ok, report.errors.join('; '));
  for (const link of recordedLinks(env)) assert.ok(fs.lstatSync(link).isSymbolicLink(), link);
}

const damages = {
  'directory deleted': (env, surface) => removeTree(hostDir(env, surface)),
  'directory emptied': (env, surface) => {
    removeTree(hostDir(env, surface));
    fs.mkdirSync(hostDir(env, surface));
  },
  'one link deleted': (env) => fs.unlinkSync(recordedLinks(env)[0]),
};

for (const mode of ['copy', 'symlink']) {
  for (const surface of ['codex-sync', 'cursor']) {
    const other = otherOf(surface);
    for (const [label, damage] of Object.entries(damages)) {
      // Only Cursor has recorded links.
      if (label === 'one link deleted' && surface === 'codex-sync') continue;
      test(`${surface} ${mode} uninstall with the ${label}`, () => {
        const state = damaged(templatesFor(mode)[hostOf(surface)]);
        damage(state.env, surface);
        const existed = fs.existsSync(hostDir(state.env, surface));
        uninstall(state.env, surface);
        assert.strictEqual(fs.existsSync(hostDir(state.env, surface)), existed);
        assert.ok(!fs.existsSync(ledgerOf(state.env)));
        assertRemoved(state, surface);
      });
    }

    test(`${surface} ${mode} uninstall with its directory deleted keeps the ${other} binding`, () => {
      const state = damaged(templatesFor(mode).both);
      removeTree(hostDir(state.env, surface));
      uninstall(state.env, surface);
      assert.ok(!fs.existsSync(hostDir(state.env, surface)));
      assert.deepStrictEqual(bindingsOf(state.env), [hostOf(other)]);
      assertOtherBindingValid(state.env);
      assertRemoved(state, surface);
      uninstall(state.env, other);
      assertRemoved(state, other);
    });

    test(`${surface} then ${other} ${mode} uninstall with both directories deleted`, () => {
      const state = damaged(templatesFor(mode).both);
      for (const each of [surface, other]) removeTree(hostDir(state.env, each));
      uninstall(state.env, surface);
      uninstall(state.env, other);
      assert.ok(!fs.existsSync(ledgerOf(state.env)));
      assert.deepStrictEqual(recordedOrLeftLinks(state.env), []);
      assertRemoved(state, surface);
      assertRemoved(state, other);
    });
  }
}

function recordedOrLeftLinks(env) {
  const skills = inProject(env, '.cursor/skills');
  return fs.existsSync(skills) ? fs.readdirSync(skills) : [];
}

function unmarkedLedger(template, surface) {
  const state = damaged(template);
  oldReceipt(ledgerOf(state.env), undefined);
  removeTree(hostDir(state.env, surface));
  return state;
}

function archivedLedgers(env, surface) {
  const backups = path.join(hostDir(env, surface), '.dhpk-backups');
  if (!fs.existsSync(backups)) return [];
  return fs.readdirSync(backups)
    .map((id) => path.join(backups, id, 'shared-receipt.json'))
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file, 'utf8'));
}

function sharedSkillFiles(env) {
  return snapshotTree(inProject(env, '.agents/skills'));
}

for (const surface of ['codex-sync', 'cursor']) {
  const other = otherOf(surface);
  test(`${surface} releases an old shared receipt without a Host receipt`, () => {
    const state = unmarkedLedger(templates.copy[hostOf(surface)], surface);
    const original = fs.readFileSync(ledgerOf(state.env), 'utf8');
    const files = sharedSkillFiles(state.env);
    const result = uninstall(state.env, surface);
    assert.ok(result.installer.stdout.join('\n').includes('shared-receipt.json'));
    assert.ok(!fs.existsSync(ledgerOf(state.env)));
    assert.deepStrictEqual(archivedLedgers(state.env, surface), [original]);
    assert.strictEqual(sharedSkillFiles(state.env), files);
    assertRemoved(state, surface);
  });

  test(`${surface} keeps an old shared receipt that ${other} still uses`, () => {
    const state = unmarkedLedger(templates.copy.both, surface);
    oldReceipt(path.join(hostDir(state.env, other), '.dhpk-installed.json'), undefined);
    const original = fs.readFileSync(ledgerOf(state.env), 'utf8');
    const files = sharedSkillFiles(state.env);
    const first = uninstall(state.env, surface);
    assert.strictEqual(first.installer.stdout.filter((line) => line.includes(`dhpk-install ${other} uninstall`)).length, 1);
    assert.strictEqual(fs.readFileSync(ledgerOf(state.env), 'utf8'), original);
    uninstall(state.env, other);
    assert.ok(!fs.existsSync(ledgerOf(state.env)));
    assert.deepStrictEqual(archivedLedgers(state.env, other), [original]);
    assert.strictEqual(sharedSkillFiles(state.env), files);
    assertRemoved(state, other);
    assertRemoved(state, surface);
  });
}

const hostReceipt = (env, surface) => path.join(hostDir(env, surface), '.dhpk-installed.json');
const receiptDamages = {
  'directory deleted': (env, surface) => removeTree(hostDir(env, surface)),
  'receipt deleted': (env, surface) => fs.rmSync(hostReceipt(env, surface)),
};

for (const surface of ['codex-sync', 'cursor']) {
  const other = otherOf(surface);
  for (const [label, damage] of Object.entries(receiptDamages)) {
    test(`${surface} refuses a shared receipt of a newer dhpk with its ${label}`, () => {
      const { env } = damaged(templates.copy[hostOf(surface)]);
      oldReceipt(ledgerOf(env), 'tree-merkle-v9');
      damage(env, surface);
      assertRefused(env, surface, 'INVALID_RECEIPT');
    });
  }

  for (const [label, damage] of Object.entries({
    'no Host receipt': receiptDamages['directory deleted'],
    'an old Host receipt': (env) => oldReceipt(hostReceipt(env, surface), undefined),
  })) {
    test(`${surface} with ${label} names the current ${other} receipt instead of its uninstall`, () => {
      const { env } = damaged(templates.copy.both);
      oldReceipt(ledgerOf(env), undefined);
      damage(env, surface);
      const original = fs.readFileSync(ledgerOf(env), 'utf8');
      const stdout = uninstall(env, surface).installer.stdout.join('\n');
      assert.ok(!stdout.includes(`dhpk-install ${other} uninstall`), stdout);
      assert.ok(stdout.includes(`.${hostOf(other)}/.dhpk-installed.json`), stdout);
      assert.strictEqual(fs.readFileSync(ledgerOf(env), 'utf8'), original);
    });
  }

  test(`${surface} releases an old shared receipt when only its Host receipt was deleted`, () => {
    const state = damaged(templates.copy[hostOf(surface)]);
    const { env } = state;
    oldReceipt(ledgerOf(env), undefined);
    fs.rmSync(hostReceipt(env, surface));
    const original = fs.readFileSync(ledgerOf(env), 'utf8');
    const files = sharedSkillFiles(env);
    const own = () => fs.readdirSync(hostDir(env, surface))
      .filter((name) => !name.startsWith('.dhpk'))
      .map((name) => snapshotTree(path.join(hostDir(env, surface), name)));
    const hostFiles = own();
    uninstall(env, surface);
    assert.deepStrictEqual(archivedLedgers(env, surface), [original]);
    assert.strictEqual(sharedSkillFiles(env), files);
    assert.deepStrictEqual(own(), hostFiles);
    assertRemoved(state, surface);
  });
}

function assertRefused(env, surface, reasonCode) {
  const tree = snapshotTree(env.project);
  const result = runLifecycle(env, [surface, 'uninstall', '--yes']);
  assert.strictEqual(result.exitCode, 2);
  if (reasonCode) assert.strictEqual(result.reasonCodes[0], reasonCode, result.reasonCodes.join());
  assert.ok(snapshotTree(env.project) === tree, 'a refused uninstall changed the project');
}

const unowned = {
  'user directory at a link path': (link) => {
    fs.unlinkSync(link);
    fs.mkdirSync(link);
    fs.writeFileSync(path.join(link, 'mine.md'), 'user content\n');
  },
  'replaced link': (link) => {
    fs.unlinkSync(link);
    fs.symlinkSync('../../elsewhere', link);
  },
};

for (const mode of ['copy', 'symlink']) {
  for (const [label, change] of Object.entries(unowned)) {
    test(`cursor ${mode} uninstall refuses a ${label}`, () => {
      const { env } = damaged(templatesFor(mode).cursor);
      const links = recordedLinks(env);
      change(links[0]);
      if (links[1]) fs.unlinkSync(links[1]);
      assertRefused(env, 'cursor', 'MANAGED_CONTENT_CHANGED');
    });
  }
  for (const surface of ['codex-sync', 'cursor']) {
    test(`${surface} ${mode} uninstall without its directory refuses an edited shared file`, () => {
      const { env } = damaged(templatesFor(mode)[hostOf(surface)]);
      const ledger = JSON.parse(fs.readFileSync(ledgerOf(env), 'utf8'));
      const shared = ledger.managedPaths.find((entry) => entry.endsWith('/SKILL.md'));
      fs.appendFileSync(inProject(env, `.agents/skills/${shared}`), 'edited\n');
      removeTree(hostDir(env, surface));
      assertRefused(env, surface, 'MANAGED_CONTENT_CHANGED');
    });
  }
}

for (const surface of ['codex-sync', 'cursor']) {
  test(`${surface} uninstall without its directory refuses an invalid shared receipt`, () => {
    const { env } = damaged(templates.copy[hostOf(surface)]);
    fs.writeFileSync(ledgerOf(env), '{');
    removeTree(hostDir(env, surface));
    assertRefused(env, surface, 'INVALID_RECEIPT');
  });

  test(`${surface} uninstall refuses a Host directory path that is a file or a symlink`, () => {
    const file = damaged(templates.copy[hostOf(surface)]).env;
    removeTree(hostDir(file, surface));
    fs.writeFileSync(hostDir(file, surface), 'user file\n');
    assertRefused(file, surface);
    const linked = damaged(templates.copy[hostOf(surface)]).env;
    fs.renameSync(hostDir(linked, surface), path.join(linked.root, 'moved'));
    fs.symlinkSync(path.join(linked.root, 'moved'), hostDir(linked, surface));
    assertRefused(linked, surface);
  });
}

run('dhpk-install-legacy-uninstall');
