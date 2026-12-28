'use strict';

const { run, assert } = require('./_lib/tinytest');
const { batchTest: test } = require('./_lib/hookreplay');
const path = require('node:path');
const { HOOKS, readLog, sharedModuleFixture, runModule, runDispatcher } = require('./_lib/pre-commit-staged-paths-helpers');

// --- resolved targets ---

const FIXTURES = Object.fromEntries(Object.keys(HOOKS).map((module) => [module, sharedModuleFixture(module, ['target', 'nested'])]));

function checkResolvedTarget(label, commandOf, extraEnv = () => ({})) {
  for (const [module, hook] of Object.entries(HOOKS)) {
    const fixture = FIXTURES[module];
    const env = { ...fixture.env, ...extraEnv(fixture) };
    const command = commandOf(fixture);
    for (const [route, runCommit, entry] of [['direct', runModule, hook], ['dispatcher', runDispatcher, module]]) {
      const logPath = fixture.logPath(`${label} ${route}`, command);
      const result = runCommit(entry, fixture.repo, logPath, env, command);
      const context = `${module} ${route}: ${command}`;
      assert.strictEqual(result.status, 2, `${context}: ${result.stderr}`);
      assert.doesNotMatch(result.stderr, /blocked: target repository is not a literal path/, context);
      assert.ok(readLog(logPath).length > 0, `${context}: no tool call`);
    }
  }
}

const RESOLVED_COMMIT_TARGETS = [
  ['same-command assignment through git -C', (_repo, target) => `W=${target}; git -C $W commit -m audit`],
  ['same-command assignment through quoted git -C', (_repo, target) => `W=${target}; git -C "$W" add -A && git -C "$W" commit -m audit`],
  ['same-command assignment through cd', (_repo, target) => `W=${target}; cd $W && git commit -m audit`],
  ['same-command assignment through braced git -C', (_repo, target) => `W=${target}; git -C \${W} commit -m audit`],
  ['same-command assignment through env -C', (_repo, target) => `W=${target}; env -C $W git commit -m audit`],
  ['same-command assignment through env --chdir', (_repo, target) => `W=${target}; env --chdir=$W git commit -m audit`],
  ['same-command variable with a literal suffix', (_repo, _target, targetParent) => `W=${targetParent}; git -C $W/sub commit -m audit`, 'sub'],
  ['quoted same-command variable with a literal suffix', (_repo, _target, targetParent) => `S=${targetParent}; git -C "$S/sub" commit -m audit`, 'sub'],
  ['braced same-command variable with a literal suffix', (_repo, _target, targetParent) => `S=${targetParent}; git -C \${S}/sub commit -m audit`, 'sub'],
  ['cd same-command variable with a literal suffix', (_repo, _target, targetParent) => `S=${targetParent}; cd $S/sub && git commit -m audit`, 'sub'],
  ['env -C same-command variable with a literal suffix', (_repo, _target, targetParent) => `S=${targetParent}; env -C $S/sub git commit -m audit`, 'sub'],
  ['env --chdir same-command variable with a literal suffix', (_repo, _target, targetParent) => `S=${targetParent}; env --chdir=$S/sub git commit -m audit`, 'sub'],
];

for (const [label, commandFor, targetSuffix] of RESOLVED_COMMIT_TARGETS) {
  const issue = targetSuffix ? '#1907' : '#1892';
  test(`${issue} resolves ${label} commit target for every module hook directly and through dispatch`, () => {
    checkResolvedTarget(label, ({ repo, target, nested, targetParent }) => commandFor(repo, targetSuffix ? nested : target, targetParent));
  });
}

const RESOLVED_TILDE_COMMIT_TARGETS = [
  ['cd tilde target', (_repo, target) => `cd ~/${path.basename(target)} && git commit -m audit`],
  ['git -C tilde target', (_repo, target) => `git -C ~/${path.basename(target)} commit -m audit`],
];

for (const [label, commandFor] of RESOLVED_TILDE_COMMIT_TARGETS) {
  test(`#1892 still resolves ${label} commit target`, () => {
    checkResolvedTarget(label, ({ repo, target }) => commandFor(repo, target), ({ target }) => ({ HOME: path.dirname(target) }));
  });
}

// --- unresolved targets ---

const UNRESOLVED_TARGETS_FIXTURES = Object.fromEntries(Object.keys(HOOKS).map((module) => [module, sharedModuleFixture(module, ['repo'])]));

function checkWithoutToolCall(label, commandOf, checkResult) {
  for (const [module, hook] of Object.entries(HOOKS)) {
    const fixture = UNRESOLVED_TARGETS_FIXTURES[module];
    const command = commandOf(fixture);
    for (const [route, runCommit, entry] of [['direct', runModule, hook], ['dispatcher', runDispatcher, module]]) {
      const logPath = fixture.logPath(`${label} ${route}`, command);
      const context = `${module} ${route}: ${command}`;
      checkResult(runCommit(entry, fixture.repo, logPath, fixture.env, command), context);
      assert.deepStrictEqual(readLog(logPath), [], `${context}: tool calls`);
    }
  }
}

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
    checkWithoutToolCall(label, ({ repo, target }) => commandFor(repo, target), (result, context) => {
      assert.strictEqual(result.status, 2, `${context}: ${result.stderr}`);
      assert.match(result.stderr, /blocked:/, context);
    });
  });
}

const SKIPPED_COMMIT_TARGETS = [
  ['cwd after mkdir', 'mkdir sub && cd sub && git commit -m audit'],
  ['missing -C work tree', 'git -C /nonexistent-dir-xyz commit -m x'],
  ['init before commit', 'mkdir -p /nonexistent-1908/new && cd /nonexistent-1908/new && git init -q && git commit -q --allow-empty -m init'],
];

for (const [label, command] of SKIPPED_COMMIT_TARGETS) {
  test(`#1908 ${label} skips every module hook directly and through dispatch`, () => {
    checkWithoutToolCall(label, () => command, (result, context) => {
      assert.strictEqual(result.status, 0, `${context}: ${result.stderr}`);
      assert.doesNotMatch(result.stderr, /blocked:/, context);
    });
  });
}

run('pre-commit-staged-paths-targets');
