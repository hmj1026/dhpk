'use strict';

// Legacy-link classification by path shape (#1606) and per-host project-scope
// evidence for the shared `.agents/` projection (#1609) in `dhpk-install status`.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
// Top-level entries the Cursor installer needs from a source checkout.
const SOURCE_ENTRIES = [
  'scripts', 'manifests', 'cursor', 'package.json', 'bin', 'skills', 'agents', 'rules', 'docs', '.claude-plugin',
];

function setup(label) {
  const root = fs.realpathSync(makeTempDir(`dhpk-status-${label}-`));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { root, project, home, codexHome: path.join(home, '.codex') };
}

function runCli(cli, args, { home, codexHome, cwd = ROOT }) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env,
      HOME: home,
      CODEX_HOME: codexHome,
      PATH: NODE_BASH_ONLY_PATH,
      XDG_STATE_HOME: path.join(path.dirname(home), 'xdg-state'),
    },
  });
}

function statusReport(surface, env, { cli = CLI, extra = [] } = {}) {
  const res = runCli(cli, [surface, 'status', '--project-root', env.project, '--offline', '--json', ...extra], env);
  assert.ok(res.stdout, `${surface} status produced no stdout: ${res.stderr}`);
  return { exit: res.status, report: JSON.parse(res.stdout).surfaces[surface] };
}

function install(host, env, cli = CLI) {
  const res = runCli(cli, [host, 'install', '--project-root', env.project, '--mode', 'copy', '--yes', '--offline', '--json'], env);
  assert.strictEqual(res.status, 0, `${host} install: ${res.stdout}\n${res.stderr}`);
}

function legacyDiagnostics(report) {
  return report.diagnostics.filter((d) => d.code === 'LEGACY_MIGRATED_LINK');
}

// Link `.claude/skills/<name>` at `target` (created as a directory) and return the legacy diagnostics.
function legacyDiagnosticsForTarget(label, targetFor) {
  const env = setup(label);
  const target = targetFor(env);
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(path.join(env.project, '.claude', 'skills'), { recursive: true });
  fs.symlinkSync(target, path.join(env.project, '.claude', 'skills', 'probe'));
  return legacyDiagnostics(statusReport('claude', env).report);
}

