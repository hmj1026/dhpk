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

run('command-inspect-modules');
