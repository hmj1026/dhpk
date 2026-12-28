'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { createFixture, registerSharedCases, commandPath, roleContract, promptEvidence } = require('./_lib/cli-adapter-fixture');
const {
  ADAPTER_PROVIDERS,
  createAdapterRegistry,
  createCapabilityProbe,
  createExecutionAdapter,
} = require('../scripts/lib/provider-adapter');
const { SCHEMAS } = require('../scripts/lib/dispatch-contract');
const catalog = require('../manifests/provider-model-catalog.json');
const { HOST_IDS, NATIVE_HOSTS, PACKAGE, commandArgs, loadNativeHosts } = require('../scripts/lib/native-hosts');
const { readEvidence, validateEvidence } = require('../scripts/maintainer/native-route/evidence');
const { ADAPTERS, INSTALL_ROUTES } = require('../scripts/maintainer/native-route/hosts');
const { failures } = require('../scripts/release/native-route-gate');
const adapter = require('../scripts/lib/claude-projection-adapter');
const inventoryApi = require('../scripts/lib/distribution-inventory');
const { readClaudePluginSettingsChain } = require('../scripts/lib/host-registry-state');

// --- host adapter contract ---

const ROOT = path.resolve(__dirname, '..');

// Every registered Host Adapter (GLOSSARY, ADR-0009) exposes the contract
// operations that have a caller.  Entries name the exported functions per adapter.
const HOST_ADAPTERS = [
  { id: 'claude-marketplace', module: 'scripts/ci/gen-claude-marketplace-package.js', compile: 'compileClaudeMarketplacePackage', materialize: 'materialize', verify: 'verifyClaudeMarketplacePackage' },
  { id: 'claude-capability-bundle', module: 'scripts/lib/claude-capability-bundle.js', compile: 'compileClaudeCapabilityBundle', materialize: 'materializeClaudeCapabilityBundle' },
  // The Claude Host Adapter is a pair: claude-projection-adapter.js is pure
  // (compile/verify, writes nothing; Claude's canonical tree is the source) and
  // claude-capability-bundle.js (entry above) is its store-backed materializer.
  { id: 'claude-projection (compile, verify)', module: 'scripts/lib/claude-projection-adapter.js', compile: 'compileClaudeProjection', verify: 'verifyClaudeProjection' },
];

for (const adapter of HOST_ADAPTERS) {
  test(`host adapter contract: ${adapter.id} exposes its contract operations`, () => {
    const exported = require(path.join(ROOT, adapter.module));
    for (const operation of ['compile', 'materialize', 'verify'].filter((name) => adapter[name])) {
      assert.strictEqual(typeof exported[adapter[operation]], 'function',
        `${adapter.id}: ${adapter.module} must export ${operation} as ${adapter[operation]}()`);
    }
  });
}

// --- provider adapter ---

const hostProfile = {
  schema: SCHEMAS.HOST_PROFILE,
  version: 'cursor.v1', host: 'cursor', native_provider: 'cursor-native', native_model: 'cursor-default', native_transport: 'native-runtime',
  allowed_providers: ['cursor-native', 'codex-cli'],
  access: {
    'cursor-native': { status: 'AVAILABLE', evidence: 'native runtime fixture' },
    'codex-cli': { status: 'AVAILABLE', evidence: 'bounded CLI fixture' },
  },
  quota_pools: { 'cursor-native': 'cursor', 'codex-cli': 'codex' },
  concurrency_limits: { cursor: 1, codex: 1 },
  observed_at: '2026-09-11T00:00:00.000Z',
};

const request = {
  schema: SCHEMAS.REQUEST, host_profile: hostProfile, task_id: 'adapter-task', attempt_id: 'adapter-attempt',
  role: 'reasoner', authority: 'read-only', task: { description_digest: 'a'.repeat(64) },
  scope: { workdir: '/workspace', assigned_files: [], prompt_evidence: { path: '/workspace/prompt', dev: 1, ino: 2, sha256: 'b'.repeat(64) } },
  effort: 'high', fallback: { allow: true, retry_budget: 1 }, parallelism: { dependencies: [], max_concurrency: 1 },
};

const target = { provider: 'codex-cli', model: 'sol5.6', effort: 'high', transport: 'local-cli', native: false };

