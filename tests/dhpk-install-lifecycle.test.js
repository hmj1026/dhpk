'use strict';

const { test, run, assert } = require('./_lib/tinytest');
require('./_lib/ungated-installer');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'dhpk-install');

function invoke(args, options = {}) {
  return spawnSync('bash', [CLI, ...args], {
    cwd: options.cwd || ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...(options.env || {}) },
  });
}

function invokeViaDhpk(args, options = {}) {
  return spawnSync('bash', [path.join(ROOT, 'bin', 'dhpk'), 'install', ...args], {
    cwd: options.cwd || ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...(options.env || {}) },
  });
}

function json(result) {
  return JSON.parse(result.stdout);
}

test('cursor JSON plan normalizes project defaults without mutation and is deterministic', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-install-plan-'));
  try {
    const args = ['cursor', 'plan', '--scope', 'project', '--json'];
    const first = invoke(args, { cwd: project });
    const second = invoke(args, { cwd: project });
    assert.strictEqual(first.status, 0, first.stderr);
    assert.strictEqual(second.status, 0, second.stderr);
    const firstResult = json(first);
    const secondResult = json(second);
    assert.deepStrictEqual(firstResult.request, {
      surface: 'cursor', action: 'plan', scope: 'project', mode: 'auto', source: 'local',
      offline: false, dryRun: false, yes: false, json: true, agentProfile: 'core', agents: [],
    });
    assert.strictEqual(firstResult.lifecycle.verdict, 'NOT_RUN');
    assert.strictEqual(firstResult.stages.compile.verdict, 'PASS');
    assert.strictEqual(firstResult.plan.id, secondResult.plan.id);
    assert.deepStrictEqual(fs.readdirSync(project), []);
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
});

test('unknown arguments fail before a plan or filesystem mutation', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-install-invalid-'));
  try {
    const result = invoke(['cursor', 'plan', '--scope', 'project', '--unknown'], { cwd: project });
    assert.strictEqual(result.status, 64);
    assert.match(result.stderr, /unknown option/i);
    assert.deepStrictEqual(fs.readdirSync(project), []);
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
});

test('rejects every public profile selector before accepting a lifecycle plan', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-install-profile-option-'));
  const retiredSelectors = [
    ['--profile', 'minimal'],
    ['--profile=full'],
    ['--profile', 'compat-v1'],
    ['--profile=common'],
  ];
  try {
    for (const selector of retiredSelectors) {
      const result = invoke(['codex-sync', 'plan', '--scope', 'project', ...selector, '--json'], { cwd: project });
      assert.strictEqual(result.status, 64, result.stderr);
      assert.match(result.stderr, /--profile.*(retired|unsupported|no longer)/i);
      assert.deepStrictEqual(fs.readdirSync(project), [], 'a rejected profile selector must not create project state');
    }
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
});

test('standalone install selection is a separate normalized request boundary', () => {
  const lifecycle = require('../scripts/lib/dhpk-install-lifecycle');
  const request = lifecycle.parseRequest([
    'cursor', 'plan', '--scope', 'project', '--standalone', 'flow-guide', '--standalone=flow-guide', '--json',
  ]);
  assert.deepStrictEqual(request.standaloneSkillIds, ['flow-guide']);
  assert.strictEqual(request.profileId, undefined);
  assert.strictEqual(request.skillIds, undefined);
  assert.throws(
    () => lifecycle.parseRequest(['cursor', 'plan', '--scope', 'project', '--standalone', 'flow-guide', '--skill', 'tdd']),
    /cannot be combined/i,
  );
});

