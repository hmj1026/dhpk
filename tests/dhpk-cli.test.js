'use strict';

// Process-boundary contract for the dhpk entrypoint: help, version, unknown
// commands, and delegation to the existing install, harness, and distribution
// executables.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'dhpk');
const HOOK_MANIFEST = path.join(ROOT, '.pre-commit-hooks.yaml');
const INTEGRATIONS_DOC = path.join(ROOT, 'docs', 'integrations', 'module-check.md');
const USAGE = 'usage: dhpk <distribution|harness|install|check|project|run> [args...]\n'
  + '       dhpk run [--agent NAME] -- <cmd...>\n'
  + '       dhpk project srt [--print] [--agent NAME]\n'
  + '       dhpk project claude [--print] [--write PATH] [--agent NAME]\n'
  + '       dhpk project codex [--print] [--write PATH] [--agent NAME]\n'
  + '       dhpk check paths [--workspace DIR] [--history] [--json]\n'
  + '       dhpk check <module> (--staged|--from-ref <ref> --to-ref <ref>)\n'
  + '       dhpk <--version|--help>\n'
  + '       Other layers should rely only on the default full repository scan.\n'
  + '       --workspace DIR selects a diagnostic subtree scan. Paths are repository-relative.\n'
  + "       --history adds file names reachable from local refs and HEAD in a full clone under today's policy.\n"
  + '       It ignores replacement refs and skips historical symlinks. Committed targets use their own paths.\n'
  + '       It makes no claims about file contents, unfetched or unreachable objects, or files created later.\n'
  + '       Shallow history, grafts or resource limits cause exit 2.\n'
  + '       --json emits { "paths": [...] } with sorted repository-relative path strings.\n';

function invoke(args, cwd = ROOT) {
  return spawnSync('bash', [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
  });
}

function cleanCheckEnvironment(overrides = {}) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith('CLAUDE_PLUGIN_OPTION_')) delete env[name];
  }
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.CLAUDE_ENV_FILE;
  return { ...env, ...overrides };
}

function invokeCheck(args, cwd, overrides = {}) {
  return spawnSync('/bin/bash', [CLI, ...args], {
    cwd,
    env: cleanCheckEnvironment(overrides),
    encoding: 'utf8',
    timeout: 30000,
  });
}

