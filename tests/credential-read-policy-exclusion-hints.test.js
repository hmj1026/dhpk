'use strict';

const { run, assert, test: plainTest } = require('./_lib/tinytest');
const { runHook: runHookAt } = require('./_lib/hookharness');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

// (#1812) A tree the bounded scan cannot finish blocks as recursive_unproven; the
// block must hand the caller the exact exclusion arguments for the effective patterns.
const DEFAULT_PATTERNS = ['.env', '.env.*', 'my.cnf', 'debian.cnf', '*.pem', 'id_rsa*', 'credentials*'];
const HINT_CWD = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-credential-hint-')));
process.on('exit', () => fs.rmSync(HINT_CWD, { recursive: true, force: true }));
let hintFixtures;
function hintTrees() {
  if (hintFixtures) return hintFixtures;
  const small = path.join(HINT_CWD, 'small');
  fs.mkdirSync(small);
  fs.writeFileSync(path.join(small, 'spec.md'), 'synthetic');
  const big = path.join(HINT_CWD, 'big');
  for (let d = 0; d < 21; d += 1) {
    const dir = path.join(big, `d${d}`);
    fs.mkdirSync(dir, { recursive: true });
    for (let f = 0; f < 1000; f += 1) fs.writeFileSync(path.join(dir, `f${f}.md`), '');
  }
  hintFixtures = { small, big };
  return hintFixtures;
}
const hintBash = (command, patterns) => runHookAt('pre-bash-guard.sh', {
  cwd: HINT_CWD,
  payload: { tool_input: { command } },
  env: patterns ? { CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS: JSON.stringify(patterns) } : {},
  deleteEnv: patterns ? [] : ['CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS'],
  timeout: 60000,
});
const pasteable = (stderr) => {
  const match = /\(pasteable: (.*)\), or target/.exec(stderr);
  assert.ok(match, `no pasteable arguments in: ${stderr}`);
  return match[1];
};

plainTest('rg block on an unscannable tree lists the default exclusion arguments and the pasted command is allowed (#1812)', () => {
  hintTrees();
  const blockedRun = hintBash('rg -n -l foo big');
  assert.strictEqual(blockedRun.status, 2, blockedRun.stderr);
  assert.match(blockedRun.stderr, /entry limit|time limit/);
  for (const pattern of DEFAULT_PATTERNS) assert.ok(blockedRun.stderr.includes(`--glob "!${pattern}"`), `${pattern}: ${blockedRun.stderr}`);
  const rebuilt = hintBash(`rg -n -l foo ${pasteable(blockedRun.stderr)} big`);
  assert.strictEqual(rebuilt.status, 0, rebuilt.stderr);
});

plainTest('rg block lists custom patterns and the pasted command is allowed (#1812)', () => {
  hintTrees();
  for (const patterns of [['*.secret'], ['**/*.key'], ['a)b'], ['.ssh/']]) {
    const blockedRun = hintBash('rg -n -l foo big', patterns);
    assert.strictEqual(blockedRun.status, 2, blockedRun.stderr);
    const args = pasteable(blockedRun.stderr);
    for (const pattern of DEFAULT_PATTERNS) assert.ok(args.includes(`--glob "!${pattern}"`), `${pattern}: ${args}`);
    const custom = path.posix.basename(patterns[0].replace(/\/+$/, ''));
    assert.ok(args.includes(`--glob "!${custom}"`), `${patterns[0]}: ${args}`);
    const rebuilt = hintBash(`rg -n -l foo ${args} big`, patterns);
    assert.strictEqual(rebuilt.status, 0, `${patterns[0]}: ${rebuilt.stderr}`);
  }
});

plainTest('grep block uses the --exclude form and the pasted command is allowed (#1812)', () => {
  hintTrees();
  const blockedRun = hintBash('grep -rn foo big', ['*.secret']);
  assert.strictEqual(blockedRun.status, 2, blockedRun.stderr);
  const args = pasteable(blockedRun.stderr);
  for (const pattern of [...DEFAULT_PATTERNS, '*.secret']) assert.ok(args.includes(`--exclude="${pattern}"`), `${pattern}: ${args}`);
  assert.ok(!args.includes('--glob'), args);
  const rebuilt = hintBash(`grep -rn foo ${args} big`, ['*.secret']);
  assert.strictEqual(rebuilt.status, 0, rebuilt.stderr);
});

