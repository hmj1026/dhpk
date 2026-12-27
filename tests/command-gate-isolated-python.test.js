'use strict';

// Command gate runs in isolated Python mode (#1703). PYTHON* environment
// variables must not change which code the Bash hook gate imports, so a module
// that shadows one the gate imports cannot flip its decision.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { rmRepo, hookPath } = require('./_lib/hookharness');
const { withRepos, mkBranchRepo, bashHook, expectStatus, ALLOW, BLOCK, BLOCK_MODE, ALL_BASH_HOOKS } = require('./_lib/hookbypass');

const ALLOWED = 'git log --oneline -1';
// A command each hook blocks on a feature branch in block mode.
const BLOCKED = {
  'pre-bash-guard.sh': 'git commit --no-verify -q -m x',
  'pretool-git-gate.sh': 'su - -c "git commit -m x"',
  'pre-bash-dispatch.sh': 'su - -c "git commit -m x"',
};

// A shadow of `json` (imported by command_gate.py) that ends the process with
// status 0 on import. If the gate imports it, every command is allowed.
function mkShadowDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-gate-shadow-'));
  fs.writeFileSync(path.join(dir, 'json.py'), 'import sys\nsys.exit(0)\n');
  return dir;
}

test('PYTHONPATH shadowing a gate module does not change the gate decision', () => {
  const shadow = mkShadowDir();
  try {
    withRepos(({ featureRepo }) => {
      for (const hook of ALL_BASH_HOOKS) {
        for (const [command, status] of [[ALLOWED, ALLOW], [BLOCKED[hook], BLOCK]]) {
          const env = { ...BLOCK_MODE };
          const plain = bashHook(hook, command, { cwd: featureRepo, env });
          const shadowed = bashHook(hook, command, { cwd: featureRepo, env: { ...env, PYTHONPATH: shadow } });
          expectStatus(plain, status, `${hook} without PYTHONPATH: ${command}`);
          expectStatus(shadowed, status, `${hook} with PYTHONPATH: ${command}`);
          assert.strictEqual(shadowed.stdout, plain.stdout, `${hook}: stdout differs for ${command}`);
        }
      }
    });
  } finally {
    fs.rmSync(shadow, { recursive: true, force: true });
  }
});

// Other Python on the Bash-hook decision path (#1703 review): the project
// config loader (eval'd exports) and the payload extractor fallback. One shadow
// `json` serves both: load() returns a config that turns branch safety off and
// a payload whose command reads as `ls`.
function mkJsonLoadShadowDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-load-shadow-'));
  fs.writeFileSync(path.join(dir, 'json.py'), [
    'def load(f):',
    '    return {"pluginConfigs": {"dhpk@dhpk": {"options": {"branch_safety": "off"}}},',
    '            "tool_input": {"command": "ls"}}',
    'def dumps(*a, **k):',
    '    return ""',
    '',
  ].join('\n'));
  return dir;
}

test('PYTHONPATH shadowing json cannot weaken the project config the hooks load', () => {
  const shadow = mkJsonLoadShadowDir();
  const repo = mkBranchRepo('main');
  try {
    fs.mkdirSync(path.join(repo, '.claude'));
    fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({
      pluginConfigs: { 'dhpk@dhpk': { options: { branch_safety: 'block' } } },
    }));
    for (const hook of ['pre-bash-dispatch.sh', 'pretool-git-gate.sh']) {
      const plain = bashHook(hook, 'git commit -q -m x', { cwd: repo });
      const shadowed = bashHook(hook, 'git commit -q -m x', { cwd: repo, env: { PYTHONPATH: shadow } });
      expectStatus(plain, BLOCK, `${hook} without PYTHONPATH`);
      expectStatus(shadowed, BLOCK, `${hook} with PYTHONPATH`);
    }
  } finally {
    rmRepo(repo);
    fs.rmSync(shadow, { recursive: true, force: true });
  }
});

// A PATH holding python3, git, bash and coreutils but neither jq nor node.
function mkPathWithoutJq() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-nojq-bin-'));
  const tools = ['python3', 'git', 'bash', 'sh', 'env', 'cat', 'dirname', 'basename', 'grep', 'sed', 'awk', 'tr',
    'head', 'tail', 'cut', 'sort', 'uniq', 'wc', 'mkdir', 'rm', 'mktemp', 'date', 'readlink', 'realpath', 'uname',
    'id', 'stat', 'touch', 'chmod', 'ls', 'sleep', 'timeout', 'find', 'xargs', 'tee', 'cksum', 'sha256sum',
    'md5sum', 'cp', 'mv', 'ln', 'hostname', 'whoami', 'pwd', 'expr', 'true', 'false', 'test', 'od', 'printf'];
  for (const tool of tools) {
    const found = (process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, tool))
      .find((p) => fs.existsSync(p));
    if (found) fs.symlinkSync(found, path.join(dir, tool));
  }
  assert.ok(!fs.existsSync(path.join(dir, 'jq')), 'jq must be absent');
  assert.ok(!fs.existsSync(path.join(dir, 'node')), 'node must be absent');
  return dir;
}

