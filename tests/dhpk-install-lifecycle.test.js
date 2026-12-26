'use strict';

const { test, run, assert } = require('./_lib/tinytest');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ALL_SURFACES, PROJECT_SURFACES } = require('../scripts/lib/dhpk-install-surfaces');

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

test('codex-native JSON plan normalizes the request without mutation and is deterministic', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-install-plan-'));
  try {
    const args = ['codex-native', 'plan', '--scope', 'project', '--json'];
    const first = invoke(args, { cwd: project });
    const second = invoke(args, { cwd: project });
    assert.strictEqual(first.status, 0, first.stderr);
    assert.strictEqual(second.status, 0, second.stderr);
    const firstResult = json(first);
    const secondResult = json(second);
    assert.deepStrictEqual(firstResult.request, {
      surface: 'codex-native', action: 'plan', scope: 'project', mode: 'auto', source: 'local',
      offline: false, dryRun: false, yes: false, json: true, agentProfile: null, agents: [],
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
      const result = invoke(['codex-native', 'plan', '--scope', 'project', ...selector, '--json'], { cwd: project });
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

test('plans expose the shared installation identity and recovery contract', () => {
  const result = invoke(['codex-native', 'plan', '--scope', 'project', '--json']);
  assert.strictEqual(result.status, 0, result.stderr);
  const plan = json(result).plan;
  assert.strictEqual(plan.schema, 'dhpk.installation-plan.v1');
  assert.match(plan.source.version, /^\d+\.\d+\.\d+/);
  assert.deepStrictEqual(plan.target, { surface: 'codex-native', scope: 'project', mode: 'auto' });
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
  const surfaces = ['claude', 'codex-native', 'agent-plugin', 'cursor', 'agy-plugin'];
  assert.deepStrictEqual(inventory.installation_contract.operations, operations);
  assert.deepStrictEqual(Object.keys(inventory.installation_contract.surfaces), ALL_SURFACES);
  assert.ok(Object.isFrozen(ALL_SURFACES) && Object.isFrozen(PROJECT_SURFACES));
  for (const surface of surfaces) {
    const row = inventory.installation_contract.surfaces[surface];
    assert.ok(row && row.adapter && row.support_tier, `${surface} must declare its adapter and support tier`);
    assert.deepStrictEqual(Object.keys(row.operations), operations);
    const result = invoke([surface, 'install', '--scope', surface === 'agy-plugin' ? 'user' : 'project', '--json']);
    assert.strictEqual(result.status, 2, `${surface}: ${result.stderr}`);
    assert.strictEqual(json(result).lifecycle.verdict, 'BLOCKED');
  }
});

test('grok declares only status and is refused before a scope is asked for', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
  const { operations } = inventory.installation_contract.surfaces.grok;
  assert.deepStrictEqual(
    Object.entries(operations).filter(([, state]) => state !== 'BLOCKED'),
    [['status', 'READ_ONLY']],
  );
  const result = invoke(['grok', 'install', '--json']);
  assert.strictEqual(result.status, 64, result.stdout);
  assert.match(result.stderr, /only `status`.*grok plugin update dhpk/);
});

test('non-Cursor plans select actual inventory entries and retain their IDs for status and verify', () => {
  for (const action of ['plan', 'verify']) {
    const result = invoke(['codex-native', action, '--scope', 'project', '--json']);
    assert.strictEqual(result.status, 0, result.stderr);
    const output = json(result);
    assert.ok(output.plan.selectedIds.length > 0, `${action} must select Codex inventory IDs`);
    assert.strictEqual(output.plan.selection.profileId, 'common');
    assert.deepStrictEqual(output.plan.selectedIds, output.plan.distribution.entries.map((entry) => entry.stableId));
    assert.strictEqual(output.lifecycle.verdict, 'NOT_RUN');
  }
  const status = invoke(['codex-native', 'status', '--scope', 'project', '--offline', '--json']);
  assert.strictEqual(status.status, 0, status.stderr);
  const statusOutput = json(status);
  assert.strictEqual(statusOutput.schema, 'dhpk.install-status.v1');
  assert.ok(statusOutput.plan.selectedIds.length > 0, 'status must retain Codex inventory IDs in plan');
  assert.strictEqual(statusOutput.plan.selection.profileId, 'common');
  assert.deepStrictEqual(statusOutput.plan.selectedIds, statusOutput.plan.distribution.entries.map((entry) => entry.stableId));
  assert.notStrictEqual(statusOutput.lifecycle.verdict, 'NOT_RUN');
});

test('dangling surface membership fails closed before a plan is accepted', () => {
  const lifecycle = require('../scripts/lib/dhpk-install-lifecycle');
  const malformed = { skills: [], modules: [], surface_membership: { 'codex-native': ['missing'] } };
  const request = lifecycle.parseRequest(['codex-native', 'plan', '--scope', 'project']);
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
        assert.doesNotMatch(result.stdout, /--recover|codex-sync/, label);
        assert.match(result.stdout, /surfaces: claude \| codex-native \| agent-plugin \| cursor \| agy-plugin/, label);
        assert.match(result.stdout, /actions: plan \| install \| verify \| update \| uninstall \| status/, label);
      }
      const validPrefixes = [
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

run('dhpk-install-lifecycle');
