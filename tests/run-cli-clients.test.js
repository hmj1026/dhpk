'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildToolsOnlyDir } = require('./_lib/restricted-path');
const { createFixture, registerSharedCases } = require('./_lib/cli-adapter-fixture');

// --- codex ---

const ROOT = path.join(__dirname, '..');
const REQUIRED_TOOLS = ['mktemp', 'rm', 'cat', 'bash', 'python3'];

// The adapter asks `exec --help` outside the work directory, so the stub keeps that call beside itself.
const STUB = `#!/usr/bin/env bash
if [ "$1 $2" = "exec --help" ]; then
  here="\${0%/*}"
  printf '%s canary=%s\\n' "$PWD" "\${DHPK_TEST_CANARY-unset}" >> "$here/help-calls"
  [ -f "$here/help.txt" ] && printf '%s\\n' "$(< "$here/help.txt")"
  [ -f "$here/help-fails" ] && exit 1
  exit 0
fi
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
    // The codex-* names are aliases; codex-fast-worker and codex-deep-reasoner are retired and never run.
    const effectiveRole = {
      'codex-worker': 'cli-worker', 'codex-fast-worker': 'cli-worker',
      'codex-reasoner': 'cli-reasoner', 'codex-deep-reasoner': 'cli-reasoner',
      'codex-reviewer': 'cli-reviewer',
    }[role] || role;
    const readOnly = effectiveRole === 'cli-reasoner' || effectiveRole === 'cli-reviewer';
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

const EFFORT_HELP = '  -m, --model <MODEL>\n      --effort <LEVEL>\n          Reasoning effort\n';
const OLD_FORM = ['-c', 'model_reasoning_effort=high'];

// The effort arguments of the run and the help calls that came before it.
function effortRun({ help, helpFails = false, effort = 'high' }) {
  return withStub((ctx) => {
    if (help !== undefined) fs.writeFileSync(path.join(ctx.binDir, 'help.txt'), help);
    if (helpFails) fs.writeFileSync(path.join(ctx.binDir, 'help-fails'), '');
    const { contextPath } = writeContext(ctx, { effort });
    const args = ['workspace-write', ctx.dir, ctx.promptFile, '', ...(effort ? [effort] : [])];
    const result = runWrapper(ctx, args, { contextPath, env: { DHPK_TEST_CANARY: 'leaked' } });
    assert.strictEqual(result.status, 0, result.stderr);
    const argv = fs.readFileSync(ctx.argvOut, 'utf8').trimEnd().split('\n');
    const helpLog = path.join(ctx.binDir, 'help-calls');
    return {
      passed: argv.slice(argv.indexOf('--cd') + 2, argv.indexOf('--output-last-message')),
      asked: fs.existsSync(helpLog) ? fs.readFileSync(helpLog, 'utf8').trimEnd().split('\n') : [],
    };
  });
}

test('a Codex whose exec help has --effort gets --effort, asked once with a restricted environment', () => {
  const run = effortRun({ help: EFFORT_HELP });
  assert.deepStrictEqual(run.passed, ['--effort', 'high']);
  assert.deepStrictEqual(run.asked, ['/ canary=unset']);
});

for (const [label, options] of [
  ['no --effort option', { help: '  -m, --model <MODEL>\n' }],
  ['only a longer option', { help: '      --effort-summary <LEVEL>\n' }],
  ['--effort only in a description', { help: '      --remote <ADDR>\n          Use --effort to update it\n' }],
  ['a help call that fails', { help: EFFORT_HELP, helpFails: true }],
]) {
  test(`${label} gives the configuration value for the effort`, () => {
    const run = effortRun(options);
    assert.deepStrictEqual(run.passed, OLD_FORM);
    assert.strictEqual(run.asked.length, 1);
  });
}

test('no effort and ultra pass nothing and do not ask for the help', () => {
  for (const effort of [null, 'ultra']) {
    const run = effortRun({ help: EFFORT_HELP, effort });
    assert.deepStrictEqual(run.passed, [], String(effort));
    assert.deepStrictEqual(run.asked, [], String(effort));
  }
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

// The help call runs before the runner exists: its parent is the prepare step, and the parent of that is the adapter.
for (const signal of ['TERM', 'HUP', 'INT']) {
  test(`SIG${signal} to the adapter before the runner starts ends the run and starts no CLI (#2806)`, () => {
    withStub((ctx) => {
      fs.writeFileSync(path.join(ctx.binDir, HOST.binary),
        STUB.replace('  exit 0\n', `  kill -${signal} "$(ps -o ppid= -p "$PPID" | tr -d ' ')"\n  exit 0\n`), { mode: 0o755 });
      const privateTmp = fs.mkdtempSync(path.join(ctx.dir, 'tmp-'));
      const { contextPath } = writeContext(ctx, { effort: 'high' });
      const result = runWrapper(ctx, ['workspace-write', ctx.dir, ctx.promptFile, '', 'high'], { contextPath, env: { TMPDIR: privateTmp } });
      assert.strictEqual(result.status, 128 + os.constants.signals[`SIG${signal}`], result.stderr);
      assert.ok(!fs.existsSync(ctx.argvOut), 'the CLI started after the signal');
      assert.deepStrictEqual(fs.readdirSync(privateTmp), []);
    });
  });
}

