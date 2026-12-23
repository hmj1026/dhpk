'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { setup, runLifecycle, runCli, writeFile } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const lifecycle = require('../scripts/lib/dhpk-install-lifecycle');

const SURFACES = ['codex-sync', 'cursor'];

function shellWords(command) {
  const split = spawnSync('python3', ['-c', 'import json, shlex, sys; print(json.dumps(shlex.split(sys.stdin.read())))'], {
    input: command,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.strictEqual(split.status, 0, split.stderr || command);
  return JSON.parse(split.stdout);
}

function printedCommands(value, commands = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) printedCommands(item, commands);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if ((key === 'command' || key === 'restoreCommand')
          && typeof item === 'string' && item.startsWith('dhpk-install ')) commands.add(item);
      printedCommands(item, commands);
    }
  }
  return commands;
}

function quotedProject(env) {
  const project = path.join(env.root, "project's files");
  fs.renameSync(env.project, project);
  env.project = project;
  return env;
}

function cloneProject(source) {
  const env = quotedProject(setup('command'));
  fs.cpSync(source.project, env.project, { recursive: true, verbatimSymlinks: true });
  return env;
}

function scenarioReport(env, surface, scenario) {
  const hostDir = surface === 'cursor' ? '.cursor' : '.codex';
  const receiptPath = path.join(env.project, hostDir, '.dhpk-installed.json');
  if (scenario === 'stale receipt') {
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    fs.writeFileSync(receiptPath, `${JSON.stringify({ ...receipt, selectionFingerprint: 'stale' })}\n`);
    return runLifecycle(env, [surface, 'plan', '--mode', 'symlink', '--skill', 'merge-prep']);
  } else if (scenario === 'missing ledger') {
    fs.rmSync(path.join(env.project, '.agents', '.dhpk-installed.json'));
  } else if (scenario === 'receipt without fingerprint_algorithm') {
    const { fingerprint_algorithm: _omitted, ...receipt } = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt)}\n`);
    return runLifecycle(env, [surface, 'update', '--yes']);
  }
  if (scenario !== 'failed reset') return runLifecycle(env, [surface, 'status', '--offline']);
  let receiptRemoved = false;
  const reset = runLifecycle(env, [surface, 'update', '--reset', '--yes'], {
    installerHooks: {
      afterStep(step) {
        if (receiptRemoved && step === 1) throw new Error(`${surface} reinstall fails`);
        receiptRemoved = receiptRemoved || !fs.existsSync(receiptPath);
      },
    },
  });
  assert.strictEqual(reset.exitCode, 2, `${surface} failed reset: ${JSON.stringify(reset.reasonCodes)}`);
  assert.match(reset.rows[0].restoreCommand || '', new RegExp(`^dhpk-install ${surface} install --mode symlink --skill merge-prep --yes `));
  return reset;
}

function executePrintedCommand(source, command, label) {
  const words = shellWords(command);
  assert.strictEqual(words[0], 'dhpk-install', `${label}: ${command}`);
  const projectIndex = words.indexOf('--project-root');
  assert.ok(projectIndex >= 0 && words[projectIndex + 1], `${label}: missing project root in ${command}`);
  assert.strictEqual(words[projectIndex + 1], source.project, `${label}: ${command}`);
  // runLifecycle supplies the copied root before calling parseRequest and execute.
  const args = [...words.slice(1, projectIndex), ...words.slice(projectIndex + 2)];
  const report = runLifecycle(cloneProject(source), args);
  assert.doesNotMatch(JSON.stringify(report), /"NOT_IMPLEMENTED"/, `${label}: ${command}`);
}

test('printed project-sync commands parse and reach a handler for each receipt state', () => {
  for (const surface of SURFACES) {
    const base = quotedProject(setup(`printed-${surface}`));
    const installed = runLifecycle(base, [surface, 'install', '--mode', 'symlink', '--skill', 'merge-prep', '--yes']);
    assert.strictEqual(installed.exitCode, 0, `${surface}: ${JSON.stringify(installed.reasonCodes)}`);
    for (const command of printedCommands(installed)) executePrintedCommand(base, command, surface);
    for (const scenario of ['failed reset', 'healthy', 'stale receipt', 'missing ledger', 'receipt without fingerprint_algorithm']) {
      const env = cloneProject(base);
      for (const command of printedCommands(scenarioReport(env, surface, scenario))) {
        executePrintedCommand(env, command, `${surface} ${scenario}`);
      }
    }
  }
});

test('a skill selection cannot uninstall an entire project sync', () => {
  for (const surface of SURFACES) {
    const env = setup(`uninstall-${surface}`);
    const installed = runLifecycle(env, [surface, 'install', '--mode', 'symlink', '--skill', 'merge-prep', '--yes']);
    assert.strictEqual(installed.exitCode, 0);
    const before = snapshotTree(env.project);
    const result = runCli([surface, 'uninstall', '--skill', 'merge-prep', '--yes', '--project-root', env.project], env);
    assert.strictEqual(result.status, 64, result.stderr);
    assert.match(result.stderr, /--skill/);
    assert.strictEqual(snapshotTree(env.project), before);
  }
});

test('surface help lists reset after the read-only actions', () => {
  for (const surface of ['claude', 'codex-native', 'agy-plugin']) {
    const lines = lifecycle.helpFor({ surface }).split('\n');
    assert.strictEqual(lines[lines.findIndex((line) => line.startsWith('actions:')) + 1],
      `reset: dhpk install ${surface} update --reset [--purge] [--dry-run] [--yes]`);
  }
});

test('removed actions and unhandled project-sync options fail before changing a project', () => {
  for (const [args, message] of [
    [['rollback', '--yes'], "unknown action 'rollback'"],
    [['recover', '--dry-run'], '--dry-run'],
    [['recover', '--skill', 'merge-prep'], '--skill'],
    [['install', '--standalone', 'flow-guide', '--yes'], '--standalone'],
    [['update', '--agent', 'architect', '--yes'], '--agent'],
  ]) {
    const env = setup(`refuse-${args[0]}`);
    const lock = path.join(env.project, '.agents', '.dhpk-install.lock');
    if (args[0] === 'recover') writeFile(lock, '{"pid":99999999}\n');
    const before = snapshotTree(env.project);
    const result = runCli(['cursor', ...args, '--json', '--project-root', env.project], env);
    assert.strictEqual(result.status, 64, result.stderr);
    assert.ok(result.stderr.includes(message), result.stderr);
    assert.strictEqual(snapshotTree(env.project), before);
    if (args[0] === 'recover') assert.ok(fs.existsSync(lock));
  }

  for (const surface of SURFACES) {
    assert.throws(() => lifecycle.parseRequest([surface, 'recover', '--skill=merge-prep']), /--skill/);
    for (const action of ['install', 'update', 'uninstall', 'recover']) {
      for (const option of [['--standalone', 'flow-guide'], ['--agent', 'architect'], ['--agent-profile', 'extended']]) {
        assert.throws(
          () => lifecycle.parseRequest([surface, action, ...option, '--yes', '--json']),
          new RegExp(option[0]),
          `${surface} ${action} ${option[0]}`,
        );
      }
    }
  }
});

run('dhpk-install-printed-commands');
