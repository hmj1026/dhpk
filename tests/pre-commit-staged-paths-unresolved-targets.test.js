'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { mkRepo, rmRepo } = require('./_lib/hookharness');
const {
  HOOKS,
  readLog,
  prepareModuleRepo,
  installModuleTools,
  runModule,
  runDispatcher,
} = require('./_lib/pre-commit-staged-paths-helpers');

const UNRESOLVED_COMMIT_TARGETS = [
  ['same-command variable pushd', (_repo, target) => `W=${target}; pushd $W >/dev/null; git commit -m audit`],
  ['same-command variable suffix through pushd', () => 'S=/abs; pushd $S/x; git commit -m audit'],
  ['relative same-command directory assignment', () => 'W=rel/dir; git -C $W commit -m audit'],
  ['relative same-command directory assignment with suffix', () => 'S=rel; git -C $S/x commit -m audit'],
  ['unset same-command directory variable', () => 'git -C $UNSET_DIR_1892 commit -m audit'],
  ['non-literal same-command directory assignment', () => 'W=$(pwd); git -C $W commit -m audit'],
  ['rebound same-command directory variable', () => 'W=/a; W=/b; git -C $W commit -m audit'],
  ['rebound same-command directory assignment with suffix', () => 'S=/a; S=/b; git -C $S/x commit -m audit'],
  ['parent traversal in same-command directory suffix', () => 'S=/abs; git -C $S/../x commit -m audit'],
  ['glob in same-command directory suffix', () => 'S=/abs; git -C $S/*/x commit -m audit'],
  ['GIT_INDEX_FILE', (repo) => `GIT_INDEX_FILE=${repo}/.git/alt-index git commit -m audit`],
  ['GIT_DIR', (repo) => `GIT_DIR=${repo}/.git git commit -m audit`],
  ['GIT_WORK_TREE', (repo) => `GIT_WORK_TREE=${repo} git commit -m audit`],
  ['git-dir and work-tree equals options', (_repo, target) => `git --git-dir=${target}/.git --work-tree=${target} commit -m y`],
  ['git-dir and work-tree separate options', (_repo, target) => `git --git-dir ${target}/.git --work-tree ${target} commit -m y`],
  ['git-dir equals option', (_repo, target) => `git --git-dir=${target}/.git commit -m y`],
  ['git-dir separate option', (_repo, target) => `git --git-dir ${target}/.git commit -m y`],
  ['work-tree equals option', (_repo, target) => `git --work-tree=${target} commit -m y`],
  ['work-tree separate option', (_repo, target) => `git --work-tree ${target} commit -m y`],
  ['GIT_CONFIG_GLOBAL', (repo) => `GIT_CONFIG_GLOBAL=${repo}/global.gitconfig git commit -m audit`],
];

for (const [label, commandFor] of UNRESOLVED_COMMIT_TARGETS) {
  test(`#1892 ${label} commit target blocks every module hook directly and through dispatch`, () => {
    for (const [module, hook] of Object.entries(HOOKS)) {
      const repo = mkRepo({ prefix: 'dhpk-staged-target-' });
      const target = mkRepo({ prefix: 'dhpk-staged-target-' });
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-staged-target-bin-'));
      const logPath = path.join(repo, 'calls.log');
      try {
        prepareModuleRepo(repo, module);
        prepareModuleRepo(target, module);
        const env = installModuleTools(repo, module, bin, logPath);
        const command = commandFor(repo, target);
        const direct = runModule(hook, repo, logPath, env, command);
        assert.strictEqual(direct.status, 2, `${module} direct: ${command}: ${direct.stderr}`);
        assert.match(direct.stderr, /blocked:/, `${module} direct: ${command}`);
        assert.deepStrictEqual(readLog(logPath), [], `${module} direct tool calls: ${command}`);

        fs.writeFileSync(logPath, '');
        const dispatched = runDispatcher(module, repo, logPath, env, command);
        assert.strictEqual(dispatched.status, 2, `${module} dispatcher: ${command}: ${dispatched.stderr}`);
        assert.match(dispatched.stderr, /blocked:/, `${module} dispatcher: ${command}`);
        assert.deepStrictEqual(readLog(logPath), [], `${module} dispatcher tool calls: ${command}`);
      } finally {
        rmRepo(repo);
        rmRepo(target);
        fs.rmSync(bin, { recursive: true, force: true });
      }
    }
  });
}

const SKIPPED_COMMIT_TARGETS = [
  ['cwd after mkdir', 'mkdir sub && cd sub && git commit -m audit'],
  ['missing -C work tree', 'git -C /nonexistent-dir-xyz commit -m x'],
  ['init before commit', 'mkdir -p /nonexistent-1908/new && cd /nonexistent-1908/new && git init -q && git commit -q --allow-empty -m init'],
];

for (const [label, command] of SKIPPED_COMMIT_TARGETS) {
  test(`#1908 ${label} skips every module hook directly and through dispatch`, () => {
    for (const [module, hook] of Object.entries(HOOKS)) {
      const repo = mkRepo({ prefix: 'dhpk-staged-target-' });
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-staged-target-bin-'));
      const logPath = path.join(repo, 'calls.log');
      try {
        prepareModuleRepo(repo, module);
        const env = installModuleTools(repo, module, bin, logPath);
        for (const [route, runHook, entry] of [['direct', runModule, hook], ['dispatcher', runDispatcher, module]]) {
          const result = runHook(entry, repo, logPath, env, command);
          const context = `${module} ${route}: ${command}`;
          assert.strictEqual(result.status, 0, `${context}: ${result.stderr}`);
          assert.doesNotMatch(result.stderr, /blocked:/, context);
          assert.deepStrictEqual(readLog(logPath), [], context);
        }
      } finally {
        rmRepo(repo);
        fs.rmSync(bin, { recursive: true, force: true });
      }
    }
  });
}

run('pre-commit-staged-paths-unresolved-targets');
