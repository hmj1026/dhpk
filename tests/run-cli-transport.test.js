'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { commandPath, roleContract: baseRoleContract, promptEvidence } = require('./_lib/cli-adapter-fixture');
const { ANSWER_LIMIT_MS, OUTER_LIMIT_MS, CHILD_LIFETIME_MS, runUntilKilled } = require('./_lib/run-until-killed');
const { pollUntil, processGone, killRecorded } = require('./_lib/poll-until');

const ROOT = path.join(__dirname, '..');
const RUNNER = path.join(ROOT, 'scripts', 'cli-dispatch', 'transport', 'run-cli-transport.py');
const SUCCESS = `#!/bin/sh
out=""; previous=""
for value in "$@"; do [ "$previous" = "--output-last-message" ] && out="$value"; previous="$value"; done
cat >/dev/null
printf 'ok\\n' > "$out"
printf 'approved' > allowed.txt
`;

function digest(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
const roleContract = (effectiveRole, authority, requestedRole = effectiveRole) => baseRoleContract(effectiveRole, authority, requestedRole, 'test.role-map');

function withRequest(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-transport-'));
  let binDir;
  try {
    const artifactRoot = path.join(root, '.dhpk', 'cli-receipts');
    fs.mkdirSync(artifactRoot, { recursive: true, mode: 0o700 }); fs.chmodSync(artifactRoot, 0o700);
    binDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-transport-bin-')));
    const provider = path.join(binDir, 'codex'); fs.writeFileSync(provider, SUCCESS, { mode: 0o755 });
    const promptFile = path.join(root, 'prompt.txt'); fs.writeFileSync(promptFile, 'safe prompt');
    const python = commandPath('python3');
    const bash = commandPath('bash');
    const runtimePath = [...new Set([binDir, path.dirname(python), path.dirname(bash)])].join(path.delimiter);
    const request = {
      schema: 'dhpk.cli.request.v1', provider: 'codex', transport: 'codex-exec',
      requested_role: 'codex-worker', effective_role: 'cli-worker', role_contract: roleContract('cli-worker', 'workspace-write', 'codex-worker'),
      mode: 'workspace-write', workdir: root, prompt_file: promptFile, prompt_evidence: promptEvidence(promptFile),
      artifact_root: artifactRoot, receipt_path: path.join(artifactRoot, 'receipt.json'), assigned_files: ['allowed.txt'],
      report_only: true, timeout_secs: ANSWER_LIMIT_MS / 1000, task_id: 'task-test', attempt_id: 'attempt-test', requested_model: null, requested_effort: null,
      stdin_mode: 'prompt', adapter_metadata: {}, runtime_path: runtimePath, runtime_source_path: runtimePath,
      runtime_executables: {
        codex: { path: provider, sha256: digest(provider) },
        python3: { path: python, sha256: digest(python) },
        bash: { path: bash, sha256: digest(bash) },
      },
      command: [provider, 'exec', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-c', 'approval_policy=never', '--cd', root, '--output-last-message', '{transport_output}', '-'],
    };
    fn({ root, artifactRoot, provider, request, writeProvider: (source) => { fs.writeFileSync(provider, source, { mode: 0o755 }); request.runtime_executables.codex.sha256 = digest(provider); } });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    if (binDir) fs.rmSync(binDir, { recursive: true, force: true });
  }
}

function writeRequest(root, request, { attested = true } = {}) {
  if (attested) {
    const fields = ['requested_role', 'effective_role', 'role_contract', 'mode', 'workdir', 'prompt_file', 'artifact_root', 'receipt_path', 'assigned_files', 'report_only', 'timeout_secs', 'task_id', 'attempt_id', 'transport', 'requested_model', 'requested_effort', 'prompt_evidence', 'failure_class'];
    const context = { schema: 'dhpk.cli.context.v1', provider: request.provider };
    for (const field of fields) context[field] = request[field];
    context.runtime_path = request.runtime_source_path;
    const raw = JSON.stringify(context); const contextPath = path.join(root, 'dispatch.json');
    fs.writeFileSync(contextPath, raw, { mode: 0o600 });
    request.attestation = { context_path: contextPath, context_sha256: crypto.createHash('sha256').update(raw).digest('hex') };
  }
  const requestPath = path.join(root, `request-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(requestPath, JSON.stringify(request), { mode: 0o600 });
  return requestPath;
}

function invoke(root, request, options) {
  const requestPath = writeRequest(root, request, options);
  return spawnSync(commandPath('python3'), [RUNNER, '--request', requestPath], { cwd: root, encoding: 'utf8', timeout: OUTER_LIMIT_MS });
}

function invokeWithRunnerPatch(root, request, patch) {
  const requestPath = writeRequest(root, request);
  const driver = path.join(root, 'patched-runner.py');
  fs.writeFileSync(driver, [
    'import importlib.util, sys',
    `runner = ${JSON.stringify(RUNNER)}`,
    `request_path = ${JSON.stringify(requestPath)}`,
    'spec = importlib.util.spec_from_file_location("cli_transport_test_runner", runner)',
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    patch,
    'sys.argv = [runner, "--request", request_path]',
    'sys.exit(module.main())',
  ].join('\n'), { mode: 0o600 });
  return spawnSync(commandPath('python3'), [driver], { cwd: root, encoding: 'utf8', timeout: OUTER_LIMIT_MS });
}

// --consume-request unlinks only the inode it opened (#1323 review LOW-1).
function consumeDriver(root, requestPath, patch) {
  const driver = path.join(root, 'consume-runner.py');
  fs.writeFileSync(driver, [
    'import errno, importlib.util, os, sys',
    `runner = ${JSON.stringify(RUNNER)}`,
    `request_path = ${JSON.stringify(requestPath)}`,
    'spec = importlib.util.spec_from_file_location("cli_transport_test_runner", runner)',
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    patch,
    'sys.argv = [runner, "--request", request_path, "--consume-request"]',
    'sys.exit(module.main())',
  ].join('\n'), { mode: 0o600 });
  return spawnSync(commandPath('python3'), [driver], { cwd: root, encoding: 'utf8', timeout: OUTER_LIMIT_MS });
}

test('--consume-request removes a rejected request that is the inode it opened', () => {
  withRequest(({ root }) => {
    const requestPath = path.join(root, 'bad-request.json');
    fs.writeFileSync(requestPath, '{ not json', { mode: 0o600 });
    const result = consumeDriver(root, requestPath, '');
    assert.strictEqual(result.status, 64, result.stderr);
    assert.ok(!fs.existsSync(requestPath), 'a rejected request must not linger');
  });
});

test('--consume-request leaves a file swapped in at the request path alone', () => {
  withRequest(({ root }) => {
    const requestPath = path.join(root, 'swap-request.json');
    fs.writeFileSync(requestPath, '{ not json', { mode: 0o600 });
    const intruder = path.join(root, 'intruder.json');
    fs.writeFileSync(intruder, 'other data', { mode: 0o600 });
    const patch = [
      'original = module.read_private_request',
      'def swapping(path, *rest):',
      '    try:',
      '        return original(path, *rest)',
      '    finally:',
      '        os.rename(' + JSON.stringify(intruder) + ', path)',
      'module.read_private_request = swapping',
    ].join('\n');
    const result = consumeDriver(root, requestPath, patch);
    assert.strictEqual(result.status, 64, result.stderr);
    assert.strictEqual(fs.readFileSync(requestPath, 'utf8'), 'other data', 'the swapped-in file must survive');
  });
});

test('--consume-request neither follows nor removes a symlink at the request path', () => {
  withRequest(({ root }) => {
    const target = path.join(root, 'precious.json');
    fs.writeFileSync(target, '{}', { mode: 0o600 });
    const requestPath = path.join(root, 'link-request.json');
    fs.symlinkSync(target, requestPath);
    const result = consumeDriver(root, requestPath, '');
    assert.strictEqual(result.status, 64, result.stderr);
    assert.ok(fs.lstatSync(requestPath).isSymbolicLink(), 'the symlink must be left in place');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '{}');
  });
});

test('--consume-request reports an unlink failure on stderr without changing the exit code', () => {
  withRequest(({ root }) => {
    const requestPath = path.join(root, 'stuck-request.json');
    fs.writeFileSync(requestPath, '{ not json', { mode: 0o600 });
    const patch = 'def refuse(path, *a, **k):\n    raise OSError(errno.EACCES, "denied", path)\nos.unlink = refuse';
    const result = consumeDriver(root, requestPath, patch);
    assert.strictEqual(result.status, 64, result.stderr);
    assert.ok(result.stderr.includes(requestPath), result.stderr);
    assert.match(result.stderr, /could not remove request file.*errno 13/);
  });
});

test('read-only role cannot be widened and blocks before provider launch', () => {
  withRequest(({ root, request }) => {
    request.requested_role = request.effective_role = 'cli-reasoner';
    request.role_contract = roleContract('cli-reasoner', 'read-only');
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(!fs.existsSync(path.join(root, 'allowed.txt')));
  });
});

test('a Codex request labelled agy-worker blocks before provider launch', () => {
  withRequest(({ root, request }) => {
    request.requested_role = request.effective_role = 'agy-worker';
    request.role_contract = roleContract('agy-worker', 'workspace-write');
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(!fs.existsSync(path.join(root, 'allowed.txt')));
  });
});

test('an unknown provider, or the transport of another one, is refused and never handled as AGY', () => {
  for (const [change, reason] of [
    [{ provider: 'other' }, /provider is invalid/],
    [{ provider: ['agy'] }, /provider is invalid/],
    [{ provider: 'constructor' }, /provider is invalid/],
    [{ transport: 'other-print' }, /transport is invalid/],
    [{ transport: 'agy-print' }, /transport does not match provider/],
  ]) {
    withRequest(({ root, request }) => {
      const result = invoke(root, Object.assign(request, change));
      assert.strictEqual(result.status, 65, result.stderr);
      assert.match(result.stderr, reason);
      assert.ok(!fs.existsSync(path.join(root, 'allowed.txt')));
    });
  }
});

// Calls require_enforced_sandbox with patched temporary roots, Grok home and system.
function sandboxVerdicts(cases) {
  const program = [
    'import json, runpy, sys',
    'module = runpy.run_path(sys.argv[1])',
    'check = module["require_enforced_sandbox"]',
    'def verdict(case):',
    '    check.__globals__["grok_writable_roots"] = lambda: case["roots"]',
    '    sys.platform = case.get("platform", "linux")',
    '    try:',
    '        check({"provider": case.get("provider", "grok"), "mode": case.get("mode", "read-only")}, case["workdir"])',
    '    except module["Blocked"] as error:',
    '        return str(error)',
    '    return "OK"',
    'print(json.dumps([verdict(case) for case in json.load(sys.stdin)]))',
  ].join('\n');
  const result = spawnSync(commandPath('python3'), ['-I', '-c', program, RUNNER], { input: JSON.stringify(cases), encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('a read-only Grok run is refused at, below or above a directory that its sandbox lets it write', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-grok-roots-')));
  try {
    const [writable, project] = ['writable', 'project'].map((name) => path.join(base, name));
    fs.mkdirSync(path.join(writable, 'inner'), { recursive: true });
    fs.mkdirSync(project);
    fs.symlinkSync(path.join(writable, 'inner'), path.join(base, 'link'));
    const roots = [writable, path.join(base, 'absent')];
    const apart = /apart from the temporary directories/;
    const cases = [
      [{ workdir: project }, /^OK$/],
      [{ workdir: writable }, apart],
      [{ workdir: path.join(writable, 'inner') }, apart],
      [{ workdir: path.join(base, 'link') }, apart],
      [{ workdir: base }, apart],
      [{ workdir: writable, mode: 'workspace-write' }, /^OK$/],
      [{ workdir: writable, provider: 'codex' }, /^OK$/],
      [{ workdir: project, platform: 'win32' }, /no sandbox profile on this system/],
      [{ workdir: project, platform: 'cygwin', mode: 'workspace-write' }, /no sandbox profile on this system/],
    ];
    const verdicts = sandboxVerdicts(cases.map(([entry]) => ({ roots, ...entry })));
    cases.forEach(([entry, expected], index) => assert.match(verdicts[index], expected, JSON.stringify(entry)));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// The verdict of role_validation alone for each request: "OK" or the reason.
function roleVerdicts(requests) {
  const program = [
    'import json, runpy, sys',
    'module = runpy.run_path(sys.argv[1])',
    'def verdict(request):',
    '    try:',
    '        module["role_validation"](request)',
    '    except module["Blocked"] as error:',
    '        return str(error)',
    '    return "OK"',
    'print(json.dumps([verdict(request) for request in json.load(sys.stdin)]))',
  ].join('\n');
  const result = spawnSync(commandPath('python3'), ['-I', '-c', program, RUNNER], { input: JSON.stringify(requests), encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const roleRequest = (provider, requested, effective, mode = 'workspace-write') => ({
  provider, mode, requested_role: requested, effective_role: effective,
  role_contract: roleContract(effective, mode, requested),
});

test('cli-worker is accepted for each CLI and an alias for its own CLI only', () => {
  const cases = [
    ['codex', 'cli-worker', 'cli-worker', /^OK$/],
    ['agy', 'cli-worker', 'cli-worker', /^OK$/],
    ['codex', 'codex-worker', 'cli-worker', /^OK$/],
    ['agy', 'agy-worker', 'cli-worker', /^OK$/],
    ['agy', 'codex-worker', 'cli-worker', /not bound to provider/],
    ['codex', 'agy-worker', 'cli-worker', /not bound to provider/],
    ['codex', 'codex-worker', 'codex-worker', /canonicalized/],
    ['agy', 'agy-worker', 'agy-worker', /canonicalized/],
    ['codex', 'cli-worker', 'codex-worker', /canonicalized/],
    ['claude', 'cli-worker', 'cli-worker', /not bound to provider/],
    ['codex', 'worker', 'worker', /role is unknown/],
    ['codex', 'constructor', 'constructor', /role is unknown/],
  ];
  const verdicts = roleVerdicts(cases.map(([provider, requested, effective]) => roleRequest(provider, requested, effective)));
  cases.forEach(([provider, requested, effective, expected], index) => {
    assert.match(verdicts[index], expected, `${provider} ${requested} ${effective}`);
  });
});

test('the read-only CLI roles and their aliases are accepted for codex, read-only, only', () => {
  const cases = [];
  for (const [role, alias] of [['cli-reasoner', 'codex-reasoner'], ['cli-reviewer', 'codex-reviewer']]) {
    for (const requested of [role, alias]) {
      cases.push(['codex', requested, role, 'read-only', /^OK$/]);
      cases.push(['agy', requested, role, 'read-only', /not bound to provider/]);
      cases.push(['codex', requested, role, 'workspace-write', /contradicts mode/]);
    }
    cases.push(['codex', alias, alias, 'read-only', /canonicalized/]);
    cases.push(['codex', role, alias, 'read-only', /canonicalized/]);
  }
  const verdicts = roleVerdicts(cases.map(([provider, requested, effective, mode]) => roleRequest(provider, requested, effective, mode)));
  cases.forEach(([provider, requested, effective, mode, expected], index) => {
    assert.match(verdicts[index], expected, `${provider} ${requested} ${effective} ${mode}`);
  });
});

test('a cli-worker request launches the provider', () => {
  withRequest(({ root, request }) => {
    request.requested_role = 'cli-worker';
    request.role_contract = roleContract('cli-worker', 'workspace-write');
    const result = invoke(root, request);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(fs.existsSync(path.join(root, 'allowed.txt')));
  });
});

test('retired aliases fail closed before provider execution', () => {
  withRequest(({ root, request }) => {
    for (const [requestedRole, effectiveRole, mode] of [
      ['codex-fast-worker', 'codex-worker', 'workspace-write'],
      ['codex-deep-reasoner', 'codex-reasoner', 'read-only'],
    ]) {
      request.requested_role = requestedRole;
      request.effective_role = effectiveRole;
      request.role_contract = roleContract(effectiveRole, mode, requestedRole);
      request.mode = mode;
      request.command = request.command.map((value) => value === 'workspace-write' || value === 'read-only' ? mode : value);
      const result = invoke(root, request);
      assert.strictEqual(result.status, 65, `${requestedRole}: ${result.stderr}`);
      assert.ok(result.stderr.includes(effectiveRole));
      assert.ok(result.stderr.includes('0.66.1'));
      assert.ok(!fs.existsSync(path.join(root, 'allowed.txt')));
    }
  });
});

test('the retired standalone bridge role cannot launch through the contained transport', () => {
  withRequest(({ root, request }) => {
    request.requested_role = 'codex-bridge';
    request.role_contract = roleContract('codex-worker', 'workspace-write', 'codex-bridge');
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(!fs.existsSync(path.join(root, 'allowed.txt')));
  });
});

test('legacy aliases with a non-canonical or contradictory effective role remain BLOCKED', () => {
  withRequest(({ root, request }) => {
    request.requested_role = 'codex-fast-worker';
    request.effective_role = 'codex-fast-worker';
    request.role_contract = roleContract('codex-fast-worker', 'workspace-write');
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(!fs.existsSync(path.join(root, 'allowed.txt')));
  });
});

test('effective role labels cannot widen an already-attested request', () => {
  withRequest(({ root, request }) => {
    request.requested_role = 'codex-reasoner';
    request.effective_role = 'codex-worker';
    request.role_contract = roleContract('codex-worker', 'read-only', 'codex-reasoner');
    request.mode = 'read-only';
    request.command = request.command.map((value) => value === 'workspace-write' ? 'read-only' : value);
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(!fs.existsSync(path.join(root, 'allowed.txt')));
  });
});

test('a pre-existing immutable receipt blocks before provider launch', () => {
  withRequest(({ root, request }) => {
    const existing = '{"prior":"receipt"}\n';
    fs.writeFileSync(request.receipt_path, existing, { mode: 0o600 });
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    assert.strictEqual(fs.readFileSync(request.receipt_path, 'utf8'), existing);
    assert.ok(!fs.existsSync(path.join(root, 'allowed.txt')));
  });
});

test('a provider-created receipt collision is replaced by the terminal BLOCKED receipt', () => {
  withRequest(({ root, request, writeProvider }) => {
    writeProvider(SUCCESS.replace(
      "printf 'approved' > allowed.txt",
      "printf '{\"forged\":true}\\n' > .dhpk/cli-receipts/receipt.json; printf 'approved' > allowed.txt",
    ));
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    const receipt = JSON.parse(fs.readFileSync(request.receipt_path, 'utf8'));
    assert.strictEqual(receipt.schema, 'dhpk.cli.receipt.v1');
    assert.strictEqual(receipt.status, 'BLOCKED');
    assert.strictEqual(receipt.exit_code, 65);
    assert.ok(!Object.hasOwn(receipt, 'forged'));
    assert.strictEqual(fs.statSync(request.receipt_path).mode & 0o777, 0o600);
  });
});

test('direct runner input without attested context is BLOCKED before launch', () => {
  withRequest(({ root, request }) => {
    const result = invoke(root, request, { attested: false });
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(!fs.existsSync(path.join(root, 'allowed.txt')));
  });
});

test('validation retains physical directory descriptors across path substitution', () => {
  withRequest(({ root, request }) => {
    const movedRoot = root + '.descriptor-test-moved';
    try {
      const result = invokeWithRunnerPatch(root, request, [
        'import json, os',
        'request = module.read_private_request(request_path)',
        'expected_workdir = os.stat(request["workdir"]).st_ino',
        'expected_artifact_root = os.stat(request["artifact_root"]).st_ino',
        'original = module.provider_command_validation',
        'def replace_paths_after_validation(request, workdir, executable):',
        '    original(request, workdir, executable)',
        '    moved_root = workdir + ".descriptor-test-moved"',
        '    os.rename(workdir, moved_root)',
        '    os.mkdir(workdir, 0o700)',
        '    os.makedirs(request["artifact_root"], mode=0o700)',
        'module.provider_command_validation = replace_paths_after_validation',
        'validated = module.validate(request)',
        'workdir_fd, artifact_fd = validated[-2:]',
        'print(json.dumps({',
        '    "workdir_descriptor_matches_original": os.fstat(workdir_fd).st_ino == expected_workdir,',
        '    "artifact_descriptor_matches_original": os.fstat(artifact_fd).st_ino == expected_artifact_root,',
        '    "both_paths_now_name_replacements": os.stat(validated[0]).st_ino != expected_workdir and os.stat(validated[1]).st_ino != expected_artifact_root,',
        '}))',
        'os.close(workdir_fd)',
        'os.close(artifact_fd)',
        'raise SystemExit(0)',
      ].join('\n'));
      assert.strictEqual(result.status, 0, result.stderr);
      assert.deepStrictEqual(JSON.parse(result.stdout), {
        workdir_descriptor_matches_original: true,
        artifact_descriptor_matches_original: true,
        both_paths_now_name_replacements: true,
      });
    } finally {
      fs.rmSync(movedRoot, { recursive: true, force: true });
    }
  });
});

test('out-of-scope writes fail closed', () => {
  withRequest(({ root, request, writeProvider }) => {
    writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt", "printf no > unapproved.txt"));
    const failed = invoke(root, request);
    assert.strictEqual(failed.status, 1, failed.stderr);
    const receipt = JSON.parse(fs.readFileSync(request.receipt_path, 'utf8'));
    assert.strictEqual(receipt.status, 'FAILED');
    assert.deepStrictEqual(receipt.out_of_scope_paths, ['unapproved.txt']);
  });
});

test('links that exist before the run and stay unchanged do not block it', () => {
  withRequest(({ root, request }) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-transport-linked-'));
    try {
      fs.symlinkSync(outside, path.join(root, 'outside-link'));
      fs.symlinkSync(path.join(root, 'missing'), path.join(root, 'dangling-link'));
      fs.symlinkSync('circular-link', path.join(root, 'circular-link'));
      fs.writeFileSync(path.join(root, 'linked-source.txt'), 'immutable source');
      fs.linkSync(path.join(root, 'linked-source.txt'), path.join(root, 'linked-alias.txt'));
      const result = invoke(root, request);
      assert.strictEqual(result.status, 0, result.stderr);
      const receipt = JSON.parse(fs.readFileSync(request.receipt_path, 'utf8'));
      assert.strictEqual(receipt.status, 'SUCCEEDED');
      assert.deepStrictEqual(receipt.out_of_scope_paths, []);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

test('a link that the run adds or changes is out of scope, also at an assigned name', () => {
  for (const [label, script, expected] of [
    ['new symlink', 'ln -s source.txt new-link', ['new-link']],
    ['changed symlink target', 'rm existing-link; ln -s other.txt existing-link', ['existing-link']],
    ['new hard link', 'ln source.txt alias.txt', ['alias.txt', 'source.txt']],
    ['assigned file replaced by a symlink', 'rm allowed.txt; ln -s source.txt allowed.txt', ['allowed.txt']],
    ['assigned file replaced by a hard link', 'rm allowed.txt; ln source.txt allowed.txt', ['allowed.txt', 'source.txt']],
  ]) {
    withRequest(({ root, request, writeProvider }) => {
      for (const name of ['source.txt', 'other.txt', 'allowed.txt']) fs.writeFileSync(path.join(root, name), name);
      fs.symlinkSync('source.txt', path.join(root, 'existing-link'));
      writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt", script));
      const result = invoke(root, request);
      assert.strictEqual(result.status, 1, `${label}: ${result.stderr}`);
      const receipt = JSON.parse(fs.readFileSync(request.receipt_path, 'utf8'));
      assert.strictEqual(receipt.status, 'FAILED', label);
      assert.deepStrictEqual(receipt.out_of_scope_paths, expected, label);
    });
  }
});

test('an assigned regular file that the run replaces stays in scope', () => {
  withRequest(({ root, request, writeProvider }) => {
    request.assigned_files = ['allowed.txt', 'new-dir/new.txt'];
    fs.writeFileSync(path.join(root, 'allowed.txt'), 'before');
    writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt",
      'printf approved > allowed.tmp; mv allowed.tmp allowed.txt; mkdir new-dir; printf new > new-dir/new.txt'));
    const result = invoke(root, request);
    const receipt = JSON.parse(fs.readFileSync(request.receipt_path, 'utf8'));
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(receipt.out_of_scope_paths, []);
  });
});

// Runs `script` in place of the provider's write and returns the receipt.
function runWithAssigned(assigned, script, arrange = () => {}) {
  let outcome;
  withRequest(({ root, request, writeProvider }) => {
    request.assigned_files = [assigned];
    arrange(root);
    writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt", script));
    const result = invoke(root, request);
    outcome = { result, receipt: JSON.parse(fs.readFileSync(request.receipt_path, 'utf8')) };
  });
  return outcome;
}

test('a new directory that leads to an assigned file is in scope', () => {
  for (const [label, script] of [
    ['file created', 'mkdir -p new/deep; printf new > new/deep/file.txt'],
    ['only the directory created', 'mkdir -p new/deep'],
  ]) {
    const { result, receipt } = runWithAssigned('new/deep/file.txt', script);
    assert.strictEqual(result.status, 0, `${label}: ${result.stderr}`);
    assert.strictEqual(receipt.status, 'SUCCEEDED', label);
    assert.deepStrictEqual(receipt.out_of_scope_paths, [], label);
  }
});

test('other entries around the new directories of an assigned file stay out of scope', () => {
  for (const [label, script, expected] of [
    ['second file', 'mkdir -p new/deep; printf new > new/deep/file.txt; printf no > new/other.txt', ['new/other.txt']],
    ['directory without an assigned file', 'mkdir -p new/deep new/empty; printf new > new/deep/file.txt', ['new/empty']],
    ['parent created as a symlink', 'ln -s bin new', ['new']],
    ['parent created as a file', 'printf no > new', ['new']],  ]) {
    const { result, receipt } = runWithAssigned('new/deep/file.txt', script);
    assert.strictEqual(result.status, 1, `${label}: ${result.stderr}`);
    assert.strictEqual(receipt.status, 'FAILED', label);
    assert.deepStrictEqual(receipt.out_of_scope_paths, expected, label);
  }
});

test('an existing parent of an assigned file that is removed or replaced stays out of scope', () => {
  for (const [label, script] of [
    ['removed', 'rmdir new'],
    ['replaced by a file', 'rmdir new; printf no > new'],
    ['replaced by a symlink', 'rmdir new; ln -s bin new'],
    ['replaced by another directory', 'mkdir fresh; rmdir new; mv fresh new'],
  ]) {
    const { result, receipt } = runWithAssigned('new/file.txt', script, (root) => fs.mkdirSync(path.join(root, 'new')));
    assert.strictEqual(result.status, 1, `${label}: ${result.stderr}`);
    assert.deepStrictEqual(receipt.out_of_scope_paths, ['new'], label);
  }
});

test('an assigned name in a non-normal form allows no new directory', () => {
  for (const [assigned, script, expected] of [
    ['./new/a.txt', 'mkdir new; printf new > new/a.txt', ['new', 'new/a.txt']],
    ['new/', 'mkdir new', ['new']],
  ]) {
    const { result, receipt } = runWithAssigned(assigned, script);
    assert.strictEqual(result.status, 1, `${assigned}: ${result.stderr}`);
    assert.deepStrictEqual(receipt.out_of_scope_paths, expected, assigned);
  }
});

test('an assigned file that is reached through a link blocks before provider launch', () => {
  for (const [label, assigned, arrange] of [
    ['symlink', 'allowed.txt', (root) => fs.symlinkSync('source.txt', path.join(root, 'allowed.txt'))],
    ['second hard link', 'allowed.txt', (root) => fs.linkSync(path.join(root, 'source.txt'), path.join(root, 'allowed.txt'))],
    ['symlinked directory', 'linked-dir/new.txt', (root) => {
      fs.mkdirSync(path.join(root, 'real-dir'));
      fs.symlinkSync('real-dir', path.join(root, 'linked-dir'));
    }],
  ]) {
    withRequest(({ root, request, writeProvider }) => {
      request.assigned_files = [assigned];
      fs.writeFileSync(path.join(root, 'source.txt'), 'immutable source');
      arrange(root);
      writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt", 'printf launched > launched.txt'));
      const result = invoke(root, request);
      assert.strictEqual(result.status, 65, `${label}: ${result.stderr}`);
      assert.ok(result.stderr.includes(assigned), `${label}: ${result.stderr}`);
      assert.ok(!fs.existsSync(path.join(root, 'launched.txt')), label);
    });
  }
});

test('an assigned name with a NUL character blocks before provider launch', () => {
  withRequest(({ root, request }) => {
    request.assigned_files = ['a\0b'];
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(/assigned_files must be bounded/.test(result.stderr), result.stderr);
    assert.ok(!fs.existsSync(path.join(root, 'allowed.txt')));
  });
});

test('the runner rejects adapter argv injection before provider execution', () => {
  withRequest(({ root, request }) => {
    request.command.splice(1, 0, '--ephemeral');
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(/argv|command/i.test(result.stderr), result.stderr);
    assert.ok(!fs.existsSync(path.join(root, 'allowed.txt')));
  });
});

test('a group-writable provider executable blocks before provider launch', () => {
  withRequest(({ root, provider, request }) => {
    fs.chmodSync(provider, 0o775);
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(!fs.existsSync(path.join(root, 'allowed.txt')));
  });
});

const LAUNCH_MARKER = '#!/bin/sh\ncat >/dev/null\nprintf launched > launched.txt\n';

test('testTransport_RuntimeDirectoryInsideWorkdir_BlockedBeforeProviderStart', () => {
  withRequest(({ root, request }) => {
    const insideBin = path.join(root, 'bin'); fs.mkdirSync(insideBin);
    const provider = path.join(insideBin, 'codex'); fs.writeFileSync(provider, LAUNCH_MARKER, { mode: 0o755 });
    const runtimePath = [...new Set([insideBin, path.dirname(commandPath('python3')), path.dirname(commandPath('bash'))])].join(path.delimiter);
    request.runtime_path = runtimePath;
    request.runtime_source_path = runtimePath;
    request.runtime_executables.codex = { path: provider, sha256: digest(provider) };
    request.command[0] = provider;
    const result = invoke(root, request);
    assert.ok(!fs.existsSync(path.join(root, 'launched.txt')), 'the provider inside the work directory must not start');
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(/inside the work directory/.test(result.stdout + result.stderr), result.stderr);
  });
});

test('testTransport_RuntimeExecutableLinkedThroughWorkdir_Blocked', () => {
  withRequest(({ root, provider, request }) => {
    const target = path.join(path.dirname(provider), 'codex-target');
    fs.writeFileSync(target, LAUNCH_MARKER, { mode: 0o755 });
    const hop = path.join(root, 'hop');
    fs.symlinkSync(target, hop);
    fs.rmSync(provider);
    fs.symlinkSync(hop, provider);
    request.runtime_executables.codex = { path: target, sha256: digest(target) };
    request.command[0] = target;
    const result = invoke(root, request);
    assert.ok(!fs.existsSync(path.join(root, 'launched.txt')), 'a provider linked through the work directory must not start');
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(/inside the work directory/.test(result.stdout + result.stderr), result.stderr);
  });
});

test('testTransport_RuntimeExecutableThroughWorkdirDirectoryLink_Blocked', () => {
  withRequest(({ root, provider, request }) => {
    const targets = fs.realpathSync(path.dirname(provider));
    const target = path.join(targets, 'codex-target');
    fs.writeFileSync(target, LAUNCH_MARKER, { mode: 0o755 });
    // The middle directory of the chain is a link that the work directory holds.
    fs.symlinkSync(targets, path.join(root, 'dirhop'));
    fs.rmSync(provider);
    fs.symlinkSync(path.join(root, 'dirhop', 'codex-target'), provider);
    request.runtime_executables.codex = { path: target, sha256: digest(target) };
    request.command[0] = target;
    const result = invoke(root, request);
    assert.ok(!fs.existsSync(path.join(root, 'launched.txt')), 'a provider linked through the work directory must not start');
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(/inside the work directory/.test(result.stdout + result.stderr), result.stderr);
  });
});

// Both Python runtime checks, for one work directory and provider directory.
function runtimeChecks(workdir, providerDir) {
  const runtimePath = [...new Set([providerDir, path.dirname(commandPath('python3')), path.dirname(commandPath('bash'))])]
    .join(path.delimiter);
  const script = [
    'import importlib.util, json, os, sys',
    'context = {"runtime_path": sys.argv[1], "workdir": sys.argv[2], "provider": "codex"}',
    'results = []',
    'for name, call in (("prepare-cli-request.py", lambda m: m.runtime_plan(context, "codex")),',
    '                   ("run-cli-transport.py", lambda m: m.attested_runtime_plan(context))):',
    '    spec = importlib.util.spec_from_file_location(name[:-3].replace("-", "_"), os.path.join(sys.argv[3], name))',
    '    module = importlib.util.module_from_spec(spec)',
    '    spec.loader.exec_module(module)',
    '    try:',
    '        call(module)',
    '        results.append("accepted")',
    '    except module.Blocked as error:',
    '        results.append(str(error))',
    'print(json.dumps(results))',
  ].join('\n');
  const result = spawnSync(commandPath('python3'), ['-I', '-B', '-c', script, runtimePath, workdir, path.dirname(RUNNER)],
    { encoding: 'utf8', timeout: OUTER_LIMIT_MS });
  assert.strictEqual(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('testRuntimePlan_RepositoryAroundWorkdir_DirectoryAndLinkStepBlocked', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-boundary-')));
  try {
    const repository = path.join(base, 'repo');
    const make = (...parts) => { const dir = path.join(...parts); fs.mkdirSync(dir, { recursive: true }); return dir; };
    make(repository, '.git');
    const workdir = make(repository, 'sub');
    const inside = make(repository, 'bin');
    const outside = make(base, 'outside');
    const linked = make(base, 'linked');
    for (const dir of [inside, outside]) fs.writeFileSync(path.join(dir, 'codex'), SUCCESS, { mode: 0o755 });
    fs.symlinkSync(path.join(outside, 'codex'), path.join(repository, 'hop'));
    fs.symlinkSync(path.join(repository, 'hop'), path.join(linked, 'codex'));
    for (const directory of [inside, linked]) {
      for (const result of runtimeChecks(workdir, directory)) assert.match(result, /inside the work directory/);
    }
    assert.deepStrictEqual(runtimeChecks(workdir, outside), ['accepted', 'accepted']);
    const plain = make(base, 'plain', 'sub');
    assert.deepStrictEqual(runtimeChecks(plain, outside), ['accepted', 'accepted']);
    assert.deepStrictEqual(runtimeChecks(plain, inside), ['accepted', 'accepted']);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

const SHIM_TEXT = 'codex on PATH is a shim of a version manager (Volta, mise or asdf), so it was not run; '
  + 'put the directory of the real codex on PATH before the shims';
const ASDF_SHIM = '#!/bin/sh\n# asdf-plugin: codex 1\n: > launched.txt\nexec asdf exec "codex" "$@"\n';

test('testRuntimePlan_ProviderIsVersionManagerShim_BlockedAndPythonShimAccepted', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-shim-')));
  try {
    const make = (name) => { const dir = path.join(base, name); fs.mkdirSync(dir); fs.chmodSync(dir, 0o755); return dir; };
    const file = (dir, name, body) => { fs.writeFileSync(path.join(dir, name), body); fs.chmodSync(path.join(dir, name), 0o755); };
    const workdir = make('work');
    const asdf = make('asdf');
    file(asdf, 'codex', ASDF_SHIM);
    const mise = make('mise');
    file(mise, 'mise', LAUNCH_MARKER);
    fs.symlinkSync('mise', path.join(mise, 'codex'));
    const versioned = make('versioned');
    file(versioned, 'mise-2026.12.19', LAUNCH_MARKER);
    fs.symlinkSync('mise-2026.12.19', path.join(versioned, 'codex'));
    for (const directory of [asdf, mise, versioned]) {
      assert.deepStrictEqual(runtimeChecks(workdir, directory), [SHIM_TEXT, SHIM_TEXT], directory);
    }
    // A real CLI is accepted, also with `python3` through a link to mise.
    const real = make('real');
    file(real, 'codex', SUCCESS);
    file(real, 'mise', LAUNCH_MARKER);
    fs.symlinkSync('mise', path.join(real, 'python3'));
    assert.deepStrictEqual(runtimeChecks(workdir, real), ['accepted', 'accepted']);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('testTransport_ProviderIsVersionManagerShim_BlockedAndNothingStarted', () => {
  for (const install of [
    ({ writeProvider }) => writeProvider(ASDF_SHIM),
    ({ provider, request }) => {
      const target = path.join(path.dirname(provider), 'mise');
      fs.writeFileSync(target, LAUNCH_MARKER, { mode: 0o755 });
      fs.rmSync(provider);
      fs.symlinkSync('mise', provider);
      request.runtime_executables.codex = { path: target, sha256: digest(target) };
      request.command[0] = target;
    },
  ]) {
    withRequest((setup) => {
      install(setup);
      const result = invoke(setup.root, setup.request);
      assert.ok(!fs.existsSync(path.join(setup.root, 'launched.txt')), 'a shim must not start');
      assert.strictEqual(result.status, 65, result.stderr);
      assert.ok((result.stdout + result.stderr).includes('codex on PATH is a shim of a version manager'), result.stderr);
    });
  }
});

test('a post-validation runtime drift writes a complete BLOCKED receipt', () => {
  withRequest(({ root, provider, request }) => {
    const replacement = '#!/bin/sh\nexit 0\n';
    const result = invokeWithRunnerPatch(root, request, [
      'original = module.private_temporary_directory',
      'def drift_runtime(parent_fd):',
      `    open(${JSON.stringify(provider)}, 'w').write(${JSON.stringify(replacement)})`,
      `    __import__('os').chmod(${JSON.stringify(provider)}, 0o755)`,
      '    return original(parent_fd)',
      'module.private_temporary_directory = drift_runtime',
    ].join('\n'));
    assert.strictEqual(result.status, 65, result.stderr);
    const receipt = JSON.parse(fs.readFileSync(request.receipt_path, 'utf8'));
    assert.strictEqual(receipt.status, 'BLOCKED');
    assert.deepStrictEqual(receipt.role_contract, request.role_contract);
    assert.strictEqual(receipt.timeout_secs, request.timeout_secs);
    assert.strictEqual(receipt.enforced_timeout, false);
    assert.strictEqual(receipt.verified_timeout, false);
    assert.strictEqual(receipt.exit_code, 65);
  });
});

test('workdir remount after its check blocks publication through the pinned artifact descriptor', () => {
  withRequest(({ root, request }) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-transport-remount-'));
    try {
      const moved = path.join(outside, 'moved-workdir');
      const result = invokeWithRunnerPatch(root, request, [
        'import os',
        'original = module.assert_pinned_workdir',
        'def remount(path, descriptor):',
        '    original(path, descriptor)',
        `    os.rename(${JSON.stringify(root)}, ${JSON.stringify(moved)})`,
        `    os.mkdir(${JSON.stringify(root)})`,
        `    os.rename(${JSON.stringify(path.join(moved, '.dhpk'))}, ${JSON.stringify(path.join(root, '.dhpk'))})`,
        'module.assert_pinned_workdir = remount',
      ].join('\n'));
      assert.strictEqual(result.status, 65, result.stderr);
      assert.ok(!fs.existsSync(request.receipt_path));
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

test('reserved transport placeholders are rejected in attested model values before launch', () => {
  withRequest(({ root, request }) => {
    request.requested_model = 'model-{prompt}';
    request.command.splice(request.command.indexOf('--output-last-message'), 0, '-m', request.requested_model);
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(!fs.existsSync(path.join(root, 'allowed.txt')));
  });
});

test('artifact-root replacement blocks and never publishes to the replacement path', () => {
  withRequest(({ root, request, writeProvider }) => {
    writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt", "mv .dhpk .dhpk-moved; mkdir -p .dhpk/cli-receipts; chmod 700 .dhpk .dhpk/cli-receipts; printf 'approved' > allowed.txt"));
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(!fs.existsSync(request.receipt_path));
    const pinnedReceipt = path.join(root, '.dhpk-moved', 'cli-receipts', 'receipt.json');
    assert.ok(!fs.existsSync(pinnedReceipt));
  });
});

test('artifact-root ancestor symlink replacement blocks every receipt publication path', () => {
  withRequest(({ root, request, writeProvider }) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-transport-outside-'));
    try {
      const movedRoot = path.join(outside, 'moved-dhpk');
      writeProvider(SUCCESS.replace(
        "printf 'approved' > allowed.txt",
        `mv .dhpk ${JSON.stringify(movedRoot)}; ln -s ${JSON.stringify(movedRoot)} .dhpk; printf 'approved' > allowed.txt`,
      ));
      const result = invoke(root, request);
      assert.strictEqual(result.status, 65, result.stderr);
      assert.ok(!fs.existsSync(request.receipt_path));
      assert.ok(!fs.existsSync(path.join(movedRoot, 'cli-receipts', 'receipt.json')));
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

test('a post-launch artifact-root permission downgrade blocks receipt publication', () => {
  withRequest(({ root, request, writeProvider }) => {
    writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt", "chmod 777 .dhpk/cli-receipts; printf 'approved' > allowed.txt"));
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(/artifact_root.*private|artifact_root changed/i.test(result.stderr), result.stderr);
  });
});

test('structured credential metadata and role-contract extras never reach a receipt', () => {
  withRequest(({ root, request }) => {
    request.adapter_metadata = { authorization: 'Bearer structured-secret', client_secret: 'client-secret-value' };
    request.role_contract.credential = 'role-contract-secret';
    const result = invoke(root, request);
    assert.strictEqual(result.status, 65, result.stderr);
    assert.ok(!fs.existsSync(request.receipt_path));
  });
  withRequest(({ root, request }) => {
    request.adapter_metadata = { authorization: 'Bearer structured-secret', client_secret: 'client-secret-value' };
    const result = invoke(root, request);
    assert.strictEqual(result.status, 0, result.stderr);
    const serialized = fs.readFileSync(request.receipt_path, 'utf8');
    assert.ok(!serialized.includes('structured-secret'), serialized);
    assert.ok(!serialized.includes('client-secret-value'), serialized);
  });
});

test('receipt is 0600, immutable, and embeds its follow-up record atomically', () => {
  withRequest(({ root, request }) => {
    const result = invoke(root, request);
    assert.strictEqual(result.status, 0, result.stderr);
    const receipt = JSON.parse(fs.readFileSync(request.receipt_path, 'utf8'));
    assert.strictEqual(receipt.status, 'SUCCEEDED');
    assert.strictEqual(fs.statSync(request.receipt_path).mode & 0o777, 0o600);
    assert.ok(receipt.follow_up && receipt.follow_up.record && receipt.follow_up.sha256);
    const repeat = invoke(root, request);
    assert.strictEqual(repeat.status, 65, repeat.stderr);
  });
});

test('process-group liveness treats an unreaped zombie member as terminated', () => {
  if (process.platform !== 'linux' || !fs.existsSync('/proc')) return;
  const script = [
    'import importlib.util, os, signal, subprocess, sys, time',
    `spec = importlib.util.spec_from_file_location('cli_transport_zombie_test', ${JSON.stringify(RUNNER)})`,
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    "child = subprocess.Popen(['/bin/sleep', '10'], start_new_session=True)",
    'os.kill(child.pid, signal.SIGKILL)',
    `deadline = time.time() + ${ANSWER_LIMIT_MS / 1000}`,
    'while time.time() < deadline:',
    '    try:',
    "        if open('/proc/%d/stat' % child.pid, 'r').read().rsplit(')', 1)[1].split()[0] == 'Z': break",
    '    except OSError: pass',
    '    time.sleep(0.01)',
    "else: raise RuntimeError('child did not become zombie')",
    'print(module.process_group_has_live_members(child.pid))',
  ].join('\n');
  const result = spawnSync(commandPath('python3'), ['-c', script], { encoding: 'utf8', timeout: OUTER_LIMIT_MS });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout.trim(), 'False');
});

test('runner timeout is terminal and quoted JSON-like secrets are redacted', () => {
  withRequest(({ root, request, writeProvider }) => {
    request.timeout_secs = 1;
    writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt", "printf 'token=\\\"secret-value\\\"' >&2; sleep 4"));
    const result = invoke(root, request);
    assert.strictEqual(result.status, 124, result.stderr);
    const text = fs.readFileSync(request.receipt_path, 'utf8');
    assert.ok(!text.includes('secret-value'), text);
    assert.strictEqual(JSON.parse(text).status, 'TIMEOUT');
  });
});

test('a report hides a quoted secret that ends with a backslash', () => {
  withRequest(({ root, request, writeProvider }) => {
    fs.writeFileSync(path.join(root, 'report.txt'), 'found password="correct horse canary\\" in the file\n');
    writeProvider(SUCCESS.replace("printf 'ok\\n' > \"$out\"", 'cat report.txt > "$out"'));
    const result = invoke(root, request);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, 'found password=[REDACTED] in the file\n');
  });
});

// Each row: a report line, with ROOT for the work directory, and what the report shows.
test('a report keeps a path below the work directory as a relative path and hides any other absolute path (#2807)', () => {
  const rows = [
    ['failed to write ROOT/src/a.js', 'failed to write src/a.js'],
    ['ROOT/src/a.js:12: and `ROOT/src/__tests__/b.js`.', 'src/a.js:12: and `src/__tests__/b.js`.'],
    ['ROOT/app/(group)/[id]/page.tsx', 'app/(group)/[id]/page.tsx'],
    ['in ROOT, "ROOT/" and ROOT/src/.', 'in [PRIVATE_PATH], "[PRIVATE_PATH]" and src/.'],
    ['src/__tests__/a.js ./src/a.js', 'src/__tests__/a.js ./src/a.js'],
    ['/etc/passwd ROOT-old/a.js ROOT.bak/a.js', '[PRIVATE_PATH] [PRIVATE_PATH] [PRIVATE_PATH]'],
    ['ROOT/../other/a.js ../other ~/key', '[PRIVATE_PATH] ..[PRIVATE_PATH] ~[PRIVATE_PATH]'],
    ['ROOT/a.js:/etc/passwd ROOT/a.js,ROOT/b.js', 'a.js:[PRIVATE_PATH] a.js,b.js'],
    ['(ROOT/a.js)(/etc/passwd)', '(a.js)([PRIVATE_PATH]'],
    ['ROOT/a.js)/etc/x ROOT/a.js]/etc/x ROOT/a.js&&/etc/x ROOT/a.js，/etc/x', 'a.js)[PRIVATE_PATH] a.js][PRIVATE_PATH] a.js&&[PRIVATE_PATH] a.js，[PRIVATE_PATH]'],
    ['ROOT/a.js\\n/etc/x ROOT/a.js\x1b[0m/etc/x', 'a.js\\n[PRIVATE_PATH] a.js\x1b[0m[PRIVATE_PATH]'],
    ['ROOT/a/..)/etc/x', '[PRIVATE_PATH]'],
    ['\x1b[32mROOT/a.js\x1b[0m failed\\nROOT/a.js -IROOT/include', '\x1b[32ma.js\x1b[0m failed\\na.js -Iinclude'],
    ['xROOT-old/a.js', 'x[PRIVATE_PATH]-old/a.js'],
    ['./app/[id]/(group)/page.tsx app/[...slug]/a.js src/../../etc/x', './app/[id]/(group)/page.tsx app/[...slug]/a.js src/..[PRIVATE_PATH]'],
    ['__/etc/x__ x-/etc/x logs./etc/x a(x)/etc/x u@/etc/x', '__[PRIVATE_PATH] x-[PRIVATE_PATH] logs.[PRIVATE_PATH] a(x)[PRIVATE_PATH] u@[PRIVATE_PATH]'],
    ['ROOT/a.js+/etc/x ROOT/a.js.../etc/x ROOT//etc/x', 'a.js+[PRIVATE_PATH] a.js...[PRIVATE_PATH] [PRIVATE_PATH][PRIVATE_PATH]'],
    ['ROOT/a.js和/etc/x 金鑰abc在/etc/x a__/etc/x ROOT/__init__/a.py', 'a.js和[PRIVATE_PATH] 金鑰abc在[PRIVATE_PATH] a__[PRIVATE_PATH] __init__/a.py'],
    ['_/etc/x_ key_/etc/x (x)/etc/x 見/etc/x', '_[PRIVATE_PATH] key_[PRIVATE_PATH] (x)[PRIVATE_PATH] 見[PRIVATE_PATH]'],
    ['/mnt/-ROOT/a.js', '[PRIVATE_PATH]'],
    ['ROOT/token=abcdef ROOT/a.js', 'token=[REDACTED] a.js'],
  ];
  withRequest(({ root, request, writeProvider }) => {
    fs.writeFileSync(path.join(root, 'report.txt'), rows.map(([line]) => `${line.replaceAll('ROOT', root)}\n`).join(''));
    writeProvider(SUCCESS.replace("printf 'ok\\n' > \"$out\"", 'cat report.txt > "$out"'));
    const result = invoke(root, request);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(result.stdout.trimEnd().split('\n'), rows.map(([, shown]) => shown));
  });
});

test('hiding the paths of a long line without a space takes bounded time', () => {
  const program = [
    'import runpy, sys, time',
    'hide = runpy.run_path(sys.argv[1])["hide_paths"]',
    'started = time.monotonic()',
    'for unit in ("/w/a,", "/w/(", "[a", "a_/", "(a", "/w/a)", "a.", "/w"):',
    '    hide(unit * (65536 // len(unit)), "/w")',
    'print(time.monotonic() - started < 10)',
  ].join('\n');
  const result = spawnSync(commandPath('python3'), ['-I', '-c', program, RUNNER], { encoding: 'utf8', timeout: OUTER_LIMIT_MS });
  assert.strictEqual(result.stdout, 'True\n', result.stderr);
});

test('a signal gives a FAILED receipt also when nobody reads the output of the runner (#2806)', () => {
  withRequest(({ root, request, writeProvider }) => {
    writeProvider(`#!/bin/sh\nkill -HUP "$PPID"\nexec sleep ${CHILD_LIFETIME_MS / 1000}\n`);
    const program = [
      'import os, subprocess, sys',
      'reader, writer = os.pipe()',
      'os.close(reader)',
      'print(subprocess.call(sys.argv[1:], stdout=writer, stderr=writer))',
    ].join('\n');
    const python = commandPath('python3');
    const result = spawnSync(python, ['-I', '-c', program, python, RUNNER, '--request', writeRequest(root, request)],
      { cwd: root, encoding: 'utf8', timeout: OUTER_LIMIT_MS });
    assert.strictEqual(result.stdout, '129\n', result.stderr);
    assert.strictEqual(readReceipt(request).failure_class, 'TIMEOUT_OR_INTERRUPTION');
  });
});