test('Probe is separate from execution and conservatively defaults to NOT_RUN', () => {
  const probe = createCapabilityProbe({ provider: 'codex-cli', version: 'codex-probe.v1' });
  const result = probe.probe(target, request);
  assert.deepStrictEqual(result, {
    status: 'NOT_RUN', provider: 'codex-cli', model: 'sol5.6', transport: 'local-cli', evidence: 'bounded capability probe was not run', source: 'codex-probe.v1',
  });
});

test('Probe returns explicit availability evidence without launching a SubAgent', () => {
  let probeCalls = 0;
  let executorCalls = 0;
  const registry = createAdapterRegistry({
    probes: {
      'codex-cli': () => {
        probeCalls += 1;
        return { status: 'AVAILABLE', evidence: 'fixture executable and auth check' };
      },
    },
    executors: {
      'codex-cli': () => {
        executorCalls += 1;
        return { status: 'SUCCEEDED' };
      },
    },
  });
  const result = registry.probe('codex-cli').probe(target, request);
  assert.strictEqual(result.status, 'AVAILABLE');
  assert.strictEqual(result.evidence, 'fixture executable and auth check');
  assert.strictEqual(probeCalls, 1);
  assert.strictEqual(executorCalls, 0);
  assert.throws(() => registry.probe('codex-cli').probe({ ...target, provider: 'agy' }, request), /target|provider/i);
  assert.strictEqual(probeCalls, 1);
  assert.strictEqual(executorCalls, 0);

  const invalidProbeRegistry = createAdapterRegistry({
    probes: { 'codex-cli': () => ({ status: 'UNRECOGNIZED', evidence: 'fixture status' }) },
  });
  assert.throws(
    () => invalidProbeRegistry.probe('codex-cli').probe(target, request),
    /explicit capability status/,
  );
});

test('Execution Adapter consumes one resolved target and returns a canonical receipt', () => {
  let received;
  const adapter = createExecutionAdapter({
    provider: 'codex-cli', version: 'codex-adapter.v1',
    execute(resolvedTarget, normalizedRequest) {
      received = { resolvedTarget, normalizedRequest };
      return { status: 'SUCCEEDED', verification: 'NOT_RUN' };
    },
  });
  const outcome = adapter.execute(target, request);
  assert.strictEqual(outcome.status, 'SUCCEEDED');
  assert.strictEqual(outcome.receipt.schema, SCHEMAS.RECEIPT);
  assert.strictEqual(outcome.receipt.resolved_target.identity, 'codex-cli/sol5.6');
  assert.strictEqual(outcome.receipt.requested_role, 'reasoner');
  assert.strictEqual(received.normalizedRequest.role, 'reasoner');
});

test('Adapter blocks target-provider mismatch and never substitutes another Provider', () => {
  let launched = false;
  const adapter = createExecutionAdapter({
    provider: 'codex-cli',
    execute() { launched = true; return { status: 'SUCCEEDED' }; },
  });
  const outcome = adapter.execute({ ...target, provider: 'claude-code', model: 'opus5' }, request);
  assert.strictEqual(outcome.status, 'BLOCKED');
  assert.strictEqual(outcome.receipt.resolved_target, null);
  assert.strictEqual(launched, false);
  assert.ok(!JSON.stringify(outcome).includes('agy'));
});

test('Adapter preserves timeout and observed side-effect state without retrying or switching Provider', () => {
  let calls = 0;
  const adapter = createExecutionAdapter({ provider: 'codex-cli', execute() {
    calls += 1;
    return { status: 'TIMEOUT', side_effects: 'unknown', verification: 'RECONCILIATION_REQUIRED' };
  } });
  const outcome = adapter.execute(target, request);
  assert.strictEqual(outcome.status, 'TIMEOUT');
  assert.strictEqual(outcome.receipt.resolved_target.identity, 'codex-cli/sol5.6');
  assert.strictEqual(outcome.receipt.side_effects, 'unknown');
  assert.strictEqual(outcome.receipt.verification, 'RECONCILIATION_REQUIRED');
  assert.strictEqual(calls, 1);
});

