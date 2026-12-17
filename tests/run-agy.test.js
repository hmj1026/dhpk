'use strict';

const fs = require('node:fs');
const { test, run, assert } = require('./_lib/tinytest');

const os = require('node:os');
const path = require('node:path');
const { buildToolsOnlyDir } = require('./_lib/restricted-path');
const { createFixture, registerSharedCases } = require('./_lib/cli-adapter-fixture');

const ROOT = path.join(__dirname, '..');
const REQUIRED_TOOLS = ['mktemp', 'rm', 'cat', 'bash', 'python3'];
const MODEL = 'Gemini 3.8 Flash (High)';

const STUB = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$(pwd)/argv.txt"
cat > "$(pwd)/stdin.txt"
[ -f "$(pwd)/agy-sleep-secs" ] && sleep "$(cat "$(pwd)/agy-sleep-secs")"
[ -f "$(pwd)/agy-empty" ] || printf 'agy-stub-response\\n'
[ -f "$(pwd)/agy-exit-code" ] && exit "$(cat "$(pwd)/agy-exit-code")"
exit 0
`;

const HOST = {
  label: 'AGY',
  provider: 'agy',
  binary: 'agy',
  wrapper: path.join(ROOT, 'scripts', 'cli-dispatch', 'adapters', 'run-agy.sh'),
  stub: STUB,
  tempPrefix: 'run-agy-',
  promptText: 'apply the fix spec',
  transport: 'agy-print',
  taskId: 'task-agy-test',
  defaultArgs: (ctx) => [ctx.dir, ctx.promptFile, MODEL],
  roleFields: (overrides) => {
    const role = overrides.role || 'agy-worker';
    return {
      requestedRole: role, effectiveRole: role, authority: 'workspace-write', mode: 'workspace-write',
      model: overrides.model === undefined ? MODEL : overrides.model, effort: null,
    };
  },
  sleepMarker: 'agy-sleep-secs',
  failure: { marker: 'agy-exit-code', content: '7', status: 7 },
};

const { withStub, writeContext, runWrapper } = createFixture(HOST);
registerSharedCases(HOST, { withStub, writeContext, runWrapper });

test('restricted PATH explicitly supplies python3, omits timeout/gtimeout, and preserves AGY argv and Y stdin', () => {
  withStub((ctx) => {
    const { contextPath, receiptPath } = writeContext(ctx);
    const toolsDir = buildToolsOnlyDir(REQUIRED_TOOLS);
    try {
      const result = runWrapper(ctx, [ctx.dir, ctx.promptFile, MODEL], { contextPath, toolsDir });
      assert.strictEqual(result.status, 0, result.stderr);
      const argv = fs.readFileSync(ctx.argvOut, 'utf8').trimEnd().split('\n');
      assert.deepStrictEqual(argv, [
        '--dangerously-skip-permissions',
        '--mode', 'accept-edits',
        '--add-dir', ctx.dir,
        '--model', MODEL,
        '--print-timeout', '300s',
        '-p', 'apply the fix spec',
      ]);
      assert.strictEqual(fs.readFileSync(ctx.stdinOut, 'utf8'), 'Y\n');
      const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      assert.strictEqual(receipt.status, 'SUCCEEDED');
      assert.strictEqual(fs.statSync(receiptPath).mode & 0o777, 0o600);
    } finally { fs.rmSync(toolsDir, { recursive: true, force: true }); }
  });
});

test('restricted-path rejects shell syntax and removes a partial tools directory after lookup failure', () => {
  const sentinel = path.join(os.tmpdir(), 'restricted-path-injection-' + process.pid);
  let toolsDir;
  const originalMkdtempSync = fs.mkdtempSync;
  fs.mkdtempSync = (...args) => {
    toolsDir = originalMkdtempSync(...args);
    return toolsDir;
  };
  try {
    assert.throws(
      () => buildToolsOnlyDir(['missing; touch ' + sentinel + ' #']),
      /invalid tool name/i,
    );
    assert.ok(!fs.existsSync(sentinel), 'tool name must not execute shell syntax');
    const injectionToolsDir = toolsDir;
    if (injectionToolsDir) {
      assert.ok(!fs.existsSync(injectionToolsDir), 'invalid tool names must not leave a partial directory');
    }
    toolsDir = undefined;
    assert.throws(
      () => buildToolsOnlyDir(['node', 'missing-' + process.pid + '-restricted-path']),
      /could not resolve required tool/i,
    );
    assert.ok(toolsDir, 'the helper should create a private tools directory before resolving names');
    assert.ok(!fs.existsSync(toolsDir), 'failed helper setup must remove its partial directory');
  } finally {
    fs.mkdtempSync = originalMkdtempSync;
    fs.rmSync(sentinel, { force: true });
    if (toolsDir) fs.rmSync(toolsDir, { recursive: true, force: true });
  }
});

test('attested runtime path without named python3 blocks before AGY can execute', () => {
  withStub((ctx) => {
    const toolsDir = buildToolsOnlyDir(REQUIRED_TOOLS.filter((name) => name !== 'python3'));
    try {
      const { contextPath } = writeContext(ctx, { runtimePath: `${ctx.binDir}:${toolsDir}` });
      const result = runWrapper(ctx, [ctx.dir, ctx.promptFile, MODEL], { contextPath, toolsDir });
      assert.strictEqual(result.status, 65, result.stderr);
      assert.ok(!fs.existsSync(ctx.argvOut));
    } finally { fs.rmSync(toolsDir, { recursive: true, force: true }); }
  });
});

test('attested model mismatch blocks before AGY execution', () => {
  withStub((ctx) => {
    const { contextPath } = writeContext(ctx, { model: 'approved-model' });
    const result = runWrapper(ctx, [ctx.dir, ctx.promptFile, 'unapproved-model'], { contextPath });
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(!fs.existsSync(ctx.argvOut));
  });
});

test('provider failure and an empty structured report remain terminal FAILED receipts', () => {
  withStub((ctx) => {
    const failed = writeContext(ctx);
    fs.writeFileSync(path.join(ctx.dir, 'agy-exit-code'), '7');
    const providerFailure = runWrapper(ctx, [ctx.dir, ctx.promptFile, MODEL], {
      contextPath: failed.contextPath,
    });
    assert.strictEqual(providerFailure.status, 7, providerFailure.stderr);
    const failedReceipt = JSON.parse(fs.readFileSync(failed.receiptPath, 'utf8'));
    assert.strictEqual(failedReceipt.status, 'FAILED');
    assert.strictEqual(failedReceipt.exit_code, 7);

    fs.unlinkSync(path.join(ctx.dir, 'agy-exit-code'));
    fs.writeFileSync(path.join(ctx.dir, 'agy-empty'), '');
    const empty = writeContext(ctx);
    const emptyResult = runWrapper(ctx, [ctx.dir, ctx.promptFile, MODEL], { contextPath: empty.contextPath });
    assert.strictEqual(emptyResult.status, 1, emptyResult.stderr);
    assert.strictEqual(JSON.parse(fs.readFileSync(empty.receiptPath, 'utf8')).status, 'FAILED');
  });
});

run('run-agy');
