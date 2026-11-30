'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { completeSurfaceRemediation } = require('../scripts/lib/dhpk-install-status-remediation');
const { inspectStatus } = require('../scripts/lib/dhpk-install-status');
const { fingerprint } = require('../scripts/lib/distribution-projection-contract');
const { materializeAgyPluginPackage } = require('../scripts/lib/agy-plugin-package');
const { runInstaller, projectRoot } = require('./_lib/install-codex-skills-fixtures');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const AGY_CLI = path.join(ROOT, 'scripts', 'ci', 'install-agy-plugin.js');

function invoke(args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' });
}

function agyPackage(root) {
  const source = path.join(root, 'source');
  const output = path.join(root, 'package');
  fs.mkdirSync(path.join(source, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(source, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(source, 'skills', 'sample'), { recursive: true });
  fs.writeFileSync(path.join(source, 'agents', 'sample.md'), '---\nname: sample\ndescription: Sample\ntools: []\nmodel: inherit\n---\n');
  fs.writeFileSync(path.join(source, 'rules', 'sample.md'), '# Rule\n');
  fs.writeFileSync(path.join(source, 'skills', 'sample', 'SKILL.md'), '---\nname: sample\ndescription: Sample\n---\n');
  materializeAgyPluginPackage({
    root: source,
    inventory: { schema: 'dhpk.distribution-inventory.v2', skills: [{ id: 'sample', path: 'skills/sample', surfaces: ['agy-plugin'] }], modules: [], surface_membership: { 'agy-plugin': ['sample'] }, agy_plugin: { agents: ['sample.md'], rules: ['rules/sample.md'] } },
    outDir: output, version: '0.0.1', sourceVersion: '0.0.1', sourceCommit: 'a'.repeat(40),
  });
  return output;
}

function runProjectHook(surface, project) {
  if (surface === 'codex-sync') return runInstaller(project, ['--copy', '--force'], ROOT);
  return spawnSync('bash', [path.join(ROOT, 'scripts', 'hooks', 'install-cursor-harness.sh'), '--copy', '--force'], {
    cwd: project, encoding: 'utf8', env: { ...process.env, DHPK_INSTALLER_ROOT: ROOT },
  });
}

test('Agent Plugin and AGY help list the supported read-only wrapper actions', () => {
  for (const surface of ['agent-plugin', 'agy-plugin']) {
    const result = invoke([surface, '--help']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`usage: dhpk install ${surface}`));
    assert.match(result.stdout, /^actions: plan \| verify \| status$/m);
  }
});

test('unsupported writes remain parseable and return structured blocking results', () => {
  for (const args of [['agent-plugin', 'update', '--scope', 'user', '--json'], ['agy-plugin', 'update', '--json']]) {
    const result = invoke(args);
    assert.strictEqual(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.lifecycle.verdict, 'BLOCKED');
    assert.ok(report.diagnostics.some((diagnostic) => diagnostic.code === 'NOT_IMPLEMENTED'));
  }
});

test('project sync help advertises the migration flag', () => {
  const result = invoke(['codex-sync', '--help']);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /--migrate/);
});

