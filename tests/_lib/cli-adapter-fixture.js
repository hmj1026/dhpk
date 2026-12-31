'use strict';

// Fake-CLI dispatch fixture shared by the per-Host adapter suites (issue #2114).
//   const { createFixture, registerSharedCases } = require('./_lib/cli-adapter-fixture');
//   const fixture = createFixture(HOST);
//   registerSharedCases(HOST, fixture);
// A Host row is plain data plus two small functions and lives in the suite of
// its Host; this module holds no Host-specific text. Required fields:
//   label, provider, binary, wrapper, stub, tempPrefix, promptText, transport,
//   taskId       strings (binary must match BINARY_PATTERN)
//   defaultArgs  (ctx) => wrapper arguments for a plain call
//   roleFields   (overrides) => { requestedRole, effectiveRole, authority,
//                mode, model, effort }   (model and effort may be null)
// registerSharedCases also needs:
//   sleepMarker  file name that makes the stub sleep for the seconds it holds
//   failure      { marker, content, status }: file the stub honors to fail,
//                what to write into it, and the wrapper exit status expected

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, assert } = require('./tinytest');
const { makeTempDir } = require('./temp-dir');
const { ANSWER_LIMIT_MS, OUTER_LIMIT_MS, CHILD_LIFETIME_MS } = require('./run-until-killed');
const { pollUntil, processGone, killRecorded } = require('./poll-until');

// The rule tests/_lib/restricted-path.js applies to tool names.
const BINARY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const SYSTEM_PYTHON = '/usr/bin/python3';
const STRING_FIELDS = ['label', 'provider', 'binary', 'wrapper', 'stub', 'tempPrefix', 'promptText', 'transport', 'taskId'];
const FUNCTION_FIELDS = ['defaultArgs', 'roleFields'];

function fail(field, problem) {
  throw new Error(`cli-adapter-fixture: host row field '${field}' ${problem}`);
}

function requireField(host, field, type) {
  if (host[field] === undefined || host[field] === null) fail(field, 'is required');
  if (typeof host[field] !== type) fail(field, `must be a ${type}`);
}

function validateFailure(failure) {
  if (typeof failure !== 'object' || failure === null) fail('failure', 'must be an object');
  if (typeof failure.marker !== 'string' || !failure.marker) fail('failure.marker', 'must be a non-empty string');
  if (typeof failure.content !== 'string') fail('failure.content', 'must be a string');
  if (!Number.isInteger(failure.status)) fail('failure.status', 'must be an integer exit status');
}

function validateHost(host) {
  if (typeof host !== 'object' || host === null) fail('(row)', 'must be an object');
  for (const field of STRING_FIELDS) requireField(host, field, 'string');
  for (const field of FUNCTION_FIELDS) requireField(host, field, 'function');
  if (!BINARY_PATTERN.test(host.binary)) fail('binary', `must match ${BINARY_PATTERN}`);
  if (host.sleepMarker !== undefined && (typeof host.sleepMarker !== 'string' || !host.sleepMarker)) {
    fail('sleepMarker', 'must be a non-empty string');
  }
  if (host.failure !== undefined) validateFailure(host.failure);
}

function commandPath(name) {
  if (typeof name !== 'string' || !BINARY_PATTERN.test(name)) {
    throw new Error(`cli-adapter-fixture: invalid tool name '${name}'`);
  }
  // In process: a login shell reads the profile for each lookup, which is slow on a CI runner.
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute)) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
    } catch (_error) {
      // Not in this PATH entry.
    }
  }
  throw new Error(`missing ${name}`);
}

function roleContract(role, authority, requestedRole = role, sourceId = 'test.dispatch') {
  if (typeof sourceId !== 'string' || !sourceId) fail('sourceId', 'must be a non-empty string');
  const fields = { requested_role: requestedRole, effective_role: role, authority, source_id: sourceId };
  return {
    schema: 'dhpk.role-contract.v1', ...fields,
    evidence_sha256: crypto.createHash('sha256').update(JSON.stringify(fields, Object.keys(fields).sort())).digest('hex'),
  };
}

