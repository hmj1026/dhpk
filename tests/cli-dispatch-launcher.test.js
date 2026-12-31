'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');

const ROOT = path.join(__dirname, '..');
const SOURCE_SCRIPTS = path.join(ROOT, 'scripts', 'cli-dispatch', 'dispatch-runtime');
const SOURCE_CODEX_BRIDGE = path.join(ROOT, 'scripts', 'cli-dispatch', 'adapters');
const SOURCE_AGY_WORKER = path.join(ROOT, 'scripts', 'cli-dispatch', 'adapters');
const SOURCE_TRANSPORT = path.join(ROOT, 'scripts', 'cli-dispatch', 'transport');

// The launcher reads the plugin settings; no test here may see those of this machine.
process.env.DHPK_DISPATCH_GLOBAL_SETTINGS = path.join(os.tmpdir(), 'dhpk-no-such-settings.json');
delete process.env.CLAUDE_PROJECT_DIR;

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value));
}

function projectedPackage() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-dispatch-launcher-'));
  const scripts = path.join(root, 'scripts', 'cli-dispatch', 'dispatch-runtime');
  fs.mkdirSync(scripts, { recursive: true });
  for (const fileName of ['cli-role-resolver.js', 'build-cli-dispatch-context.js', 'launch-cli-dispatch.js', 'physical-file.js', 'physical-file.py']) {
    fs.copyFileSync(path.join(SOURCE_SCRIPTS, fileName), path.join(scripts, fileName));
  }
  // The resolver's transitive require closure, laid out as in a generated package.
  for (const file of [
    'scripts/lib/dispatch-capability-evidence.js', 'scripts/lib/dispatch-config.js', 'scripts/lib/dispatch-contract.js',
    'scripts/lib/dispatch-engine.js', 'scripts/lib/plugin-settings.js', 'manifests/provider-model-catalog.json',
    'scripts/lib/host-executable.js', 'scripts/lib/bounded-filesystem.js',
    'scripts/lib/cli-registry.js', 'manifests/cli-registry.json', 'scripts/lib/host-detection.js',
  ].filter((name) => fs.existsSync(path.join(__dirname, '..', name)))) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', file), path.join(root, file));
  }
  for (const [source, destination] of [
    [path.join(SOURCE_CODEX_BRIDGE, 'run-codex.sh'), path.join(scripts, '..', 'adapters', 'run-codex.sh')],
    [path.join(SOURCE_AGY_WORKER, 'run-agy.sh'), path.join(scripts, '..', 'adapters', 'run-agy.sh')],
    [path.join(SOURCE_AGY_WORKER, 'run-grok.sh'), path.join(scripts, '..', 'adapters', 'run-grok.sh')],
    [path.join(SOURCE_TRANSPORT, 'prepare-cli-request.py'), path.join(scripts, '..', 'transport', 'prepare-cli-request.py')],
    [path.join(SOURCE_TRANSPORT, 'run-cli-transport.py'), path.join(scripts, '..', 'transport', 'run-cli-transport.py')],
  ]) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
    fs.chmodSync(destination, fs.statSync(source).mode & 0o777);
  }
  return { root, scripts, launcher: path.join(scripts, 'launch-cli-dispatch.js') };
}