// --- agy ---

const MODEL = 'Gemini 3.8 Flash (High)';

const AGY_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$(pwd)/argv.txt"
cat > "$(pwd)/stdin.txt"
[ -f "$(pwd)/agy-sleep-secs" ] && sleep "$(cat "$(pwd)/agy-sleep-secs")"
[ -f "$(pwd)/agy-empty" ] || printf 'agy-stub-response\\n'
[ -f "$(pwd)/agy-exit-code" ] && exit "$(cat "$(pwd)/agy-exit-code")"
exit 0
`;

const AGY_HOST = {
  label: 'AGY',
  provider: 'agy',
  binary: 'agy',
  wrapper: path.join(ROOT, 'scripts', 'cli-dispatch', 'adapters', 'run-agy.sh'),
  stub: AGY_STUB,
  tempPrefix: 'run-agy-',
  promptText: 'apply the fix spec',
  transport: 'agy-print',
  taskId: 'task-agy-test',
  defaultArgs: (ctx) => [ctx.dir, ctx.promptFile, MODEL],
  roleFields: (overrides) => {
    const role = overrides.role || 'agy-worker';
    return {
      requestedRole: role, effectiveRole: role === 'agy-worker' ? 'cli-worker' : role,
      authority: 'workspace-write', mode: 'workspace-write',
      model: overrides.model === undefined ? MODEL : overrides.model, effort: null,
    };
  },
  sleepMarker: 'agy-sleep-secs',
  failure: { marker: 'agy-exit-code', content: '7', status: 7 },
};

const { withStub: withStubAgy, writeContext: writeContextAgy, runWrapper: runWrapperAgy } = createFixture(AGY_HOST);
registerSharedCases(AGY_HOST, { withStub: withStubAgy, writeContext: writeContextAgy, runWrapper: runWrapperAgy });

test('restricted PATH explicitly supplies python3, omits timeout/gtimeout, and preserves AGY argv and Y stdin', () => {
  withStubAgy((ctx) => {
    const { contextPath, receiptPath } = writeContextAgy(ctx);
    const toolsDir = buildToolsOnlyDir(REQUIRED_TOOLS);
    try {
      const result = runWrapperAgy(ctx, [ctx.dir, ctx.promptFile, MODEL], { contextPath, toolsDir });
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

test('each adapter sets its signal traps before it starts a program (#2806)', () => {
  for (const name of ['codex', 'agy', 'grok']) {
    const lines = fs.readFileSync(path.join(path.dirname(HOST.wrapper), `run-${name}.sh`), 'utf8').split('\n');
    const setup = lines.indexOf('set -euo pipefail');
    assert.ok(setup >= 0, name);
    assert.deepStrictEqual(lines.slice(setup + 1, setup + 5).filter((line) => line.startsWith('trap ')),
      ["trap 'exit 129' HUP", "trap 'exit 130' INT", "trap 'exit 143' TERM"], name);
  }
});

const GROK_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$(pwd)/argv.txt"
cat > "$(pwd)/stdin.txt"
env > "\${0%/*}/env.txt"
printf '%s\\n%s\\n' "$HOME" "$(ls -A "$HOME" | wc -l | tr -d ' ')" > "\${0%/*}/home.txt"
cp -p "\${@: -1}" "\${0%/*}/given-prompt.txt"
[ -f "$(pwd)/grok-sleep-secs" ] && sleep "$(cat "$(pwd)/grok-sleep-secs")"
[ -f "$(pwd)/grok-long" ] && for i in $(seq 900); do echo "turn text $i"; done
[ -f "$(pwd)/grok-one-line" ] && { printf 'word %.0s' $(seq 20000); echo; exit 0; }
printf 'grok-stub-response\\n'
[ -f "$(pwd)/grok-exit-code" ] && exit "$(cat "$(pwd)/grok-exit-code")"
exit 0
`;
const GROK_HOST = {
  label: 'Grok',
  provider: 'grok',
  binary: 'grok',
  wrapper: path.join(ROOT, 'scripts', 'cli-dispatch', 'adapters', 'run-grok.sh'),
  stub: GROK_STUB,
  tempPrefix: 'run-grok-',
  promptText: '/help is plain text here',
  transport: 'grok-print',
  taskId: 'task-grok-test',
  defaultArgs: (ctx) => ['workspace-write', ctx.dir, ctx.promptFile, MODEL],
  roleFields: (overrides) => {
    const role = overrides.role || 'cli-worker';
    const mode = role === 'cli-worker' ? 'workspace-write' : 'read-only';
    return {
      requestedRole: role, effectiveRole: role, authority: mode, mode,
      model: overrides.model === undefined ? MODEL : overrides.model, effort: overrides.effort || null,
    };
  },
  sleepMarker: 'grok-sleep-secs',
  failure: { marker: 'grok-exit-code', content: '7', status: 7 },
};

