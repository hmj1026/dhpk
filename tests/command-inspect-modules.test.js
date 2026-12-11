'use strict';

// Guards the Wave 1 command gate module split: command-inspect.sh delegates to
// command_gate.py and every file stays well under 256 KiB.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const LIB = path.join(__dirname, '..', 'scripts', 'hooks', '_lib');
const MODULES = ['command-inspect.sh', 'command_gate.py', 'command_git_gate.py', 'command_destructive.py'];

test('command-inspect.sh wires into command_gate.py without sourcing legacy bash parsers', () => {
  const entry = fs.readFileSync(path.join(LIB, 'command-inspect.sh'), 'utf8');
  assert.ok(entry.includes('command_gate.py'), 'expected command_gate.py reference');
  assert.ok(!/command-inspect-(api|copies|fn|scan|unwrap)\.sh/.test(entry), 'legacy command-inspect-* bash modules remain unreferenced');
});

test('every command gate source file exists and is under 256 KiB', () => {
  for (const name of MODULES) {
    const file = path.join(LIB, name);
    assert.ok(fs.existsSync(file), `missing ${name}`);
    const bytes = fs.statSync(file).size;
    assert.ok(bytes < 256 * 1024, `${name} grew to ${bytes} bytes`);
  }
});

test('commit helpers distinguish roots, an empty result, and a runtime failure', () => {
  for (const call of ['dhpk_command_has_commit', 'dhpk_load_commit_roots']) {
    const cases = [
      ['emit a root', 0, 'printf "%s\\n" "$PWD"'],
      ['emit no roots', 1, 'return 0'],
      ['parser startup failure', 2, 'return 1'],
      ['parser inspection failure', 2, 'return 2'],
    ];
    for (const [scenario, status, parserBody] of cases) {
      const result = spawnSync('bash', ['-c', `
        . "$1"
        unset DHPK_GATE_ENVELOPE
        python3() { ${parserBody}; }
        dhpk_inspect_command 'echo fixture'
        ${call}
      `, 'fixture', path.join(LIB, 'command-inspect.sh')], { encoding: 'utf8' });
      assert.equal(result.status, status, `${call}: ${scenario}`);
      if (status === 2) assert.match(result.stderr, /commit inspection failed/);
    }
  }
});

