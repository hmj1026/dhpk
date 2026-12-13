'use strict';

// JS, PHP, and Swift pre-commit hooks must read candidate names as NUL records.
// core.quotePath quoting must not drop a non-ASCII path or split a newline.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { mkRepo, rmRepo, runHook } = require('./_lib/hookharness');

const ROOT = path.join(__dirname, '..');
const HOOKS = {
  js: path.join(ROOT, 'modules/js/hooks/pre-commit-js-validation.sh'),
  php: path.join(ROOT, 'modules/php-7.4/hooks/pre-commit-php-validation.sh'),
  swift: path.join(ROOT, 'modules/xcode-tooling/hooks/pre-commit-swift-build.sh'),
  python: path.join(ROOT, 'modules/python/hooks/pre-commit-python-validation.sh'),
};
const MODULES = {
  js: 'js',
  php: 'php-7.4',
  swift: 'xcode-tooling',
  python: 'python',
};
const DISPATCHER = path.join(ROOT, 'scripts/hooks/pre-bash-dispatch.sh');

function writeStub(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(process.env.ARGV_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(1);
`);
  fs.chmodSync(file, 0o755);
}

function writePythonStub(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) process.exit(0);
fs.appendFileSync(process.env.ARGV_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(1);
`);
  fs.chmodSync(file, 0o755);
}

function writeRel(repo, rel, content = 'x\n') {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function stage(repo, relPaths) {
  const input = Buffer.concat(relPaths.map((rel) => Buffer.concat([
    Buffer.from(rel, 'utf8'),
    Buffer.from([0]),
  ])));
  const res = spawnSync('git', ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], {
    cwd: repo,
    input,
  });
  if (res.status !== 0) throw new Error(`git add failed: ${res.stderr.toString()}`);
}