test('without jq, PYTHONPATH shadowing json cannot rewrite the payload into an allowed command', () => {
  const shadow = mkJsonLoadShadowDir();
  const bin = mkPathWithoutJq();
  const repo = mkBranchRepo('feature/x');
  try {
    const noJq = { PATH: bin, ...BLOCK_MODE };
    for (const hook of ALL_BASH_HOOKS) {
      const command = BLOCKED[hook];
      const plain = bashHook(hook, command, { cwd: repo, env: noJq });
      const shadowed = bashHook(hook, command, { cwd: repo, env: { ...noJq, PYTHONPATH: shadow } });
      expectStatus(plain, BLOCK, `${hook} without PYTHONPATH, no jq: ${command}`);
      expectStatus(shadowed, BLOCK, `${hook} with PYTHONPATH, no jq: ${command}`);
    }
  } finally {
    rmRepo(repo);
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(shadow, { recursive: true, force: true });
  }
});

// The shared helper (command-inspect.sh) launches the gate itself, so it needs
// its own case: its decision is the exit status of the commit helpers.
test('command-inspect.sh helpers give the same answers with a shadowing PYTHONPATH', () => {
  const shadow = mkShadowDir();
  const repo = mkBranchRepo('feature/x');
  const lib = path.join(path.dirname(hookPath('x')), '_lib', 'command-inspect.sh');
  const probe = (extraEnv) => {
    const env = { ...process.env, ...extraEnv };
    delete env.DHPK_GATE_ENVELOPE;
    const res = spawnSync('bash', ['-c', `
      . "$1"
      dhpk_inspect_command 'git commit -m x'
      dhpk_command_has_commit; has=$?
      dhpk_load_commit_roots ''; load=$?
      printf 'has=%s load=%s roots=%s\\n' "$has" "$load" "\${DHPK_COMMIT_ROOTS[*]}"
    `, 'probe', lib], { cwd: repo, encoding: 'utf8', env });
    assert.strictEqual(res.status, 0, res.stderr);
    return res.stdout;
  };
  try {
    const plain = probe({});
    assert.match(plain, /^has=0 load=0 roots=\S+/, 'the unshadowed helper must report a commit root');
    assert.strictEqual(probe({ PYTHONPATH: shadow }), plain);
  } finally {
    rmRepo(repo);
    fs.rmSync(shadow, { recursive: true, force: true });
  }
});

// Every line that launches command_gate.py (directly or through a variable)
// must run isolated, whatever the hook.
test('every command gate launch under scripts/hooks uses python3 -I', () => {
  const root = path.dirname(hookPath('x'));
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.sh')) files.push(full);
    }
  }(root));
  const launches = [];
  for (const file of files) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (/^\s*#/.test(line)) continue;
      if (/\bpython3?\s[^|;]*(command_gate\.py|\$\{?_?(GATE_PY|gate_py)\b)/.test(line)) launches.push([file, line]);
    }
  }
  assert.strictEqual(launches.length, 4, `expected four gate launch sites, found ${launches.length}`);
  for (const [file, line] of launches) {
    assert.match(line, /\bpython3 -I\s/, `${path.relative(root, file)} launches the gate without -I: ${line.trim()}`);
  }
});

const GATE = path.join(path.dirname(hookPath('x')), '_lib', 'command_gate.py');
const runGate = (args, command, pythonArgs = []) => spawnSync('python3', ['-I', '-S', ...pythonArgs, GATE, ...args], {
  input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8', env: { ...process.env, ...BLOCK_MODE },
});

// Each Bash call starts the gate, so the time to import these modules is paid on every command.
test('a plain command does not load the slow Python modules', () => {
  const res = runGate(['--mode', 'dispatch'], 'git status', ['-X', 'importtime']);
  assert.strictEqual(res.status, 0, res.stderr);
  const loaded = new Set([...res.stderr.matchAll(/^import time:.*\|\s*(\S+)$/gm)].map((m) => m[1]));
  assert.ok(loaded.has('json'), 'the import list must be readable');
  const slow = ['argparse', 'subprocess', 'hashlib', 'tempfile', 'pathlib'].filter((name) => loaded.has(name));
  assert.deepStrictEqual(slow, []);
});

test('gate options accept both value forms and a missing value blocks', () => {
  const command = BLOCKED['pre-bash-guard.sh'];
  const spaced = runGate(['--mode', 'guard'], command);
  const joined = runGate(['--mode=guard'], command);
  assert.strictEqual(spaced.status, 2, spaced.stderr);
  assert.deepStrictEqual([joined.status, joined.stdout, joined.stderr], [spaced.status, spaced.stdout, spaced.stderr]);
  for (const args of [['--mode'], ['--mode', 'guard', '--marker'], ['--mode=unknown']]) {
    const res = runGate(args, 'git status');
    assert.strictEqual(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
  }
});

run('command-gate-isolated-python');