test('Adapter returns BLOCKED for invalid attestation before invoking the Provider', () => {
  let launched = false;
  const adapter = createExecutionAdapter({ provider: 'codex-cli', execute() { launched = true; return { status: 'SUCCEEDED' }; } });
  const outcome = adapter.execute(target, { ...request, scope: undefined });
  assert.strictEqual(outcome.status, 'BLOCKED');
  assert.strictEqual(outcome.failure_class, 'ATTESTATION_INVALID');
  assert.strictEqual(outcome.receipt, null);
  assert.strictEqual(launched, false);
});

test('Adapter registry exposes the four supported execution families', () => {
  const registry = createAdapterRegistry({
    executors: Object.fromEntries(ADAPTER_PROVIDERS.map((provider) => [provider, () => ({ status: 'SUCCEEDED' })])),
  });
  assert.deepStrictEqual(registry.providers, ['claude-code', 'codex-cli', 'agy', 'cursor-native']);
  assert.strictEqual(registry.get('codex-cli').provider, 'codex-cli');
  assert.strictEqual(registry.get('cursor-native').provider, 'cursor-native');

  const legacyCursor = registry.get('cursor-native').execute({
    provider: 'cursor-native', model_id: 'cursor-default', effort: 'high', transport: 'native-runtime',
  }, request);
  assert.strictEqual(legacyCursor.status, 'SUCCEEDED');
  assert.strictEqual(legacyCursor.receipt.resolved_target.target_agent, 'cursor');
  assert.strictEqual(legacyCursor.receipt.resolved_target.provider, 'cursor');
  assert.strictEqual(legacyCursor.diagnostic, 'legacy provider/route target spelling translated at input boundary');
});

// --- native hosts ---

// The registry of the native Hosts (#2541): a row is complete, every consumer
// holds the same Hosts, and no second list of them stands under scripts/release/
// or scripts/maintainer/ (#2542: `codex` and `agy` alone also form unrelated
// dispatch lists elsewhere).

const LIST_DIRECTORIES = ['scripts/release', 'scripts/maintainer'];

const ROW = Object.freeze({
  id: 'demo',
  name: 'Demo',
  client: 'demo',
  version: /^(\d+)$/,
  install: ['demo install'],
  update: ['demo update'],
  remove: ['demo remove'],
});

function namesOfEvidenceProblems() {
  return validateEvidence({ schema: 'dhpk.native-route-evidence.v1', hosts: {} })
    .map((line) => line.split(':')[0]);
}

