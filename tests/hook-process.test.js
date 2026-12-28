'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { rmRepo, hookPath, runHook, ROOT } = require('./_lib/hookharness');
const {
  withRepos,
  mkBranchRepo,
  bashHook,
  expectStatus,
  ALLOW,
  BLOCK,
  BLOCK_MODE,
  ALL_BASH_HOOKS,
} = require('./_lib/hookbypass');
const { makeTempDir } = require('./_lib/temp-dir');

// --- command gate isolated python ---

// Command gate runs in isolated Python mode (#1703). PYTHON* environment
// variables must not change which code the Bash hook gate imports, so a module
// that shadows one the gate imports cannot flip its decision.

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

// --- hook pipefail sigpipe ---

// A hook that runs under `set -o pipefail` must never read a verdict from the
// end of a pipe whose reader exits early. `producer | grep -q pat` returns 141
// (the producer's SIGPIPE) whenever grep matches before the producer finishes
// writing, and pipefail turns that into "no match". pre-edit-guard.sh judged a
// path that way and exited 0 on `x\n.env` under load. These tests make the
// race deterministic: the match is on the first line and the rest of the input
// is larger than any pipe buffer, so the producer is always still writing when
// grep -q exits.

const FILLER = 'y'.repeat(99).concat('\n').repeat(700);
 // about 70 KB, above any pipe buffer and below the 128 KB per-variable env limit the harness passes the payload through
const editHook = (filePath, env = {}) =>
  runHook('pre-edit-guard.sh', { payload: { tool_input: { file_path: filePath } }, env, deleteEnv: ['GUARD_EXTRA_PATTERNS'], timeout: 30000 });

test('pre-edit-guard blocks a multi-line .env path even when the reader exits before the writer finishes', () => {
  const res = editHook(`.env\n${FILLER}`);
  assert.strictEqual(res.status, 2, `expected exit 2, got ${res.status}; stderr=${res.stderr}`);
  assert.match(res.stderr, /blocked sensitive file/);
});

test('pre-edit-guard blocks a multi-line lock-file path with the same early-exiting reader', () => {
  const res = editHook(`package-lock.json\n${FILLER}`);
  assert.strictEqual(res.status, 2, `expected exit 2, got ${res.status}; stderr=${res.stderr}`);
  assert.match(res.stderr, /blocked lock file/);
});

test('pre-edit-guard applies GUARD_EXTRA_PATTERNS to a path the reader leaves early', () => {
  const res = editHook(`secret-area/x\n${FILLER}`, { GUARD_EXTRA_PATTERNS: '^secret-area/' });
  assert.strictEqual(res.status, 2, `expected exit 2, got ${res.status}; stderr=${res.stderr}`);
  assert.match(res.stderr, /GUARD_EXTRA_PATTERNS/);
});

test('pre-edit-guard still allows an ordinary multi-line path', () => {
  const res = editHook(`notes.txt\n${FILLER}`);
  assert.strictEqual(res.status, 0, `expected exit 0, got ${res.status}; stderr=${res.stderr}`);
});

test('pre-edit-guard blocks a normal-length non-ASCII path that reaches .git through a dot-dot segment', () => {
  const res = editHook('/work/é/../.git/hooks/pre-commit');
  assert.strictEqual(res.status, 2, `expected exit 2, got ${res.status}; stderr=${res.stderr}`);
});

// The decision must not depend on any external reader: a grep that always exits
// 2 (and a failed redirect, which reads the same way) must neither allow a
// blocked path nor block an ordinary one.
test('pre-edit-guard decides without grep: a grep stub that exits 2 changes no verdict', () => {
  const stubDir = makeTempDir('dhpk-grep-stub-');
  fs.writeFileSync(path.join(stubDir, 'grep'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });
  const env = { PATH: `${stubDir}${path.delimiter}${process.env.PATH}` };
  for (const blocked of ['.env\nx', 'x\n.env', 'é/../.git/config', 'a/package-lock.json\nb']) {
    const res = editHook(blocked, env);
    assert.strictEqual(res.status, 2, `${JSON.stringify(blocked)}: expected exit 2, got ${res.status}; stderr=${res.stderr}`);
  }
  const allowed = editHook('notes.txt\nmore', env);
  assert.strictEqual(allowed.status, 0, `expected exit 0, got ${allowed.status}; stderr=${allowed.stderr}`);
});

test('pre-edit-guard fails closed on a GUARD_EXTRA_PATTERNS regex that does not compile', () => {
  for (const filePath of ['notes.txt', `notes\n${FILLER}`]) {
    const res = editHook(filePath, { GUARD_EXTRA_PATTERNS: '(unbalanced' });
    assert.strictEqual(res.status, 2, `expected exit 2, got ${res.status}; stderr=${res.stderr}`);
    assert.match(res.stderr, /invalid GUARD_EXTRA_PATTERNS regex/);
  }
});

