'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { materializeAgyPluginPackage } = require('../scripts/lib/agy-plugin-package');
const { installAgyPlugin } = require('../scripts/lib/agy-plugin-install');
const { inspectStatus } = require('../scripts/lib/dhpk-install-status');
const { consumerVerifyReport } = require('../scripts/lib/dhpk-install-consumer-verify');

const ROOT = path.join(__dirname, '..');
const INVENTORY = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
const SOURCE_VERSION = '0.103.0'; // dhpk:historical-version-fixture
const COMMIT = 'b'.repeat(40);
const inventory = {
  schema: 'dhpk.distribution-inventory.v2',
  skills: [{ id: 'sample', path: 'skills/dhpk-sample', surfaces: ['agy-plugin'] }],
  modules: [],
  surface_membership: { 'agy-plugin': ['sample'] },
  agy_plugin: { agents: ['sample.md'], rules: ['rules/sample.md'] },
};

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function setup(label) {
  const dir = fs.realpathSync(makeTempDir(`dhpk-2368-${label}-`));
  const root = path.join(dir, 'source root');
  const home = path.join(dir, 'home');
  const project = path.join(dir, 'project');
  fs.mkdirSync(path.join(root, 'manifests'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  writeFile(path.join(root, 'manifests', 'distribution-inventory.json'), JSON.stringify(INVENTORY));
  return { dir, root, home, project };
}

function buildPackage(env, name, version) {
  const source = path.join(env.dir, `${name}-source`);
  const output = name === 'on-demand'
    ? path.join(env.root, 'dist', 'on-demand', 'dhpk-agy')
    : path.join(env.dir, `${name}-package`);
  writeFile(path.join(source, 'agents', 'sample.md'), '---\nname: sample\ndescription: Sample\ntools: ["view_file"]\nmodel: inherit\n---\n\n# Agent\n');
  writeFile(path.join(source, 'rules', 'sample.md'), '# Rule\n');
  writeFile(path.join(source, 'skills', 'dhpk-sample', 'SKILL.md'), '---\nname: dhpk-sample\ndescription: Sample\n---\n# Skill\n');
  materializeAgyPluginPackage({
    root: source,
    inventory,
    outDir: output,
    version,
    sourceVersion: version,
    sourceCommit: COMMIT,
  });
  return output;
}

function installVersion(env, version) {
  const sourceRoot = buildPackage(env, `installed-${version}`, version);
  const targetRoot = path.join(env.home, '.gemini', 'config', 'plugins', 'dhpk');
  installAgyPlugin({ sourceRoot, targetRoot, mode: 'install' });
}

function status(env, sourceVersion = SOURCE_VERSION) {
  return inspectStatus({
    request: {
      surface: 'agy-plugin', action: 'status', all: false, offline: true,
      strict: true, json: true, projectRoot: env.project,
    },
    root: env.root,
    inventory,
    profiles: { profiles: {} },
    sourceVersion,
    env: { HOME: env.home, CODEX_HOME: path.join(env.home, '.codex') },
  });
}

function agyFinding(report) {
  return report.diagnostics.find((finding) => finding.surface === 'agy-plugin');
}

test('current on-demand package reports all AGY versions without a build step', () => {
  const env = setup('current');
  buildPackage(env, 'on-demand', SOURCE_VERSION);
  installVersion(env, '0.101.0');
  const report = status(env);
  const surface = report.surfaces['agy-plugin'];
  const finding = agyFinding(report);
  assert.strictEqual(finding.code, 'SURFACE_STALE');
  assert.strictEqual(surface.scopes.user.onDemandPackage.state, 'CURRENT');
  assert.strictEqual(surface.scopes.user.onDemandPackage.version, SOURCE_VERSION);
  assert.ok(surface.scopes.user.onDemandPackage.path.endsWith('/dist/on-demand/dhpk-agy'));
  assert.match(finding.message, /installed 0\.101\.0/);
  assert.match(finding.message, /on-demand 0\.103\.0/);
  assert.match(finding.message, /source 0\.103\.0/);
  assert.strictEqual(surface.remediation.length, 1);
  assert.match(surface.remediation[0].command, /install-agy-plugin\.js'? update/);
  assert.ok(!surface.remediation.some((entry) => /distribution build/.test(`${entry.summary} ${entry.command || ''}`)));
});

test('stale on-demand package puts build before update in the upgrade plan', () => {
  const env = setup('stale');
  buildPackage(env, 'on-demand', '0.101.0');
  installVersion(env, '0.101.0');
  const report = status(env);
  const packageState = report.surfaces['agy-plugin'].scopes.user.onDemandPackage;
  assert.strictEqual(packageState.state, 'STALE');
  assert.strictEqual(packageState.version, '0.101.0');
  assert.strictEqual(agyFinding(report).code, 'VERSION_DRIFT');
  assert.match(agyFinding(report).message, /installed(?: version)? 0\.101\.0/);
  assert.match(agyFinding(report).message, /on-demand 0\.101\.0/);
  assert.match(agyFinding(report).message, /source(?: version)? 0\.103\.0/);
  const entries = report.surfaces['agy-plugin'].remediation;
  assert.strictEqual(entries[0].command, `'${env.root}/bin/dhpk' distribution build agy-plugin --json`);
  assert.match(entries[1].command, /install-agy-plugin\.js'? update/);
  const verification = consumerVerifyReport(report, { upgradePlan: true });
  const steps = verification.upgradePlan.steps.filter((step) => step.surface === 'agy-plugin');
  assert.strictEqual(steps[0].command, entries[0].command);
  assert.strictEqual(steps[0].expectedExit, 0);
  assert.match(steps[1].command, /install-agy-plugin\.js'? update/);
  assert.strictEqual(steps[1].expectedExit, 0);
});

test('missing or invalid on-demand package is unavailable for remediation and names build first', () => {
  for (const kind of ['absent', 'invalid-json', 'no-version', 'unreadable']) {
    const env = setup(kind);
    if (kind !== 'absent') {
      const packageRoot = path.join(env.root, 'dist', 'on-demand', 'dhpk-agy');
      if (kind === 'invalid-json') writeFile(path.join(packageRoot, 'plugin.json'), '{not-json}\n');
      if (kind === 'no-version') writeFile(path.join(packageRoot, 'plugin.json'), '{"name":"dhpk-agy"}\n');
      if (kind === 'unreadable') {
        fs.mkdirSync(packageRoot, { recursive: true });
        fs.symlinkSync(path.join(packageRoot, 'missing-plugin.json'), path.join(packageRoot, 'plugin.json'));
      }
    }
    installVersion(env, '0.101.0');
    const report = status(env);
    const packageState = report.surfaces['agy-plugin'].scopes.user.onDemandPackage;
    assert.strictEqual(packageState.state, kind === 'absent' ? 'ABSENT' : 'UNAVAILABLE');
    const build = report.surfaces['agy-plugin'].remediation[0];
    if (kind !== 'absent') {
      assert.match(build.summary, /inspect.*directory.*move.*away.*refus/i);
      assert.doesNotMatch(build.command, /rm |delete/);
    }
    assert.match(build.command, /distribution build agy-plugin/);
    assert.match(build.summary, /package|version|build/i);
    assert.match(report.surfaces['agy-plugin'].remediation[1].command, /install-agy-plugin\.js'? update/);
  }
});

run('dhpk-install-status-agy-on-demand');
