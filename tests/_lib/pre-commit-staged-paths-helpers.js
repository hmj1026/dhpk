'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkRepo, rmRepo, runHook } = require('./hookharness');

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

module.exports = {
  HOOKS,
  writeStub,
  writeRel,
  stage,
  readLog,
  withRepo,
  prepareModuleRepo,
  installModuleTools,
  runModule,
  runDispatcher,
};