test('pre-edit-guard applies a GUARD_EXTRA_PATTERNS regex that starts with a dash', () => {
  const blocked = editHook('src/a-secret.txt', { GUARD_EXTRA_PATTERNS: '-secret' });
  assert.strictEqual(blocked.status, 2, `expected exit 2, got ${blocked.status}; stderr=${blocked.stderr}`);
  assert.match(blocked.stderr, /blocked by GUARD_EXTRA_PATTERNS/);
  assert.strictEqual(editHook('src/plain.txt', { GUARD_EXTRA_PATTERNS: '-secret' }).status, 0);
});

test('pre-edit-guard treats a newline-separated GUARD_EXTRA_PATTERNS value as one regex per line', () => {
  const patterns = 'secret\nnotes';
  assert.strictEqual(editHook('/repo/notes.txt', { GUARD_EXTRA_PATTERNS: patterns }).status, 2);
  assert.strictEqual(editHook('/repo/secret.txt', { GUARD_EXTRA_PATTERNS: patterns }).status, 2);
  assert.strictEqual(editHook('/repo/other.txt', { GUARD_EXTRA_PATTERNS: patterns }).status, 0);
  // A single trailing newline adds no pattern.
  assert.strictEqual(editHook('/repo/other.txt', { GUARD_EXTRA_PATTERNS: 'secret\n' }).status, 0);
});

test('pre-edit-guard lets an empty GUARD_EXTRA_PATTERNS line match every path, as grep does', () => {
  const res = editHook('/repo/anything.txt', { GUARD_EXTRA_PATTERNS: 'secret\n\nnotes' });
  assert.strictEqual(res.status, 2, `expected exit 2, got ${res.status}; stderr=${res.stderr}`);
  assert.match(res.stderr, /blocked by GUARD_EXTRA_PATTERNS/);
});

test('pre-edit-guard blocks a bad regex on any GUARD_EXTRA_PATTERNS line', () => {
  const res = editHook('/repo/anything.txt', { GUARD_EXTRA_PATTERNS: 'secret\n(unbalanced' });
  assert.strictEqual(res.status, 2);
  assert.match(res.stderr, /invalid GUARD_EXTRA_PATTERNS regex/);
});

test('pre-edit-guard does not let one clean template line vouch for a multi-line path', () => {
  for (const filePath of ['/repo/.env.example\nX/.env', '/repo/.env.example\nX/.git/config', 'X/.env\n/repo/.env.example']) {
    const res = editHook(filePath);
    assert.strictEqual(res.status, 2, `${JSON.stringify(filePath)}: expected exit 2, got ${res.status}; stderr=${res.stderr}`);
  }
  assert.strictEqual(editHook('/repo/.env.example').status, 0, 'a plain template path stays allowed');
});

test('pre-edit-guard keeps case-insensitive matching out of the case-sensitive checks', () => {
  // .env and .git names are matched case-insensitively; lock files and extra patterns are not.
  assert.strictEqual(editHook('/repo/.ENV').status, 2);
  assert.strictEqual(editHook('/repo/COMPOSER.LOCK').status, 0);
  assert.strictEqual(editHook('/repo/NOTES.txt', { GUARD_EXTRA_PATTERNS: 'notes' }).status, 0);
  assert.strictEqual(editHook('/repo/notes.txt', { GUARD_EXTRA_PATTERNS: 'notes' }).status, 2);
});

// Static guard for the whole class: no hook script may put an early-exiting
// reader at the end of a pipe inside a condition.
function hookScripts() {
  const out = [];
  const walk = (dir, filter) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, filter);
      else if (entry.name.endsWith('.sh') && filter(full)) out.push(full);
    }
  };
  walk(path.join(ROOT, 'scripts', 'hooks'), () => true);
  for (const mod of fs.readdirSync(path.join(ROOT, 'modules'))) {
    const hooks = path.join(ROOT, 'modules', mod, 'hooks');
    if (fs.existsSync(hooks)) walk(hooks, () => true);
  }
  return out;
}

// An early-exiting reader at the end of a pipe: grep with -q or -m (in any option
// position, short or long), dhpk__version_covered (returns on the first match),
// and head or awk ...exit when the pipe sits in a condition (if, elif, while,
// until, !, &&, ||).
const EARLY_EXIT_READER = new RegExp(
  [
    String.raw`\|\s*grep\b[^|;&]*\s(?:-[A-Za-z]*[qm][A-Za-z]*|--quiet|--silent|--max-count)`,
    String.raw`\|\s*dhpk__version_covered\b`,
    String.raw`(?:^\s*(?:if|elif|while|until)\b|\s&&\s|\s\|\|\s|^\s*!)[^#]*\|\s*(?:head\b|awk\b[^|]*\bexit\b)`,
  ].join('|')
);

test('no hook script ends a pipe in an early-exiting reader', () => {
  const offenders = [];
  for (const file of hookScripts()) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      if (EARLY_EXIT_READER.test(line)) offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
    });
    // A pipe continued onto the next line.
    lines.forEach((line, i) => {
      if (/\|\s*\\$/.test(line) && EARLY_EXIT_READER.test(`|${lines[i + 1] || ''}`.replace(/^\|\s*/, '| '))) {
        offenders.push(`${path.relative(ROOT, file)}:${i + 2}: ${(lines[i + 1] || '').trim()}`);
      }
    });
  }
  assert.deepStrictEqual(offenders, [], `use grep -q < <(producer) instead:\n${offenders.join('\n')}`);
});