function promptEvidence(promptFile) {
  const info = fs.statSync(promptFile);
  return {
    path: fs.realpathSync(promptFile), dev: info.dev, ino: info.ino,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(promptFile)).digest('hex'),
  };
}

function runtimePath(binDir, bash) {
  return [...new Set([binDir, path.dirname(SYSTEM_PYTHON), path.dirname(bash)])].join(path.delimiter);
}

function checkRoleFields(fields) {
  if (typeof fields !== 'object' || fields === null) fail('roleFields', 'must return an object');
  for (const key of ['requestedRole', 'effectiveRole', 'authority', 'mode']) {
    if (typeof fields[key] !== 'string') fail(`roleFields().${key}`, 'must be a string');
  }
  for (const key of ['model', 'effort']) {
    if (fields[key] !== null && typeof fields[key] !== 'string') fail(`roleFields().${key}`, 'must be a string or null');
  }
}

function createFixture(host) {
  validateHost(host);
  const bash = commandPath('bash');

  function withStub(fn) {
    const dir = fs.realpathSync(makeTempDir(host.tempPrefix));
    let binDir;
    try {
      binDir = fs.realpathSync(makeTempDir(host.tempPrefix));
      fs.writeFileSync(path.join(binDir, host.binary), host.stub, { mode: 0o755 });
      const promptFile = path.join(dir, 'prompt.txt');
      fs.writeFileSync(promptFile, host.promptText);
      return fn({ dir, binDir, promptFile, argvOut: path.join(dir, 'argv.txt'), stdinOut: path.join(dir, 'stdin.txt') });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      if (binDir) fs.rmSync(binDir, { recursive: true, force: true });
    }
  }

  function writeContext(ctx, overrides = {}) {
    const artifactRoot = path.join(ctx.dir, '.dhpk', 'cli-receipts');
    fs.mkdirSync(artifactRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(artifactRoot, 0o700);
    const sequence = (ctx.sequence = (ctx.sequence || 0) + 1);
    const fields = host.roleFields(overrides);
    checkRoleFields(fields);
    const context = {
      schema: 'dhpk.cli.context.v1', provider: host.provider,
      requested_role: fields.requestedRole, effective_role: fields.effectiveRole,
      role_contract: roleContract(fields.effectiveRole, fields.authority, fields.requestedRole),
      mode: fields.mode, workdir: ctx.dir, prompt_file: ctx.promptFile, prompt_evidence: promptEvidence(ctx.promptFile),
      artifact_root: artifactRoot, receipt_path: path.join(artifactRoot, `receipt-${sequence}.json`),
      assigned_files: ['argv.txt', 'stdin.txt'], report_only: true,
      timeout_secs: overrides.timeoutSecs ?? ANSWER_LIMIT_MS / 1000,
      task_id: host.taskId, attempt_id: `attempt-${sequence}`,
      transport: host.transport, requested_model: fields.model, requested_effort: fields.effort,
      runtime_path: overrides.runtimePath || runtimePath(ctx.binDir, bash),
    };
    const contextPath = path.join(ctx.dir, `dispatch-${sequence}.json`);
    fs.writeFileSync(contextPath, JSON.stringify(context), { mode: 0o600 });
    return { contextPath, receiptPath: context.receipt_path };
  }

  function runWrapper(ctx, args, { contextPath, toolsDir, env = {} } = {}) {
    const PATH = `${ctx.binDir}:${toolsDir || process.env.PATH}`;
    return spawnSync(bash, [host.wrapper, ...args], {
      cwd: ctx.dir,
      env: { ...process.env, PATH, DHPK_CLI_TRANSPORT_PYTHON3: SYSTEM_PYTHON, ...env,
        ...(contextPath ? { DHPK_CLI_TRANSPORT_CONTEXT: contextPath } : {}) },
      encoding: 'utf8', timeout: OUTER_LIMIT_MS,
    });
  }

  return { bash, commandPath, withStub, writeContext, runWrapper };
}

// A CLI that sends `signal` to the runner, which is its parent, and then stays.
// It keeps its pid and the pid of a child that holds no pipe of the runner.
function signallingStub(signal, pids) {
  return `#!/usr/bin/env bash
sleep ${CHILD_LIFETIME_MS / 1000} >/dev/null 2>&1 &
printf '%s\\n%s\\n' "$$" "$!" > '${pids}'
kill -${signal} "$PPID"
wait
`;
}

const SHARED_CASES = [
  {
    title: (host) => `direct legacy ${host.label} call without attested context is BLOCKED before provider execution`,
    run: (host, fx) => fx.withStub((ctx) => {
      const result = fx.runWrapper(ctx, host.defaultArgs(ctx));
      assert.strictEqual(result.status, 65, result.stderr);
      assert.ok(/BLOCKED.*context/i.test(result.stderr), result.stderr);
      assert.ok(!fs.existsSync(ctx.argvOut));
    }),
  },
  {
    title: () => 'external bootstrap-python override never executes',
    run: (host, fx) => fx.withStub((ctx) => {
      const { contextPath } = fx.writeContext(ctx);
      const marker = path.join(ctx.dir, 'untrusted-bootstrap-ran');
      const evilPython = path.join(ctx.dir, 'evil-python3');
      fs.writeFileSync(evilPython, `#!/bin/sh\nprintf ran > '${marker}'\nexit 91\n`, { mode: 0o755 });
      const result = fx.runWrapper(ctx, host.defaultArgs(ctx), {
        contextPath, env: { DHPK_CLI_TRANSPORT_PYTHON3: evilPython },
      });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(!fs.existsSync(marker));
      assert.ok(fs.existsSync(ctx.argvOut));
    }),
  },
  {
    title: (host) => `Python startup paths cannot execute before ${host.label} context validation`,
    run: (host, fx) => fx.withStub((ctx) => {
      const { contextPath } = fx.writeContext(ctx);
      const poison = makeTempDir('dhpk-python-startup-');
      const marker = path.join(ctx.dir, 'python-startup-ran');
      try {
        fs.writeFileSync(path.join(poison, 'sitecustomize.py'), `open(${JSON.stringify(marker)}, 'w').write('ran')\n`);
        const result = fx.runWrapper(ctx, host.defaultArgs(ctx), { contextPath, env: { PYTHONPATH: poison } });
        assert.strictEqual(result.status, 0, result.stderr);
        assert.ok(!fs.existsSync(marker), 'PYTHONPATH startup code must not run before context validation');
      } finally {
        fs.rmSync(poison, { recursive: true, force: true });
      }
    }),
  },
  {
    title: () => 'runner owns the bounded timeout and persists a contained 0600 TIMEOUT receipt',
    run: (host, fx) => fx.withStub((ctx) => {
      const { contextPath, receiptPath } = fx.writeContext(ctx, { timeoutSecs: 1 });
      fs.writeFileSync(path.join(ctx.dir, host.sleepMarker), '4');
      const result = fx.runWrapper(ctx, host.defaultArgs(ctx), { contextPath });
      assert.strictEqual(result.status, 124, result.stderr);
      const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      assert.strictEqual(receipt.status, 'TIMEOUT');
      assert.strictEqual(fs.statSync(receiptPath).mode & 0o777, 0o600);
    }),
  },
  ...['TERM', 'HUP', 'INT'].map((signal) => ({
    title: (host) => `SIG${signal} to the runner ends the ${host.label} process group, leaves no private file and writes a FAILED receipt (#2806)`,
    run: (host, fx) => fx.withStub((ctx) => {
      const privateTmp = makeTempDir('dhpk-cli-signal-');
      const pids = path.join(ctx.binDir, 'pids');
      fs.writeFileSync(path.join(ctx.binDir, host.binary), signallingStub(signal, pids), { mode: 0o755 });
      try {
        const { contextPath, receiptPath } = fx.writeContext(ctx);
        const result = fx.runWrapper(ctx, host.defaultArgs(ctx), { contextPath, env: { TMPDIR: privateTmp } });
        const started = fs.readFileSync(pids, 'utf8').trim().split('\n').map(Number);
        assert.strictEqual(started.length, 2);
        assert.strictEqual(pollUntil(() => started.every(processGone)), true, 'a process of the CLI survived the signal');
        assert.strictEqual(result.status, 128 + os.constants.signals[`SIG${signal}`], result.stderr);
        assert.deepStrictEqual(fs.readdirSync(privateTmp), [], 'a private file stayed in TMPDIR');
        assert.deepStrictEqual(fs.readdirSync(path.dirname(receiptPath)), [path.basename(receiptPath)]);
        const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
        assert.deepStrictEqual([receipt.status, receipt.failure_class, receipt.verified_timeout],
          ['FAILED', 'TIMEOUT_OR_INTERRUPTION', false]);
      } finally {
        killRecorded(pids);
        fs.rmSync(privateTmp, { recursive: true, force: true });
      }
    }),
  })),
  {
    title: () => 'the dispatch request file is removed from TMPDIR after success and after provider failure (#1323)',
    run: (host, fx) => fx.withStub((ctx) => {
      const privateTmp = fs.mkdtempSync(path.join(ctx.dir, 'tmp-'));
      const leftovers = () => fs.readdirSync(privateTmp);
      const args = host.defaultArgs(ctx);
      const ok = fx.writeContext(ctx);
      const success = fx.runWrapper(ctx, args, { contextPath: ok.contextPath, env: { TMPDIR: privateTmp } });
      assert.strictEqual(success.status, 0, success.stderr);
      assert.deepStrictEqual(leftovers(), [], 'request file leaked after success');
      fs.writeFileSync(path.join(ctx.dir, host.failure.marker), host.failure.content);
      const bad = fx.writeContext(ctx);
      const failure = fx.runWrapper(ctx, args, { contextPath: bad.contextPath, env: { TMPDIR: privateTmp } });
      assert.strictEqual(failure.status, host.failure.status, failure.stderr);
      assert.deepStrictEqual(leftovers(), [], 'request file leaked after failure');
    }),
  },
  {
    title: () => 'the dispatch request file is removed when the runner blocks the request (#1323)',
    run: (host, fx) => fx.withStub((ctx) => {
      const privateTmp = fs.mkdtempSync(path.join(ctx.dir, 'tmp-'));
      const blocked = fx.writeContext(ctx);
      fs.writeFileSync(blocked.receiptPath, '{}');
      const result = fx.runWrapper(ctx, host.defaultArgs(ctx), { contextPath: blocked.contextPath, env: { TMPDIR: privateTmp } });
      assert.notStrictEqual(result.status, 0, result.stderr);
      assert.deepStrictEqual(fs.readdirSync(privateTmp), [], 'request file leaked after BLOCKED');
    }),
  },
  {
    title: (host) => `${host.label} wrapper resolves transport only from its physical Skill-local directory`,
    run: (host) => {
      const source = fs.readFileSync(host.wrapper, 'utf8');
      assert.match(source, /SCRIPT_DIR=.*pwd -P/);
      assert.match(source, /PREPARE="\$SCRIPT_DIR\/\.\.\/transport\/prepare-cli-request\.py"/);
      assert.match(source, /RUNNER="\$SCRIPT_DIR\/\.\.\/transport\/run-cli-transport\.py"/);
      assert.doesNotMatch(source, /PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|skills\/dhpk-cli-transport/);
    },
  },
];

function registerSharedCases(host, fixture) {
  validateHost(host);
  requireField(host, 'sleepMarker', 'string');
  if (host.failure === undefined) fail('failure', 'is required');
  for (const sharedCase of SHARED_CASES) {
    test(sharedCase.title(host), () => sharedCase.run(host, fixture));
  }
}

module.exports = {
  createFixture, registerSharedCases, SHARED_CASES, BINARY_PATTERN, SYSTEM_PYTHON,
  commandPath, roleContract, promptEvidence,
};
