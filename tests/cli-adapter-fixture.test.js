'use strict';

// Self-test for tests/_lib/cli-adapter-fixture.js (issue #2114). A neutral
// probe Host row stands in for a real Host; no adapter script is spawned.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { createFixture, registerSharedCases, commandPath, roleContract, promptEvidence } = require('./_lib/cli-adapter-fixture');

const PREFIX = 'cli-fixture-probe-' + process.pid + '-';
const scratch = makeTempDir('cli-fixture-wrapper-');
const PROBE_WRAPPER = path.join(scratch, 'probe-wrapper.sh');
fs.writeFileSync(PROBE_WRAPPER, [
  '#!/usr/bin/env bash',
  'printf \'%s\\n\' "${PATH%%:*}" "$DHPK_CLI_TRANSPORT_PYTHON3" "${DHPK_CLI_TRANSPORT_CONTEXT-unset}" "$@"',
  '',
].join('\n'));

const PROBE_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$(pwd)/argv.txt"
cat > "$(pwd)/stdin.txt"
`;

function probeHost(extra = {}) {
  return {
    label: 'Probe',
    provider: 'probe-provider',
    binary: 'probe-bin',
    wrapper: PROBE_WRAPPER,
    stub: PROBE_STUB,
    tempPrefix: PREFIX,
    promptText: 'probe prompt',
    transport: 'probe-transport',
    taskId: 'task-probe',
    defaultArgs: (ctx) => [ctx.dir, ctx.promptFile],
    roleFields: (overrides) => {
      const role = overrides.role || 'probe-worker';
      return {
        requestedRole: role, effectiveRole: role === 'probe-alias' ? 'probe-worker' : role,
        authority: 'workspace-write', mode: 'workspace-write', model: overrides.model || null, effort: null,
      };
    },
    sleepMarker: 'probe-sleep',
    failure: { marker: 'probe-fail', content: '3', status: 3 },
    ...extra,
  };
}

function probeDirs() {
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(PREFIX));
}

test('withStub installs an executable stub under the Host binary name that records argv and stdin', () => {
  const { withStub } = createFixture(probeHost());
  withStub((ctx) => {
    const stub = path.join(ctx.binDir, 'probe-bin');
    assert.strictEqual(fs.statSync(stub).mode & 0o777, 0o755);
    assert.strictEqual(fs.readFileSync(ctx.promptFile, 'utf8'), 'probe prompt');
    const result = spawnSync(stub, ['one', 'two words'], { cwd: ctx.dir, input: 'piped input', encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(fs.readFileSync(ctx.argvOut, 'utf8'), 'one\ntwo words\n');
    assert.strictEqual(fs.readFileSync(ctx.stdinOut, 'utf8'), 'piped input');
    assert.strictEqual(ctx.dir, fs.realpathSync(ctx.dir));
  });
});

test('writeContext writes a 0600 context in a 0700 artifact root with the Host provider, transport and mapped roles', () => {
  const { withStub, writeContext } = createFixture(probeHost());
  withStub((ctx) => {
    const { contextPath, receiptPath } = writeContext(ctx, { role: 'probe-alias', model: 'probe-model', timeoutSecs: 9 });
    assert.strictEqual(fs.statSync(contextPath).mode & 0o777, 0o600);
    const context = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
    assert.strictEqual(fs.statSync(context.artifact_root).mode & 0o777, 0o700);
    assert.strictEqual(context.schema, 'dhpk.cli.context.v1');
    assert.strictEqual(context.provider, 'probe-provider');
    assert.strictEqual(context.transport, 'probe-transport');
    assert.strictEqual(context.task_id, 'task-probe');
    assert.strictEqual(context.requested_role, 'probe-alias');
    assert.strictEqual(context.effective_role, 'probe-worker');
    assert.strictEqual(context.role_contract.effective_role, 'probe-worker');
    assert.strictEqual(context.role_contract.authority, 'workspace-write');
    assert.strictEqual(context.requested_model, 'probe-model');
    assert.strictEqual(context.requested_effort, null);
    assert.strictEqual(context.timeout_secs, 9);
    assert.strictEqual(context.receipt_path, receiptPath);
    assert.strictEqual(context.prompt_file, ctx.promptFile);
  });
});

test('two writeContext calls in one scope give distinct context and receipt paths', () => {
  const { withStub, writeContext } = createFixture(probeHost());
  withStub((ctx) => {
    const first = writeContext(ctx);
    const second = writeContext(ctx);
    assert.notStrictEqual(first.contextPath, second.contextPath);
    assert.notStrictEqual(first.receiptPath, second.receiptPath);
    assert.ok(fs.existsSync(first.contextPath) && fs.existsSync(second.contextPath));
  });
});

test('the temp directory is removed after the callback returns and after it throws', () => {
  const { withStub } = createFixture(probeHost());
  let returned;
  const value = withStub((ctx) => { returned = ctx.dir; return 'result'; });
  assert.strictEqual(value, 'result');
  assert.ok(!fs.existsSync(returned), 'directory must be removed after a normal return');

  let thrown;
  const original = new Error('the failing assertion');
  assert.throws(() => withStub((ctx) => { thrown = ctx.dir; throw original; }), (error) => error === original);
  assert.ok(!fs.existsSync(thrown), 'directory must be removed after a throw');
  assert.deepStrictEqual(probeDirs(), []);
});

test('runWrapper puts the stub directory first on PATH, sets python3 and passes the optional context path', () => {
  const { withStub, writeContext, runWrapper } = createFixture(probeHost());
  withStub((ctx) => {
    const plain = runWrapper(ctx, ['a', 'b']);
    assert.strictEqual(plain.status, 0, plain.stderr);
    assert.deepStrictEqual(plain.stdout.trimEnd().split('\n'), [ctx.binDir, '/usr/bin/python3', 'unset', 'a', 'b']);
    const { contextPath } = writeContext(ctx);
    const withContext = runWrapper(ctx, ['c'], { contextPath, env: { DHPK_CLI_TRANSPORT_PYTHON3: '/override/python3' } });
    assert.deepStrictEqual(withContext.stdout.trimEnd().split('\n'), [ctx.binDir, '/override/python3', contextPath, 'c']);
  });
});

test('bash is resolved to a real path and an unresolvable tool throws missing <name>', () => {
  const fixture = createFixture(probeHost());
  assert.strictEqual(fixture.bash, fs.realpathSync(fixture.bash));
  assert.ok(path.isAbsolute(fixture.bash));
  assert.throws(() => fixture.commandPath('no-such-tool-' + process.pid), /^Error: missing no-such-tool-/);
  assert.throws(() => fixture.commandPath('bash; touch /tmp/x'), /invalid tool name/);
});

test('a Host row missing a required field is rejected by name before any temp directory exists', () => {
  const required = ['label', 'provider', 'binary', 'wrapper', 'stub', 'tempPrefix', 'promptText', 'transport', 'taskId', 'defaultArgs', 'roleFields'];
  for (const field of required) {
    const host = probeHost();
    delete host[field];
    assert.throws(() => createFixture(host), (error) => error instanceof Error && error.message.includes(`'${field}'`), field);
  }
  assert.throws(() => createFixture(null), /\(row\)/);
  const host = probeHost();
  delete host.sleepMarker;
  assert.throws(() => registerSharedCases(host, {}), /'sleepMarker'/);
  const noFailure = probeHost();
  delete noFailure.failure;
  assert.throws(() => registerSharedCases(noFailure, {}), /'failure'/);
  assert.deepStrictEqual(probeDirs(), []);
});

test('a Host row field of the wrong type is rejected by name', () => {
  const wrong = {
    provider: 7, binary: ['x'], wrapper: null, stub: {}, transport: 1, taskId: true,
    defaultArgs: 'not a function', roleFields: {}, sleepMarker: 5, failure: 'x',
  };
  for (const [field, value] of Object.entries(wrong)) {
    if (value === null) continue;
    assert.throws(() => createFixture(probeHost({ [field]: value })), (error) => error instanceof Error && error.message.includes(`'${field}'`), field);
  }
  assert.throws(() => createFixture(probeHost({ wrapper: null })), /'wrapper'/);
});

test('a failure trigger without an integer exit status is rejected', () => {
  for (const status of [undefined, '3', 1.5, NaN]) {
    assert.throws(
      () => createFixture(probeHost({ failure: { marker: 'probe-fail', content: '', status } })),
      /'failure\.status'/,
      String(status),
    );
  }
  assert.throws(() => createFixture(probeHost({ failure: { marker: '', content: '', status: 1 } })), /'failure\.marker'/);
  assert.throws(() => createFixture(probeHost({ failure: { marker: 'm', content: 5, status: 1 } })), /'failure\.content'/);
});

test('a role mapping that returns malformed fields is rejected when the context is written', () => {
  const { withStub, writeContext } = createFixture(probeHost({
    roleFields: () => ({ requestedRole: 'r', effectiveRole: 'r', authority: 3, mode: 'm', model: null, effort: null }),
  }));
  withStub((ctx) => assert.throws(() => writeContext(ctx), /'roleFields\(\)\.authority'/));
});

test('a binary name with a path separator, .., or shell syntax is rejected before any file write or spawn', () => {
  const sentinel = path.join(os.tmpdir(), 'cli-fixture-injection-' + process.pid);
  const names = ['../escape', 'a/b', '..', '.hidden', '', 'x y', '-dash', 'x;touch ' + sentinel, '$(touch ' + sentinel + ')', 'a`b`'];
  for (const binary of names) {
    assert.throws(() => createFixture(probeHost({ binary })), /'binary'/, JSON.stringify(binary));
  }
  assert.ok(!fs.existsSync(sentinel), 'a binary name must never reach a shell');
  assert.deepStrictEqual(probeDirs(), []);
  assert.doesNotThrow(() => createFixture(probeHost({ binary: 'tool-1.2_x+y' })));
});

test('exported commandPath resolves real paths and rejects missing or invalid tool names', () => {
  const resolved = commandPath('bash');
  assert.ok(path.isAbsolute(resolved));
  assert.strictEqual(resolved, fs.realpathSync(resolved));
  assert.throws(() => commandPath('no-such-tool-' + process.pid), /^Error: missing no-such-tool-/);
  const sentinel = path.join(os.tmpdir(), 'cli-fixture-cmd-injection-' + process.pid);
  for (const invalid of [null, undefined, 123, {}, '', '../sh', 'a/b', '-v', 'bash; touch ' + sentinel, '$(touch ' + sentinel + ')']) {
    assert.throws(() => commandPath(invalid), /invalid tool name/, String(invalid));
  }
  assert.ok(!fs.existsSync(sentinel), 'invalid tool name must never invoke a shell');
});

test('exported roleContract defaults source_id to test.dispatch, honors custom sourceId, and rejects invalid sourceId', () => {
  const fallback = roleContract('worker', 'workspace-write');
  assert.strictEqual(fallback.schema, 'dhpk.role-contract.v1');
  assert.strictEqual(fallback.requested_role, 'worker');
  assert.strictEqual(fallback.effective_role, 'worker');
  assert.strictEqual(fallback.authority, 'workspace-write');
  assert.strictEqual(fallback.source_id, 'test.dispatch');
  const expectedFields = { authority: 'workspace-write', effective_role: 'worker', requested_role: 'worker', source_id: 'test.dispatch' };
  assert.strictEqual(fallback.evidence_sha256, crypto.createHash('sha256').update(JSON.stringify(expectedFields)).digest('hex'));

  const custom = roleContract('worker', 'read-only', 'alias-role', 'test.role-map');
  assert.strictEqual(custom.requested_role, 'alias-role');
  assert.strictEqual(custom.effective_role, 'worker');
  assert.strictEqual(custom.authority, 'read-only');
  assert.strictEqual(custom.source_id, 'test.role-map');
  assert.notStrictEqual(custom.evidence_sha256, roleContract('worker', 'read-only', 'alias-role').evidence_sha256);

  for (const bad of ['', null, 42, {}, []]) {
    assert.throws(() => roleContract('worker', 'read-only', 'worker', bad), /'sourceId'/, JSON.stringify(bad));
  }
});

test('exported promptEvidence returns realpath, stat identity, and sha256, and throws ENOENT when missing', () => {
  const dir = makeTempDir('cli-fixture-prompt-');
  try {
    const file = path.join(dir, 'prompt.txt');
    const body = 'hello prompt evidence\n';
    fs.writeFileSync(file, body);
    const link = path.join(dir, 'prompt-link.txt');
    fs.symlinkSync(file, link);
    const info = fs.statSync(file);
    assert.deepStrictEqual(promptEvidence(link), {
      path: fs.realpathSync(file),
      dev: info.dev,
      ino: info.ino,
      sha256: crypto.createHash('sha256').update(body).digest('hex'),
    });
    assert.throws(() => promptEvidence(path.join(dir, 'missing.txt')), { code: 'ENOENT' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

run('cli-adapter-fixture');