// --- hook bytecode cache ---

// ADR 0047 (#1702): hooks run the command gate with plain `python3`, so Python
// caches bytecode in the installed plugin's scripts/hooks/_lib/__pycache__.
// Each test copies the hook tree into a fresh package root (ADR 0038 resolves
// resources from the physical script), so the cache starts empty.

const FRESH_COMMAND = 'npm test | tee out.log';
const BLOCKED_COMMAND = 'git commit --no-verify -m x';

function freshPackage() {
  const pkg = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bytecode-')));
  fs.cpSync(path.join(ROOT, 'scripts', 'hooks'), path.join(pkg, 'scripts', 'hooks'), {
    recursive: true,
    filter: (src) => path.basename(src) !== '__pycache__',
  });
  return pkg;
}

function withFixture(fn) {
  const pkg = freshPackage();
  const lib = path.join(pkg, 'scripts', 'hooks', '_lib');
  let repo = null;
  try {
    repo = mkBranchRepo('feature/x', { prefix: 'dhpk-bytecode-repo-' });
    return fn({ lib, repo, dispatch: path.join(pkg, 'scripts', 'hooks', 'pre-bash-dispatch.sh') });
  } finally {
    fs.chmodSync(lib, 0o755);
    rmRepo(pkg);
    if (repo) rmRepo(repo);
  }
}

function dispatch(fixture, command) {
  return bashHook(fixture.dispatch, command, { cwd: fixture.repo });
}

function pycacheFiles(lib) {
  const dir = path.join(lib, '__pycache__');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

test('testDispatch_nonTrivialCommandOnFreshRoot_writesGateModuleBytecode', () => {
  withFixture((fixture) => {
    assert.deepStrictEqual(pycacheFiles(fixture.lib), []);
    expectStatus(dispatch(fixture, FRESH_COMMAND), ALLOW, 'fresh root');
    const files = pycacheFiles(fixture.lib);
    assert.ok(
      files.some((name) => /^command_git_gate\.cpython-\d+\.pyc$/.test(name)),
      `expected command_git_gate bytecode, got [${files.join(', ')}]`
    );
  });
});

test('testDispatch_readOnlyLib_keepsVerdictAndWritesNothing', () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    console.log('  skip - read-only _lib cannot be enforced as root (chmod does not block uid 0)');
    return;
  }
  let writable;
  withFixture((fixture) => {
    writable = dispatch(fixture, FRESH_COMMAND);
    expectStatus(writable, ALLOW, 'writable baseline');
  });
  withFixture((fixture) => {
    fs.chmodSync(fixture.lib, 0o555);
    const readOnly = dispatch(fixture, FRESH_COMMAND);
    expectStatus(readOnly, ALLOW, 'read-only lib');
    assert.strictEqual(readOnly.status, writable.status);
    assert.strictEqual(readOnly.stderr, writable.stderr);
    assert.deepStrictEqual(pycacheFiles(fixture.lib), []);
  });
});

test('testDispatch_warmCache_blockedCommandStaysBlocked', () => {
  withFixture((fixture) => {
    expectStatus(dispatch(fixture, BLOCKED_COMMAND), BLOCK, 'cold');
    assert.ok(pycacheFiles(fixture.lib).length > 0, 'cold call must leave a bytecode cache for the warm call');
    expectStatus(dispatch(fixture, BLOCKED_COMMAND), BLOCK, 'warm');
  });
});

test('testDispatch_damagedBytecodeBody_blocksWithRuntimeFailure', () => {
  withFixture((fixture) => {
    expectStatus(dispatch(fixture, FRESH_COMMAND), ALLOW, 'warm-up');
    const cacheDir = path.join(fixture.lib, '__pycache__');
    const target = pycacheFiles(fixture.lib).find((name) => /^command_git_gate\.cpython-\d+\.pyc$/.test(name));
    assert.ok(target, 'warm-up must cache command_git_gate');
    const pyc = path.join(cacheDir, target);
    const header = fs.readFileSync(pyc).subarray(0, 16);
    fs.writeFileSync(pyc, Buffer.concat([header, Buffer.from([0xe3, 0x00])]));
    const damaged = dispatch(fixture, FRESH_COMMAND);
    expectStatus(damaged, BLOCK, 'damaged bytecode body');
    assert.match(damaged.stderr, /credential inspection failure: runtime/);
  });
});

test('testGate_bytecodeCacheDirectory_isNotGroupOrWorldWritable', () => {
  withFixture((fixture) => {
    const previous = process.umask(0o000);
    let result;
    try {
      result = dispatch(fixture, FRESH_COMMAND);
    } finally {
      process.umask(previous);
    }
    expectStatus(result, ALLOW, 'permissive umask');
    const mode = fs.statSync(path.join(fixture.lib, '__pycache__')).mode & 0o777;
    assert.strictEqual(mode & 0o022, 0, `__pycache__ mode ${mode.toString(8)} must not be group/world writable`);
  });
});

run('hook-process');