plainTest('a small tree without protected files stays allowed with and without custom patterns (#1812, #1219)', () => {
  hintTrees();
  for (const patterns of [null, ['*.secret'], ['secrets/**']]) {
    for (const command of ['rg -n foo small', 'grep -rn foo small']) {
      const result = hintBash(command, patterns);
      assert.strictEqual(result.status, 0, `${command} ${JSON.stringify(patterns)}: ${result.stderr}`);
    }
  }
});

plainTest('a wildcard-only final segment omits the pasteable list and names the unexpressible pattern (#1812)', () => {
  hintTrees();
  for (const patterns of [['secrets/**'], ['dir/*'], ['x/??']]) {
    for (const command of ['rg -n -l foo big', 'grep -rn foo big']) {
      const blockedRun = hintBash(command, patterns);
      assert.strictEqual(blockedRun.status, 2, blockedRun.stderr);
      assert.ok(!blockedRun.stderr.includes('(pasteable'), blockedRun.stderr);
      assert.ok(!/"!\*+"|="\*+"|"!\?+"|="\?+"/.test(blockedRun.stderr), blockedRun.stderr);
      assert.ok(blockedRun.stderr.includes('cannot be expressed as an exclusion argument'), blockedRun.stderr);
      assert.ok(blockedRun.stderr.includes(patterns[0]), blockedRun.stderr);
      assert.ok(blockedRun.stderr.includes('exclude every default and custom credential pattern'), blockedRun.stderr);
    }
  }
});

