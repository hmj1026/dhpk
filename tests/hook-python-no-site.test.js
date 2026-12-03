'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const root = path.resolve(__dirname, '..');

function violations(source) {
  return source.split('\n').flatMap((line, index) => {
    if (/^\s*#/.test(line)) return [];
    const checkedLine = line.replace(/\bcommand\s+-v\s+python3\b/g, '');
    return [...checkedLine.matchAll(/\bpython3(?=\s|<|$)([^\n]*?)(?=\bpython3(?=\s|<|$)|$)/g)].flatMap((match) => {
      const flags = match[1].match(/^\s*((?:-[A-Za-z]+\s+)*)/)[1].split(/\s+/);
      return flags.includes('-I') && flags.includes('-S') ? [] : [`${index + 1}: ${line.trim()}`];
    });
  });
}

test('contract catches missing flags including heredoc launches', () => {
  for (const source of ["python3 - \"$1\" <<'PY'", 'python3 -I -c code', 'python3 -S -c code', 'command -v python3 && python3 -c code', 'python3 -I -S -c code; python3 -c code']) {
    assert.strictEqual(violations(source).length, 1, source);
  }
  assert.deepStrictEqual(violations("python3 -I -S - \"$1\" <<'PY'"), []);
});

test('all tracked core and module hook shell scripts launch isolated Python without site', () => {
  const files = execFileSync('git', ['ls-files', '-z', 'scripts/hooks', 'modules'], { cwd: root, encoding: 'utf8' })
    .split('\0').filter((f) => /^(scripts\/hooks\/|modules\/[^/]+\/hooks\/).*\.sh$/.test(f));
  assert.ok(files.length > 0);
  const failures = files.flatMap((file) => violations(fs.readFileSync(path.join(root, file), 'utf8')).map((line) => `${file}:${line}`));
  assert.deepStrictEqual(failures, []);
});

for (const [label, input, expected] of [
  ['malformed JSON', '{', 2],
  ['missing command', '{"tool_input":{}}', 2],
  ['non-string command', '{"tool_input":{"command":42}}', 2],
  ['empty command', '{"tool_input":{"command":""}}', 0],
  ['empty stdin', '', 0],
]) {
  test(`standalone git gate handles ${label}`, () => {
    const result = spawnSync('bash', [path.join(root, 'scripts/hooks/pretool-git-gate.sh')], { cwd: root, input, encoding: 'utf8' });
    assert.strictEqual(result.status, expected, result.stderr);
  });
}
test('empty command remains allowed with dispatcher cache envelope', () => {
  const input = '{"tool_input":{"command":""}}';
  const gate = path.join(root, 'scripts/hooks/_lib/command_gate.py');
  const envelope = spawnSync('python3', ['-I', '-S', gate, '--mode', 'dispatch'], { cwd: root, input, encoding: 'utf8' });
  assert.strictEqual(envelope.status, 0, envelope.stderr);
  const hook = spawnSync('bash', [path.join(root, 'scripts/hooks/pretool-git-gate.sh')], {
    cwd: root, input, encoding: 'utf8', env: { ...process.env, DHPK_GATE_ENVELOPE: envelope.stdout.trim(), DHPK_GATE_CACHE_CMD: '', DHPK_GATE_CACHE_CWD: root },
  });
  assert.strictEqual(hook.status, 0, hook.stderr);
});

test('gate starts without site for allowed and blocked guard and git decisions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-no-site-'));
  try {
    fs.writeFileSync(path.join(dir, 'json.py'), 'raise RuntimeError(\"shadow imported\")\n');
    const hooks = path.join(dir, 'hooks');
    fs.cpSync(path.join(root, 'scripts/hooks'), hooks, { recursive: true, filter: (src) => !src.includes('__pycache__') });
    const gate = path.join(hooks, '_lib/command_gate.py');
    const source = fs.readFileSync(gate, 'utf8');
    fs.writeFileSync(gate, source.replace('import argparse', "import sys\nif 'site' in sys.modules: sys.exit(97)\nimport argparse"));
    for (const [hook, command, expected] of [
      ['pre-bash-guard.sh', 'echo hello', 0],
      ['pre-bash-guard.sh', 'cat .env', 2],
      ['pretool-git-gate.sh', 'echo hello', 0],
      ['pretool-git-gate.sh', 'su - -c "git commit -m x"', 2],
    ]) {
      const result = spawnSync('bash', [path.join(hooks, hook)], {
        cwd: root, input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8',
        env: { ...process.env, PYTHONPATH: dir, DHPK_BRANCH_SAFETY: 'block' },
      });
      assert.strictEqual(result.status, expected, `${hook}: ${command}: ${result.stderr}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
run('hook-python-no-site');
