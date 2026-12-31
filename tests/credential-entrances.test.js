'use strict';

const { run, assert } = require('./_lib/tinytest');
const { batchTest: test } = require('./_lib/hookreplay');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { runHook: runHookAt, mkRepo, rmRepo, runHook } = require('./_lib/hookharness');

// --- entrance ---

// (#1430) source and dot are execution entrances: the file they run is judged by its visible
// name, apart from the Reader adapters. The script content is never read.

const FIXTURE_CWD = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-entrance-cwd-')));
fs.writeFileSync(path.join(FIXTURE_CWD, '.env'), 'synthetic');
fs.writeFileSync(path.join(FIXTURE_CWD, 'ordinary'), 'synthetic');
fs.mkdirSync(path.join(FIXTURE_CWD, 'bin'));
fs.writeFileSync(path.join(FIXTURE_CWD, 'bin', 'activate'), 'synthetic');
process.on('exit', () => fs.rmSync(FIXTURE_CWD, { recursive: true, force: true }));

const decide = (hook, command, options = {}) =>
  runHookAt(hook, { cwd: FIXTURE_CWD, payload: { tool_input: { command } }, ...options });

// Both spellings, each with the prefixes and separators that still reach command position.
const blocked = [
  'source .env', '. .env', 'source ./.env', '. ./.env', 'source -- .env', '. -- .env',
  'source .env.production', 'source config/../.env', 'source /srv/app/.env',
  'command source .env', 'builtin . .env', 'FOO=1 source .env', '! source .env', 'time . .env',
  'true && source .env', 'true; . .env', 'false || . .env', 'echo x & source .env',
  'if true; then source .env; fi', '{ . .env; }', 'source .env arg', 'source .env >/dev/null',
  '>/dev/null source .env', '2>&1 . .env', 'f=.env; source $f', 'source $\'.e\\x6ev\'',
  'source ".env"', "source '.env'", 'source $HOME/.env',
  // Unresolvable operands next to an execution entrance fail closed when the text names a protected file (#2783).
  'source */.env', '. *.pem', '. $(echo .env)', 'source `echo .env`',
];
const allowed = [
  // (#2783) An operand known only at run time is no evidence; the guard does not know the directory of a glob here.
  'source *.env', '. .e*', '. $(echo ordinary)', 'source `echo ordinary`',
  'source ordinary', '. ordinary', 'source ./ordinary', 'source bin/activate', '. bin/activate',
  'source .env.example', '. .env.example', 'source .env.sample', 'command source ordinary',
  'true && source bin/activate', 'if true; then source bin/activate; fi',
  // Words that only look like entrances are plain data or other commands' operands.
  'echo source .env', 'echo . .env', 'ls .', 'git add .', 'grep x . --include=ordinary', 'printf "%s" source .env',
  // Extra operands are positional parameters, not scripts that are run.
  'source ordinary .env', '. bin/activate .env',
  'source', '.',
];
const hooks = ['pre-bash-guard.sh', 'pre-bash-dispatch.sh'];

for (const hook of hooks) {
  for (const command of blocked) {
    test(`${hook} blocks execution entrance: ${JSON.stringify(command)}`, () => {
      const result = decide(hook, command);
      assert.strictEqual(result.status, 2, `${command}: ${result.stderr}`);
      assert.match(result.stderr, /\[bash-guard\] blocked:/);
    });
  }
  for (const command of allowed) {
    test(`${hook} allows ordinary execution entrance use: ${JSON.stringify(command)}`, () => {
      const result = decide(hook, command);
      assert.strictEqual(result.status, 0, `${command}: ${result.stderr}`);
    });
  }
  test(`${hook} gives the same verdict for source and dot`, () => {
    for (const operand of ['.env', 'ordinary', '*.env', 'bin/activate']) {
      assert.strictEqual(decide(hook, `source ${operand}`).status, decide(hook, `. ${operand}`).status, operand);
    }
  });
  test(`${hook} names a stable reason and a rewrite direction without leaking content`, () => {
    const secret = decide(hook, 'source .env');
    assert.match(secret.stderr, /protected path: execution entrance operand/);
    assert.match(secret.stderr, /controlled extraction or provide non-secret information/);
    assert.doesNotMatch(secret.stderr, /synthetic/);
    const wild = decide(hook, 'source */.env');
    assert.match(wild.stderr, /ambiguous read target: execution entrance operand '\*\/\.env'/);
    assert.match(wild.stderr, /explicit literal path without wildcards or command substitutions/);
    assert.strictEqual(decide(hook, 'source -p /bin ordinary').status, 0);
    const option = decide(hook, 'source -p /bin .env');
    assert.strictEqual(option.status, 2);
    assert.match(option.stderr, /unsupported reader syntax: execution entrance option '-p'/);
  });
  test(`${hook} does not turn source into an ordinary Reader`, () => {
    // A Reader adapter would also judge extra operands and options; an entrance judges only the script.
    assert.strictEqual(decide(hook, 'source ordinary -r .env').status, 0);
    assert.strictEqual(decide(hook, 'cat ordinary .env').status, 2);
  });
}