test('descriptor-relative context writer stays in the pinned parent during a parent swap', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-dispatch-race-'));
  const parent = path.join(root, 'context');
  const backup = path.join(root, 'context.backup');
  const outside = path.join(root, 'outside');
  const ready = path.join(root, 'ready');
  const done = path.join(root, 'done');
  fs.mkdirSync(parent);
  fs.mkdirSync(outside);
  const writerCode = `
    const fs = require('node:fs');
    const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
    const [parent, ready, done, modulePath] = process.argv.slice(1);
    const descriptor = fs.openSync(parent, flags);
    fs.writeFileSync(ready, 'ready');
    try {
      require(modulePath).writePhysicalImmutable(descriptor, 'context.json', Buffer.from('context payload'));
      fs.writeFileSync(done, 'ok');
    } catch (error) {
      fs.writeFileSync(done, 'error:' + error.message);
      process.exitCode = 1;
    } finally {
      fs.closeSync(descriptor);
    }
  `;
  const writer = spawn(process.execPath, ['-e', writerCode, parent, ready, done, path.join(SOURCE_SCRIPTS, 'physical-file.js')], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  try {
    const swapper = spawnSync('/bin/sh', ['-c', [
      'set -eu',
      'while [ ! -s "$1" ]; do sleep 0.001; done',
      'mv "$2" "$3"',
      'ln -s "$4" "$2"',
      'while [ ! -s "$5" ]; do sleep 0.001; done',
    ].join('\n'), 'swap', ready, parent, backup, outside, done], { encoding: 'utf8' });
    assert.strictEqual(swapper.status, 0, swapper.stderr);
    assert.strictEqual(fs.readFileSync(done, 'utf8'), 'ok');
    assert.deepStrictEqual(fs.readdirSync(outside), []);
    assert.strictEqual(fs.readFileSync(path.join(backup, 'context.json'), 'utf8'), 'context payload');
    assert.strictEqual(fs.lstatSync(path.join(backup, 'context.json')).mode & 0o777, 0o600);
  } finally {
    if (writer.stderr) writer.stderr.destroy();
    try { writer.kill(); } catch (_) { /* child already exited */ }
    if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) fs.unlinkSync(parent);
    if (fs.existsSync(backup)) fs.renameSync(backup, parent);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('testPhysicalFile_PythonPathNamesProject_ProjectModuleNotLoaded', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-dispatch-python-'));
  try {
    const marker = path.join(root, 'project-ran.log');
    const out = path.join(root, 'out');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(root, 'sitecustomize.py'),
      `open(${JSON.stringify(marker)}, 'w').write('ran')\n`);
    const res = spawnSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      const descriptor = fs.openSync(${JSON.stringify(out)}, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      require(${JSON.stringify(path.join(SOURCE_SCRIPTS, 'physical-file.js'))})
        .writePhysicalImmutable(descriptor, 'context.json', 'payload');
    `], { cwd: root, env: { ...process.env, PYTHONPATH: '.:' }, encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(fs.readFileSync(path.join(out, 'context.json'), 'utf8'), 'payload');
    assert.strictEqual(fs.existsSync(marker), false, 'the project module ran');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('public launcher keeps Codex dispatcher identity separate while AGY binds role and adapter execution', () => {
  const projected = projectedPackage();
  try {
    const workdir = path.join(projected.root, 'work');
    const artifactRoot = path.join(workdir, '.dhpk', 'cli-receipts');
    const prompt = path.join(workdir, 'prompt.txt');
    const contextPath = path.join(artifactRoot, 'context.json');
    const receiptPath = path.join(artifactRoot, 'receipt.json');
    fs.mkdirSync(artifactRoot, { recursive: true });
    fs.writeFileSync(prompt, 'bounded AGY task');

    const adapter = path.join(projected.scripts, '..', 'adapters', 'run-agy.sh');
    fs.writeFileSync(adapter, '#!/bin/sh\nprintf "context=%s\\nworkdir=%s\\nprompt=%s\\nmodel=%s\\n" "$DHPK_CLI_TRANSPORT_CONTEXT" "$1" "$2" "$3"\n', { mode: 0o755 });

    const scopePath = path.join(projected.root, 'scope.json');
    writeJson(scopePath, {
      artifact_root: artifactRoot,
      receipt_path: receiptPath,
      context_path: contextPath,
      assigned_files: ['src/worker.js'],
      report_only: true,
      runtime_path: '/usr/bin:/bin',
    });
    const baseConfig = path.join(projected.root, 'base-config.json');
    const taskConfig = path.join(projected.root, 'task-config.json');
    writeJson(baseConfig, { worker_target: 'agy/base-model', agy_worker_timeout_secs: 90 });
    writeJson(taskConfig, { worker_target: 'agy/task-model' });

    const result = spawnSync(process.execPath, [projected.launcher,
      '--dispatching-agent', 'codex',
      '--execution-provider', 'agy',
      '--requested-role', 'agy-worker',
      '--mode', 'workspace-write',
      '--task-id', 'task-123',
      '--attempt-id', 'attempt-1',
      '--workdir', workdir,
      '--prompt', prompt,
      '--scope', scopePath,
      '--config-layer', baseConfig,
      '--config-layer', taskConfig,
    ], { encoding: 'utf8' });

    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stderr, 'launch-cli-dispatch: WARNING: deprecated role alias agy-worker; use cli-worker\n');
    assert.ok(result.stdout.includes(`context=${contextPath}\n`));
    assert.ok(result.stdout.includes(`workdir=${workdir}\n`));
    assert.ok(result.stdout.includes(`prompt=${prompt}\n`));
    assert.ok(result.stdout.includes('model=task-model\n'));
    const contextStat = fs.lstatSync(contextPath);
    assert.strictEqual(contextStat.isFile(), true);
    assert.strictEqual(contextStat.isSymbolicLink(), false);
    assert.strictEqual(contextStat.mode & 0o777, 0o600);
    const context = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
    assert.strictEqual(context.schema, 'dhpk.cli.context.v1');
    assert.strictEqual(context.dispatching_agent, 'codex');
    assert.strictEqual(context.execution_provider, 'agy');
    assert.strictEqual(context.provider, 'agy');
    assert.strictEqual(context.effective_role, 'cli-worker');
    assert.strictEqual(context.requested_model, 'task-model');
  } finally {
    fs.rmSync(projected.root, { recursive: true, force: true });
  }
});

test('testLauncher_CodexOnRuntimePathIsVersionManagerShim_BlockedBeforeAnyStart', () => {
  const projected = projectedPackage();
  const shims = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-dispatch-shim-')));
  try {
    const workdir = path.join(projected.root, 'work');
    const artifactRoot = path.join(workdir, '.dhpk', 'cli-receipts');
    const prompt = path.join(workdir, 'prompt.txt');
    const receiptPath = path.join(artifactRoot, 'receipt.json');
    fs.mkdirSync(artifactRoot, { recursive: true });
    fs.writeFileSync(prompt, 'must not execute');
    const marker = path.join(projected.root, 'shim-started');
    fs.writeFileSync(path.join(shims, 'codex'),
      `#!/bin/sh\n# asdf-plugin: codex 1\nprintf started > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    const scopePath = path.join(projected.root, 'scope.json');
    writeJson(scopePath, {
      artifact_root: artifactRoot,
      receipt_path: receiptPath,
      context_path: path.join(artifactRoot, 'context.json'),
      assigned_files: ['src/worker.js'],
      report_only: true,
      runtime_path: `${shims}:/usr/bin`,
    });
    const result = spawnSync(process.execPath, [projected.launcher,
      '--dispatching-agent', 'claude-code',
      '--execution-provider', 'codex',
      '--requested-role', 'codex-worker',
      '--mode', 'workspace-write',
      '--task-id', 'task-123',
      '--attempt-id', 'attempt-1',
      '--workdir', workdir,
      '--prompt', prompt,
      '--scope', scopePath,
    ], { encoding: 'utf8' });
    assert.strictEqual(result.status, 65, result.stdout + result.stderr);
    assert.match(result.stderr, /codex on PATH is a shim of a version manager/);
    assert.strictEqual(fs.existsSync(marker), false, 'the shim ran');
    assert.strictEqual(fs.existsSync(receiptPath), false);
  } finally {
    fs.rmSync(shims, { recursive: true, force: true });
    fs.rmSync(projected.root, { recursive: true, force: true });
  }
});

test('contradictory authority is BLOCKED before context creation or adapter execution', () => {
  const projected = projectedPackage();
  try {
    const workdir = path.join(projected.root, 'work');
    const artifactRoot = path.join(workdir, '.dhpk', 'cli-receipts');
    const prompt = path.join(workdir, 'prompt.txt');
    const contextPath = path.join(artifactRoot, 'context.json');
    const marker = path.join(projected.root, 'adapter-started');
    fs.mkdirSync(artifactRoot, { recursive: true });
    fs.writeFileSync(prompt, 'must not execute');

    const adapter = path.join(projected.scripts, '..', 'adapters', 'run-agy.sh');
    fs.writeFileSync(adapter, `#!/bin/sh\nprintf started > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    const scopePath = path.join(projected.root, 'scope.json');
    const configPath = path.join(projected.root, 'config.json');
    writeJson(scopePath, {
      artifact_root: artifactRoot,
      receipt_path: path.join(artifactRoot, 'receipt.json'),
      context_path: contextPath,
      assigned_files: ['src/worker.js'],
      report_only: true,
      runtime_path: '/usr/bin:/bin',
    });
    writeJson(configPath, { worker_target: 'agy/task-model', agy_worker_timeout_secs: 90 });

    const result = spawnSync(process.execPath, [projected.launcher,
      '--dispatching-agent', 'codex', '--execution-provider', 'agy',
      '--requested-role', 'agy-worker', '--mode', 'read-only',
      '--task-id', 'task-123', '--attempt-id', 'attempt-1',
      '--workdir', workdir, '--prompt', prompt, '--scope', scopePath,
      '--config-layer', configPath,
    ], { encoding: 'utf8' });

    assert.strictEqual(result.status, 65);
    assert.match(result.stderr, /BLOCKED.*contradicts mode read-only/);
    assert.strictEqual(fs.existsSync(contextPath), false);
    assert.strictEqual(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(projected.root, { recursive: true, force: true });
  }
});

test('testLauncher_GrokFromHostGrokBuild_BlockedBeforeContextOrAdapter', () => {
  const projected = projectedPackage();
  try {
    const workdir = path.join(projected.root, 'work');
    const artifactRoot = path.join(workdir, '.dhpk', 'cli-receipts');
    const prompt = path.join(workdir, 'prompt.txt');
    const contextPath = path.join(artifactRoot, 'context.json');
    const marker = path.join(projected.root, 'adapter-started');
    fs.mkdirSync(artifactRoot, { recursive: true });
    fs.writeFileSync(prompt, 'bounded task');
    const adapter = path.join(projected.scripts, '..', 'adapters', 'run-grok.sh');
    fs.writeFileSync(adapter, `#!/bin/sh\nprintf started > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    const scopePath = path.join(projected.root, 'scope.json');
    writeJson(scopePath, {
      artifact_root: artifactRoot,
      receipt_path: path.join(artifactRoot, 'receipt.json'),
      context_path: contextPath,
      assigned_files: ['src/worker.js'],
      report_only: true,
      runtime_path: '/usr/bin:/bin',
    });
    const configPath = path.join(projected.root, 'config.json');
    writeJson(configPath, { worker_target: 'grok/grok-4.7:low' });
    const launch = (host) => spawnSync(process.execPath, [projected.launcher,
      // The agent files hard-code claude-code here, so the check cannot use this option.
      '--dispatching-agent', 'claude-code', '--execution-provider', 'grok',
      '--requested-role', 'cli-worker', '--mode', 'workspace-write',
      '--task-id', 'task-123', '--attempt-id', 'attempt-1',
      '--workdir', workdir, '--prompt', prompt, '--scope', scopePath,
      '--config-layer', configPath,
    ], { encoding: 'utf8', env: { ...process.env, DHPK_HOST: host } });

    const refused = launch('cursor');
    assert.strictEqual(refused.status, 65, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /BLOCKED.*Grok Build is the Host of this session/);
    assert.strictEqual(fs.existsSync(contextPath), false);
    assert.strictEqual(fs.existsSync(marker), false);

    const accepted = launch('claude-code');
    assert.strictEqual(accepted.status, 0, accepted.stderr);
    assert.strictEqual(fs.existsSync(marker), true);
  } finally {
    fs.rmSync(projected.root, { recursive: true, force: true });
  }
});

test('symlink-resolved artifact or context paths are BLOCKED before any outside write', () => {
  const projected = projectedPackage();
  try {
    const workdir = path.join(projected.root, 'work');
    const outside = path.join(projected.root, 'outside');
    const prompt = path.join(workdir, 'prompt.txt');
    const marker = path.join(projected.root, 'adapter-started');
    fs.mkdirSync(workdir);
    fs.mkdirSync(outside);
    fs.writeFileSync(prompt, 'must stay physically contained');

    const adapter = path.join(projected.scripts, '..', 'adapters', 'run-agy.sh');
    fs.writeFileSync(adapter, `#!/bin/sh\nprintf started > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    const configPath = path.join(projected.root, 'config.json');
    writeJson(configPath, { worker_target: 'agy/task-model', agy_worker_timeout_secs: 90 });

    fs.symlinkSync(outside, path.join(workdir, '.dhpk'));
    const escapedArtifactRoot = path.join(workdir, '.dhpk', 'cli-receipts');
    const escapedContextPath = path.join(escapedArtifactRoot, 'context.json');
    fs.mkdirSync(escapedArtifactRoot);
    const escapedScopePath = path.join(projected.root, 'escaped-scope.json');
    writeJson(escapedScopePath, {
      artifact_root: escapedArtifactRoot,
      receipt_path: path.join(escapedArtifactRoot, 'receipt.json'),
      context_path: escapedContextPath,
      assigned_files: ['src/worker.js'],
      report_only: true,
      runtime_path: '/usr/bin:/bin',
    });

    const escaped = spawnSync(process.execPath, [projected.launcher,
      '--dispatching-agent', 'codex', '--execution-provider', 'agy',
      '--requested-role', 'agy-worker', '--mode', 'workspace-write',
      '--task-id', 'task-123', '--attempt-id', 'attempt-1',
      '--workdir', workdir, '--prompt', prompt, '--scope', escapedScopePath,
      '--config-layer', configPath,
    ], { encoding: 'utf8' });
    const escapedOutsideWrite = fs.existsSync(path.join(outside, 'cli-receipts', 'context.json'));

    fs.rmSync(path.join(outside, 'cli-receipts'), { recursive: true, force: true });
    fs.unlinkSync(path.join(workdir, '.dhpk'));
    const safeArtifactRoot = path.join(workdir, '.dhpk', 'cli-receipts');
    fs.mkdirSync(safeArtifactRoot, { recursive: true });
    const outsideTarget = path.join(outside, 'context-target.json');
    fs.writeFileSync(outsideTarget, 'outside sentinel');
    const symlinkedContextPath = path.join(safeArtifactRoot, 'context.json');
    fs.symlinkSync(outsideTarget, symlinkedContextPath);
    const symlinkedContextScopePath = path.join(projected.root, 'symlinked-context-scope.json');
    writeJson(symlinkedContextScopePath, {
      artifact_root: safeArtifactRoot,
      receipt_path: path.join(safeArtifactRoot, 'receipt.json'),
      context_path: symlinkedContextPath,
      assigned_files: ['src/worker.js'],
      report_only: true,
      runtime_path: '/usr/bin:/bin',
    });

    const symlinkedContext = spawnSync(process.execPath, [projected.launcher,
      '--dispatching-agent', 'codex', '--execution-provider', 'agy',
      '--requested-role', 'agy-worker', '--mode', 'workspace-write',
      '--task-id', 'task-123', '--attempt-id', 'attempt-2',
      '--workdir', workdir, '--prompt', prompt, '--scope', symlinkedContextScopePath,
      '--config-layer', configPath,
    ], { encoding: 'utf8' });

    assert.strictEqual(escaped.status, 65, escaped.stderr);
    assert.match(escaped.stderr, /BLOCKED.*symlink|BLOCKED.*physical/i);
    assert.strictEqual(escapedOutsideWrite, false);
    assert.strictEqual(symlinkedContext.status, 65, symlinkedContext.stderr);
    assert.match(symlinkedContext.stderr, /BLOCKED.*context/i);
    assert.strictEqual(fs.readFileSync(outsideTarget, 'utf8'), 'outside sentinel');
    assert.strictEqual(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(projected.root, { recursive: true, force: true });
  }
});

test('testLauncher_RuntimePathInsideWorkdir_Rejected', () => {
  const projected = projectedPackage();
  try {
    const workdir = path.join(projected.root, 'work');
    const artifactRoot = path.join(workdir, '.dhpk', 'cli-receipts');
    const prompt = path.join(workdir, 'prompt.txt');
    const contextPath = path.join(artifactRoot, 'context.json');
    const marker = path.join(projected.root, 'adapter-started');
    fs.mkdirSync(artifactRoot, { recursive: true });
    fs.writeFileSync(prompt, 'must not execute');

    const adapter = path.join(projected.scripts, '..', 'adapters', 'run-agy.sh');
    fs.writeFileSync(adapter, `#!/bin/sh\nprintf started > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    const scopePath = path.join(projected.root, 'scope.json');
    const configPath = path.join(projected.root, 'config.json');
    writeJson(configPath, { worker_target: 'agy/task-model', agy_worker_timeout_secs: 90 });

    for (const entry of [workdir, path.join(workdir, 'bin')]) {
      writeJson(scopePath, {
        artifact_root: artifactRoot,
        receipt_path: path.join(artifactRoot, 'receipt.json'),
        context_path: contextPath,
        assigned_files: ['src/worker.js'],
        report_only: true,
        runtime_path: `/usr/bin:${entry}`,
      });
      const result = spawnSync(process.execPath, [projected.launcher,
        '--dispatching-agent', 'codex', '--execution-provider', 'agy',
        '--requested-role', 'agy-worker', '--mode', 'workspace-write',
        '--task-id', 'task-123', '--attempt-id', 'attempt-1',
        '--workdir', workdir, '--prompt', prompt, '--scope', scopePath,
        '--config-layer', configPath,
      ], { encoding: 'utf8' });

      assert.strictEqual(result.status, 65, result.stderr);
      assert.match(result.stderr, /runtime_path must not name a directory inside workdir/);
      assert.strictEqual(fs.existsSync(contextPath), false);
      assert.strictEqual(fs.existsSync(marker), false);
    }
  } finally {
    fs.rmSync(projected.root, { recursive: true, force: true });
  }
});

test('testLauncher_RuntimePathInRepositoryAroundWorkdir_Rejected', () => {
  const projected = projectedPackage();
  try {
    const repository = path.join(projected.root, 'repo');
    const workdir = path.join(repository, 'sub');
    const artifactRoot = path.join(workdir, '.dhpk', 'cli-receipts');
    const prompt = path.join(workdir, 'prompt.txt');
    const marker = path.join(projected.root, 'adapter-started');
    fs.mkdirSync(path.join(repository, '.git'), { recursive: true });
    fs.mkdirSync(artifactRoot, { recursive: true });
    fs.writeFileSync(prompt, 'must not execute');
    fs.writeFileSync(path.join(projected.scripts, '..', 'adapters', 'run-agy.sh'),
      `#!/bin/sh\nprintf started > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    const scopePath = path.join(projected.root, 'scope.json');
    const configPath = path.join(projected.root, 'config.json');
    writeJson(configPath, { worker_target: 'agy/task-model', agy_worker_timeout_secs: 90 });
    writeJson(scopePath, {
      artifact_root: artifactRoot,
      receipt_path: path.join(artifactRoot, 'receipt.json'),
      context_path: path.join(artifactRoot, 'context.json'),
      assigned_files: ['src/worker.js'],
      report_only: true,
      runtime_path: `/usr/bin:${path.join(repository, 'bin')}`,
    });

    const result = spawnSync(process.execPath, [projected.launcher,
      '--dispatching-agent', 'codex', '--execution-provider', 'agy',
      '--requested-role', 'agy-worker', '--mode', 'workspace-write',
      '--task-id', 'task-123', '--attempt-id', 'attempt-1',
      '--workdir', workdir, '--prompt', prompt, '--scope', scopePath,
      '--config-layer', configPath,
    ], { encoding: 'utf8' });

    assert.strictEqual(result.status, 65, result.stderr);
    assert.match(result.stderr, /runtime_path must not name a directory inside workdir or the project/);
    assert.strictEqual(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(projected.root, { recursive: true, force: true });
  }
});

test('testLauncher_WorkdirThroughLinkOutsideRepository_ProjectRuntimePathRejected', () => {
  const projected = projectedPackage();
  try {
    const repository = path.join(projected.root, 'repo');
    fs.mkdirSync(path.join(repository, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repository, 'bin'));
    fs.mkdirSync(path.join(repository, 'sub', 'work'), { recursive: true });
    // The link is above the workdir: the workdir itself must be a plain directory.
    const link = path.join(projected.root, 'link');
    fs.symlinkSync(path.join(repository, 'sub'), link);
    const workdir = path.join(link, 'work');
    const artifactRoot = path.join(workdir, '.dhpk', 'cli-receipts');
    const prompt = path.join(workdir, 'prompt.txt');
    const marker = path.join(projected.root, 'adapter-started');
    fs.mkdirSync(artifactRoot, { recursive: true });
    fs.writeFileSync(prompt, 'must not execute');
    fs.writeFileSync(path.join(projected.scripts, '..', 'adapters', 'run-agy.sh'),
      `#!/bin/sh\nprintf started > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    const scopePath = path.join(projected.root, 'scope.json');
    const configPath = path.join(projected.root, 'config.json');
    writeJson(configPath, { worker_target: 'agy/task-model', agy_worker_timeout_secs: 90 });
    writeJson(scopePath, {
      artifact_root: artifactRoot,
      receipt_path: path.join(artifactRoot, 'receipt.json'),
      context_path: path.join(artifactRoot, 'context.json'),
      assigned_files: ['src/worker.js'],
      report_only: true,
      runtime_path: `/usr/bin:${path.join(repository, 'bin')}`,
    });

    const result = spawnSync(process.execPath, [projected.launcher,
      '--dispatching-agent', 'codex', '--execution-provider', 'agy',
      '--requested-role', 'agy-worker', '--mode', 'workspace-write',
      '--task-id', 'task-123', '--attempt-id', 'attempt-1',
      '--workdir', workdir, '--prompt', prompt, '--scope', scopePath,
      '--config-layer', configPath,
    ], { encoding: 'utf8' });

    assert.strictEqual(result.status, 65, result.stderr);
    assert.match(result.stderr, /runtime_path must not name a directory inside workdir or the project/);
    assert.strictEqual(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(projected.root, { recursive: true, force: true });
  }
});

test('adapter execution uses only the declared restricted runtime PATH', () => {
  const projected = projectedPackage();
  try {
    const workdir = path.join(projected.root, 'work');
    const artifactRoot = path.join(workdir, '.dhpk', 'cli-receipts');
    const prompt = path.join(workdir, 'prompt.txt');
    const contextPath = path.join(artifactRoot, 'context.json');
    const hostileBin = path.join(projected.root, 'hostile-bin');
    const hostileMarker = path.join(projected.root, 'hostile-shell-ran');
    fs.mkdirSync(artifactRoot, { recursive: true });
    fs.mkdirSync(hostileBin);
    fs.writeFileSync(prompt, 'use only the attested runtime PATH');

    const adapter = path.join(projected.scripts, '..', 'adapters', 'run-agy.sh');
    fs.writeFileSync(adapter, '#!/usr/bin/env sh\nprintf "declared-runtime-path=%s\\n" "$PATH"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(hostileBin, 'sh'), `#!/bin/sh\nprintf hostile > ${JSON.stringify(hostileMarker)}\nexit 91\n`, { mode: 0o755 });

    const scopePath = path.join(projected.root, 'scope.json');
    const configPath = path.join(projected.root, 'config.json');
    writeJson(scopePath, {
      artifact_root: artifactRoot,
      receipt_path: path.join(artifactRoot, 'receipt.json'),
      context_path: contextPath,
      assigned_files: ['src/worker.js'],
      report_only: true,
      runtime_path: '/usr/bin:/bin',
    });
    writeJson(configPath, { worker_target: 'agy/task-model', agy_worker_timeout_secs: 90 });

    const result = spawnSync(process.execPath, [projected.launcher,
      '--dispatching-agent', 'codex', '--execution-provider', 'agy',
      '--requested-role', 'agy-worker', '--mode', 'workspace-write',
      '--task-id', 'task-123', '--attempt-id', 'attempt-1',
      '--workdir', workdir, '--prompt', prompt, '--scope', scopePath,
      '--config-layer', configPath,
    ], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${hostileBin}:${process.env.PATH}` },
    });

    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, 'declared-runtime-path=/usr/bin:/bin\n');
    assert.strictEqual(fs.existsSync(hostileMarker), false);
  } finally {
    fs.rmSync(projected.root, { recursive: true, force: true });
  }
});

test('public launcher uses canonical worker and reasoner roles without leaking inputs', () => {
  const projected = projectedPackage();
  try {
    const workdir = path.join(projected.root, 'work');
    const prompt = path.join(workdir, 'prompt.txt');
    fs.mkdirSync(workdir);
    fs.writeFileSync(prompt, 'session-bounded alias dispatch');

    const adapter = path.join(projected.scripts, '..', 'adapters', 'run-codex.sh');
    fs.writeFileSync(adapter, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const configPath = path.join(projected.root, 'config.json');
    writeJson(configPath, {
      codex_worker_timeout_secs: 90,
      codex_reasoner_timeout_secs: 90,
      codex_reviewer_timeout_secs: 60,
      authority: 'read-only',
      effective_role: 'codex-reviewer',
      private_path: '/private/secret/config.json',
      api_secret: 'super-secret-value',
    });

    const dispatches = [
      { requestedRole: 'codex-worker', mode: 'workspace-write', attemptId: 'attempt-1' },
      { requestedRole: 'codex-reasoner', mode: 'read-only', attemptId: 'attempt-2' },
      { requestedRole: 'cli-reviewer', mode: 'read-only', attemptId: 'attempt-3' },
    ].map((dispatch) => {
      const artifactRoot = path.join(workdir, '.dhpk', dispatch.attemptId);
      fs.mkdirSync(artifactRoot, { recursive: true });
      const scopePath = path.join(projected.root, `${dispatch.attemptId}-scope.json`);
      writeJson(scopePath, {
        artifact_root: artifactRoot,
        receipt_path: path.join(artifactRoot, 'receipt.json'),
        context_path: path.join(artifactRoot, 'context.json'),
        assigned_files: ['src/worker.js'],
        report_only: true,
        runtime_path: '/usr/bin:/bin',
      });
      return {
        args: [
          '--dispatching-agent', 'claude', '--execution-provider', 'codex',
          '--requested-role', dispatch.requestedRole, '--mode', dispatch.mode,
          '--task-id', 'task-123', '--attempt-id', dispatch.attemptId,
          '--workdir', workdir, '--prompt', prompt, '--scope', scopePath,
          '--config-layer', configPath,
        ],
        contextPath: path.join(artifactRoot, 'context.json'),
      };
    });

    const probe = spawnSync(process.execPath, ['-e', `
      const { main } = require(${JSON.stringify(projected.launcher)});
      const dispatches = ${JSON.stringify(dispatches.map(({ args }) => args))};
      (async () => {
        for (const args of dispatches) {
          if (await main(args) !== 0) process.exitCode = 1;
        }
      })();
    `], { encoding: 'utf8' });

    assert.strictEqual(probe.status, 0, probe.stderr);
    const diagnostics = probe.stderr.split('\n').filter((line) => line.includes('deprecated role alias'));
    assert.deepStrictEqual(diagnostics, ['launch-cli-dispatch: WARNING: deprecated role alias codex-worker; use cli-worker']);
    assert.strictEqual(probe.stderr.includes('/private/secret/config.json'), false);
    assert.strictEqual(probe.stderr.includes('super-secret-value'), false);

    const workerContext = JSON.parse(fs.readFileSync(dispatches[0].contextPath, 'utf8'));
    const reasonerContext = JSON.parse(fs.readFileSync(dispatches[1].contextPath, 'utf8'));
    assert.strictEqual(workerContext.effective_role, 'cli-worker');
    assert.strictEqual(workerContext.role_contract.authority, 'workspace-write');
    assert.strictEqual(reasonerContext.requested_role, 'codex-reasoner');
    assert.strictEqual(reasonerContext.effective_role, 'cli-reasoner');
    assert.strictEqual(reasonerContext.role_contract.authority, 'read-only');
    assert.strictEqual(reasonerContext.timeout_secs, 90);
    const reviewerContext = JSON.parse(fs.readFileSync(dispatches[2].contextPath, 'utf8'));
    assert.strictEqual(reviewerContext.effective_role, 'cli-reviewer');
    assert.strictEqual(reviewerContext.role_contract.authority, 'read-only');
    assert.strictEqual(reviewerContext.timeout_secs, 60);
  } finally {
    fs.rmSync(projected.root, { recursive: true, force: true });
  }
});

test('public launcher lets a later shared Codex deadline win over an earlier role-specific one', () => {
  const projected = projectedPackage();
  try {
    const workdir = path.join(projected.root, 'work');
    const artifactRoot = path.join(workdir, '.dhpk');
    const prompt = path.join(workdir, 'prompt.txt');
    const contextPath = path.join(artifactRoot, 'context.json');
    fs.mkdirSync(artifactRoot, { recursive: true });
    fs.writeFileSync(prompt, 'bounded task');
    fs.writeFileSync(path.join(projected.scripts, '..', 'adapters', 'run-codex.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const scopePath = path.join(projected.root, 'scope.json');
    writeJson(scopePath, {
      artifact_root: artifactRoot,
      receipt_path: path.join(artifactRoot, 'receipt.json'),
      context_path: contextPath,
      assigned_files: ['src/worker.js'],
      report_only: true,
      runtime_path: '/usr/bin:/bin',
    });
    const globalConfig = path.join(projected.root, 'global.json');
    const projectConfig = path.join(projected.root, 'project.json');
    writeJson(globalConfig, { codex_worker_timeout_secs: '1800' });
    writeJson(projectConfig, { codex_timeout_secs: '900' });

    const result = spawnSync(process.execPath, [projected.launcher,
      '--dispatching-agent', 'claude', '--execution-provider', 'codex',
      '--requested-role', 'codex-worker', '--mode', 'workspace-write',
      '--task-id', 'task-123', '--attempt-id', 'attempt-1',
      '--workdir', workdir, '--prompt', prompt, '--scope', scopePath,
      '--config-layer', globalConfig, '--config-layer', projectConfig,
    ], { encoding: 'utf8' });

    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(JSON.parse(fs.readFileSync(contextPath, 'utf8')).timeout_secs, 900);
  } finally {
    fs.rmSync(projected.root, { recursive: true, force: true });
  }
});

// The receipt gate reads the context of a run only under the name context.json.
test('a context file of another name is BLOCKED and no CLI starts', () => {
  const projected = projectedPackage();
  try {
    const workdir = path.join(projected.root, 'work');
    const artifactRoot = path.join(workdir, '.dhpk');
    const prompt = path.join(workdir, 'prompt.txt');
    const contextPath = path.join(artifactRoot, 'dispatch.json');
    const marker = path.join(projected.root, 'adapter-started');
    fs.mkdirSync(artifactRoot, { recursive: true });
    fs.writeFileSync(prompt, 'must not execute');
    fs.writeFileSync(path.join(projected.scripts, '..', 'adapters', 'run-codex.sh'),
      `#!/bin/sh\nprintf started > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    const scopePath = path.join(projected.root, 'scope.json');
    writeJson(scopePath, {
      artifact_root: artifactRoot,
      receipt_path: path.join(artifactRoot, 'receipt.json'),
      context_path: contextPath,
      assigned_files: ['src/worker.js'],
      report_only: true,
      runtime_path: '/usr/bin:/bin',
    });

    const result = spawnSync(process.execPath, [projected.launcher,
      '--dispatching-agent', 'claude-code', '--execution-provider', 'codex',
      '--requested-role', 'cli-worker', '--mode', 'workspace-write',
      '--task-id', 'task-123', '--attempt-id', 'attempt-1',
      '--workdir', workdir, '--prompt', prompt, '--scope', scopePath,
    ], { encoding: 'utf8' });

    assert.strictEqual(result.status, 65, result.stdout + result.stderr);
    assert.match(result.stderr, /context_path must be named context\.json/);
    assert.strictEqual(fs.existsSync(marker), false);
    assert.strictEqual(fs.existsSync(contextPath), false);
  } finally {
    fs.rmSync(projected.root, { recursive: true, force: true });
  }
});

// The Host ends the launcher, not the adapter: a signal has to go on, or the CLI keeps its work.
test('testLauncher_SignalFromHost_ReachesTheAdapterAndItsExitCodeReturns (#2806)', () => {
  const projected = projectedPackage();
  try {
    const workdir = path.join(projected.root, 'work');
    const artifactRoot = path.join(workdir, '.dhpk');
    const prompt = path.join(workdir, 'prompt.txt');
    fs.mkdirSync(artifactRoot, { recursive: true });
    fs.writeFileSync(prompt, 'bounded task');
    const scopePath = path.join(projected.root, 'scope.json');
    for (const [index, signal] of ['TERM', 'HUP', 'INT'].entries()) {
      const marker = path.join(projected.root, `received-${signal}`);
      const runRoot = path.join(artifactRoot, signal);
      fs.mkdirSync(runRoot);
      writeJson(scopePath, {
        artifact_root: runRoot,
        receipt_path: path.join(runRoot, 'receipt.json'),
        context_path: path.join(runRoot, 'context.json'),
        assigned_files: ['src/worker.js'],
        report_only: true,
        runtime_path: '/usr/bin:/bin',
      });
      // The adapter gives up by itself when no signal comes.
      fs.writeFileSync(path.join(projected.scripts, '..', 'adapters', 'run-codex.sh'), [
        '#!/bin/bash',
        `sleep ${ANSWER_LIMIT_MS / 1000} >/dev/null 2>&1 &`,
        `trap 'kill $!; printf received > ${JSON.stringify(marker)}; exit ${40 + index}' ${signal}`,
        `kill -${signal} "$PPID"`,
        'wait',
        'exit 9',
      ].join('\n'), { mode: 0o755 });
      const result = spawnSync(process.execPath, [projected.launcher,
        '--dispatching-agent', 'claude-code', '--execution-provider', 'codex',
        '--requested-role', 'cli-worker', '--mode', 'workspace-write',
        '--task-id', 'task-123', '--attempt-id', `attempt-${signal}`,
        '--workdir', workdir, '--prompt', prompt, '--scope', scopePath,
      ], { encoding: 'utf8' });
      assert.strictEqual(result.status, 40 + index, `${signal}: ${result.signal} ${result.stderr}`);
      assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'received');
    }
  } finally {
    fs.rmSync(projected.root, { recursive: true, force: true });
  }
});

run('cli-dispatch-launcher');