test('project sync migration flag is accepted by the wrapper', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-route-migrate-'));
  fs.mkdirSync(path.join(project, '.git'));
  try {
    const result = invoke(['codex-sync', 'update', '--migrate', '--update', '--dry-run', '--project-root', project, '--json']);
    assert.notStrictEqual(result.status, 64, result.stderr);
    assert.ok(!/unknown option '--migrate'/.test(result.stderr), result.stderr);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('agent-plugin version drift remediation names the linked checkout rebuild', () => {
  const report = completeSurfaceRemediation({
    surface: 'agent-plugin',
    diagnostics: [{ code: 'VERSION_DRIFT', severity: 'drift', affectedPaths: [] }],
    remediation: [],
  }, { projectRoot: '/tmp/project', root: ROOT });
  assert.ok(report.remediation.some((entry) => /matrix/.test(entry.summary)));
});

test('AGY and Agent Plugin plans carry supported-route remediation', () => {
  for (const surface of ['agy-plugin', 'agent-plugin']) {
    const result = invoke([surface, 'plan', ...(surface === 'agent-plugin' ? ['--scope', 'user'] : []), '--json']);
    assert.strictEqual(result.status, 0, `${surface}: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.ok(report.remediation.length > 0, `${surface}: ${result.stdout}`);
    if (surface === 'agy-plugin') assert.ok(report.remediation.some((entry) => /install-agy-plugin.js plan/.test(entry.command || '')));
    else assert.ok(report.remediation.some((entry) => /matrix/.test(entry.summary)));
  }
});

test('AGY drift remediation names a runnable read-only package preview', () => {
  const report = completeSurfaceRemediation({
    surface: 'agy-plugin',
    diagnostics: [{ code: 'VERSION_DRIFT', severity: 'drift', affectedPaths: [] }],
    remediation: [],
  }, { projectRoot: '/tmp/project', root: ROOT });
  const preview = report.remediation.find((entry) => entry.command && entry.command.includes('install-agy-plugin.js plan'));
  assert.ok(preview, JSON.stringify(report.remediation));
});

test('AGY emitted preview command executes successfully on an isolated package', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-agy-remediation-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  fs.symlinkSync(path.join(ROOT, 'scripts'), path.join(root, 'scripts'), 'dir');
  const packageRoot = agyPackage(root);
  const source = path.join(root, 'dist', 'on-demand', 'dhpk-agy');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.cpSync(packageRoot, source, { recursive: true });
  try {
    const report = completeSurfaceRemediation({
      surface: 'agy-plugin',
      diagnostics: [{ code: 'VERSION_DRIFT', severity: 'drift', affectedPaths: [] }],
      remediation: [],
    }, { projectRoot: path.join(root, 'project'), root });
    const command = report.remediation.find((entry) => entry.command && entry.command.includes('install-agy-plugin.js plan')).command;
    const commandParts = command.match(/^node (\S+) plan --source (\S+) --json$/);
    assert.ok(commandParts, command);
    const result = spawnSync(process.execPath, [commandParts[1], 'plan', '--source', commandParts[2], '--json'], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, '.state') },
    });
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AGY preview is runnable and does not write an absent target', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-agy-preview-'));
  const home = path.join(root, 'home');
  const target = path.join(root, 'target');
  fs.mkdirSync(home);
  const source = agyPackage(root);
  const before = fs.readFileSync(path.join(source, 'provenance.json'), 'utf8');
  try {
    const result = spawnSync(process.execPath, [AGY_CLI, 'plan', '--source', source, '--target', target, '--json'], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, '.state') },
    });
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.action, 'plan');
    assert.ok(!fs.existsSync(target), 'plan must not create the target');
    assert.strictEqual(fs.readFileSync(path.join(source, 'provenance.json'), 'utf8'), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('both project-sync surfaces execute migration without touching an unowned file', () => {
  for (const surface of ['codex-sync', 'cursor']) {
    const project = projectRoot();
    const plugin = ROOT;
    const marker = path.join(project, 'consumer-owned.txt');
    fs.writeFileSync(marker, 'keep\n');
    try {
      const hook = runProjectHook(surface, project);
      assert.strictEqual(hook.status, 0, `${surface} setup: ${hook.stdout}\n${hook.stderr}`);
      const receiptPath = surface === 'codex-sync'
        ? path.join(project, '.codex', '.dhpk-installed.json')
        : path.join(project, '.agents', '.dhpk-installed.json');
      const legacy = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      legacy.schema = 'dhpk.project-agent-projection-receipt.v1';
      delete legacy.selectedIdentities;
      delete legacy.emittedIdentities;
      if (Array.isArray(legacy.entries)) {
        legacy.entries = legacy.entries.map(({ entityKind, ...entry }) => entry);
        legacy.sourceFingerprints = Object.fromEntries(legacy.entries.map((entry) => [entry.stableId, entry.sourceFingerprint]));
      }
      legacy.rollback = null;
      delete legacy.receiptFingerprint;
      legacy.receiptFingerprint = fingerprint(legacy);
      fs.writeFileSync(receiptPath, `${JSON.stringify(legacy)}\n`);
      const result = invoke([surface, 'update', '--migrate', '--update', '--dry-run', '--project-root', project, '--json']);
      assert.notStrictEqual(result.status, 64, `${surface}: ${result.stderr}`);
      const migrated = invoke([surface, 'update', '--migrate', '--update', '--project-root', project, '--json']);
      assert.strictEqual(migrated.status, 0, `${surface}: ${migrated.stdout}\n${migrated.stderr}`);
      const migratedReceipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      assert.notStrictEqual(migratedReceipt.schema, 'dhpk.project-agent-projection-receipt.v1');
      assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'keep\n');
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  }
});

test('linked Agent package reports drift, then CURRENT after a real rebuild', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-agent-rebuild-'));
  const checkout = path.join(root, 'checkout');
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const output = path.join(checkout, 'dist', 'on-demand', 'dhpk-agent');
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  try {
    const clone = spawnSync('git', ['clone', '--quiet', ROOT, checkout], { cwd: root, encoding: 'utf8' });
    assert.strictEqual(clone.status, 0, `${clone.stdout}\n${clone.stderr}`);
    const build = spawnSync(path.join(checkout, 'bin', 'dhpk'), ['distribution', 'build', 'agent-plugin', '--output', output, '--version', '0.0.2', '--json'], { cwd: checkout, encoding: 'utf8' });
    assert.strictEqual(build.status, 0, `${build.stdout}\n${build.stderr}`);
    const manifest = path.join(output, 'plugin.json');
    const stale = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    fs.writeFileSync(manifest, `${JSON.stringify({ ...stale, version: '0.0.1' })}\n`);
    const local = path.join(home, '.cursor', 'plugins', 'local');
    fs.mkdirSync(local, { recursive: true });
    fs.symlinkSync(output, path.join(local, 'dhpk-agent'), 'dir');
    const request = { surface: 'agent-plugin', action: 'status', all: false, scope: null, offline: true, strict: false };
    const before = inspectStatus({ request, root: checkout, inventory: require('../manifests/distribution-inventory.json'), sourceVersion: '0.0.2', env: { HOME: home } });
    assert.strictEqual(before.surfaces['agent-plugin'].state, 'DRIFT');
    const rebuild = spawnSync(path.join(checkout, 'bin', 'dhpk'), ['distribution', 'build', 'agent-plugin', '--output', output, '--version', '0.0.2', '--json'], { cwd: checkout, encoding: 'utf8' });
    assert.strictEqual(rebuild.status, 0, `${rebuild.stdout}\n${rebuild.stderr}`);
    const after = inspectStatus({ request, root: checkout, inventory: require('../manifests/distribution-inventory.json'), sourceVersion: '0.0.2', env: { HOME: home } });
    assert.strictEqual(after.surfaces['agent-plugin'].state, 'CURRENT', JSON.stringify(after.surfaces['agent-plugin'].diagnostics));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('installer-route-contract');