test('a CLI that exits with the signal is an interrupted run, and its children end too (#2806)', () => {
  withRequest(({ root, request, writeProvider }) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-transport-group-'));
    const pids = path.join(scratch, 'pids');
    writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt",
      `sleep ${CHILD_LIFETIME_MS / 1000} >/dev/null 2>&1 &\necho $! > '${pids}'\nkill -TERM "$PPID"`));
    try {
      const result = invoke(root, request);
      assert.strictEqual(result.status, 143, result.stderr);
      assert.strictEqual(readReceipt(request).status, 'FAILED');
      assert.strictEqual(pollUntil(() => processGone(Number(fs.readFileSync(pids, 'utf8')))), true, 'a child survived');
    } finally {
      killRecorded(pids);
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

test('a signal while a child of the ended CLI holds its output ends that child (#2806)', () => {
  withRequest(({ root, request, writeProvider }) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-transport-group-'));
    const pids = path.join(scratch, 'pids');
    // The child sends the signal only after its parent, the CLI, ended.
    writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt",
      `cli=$$; runner=$PPID\n( while kill -0 "$cli" 2>/dev/null; do :; done; kill -TERM "$runner"; exec sleep ${CHILD_LIFETIME_MS / 1000} ) &\necho $! > '${pids}'`));
    try {
      const result = invoke(root, request);
      assert.strictEqual(result.status, 143, result.stderr);
      const receipt = readReceipt(request);
      assert.deepStrictEqual([receipt.status, receipt.failure_class], ['FAILED', 'TIMEOUT_OR_INTERRUPTION']);
      assert.strictEqual(pollUntil(() => processGone(Number(fs.readFileSync(pids, 'utf8')))), true, 'the child survived');
    } finally {
      killRecorded(pids);
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

// The CLI ends with success and leaves a child, which holds its output. `child` starts the child, and
// the CLI goes on when the child wrote its pid to $PIDS.
function runWithHeldOutput({ child, report }, check) {
  withRequest(({ root, request, writeProvider }) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-transport-held-'));
    const pids = path.join(scratch, 'pids');
    writeProvider(SUCCESS.replace("printf 'ok\\n' > \"$out\"",
      () => `PIDS='${pids}'; export PIDS\n${child} &\nwhile [ ! -s "$PIDS" ]; do :; done\n${report}`));
    try {
      const result = invokeWithRunnerPatch(root, request, 'module.STREAM_WAIT_SECS = 0.5');
      check({ result, receipt: readReceipt(request), childGone: () => processGone(Number(fs.readFileSync(pids, 'utf8'))) });
    } finally {
      killRecorded(pids);
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
}

const HOLDER = `exec sleep ${CHILD_LIFETIME_MS / 1000}`;
const TO_FIFO = 'printf \'ok\\n\' > "$out"';
const ENDED = /processes that the CLI left behind held its output, and were ended/;
const NOT_ENDED = /a process outside the group of the CLI still holds its output, and was not ended/;

for (const [label, child] of [
  ['the output', `sh -c 'echo $$ > "$PIDS"; ${HOLDER}'`],
  ['only the report stream', `sh -c 'exec 3> "$1"; echo $$ > "$PIDS"; ${HOLDER}' sh "$out" > /dev/null 2>&1`],
]) {
  test(`a child that still holds ${label} of the ended CLI after the wait is ended, and the result of the CLI stays (#2809)`, () => {
    runWithHeldOutput({ child, report: TO_FIFO }, ({ result, receipt, childGone }) => {
      assert.strictEqual(result.status, 0, result.stderr);
      assert.deepStrictEqual([receipt.status, result.stdout], ['SUCCEEDED', 'ok\n']);
      assert.match(result.stderr, ENDED);
      assert.strictEqual(pollUntil(childGone), true, 'the child survived');
    });
  });
}

const ESCAPED = `'${commandPath('python3')}' -c '${[
  'import os, sys', 'os.setsid()', 'os.execvp("sh", ["sh", "-c", sys.argv[1]])',
].join('; ')}' 'echo $$ > "$PIDS"; ${HOLDER}'`;

test('a child in a session of its own that holds the output does not keep the runner alive (#2809)', () => {
  runWithHeldOutput({ child: ESCAPED, report: TO_FIFO }, ({ result, receipt, childGone }) => {
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(receipt.status, 'SUCCEEDED');
    assert.match(result.stderr, NOT_ENDED);
    assert.strictEqual(childGone(), false);
  });
});

test('a short error text arrives although a child in a session of its own holds stderr (#2809)', () => {
  runWithHeldOutput({ child: ESCAPED, report: 'echo short-error-text >&2; exit 3' }, ({ result, receipt }) => {
    assert.strictEqual(result.status, 3, result.stderr);
    assert.strictEqual(receipt.status, 'FAILED');
    assert.match(result.stderr, /short-error-text/);
  });
});

test('a work directory with a space in its name is hidden as one path', () => {
  const program = [
    'import runpy, sys',
    'hide = runpy.run_path(sys.argv[1])["hide_paths"]',
    'print(hide("/srv/my work/src/a.js /srv/my", "/srv/my work"))',
    'print(hide("/srv/a.js", "/"))',
  ].join('\n');
  const result = spawnSync(commandPath('python3'), ['-I', '-c', program, RUNNER], { encoding: 'utf8', timeout: OUTER_LIMIT_MS });
  assert.strictEqual(result.stdout, 'src/a.js [PRIVATE_PATH]\n[PRIVATE_PATH]\n', result.stderr);
});

test('a blank report gives FAILED and a message that says so (#2807)', () => {
  withRequest(({ root, request, writeProvider }) => {
    writeProvider(SUCCESS.replace("printf 'ok\\n'", "printf ' \\n\\n'"));
    const result = invoke(root, request);
    assert.strictEqual(result.status, 1, result.stderr);
    assert.match(result.stderr, /the report is blank/);
    assert.doesNotMatch(result.stderr, /no complete line/);
    assert.strictEqual(readReceipt(request).status, 'FAILED');
  });
});

test('transport receipts classify timeout without changing the requested provider', () => {
  withRequest(({ root, request, writeProvider }) => {
    request.timeout_secs = 1;
    writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt", 'sleep 4'));
    const result = invoke(root, request);
    assert.strictEqual(result.status, 124, result.stderr);
    const receipt = JSON.parse(fs.readFileSync(request.receipt_path, 'utf8'));
    assert.strictEqual(receipt.failure_class, 'TIMEOUT_OR_INTERRUPTION');
    assert.strictEqual(receipt.requested_provider, 'codex');
    assert.strictEqual(receipt.effective_provider, 'codex');
  });
});

test('a runner timeout ends every process of the provider group', () => {
  withRequest(({ root, request, writeProvider }) => {
    // Outside the workdir, where a new file would be an out-of-scope write.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-transport-group-'));
    const pids = path.join(scratch, 'pids');
    const recorded = () => (fs.existsSync(pids) ? Number(fs.readFileSync(pids, 'utf8')) : 0);
    // The sleeper holds no pipe of the runner, so only the group kill reaches it.
    writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt",
      `sleep ${CHILD_LIFETIME_MS / 1000} >/dev/null 2>&1 &\necho $! > '${pids}'\nwait`));
    try {
      const { result } = runUntilKilled({
        limitMs: 1000,
        run: (limit) => {
          fs.rmSync(pids, { force: true });
          fs.rmSync(request.receipt_path, { force: true });
          request.timeout_secs = limit / 1000;
          return invoke(root, request);
        },
        killed: (answer) => answer.status === 124,
        // The provider recorded its sleeper.
        reached: () => recorded() > 0,
      });
      assert.strictEqual(result.status, 124, result.stderr);
      assert.strictEqual(pollUntil(() => processGone(recorded())), true, 'a process of the provider group survived the timeout');
    } finally {
      killRecorded(pids);
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

test('provider report falls back when Python lacks descriptor-relative mkfifo', () => {
  withRequest(({ root, request, writeProvider }) => {
    request.assigned_files.push('output-transport-kind.txt');
    writeProvider(`#!/bin/sh
out=""; previous=""
for value in "$@"; do [ "$previous" = "--output-last-message" ] && out="$value"; previous="$value"; done
if [ -p "$out" ]; then printf pipe > output-transport-kind.txt; else printf regular > output-transport-kind.txt; fi
printf 'ok\\n' > "$out"
printf approved > allowed.txt
`);
    const result = invokeWithRunnerPatch(root, request, [
      'def unsupported_mkfifo(*args, **kwargs):',
      '    raise NotImplementedError("forced dir_fd unsupported")',
      'module.os.mkfifo = unsupported_mkfifo',
    ].join('\n'));
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(fs.readFileSync(path.join(root, 'output-transport-kind.txt'), 'utf8'), 'pipe');
    assert.strictEqual(JSON.parse(fs.readFileSync(request.receipt_path, 'utf8')).status, 'SUCCEEDED');
  });
});

test('provider report uses a bounded stream before the receipt is built', () => {
  withRequest(({ root, request, writeProvider }) => {
    request.assigned_files.push('output-transport-kind.txt');
    writeProvider(`#!/bin/sh
out=""; previous=""
for value in "$@"; do [ "$previous" = "--output-last-message" ] && out="$value"; previous="$value"; done
if [ -p "$out" ]; then printf pipe > output-transport-kind.txt; else printf regular > output-transport-kind.txt; fi
i=0; while [ "$i" -lt 1024 ]; do printf %064d 0; i=$((i+1)); done > "$out" || true
printf approved > allowed.txt
`);
    const result = invoke(root, request);
    // The runner's FAILED branch writes no stderr; show the receipt instead.
    assert.strictEqual(result.status, 0, result.stderr || (fs.existsSync(request.receipt_path) ? fs.readFileSync(request.receipt_path, 'utf8') : 'no receipt'));
    assert.strictEqual(fs.readFileSync(path.join(root, 'output-transport-kind.txt'), 'utf8'), 'pipe');
    assert.strictEqual(JSON.parse(fs.readFileSync(request.receipt_path, 'utf8')).status, 'SUCCEEDED');
  });
});

function readReceipt(request) {
  return JSON.parse(fs.readFileSync(request.receipt_path, 'utf8'));
}

function makeReadOnly(request) {
  request.requested_role = request.effective_role = 'cli-reasoner';
  request.role_contract = roleContract('cli-reasoner', 'read-only');
  request.mode = 'read-only';
  request.assigned_files = [];
  request.command = request.command.map((value) => (value === 'workspace-write' ? 'read-only' : value));
}

// Runs `script` in place of the provider's write, with the session log and the
// run directory of dhpk present before the run.
function runChanges(script, { readOnly = false } = {}) {
  let outcome;
  withRequest(({ root, request, writeProvider }) => {
    for (const directory of ['sessions', 'cli-dispatch']) fs.mkdirSync(path.join(root, '.claude', 'artifacts', directory), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude', 'artifacts', 'sessions', 'log.jsonl'), 'before\n');
    fs.writeFileSync(path.join(root, 'source.txt'), 'source');
    if (readOnly) makeReadOnly(request);
    writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt", script));
    const result = invoke(root, request);
    outcome = { result, receipt: readReceipt(request) };
  });
  return outcome;
}

const LOG_WRITE = 'echo after >> .claude/artifacts/sessions/log.jsonl';
const UNATTRIBUTED_LINE = /dhpk-cli-transport: \d+ changed path\(s\) did not fail the run/;

test('a read-only run records a changed file and does not fail for it', () => {
  const { result, receipt } = runChanges('printf no > unapproved.txt', { readOnly: true });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(receipt.status, 'SUCCEEDED');
  assert.deepStrictEqual(receipt.out_of_scope_paths, []);
  assert.deepStrictEqual(receipt.unattributed_paths, ['unapproved.txt']);
  assert.strictEqual(receipt.unattributed_count, 1);
  assert.match(result.stderr, UNATTRIBUTED_LINE);
});

test('a receipt keeps the first 50 changed paths and the count of all', () => {
  const { result, receipt } = runChanges('i=10; while [ "$i" -lt 70 ]; do printf x > "f$i"; i=$((i+1)); done', { readOnly: true });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(receipt.unattributed_count, 60);
  assert.deepStrictEqual(receipt.unattributed_paths, Array.from({ length: 50 }, (_, index) => `f${index + 10}`));
});

test('a run without a change records none and writes no line', () => {
  const { result, receipt } = runChanges(':', { readOnly: true });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(receipt.unattributed_paths, []);
  assert.strictEqual(receipt.unattributed_count, 0);
  assert.doesNotMatch(result.stderr, UNATTRIBUTED_LINE);
});

test('an unsafe temporary entry fails a read-only run', () => {
  const { result, receipt } = runChanges('printf x > "$(dirname "$out")/extra"', { readOnly: true });
  assert.strictEqual(result.status, 1, result.stderr);
  assert.strictEqual(receipt.status, 'FAILED');
  assert.deepStrictEqual(receipt.out_of_scope_paths, ['.cli-transport/extra']);
});

test('a writer run does not fail for a changed file below the session directory', () => {
  const { result, receipt } = runChanges(`printf approved > allowed.txt; ${LOG_WRITE}`);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(receipt.status, 'SUCCEEDED');
  assert.deepStrictEqual(receipt.out_of_scope_paths, []);
  assert.deepStrictEqual(receipt.unattributed_paths, ['.claude/artifacts/sessions/log.jsonl']);
  assert.strictEqual(receipt.unattributed_count, 1);
});

test('a writer run fails only for the changes that are not below the session directory', () => {
  for (const [label, script, expected] of [
    ['second file', 'printf no > unapproved.txt', ['unapproved.txt']],
    ['run directory', 'printf no > .claude/artifacts/cli-dispatch/other.json', ['.claude/artifacts/cli-dispatch/other.json']],
    ['settings', 'printf no > .claude/settings.json', ['.claude/settings.json']],
    ['sibling name', 'mkdir .claude/artifacts/sessions-other', ['.claude/artifacts/sessions-other']],
    ['new symlink', 'ln -s ../../../source.txt .claude/artifacts/sessions/link', ['.claude/artifacts/sessions/link']],
    ['new hard link', 'ln source.txt .claude/artifacts/sessions/hard', ['.claude/artifacts/sessions/hard', 'source.txt']],
  ]) {
    const { result, receipt } = runChanges(`${script}; ${LOG_WRITE}`);
    assert.strictEqual(result.status, 1, `${label}: ${result.stderr}`);
    assert.strictEqual(receipt.status, 'FAILED', label);
    assert.deepStrictEqual(receipt.out_of_scope_paths, expected, label);
    assert.deepStrictEqual(receipt.unattributed_paths, ['.claude/artifacts/sessions/log.jsonl'], label);
  }
});

test('a TIMEOUT receipt holds the changes that do not fail a run', () => {
  withRequest(({ root, request, writeProvider }) => {
    makeReadOnly(request);
    writeProvider(SUCCESS.replace("printf 'approved' > allowed.txt", `printf no > unapproved.txt; exec sleep ${CHILD_LIFETIME_MS / 1000}`));
    const { result } = runUntilKilled({
      limitMs: 1000,
      run: (limit) => {
        fs.rmSync(path.join(root, 'unapproved.txt'), { force: true });
        fs.rmSync(request.receipt_path, { force: true });
        request.timeout_secs = limit / 1000;
        return invoke(root, request);
      },
      killed: (answer) => answer.status === 124,
      reached: () => fs.existsSync(path.join(root, 'unapproved.txt')),
    });
    assert.strictEqual(result.status, 124, result.stderr);
    const receipt = readReceipt(request);
    assert.deepStrictEqual(receipt.unattributed_paths, ['unapproved.txt']);
    assert.strictEqual(receipt.unattributed_count, 1);
  });
});

test('the transport accepts the effort max of Codex and passes it on', () => {
  withRequest(({ root, request, writeProvider }) => {
    request.requested_effort = 'max';
    request.command.splice(request.command.indexOf('--output-last-message'), 0, '-c', 'model_reasoning_effort=max');
    request.assigned_files.push('argv.txt');
    writeProvider(SUCCESS.replace('out=""', 'printf "%s\\n" "$@" > argv.txt; out=""'));
    const result = invoke(root, request);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(fs.readFileSync(path.join(root, 'argv.txt'), 'utf8').includes('\nmodel_reasoning_effort=max\n'));
    assert.strictEqual(readReceipt(request).requested_effort, 'max');
  });
});

// Runs a request with `effort` as the requested value and `args` as the effort arguments of the command.
function effortOutcome(effort, args) {
  let outcome;
  withRequest(({ root, request, writeProvider }) => {
    request.requested_effort = effort;
    request.command.splice(request.command.indexOf('--output-last-message'), 0, ...args);
    request.assigned_files.push('argv.txt');
    writeProvider(SUCCESS.replace('out=""', 'printf "%s\\n" "$@" > argv.txt; out=""'));
    const result = invoke(root, request);
    const file = path.join(root, 'argv.txt');
    outcome = { result, argv: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null };
  });
  return outcome;
}

const CONFIG_FORM = ['-c', 'model_reasoning_effort=high'];
const OPTION_FORM = ['--effort', 'high'];

test('the transport accepts both forms of the requested effort', () => {
  for (const form of [CONFIG_FORM, OPTION_FORM]) {
    const { result, argv } = effortOutcome('high', form);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(argv.includes(`\n${form.join('\n')}\n`), argv);
  }
});

test('the transport refuses any other effort argument', () => {
  for (const [effort, args] of [
    ['high', [...CONFIG_FORM, ...OPTION_FORM]],
    ['high', ['--effort', 'max']],
    ['high', ['-c', 'model_reasoning_effort=max']],
    ['high', ['--effort=high']],
    [null, OPTION_FORM],
    [null, CONFIG_FORM],
    ['ultra', ['--effort', 'ultra']],
  ]) {
    const { result, argv } = effortOutcome(effort, args);
    assert.strictEqual(result.status, 65, `${effort} ${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /Codex command does not match/);
    assert.strictEqual(argv, null, 'the CLI must not run');
  }
});

const ERROR_HEADING = /dhpk-cli-transport: last stderr of the CLI \(redacted, at most 4096 characters\):\n/;
const NO_ERROR_TEXT = /dhpk-cli-transport: the CLI wrote no error text on stderr/;

// Runs a provider that writes `stderr` and then ends with `status`.
function runFailing(stderr, status = 3) {
  let outcome;
  withRequest(({ root, request, writeProvider }) => {
    makeReadOnly(request);
    fs.writeFileSync(path.join(root, 'stderr.txt'), stderr);
    writeProvider(`#!/bin/sh\ncat >/dev/null\ncat stderr.txt >&2\nexit ${status}\n`);
    const result = invoke(root, request);
    const parts = result.stderr.split(ERROR_HEADING);
    outcome = { result, text: parts.length > 1 ? parts[1] : null, raw: fs.readFileSync(request.receipt_path, 'utf8') };
  });
  return outcome;
}

test('a failed CLI shows its error text, redacted, and the receipt holds none of it', () => {
  const secrets = ['plaincanary123', 'headercanary456', 'sk-canary0123456789', '/home/canary/private.key'];
  const { result, text, raw } = runFailing(
    `model is not available\ntoken=${secrets[0]}\nAuthorization: Bearer ${secrets[1]}\nkey ${secrets[2]}\nfile ${secrets[3]}\n`);
  assert.strictEqual(result.status, 3, result.stderr);
  assert.ok(text && text.includes('model is not available'), result.stderr);
  for (const secret of secrets) {
    assert.ok(!result.stderr.includes(secret), result.stderr);
    assert.ok(!raw.includes(secret), raw);
  }
  assert.ok(!raw.includes('model is not available'), raw);
  const receipt = JSON.parse(raw);
  assert.strictEqual(receipt.status, 'FAILED');
  assert.strictEqual(receipt.exit_code, 3);
  assert.deepStrictEqual(receipt.unattributed_paths, []);
});

test('an error text longer than the limit keeps its end', () => {
  const { text, result } = runFailing(`FIRST-LINE\n${'filler line\n'.repeat(20000)}token=tailcanary789\nLAST-LINE\n`);
  assert.ok(text && text.endsWith('LAST-LINE\n'), result.stderr.slice(-200));
  assert.ok(!text.includes('FIRST-LINE'));
  assert.ok(!text.includes('tailcanary789'));
  assert.ok(text.length <= 4097, String(text.length));
});

test('a token at the cut of a long error text is redacted before the cut', () => {
  // The last 4096 characters of the raw text begin inside the token value.
  const { text, result } = runFailing(`token=${'Z'.repeat(200)}\n${'y'.repeat(4000)}\n`);
  assert.ok(text && !text.includes('ZZZZ'), result.stderr.slice(0, 300));
});

test('a value whose label left the bounded buffer is not shown', () => {
  const { result } = runFailing(`${'a'.repeat(70000)}\ntoken=${'Z'.repeat(70000)}`);
  assert.match(result.stderr, /dhpk-cli-transport: the last stderr line of the CLI is too long to show/);
  assert.ok(!result.stderr.includes('ZZZZ'), 'a cut value must not show');
});

test('the error text hides a secret in any of these shapes', () => {
  // Short values, so that only the rule for their name or quoting can hide them.
  const cases = [
    ['Authorization: token val01aa', 'val01aa'],
    ["{'api_key': 'val02bb'}", 'val02bb'],
    ['{"x-api-key": "val03cc"}', 'val03cc'],
    ['{\\"client_secret\\": \\"val04dd\\"}', 'val04dd'],
    ['Cookie: a=1; session=val05ee', 'val05ee'],
    ["api key 'val06ff' rejected", 'val06ff'],
    ['token="abc val07gg', 'val07gg'],
    ['OPENAI_API_KEY=val08hh', 'val08hh'],
    ['DB_PASSWD = val09ii', 'val09ii'],
    ['sending Bearer val10jj now', 'val10jj'],
    ['bad key AIzaSyD4canaryCanaryCanary0123456789abc', 'AIzaSyD4canary'],
    ['got ya29.a0AfHcanaryCanary0123456789', 'a0AfHcanary'],
    ['id abcd-0123456789abcdefGH', '0123456789abcdef'],
    ['-----BEGIN PRIVATE KEY-----\nQUJDREVGcanarybody', 'canarybody'],
  ];
  const { result, text } = runFailing(`${cases.map(([line]) => line).join('\n')}\n`);
  assert.ok(text !== null, result.stderr);
  for (const [line, secret] of cases) assert.ok(!text.includes(secret), `${line}\n${text}`);
});

test('the error text keeps plain messages', () => {
  const plain = [
    'not signed in',
    'model gpt-x is not supported',
    'quota exceeded, retry in 3 hours',
    'token limit exceeded',
    'models: gemini-4-neon-high gpt-6-astra claude-haiku-4-5-20251001',
    '',
  ].join('\n');
  const { result, text } = runFailing(plain);
  assert.strictEqual(text, plain, result.stderr);
});

test('a key block whose start left the bounded buffer is not shown', () => {
  // Letters only, so that no other rule hides a line of the body.
  const body = `${'canaryBody'.repeat(6)}\n`.repeat(1200);
  const { result } = runFailing(`-----BEGIN PRIVATE KEY-----\n${body}-----END PRIVATE KEY-----\nlast words\n`);
  assert.ok(result.stderr.includes('last words'), result.stderr.slice(0, 300));
  assert.ok(!result.stderr.includes('canaryBody'), result.stderr.slice(0, 300));
});

test('the error text of one long line is redacted in bounded time', () => {
  // The bound is the generous spawn limit of invoke: a run that passes it has no exit status.
  const lines = ['key', 'token ', 'basic', '"\' ', 'a1-', 'cookie \''].map((unit) => unit.repeat(Math.floor(60000 / unit.length)));
  // An open quote before many backslashes made the shared pattern exponential.
  lines.push(`token="${'\\'.repeat(60000)}`);
  for (const line of lines) {
    const { result } = runFailing(line);
    assert.strictEqual(result.status, 3, `${line.slice(0, 20)}: ${result.stderr.slice(0, 300)}`);
  }
});

test('a CLI that fails without error text gets a line that says so', () => {
  const { result } = runFailing('');
  assert.strictEqual(result.status, 3, result.stderr);
  assert.match(result.stderr, NO_ERROR_TEXT);
});

test('a CLI that gives no report shows its error text', () => {
  const { result, text } = runFailing('nothing to report\n', 0);
  assert.strictEqual(result.status, 1, result.stderr);
  assert.strictEqual(text, 'nothing to report\n');
});

run('run-cli-transport');