const { withStub: withStubGrok, writeContext: writeContextGrok, runWrapper: runWrapperGrok } = createFixture(GROK_HOST);
registerSharedCases(GROK_HOST, { withStub: withStubGrok, writeContext: writeContextGrok, runWrapper: runWrapperGrok });

test('Grok gets the exact argv, the prompt in a private file, the fixed variables, and the end of its output is the report', () => {
  withStubGrok((ctx) => {
    fs.writeFileSync(path.join(ctx.dir, 'grok-long'), '');
    const { contextPath, receiptPath } = writeContextGrok(ctx, { effort: 'high' });
    const result = runWrapperGrok(ctx, [...GROK_HOST.defaultArgs(ctx), 'high'], { contextPath });
    assert.strictEqual(result.status, 0, result.stderr);
    const argv = fs.readFileSync(ctx.argvOut, 'utf8').trimEnd().split('\n');
    const given = argv.pop();
    assert.deepStrictEqual(argv, [
      '--sandbox', 'workspace', '--always-approve', '--cwd', ctx.dir, '--model', MODEL, '--effort', 'high',
      '--no-subagents', '--no-memory', '--no-plan', '--disable-web-search', '--deny', 'MCPTool',
      '--output-format', 'plain', '--verbatim', '--prompt-file',
    ]);
    assert.notStrictEqual(given, ctx.promptFile);
    assert.ok(!fs.existsSync(given), 'the private prompt file must not stay');
    const copy = path.join(ctx.binDir, 'given-prompt.txt');
    assert.strictEqual(fs.readFileSync(copy, 'utf8'), GROK_HOST.promptText);
    assert.strictEqual(fs.statSync(copy).mode & 0o777, 0o600);
    assert.strictEqual(fs.readFileSync(ctx.stdinOut, 'utf8'), '');
    const env = fs.readFileSync(path.join(ctx.binDir, 'env.txt'), 'utf8').split('\n').filter((line) => line.startsWith('GROK_')).sort();
    assert.deepStrictEqual(env, [
      'GROK_CLAUDE_HOOKS_ENABLED=false', 'GROK_CLAUDE_MCPS_ENABLED=false', 'GROK_CURSOR_HOOKS_ENABLED=false',
      'GROK_CURSOR_MCPS_ENABLED=false', 'GROK_DISABLE_AUTOUPDATER=1', `GROK_HOME=${path.join(os.userInfo().homedir, '.grok')}`,
    ]);
    const home = fs.readFileSync(path.join(ctx.binDir, 'home.txt'), 'utf8').split('\n');
    assert.ok(home[0].includes('dhpk-grok-home-') && home[1] === '0', `the home must be private and empty: ${home}`);
    assert.ok(!fs.existsSync(home[0]), 'the private home must not stay');
    assert.ok(result.stdout.endsWith('turn text 900\ngrok-stub-response\n'), result.stdout.slice(-80));
    assert.ok(result.stdout.length <= 4096 && !result.stdout.includes('turn text 1\n'));
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.deepStrictEqual([receipt.status, receipt.capture_truncated], ['SUCCEEDED', true]);
  });
});

test('a Grok report whose kept end has no complete line gives FAILED, not an empty success', () => {
  withStubGrok((ctx) => {
    fs.writeFileSync(path.join(ctx.dir, 'grok-one-line'), '');
    const { contextPath, receiptPath } = writeContextGrok(ctx);
    const result = runWrapperGrok(ctx, GROK_HOST.defaultArgs(ctx), { contextPath });
    assert.strictEqual(result.status, 1, result.stderr);
    assert.match(result.stderr, /no complete line/);
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.deepStrictEqual([receipt.status, receipt.report_present], ['FAILED', false]);
  });
});