function runGit(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.strictEqual(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trimEnd();
}

function initializeGitRepo(cwd) {
  runGit(cwd, ['init', '--quiet']);
  runGit(cwd, ['config', 'user.name', 'dhpk test']);
  runGit(cwd, ['config', 'user.email', 'dhpk-test@example.invalid']);
}

function withGitRepo(callback) {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk check repo '));
  try {
    initializeGitRepo(temporaryRoot);
    callback(temporaryRoot);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function writeExecutable(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/bash\n${body}`);
  fs.chmodSync(file, 0o755);
}

function writeFakeTool(binDirectory, name, { versionProbe = false } = {}) {
  const lines = [
    'set -u',
    ...(versionProbe ? ['if [[ "${1:-}" == --version ]]; then exit 0; fi'] : []),
    'printf "%s\\n" "$@" >> "$ARG_LOG"',
    'exit "${FAKE_TOOL_EXIT:-0}"',
  ];
  const file = path.join(binDirectory, name);
  writeExecutable(file, `${lines.join('\n')}\n`);
  return file;
}

function prepareModuleCheckRepo(repo) {
  const sourceDirectory = path.join(repo, 'src');
  fs.mkdirSync(sourceDirectory, { recursive: true });
  fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ scripts: { lint: 'true', typecheck: 'true' } }));
  const frontendDirectory = path.join(repo, 'frontend', 'app');
  fs.mkdirSync(frontendDirectory, { recursive: true });
  fs.writeFileSync(path.join(frontendDirectory, 'main.js'), 'const value = 1;\n');
  fs.writeFileSync(path.join(repo, '.php-cs-fixer.php'), '<?php return [];\n');
  fs.writeFileSync(path.join(sourceDirectory, 'app.php'), '<?php\n');
  fs.writeFileSync(path.join(repo, 'pyproject.toml'), '[tool.ruff]\n');
  fs.writeFileSync(path.join(sourceDirectory, 'app.py'), 'value = 1\n');
  fs.writeFileSync(path.join(repo, 'Package.swift'), '// fixture\n');
  const swiftDirectory = path.join(repo, 'Sources', 'App');
  fs.mkdirSync(swiftDirectory, { recursive: true });
  fs.writeFileSync(path.join(swiftDirectory, 'App.swift'), 'struct App {}\n');
}

function pathOnPath(command) {
  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(directory, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* not in this directory */ }
  }
  return '';
}

// A PATH directory of the named tools, outside the repository under test: the
// launcher uses no PATH entry of the project.
function withToolBin(names, callback) {
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk check tools '));
  try {
    for (const name of names) {
      const source = pathOnPath(name);
      assert.ok(source, `missing test prerequisite ${name}`);
      fs.symlinkSync(source, path.join(tools, name));
    }
    callback(tools);
  } finally {
    fs.rmSync(tools, { recursive: true, force: true });
  }
}

function copyDirectory(source, destination) {
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) copyDirectory(from, to);
    else if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else fs.copyFileSync(from, to);
  }
}

function invokeEntrypoint(executable, prefix, args, cwd = ROOT) {
  return spawnSync('bash', [path.join(ROOT, 'bin', executable), ...prefix, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
  });
}

test('testDhpkCli_helpForms_exitZeroAndListSubcommands', () => {
  for (const args of [[], ['--help'], ['-h'], ['help']]) {
    const label = args.length === 0 ? '(no args)' : args[0];
    const result = invoke(args);
    assert.strictEqual(result.status, 0, label);
    assert.strictEqual(result.stdout, USAGE, label);
    assert.strictEqual(result.stderr, '', label);
  }
});

test('testDhpkCli_versionFlags_printPackageJsonVersion', () => {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  for (const flag of ['--version', '-v']) {
    for (const cwd of [ROOT, os.tmpdir()]) {
      const result = invoke([flag], cwd);
      const label = `${flag} cwd=${cwd}`;
      assert.strictEqual(result.status, 0, label);
      assert.strictEqual(result.stdout, `${version}\n`, label);
      assert.strictEqual(result.stderr, '', label);
    }
  }
});

test('testDhpkCli_unknownSubcommand_exits64AndNamesSubcommands', () => {
  for (const args of [['not-a-command'], ['--bogus']]) {
    const result = invoke(args);
    assert.strictEqual(result.status, 64, args[0]);
    assert.strictEqual(result.stdout, '', args[0]);
    assert.strictEqual(result.stderr, USAGE, args[0]);
  }
});

test('testDhpkCli_install_execsInstallerWithRemainingArgs', () => {
  const result = invoke(['install', 'cursor', 'status', '--sentinel-option']);
  assert.strictEqual(result.status, 64);
  assert.strictEqual(result.stderr, "dhpk-install: unknown option '--sentinel-option'\n");
});

test('testDhpkCli_harness_keepsForwardingToHarnessExecutable', () => {
  const result = invoke(['harness', 'not-a-phase']);
  assert.strictEqual(result.status, 64);
  assert.strictEqual(result.stderr, "unknown phase 'not-a-phase'\n");
});

test('testDhpkCli_distribution_keepsForwardingToDistributionExecutable', () => {
  const result = invoke(['distribution', 'not-a-surface', 'generate']);
  assert.strictEqual(result.status, 64);
  assert.strictEqual(result.stderr, "dhpk distribution: unknown surface 'not-a-surface'\n");
});

for (const linkKind of ['absolute', 'relative', 'chain']) {
  test(`testDhpkCli_PATH_${linkKind}Symlinks_resolvePhysicalEntrypoints`, () => {
    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk cli links '));
    const linkDirectory = path.join(temporaryRoot, 'path bin');
    const hopDirectory = path.join(temporaryRoot, 'link hops');
    fs.mkdirSync(linkDirectory);
    fs.mkdirSync(hopDirectory);
    try {
      for (const name of ['dhpk', 'dhpk-install', 'dhpk-distribution']) {
        const target = path.join(ROOT, 'bin', name);
        const link = path.join(linkDirectory, name);
        if (linkKind === 'chain') {
          const hop = path.join(hopDirectory, name);
          fs.symlinkSync(path.relative(hopDirectory, target), hop);
          fs.symlinkSync(path.relative(linkDirectory, hop), link);
        } else {
          fs.symlinkSync(linkKind === 'absolute' ? target : path.relative(linkDirectory, target), link);
        }
      }
      const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
      const cases = [
        ['dhpk', ['--version'], 0, `${version}\n`, ''],
        ['dhpk', ['--help'], 0, USAGE, ''],
        ['dhpk', ['unknown command'], 64, '', USAGE],
        ['dhpk', ['harness', 'unknown phase'], 64, '', "unknown phase 'unknown phase'\n"],
        ['dhpk', ['install', 'cursor', 'status', '--sentinel option'], 64, '', "dhpk-install: unknown option '--sentinel option'\n"],
        ['dhpk', ['distribution', 'unknown surface', 'generate'], 64, '', "dhpk distribution: unknown surface 'unknown surface'\n"],
        ['dhpk-install', ['cursor', 'status', '--sentinel option'], 64, '', "dhpk-install: unknown option '--sentinel option'\n"],
        ['dhpk-distribution', ['unknown surface', 'generate'], 64, '', "dhpk distribution: unknown surface 'unknown surface'\n"],
      ];
      for (const [command, args, status, stdout, stderr] of cases) {
        const result = spawnSync(command, args, {
          cwd: temporaryRoot,
          env: { ...process.env, PATH: `${linkDirectory}${path.delimiter}${process.env.PATH}` },
          encoding: 'utf8',
          timeout: 30000,
        });
        const label = `${linkKind}: ${command} ${args.join(' ')}: ${result.stderr}`;
        assert.ifError(result.error);
        assert.strictEqual(result.status, status, label);
        assert.strictEqual(result.stdout, stdout, label);
        assert.strictEqual(result.stderr, stderr, label);
      }
    } finally {
      fs.rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });
}

test('testDhpkCli_subcommandHelp_handlesZeroArgsFlagsPrefixesAndErrorsAcrossAllEntrypoints', () => {
  const specs = [
    {
      name: 'install',
      entrypoints: [['dhpk', ['install']], ['dhpk-install', []]],
      canonical: 'usage: dhpk install ',
      topLevelTokens: ['claude', 'codex-native', 'agent-plugin', 'cursor', 'agy-plugin', 'plan', '--scope'],
      validPrefixCases: [
        ['cursor', 'plan', '--help'],
        ['cursor', 'plan', '--scope', 'project', '-h'],
      ],
      invalidCases: [
        ['help'],
        ['--bogus', '--help'],
        ['bogus', '--help'],
        ['--scope', '--help'],
        ['cursor', 'bogus', '--help'],
      ],
    },
    {
      name: 'distribution',
      entrypoints: [['dhpk', ['distribution']], ['dhpk-distribution', []]],
      canonical: 'usage: dhpk distribution ',
      topLevelTokens: ['openai-submission', 'generate', 'validate', 'verify'],
      validPrefixCases: [
        ['openai-submission', '--help'],
        ['openai-submission', 'validate', '--json', '-h'],
      ],
      invalidCases: [
        ['help'],
        ['build', '--help'],
        ['build', 'agent-plugin', '--help'],
        ['agent-plugin', 'validate', '--help'],
        ['--bogus', '--help'],
        ['bogus', '--help'],
        ['--output', '--help'],
        ['build', 'codex-native', '--help'],
        ['codex-native', 'bogus', '--help'],
        ['codex-native', '--help'],
        ['codex-native', 'validate', '--help'],
      ],
    },
  ];
  for (const spec of specs) {
    const baselineByEntrypoint = [];
    for (const [executable, prefix] of spec.entrypoints) {
      for (const args of [[], ['--help'], ['-h']]) {
        const result = invokeEntrypoint(executable, prefix, args);
        const label = `${executable} ${prefix.join(' ')} ${args.join(' ') || '(no args)'}`;
        assert.strictEqual(result.status, 0, `${label}: ${result.stderr}`);
        assert.strictEqual(result.stderr, '', label);
        assert.ok(result.stdout.includes(spec.canonical), label);
        for (const token of spec.topLevelTokens) {
          assert.ok(result.stdout.includes(token), `${label} missing ${token}`);
        }
        if (args.length === 0) baselineByEntrypoint.push(result.stdout);
        else assert.strictEqual(result.stdout, baselineByEntrypoint[baselineByEntrypoint.length - 1], label);
      }
      for (const args of spec.validPrefixCases) {
        const result = invokeEntrypoint(executable, prefix, args);
        const label = `${executable} ${prefix.join(' ')} ${args.join(' ')}`;
        assert.strictEqual(result.status, 0, `${label}: ${result.stderr}`);
        assert.strictEqual(result.stderr, '', label);
        assert.ok(result.stdout.includes(spec.canonical), label);
      }
      for (const args of spec.invalidCases) {
        const result = invokeEntrypoint(executable, prefix, args);
        const label = `${executable} ${prefix.join(' ')} ${args.join(' ')}`;
        assert.strictEqual(result.status, 64, label);
        assert.strictEqual(result.stdout, '', label);
        assert.ok(result.stderr.trim().length > 0, label);
      }
    }
    assert.strictEqual(baselineByEntrypoint[0], baselineByEntrypoint[1], `${spec.name} wrapper parity`);
  }
});

for (const [moduleId, missing] of [
  ['js', /node_modules missing/],
  ['php-7.4', /php-cs-fixer binary missing/],
  ['python', /ruff not invokable/],
  ['xcode-tooling', /swift.*Package.swift/],
]) {
  test(`testDhpkCli_check reports missing dependencies for ${moduleId} in both modes`, () => {
    withGitRepo((repo) => {
      runGit(repo, ['commit', '--allow-empty', '-m', 'base']);
      prepareModuleCheckRepo(repo);
      fs.rmdirSync(path.join(repo, 'node_modules'));
      runGit(repo, ['add', '.']);
      withToolBin(['git', 'timeout', 'dirname', 'readlink', 'mktemp', 'rm', 'ls', 'sed', 'grep', 'tr', 'basename', 'python3'], (tools) => {
        for (const mode of [['--staged'], ['--from-ref', 'HEAD^', '--to-ref', 'HEAD']]) {
          if (mode[0] === '--from-ref') runGit(repo, ['commit', '-m', 'candidate']);
          const result = invokeCheck(['check', moduleId, ...mode], repo, {
            PATH: tools, JS_FRONTEND_ROOTS: 'frontend', PHP_CS_FIXER_BIN: '',
            PYTHON_RUNNER: '', RUFF_BIN: 'ruff', PYTHON_TYPECHECKER: 'none',
          });
          assert.match(result.stderr, missing);
          assert.strictEqual(result.status, 2, `${moduleId} ${mode[0]} expected 2, got ${result.status}`);
        }
      });
    });
  });
}

test('testDhpkCli_check_runsAllModuleCoresAndReturnsOneForToolFailures', () => {
  withGitRepo((repo) => {
    prepareModuleCheckRepo(repo);
    runGit(repo, ['add', '--', 'frontend/app/main.js', 'src/app.php', 'src/app.py', 'Sources/App/App.swift']);

    const binDirectory = path.join(repo, 'fake tools');
    fs.mkdirSync(binDirectory);
    const logPath = path.join(repo, 'tool args.log');
    const fakeTools = {
      npm: writeFakeTool(binDirectory, 'npm'),
      php: writeFakeTool(binDirectory, 'php-cs-fixer'),
      ruff: writeFakeTool(binDirectory, 'ruff', { versionProbe: true }),
      swift: writeFakeTool(binDirectory, 'swift'),
    };
    const moduleCases = [
      {
        module: 'js',
        options: {
          JS_FRONTEND_ROOTS: 'frontend',
          JS_LINT_SCRIPT: 'lint',
          JS_TYPECHECK_SCRIPT: 'typecheck',
        },
        fakeTool: fakeTools.npm,
        expectedArgs: ['run', '--silent', 'lint'],
      },
      {
        module: 'php-7.4',
        options: { PHP_CS_FIXER_BIN: fakeTools.php },
        fakeTool: fakeTools.php,
        expectedArgs: ['fix', '--path-mode=intersection', '--', 'src/app.php'],
      },
      {
        module: 'python',
        options: { RUFF_BIN: fakeTools.ruff, PYTHON_RUNNER: '', PYTHON_TYPECHECKER: 'none' },
        fakeTool: fakeTools.ruff,
        expectedArgs: ['check', path.join(repo, 'src', 'app.py')],
      },
      {
        module: 'xcode-tooling',
        options: { SWIFT_BUILD_SKIP_TESTS: 'true' },
        fakeTool: fakeTools.swift,
        expectedArgs: ['build'],
      },
    ];

    for (const item of moduleCases) {
      const baseEnv = {
        ...item.options,
        PATH: `${binDirectory}${path.delimiter}${process.env.PATH}`,
        ARG_LOG: logPath,
      };
      fs.writeFileSync(logPath, '');
      const failed = invokeCheck(['check', item.module, '--staged'], repo, {
        ...baseEnv,
        FAKE_TOOL_EXIT: '1',
      });
      assert.ifError(failed.error);
      assert.strictEqual(failed.status, 1, `${item.module}: ${failed.stderr}`);
      const failedArgs = fs.readFileSync(logPath, 'utf8');
      assert.ok(failedArgs.length > 0, `${item.module} fake tool was not called`);
      assert.ok(failedArgs.includes(item.expectedArgs[0]), `${item.module}: ${failedArgs}`);

      fs.writeFileSync(logPath, '');
      const passed = invokeCheck(['check', item.module, '--staged'], repo, {
        ...baseEnv,
        FAKE_TOOL_EXIT: '0',
      });
      assert.ifError(passed.error);
      assert.strictEqual(passed.status, 0, `${item.module}: ${passed.stderr}`);
      const passedArgs = fs.readFileSync(logPath, 'utf8');
      assert.ok(passedArgs.includes(item.expectedArgs[0]), `${item.module}: ${passedArgs}`);
      if (item.module === 'php-7.4') {
        assert.ok(passedArgs.includes('\n--\nsrc/app.php\n'), passedArgs);
      }
    }
  });
});

test('testDhpkCli_checkIncludesStagedTypeChangesInThePhpFileList', () => {
  withGitRepo((repo) => {
    fs.writeFileSync(path.join(repo, '.php-cs-fixer.php'), '<?php return [];\n');
    fs.writeFileSync(path.join(repo, 'changed.php'), '<?php\n');
    runGit(repo, ['add', '--', '.php-cs-fixer.php', 'changed.php']);
    runGit(repo, ['commit', '--quiet', '-m', 'initial files']);

    fs.unlinkSync(path.join(repo, 'changed.php'));
    fs.symlinkSync('target.php', path.join(repo, 'changed.php'));
    runGit(repo, ['add', '--', 'changed.php']);
    assert.match(runGit(repo, ['diff', '--cached', '--name-status']), /^T\tchanged\.php$/m);

    const binDirectory = path.join(repo, 'fake-bin');
    const logPath = path.join(repo, 'args.log');
    const phpCsFixer = writeFakeTool(binDirectory, 'php-cs-fixer');
    const result = invokeCheck(['check', 'php-7.4', '--staged'], repo, {
      PHP_CS_FIXER_BIN: phpCsFixer,
      ARG_LOG: logPath,
    });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 0, result.stderr);
    const args = fs.readFileSync(logPath, 'utf8');
    assert.ok(args.includes('\n--\nchanged.php\n'), args);
  });
});

test('testDhpkCli_checkPassesDashLeadingPhpPathsAfterOptionTerminator', () => {
  withGitRepo((repo) => {
    fs.writeFileSync(path.join(repo, '.php-cs-fixer.php'), '<?php return [];\n');
    fs.writeFileSync(path.join(repo, '--leading.php'), '<?php\n');
    runGit(repo, ['add', '--', '--leading.php']);

    const binDirectory = path.join(repo, 'fake-bin');
    const logPath = path.join(repo, 'args.log');
    const phpCsFixer = writeFakeTool(binDirectory, 'php-cs-fixer');
    const result = invokeCheck(['check', 'php-7.4', '--staged'], repo, {
      PHP_CS_FIXER_BIN: phpCsFixer,
      ARG_LOG: logPath,
    });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 0, result.stderr);
    const args = fs.readFileSync(logPath, 'utf8');
    assert.ok(args.includes('\n--\n--leading.php\n'), args);
  });
});

test('testDhpkCli_checkRunsWithoutNodeInPath', () => {
  withGitRepo((repo) => {
    fs.writeFileSync(path.join(repo, '.php-cs-fixer.php'), '<?php return [];\n');
    fs.writeFileSync(path.join(repo, 'src.php'), '<?php\n');
    runGit(repo, ['add', '--', 'src.php']);

    const fakeTool = path.join(repo, 'fake-php-cs-fixer');
    const logPath = path.join(repo, 'args.log');
    writeExecutable(fakeTool, 'printf "%s\\n" "$@" >> "$ARG_LOG"\n');

    withToolBin(['git', 'timeout', 'dirname', 'readlink', 'mktemp', 'rm'], (minimalPath) => {
      assert.strictEqual(fs.existsSync(path.join(minimalPath, 'node')), false);
      const result = invokeCheck(['check', 'php-7.4', '--staged'], repo, {
        PATH: minimalPath,
        TMPDIR: repo,
        PHP_CS_FIXER_BIN: fakeTool,
        ARG_LOG: logPath,
      });
      assert.ifError(result.error);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(fs.readFileSync(logPath, 'utf8').includes('src.php'));
    });
  });
});

test('testDhpkCli_checkUnknownModuleAndReservedPathsExitTwo', () => {
  withGitRepo((repo) => {
    for (const module of ['unknown-module', 'paths']) {
      const result = invokeCheck(['check', module, '--staged'], repo);
      assert.ifError(result.error);
      assert.strictEqual(result.status, 2, `${module}: ${result.stderr}`);
    }
  });
});

test('testDhpkCli_checkBadFromRefExitsTwo', () => {
  withGitRepo((repo) => {
    fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
    runGit(repo, ['add', '--', 'README.md']);
    runGit(repo, ['commit', '--quiet', '-m', 'initial']);
    const result = invokeCheck([
      'check', 'js', '--from-ref', 'missing-ref-for-dhpk-test', '--to-ref', 'HEAD',
    ], repo);
    assert.ifError(result.error);
    assert.strictEqual(result.status, 2, result.stderr);
  });
});

test('testDhpkCli_checkRejectsOptionLikeFromRefWithoutWritingGitOutput', () => {
  withGitRepo((repo) => {
    fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
    runGit(repo, ['add', '--', 'README.md']);
    runGit(repo, ['commit', '--quiet', '-m', 'initial']);

    const injectedOutput = path.join(repo, 'git-injected-output.txt');
    const result = invokeCheck([
      'check', 'js', '--from-ref', `--output=${injectedOutput}`, '--to-ref', 'HEAD',
    ], repo);
    assert.ifError(result.error);
    assert.strictEqual(fs.existsSync(injectedOutput), false, 'invalid refs must not write a git output file');
    assert.strictEqual(result.status, 2, result.stderr);
  });
});

test('testDhpkCli_checkRejectsOptionLikeToRef', () => {
  withGitRepo((repo) => {
    fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
    runGit(repo, ['add', '--', 'README.md']);
    runGit(repo, ['commit', '--quiet', '-m', 'initial']);

    const injectedOutput = path.join(repo, 'git-injected-output.txt');
    const result = invokeCheck([
      'check', 'js', '--from-ref', 'HEAD', '--to-ref', `--output=${injectedOutput}`,
    ], repo);
    assert.ifError(result.error);
    assert.strictEqual(fs.existsSync(injectedOutput), false, 'invalid refs must not write a git output file');
    assert.strictEqual(result.status, 2, result.stderr);
  });
});

test('testDhpkCli_checkNoMatchingChangesPassesWithEmptyPathsInPosixBash', () => {
  withGitRepo((repo) => {
    fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
    runGit(repo, ['add', '--', 'README.md']);
    runGit(repo, ['commit', '--quiet', '-m', 'initial']);
    assert.strictEqual(runGit(repo, ['diff', '--name-only', 'HEAD', 'HEAD']), '');

    const result = spawnSync('/bin/bash', ['--posix', CLI, 'check', 'js', '--from-ref', 'HEAD', '--to-ref', 'HEAD'], {
      cwd: repo,
      env: cleanCheckEnvironment(),
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 0, result.stderr);
  });
});

test('testDhpkCli_ciRecipesFetchPinnedTagOrCommitWithoutBranchOnlyClone', () => {
  const doc = fs.readFileSync(INTEGRATIONS_DOC, 'utf8');
  const recipes = doc.split('```').filter((block) => block.includes('DHPK_REF:'));
  assert.strictEqual(recipes.length, 2, 'expected GitHub/Gitea Actions and GitLab CI recipes');
  for (const recipe of recipes) {
    const setup = recipe.split('"$DHPK_ROOT/bin/dhpk" check')[0];
    for (const install of ['npm ci', 'composer install', 'python3 -m pip install']) {
      assert.ok(setup.includes(install), `missing install before checks: ${install}`);
    }
    assert.ok(setup.includes('HEAD_SHA="$(git rev-parse HEAD)"'));
    assert.ok(recipe.includes('set -euo pipefail'), 'CI recipe must fail closed');
    assert.doesNotMatch(recipe, /git clone[^\n]*--branch/, 'CI recipe must support commit SHA pins');
    assert.ok(recipe.includes('git init --quiet "$DHPK_ROOT"'), 'CI recipe must initialize the pinned checkout');
    assert.ok(recipe.includes('git -C "$DHPK_ROOT" fetch --quiet --depth 1 origin "$DHPK_REF"'), 'CI recipe must fetch a tag or commit');
    assert.ok(recipe.includes('git -C "$DHPK_ROOT" checkout --quiet --detach FETCH_HEAD'), 'CI recipe must check out the fetched revision');
  }
});

test('testDhpkCli_ciRecipeCommandFailsTheJobForABadFromRef', () => {
  const doc = fs.readFileSync(INTEGRATIONS_DOC, 'utf8');
  const command = doc.split('\n').map((line) => line.trim()).find((line) => (
    line === '"$DHPK_ROOT/bin/dhpk" check "$module" --from-ref "$BASE_SHA" --to-ref "$HEAD_SHA"'
  ));
  assert.ok(command, 'GitHub Actions and Gitea Actions recipe must show the module check command');

  withGitRepo((repo) => {
    fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
    runGit(repo, ['add', '--', 'README.md']);
    runGit(repo, ['commit', '--quiet', '-m', 'initial']);
    const result = spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${command}`], {
      cwd: repo,
      env: cleanCheckEnvironment({
        DHPK_ROOT: ROOT,
        module: 'js',
        BASE_SHA: 'missing-ref-for-dhpk-ci-test',
        HEAD_SHA: 'HEAD',
      }),
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 2, result.stderr);
  });
});

test('testDhpkCli_preCommitManifestHasOneSchemaValidHookPerModule', () => {
  const manifest = JSON.parse(fs.readFileSync(HOOK_MANIFEST, 'utf8'));
  const expected = [
    ['dhpk-check-js', 'js'],
    ['dhpk-check-php-7.4', 'php-7.4'],
    ['dhpk-check-python', 'python'],
    ['dhpk-check-xcode-tooling', 'xcode-tooling'],
  ];
  assert.ok(Array.isArray(manifest));
  assert.deepStrictEqual(manifest.map((hook) => hook.id), expected.map(([id]) => id));
  for (let index = 0; index < manifest.length; index += 1) {
    const hook = manifest[index];
    const [, module] = expected[index];
    assert.strictEqual(hook.entry, 'bin/dhpk');
    assert.strictEqual(hook.language, 'script');
    assert.deepStrictEqual(hook.args, ['check', module, '--staged']);
    assert.strictEqual(hook.pass_filenames, false);
    assert.strictEqual(hook.always_run, true);
  }

  const manager = pathOnPath('pre-commit') || pathOnPath('prek');
  if (!manager) {
    console.log('SKIP [dhpk-cli]: pre-commit and prek are not installed; manifest runtime validation and hook execution were not run.');
    return;
  }

  const validation = spawnSync(manager, ['validate-manifest', HOOK_MANIFEST], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.ifError(validation.error);
  assert.strictEqual(validation.status, 0, validation.stderr || validation.stdout);

  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk manager check '));
  try {
    const hookRepository = path.join(temporaryRoot, 'hook repository');
    const consumerRepository = path.join(temporaryRoot, 'consumer repository');
    fs.mkdirSync(hookRepository);
    fs.mkdirSync(consumerRepository);
    fs.copyFileSync(HOOK_MANIFEST, path.join(hookRepository, '.pre-commit-hooks.yaml'));
    fs.mkdirSync(path.join(hookRepository, 'bin'));
    fs.copyFileSync(CLI, path.join(hookRepository, 'bin', 'dhpk'));
    copyDirectory(path.join(ROOT, 'modules', 'xcode-tooling', 'hooks'), path.join(hookRepository, 'modules', 'xcode-tooling', 'hooks'));
    copyDirectory(path.join(ROOT, 'scripts', 'hooks', '_lib'), path.join(hookRepository, 'scripts', 'hooks', '_lib'));
    initializeGitRepo(hookRepository);
    runGit(hookRepository, ['add', '--all']);
    runGit(hookRepository, ['commit', '--quiet', '-m', 'hook fixture']);
    const revision = runGit(hookRepository, ['rev-parse', 'HEAD']);

    initializeGitRepo(consumerRepository);
    fs.writeFileSync(path.join(consumerRepository, 'README.md'), 'fixture\n');
    fs.writeFileSync(path.join(consumerRepository, '.pre-commit-config.yaml'), JSON.stringify({
      repos: [{
        repo: hookRepository,
        rev: revision,
        hooks: [{ id: 'dhpk-check-xcode-tooling' }],
      }],
    }));
    runGit(consumerRepository, ['add', '--all']);
    runGit(consumerRepository, ['commit', '--quiet', '-m', 'consumer fixture']);

    const execution = spawnSync(manager, ['run', '--all-files'], {
      cwd: consumerRepository,
      env: cleanCheckEnvironment({ PRE_COMMIT_HOME: path.join(temporaryRoot, 'manager cache') }),
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.ifError(execution.error);
    assert.strictEqual(execution.status, 0, execution.stderr || execution.stdout);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

run('dhpk-cli');