for (const [label, targetFor] of [
  ['marketplace-checkout', (env) => path.join(env.home, '.claude', 'plugins', 'marketplaces', 'dhpk', 'cursor', 'agents')],
  ['plugin-cache', (env) => path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', SOURCE_VERSION, 'skills', 'flow-guide')],
  ['user-agents-plugin-root', (env) => path.join(env.home, '.agents', 'plugins', 'dhpk-agent')],
  ['checkout-portable-core', (env) => path.join(env.root, 'checkout', 'dist', 'plugin', 'skills')],
  ['agy-config-canonical', (env) => path.join(env.home, '.gemini', 'config', 'plugins', 'dhpk')],
  ['cursor-local-plugin', (env) => path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk-agent')],
]) {
  test(`legacy classifier: ${label} target is not a LEGACY_MIGRATED_LINK`, () => {
    const found = legacyDiagnosticsForTarget(label, targetFor);
    assert.deepStrictEqual(found, [], `unexpected legacy diagnostics: ${JSON.stringify(found)}`);
  });
}

for (const [label, targetFor, reason] of [
  ['plugins/dhpk', (env) => path.join(env.root, 'checkout', 'plugins', 'dhpk', 'skills'), 'retired-codex-package-target'],
  ['plugins/dhpk-agent', (env) => path.join(env.root, 'checkout', 'plugins', 'dhpk-agent'), 'legacy-plugins-target'],
  ['plugins/dhpk-agy', (env) => path.join(env.root, 'checkout', 'plugins', 'dhpk-agy'), 'legacy-plugins-target'],
  ['plugins/dhpk-cursor', (env) => path.join(env.root, 'checkout', 'plugins', 'dhpk-cursor', 'skills'), 'legacy-plugins-target'],
  ['generated', (env) => path.join(env.root, 'checkout', 'generated', 'skills', 'flow-guide'), 'legacy-generated-target'],
  ['agy-antigravity-cli', (env) => path.join(env.home, '.gemini', 'antigravity-cli', 'plugins', 'dhpk'), 'legacy-agy-config-target'],
]) {
  test(`legacy classifier: retired ${label} target stays LEGACY_MIGRATED_LINK`, () => {
    const found = legacyDiagnosticsForTarget(`retired-${reason}`, targetFor);
    assert.strictEqual(found.length, 1, `expected one legacy diagnostic: ${JSON.stringify(found)}`);
    assert.ok(found[0].message.includes(`(${reason})`), found[0].message);
  });
}

for (const [label, segments, legacy] of [
  ['retired directory', ['checkout', 'plugins', 'dhpk'], true],
  ['retired symlink target', ['checkout', 'plugins', 'dhpk'], true],
  ['Portable Core', ['checkout', 'dist', 'plugin'], false],
  ['Claude plugin directory', ['home', '.claude', 'plugins', 'dhpk'], false],
  ['user agent plugin directory', ['home', '.agents', 'plugins', 'dhpk-agent'], false],
]) {
  test(`codex-native status classifies the ${label} binding`, () => {
    const env = setup('codex-native-binding');
    const target = path.join(env.root, ...segments);
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(path.join(env.codexHome, 'plugins'), { recursive: true });
    const installPath = label === 'retired symlink target' ? path.join(env.codexHome, 'plugin-link') : target;
    if (installPath !== target) fs.symlinkSync(target, installPath);
    fs.writeFileSync(path.join(env.codexHome, 'plugins', 'installed_plugins.json'), JSON.stringify({
      installed: [{ pluginId: 'dhpk@dhpk', installPath, version: SOURCE_VERSION }],
    }));

    const { report } = statusReport('codex-native', env);
    assert.strictEqual(legacyDiagnostics(report).length, legacy ? 1 : 0);
    assert.strictEqual(report.state, legacy ? 'DRIFT' : 'CURRENT');
    assert.strictEqual(report.remediation.some((entry) => /reinstall.*dist\/plugin/i.test(entry.summary)), legacy);
  });
}

test('agent-plugin status is CURRENT for the documented ~/.cursor/plugins/local link into a marketplace checkout', () => {
  const env = setup('agent-plugin-link');
  const onDemand = path.join(env.home, '.claude', 'plugins', 'marketplaces', 'dhpk', 'dist', 'on-demand', 'dhpk-agent');
  fs.mkdirSync(onDemand, { recursive: true });
  fs.writeFileSync(path.join(onDemand, 'plugin.json'), `${JSON.stringify({ name: 'dhpk-agent', version: SOURCE_VERSION })}\n`);
  const localDir = path.join(env.home, '.cursor', 'plugins', 'local');
  fs.mkdirSync(localDir, { recursive: true });
  fs.symlinkSync(onDemand, path.join(localDir, 'dhpk-agent'));

  const { report } = statusReport('agent-plugin', env);
  assert.deepStrictEqual(report.diagnostics, []);
  assert.strictEqual(report.state, 'CURRENT');
});

test('cursor status agrees with the installer plan for a source checkout under a plugins/ directory', () => {
  const env = setup('cursor-marketplace');
  const checkout = path.join(env.home, '.claude', 'plugins', 'marketplaces', 'dhpk');
  fs.mkdirSync(checkout, { recursive: true });
  for (const entry of SOURCE_ENTRIES) fs.cpSync(path.join(ROOT, entry), path.join(checkout, entry), { recursive: true });
  const cli = path.join(checkout, 'scripts', 'dhpk-install.js');

  const res = runCli(cli, ['cursor', 'install', '--project-root', env.project, '--yes', '--offline', '--json'], env);
  assert.strictEqual(res.status, 0, `cursor install: ${res.stdout}\n${res.stderr}`);
  assert.ok(fs.lstatSync(path.join(env.project, '.cursor', 'agents', 'architect.md')).isSymbolicLink(), 'default install links agents');

  const { exit, report } = statusReport('cursor', env, { cli, extra: ['--strict'] });
  assert.deepStrictEqual(legacyDiagnostics(report), []);
  assert.strictEqual(report.state, 'CURRENT', JSON.stringify(report.diagnostics));
  assert.strictEqual(exit, 0);

  const hook = path.join(checkout, 'scripts', 'hooks', 'install-cursor-harness.sh');
  const plan = spawnSync('bash', [hook, '--plan', '--json'], {
    cwd: env.project,
    encoding: 'utf8',
    env: { ...process.env, HOME: env.home, CODEX_HOME: env.codexHome, PATH: NODE_BASH_ONLY_PATH },
  });
  assert.strictEqual(plan.status, 0, plan.stderr);
  const planReport = JSON.parse(plan.stdout);
  assert.strictEqual(planReport.state, 'current');
  assert.deepStrictEqual(planReport.updates, []);
});

for (const [installed, inspected] of [['codex-sync', 'cursor'], ['cursor', 'codex-sync']]) {
  test(`${inspected} project scope is ABSENT when only ${installed} created the shared .agents/ projection`, () => {
    const env = setup(`${installed}-only`);
    install(installed, env);
    assert.ok(fs.existsSync(path.join(env.project, '.agents', '.dhpk-installed.json')), 'fixture needs the shared receipt');

    const { exit, report } = statusReport(inspected, env, { extra: ['--strict'] });
    assert.strictEqual(report.scopes.project.installed, false);
    assert.strictEqual(report.scopes.project.resolvedPath, null);
    assert.ok(!report.diagnostics.some((d) => d.code === 'SURFACE_STALE'), JSON.stringify(report.diagnostics));
    assert.strictEqual(report.state, 'ABSENT', JSON.stringify(report.diagnostics));
    assert.strictEqual(exit, 0);
  });
}

test('both hosts installed report CURRENT, and a half-removed host dir with its shared binding stays visible', () => {
  const env = setup('both-hosts');
  install('codex-sync', env);
  install('cursor', env);
  for (const surface of ['cursor', 'codex-sync']) {
    const { report } = statusReport(surface, env);
    assert.strictEqual(report.state, 'CURRENT', `${surface}: ${JSON.stringify(report.diagnostics)}`);
    assert.strictEqual(report.scopes.project.installed, true);
  }

  fs.rmSync(path.join(env.project, '.cursor'), { recursive: true, force: true });
  const { report } = statusReport('cursor', env);
  assert.strictEqual(report.scopes.project.installed, true, 'shared binding keeps the half-removed install visible');
  assert.strictEqual(report.state, 'STALE');
});

for (const [label, corrupt] of [
  ['unparsable', (file) => fs.writeFileSync(file, '{not json')],
  ['symlinked', (file) => fs.symlinkSync(path.join(path.dirname(file), 'missing-receipt'), file)],
]) {
  test(`a ${label} shared receipt stays install evidence and surfaces its diagnostic instead of ABSENT`, () => {
    const env = setup(`${label}-shared-receipt`);
    install('codex-sync', env);
    const receipt = path.join(env.project, '.agents', '.dhpk-installed.json');
    fs.rmSync(receipt);
    corrupt(receipt);

    const { report } = statusReport('cursor', env);
    assert.strictEqual(report.scopes.project.installed, true);
    assert.strictEqual(report.state, 'BLOCKED');
    assert.ok(report.diagnostics.some((d) => d.code === 'INVALID_SHARED_PROJECTION_RECEIPT'), JSON.stringify(report.diagnostics));
  });
}

test('a really stale cursor install still reports STALE', () => {
  const env = setup('stale-cursor');
  install('cursor', env);
  fs.rmSync(path.join(env.project, '.cursor', 'agents', 'architect.md'), { force: true });
  const { report } = statusReport('cursor', env);
  assert.strictEqual(report.state, 'STALE');
  assert.ok(report.diagnostics.some((d) => d.code === 'SURFACE_STALE'), JSON.stringify(report.diagnostics));
});

run('dhpk-install-status-legacy-links');
