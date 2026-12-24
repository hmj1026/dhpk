'use strict';

const { test, run, assert } = require('./_lib/tinytest');

// Legacy-link classification by path shape (#1606) in `dhpk-install status`.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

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

test('agent-plugin status reads the documented ~/.cursor/plugins/local link into a marketplace checkout as retired', () => {
  const env = setup('agent-plugin-link');
  const onDemand = path.join(env.home, '.claude', 'plugins', 'marketplaces', 'dhpk', 'dist', 'on-demand', 'dhpk-agent');
  fs.mkdirSync(onDemand, { recursive: true });
  fs.writeFileSync(path.join(onDemand, 'plugin.json'), `${JSON.stringify({ name: 'dhpk-agent', version: SOURCE_VERSION })}\n`);
  const localDir = path.join(env.home, '.cursor', 'plugins', 'local');
  fs.mkdirSync(localDir, { recursive: true });
  fs.symlinkSync(onDemand, path.join(localDir, 'dhpk-agent'));

  const { report } = statusReport('agent-plugin', env);
  assert.deepStrictEqual(report.diagnostics.map((d) => d.code), ['RETIRED_ROUTE']);
  assert.strictEqual(report.state, 'DRIFT');
});

run('dhpk-install-status-legacy-links');