// js-projection-journal 3.7: Codex writes run the installer, and only into an
// explicit project root.
test('codex-sync writes require an explicit project root and change nothing without one', () => {
  // Run from a fresh directory: a maintainer checkout may hold its own
  // gitignored Codex install, so the repository root is not a clean baseline.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-install-no-root-'));
  try {
    const result = invoke(['codex-sync', 'install', '--scope', 'project', '--json'], { cwd });
    assert.strictEqual(result.status, 2, result.stderr);
    const output = json(result);
    assert.strictEqual(output.lifecycle.verdict, 'BLOCKED');
    assert.strictEqual(output.diagnostics[0].code, 'PROJECT_ROOT_REQUIRED');
    assert.deepStrictEqual(fs.readdirSync(cwd), [], 'a blocked write must not create project state');
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('dhpk-install performs a Codex install, update, and uninstall with the installer outcome', () => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-lifecycle-codex-')));
  fs.mkdirSync(path.join(project, '.git'));
  try {
    const installed = invoke(['codex-sync', 'install', '--project-root', project, '--mode', 'copy', '--json']);
    assert.strictEqual(installed.status, 0, installed.stderr);
    const output = json(installed);
    assert.strictEqual(output.lifecycle.verdict, 'INSTALL_PASS', JSON.stringify(output.installer));
    assert.strictEqual(output.installer.exitCode, 0);
    const receipt = JSON.parse(fs.readFileSync(path.join(project, '.codex', '.dhpk-installed.json'), 'utf8'));
    assert.strictEqual(receipt.schema_version, 3);
    assert.strictEqual(receipt.mode, 'copy');
    assert.strictEqual(fs.existsSync(path.join(project, '.agents', '.dhpk-projection-journal.json')), false);
    assert.strictEqual(fs.existsSync(path.join(project, '.agents', '.dhpk-install.lock')), false);
    const updated = invoke(['codex-sync', 'update', '--project-root', project, '--mode', 'copy', '--json']);
    assert.strictEqual(updated.status, 0, updated.stderr);
    assert.strictEqual(json(updated).lifecycle.verdict, 'INSTALL_PASS');
    const removed = invoke(['codex-sync', 'uninstall', '--project-root', project, '--json']);
    assert.strictEqual(removed.status, 0, removed.stderr);
    assert.strictEqual(json(removed).lifecycle.verdict, 'INSTALL_PASS');
    assert.strictEqual(fs.existsSync(path.join(project, '.codex', '.dhpk-installed.json')), false);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

// install-lifecycle: dhpk-install write actions perform the Cursor install too.
test('dhpk-install performs a Cursor install, update, and uninstall with the installer outcome', () => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-lifecycle-cursor-')));
  fs.mkdirSync(path.join(project, '.git'));
  try {
    const installed = invoke(['cursor', 'install', '--project-root', project, '--mode', 'copy', '--json']);
    assert.strictEqual(installed.status, 0, installed.stderr);
    const output = json(installed);
    assert.strictEqual(output.lifecycle.verdict, 'INSTALL_PASS', JSON.stringify(output.installer || output.diagnostics));
    assert.strictEqual(output.installer.exitCode, 0);
    const receipt = JSON.parse(fs.readFileSync(path.join(project, '.cursor', '.dhpk-installed.json'), 'utf8'));
    assert.strictEqual(receipt.schema_version, 3);
    assert.strictEqual(receipt.mode, 'copy');
    assert.strictEqual(fs.existsSync(path.join(project, '.codex')), false, 'a Cursor install must not touch .codex');
    assert.strictEqual(fs.existsSync(path.join(project, '.agents', '.dhpk-projection-journal.json')), false);
    assert.strictEqual(fs.existsSync(path.join(project, '.agents', '.dhpk-install.lock')), false);
    const updated = invoke(['cursor', 'update', '--project-root', project, '--mode', 'copy', '--json']);
    assert.strictEqual(updated.status, 0, updated.stderr);
    assert.strictEqual(json(updated).lifecycle.verdict, 'INSTALL_PASS');
    const removed = invoke(['cursor', 'uninstall', '--project-root', project, '--json']);
    assert.strictEqual(removed.status, 0, removed.stderr);
    assert.strictEqual(json(removed).lifecycle.verdict, 'INSTALL_PASS');
    assert.strictEqual(fs.existsSync(path.join(project, '.cursor', '.dhpk-installed.json')), false);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('project sync keeps the recorded mode across update, migrate, and install unless --mode overrides it', () => {
  const surfaces = [
    { surface: 'codex-sync', dir: '.codex', modeKind: 'supporting_assets' },
    { surface: 'cursor', dir: '.cursor', modeKind: 'agents' },
  ];
  const entryFile = (project, dir, receipt, kind) => {
    const entries = receipt.managed_entries[kind];
    const [key] = Object.keys(entries).sort();
    assert.ok(key, `${dir}: expected at least one managed entry in ${kind}`);
    return path.join(project, dir, entries[key].destination);
  };
  const assertProjectedMode = (project, row, expectedMode) => {
    const receipt = JSON.parse(fs.readFileSync(path.join(project, row.dir, '.dhpk-installed.json'), 'utf8'));
    assert.strictEqual(receipt.mode, expectedMode);
    const agentStat = fs.lstatSync(entryFile(project, row.dir, receipt, 'agents'));
    const modeStat = fs.lstatSync(entryFile(project, row.dir, receipt, row.modeKind));
    if (expectedMode === 'copy') {
      assert.ok(agentStat.isFile() && !agentStat.isSymbolicLink(), `${row.surface}: agent file must stay a regular file`);
      assert.ok(modeStat.isFile() && !modeStat.isSymbolicLink(), `${row.surface}: mode-following entry must stay a regular file`);
    } else {
      assert.ok(modeStat.isSymbolicLink(), `${row.surface}: mode-following entry must be a symlink`);
    }
  };
  for (const row of surfaces) {
    const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `dhpk-keep-mode-${row.surface}-`)));
    fs.mkdirSync(path.join(project, '.git'));
    try {
      const runSync = (args) => {
        const res = invoke([row.surface, ...args, '--project-root', project, '--offline', '--yes', '--json']);
        assert.strictEqual(res.status, 0, `${row.surface} ${args.join(' ')}: ${res.stderr}`);
        return json(res);
      };
      runSync(['install']);
      assertProjectedMode(project, row, 'symlink');
      runSync(['update']);
      assertProjectedMode(project, row, 'symlink');
      runSync(['update', '--mode', 'copy']);
      assertProjectedMode(project, row, 'copy');
      const planned = invoke([row.surface, 'plan', '--project-root', project, '--offline', '--json']);
      assert.strictEqual(planned.status, 0, `${row.surface} plan: ${planned.stderr}`);
      assert.strictEqual(json(planned).plan.state, 'current');
      assert.deepStrictEqual(json(planned).plan.updates, []);
      for (const args of [['update'], ['update', '--migrate'], ['install']]) {
        runSync(args);
        assertProjectedMode(project, row, 'copy');
      }
      runSync(['update', '--mode', 'symlink']);
      assertProjectedMode(project, row, 'symlink');
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  }
});

test('cursor writes require an explicit project root and change nothing without one', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-install-cursor-no-root-'));
  try {
    const result = invoke(['cursor', 'install', '--scope', 'project', '--json'], { cwd });
    assert.strictEqual(result.status, 2, result.stderr);
    const output = json(result);
    assert.strictEqual(output.lifecycle.verdict, 'BLOCKED');
    assert.strictEqual(output.diagnostics[0].code, 'PROJECT_ROOT_REQUIRED');
    assert.match(output.diagnostics[0].message, /^cursor install /);
    assert.deepStrictEqual(fs.readdirSync(cwd), []);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

// The shell installer skips the project-root heuristic for --uninstall, so the
// in-process path must as well; install and update keep the guard.
test('codex-sync uninstall skips the project-root heuristic that install keeps', () => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-lifecycle-nomarker-')));
  try {
    const install = invoke(['codex-sync', 'install', '--project-root', project, '--mode', 'copy', '--json']);
    assert.strictEqual(install.status, 2, install.stderr);
    assert.strictEqual(json(install).diagnostics[0].code, 'NOT_A_PROJECT_ROOT');
    const removed = invoke(['codex-sync', 'uninstall', '--project-root', project, '--json']);
    assert.notStrictEqual(json(removed).diagnostics[0] && json(removed).diagnostics[0].code, 'NOT_A_PROJECT_ROOT', removed.stdout);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('plans expose the shared installation identity and recovery contract', () => {
  const result = invoke(['codex-sync', 'plan', '--scope', 'project', '--json']);
  assert.strictEqual(result.status, 0, result.stderr);
  const plan = json(result).plan;
  assert.strictEqual(plan.schema, 'dhpk.installation-plan.v1');
  assert.match(plan.source.version, /^\d+\.\d+\.\d+/);
  assert.deepStrictEqual(plan.target, { surface: 'codex-sync', scope: 'project', mode: 'auto' });
  assert.strictEqual(plan.selection.profileId, 'common');
  assert.deepStrictEqual(plan.selection.selectedStableIds, plan.selectedIds);
  assert.ok(plan.selection.supportClosure);
  assert.ok(plan.ownership.owner);
  assert.match(plan.fingerprints.plan, /^[a-f0-9]{64}$/);
  assert.ok(plan.preview);
  assert.ok(plan.backup);
  assert.ok(plan.transaction);
  assert.ok(plan.recovery);
  assert.ok(plan.rollback.identity);
});

test('every lifecycle surface declares operation capability while generic writes stay blocked', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
  const operations = ['plan', 'install', 'verify', 'update', 'uninstall', 'status'];
  const surfaces = ['claude', 'codex-sync', 'codex-native', 'agent-plugin', 'cursor', 'agy-plugin'];
  assert.deepStrictEqual(inventory.installation_contract.operations, operations);
  for (const surface of surfaces) {
    const row = inventory.installation_contract.surfaces[surface];
    assert.ok(row && row.adapter && row.support_tier, `${surface} must declare its adapter and support tier`);
    assert.deepStrictEqual(Object.keys(row.operations), operations);
    const result = invoke([surface, 'install', '--scope', surface === 'agy-plugin' ? 'user' : 'project', '--json']);
    assert.strictEqual(result.status, 2, `${surface}: ${result.stderr}`);
    assert.strictEqual(json(result).lifecycle.verdict, 'BLOCKED');
  }
});

test('non-Cursor plans select actual inventory entries and retain their IDs for status and verify', () => {
  for (const action of ['plan', 'verify']) {
    const result = invoke(['codex-sync', action, '--scope', 'project', '--json']);
    assert.strictEqual(result.status, 0, result.stderr);
    const output = json(result);
    assert.ok(output.plan.selectedIds.length > 0, `${action} must select Codex inventory IDs`);
    assert.strictEqual(output.plan.selection.profileId, 'common');
    assert.deepStrictEqual(output.plan.selectedIds, output.plan.distribution.entries.map((entry) => entry.stableId));
    assert.strictEqual(output.lifecycle.verdict, 'NOT_RUN');
  }
  const status = invoke(['codex-sync', 'status', '--scope', 'project', '--offline', '--json']);
  assert.strictEqual(status.status, 0, status.stderr);
  const statusOutput = json(status);
  assert.strictEqual(statusOutput.schema, 'dhpk.install-status.v1');
  assert.ok(statusOutput.plan.selectedIds.length > 0, 'status must retain Codex inventory IDs in plan');
  assert.strictEqual(statusOutput.plan.selection.profileId, 'common');
  assert.deepStrictEqual(statusOutput.plan.selectedIds, statusOutput.plan.distribution.entries.map((entry) => entry.stableId));
  assert.notStrictEqual(statusOutput.lifecycle.verdict, 'NOT_RUN');
});

test('Cursor agent additions and dangling surface membership fail closed before a plan is accepted', () => {
  const arbitrary = invoke(['cursor', 'plan', '--scope', 'project', '--agent', '../../unowned', '--json']);
  assert.strictEqual(arbitrary.status, 2, arbitrary.stderr);
  assert.strictEqual(json(arbitrary).diagnostics[0].code, 'UNSUPPORTED_AGENT_SELECTION');

  const lifecycle = require('../scripts/lib/dhpk-install-lifecycle');
  const malformed = { skills: [], modules: [], surface_membership: { 'codex-sync': ['missing'] } };
  const request = lifecycle.parseRequest(['codex-sync', 'plan', '--scope', 'project']);
  const result = lifecycle.execute(request, malformed);
  assert.strictEqual(result.lifecycle.verdict, 'BLOCKED');
  assert.strictEqual(result.diagnostics[0].code, 'DANGLING_SURFACE_MEMBERSHIP');
});

test('lifecycle aggregate codes stay separate from EvidenceResult verdicts', () => {
  const lifecycle = require('../scripts/lib/dhpk-install-lifecycle');
  assert.deepStrictEqual(lifecycle.LIFECYCLE_VERDICTS, ['INSTALL_PASS', 'CONSUMER_BLOCKED', 'NOT_RUN', 'BLOCKED']);
  assert.throws(
    () => lifecycle.createLifecycleResult({ lifecycleVerdict: 'PASS' }),
    /lifecycle verdict/i,
  );
});

test('help flags, zero args, and valid prefixes emit canonical usage on stdout without mutation', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-install-help-'));
  try {
    const runners = [
      ['bin/dhpk-install', (args) => invoke(args, { cwd: project })],
      ['bin/dhpk install', (args) => invokeViaDhpk(args, { cwd: project })],
    ];
    for (const [name, runCli] of runners) {
      for (const args of [[], ['--help'], ['-h']]) {
        const result = runCli(args);
        const label = `${name} ${args.join(' ') || '(no args)'}`;
        assert.strictEqual(result.status, 0, `${label}: ${result.stderr}`);
        assert.strictEqual(result.stderr, '', label);
        assert.match(result.stdout, /^usage: dhpk install <surface> <action> \[options\]/m, label);
        assert.match(result.stdout, /dhpk install --recover/, label);
        assert.match(result.stdout, /surfaces: claude \| codex-sync \| codex-native \| agent-plugin \| cursor \| agy-plugin/, label);
        assert.match(result.stdout, /actions: plan \| install \| verify \| update \| uninstall \| status/, label);
      }
      const validPrefixes = [
        ['--recover', '--help'],
        ['--recover', '-h'],
        ['--recover', '--json', '--help'],
        ['codex-sync', '--help'],
        ['codex-sync', '-h'],
        ['claude', 'plan', '--help'],
        ['cursor', 'plan', '--help'],
        ['cursor', 'plan', '--scope', 'project', '--help'],
        ['cursor', 'plan', '--scope', 'project', '-h'],
      ];
      for (const args of validPrefixes) {
        const result = runCli(args);
        const label = `${name} ${args.join(' ')}`;
        assert.strictEqual(result.status, 0, `${label}: ${result.stderr}`);
        assert.strictEqual(result.stderr, '', label);
        assert.match(result.stdout, /^usage: dhpk install /m, label);
      }
      const invalidWithHelp = [
        ['help'],
        ['cursor', 'help'],
        ['--bogus', '--help'],
        ['bogus', '--help'],
        ['--recover', '--bogus', '--help'],
        ['--recover', '--project-root', '--help'],
        ['--scope', '--help'],
        ['cursor', 'plan', '--scope', '--help'],
        ['cursor', 'plan', '--scope', '-h'],
        ['cursor', 'bogus', '--help'],
        ['cursor', 'plan', '--bogus', '--help'],
        ['cursor', 'plan', '--profile', 'full', '--help'],
      ];
      for (const args of invalidWithHelp) {
        const result = runCli(args);
        const label = `${name} ${args.join(' ')}`;
        assert.strictEqual(result.status, 64, label);
        assert.strictEqual(result.stdout, '', label);
        assert.match(result.stderr, /^dhpk-install: /, label);
      }
    }
    assert.deepStrictEqual(fs.readdirSync(project), []);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('uninstall reports an invalid host directory without treating it as absent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-host-file-'));
  try {
    for (const surface of ['codex-sync', 'cursor']) {
      const file = path.join(root, surface === 'cursor' ? '.cursor' : '.codex');
      fs.writeFileSync(file, 'owned');
      const result = invoke([surface, 'uninstall', '--yes', '--json', '--project-root', root], {
        env: { HOME: root, DHPK_NO_INSTALL_HISTORY: '1' },
      });
      assert.strictEqual(result.status, 2);
      assert.deepStrictEqual(json(result).reasonCodes, ['ENOTDIR']);
      assert.ok(json(result).remediation.length);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), 'owned');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('dhpk-install-lifecycle');
