'use strict';

const path = require('node:path');
const { run, assert } = require('./_lib/tinytest');
const { batchTest: test } = require('./_lib/hookreplay');
const {
  HOOKS,
  readLog,
  sharedModuleFixture,
  runModule,
  runDispatcher,
} = require('./_lib/pre-commit-staged-paths-helpers');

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

run('pre-commit-staged-paths-resolved-targets');