function readLog(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function withRepo(fn) {
  const repo = mkRepo({ prefix: 'dhpk-staged-nul-', gitConfig: true });
  spawnSync('git', ['config', 'core.quotePath', 'true'], { cwd: repo });
  const logPath = path.join(repo, 'calls.log');
  try {
    return fn(repo, logPath);
  } finally {
    rmRepo(repo);
  }
}

function prepareModuleRepo(repo, module) {
  switch (module) {
    case 'js':
      writeRel(repo, 'node_modules/.keep', '');
      writeRel(repo, 'src/app/target.js', 'export const target = 1;\n');
      stage(repo, ['node_modules/.keep', 'src/app/target.js']);
      return;
    case 'php':
      writeRel(repo, '.php-cs-fixer.dist.php', '<?php\n');
      writeRel(repo, 'src/target.php', '<?php\n');
      stage(repo, ['.php-cs-fixer.dist.php', 'src/target.php']);
      return;
    case 'swift':
      writeRel(repo, 'Package.swift', '// swift-tools-version:5.9\n');
      writeRel(repo, 'Sources/Target.swift', 'let target = 1\n');
      stage(repo, ['Package.swift', 'Sources/Target.swift']);
      return;
    case 'python':
      writeRel(repo, 'pyproject.toml', '[project]\nname = "target"\n');
      writeRel(repo, 'target.py', 'target = 1\n');
      stage(repo, ['pyproject.toml', 'target.py']);
      return;
    default:
      throw new Error(`unknown module fixture: ${module}`);
  }
}

function installModuleTools(repo, module, bin, logPath) {
  const env = { ARGV_LOG: logPath, PATH: `${bin}:${process.env.PATH}` };
  switch (module) {
    case 'js':
      writeStub(path.join(bin, 'npm'));
      return env;
    case 'php':
      writeStub(path.join(repo, 'vendor/bin/php-cs-fixer'));
      return env;
    case 'swift':
      writeStub(path.join(bin, 'swift'));
      env.CLAUDE_PLUGIN_OPTION_SWIFT_BUILD_SKIP_TESTS = 'true';
      return env;
    case 'python':
      writePythonStub(path.join(bin, 'ruff'));
      env.CLAUDE_PLUGIN_OPTION_PYTHON_RUNNER = '';
      env.CLAUDE_PLUGIN_OPTION_PYTHON_TYPECHECKER = 'none';
      return env;
    default:
      throw new Error(`unknown module tools: ${module}`);
  }
}

function runModule(hook, repo, logPath, env, command = 'git commit -m audit') {
  return runHook(hook, {
    payload: { tool_name: 'Bash', tool_input: { command } },
    cwd: repo,
    projectDir: repo,
    env: { ARGV_LOG: logPath, ...env },
    timeout: 15000,
  });
}

function prepareCandidate(repo, rel, tracked) {
  if (!tracked) {
    writeRel(repo, rel, 'export const candidate = 1;\n');
    return;
  }
  writeRel(repo, rel, 'export const candidate = 0;\n');
  stage(repo, [rel]);
  const commit = spawnSync('git', ['commit', '-q', '-m', 'base'], { cwd: repo, encoding: 'utf8' });
  if (commit.status !== 0) throw new Error(`git commit failed: ${commit.stderr}`);
  writeRel(repo, rel, 'export const candidate = 1;\n');
}

const NON_PLAIN_COMMANDS = [
  (rel) => ({ command: `git add ${rel} && git commit -m x`, tracked: false }),
  (rel) => ({ command: 'git add -A; git commit -m x', tracked: false }),
  () => ({ command: 'git commit -a -m x', tracked: true }),
  () => ({ command: 'git commit -am x', tracked: true }),
  (rel) => ({ command: `git commit -m x -- ${rel}`, tracked: true }),
  (rel) => ({ command: `git commit --include -m x ${rel}`, tracked: false }),
];
function runDispatcher(module, repo, logPath, env, command) {
  return runHook(DISPATCHER, {
    payload: { tool_name: 'Bash', tool_input: { command } },
    cwd: repo,
    projectDir: repo,
    env: {
      ARGV_LOG: logPath,
      ...env,
      DHPK_ACTIVE_MODULES: MODULES[module],
      DHPK_BRANCH_SAFETY: 'warn',
    },
    timeout: 15000,
  });
}

test('JS gate runs for ASCII and quoted non-ASCII frontend files', () => {
  withRepo((repo, logPath) => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-js-bin-'));
    try {
      writeStub(path.join(bin, 'npm'));
      writeRel(repo, 'node_modules/.keep', '');
      for (const rel of ['src/app/plain.js', 'src/app/日本.js', 'src/app/say "hi".js', 'src/app/line\nbreak.js']) {
        writeRel(repo, rel, 'export const n = 1;\n');
        stage(repo, [rel]);
        const res = runModule(HOOKS.js, repo, logPath, { PATH: `${bin}:${process.env.PATH}` });
        assert.strictEqual(res.status, 2, `${JSON.stringify(rel)} ${res.status} ${res.stderr}`);
        spawnSync('git', ['rm', '-q', '--cached', '--pathspec-from-file=-', '--pathspec-file-nul'], {
          cwd: repo,
          input: Buffer.concat([Buffer.from(rel, 'utf8'), Buffer.from([0])]),
        });
      }
      const calls = readLog(logPath);
      assert.strictEqual(calls.length, 4, JSON.stringify(calls));
      for (const argv of calls) assert.deepStrictEqual(argv.slice(0, 3), ['run', '--silent', 'lint']);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});

test('JS gate stays skipped when no frontend file is staged', () => {
  withRepo((repo, logPath) => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-js-bin-'));
    try {
      writeStub(path.join(bin, 'npm'));
      writeRel(repo, 'node_modules/.keep', '');
      writeRel(repo, 'README.md', 'notes\n');
      stage(repo, ['README.md']);
      const res = runModule(HOOKS.js, repo, logPath, { PATH: `${bin}:${process.env.PATH}` });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.deepStrictEqual(readLog(logPath), []);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});

test('PHP gate receives ASCII, non-ASCII, quote, and newline paths as whole argv', () => {
  withRepo((repo, logPath) => {
    writeStub(path.join(repo, 'vendor/bin/phpstan'));
    writeRel(repo, 'phpstan.neon', 'parameters:\n');
    const names = ['src/plain.php', 'src/日本.php', 'src/say "hi".php', 'src/line\nbreak.php'];
    for (const rel of names) writeRel(repo, rel, '<?php\n');
    writeRel(repo, 'vendor/hidden.php', '<?php\n');
    stage(repo, [...names, 'vendor/hidden.php']);
    const res = runModule(HOOKS.php, repo, logPath);
    assert.strictEqual(res.status, 2, res.stderr);
    const calls = readLog(logPath);
    assert.strictEqual(calls.length, 1, JSON.stringify(calls));
    for (const rel of names) assert.ok(calls[0].includes(rel), JSON.stringify(calls[0]));
    assert.ok(!calls[0].includes('vendor/hidden.php'));
    assert.strictEqual(calls[0].filter((arg) => arg.includes('\n')).length, 1);
  });
});

test('PHP gate stays skipped when only vendor PHP is staged', () => {
  withRepo((repo, logPath) => {
    writeStub(path.join(repo, 'vendor/bin/phpstan'));
    writeRel(repo, 'phpstan.neon', 'parameters:\n');
    writeRel(repo, 'vendor/hidden.php', '<?php\n');
    stage(repo, ['vendor/hidden.php']);
    const res = runModule(HOOKS.php, repo, logPath);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.deepStrictEqual(readLog(logPath), []);
  });
});

test('Swift gate runs for ASCII, non-ASCII, and newline package files', () => {
  withRepo((repo, logPath) => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-swift-bin-'));
    try {
      writeStub(path.join(bin, 'swift'));
      writeRel(repo, 'Package.swift', '// swift-tools-version:5.9\n');
      stage(repo, ['Package.swift']);
      spawnSync('git', ['commit', '-q', '-m', 'package'], { cwd: repo });
      for (const rel of ['Sources/plain.swift', 'Sources/日本.swift', 'Sources/line\nbreak.swift']) {
        writeRel(repo, rel, 'let n = 1\n');
        stage(repo, [rel]);
        const res = runModule(HOOKS.swift, repo, logPath, {
          PATH: `${bin}:${process.env.PATH}`,
          CLAUDE_PLUGIN_OPTION_SWIFT_BUILD_SKIP_TESTS: 'true',
          CLAUDE_PLUGIN_OPTION_SWIFT_TEST_ONLY: 'UnitTests',
          CLAUDE_PLUGIN_OPTION_SWIFT_TEST_SKIP: 'UITests',
        });
        assert.strictEqual(res.status, 2, `${JSON.stringify(rel)} ${res.status} ${res.stderr}`);
        spawnSync('git', ['rm', '-q', '--cached', '--pathspec-from-file=-', '--pathspec-file-nul'], {
          cwd: repo,
          input: Buffer.concat([Buffer.from(rel, 'utf8'), Buffer.from([0])]),
        });
      }
      const calls = readLog(logPath);
      assert.strictEqual(calls.length, 3, JSON.stringify(calls));
      for (const argv of calls) assert.deepStrictEqual(argv, ['build']);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});

test('Swift gate stays skipped when no Swift file is staged', () => {
  withRepo((repo, logPath) => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-swift-bin-'));
    try {
      writeStub(path.join(bin, 'swift'));
      writeRel(repo, 'Package.swift', '// swift-tools-version:5.9\n');
      writeRel(repo, 'README.md', 'notes\n');
      stage(repo, ['README.md']);
      const res = runModule(HOOKS.swift, repo, logPath, {
        PATH: `${bin}:${process.env.PATH}`,
        CLAUDE_PLUGIN_OPTION_SWIFT_BUILD_SKIP_TESTS: 'true',
      });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.deepStrictEqual(readLog(logPath), []);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});

test('JS gate checks candidate files for every non-plain commit form', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-js-candidate-bin-'));
  writeStub(path.join(bin, 'npm'));
  try {
    for (const makeCase of NON_PLAIN_COMMANDS) {
      withRepo((repo, logPath) => {
        writeRel(repo, 'node_modules/.keep', '');
        const rel = 'src/app/candidate.js';
        const scenario = makeCase(rel);
        prepareCandidate(repo, rel, scenario.tracked);
        const res = runModule(HOOKS.js, repo, logPath, { PATH: `${bin}:${process.env.PATH}` }, scenario.command);
        assert.strictEqual(res.status, 2, `${scenario.command}: ${res.status} ${res.stderr}`);
        const calls = readLog(logPath);
        assert.ok(calls.length > 0, `${scenario.command}: no npm call`);
        assert.deepStrictEqual(calls[0].slice(0, 3), ['run', '--silent', 'lint']);
      });
    }
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test('PHP gate checks candidate files for every non-plain commit form', () => {
  for (const makeCase of NON_PLAIN_COMMANDS) {
    withRepo((repo, logPath) => {
      writeStub(path.join(repo, 'vendor/bin/phpstan'));
      writeRel(repo, 'phpstan.neon', 'parameters:\n');
      const rel = 'src/candidate.php';
      const scenario = makeCase(rel);
      prepareCandidate(repo, rel, scenario.tracked);
      const res = runModule(HOOKS.php, repo, logPath, {}, scenario.command);
      assert.strictEqual(res.status, 2, `${scenario.command}: ${res.status} ${res.stderr}`);
      assert.ok(readLog(logPath).length > 0, `${scenario.command}: no PHP tool call`);
    });
  }
});

test('Swift gate checks candidate files for every non-plain commit form', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-swift-candidate-bin-'));
  writeStub(path.join(bin, 'swift'));
  try {
    for (const makeCase of NON_PLAIN_COMMANDS) {
      withRepo((repo, logPath) => {
        writeRel(repo, 'Package.swift', '// swift-tools-version:5.9\n');
        stage(repo, ['Package.swift']);
        const base = spawnSync('git', ['commit', '-q', '-m', 'package'], { cwd: repo, encoding: 'utf8' });
        if (base.status !== 0) throw new Error(`git commit failed: ${base.stderr}`);
        const rel = 'Sources/Candidate.swift';
        const scenario = makeCase(rel);
        prepareCandidate(repo, rel, scenario.tracked);
        const res = runModule(HOOKS.swift, repo, logPath, {
          PATH: `${bin}:${process.env.PATH}`,
          CLAUDE_PLUGIN_OPTION_SWIFT_BUILD_SKIP_TESTS: 'true',
          CLAUDE_PLUGIN_OPTION_SWIFT_BUILD_RECEIPT: '',
        }, scenario.command);
        assert.strictEqual(res.status, 2, `${scenario.command}: ${res.status} ${res.stderr}`);
        const calls = readLog(logPath);
        assert.ok(calls.length > 0, `${scenario.command}: no Swift tool call`);
        assert.deepStrictEqual(calls[0], ['build']);
      });
    }
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
});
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
    for (const [module, hook] of Object.entries(HOOKS)) {
      const repo = mkRepo({ prefix: 'dhpk-staged-target-' });
      const targetParent = mkRepo({ prefix: 'dhpk-staged-target-' });
      const target = targetSuffix ? path.join(targetParent, targetSuffix) : targetParent;
      if (targetSuffix) {
        fs.mkdirSync(target, { recursive: true });
        const init = spawnSync('git', ['init', '-q'], { cwd: target });
        assert.strictEqual(init.status, 0, `${module} target git init: ${init.stderr}`);
      }
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-staged-target-bin-'));
      const logPath = path.join(repo, 'calls.log');
      try {
        prepareModuleRepo(repo, module);
        prepareModuleRepo(target, module);
        const env = installModuleTools(target, module, bin, logPath);
        const command = commandFor(repo, target, targetParent);
        const direct = runModule(hook, repo, logPath, env, command);
        assert.strictEqual(direct.status, 2, `${module} direct: ${command}: ${direct.stderr}`);
        assert.doesNotMatch(direct.stderr, /blocked: target repository is not a literal path/, `${module} direct: ${command}`);
        assert.ok(readLog(logPath).length > 0, `${module} direct tool calls: ${command}`);

        fs.writeFileSync(logPath, '');
        const dispatched = runDispatcher(module, repo, logPath, env, command);
        assert.strictEqual(dispatched.status, 2, `${module} dispatcher: ${command}: ${dispatched.stderr}`);
        assert.doesNotMatch(dispatched.stderr, /blocked: target repository is not a literal path/, `${module} dispatcher: ${command}`);
        assert.ok(readLog(logPath).length > 0, `${module} dispatcher tool calls: ${command}`);
      } finally {
        rmRepo(repo);
        rmRepo(targetParent);
        fs.rmSync(bin, { recursive: true, force: true });
      }
    }
  });
}

const RESOLVED_TILDE_COMMIT_TARGETS = [
  ['cd tilde target', (_repo, target) => `cd ~/${path.basename(target)} && git commit -m audit`],
  ['git -C tilde target', (_repo, target) => `git -C ~/${path.basename(target)} commit -m audit`],
];

for (const [label, commandFor] of RESOLVED_TILDE_COMMIT_TARGETS) {
  test(`#1892 still resolves ${label} commit target`, () => {
    for (const [module, hook] of Object.entries(HOOKS)) {
      const repo = mkRepo({ prefix: 'dhpk-staged-target-' });
      const target = mkRepo({ prefix: 'dhpk-staged-target-' });
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-staged-target-bin-'));
      const logPath = path.join(repo, 'calls.log');
      try {
        prepareModuleRepo(repo, module);
        prepareModuleRepo(target, module);
        const env = { ...installModuleTools(target, module, bin, logPath), HOME: path.dirname(target) };
        const command = commandFor(repo, target);
        const direct = runModule(hook, repo, logPath, env, command);
        assert.strictEqual(direct.status, 2, `${module} direct: ${command}: ${direct.stderr}`);
        assert.doesNotMatch(direct.stderr, /blocked: target repository is not a literal path/, `${module} direct: ${command}`);
        assert.ok(readLog(logPath).length > 0, `${module} direct tool calls: ${command}`);

        fs.writeFileSync(logPath, '');
        const dispatched = runDispatcher(module, repo, logPath, env, command);
        assert.strictEqual(dispatched.status, 2, `${module} dispatcher: ${command}: ${dispatched.stderr}`);
        assert.doesNotMatch(dispatched.stderr, /blocked: target repository is not a literal path/, `${module} dispatcher: ${command}`);
        assert.ok(readLog(logPath).length > 0, `${module} dispatcher tool calls: ${command}`);
      } finally {
        rmRepo(repo);
        rmRepo(target);
        fs.rmSync(bin, { recursive: true, force: true });
      }
    }
  });
}

const UNRESOLVED_COMMIT_TARGETS = [
  ['same-command variable pushd', (_repo, target) => `W=${target}; pushd $W >/dev/null; git commit -m audit`],
  ['same-command variable suffix through pushd', () => 'S=/abs; pushd $S/x; git commit -m audit'],
  ['relative same-command directory assignment', () => 'W=rel/dir; git -C $W commit -m audit'],
  ['relative same-command directory assignment with suffix', () => 'S=rel; git -C $S/x commit -m audit'],
  ['unset same-command directory variable', () => 'git -C $UNSET_DIR_1892 commit -m audit'],
  ['non-literal same-command directory assignment', () => 'W=$(pwd); git -C $W commit -m audit'],
  ['rebound same-command directory variable', () => 'W=/a; W=/b; git -C $W commit -m audit'],
  ['rebound same-command directory assignment with suffix', () => 'S=/a; S=/b; git -C $S/x commit -m audit'],
  ['parent traversal in same-command directory suffix', () => 'S=/abs; git -C $S/../x commit -m audit'],
  ['glob in same-command directory suffix', () => 'S=/abs; git -C $S/*/x commit -m audit'],
  ['GIT_INDEX_FILE', (repo) => `GIT_INDEX_FILE=${repo}/.git/alt-index git commit -m audit`],
  ['GIT_DIR', (repo) => `GIT_DIR=${repo}/.git git commit -m audit`],
  ['GIT_WORK_TREE', (repo) => `GIT_WORK_TREE=${repo} git commit -m audit`],
  ['git-dir and work-tree equals options', (_repo, target) => `git --git-dir=${target}/.git --work-tree=${target} commit -m y`],
  ['git-dir and work-tree separate options', (_repo, target) => `git --git-dir ${target}/.git --work-tree ${target} commit -m y`],
  ['git-dir equals option', (_repo, target) => `git --git-dir=${target}/.git commit -m y`],
  ['git-dir separate option', (_repo, target) => `git --git-dir ${target}/.git commit -m y`],
  ['work-tree equals option', (_repo, target) => `git --work-tree=${target} commit -m y`],
  ['work-tree separate option', (_repo, target) => `git --work-tree ${target} commit -m y`],
  ['GIT_CONFIG_GLOBAL', (repo) => `GIT_CONFIG_GLOBAL=${repo}/global.gitconfig git commit -m audit`],
];

for (const [label, commandFor] of UNRESOLVED_COMMIT_TARGETS) {
  test(`#1892 ${label} commit target blocks every module hook directly and through dispatch`, () => {
    for (const [module, hook] of Object.entries(HOOKS)) {
      const repo = mkRepo({ prefix: 'dhpk-staged-target-' });
      const target = mkRepo({ prefix: 'dhpk-staged-target-' });
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-staged-target-bin-'));
      const logPath = path.join(repo, 'calls.log');
      try {
        prepareModuleRepo(repo, module);
        prepareModuleRepo(target, module);
        const env = installModuleTools(repo, module, bin, logPath);
        const command = commandFor(repo, target);
        const direct = runModule(hook, repo, logPath, env, command);
        assert.strictEqual(direct.status, 2, `${module} direct: ${command}: ${direct.stderr}`);
        assert.match(direct.stderr, /blocked:/, `${module} direct: ${command}`);
        assert.deepStrictEqual(readLog(logPath), [], `${module} direct tool calls: ${command}`);

        fs.writeFileSync(logPath, '');
        const dispatched = runDispatcher(module, repo, logPath, env, command);
        assert.strictEqual(dispatched.status, 2, `${module} dispatcher: ${command}: ${dispatched.stderr}`);
        assert.match(dispatched.stderr, /blocked:/, `${module} dispatcher: ${command}`);
        assert.deepStrictEqual(readLog(logPath), [], `${module} dispatcher tool calls: ${command}`);
      } finally {
        rmRepo(repo);
        rmRepo(target);
        fs.rmSync(bin, { recursive: true, force: true });
      }
    }
  });
}

const SKIPPED_COMMIT_TARGETS = [
  ['cwd after mkdir', 'mkdir sub && cd sub && git commit -m audit'],
  ['missing -C work tree', 'git -C /nonexistent-dir-xyz commit -m x'],
  ['init before commit', 'mkdir -p /nonexistent-1908/new && cd /nonexistent-1908/new && git init -q && git commit -q --allow-empty -m init'],
];

for (const [label, command] of SKIPPED_COMMIT_TARGETS) {
  test(`#1908 ${label} skips every module hook directly and through dispatch`, () => {
    for (const [module, hook] of Object.entries(HOOKS)) {
      const repo = mkRepo({ prefix: 'dhpk-staged-target-' });
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-staged-target-bin-'));
      const logPath = path.join(repo, 'calls.log');
      try {
        prepareModuleRepo(repo, module);
        const env = installModuleTools(repo, module, bin, logPath);
        for (const [route, runHook, entry] of [['direct', runModule, hook], ['dispatcher', runDispatcher, module]]) {
          const result = runHook(entry, repo, logPath, env, command);
          const context = `${module} ${route}: ${command}`;
          assert.strictEqual(result.status, 0, `${context}: ${result.stderr}`);
          assert.doesNotMatch(result.stderr, /blocked:/, context);
          assert.deepStrictEqual(readLog(logPath), [], context);
        }
      } finally {
        rmRepo(repo);
        fs.rmSync(bin, { recursive: true, force: true });
      }
    }
  });
}

run('pre-commit-staged-paths');