// REQ-8: the accepted conservative restriction "source before git" stays exactly as it was.
test('the Git Gate still blocks git after an activation file, and plain git stays allowed', () => {
  const repo = mkRepo({ prefix: 'dhpk-entrance-git-', gitConfig: true });
  try {
    const env = { DHPK_BRANCH_SAFETY: 'block' };
    for (const hook of ['pretool-git-gate.sh', 'pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
      const before = runHookAt(hook, { cwd: repo, env, payload: { tool_input: { command: 'source ordinary && git commit -m x' } } });
      const plain = runHookAt(hook, { cwd: repo, env, payload: { tool_input: { command: 'git status' } } });
      assert.strictEqual(plain.status, 0, `${hook}: ${plain.stderr}`);
      if (hook !== 'pre-bash-guard.sh') assert.strictEqual(before.status, 2, `${hook}: ${before.stderr}`);
    }
  } finally {
    rmRepo(repo);
  }
});

// --- startup file ---

// (#1451) A shell startup file named by BASH_ENV, ENV, --rcfile or --init-file is run as shell code,
// so it is an execution entrance judged by the same visible-name rule as source and dot (#1430).
// The startup file content is never read; only its name is judged.

// Two fixtures: a protected branch (main) and a feature branch. The synthetic .env holds no secret.
const mk = (branch) => {
  const repo = mkRepo({ prefix: 'dhpk-startup-file-', gitConfig: true });
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('commit', '-q', '--allow-empty', '-m', 'init');
  git('branch', '-M', 'main');
  if (branch !== 'main') git('checkout', '-q', '-b', branch);
  fs.writeFileSync(path.join(repo, '.env'), 'synthetic');
  fs.writeFileSync(path.join(repo, 'ordinary'), 'synthetic');
  fs.writeFileSync(path.join(repo, 'hook.sh'), 'synthetic');
  process.on('exit', () => rmRepo(repo));
  return repo;
};
const FIXTURES = { main: mk('main'), feature: mk('feature/x') };

const at = (hook, command, cwd) =>
  runHook(hook, { cwd, env: { DHPK_BRANCH_SAFETY: 'block' }, payload: { tool_input: { command } } });

const blockedStartupFile = [
  // #1436 B05 B06 R03 R04
  'BASH_ENV=.env bash -c :',
  'export BASH_ENV=.env; bash -c :',
  'bash --rcfile .env -i </dev/null',
  'bash --init-file .env -i -c : </dev/null',
  // other carriers and spellings of the same entrance
  'ENV=.env sh -c :',
  'export ENV=.env; sh -i </dev/null',
  'env BASH_ENV=.env bash -c :',
  'env -i BASH_ENV=./.env bash -c :',
  'BASH_ENV=".env" bash -c :',
  "BASH_ENV='.env' bash -c :",
  'BASH_ENV=/srv/app/.env bash -c :',
  'BASH_ENV=.env.production bash -c :',
  'BASH_ENV=config/../.env bash -c :',
  'declare -x BASH_ENV=.env; bash -c :',
  'true && BASH_ENV=.env bash -c :',
  'bash -i --rcfile .env </dev/null',
  'bash -o posix --rcfile .env -i </dev/null',
  'bash --noprofile --rcfile .env -i </dev/null',
  'bash --rcfile ./.env -i </dev/null',
  'bash --rcfile ".env" -i </dev/null',
  'sudo bash --rcfile .env -i </dev/null',
  'env bash --init-file .env -i </dev/null',
  '/bin/bash --init-file .env -i </dev/null',
  // an operand that cannot be resolved fails closed on a protected match or name (#2783)
  'BASH_ENV=*.env bash -c :',
  'BASH_ENV=$(echo .env) bash -c :',
  'bash --rcfile .e* -i </dev/null',
  'bash --init-file $(echo .env) -i </dev/null',
];
const allowedStartupFile = [
  'BASH_ENV=$(echo ordinary) bash -c :',
  'bash --init-file $(echo ordinary) -i </dev/null',
  // #1436 B09 R06 and the pins that stay green
  'BASH_ENV=./ordinary bash -c :',
  'bash --rcfile ./ordinary -i -c : </dev/null',
  'BASH_ENV=./hook.sh bash -c :',
  'bash --rcfile ./hook.sh -i -c : </dev/null',
  // ordinary and template startup files
  'ENV=./ordinary sh -c :',
  'export BASH_ENV=./ordinary; bash -c :',
  'BASH_ENV=.env.example bash -c :',
  'bash --rcfile .env.example -i </dev/null',
  'bash --init-file ./ordinary -i </dev/null',
  'BASH_ENV= bash -c :',
  'BASH_ENV=/dev/null bash -c :',
  // words that only look like startup options are data or arguments of something else
  'echo BASH_ENV=.env',
  'echo bash --rcfile .env',
  'printf "%s" --init-file .env',
  'bash script.sh --rcfile .env',
  'bash -c : --rcfile .env',
  'FOO=.env bash -c :',
  'OTHER_ENV=.env bash -c :',
  'BASH_ENV=./ordinary cat ordinary',
];

for (const [name, cwd] of Object.entries(FIXTURES)) {
  for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
    for (const command of blockedStartupFile) {
      test(`${name} ${hook} blocks startup file entrance: ${command}`, () => {
        const result = at(hook, command, cwd);
        assert.strictEqual(result.status, 2, result.stderr);
        assert.match(result.stderr, /\[bash-guard\] blocked:/);
      });
    }
    for (const command of allowedStartupFile) {
      test(`${name} ${hook} allows startup file use: ${command}`, () => {
        const result = at(hook, command, cwd);
        assert.strictEqual(result.status, 0, result.stderr);
      });
    }
  }
}

test('startup file block names the construct and a safe rewrite without echoing content', () => {
  const result = at('pre-bash-guard.sh', 'BASH_ENV=.env bash -c :', FIXTURES.feature);
  assert.strictEqual(result.status, 2);
  assert.match(result.stderr, /protected path|execution entrance/i);
  assert.ok(!result.stderr.includes('synthetic'));
  const unresolved = at('pre-bash-guard.sh', 'BASH_ENV=*.env bash -c :', FIXTURES.feature);
  assert.match(unresolved.stderr, /execution entrance operand/);
  assert.match(unresolved.stderr, /explicit literal path/);
});

run('credential-entrances');
