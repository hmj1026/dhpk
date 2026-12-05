'use strict';

// Fast path of scripts/hooks/_lib/command-inspect.sh (#1381 / Wave 1).
// Safe simple commands pass `dhpk_command_is_trivial` with zero Python forks,
// while operators, quotes, git, readers, destructive verbs, and .env force full inspection.

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const LIB = path.join(__dirname, '..', 'scripts', 'hooks', '_lib', 'command-inspect.sh');
const PARSER_DIR = path.dirname(LIB);

function isTrivial(command) {
  const res = spawnSync('bash', ['-c', `
    set -u
    . "$DHPK_CI_LIB"
    if dhpk_command_is_trivial "$DHPK_CI_CMD"; then
      printf 'trivial=1\\n'
    else
      printf 'trivial=0\\n'
    fi
  `], {
    encoding: 'utf8',
    env: { ...process.env, DHPK_CI_LIB: LIB, DHPK_CI_CMD: command },
  });
  assert.strictEqual(res.status, 0, res.stderr || res.stdout);
  return res.stdout.trim() === 'trivial=1';
}

function extraExecWrappers() {
  const res = spawnSync('python3', ['-B', '-c', `
import json, sys
sys.path.insert(0, sys.argv[1])
from command_git_gate import EXTRA_EXEC_WRAPPERS
print(json.dumps(sorted(EXTRA_EXEC_WRAPPERS)))
`, PARSER_DIR], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.error || res.stderr || res.stdout);
  return JSON.parse(res.stdout);
}

function assertWrappersForceInspection(wrappers) {
  for (const wrapper of wrappers) {
    assert.strictEqual(
      isTrivial(`${wrapper} echo hi`),
      false,
      `EXTRA_EXEC_WRAPPERS entry "${wrapper}" passed dhpk_command_is_trivial`,
    );
  }
}

test('trivially safe commands take the fast path', () => {
  for (const command of [
    'ls -la scripts/hooks',
    'npm test',
    'npx eslint scripts/',
    'node -v',
    'python3 -m pytest',
    'echo ok',
    'scripts/ci/check.sh --quick',
  ]) {
    assert.strictEqual(isTrivial(command), true, `${command}: expected trivial`);
  }
});

test('each shell metacharacter or quote forces full inspection', () => {
  for (const ch of ['$', '`', '"', "'", '\\', ';', '&', '|', '<', '>', '(', ')', '*', '?', '[', ']', '{', '}', '~', '#']) {
    assert.strictEqual(isTrivial(`echo a${ch}b`), false, `char ${ch}: expected non-trivial`);
  }
  assert.strictEqual(isTrivial('echo a\nb'), false, 'newline expected non-trivial');
  assert.strictEqual(isTrivial('echo a\tb'), false, 'tab expected non-trivial');
});

test('git and git-named invocations force full inspection', () => {
  for (const command of ['git status', 'GIT status', '/usr/bin/git commit -m x', 'git-lfs pull']) {
    if (command.startsWith('git') || command.includes('/git')) {
      assert.strictEqual(isTrivial(command), command === 'git-lfs pull', `${command}`);
    }
  }
});

test('shells, wrappers, readers, and destructive verbs force full inspection', () => {
  for (const command of [
    'cd subdir',
    'pushd subdir',
    'popd',
    'rm -rf ./tmp',
    'mkdir -p tmp/out',
    'touch out.txt',
    'unbuffer echo ok',
    'tee out.log',
    'eval true',
    'source ./env.sh',
    'bash script.sh',
    'sh script.sh',
    'env -i node a.js',
    'cat README.md',
    'grep -r pattern .',
    'rg pattern',
    'find . -name x',
    'xargs echo',
    'chmod 755 a.sh',
    'kill 12345',
    'pkill -f node',
    'killall node',
    'strace pkill -f node',
    'parallel pkill -f ::: node',
    'taskset -c 0 pkill -f node',
    'unbuffer pkill -f node',
    'chrt -f 20 pkill -f node',
    'fakeroot pkill -f node',
    'curl https://example.com',
  ]) {
    assert.strictEqual(isTrivial(command), false, `${command}: expected non-trivial`);
  }
});

test('every EXTRA_EXEC_WRAPPERS entry is refused by the Bash trivial fastpath', () => {
  assertWrappersForceInspection(extraExecWrappers());
});

test('the wrapper parity assertion names a synthetic missing wrapper', () => {
  assert.throws(
    () => assertWrappersForceInspection(['__issue1749_synthetic_missing_wrapper__']),
    /__issue1749_synthetic_missing_wrapper__/,
  );
});

test('empty or blank commands do not take the trivial fast path', () => {
  assert.strictEqual(isTrivial(''), false);
  assert.strictEqual(isTrivial('   '), false);
});

run('command-inspect-fastpath');
