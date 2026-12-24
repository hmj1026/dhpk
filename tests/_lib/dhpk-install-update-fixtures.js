'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { assert } = require('./tinytest');
const { makeTempDir } = require('./temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./node-only-path');
const { parseRequest, execute } = require('../../scripts/lib/dhpk-install-lifecycle');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function setup(label) {
  const root = fs.realpathSync(makeTempDir(`dhpk-2242-${label}-`));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  const xdgState = path.join(root, 'xdg-state');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(xdgState, { recursive: true });
  return { root, project, home, binDir, xdgState, codexHome: path.join(home, '.codex') };
}

function fixtureEnv(env) {
  return {
    ...process.env,
    HOME: env.home,
    CODEX_HOME: env.codexHome,
    PATH: env.path || NODE_BASH_ONLY_PATH,
    XDG_STATE_HOME: env.xdgState,
    DHPK_NO_INSTALL_HISTORY: '1',
    ...env.extraEnv,
  };
}

function runLifecycle(env, args, { sourceVersion = SOURCE_VERSION, spawn, installerHooks } = {}) {
  const request = parseRequest([...args, '--project-root', env.project, '--json']);
  const report = execute(request, require('../../manifests/distribution-inventory.json'), {
    root: ROOT,
    profiles: require('../../manifests/install-profiles.json'),
    moduleCatalog: require('../../manifests/module-catalog.json'),
    sourceVersion,
    env: fixtureEnv(env),
    spawn,
    installerHooks,
  });
  assert.notStrictEqual(report.exitCode, 64);
  return report;
}

function updateAll(env, { mode = '--dry-run', ...options } = {}) {
  return runLifecycle(env, ['update', '--all', mode], options);
}

function runCli(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: env.project,
    encoding: 'utf8',
    timeout: 120000,
    env: fixtureEnv(env),
  });
}

function parseJson(result, label) {
  assert.ok(result.stdout, `${label}: empty stdout\nstatus=${result.status}\nstderr:\n${result.stderr}`);
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    assert.fail(`${label}: expected JSON (${error.message})\nstatus=${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
}

function installCodexSync(env) {
  const result = runLifecycle(env, [
    'codex-sync', 'install', '--mode', 'copy', '--offline', '--yes', '--skill', 'merge-prep',
  ]);
  assert.strictEqual(result.exitCode, 0, JSON.stringify(result.diagnostics));
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function syncRow(report) {
  const row = report.rows.find((item) => item.surface === 'codex-sync');
  assert.ok(row, JSON.stringify(report.rows));
  return row;
}

module.exports = { ROOT, SOURCE_VERSION, setup, runLifecycle, updateAll, runCli, parseJson, installCodexSync, writeFile, syncRow };
