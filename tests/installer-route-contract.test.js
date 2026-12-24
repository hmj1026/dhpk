'use strict';

const { test, run, assert } = require('./_lib/tinytest');
require('./_lib/ungated-installer');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { completeSurfaceRemediation } = require('../scripts/lib/dhpk-install-status-remediation');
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

test('Agent Plugin and AGY help list the kept wrapper action', () => {
  for (const surface of ['agent-plugin', 'agy-plugin']) {
    const result = invoke([surface, '--help']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`usage: dhpk install ${surface}`));
    assert.match(result.stdout, /^actions: status$/m);
  }
});

test('unsupported writes remain parseable and return structured blocking results', () => {
  for (const args of [['agent-plugin', 'uninstall', '--scope', 'user', '--json'], ['agy-plugin', 'uninstall', '--json']]) {
    const result = invoke(args);
    assert.strictEqual(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.lifecycle.verdict, 'BLOCKED');
    assert.ok(report.diagnostics.some((diagnostic) => diagnostic.code === 'NOT_IMPLEMENTED'));
  }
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

test('AGY and Agent Plugin plans are refused with the native step', () => {
  for (const surface of ['agy-plugin', 'agent-plugin']) {
    const result = invoke([surface, 'plan', ...(surface === 'agent-plugin' ? ['--scope', 'user'] : []), '--json']);
    assert.strictEqual(result.status, 2, `${surface}: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.deepStrictEqual(report.reasonCodes, ['RETIRED_ROUTE']);
    assert.ok(report.remediation.some((entry) => /dist\/plugin/.test(entry.command || '')), result.stdout);
  }
});

test('AGY drift remediation names the native step, not a package preview', () => {
  const report = completeSurfaceRemediation({
    surface: 'agy-plugin',
    diagnostics: [{ code: 'VERSION_DRIFT', severity: 'drift', affectedPaths: [] }],
    remediation: [],
  }, { projectRoot: '/tmp/project', root: ROOT });
  const commands = report.remediation.map((entry) => entry.command || '');
  assert.ok(commands.some((command) => command.includes('agy plugin install ')), commands.join('\n'));
  assert.ok(!commands.some((command) => command.includes('install-agy-plugin.js')), commands.join('\n'));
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

run('installer-route-contract');
