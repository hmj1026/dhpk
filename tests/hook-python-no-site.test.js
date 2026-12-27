'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const root = path.resolve(__dirname, '..');

function violations(source) {
  return source.replace(/\\\n/g, ' ').split('\n').flatMap((line, index) => {
    if (/^\s*#/.test(line)) return [];
    const checkedLine = line.replace(/"[^"]*"/g, (word) => word.includes('$(') || /^"(?:\/[^"]*\/)?python[0-9.]*"$/.test(word) ? word : '""').replace(/\bcommand\s+-v\s+["']?(?:\/[^\s"']*\/)?python[0-9.]*["']?/g, '');
    const assignment = /\b[A-Za-z_][A-Za-z0-9_]*=["']?(?:\/[^\s"']*\/)?python[0-9.]*(?=["'\s;|&]|$)/.test(line);
    const launches = [...checkedLine.matchAll(/(?:^|[\s(;&|])(["']?)(?:\/[^\s"']*\/)?python[0-9.]*\1(?=\s|<|$)/g)];
    const bad = launches.some((match) => {
      const args = checkedLine.slice(match.index + match[0].length).trimStart().split(/\s+/);
      let flags = '';
      for (const arg of args) {
        if (arg === '-' || !/^-[A-Za-z]+$/.test(arg) || arg.includes('c') || arg.includes('m')) break;
        flags += arg.slice(1);
      }
      return !flags.includes('I') || !flags.includes('S');
    });
    return assignment || bad ? [`${index + 1}: ${line.trim()}`] : [];
  });
}

test('contract catches missing flags including heredoc launches', () => {
  for (const source of ["python3 - \"$1\" <<'PY'", 'python3 -I -c code', 'python3 -S -c code', 'command -v python3 && python3 -c code', 'python3 -I -S -c code; python3 -c code']) {
    assert.strictEqual(violations(source).length, 1, source);
  }
  assert.deepStrictEqual(violations("python3 -I -S - \"$1\" <<'PY'"), []);
  assert.deepStrictEqual(violations('echo "python3 is missing"'), []);
  assert.deepStrictEqual(violations('python3 -IS -c code'), []);
  assert.deepStrictEqual(violations('python3 -I \\\n -S -c code'), []);
});


for (const [name, launch] of [
  ['versioned interpreter', 'python3.12 -c code'],
  ['unversioned interpreter', 'python -c code'],
  ['quoted interpreter', '"python3" -c code'],
  ['interpreter variable assignment', 'PY=/usr/bin/python3; "$PY" -c code'],
  ['quoted interpreter variable assignment', 'PY="/usr/bin/python3"; "$PY" -c code'],
  ['flags after code option', 'python3 -I -c -S'],
  ['flags in code text', 'python3 -I -c -S code'],
  ['env with path', 'env /usr/bin/python3.12 -c code'],
]) {
  test(`scratch hook mutation rejects ${name}`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-hook-mutation-'));
    try {
      const hooks = path.join(dir, 'scripts/hooks');
      fs.cpSync(path.join(root, 'scripts/hooks'), hooks, { recursive: true, filter: (src) => !src.includes('__pycache__') });
      const hook = path.join(hooks, 'pre-bash-guard.sh');
      fs.appendFileSync(hook, `\n${launch}\n`);
      assert.ok(violations(fs.readFileSync(hook, 'utf8')).length, launch);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

test('all tracked core and module hook shell scripts launch isolated Python without site', () => {
  const tracked = execFileSync('git', ['ls-files', '-z', 'scripts/hooks', 'modules', 'distribution', 'skills'], { cwd: root, encoding: 'utf8' }).split('\0');
  // Scan core, module and distribution hooks plus tracked skill scripts referenced by those hooks.
  const files = tracked.filter((f) => /^(scripts\/hooks\/|modules\/[^/]+\/hooks\/|distribution\/[^/]+\/scripts\/hooks\/).*\.sh$/.test(f));
  const hookSources = files.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  for (const file of tracked.filter((f) => /^skills\/[^/]+\/scripts\/.*\.sh$/.test(f))) {
    if (hookSources.includes(file.slice('skills/'.length))) files.push(file);
  }
  assert.ok(files.length > 0);
  assert.ok(files.includes('distribution/stacks-plugin/scripts/hooks/stacks-session-start.sh'));
  assert.ok(files.includes('skills/flow-guide/scripts/pre-route.sh'));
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
    const probed = source.replace('\nimport json\n', "\nimport sys\nif 'site' in sys.modules: sys.exit(97)\nimport json\n");
    assert.notStrictEqual(probed, source, 'the site probe must be in the copied gate');
    fs.writeFileSync(gate, probed);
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
