'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkRepo, rmRepo, runHook } = require('./hookharness');
const { makeTempDir } = require('./temp-dir');

const ROOT = path.join(__dirname, '..', '..');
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

// The same answers without a Node start, for suites that only count the tool calls.
function writeShellStub(file, { answersVersion = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const version = answersVersion ? 'case " $* " in *" --version "*) exit 0 ;; esac\n' : '';
  fs.writeFileSync(file, `#!/bin/bash\n${version}echo '["call"]' >> "$ARGV_LOG"\nexit 1\n`, { mode: 0o755 });
}
const NODE_STUBS = { tool: writeStub, python: writePythonStub };
const SHELL_STUBS = { tool: writeShellStub, python: (file) => writeShellStub(file, { answersVersion: true }) };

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

function installModuleTools(repo, module, bin, logPath, stubs = NODE_STUBS) {
  const env = { ARGV_LOG: logPath, PATH: `${bin}:${process.env.PATH}` };
  switch (module) {
    case 'js':
      stubs.tool(path.join(bin, 'npm'));
      return env;
    case 'php':
      stubs.tool(path.join(repo, 'vendor/bin/php-cs-fixer'));
      return env;
    case 'swift':
      stubs.tool(path.join(bin, 'swift'));
      env.CLAUDE_PLUGIN_OPTION_SWIFT_BUILD_SKIP_TESTS = 'true';
      return env;
    case 'python':
      stubs.python(path.join(bin, 'ruff'));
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

// The repositories of one module, shared by the cases of a suite in the batch lane. The hooks only
// read them, because each tool is a stub. `toolsIn` names the repositories that get a repo-local tool.
function sharedModuleFixture(module, toolsIn) {
  const root = fs.realpathSync(makeTempDir('dhpk-staged-target-'));
  const repos = {
    repo: path.join(root, 'repo'),
    target: path.join(root, 'target'),
    targetParent: path.join(root, 'parent'),
    nested: path.join(root, 'parent', 'sub'),
  };
  for (const [name, dir] of Object.entries(repos)) {
    fs.mkdirSync(dir, { recursive: true });
    const init = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
    if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`);
    // The parent stays empty, so a hook that stops at the parent finds nothing to check.
    if (name !== 'targetParent') prepareModuleRepo(dir, module);
  }
  const bin = path.join(root, 'bin');
  const env = {};
  for (const name of toolsIn) Object.assign(env, installModuleTools(repos[name], module, bin, '', SHELL_STUBS));
  delete env.ARGV_LOG;
  // Each hook call has its own log, because the calls of a batch run at the same time.
  const logs = new Map();
  const logPath = (call, command) => {
    const name = `${call.replace(/[^\w]+/g, '-')}.log`;
    const owner = JSON.stringify([call, command]);
    if (logs.has(name) && logs.get(name) !== owner) throw new Error(`two hook calls share the log ${name}: ${logs.get(name)} | ${owner}`);
    logs.set(name, owner);
    return path.join(root, name);
  };
  return { ...repos, env, logPath };
}

module.exports = {
  HOOKS,
  writeStub,
  writeRel,
  stage,
  readLog,
  withRepo,
  prepareModuleRepo,
  installModuleTools,
  sharedModuleFixture,
  runModule,
  runDispatcher,
};