test('Codex and AGY keep the home of the user and get no Grok variable', () => {
  const program = [
    'import json, runpy, sys',
    'module = runpy.run_path(sys.argv[1])',
    'names = ("codex", "agy")',
    'print(json.dumps([[module["make_private_home"](n), module["provider_environment"](n, None)] for n in names]))',
  ].join('\n');
  const runner = path.join(ROOT, 'scripts', 'cli-dispatch', 'transport', 'run-cli-transport.py');
  const result = spawnSync('python3', ['-I', '-c', program, runner], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout), [[null, {}], [null, {}]]);
});

test('a read-only Grok run in a temporary directory, the effort ultra and an absent model are blocked before the start', () => {
  withStubGrok((ctx) => {
    const readOnly = writeContextGrok(ctx, { role: 'cli-reviewer' });
    const blocked = runWrapperGrok(ctx, ['read-only', ctx.dir, ctx.promptFile, MODEL], { contextPath: readOnly.contextPath });
    assert.strictEqual(blocked.status, 65, blocked.stderr);
    assert.match(blocked.stderr, /work directory apart from the temporary directories/);
    assert.strictEqual(JSON.parse(fs.readFileSync(readOnly.receiptPath, 'utf8')).status, 'BLOCKED');
    const ultra = writeContextGrok(ctx, { effort: 'ultra' });
    const refused = runWrapperGrok(ctx, [...GROK_HOST.defaultArgs(ctx), 'ultra'], { contextPath: ultra.contextPath });
    assert.strictEqual(refused.status, 65, refused.stderr);
    assert.match(refused.stderr, /no effort ultra/);
    const { contextPath } = writeContextGrok(ctx, { model: null });
    assert.notStrictEqual(runWrapperGrok(ctx, ['workspace-write', ctx.dir, ctx.promptFile, ''], { contextPath }).status, 0);
    assert.ok(!fs.existsSync(ctx.argvOut), 'the CLI must not run');
  });
});

test('attested runtime path without named python3 blocks before AGY can execute', () => {
  withStubAgy((ctx) => {
    const toolsDir = buildToolsOnlyDir(REQUIRED_TOOLS.filter((name) => name !== 'python3'));
    try {
      const { contextPath } = writeContextAgy(ctx, { runtimePath: `${ctx.binDir}:${toolsDir}` });
      const result = runWrapperAgy(ctx, [ctx.dir, ctx.promptFile, MODEL], { contextPath, toolsDir });
      assert.strictEqual(result.status, 65, result.stderr);
      assert.ok(!fs.existsSync(ctx.argvOut));
    } finally { fs.rmSync(toolsDir, { recursive: true, force: true }); }
  });
});

test('attested model mismatch blocks before AGY execution', () => {
  withStubAgy((ctx) => {
    const { contextPath } = writeContextAgy(ctx, { model: 'approved-model' });
    const result = runWrapperAgy(ctx, [ctx.dir, ctx.promptFile, 'unapproved-model'], { contextPath });
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(!fs.existsSync(ctx.argvOut));
  });
});

test('provider failure and an empty structured report remain terminal FAILED receipts', () => {
  withStubAgy((ctx) => {
    const failed = writeContextAgy(ctx);
    fs.writeFileSync(path.join(ctx.dir, 'agy-exit-code'), '7');
    const providerFailure = runWrapperAgy(ctx, [ctx.dir, ctx.promptFile, MODEL], {
      contextPath: failed.contextPath,
    });
    assert.strictEqual(providerFailure.status, 7, providerFailure.stderr);
    const failedReceipt = JSON.parse(fs.readFileSync(failed.receiptPath, 'utf8'));
    assert.strictEqual(failedReceipt.status, 'FAILED');
    assert.strictEqual(failedReceipt.exit_code, 7);

    fs.unlinkSync(path.join(ctx.dir, 'agy-exit-code'));
    fs.writeFileSync(path.join(ctx.dir, 'agy-empty'), '');
    const empty = writeContextAgy(ctx);
    const emptyResult = runWrapperAgy(ctx, [ctx.dir, ctx.promptFile, MODEL], { contextPath: empty.contextPath });
    assert.strictEqual(emptyResult.status, 1, emptyResult.stderr);
    assert.strictEqual(JSON.parse(fs.readFileSync(empty.receiptPath, 'utf8')).status, 'FAILED');
  });
});

run('run-cli-clients');
