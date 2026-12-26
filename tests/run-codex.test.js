'use strict';

const fs = require('node:fs');
const { test, run, assert } = require('./_lib/tinytest');

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildToolsOnlyDir } = require('./_lib/restricted-path');
const { createFixture, registerSharedCases } = require('./_lib/cli-adapter-fixture');

const ROOT = path.join(__dirname, '..');
const REQUIRED_TOOLS = ['mktemp', 'rm', 'cat', 'bash', 'python3'];

const STUB = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$(pwd)/argv.txt"
cat > "$(pwd)/stdin.txt"
out=""; previous=""
for value in "$@"; do [ "$previous" = "--output-last-message" ] && out="$value"; previous="$value"; done
[ -f "$(pwd)/codex-sleep-secs" ] && sleep "$(cat "$(pwd)/codex-sleep-secs")"
[ -f "$(pwd)/codex-empty" ] || { [ -f "$(pwd)/codex-secret" ] && cat "$(pwd)/codex-secret" || printf 'codex-stub-response\\n'; } > "$out"
`;

const HOST = {
  label: 'Codex',
  provider: 'codex',
  binary: 'codex',
  wrapper: path.join(ROOT, 'scripts', 'cli-dispatch', 'adapters', 'run-codex.sh'),
  stub: STUB,
  tempPrefix: 'run-codex-',
  promptText: 'do the thing',
  transport: 'codex-exec',
  taskId: 'task-codex-test',
  defaultArgs: (ctx) => ['workspace-write', ctx.dir, ctx.promptFile],
  roleFields: (overrides) => {
    const mode = overrides.mode || 'workspace-write';
    const role = overrides.role || (mode === 'read-only' ? 'codex-reviewer' : 'codex-worker');
    const effectiveRole = role === 'codex-fast-worker' ? 'codex-worker'
      : role === 'codex-deep-reasoner' ? 'codex-reasoner'
        : role;
    const readOnly = effectiveRole === 'codex-reasoner' || effectiveRole === 'codex-reviewer';
    return {
      requestedRole: role, effectiveRole, authority: readOnly ? 'read-only' : 'workspace-write', mode,
      model: overrides.model === undefined ? null : overrides.model,
      effort: overrides.effort === undefined ? null : overrides.effort,
    };
  },
  sleepMarker: 'codex-sleep-secs',
  failure: { marker: 'codex-empty', content: '', status: 1 },
};

const { bash, withStub, writeContext, runWrapper } = createFixture(HOST);
registerSharedCases(HOST, { withStub, writeContext, runWrapper });

test('restricted PATH explicitly supplies python3, omits timeout/gtimeout, and keeps the prompt on stdin', () => {
  withStub((ctx) => {
    const { contextPath, receiptPath } = writeContext(ctx);
    const toolsDir = buildToolsOnlyDir(REQUIRED_TOOLS);
    try {
      const result = runWrapper(ctx, ['workspace-write', ctx.dir, ctx.promptFile], { contextPath, toolsDir });
      assert.strictEqual(result.status, 0, result.stderr);
      const argv = fs.readFileSync(ctx.argvOut, 'utf8').trimEnd().split('\n');
      const outputIndex = argv.indexOf('--output-last-message');
      assert.ok(outputIndex >= 0, 'missing output destination flag: ' + JSON.stringify(argv));
      assert.deepStrictEqual(argv.slice(0, outputIndex), [
        'exec',
        '--skip-git-repo-check',
        '--sandbox', 'workspace-write',
        '-c', 'approval_policy=never',
        '--cd', ctx.dir,
      ]);
      assert.ok(path.isAbsolute(argv[outputIndex + 1]), 'output destination must be absolute');
      const outputRoot = path.resolve(ctx.dir, '.dhpk', 'cli-receipts');
      const outputPath = path.resolve(argv[outputIndex + 1]);
      const relativeOutput = path.relative(outputRoot, outputPath);
      assert.ok(relativeOutput && relativeOutput !== '..'
        && !relativeOutput.startsWith('..' + path.sep)
        && !path.isAbsolute(relativeOutput),
      'output destination must remain inside the private artifact root');
      assert.deepStrictEqual(argv.slice(outputIndex + 2), ['-']);
      assert.strictEqual(fs.readFileSync(ctx.stdinOut, 'utf8'), 'do the thing');
      const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      assert.strictEqual(receipt.status, 'SUCCEEDED');
      assert.strictEqual(fs.statSync(receiptPath).mode & 0o777, 0o600);
    } finally { fs.rmSync(toolsDir, { recursive: true, force: true }); }
  });
});

test('attested runtime path without named python3 blocks before Codex execution', () => {
  withStub((ctx) => {
    const { contextPath } = writeContext(ctx, { runtimePath: ctx.binDir });
    const result = spawnSync(bash, [HOST.wrapper, 'workspace-write', ctx.dir, ctx.promptFile], {
      cwd: ctx.dir, env: { ...process.env, PATH: ctx.binDir, DHPK_CLI_TRANSPORT_CONTEXT: contextPath }, encoding: 'utf8', timeout: 12000,
    });
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(!fs.existsSync(ctx.argvOut));
  });
});

test('testRunCodex_RuntimePathInsideWorkdir_BlockedByPrepare', () => {
  withStub((ctx) => {
    const insideBin = path.join(ctx.dir, 'bin');
    fs.mkdirSync(insideBin);
    fs.writeFileSync(path.join(insideBin, HOST.binary), STUB, { mode: 0o755 });
    const runtimePath = [insideBin, '/usr/bin'].join(path.delimiter);
    const { contextPath } = writeContext(ctx, { runtimePath });
    const result = runWrapper(ctx, HOST.defaultArgs(ctx), { contextPath });
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(/inside the work directory/.test(result.stderr), result.stderr);
    assert.ok(!fs.existsSync(ctx.argvOut));
  });
});

for (const [label, chain] of [
  ['FileLink', (ctx, target) => {
    fs.symlinkSync(target, path.join(ctx.dir, 'hop'));
    return path.join(ctx.dir, 'hop');
  }],
  ['DirectoryLink', (ctx, target) => {
    fs.symlinkSync(path.dirname(target), path.join(ctx.dir, 'dirhop'));
    return path.join(ctx.dir, 'dirhop', path.basename(target));
  }],
]) {
  test(`testRunCodex_RuntimeChainThroughWorkdir${label}_BlockedByPrepare`, () => {
    withStub((ctx) => {
      const provider = path.join(ctx.binDir, HOST.binary);
      const target = path.join(ctx.binDir, 'codex-target');
      fs.renameSync(provider, target);
      fs.symlinkSync(chain(ctx, target), provider);
      const { contextPath } = writeContext(ctx);
      const result = runWrapper(ctx, HOST.defaultArgs(ctx), { contextPath });
      assert.strictEqual(result.status, 65, result.stderr);
      assert.ok(/inside the work directory/.test(result.stderr), result.stderr);
      assert.ok(!fs.existsSync(ctx.argvOut));
    });
  });
}

test('attested model and effort bind the Codex argv', () => {
  withStub((ctx) => {
    const { contextPath } = writeContext(ctx, { model: 'gpt-5.6-luna', effort: 'xhigh' });
    const result = runWrapper(ctx, ['workspace-write', ctx.dir, ctx.promptFile, 'gpt-5.6-luna', 'xhigh'], { contextPath });
    assert.strictEqual(result.status, 0, result.stderr);
    const argv = fs.readFileSync(ctx.argvOut, 'utf8').trimEnd().split('\n');
    const outputIndex = argv.indexOf('--output-last-message');
    assert.deepStrictEqual(argv.slice(0, outputIndex), [
      'exec',
      '--skip-git-repo-check',
      '--sandbox', 'workspace-write',
      '-c', 'approval_policy=never',
      '--cd', ctx.dir,
      '-m', 'gpt-5.6-luna',
      '-c', 'model_reasoning_effort=xhigh',
    ]);
    assert.deepStrictEqual(argv.slice(outputIndex + 2), ['-']);
    const mismatch = runWrapper(ctx, ['workspace-write', ctx.dir, ctx.promptFile, 'other-model', 'xhigh'], { contextPath });
    assert.strictEqual(mismatch.status, 65, mismatch.stderr);
  });
});

test('quoted secret output is redacted and a zero-exit empty report fails closed', () => {
  withStub((ctx) => {
    const first = writeContext(ctx);
    fs.writeFileSync(path.join(ctx.dir, 'codex-secret'), 'token="quoted-secret"\n');
    const secretResult = runWrapper(ctx, ['workspace-write', ctx.dir, ctx.promptFile], { contextPath: first.contextPath });
    assert.strictEqual(secretResult.status, 0, secretResult.stderr);
    assert.ok(!secretResult.stdout.includes('quoted-secret'), secretResult.stdout);
    assert.ok(secretResult.stdout.includes('[REDACTED]'), secretResult.stdout);
    fs.rmSync(path.join(ctx.dir, 'codex-secret'));
    fs.writeFileSync(path.join(ctx.dir, 'codex-empty'), '');
    const second = writeContext(ctx);
    const emptyResult = runWrapper(ctx, ['workspace-write', ctx.dir, ctx.promptFile], { contextPath: second.contextPath });
    assert.strictEqual(emptyResult.status, 1, emptyResult.stderr);
    assert.strictEqual(JSON.parse(fs.readFileSync(second.receiptPath, 'utf8')).status, 'FAILED');
  });
});

run('run-codex');