plainTest('a trailing-slash custom pattern is excluded by its name and the pasted command is allowed (#1812)', () => {
  hintTrees();
  for (const [command, flag] of [['rg -n -l foo', '--glob "!.ssh"'], ['grep -rn foo', '--exclude=".ssh"']]) {
    const blockedRun = hintBash(`${command} big`, ['.ssh/']);
    assert.strictEqual(blockedRun.status, 2, blockedRun.stderr);
    const args = pasteable(blockedRun.stderr);
    assert.ok(args.includes(flag), args);
    const rebuilt = hintBash(`${command} ${args} big`, ['.ssh/']);
    assert.strictEqual(rebuilt.status, 0, rebuilt.stderr);
  }
  const tree = path.join(HINT_CWD, 'withssh');
  fs.mkdirSync(path.join(tree, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(tree, '.ssh', 'known'), 'synthetic');
  for (const command of ['rg -n foo withssh', 'grep -rn foo withssh']) {
    const result = hintBash(command, ['.ssh/']);
    assert.strictEqual(result.status, 2, `${command}: ${result.stderr}`);
  }
});

plainTest('a pattern with control characters is not echoed raw and falls back to the generic clause (#1812)', () => {
  hintTrees();
  const blockedRun = hintBash('rg -n -l foo big', ['bad\u0007name']);
  assert.strictEqual(blockedRun.status, 2, blockedRun.stderr);
  assert.ok(!blockedRun.stderr.includes('\u0007'), JSON.stringify(blockedRun.stderr));
  assert.ok(!blockedRun.stderr.includes('(pasteable'), blockedRun.stderr);
  assert.ok(blockedRun.stderr.includes('cannot be expressed as an exclusion argument'), blockedRun.stderr);
});

plainTest('a pattern with shell metacharacters is quoted and the pasted command is allowed (#1812)', () => {
  hintTrees();
  const patterns = ['a"b$c`d'];
  const blockedRun = hintBash('rg -n -l foo big', patterns);
  assert.strictEqual(blockedRun.status, 2, blockedRun.stderr);
  const args = pasteable(blockedRun.stderr);
  assert.ok(args.includes("--glob '!a\"b$c`d'"), args);
  const rebuilt = hintBash(`rg -n -l foo ${args} big`, patterns);
  assert.strictEqual(rebuilt.status, 0, rebuilt.stderr);
});

plainTest('dot-segment and root-only patterns cannot be bypassed by dot or empty exclusions (#1812)', () => {
  hintTrees();
  const defaultGlobs = DEFAULT_PATTERNS.map((p) => `--glob "!${p}"`).join(' ');
  const defaultExcludes = DEFAULT_PATTERNS.map((p) => `--exclude="${p}"`).join(' ');
  const dotTree = path.join(HINT_CWD, 'dotcase');
  fs.mkdirSync(dotTree, { recursive: true });
  fs.writeFileSync(path.join(dotTree, 'a'), 'synthetic');

  for (const pat of ['a/.', 'a/./']) {
    const blockedRun = hintBash('rg -n -l foo big', [pat]);
    assert.strictEqual(blockedRun.status, 2, blockedRun.stderr);
    const args = pasteable(blockedRun.stderr);
    assert.ok(args.includes('--glob "!a"'), `${pat}: ${args}`);
    assert.ok(!args.includes('--glob "!."'), `${pat}: ${args}`);
    const dotBypass = hintBash(`rg -n foo ${defaultGlobs} --glob "!." dotcase`, [pat]);
    assert.strictEqual(dotBypass.status, 2, `${pat} dot bypass: ${dotBypass.stderr}`);
    const rebuilt = hintBash(`rg -n foo ${args} dotcase`, [pat]);
    assert.strictEqual(rebuilt.status, 0, `${pat}: ${rebuilt.stderr}`);
  }

  for (const pat of ['a/..', 'a/../', './', '..', '/', '//']) {
    const blockedRun = hintBash('env rg -n -l foo dotcase', [pat]);
    assert.strictEqual(blockedRun.status, 2, `${pat}: ${blockedRun.stderr}`);
    assert.ok(!blockedRun.stderr.includes('(pasteable'), `${pat}: ${blockedRun.stderr}`);
    assert.ok(blockedRun.stderr.includes('cannot be expressed as an exclusion argument'), `${pat}: ${blockedRun.stderr}`);
    assert.ok(blockedRun.stderr.includes(pat), `${pat}: ${blockedRun.stderr}`);
    for (const extra of ['--glob "!."', '--glob "!.."', '--glob "!"']) {
      const bypass = hintBash(`env rg -n -l foo ${defaultGlobs} ${extra} dotcase`, [pat]);
      assert.strictEqual(bypass.status, 2, `${pat} ${extra}: ${bypass.stderr}`);
    }
    for (const extra of ['--exclude="."', '--exclude=".."', '--exclude=""']) {
      const bypass = hintBash(`env grep -rn foo ${defaultExcludes} ${extra} dotcase`, [pat]);
      assert.strictEqual(bypass.status, 2, `${pat} ${extra}: ${bypass.stderr}`);
    }
  }
  const bigRootBlock = hintBash('rg -n -l foo big', ['/']);
  assert.strictEqual(bigRootBlock.status, 2, bigRootBlock.stderr);
  assert.ok(!bigRootBlock.stderr.includes('(pasteable'), bigRootBlock.stderr);
  assert.ok(bigRootBlock.stderr.includes("'/'"), bigRootBlock.stderr);
});

plainTest('an omitted list does not claim the exclusion arguments were shown (#1812)', () => {
  const gitRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-credential-git-hint-')));
  try {
    const big = path.join(gitRoot, 'big');
    for (let d = 0; d < 21; d += 1) {
      const dir = path.join(big, `d${d}`);
      fs.mkdirSync(dir, { recursive: true });
      for (let f = 0; f < 1000; f += 1) fs.writeFileSync(path.join(dir, `f${f}.md`), '');
    }
    const cleanEnv = { ...process.env };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
      delete cleanEnv[key];
    }
    execFileSync('git', ['init', '-q'], { cwd: gitRoot, env: cleanEnv });
    const gitHintBash = (command, patterns) => runHookAt('pre-bash-guard.sh', {
      cwd: gitRoot,
      payload: { tool_input: { command } },
      env: patterns ? { CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS: JSON.stringify(patterns) } : {},
      deleteEnv: patterns ? [] : ['CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS'],
      timeout: 60000,
    });
    const long = Array.from({ length: 150 }, (_, i) => `custom${String(i).padStart(4, '0')}`);
    for (const patterns of [long, ['secrets/**'], ['/'], ['a/..']]) {
      const blockedRun = gitHintBash('rg -n -l foo big', patterns);
      assert.strictEqual(blockedRun.status, 2, blockedRun.stderr);
      assert.ok(!blockedRun.stderr.includes('(pasteable'), blockedRun.stderr);
      assert.ok(!blockedRun.stderr.includes('need the exclusion arguments'), blockedRun.stderr);
      assert.ok(blockedRun.stderr.includes('need an exclusion for every default and custom credential pattern'), blockedRun.stderr);
    }
    const shown = gitHintBash('rg -n -l foo big', ['*.secret']);
    assert.ok(shown.stderr.includes('need the exclusion arguments'), shown.stderr);
  } finally {
    fs.rmSync(gitRoot, { recursive: true, force: true });
  }
});

run('credential-read-policy-exclusion-hints');
