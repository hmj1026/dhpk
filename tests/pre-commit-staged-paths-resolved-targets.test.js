'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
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
    for (const [module, hook] of Object.entries(HOOKS)) {
      const repo = mkRepo({ prefix: 'dhpk-staged-target-' });
      const targetParent = mkRepo({ prefix: 'dhpk-staged-target-' });
      const target = targetSuffix ? path.join(targetParent, targetSuffix) : targetParent;
      if (targetSuffix) {
        fs.mkdirSync(target, { recursive: true });
        const init = spawnSync('git', ['init', '-q'], { cwd: target });
        assert.strictEqual(init.status, 0, `${module} target git init: ${init.stderr}`);
      }
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-staged-target-bin-'));
      const logPath = path.join(repo, 'calls.log');
      try {
        prepareModuleRepo(repo, module);
        prepareModuleRepo(target, module);
        const env = installModuleTools(target, module, bin, logPath);
        const command = commandFor(repo, target, targetParent);
        const direct = runModule(hook, repo, logPath, env, command);
        assert.strictEqual(direct.status, 2, `${module} direct: ${command}: ${direct.stderr}`);
        assert.doesNotMatch(direct.stderr, /blocked: target repository is not a literal path/, `${module} direct: ${command}`);
        assert.ok(readLog(logPath).length > 0, `${module} direct tool calls: ${command}`);

        fs.writeFileSync(logPath, '');
        const dispatched = runDispatcher(module, repo, logPath, env, command);
        assert.strictEqual(dispatched.status, 2, `${module} dispatcher: ${command}: ${dispatched.stderr}`);
        assert.doesNotMatch(dispatched.stderr, /blocked: target repository is not a literal path/, `${module} dispatcher: ${command}`);
        assert.ok(readLog(logPath).length > 0, `${module} dispatcher tool calls: ${command}`);
      } finally {
        rmRepo(repo);
        rmRepo(targetParent);
        fs.rmSync(bin, { recursive: true, force: true });
      }
    }
  });
}

const RESOLVED_TILDE_COMMIT_TARGETS = [
  ['cd tilde target', (_repo, target) => `cd ~/${path.basename(target)} && git commit -m audit`],
  ['git -C tilde target', (_repo, target) => `git -C ~/${path.basename(target)} commit -m audit`],
];

for (const [label, commandFor] of RESOLVED_TILDE_COMMIT_TARGETS) {
  test(`#1892 still resolves ${label} commit target`, () => {
    for (const [module, hook] of Object.entries(HOOKS)) {
      const repo = mkRepo({ prefix: 'dhpk-staged-target-' });
      const target = mkRepo({ prefix: 'dhpk-staged-target-' });
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-staged-target-bin-'));
      const logPath = path.join(repo, 'calls.log');
      try {
        prepareModuleRepo(repo, module);
        prepareModuleRepo(target, module);
        const env = { ...installModuleTools(target, module, bin, logPath), HOME: path.dirname(target) };
        const command = commandFor(repo, target);
        const direct = runModule(hook, repo, logPath, env, command);
        assert.strictEqual(direct.status, 2, `${module} direct: ${command}: ${direct.stderr}`);
        assert.doesNotMatch(direct.stderr, /blocked: target repository is not a literal path/, `${module} direct: ${command}`);
        assert.ok(readLog(logPath).length > 0, `${module} direct tool calls: ${command}`);

        fs.writeFileSync(logPath, '');
        const dispatched = runDispatcher(module, repo, logPath, env, command);
        assert.strictEqual(dispatched.status, 2, `${module} dispatcher: ${command}: ${dispatched.stderr}`);
        assert.doesNotMatch(dispatched.stderr, /blocked: target repository is not a literal path/, `${module} dispatcher: ${command}`);
        assert.ok(readLog(logPath).length > 0, `${module} dispatcher tool calls: ${command}`);
      } finally {
        rmRepo(repo);
        rmRepo(target);
        fs.rmSync(bin, { recursive: true, force: true });
      }
    }
  });
}

run('pre-commit-staged-paths-resolved-targets');