test('function redefinitions in a subshell stay within that subshell', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import sys
sys.path.insert(0, sys.argv[1])
from command_git_gate import inspect_command
parsed = inspect_command('f() { printf outer; }; ( f() { printf inner; }; f ); f', '/tmp')
for segment in parsed.segments:
    if segment.cmd_name == 'printf':
        print(segment.words[segment.head_index + 1].value)
`, LIB], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['inner', 'outer']);
});

test('function analysis follows reachable definitions and called bodies', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import sys
sys.path.insert(0, sys.argv[1])
from command_git_gate import inspect_command
parsed = inspect_command('f() { printf outer; }; if false; then f() { printf inner; }; fi; f', '/tmp')
assert [s.words[s.head_index + 1].value for s in parsed.segments if s.cmd_name == 'printf'] == ['outer']
parsed = inspect_command('f() { nested() { bash; }; printf fixture; }; f', '/tmp')
assert not any(s.function_reads_stdin for s in parsed.segments)
parsed = inspect_command('f() { nested() { bash; }; nested; }; f', '/tmp')
assert any(s.function_reads_stdin for s in parsed.segments)
`, LIB], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('output process substitution records input only for a shell reader', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import sys
sys.path.insert(0, sys.argv[1])
from command_git_gate import inspect_command
for body, expected in [('bash', ['fixture']), ('. /example', [])]:
    parsed = inspect_command('f() { ' + body + '; }; fn=f; echo fixture > >( "$fn" )', '/tmp')
    assert parsed.executable_texts == expected, parsed.executable_texts
`, LIB], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('tee forwards piped input to a process substitution that reads shell code', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import sys
sys.path.insert(0, sys.argv[1])
from command_git_gate import inspect_command

for command, expected in [
    ('echo fixture | tee >(bash) >/dev/null', True),
    ('echo fixture | tee >(cat) >/dev/null', False),
    ('echo fixture | tee >(bash -c :) >/dev/null', False),
    ('echo fixture | tee >(cat) >/dev/null; (bash)', False),
    ('echo fixture | tee /dev/null; bash', False),
]:
    parsed = inspect_command(command, '/tmp')
    assert any(segment.cmd_name == 'fixture' for segment in parsed.segments) == expected, command
`, LIB], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('shell input from a file through process substitution remains unresolved', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import sys
sys.path.insert(0, sys.argv[1])
from command_git_gate import inspect_command

for command, unresolved in [
    ('bash < <(cat fixture)', True),
    ('. <(cat fixture)', True),
    ('cat < <(cat fixture)', False),
    ('bash < <(echo fixture)', False),
]:
    parsed = inspect_command(command, '/tmp')
    assert bool(parsed.unsupported) == unresolved, (command, parsed.unsupported)
`, LIB], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('commit_is_plain accepts only a literal commit that records the default index', () => {
  const plain = [
    'git commit',
    'git commit -m audit',
    "git commit -q -m 'a b' --no-edit",
    'git -C /tmp commit -m x',
    'git commit --amend --no-edit',
    'git commit -F msg.txt',
    'git commit -m -a',
    "git commit --message=x --author='A <a@b>'",
    'git commit -s -m x -m y',
    "git commit -m 'l1\nl2'",
    'git commit -m x\n',
  ];
  const notPlain = [
    'git commit -a',
    'git commit -am x',
    'git commit --all',
    'git commit -i P',
    'git commit --include',
    'git commit -o P',
    'git commit --only',
    'git commit -m x P',
    'git commit -m x -- P',
    'git commit --pathspec-from-file=l',
    'git commit -p',
    'git commit --patch',
    'git commit --interactive',
    'git commit --fixup=reword:HEAD',
    'git commit --squash HEAD',
    'git commit -C HEAD',
    'git commit -qm x',
    'git commit --al -m x',
    "git commit -m x '-a'",
    'git commit -m x *.swift',
    'git commit -m "$MSG"',
    '$OPTS -m x',
    'git commit -m "$(cat <<EOF\naudit\nEOF\n)"',
    'GIT_INDEX_FILE=/i git commit -m x',
    'GIT_DIR=/repo/.git git commit -m x',
    'GIT_WORK_TREE=/repo git commit -m x',
    'FOO=1 git commit -m x',
    'export GIT_INDEX_FILE=/i; git commit -m x',
    'git --git-dir=/x commit -m x',
    'git --work-tree=/x commit -m x',
    'git -c core.editor=true commit -m x',
    'git -C/tmp commit -m x',
    'git -C ~/r commit -m x',
    'git add -A && git commit -m x',
    'cd /tmp && git commit -m x',
    'git commit -m x; git commit -m y',
    'git commit -m x && git push',
    'git commit -m x 2>&1',
    'git commit -m x | tail -3',
    'git commit -m x &',
    '(git commit -m x)',
    'env git commit -m x',
    'command git commit -m x',
    '/usr/bin/git commit -m x',
    "bash -c 'git commit -m x'",
    'git commit -m x --dry-run',
    'git status',
    '',
  ];
  const cases = JSON.stringify([
    ...plain.map((command) => [command, true]),
    ...notPlain.map((command) => [command, false]),
  ]);
  const result = spawnSync('python3', ['-B', '-c', `
import json
import sys
sys.path.insert(0, sys.argv[1])
from command_git_gate import commit_is_plain, inspect_command

for command, expected in json.loads(sys.argv[2]):
    actual = commit_is_plain(command, inspect_command(command, '/tmp'))
    assert actual is expected, (command, expected, actual)
`, LIB, cases], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('commit-plain CLI emits only the plain marker and accepts empty input', () => {
  const commandGate = path.join(LIB, 'command_gate.py');
  for (const [command, expected] of [
    ['git commit -m x', 'plain\n'],
    ['git commit -a -m x', ''],
    ['', ''],
  ]) {
    const result = spawnSync('python3', ['-B', '-I', '-S', commandGate, '--mode', 'commit-plain', '--command-env', 'DHPK_GATE_CMD'], {
      encoding: 'utf8',
      env: { ...process.env, DHPK_GATE_CMD: command },
    });
    assert.equal(result.status, 0, `${JSON.stringify(command)}: ${result.stderr}`);
    assert.equal(result.stdout, expected, JSON.stringify(command));
  }
});

test('dhpk_commit_is_plain fails closed without leaking parser errors', () => {
  const cases = [
    ['plain output', 'plain', '0', 0],
    ['empty output', '', '0', 1],
    ['other output', 'commit', '0', 1],
    ['parser failure', 'plain', '2', 1],
  ];
  for (const [name, output, status, expected] of cases) {
    const result = spawnSync('bash', ['-c', `
      . "$1"
      dhpk_inspect_command 'git commit -m x'
      python3() { printf '%s' "$PYTHON_STUB_TEXT"; return "$PYTHON_STUB_STATUS"; }
      dhpk_commit_is_plain
      exit $?
    `, 'fixture', path.join(LIB, 'command-inspect.sh')], {
      encoding: 'utf8',
      env: { ...process.env, PYTHON_STUB_TEXT: output, PYTHON_STUB_STATUS: status },
    });
    assert.equal(result.status, expected, `${name}: ${result.stderr}`);
    assert.equal(result.stderr, '', `${name} leaked parser diagnostics`);
  }
});

run('command-inspect-modules');