// The Hosts that the gate asks a record of.
function gateHosts() {
  const dir = makeTempDir('dhpk-native-hosts-');
  try {
    const file = path.join(dir, 'evidence.json');
    fs.writeFileSync(file, '{"hosts":{}}');
    return failures(file, new Date()).map((line) => line.split(':')[0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function consumers() {
  return {
    gate: gateHosts(),
    'evidence schema': namesOfEvidenceProblems(),
    'evidence file': Object.keys(readEvidence(ROOT).hosts),
    adapters: Object.keys(ADAPTERS),
    'install routes': Object.keys(INSTALL_ROUTES),
  };
}

function keyProblems(ids, byConsumer) {
  const expected = [...ids].sort().join(', ');
  return Object.entries(byConsumer)
    .filter(([, keys]) => [...keys].sort().join(', ') !== expected)
    .map(([consumer, keys]) => `${consumer}: holds ${[...keys].sort().join(', ')}, the registry holds ${expected}`);
}

// A run of names joined as a list is: `'a', 'b'`, `<a|b>`, `a, b or c`, and in a
// shell script `a b c`.
function listPattern(shell) {
  const separator = `(?:["'\`]?(?:\\s*(?:,|\\||\\bor\\b|\\band\\b))+\\s*["'\`]?${shell ? '|[ \\t]+' : ''})`;
  const id = `(?<![\\w-])(?:${HOST_IDS.join('|')})(?![\\w-])`;
  return new RegExp(`${id}(?:${separator}${id})+`, 'g');
}

// A list that holds `claude` as well is one of all Hosts, not of the native ones.
const AFTER_CLAUDE = /claude(?:-code)?["'`]?\s*[,|]\s*["'`]?$/;

function hostLists(text, { shell = false } = {}) {
  const expected = [...HOST_IDS].sort().join();
  return [...text.matchAll(listPattern(shell))]
    .filter((match) => [...new Set(match[0].match(/[a-z]+/g).filter((word) => HOST_IDS.includes(word)))].sort().join() === expected)
    .filter((match) => !AFTER_CLAUDE.test(text.slice(0, match.index)))
    .map((match) => ({ line: text.slice(0, match.index).split('\n').length, list: match[0] }));
}

function secondLists() {
  return LIST_DIRECTORIES.flatMap((directory) => fs.readdirSync(path.join(ROOT, directory), { recursive: true })
    .filter((name) => /\.(?:js|sh)$/.test(name))
    .flatMap((name) => hostLists(fs.readFileSync(path.join(ROOT, directory, name), 'utf8'), { shell: name.endsWith('.sh') })
      .map((found) => `${directory}/${name}:${found.line}: ${found.list}`)));
}

const REGISTRY = 'scripts/lib/native-hosts.js';
// A message that writes one of these by hand goes stale when the registry changes.
const CODEX_COMMAND = /codex plugin (?:add|remove) dhpk@dhpk/;

function handWrittenCommands(files) {
  return files.filter(([file]) => file !== REGISTRY).flatMap(([file, text]) => text.split('\n')
    .flatMap((line, index) => (CODEX_COMMAND.test(line) ? [`${file}:${index + 1}`] : [])));
}

function scriptFiles() {
  return fs.readdirSync(path.join(ROOT, 'scripts'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file) => [path.relative(ROOT, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')]);
}

test('a hand-written Codex plugin command is found outside the registry', () => {
  const files = [
    [REGISTRY, "'codex plugin add dhpk@dhpk'"],
    ['scripts/a.js', "x\nrun `codex plugin add dhpk@dhpk` again"],
    ['scripts/b.sh', 'codex plugin remove dhpk@dhpk'],
    ['scripts/c.js', 'codex plugin marketplace remove dhpk'],
  ];
  assert.deepStrictEqual(handWrittenCommands(files), ['scripts/a.js:2', 'scripts/b.sh:1']);
});

test('no file under scripts/ writes a Codex plugin command of the registry by hand', () => {
  assert.deepStrictEqual(handWrittenCommands(scriptFiles()), []);
});

test('the registry holds the native Hosts in their order', () => {
  assert.deepStrictEqual(HOST_IDS, ['codex', 'agy', 'grok']);
  assert.deepStrictEqual(Object.keys(NATIVE_HOSTS), HOST_IDS);
});

test('the Grok Build row holds the commands of the supported route', () => {
  const { client, install, update, remove, version } = NATIVE_HOSTS.grok;
  assert.strictEqual(client, 'grok');
  assert.deepStrictEqual(install, ['grok plugin marketplace add hmj1026/dhpk', 'grok plugin install dhpk --trust']);
  assert.deepStrictEqual(update, ['grok plugin update dhpk']);
  // The marketplace removal of Grok Build also deletes the marketplace of Claude Code.
  assert.deepStrictEqual(remove, ['grok plugin uninstall dhpk']);
  assert.strictEqual(version.exec('grok 2.0.25 (d45bc0d81417) [unified]\n')?.[1], '2.0.25');
  assert.strictEqual(version.exec('grok-cli 1.0.0\n'), null);
});

test('the registry is frozen data', () => {
  assert.ok(Object.isFrozen(NATIVE_HOSTS));
  for (const row of Object.values(NATIVE_HOSTS)) {
    assert.ok(Object.isFrozen(row) && Object.isFrozen(row.install) && Object.isFrozen(row.update) && Object.isFrozen(row.remove), row.id);
  }
});

test('an incomplete row is refused by Host and field', () => {
  assert.deepStrictEqual(Object.keys(loadNativeHosts([ROW])), ['demo']);
  for (const field of ['name', 'client', 'version', 'install', 'update', 'remove']) {
    const { [field]: dropped, ...rest } = ROW;
    assert.throws(() => loadNativeHosts([rest]), new RegExp(`demo.*${field}`), field);
  }
  for (const field of ['install', 'update', 'remove']) {
    for (const value of [[], [''], 'demo install']) {
      assert.throws(() => loadNativeHosts([{ ...ROW, [field]: value }]), new RegExp(`demo.*${field}`), field);
    }
  }
  assert.throws(() => loadNativeHosts([{ ...ROW, client: '' }]), /demo.*client/);
  assert.throws(() => loadNativeHosts([{ ...ROW, id: undefined }]), /id/);
  assert.throws(() => loadNativeHosts([ROW, ROW]), /demo.*twice/);
});

test('a command gives the arguments of its client, with each placeholder as one argument', () => {
  assert.deepStrictEqual(commandArgs(`demo add ${PACKAGE}`, { [PACKAGE]: '/a b' }), ['add', '/a b']);
});

test('the gate, the evidence, the adapters and the registry hold the same Hosts', () => {
  assert.deepStrictEqual(keyProblems(HOST_IDS, consumers()), []);
});

test('a key that one consumer lacks is reported', () => {
  const byConsumer = consumers();
  byConsumer.adapters = byConsumer.adapters.filter((id) => id !== 'agy');
  assert.deepStrictEqual(keyProblems(HOST_IDS, byConsumer), ['adapters: holds codex, grok, the registry holds agy, codex, grok']);
});

test('a second list of the native Hosts is found', () => {
  for (const text of [
    "const HOSTS = ['codex', 'agy', 'grok'];",
    'const HOSTS = [\n  "grok",\n  "agy",\n  "codex",\n];',
    'usage: probe --host <codex|agy|grok>',
    '--host must be codex, agy or grok',
    'records of codex, agy, and grok.',
  ]) assert.strictEqual(hostLists(text).length, 1, text);
  assert.strictEqual(hostLists('for host in codex agy grok; do', { shell: true }).length, 1);
  for (const text of [
    "['claude-code', 'codex', 'agy', 'grok']",
    'usage: x [--agent claude|codex|agy|grok]',
    "['codex', 'cursor']",
    "{ 'codex-native': 'codex', 'agy-plugin': 'agy' }",
  ]) assert.deepStrictEqual(hostLists(text), [], text);
});

test('no second list of the native Hosts stands under scripts/release/ or scripts/maintainer/', () => {
  assert.deepStrictEqual(secondLists(), []);
});

// --- cli adapter fixture ---

// Self-test for tests/_lib/cli-adapter-fixture.js (issue #2114). A neutral
// probe Host row stands in for a real Host; no adapter script is spawned.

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

// --- claude projection adapter ---

// Claude Host Adapter module boundary: the Claude root derivation, projection
// compiler and verifier live in claude-projection-adapter.js, while the
// inventory module keeps validation/reconciliation and does not re-export them.

const V2 = 'dhpk.distribution-inventory.v2';

test('claude adapter exposes exactly the three Claude projection functions', () => {
  assert.deepStrictEqual(Object.keys(adapter).sort(), [
    'compileClaudeProjection',
    'generateClaudeSkillRoots',
    'verifyClaudeProjection',
  ]);
});

test('inventory module no longer re-exports the Claude projection functions', () => {
  for (const name of Object.keys(adapter)) {
    assert.strictEqual(inventoryApi[name], undefined, `${name} must live only in the adapter`);
  }
  assert.strictEqual(typeof inventoryApi.reconcileDistribution, 'function');
  assert.strictEqual(typeof inventoryApi.computeScopedCounts, 'function');
});

test('v2 inventory registers one skills root and drops deprecated skills from generated ids', () => {
  const generated = adapter.generateClaudeSkillRoots({
    schema: V2,
    skills: [
      { id: 'b', path: 'skills/dhpk-b', lifecycle: 'promoted' },
      { id: 'a', path: 'skills/dhpk-a', lifecycle: 'optional' },
      { id: 'old', path: 'skills/dhpk-old', lifecycle: 'deprecated' },
    ],
  });
  assert.deepStrictEqual(generated, {
    roots: ['./skills/'],
    registeredSkillIds: ['a', 'b'],
    generatedSkillIds: ['a', 'b'],
  });
});

test('computeScopedCounts keeps working through the adapter without a load-order cycle', () => {
  const counts = inventoryApi.computeScopedCounts({
    schema: V2,
    skills: [{ id: 'a', path: 'skills/dhpk-a', lifecycle: 'promoted' }],
    modules: [],
  });
  assert.strictEqual(counts.claudePublished, 1);
});

for (const order of [
  ['distribution-inventory', 'claude-projection-adapter'],
  ['claude-projection-adapter', 'distribution-inventory'],
]) {
  test(`modules load in either order without circular-require breakage (${order[0]} first)`, () => {
    const code = order.map((name) => `require('./scripts/lib/${name}')`).join(';')
      + ";const a=require('./scripts/lib/claude-projection-adapter');"
      + "if (typeof a.generateClaudeSkillRoots!=='function') process.exit(3);"
      + "a.generateClaudeSkillRoots({schema:'" + V2 + "',skills:[]});";
    const result = spawnSync(process.execPath, ['-e', code], { cwd: ROOT, encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
  });
}

// --- claude settings chain reader ---

function withTree(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-settings-chain-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  try {
    return fn({ root, home, project });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('absent registry and settings give an absent registry and three valid empty layers', () => {
  withTree(({ home, project }) => {
    const { registry, layers } = readClaudePluginSettingsChain({ home, projectRoot: project });
    assert.strictEqual(registry.present, false);
    assert.deepStrictEqual(layers.map((layer) => layer.label), ['user', 'project', 'local']);
    for (const layer of layers) {
      assert.deepStrictEqual([layer.present, layer.valid, layer.unsafe, layer.error, layer.enabledPlugins], [false, true, false, null, {}]);
    }
  });
});

test('layers come back in user, project, local order with their enabledPlugins', () => {
  withTree(({ home, project }) => {
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"enabledPlugins":{"a@m":true}}');
    fs.writeFileSync(path.join(project, '.claude', 'settings.json'), '{}');
    fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), '{"enabledPlugins":{"a@m":false}}');
    const { layers } = readClaudePluginSettingsChain({ home, projectRoot: project });
    assert.deepStrictEqual(layers.map((layer) => layer.enabledPlugins), [{ 'a@m': true }, {}, { 'a@m': false }]);
    assert.strictEqual(layers[2].path, path.join(project, '.claude', 'settings.local.json'));
  });
});

test('invalid layers report valid false with an error and never throw', () => {
  withTree(({ home, project }) => {
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{nope');
    fs.writeFileSync(path.join(project, '.claude', 'settings.json'), '[]');
    fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), '{"enabledPlugins":[]}');
    const { layers } = readClaudePluginSettingsChain({ home, projectRoot: project });
    for (const layer of layers) assert.deepStrictEqual([layer.present, layer.valid, typeof layer.error], [true, false, 'string']);
    assert.strictEqual(layers[2].error, 'enabledPlugins must be an object');
  });
});

test('a symlinked settings layer is followed and a broken one is unsafe', () => {
  withTree(({ root, home, project }) => {
    fs.writeFileSync(path.join(root, 'shared.json'), '{"enabledPlugins":{"a@m":true}}');
    fs.symlinkSync(path.join(root, 'shared.json'), path.join(home, '.claude', 'settings.json'));
    fs.symlinkSync(path.join(root, 'gone.json'), path.join(project, '.claude', 'settings.json'));
    const { layers } = readClaudePluginSettingsChain({ home, projectRoot: project });
    assert.deepStrictEqual(layers[0].enabledPlugins, { 'a@m': true });
    assert.deepStrictEqual([layers[1].valid, layers[1].unsafe, layers[1].error], [false, true, 'symlink target does not exist (broken link)']);
  });
});

test('maxBytes caps registry and settings: 1 MiB rejects a 2 MiB file the default accepts', () => {
  withTree(({ home, project }) => {
    const padding = 'x'.repeat(2 * 1024 * 1024);
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'a@m': true }, padding }));
    const small = readClaudePluginSettingsChain({ home, projectRoot: project, maxBytes: 1024 * 1024 });
    assert.strictEqual(small.layers[0].valid, false);
    assert.match(small.layers[0].error, /file exceeds 1048576 bytes/);
    const normal = readClaudePluginSettingsChain({ home, projectRoot: project });
    assert.strictEqual(normal.layers[0].valid, true);
  });
});

test('a symlinked installed_plugins.json is still refused', () => {
  withTree(({ root, home, project }) => {
    fs.writeFileSync(path.join(root, 'reg.json'), '{"plugins":{}}');
    fs.symlinkSync(path.join(root, 'reg.json'), path.join(home, '.claude', 'plugins', 'installed_plugins.json'));
    const { registry } = readClaudePluginSettingsChain({ home, projectRoot: project });
    assert.deepStrictEqual([registry.present, registry.unsafe, registry.valid, registry.error], [true, true, false, 'path is a symlink']);
  });
});

run('host-adapters');
