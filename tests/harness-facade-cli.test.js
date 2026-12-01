'use strict';

// RED-first coverage for the public harness boundary (OpenSpec tasks 3.1,
// 3.2, and 3.4).  The assertions stay at the process boundary so the
// compatibility distribution command remains free to keep its own output.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test: baseTest, run, assert } = require('./_lib/tinytest');
const { installBuiltPackage } = require('./_lib/on-demand-packages-fixture');
const receipts = require('../scripts/lib/harness-receipt');
const harness = require('../scripts/lib/harness');

const ROOT = path.join(__dirname, '..');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
// scripts/lib/harness.js bounds child commands at 60s; match that floor so
// loaded hosts do not kill a live probe/preflight child before harness does.
const DEFAULT_INVOKE_TIMEOUT_MS = 60_000;
// scripts/lib/harness.js gives each consumer-gate child 120s. Release walks
// every required surface sequentially, so the outer spawn must outlive that
// cap instead of reporting status null on ETIMEDOUT.
const RELEASE_INVOKE_TIMEOUT_MS = 150_000;
const SURFACES = ['claude-core', 'codex-sync', 'codex-native', 'cursor-sync', 'cursor-plugin', 'agent-plugin', 'agy-plugin'];
const RESULT_SCHEMA = 'dhpk.harness.result.v2';
const RESTRICTED_GATE_ENV = { CI: 'false', DHPK_HARNESS_ALLOW_REAL_CONSUMER_PROBE: '0', GATE_EXIT_BY_VERDICT: '1' };

// Paths created by a case are removed when that case ends, pass or fail.
const scratch = [];
const track = (target) => { scratch.push(target); return target; };

function test(name, body) {
  baseTest(name, () => {
    try {
      return body();
    } finally {
      while (scratch.length) fs.rmSync(scratch.pop(), { recursive: true, force: true });
    }
  });
}

const tmpDir = (prefix) => track(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const tmpFile = (label, ext = '.json') => track(path.join(os.tmpdir(), `${label}-${process.pid}-${Date.now()}-${scratch.length}${ext}`));
const readJson = (...segments) => JSON.parse(fs.readFileSync(path.join(...segments), 'utf8'));
const attemptOf = (receiptReference) => readJson(receiptReference, 'attempt.json');
const readLines = (file) => fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean);
const readCalls = (file) => readLines(file).map((line) => JSON.parse(line));
const repoInventory = () => fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8');
const executable = (file, content) => fs.writeFileSync(file, content, { mode: 0o755 });
const script = (...rows) => `${rows.join('\n')}\n`;

// Simulated developer machine: an ambient `cursor-agent` is first on the
// parent PATH.  Every invocation is recorded and creates the log directory the
// real CLI leaves in TMPDIR.  The hermetic default PATH below must keep it
// from ever being discovered.
function writeCursorAgentStub(directory, { createLogs }) {
  fs.mkdirSync(directory, { recursive: true });
  const invocationLog = path.join(directory, 'invocations.log');
  executable(path.join(directory, 'cursor-agent'), [
    '#!/bin/sh',
    `echo "$0 $*" >> '${invocationLog}'`,
    createLogs ? 'mkdir -p "${TMPDIR:-/tmp}/cursor-agent-logs-$(id -u)"' : ':',
    'echo "cursor-agent 0.0.0-stub"',
    '',
  ].join('\n'));
  return invocationLog;
}

function invocationCount(invocationLog) {
  if (!fs.existsSync(invocationLog)) return 0;
  return fs.readFileSync(invocationLog, 'utf8').split('\n').filter(Boolean).length;
}

const AMBIENT_STUB_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ambient-cursor-agent-'));
const AMBIENT_STUB_LOG = writeCursorAgentStub(AMBIENT_STUB_ROOT, { createLogs: true });
process.env.PATH = [AMBIENT_STUB_ROOT, process.env.PATH].filter(Boolean).join(path.delimiter);
process.on('exit', () => fs.rmSync(AMBIENT_STUB_ROOT, { recursive: true, force: true }));

function invokeAt(root, args, env = {}, timeoutMs = DEFAULT_INVOKE_TIMEOUT_MS) {
  return spawnSync('bash', [path.join(root, 'bin', 'dhpk'), 'harness', ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, PATH: NODE_BASH_ONLY_PATH, DHPK_BOUNDED_REQUIRE_CGROUP: '0', DHPK_BOUNDED_ALLOW_FALLBACK: '1', ...env },
  });
}

function invoke(args, env = {}, timeoutMs = DEFAULT_INVOKE_TIMEOUT_MS) {
  return invokeAt(ROOT, args, env, timeoutMs);
}

const temporaryReceiptRoot = () => tmpDir('dhpk-harness-cli-receipts-');

// Like invokeAt, with a private receipt root.
function invokeWithReceipts(root, args, env = {}, timeoutMs) {
  return invokeAt(root, args, { DHPK_HARNESS_RECEIPT_ROOT: temporaryReceiptRoot(), ...env }, timeoutMs);
}

function parseSingleJson(stdout) {
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.strictEqual(lines.length, 1, `expected one JSON line, got ${lines.length}: ${stdout}`);
  return JSON.parse(lines[0]);
}

// Asserts the process exit status, then returns the single JSON result line.
function expectPayload(result, status) {
  assert.strictEqual(result.status, status, `${result.stderr}\n${result.stdout}`);
  return parseSingleJson(result.stdout);
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

function gitInit(root) {
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'harness-test@example.invalid']);
  git(root, ['config', 'user.name', 'Harness Test']);
}

function gitCommit(root, message, paths = ['.']) {
  git(root, ['add', ...paths]);
  git(root, ['commit', '-qm', message]);
}

const EMIT_RESULT = "process.stdout.write(`${JSON.stringify(invocation.result || { phase: null, outcome: 'INTERNAL_ERROR' })}\\n`);";

function writeHarnessEntry(root, { help = false } = {}) {
  fs.writeFileSync(path.join(root, 'harness-entry.js'), script(
    "'use strict';",
    `const { execute } = require(${JSON.stringify(path.join(ROOT, 'scripts', 'lib', 'harness'))});`,
    'const invocation = execute(process.argv.slice(2), { root: __dirname });',
    ...(help ? ['if (invocation.help) process.stdout.write(invocation.help);', `else ${EMIT_RESULT}`] : [EMIT_RESULT]),
    'process.exit(invocation.status);',
  ));
}

function writeDhpkBin(root, extraCase) {
  executable(path.join(root, 'bin', 'dhpk'), script(
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"',
    'case "${1:-}" in',
    '  harness) shift; exec node "$root/harness-entry.js" "$@" ;;',
    ...(extraCase ? [extraCase] : []),
    '  *) exit 64 ;;',
    'esac',
  ));
}

function temporaryPackageFixture({ mutateDistribution = false } = {}) {
  const root = tmpDir('dhpk-harness-package-fixture-');
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'manifests'), { recursive: true });
  fs.mkdirSync(path.join(root, 'plugins', 'dhpk-agent'), { recursive: true });
  fs.writeFileSync(path.join(root, 'manifests', 'distribution-inventory.json'), '{}\n');
  writeHarnessEntry(root, { help: true });
  writeDhpkBin(root, `  distribution) shift; ${mutateDistribution ? 'printf \'\\n\' >> "$root/plugins/dhpk-agent/provenance.json"; ' : ''}printf \'{"surface":"agent-plugin","output":"%s"}\\n\' "$root/plugins/dhpk-agent" ;;`);
  const provenance = (sourceCommit) => `${JSON.stringify({ planFingerprint: `sha256:${'1'.repeat(64)}`, sourceCommit })}\n`;
  const provenanceFile = path.join(root, 'plugins', 'dhpk-agent', 'provenance.json');
  fs.writeFileSync(provenanceFile, provenance('0'.repeat(40)));
  gitInit(root);
  gitCommit(root, 'fixture initial', ['bin/dhpk', 'harness-entry.js', 'manifests/distribution-inventory.json', 'plugins/dhpk-agent/provenance.json']);
  fs.writeFileSync(provenanceFile, provenance(git(root, ['rev-parse', 'HEAD']).trim()));
  gitCommit(root, 'fixture current', ['plugins/dhpk-agent/provenance.json']);
  return root;
}

function temporaryProbeFixture(payload, platform = 'cursor') {
  const root = tmpDir('dhpk-harness-probe-fixture-');
  const packageRoot = platform === 'agent'
    ? path.join(root, 'dist', 'on-demand', 'dhpk-agent')
    : path.join(root, 'dist', 'on-demand', 'dhpk-cursor', '.cursor-plugin');
  for (const directory of [path.join(root, 'bin'), path.join(root, 'manifests'), packageRoot, path.join(root, 'scripts', 'release')]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'manifests', 'distribution-inventory.json'), '{}\n');
  fs.writeFileSync(path.join(packageRoot, 'plugin.json'), JSON.stringify({
    name: platform === 'agent' ? 'dhpk-agent' : 'dhpk-cursor',
    version: '0.45.0',
  }) + '\n');
  fs.writeFileSync(path.join(root, 'scripts', 'release', 'consumer-platform-probe.js'), script(
    "const fs = require('node:fs');",
    "const index = process.argv.indexOf('--package-root');",
    "const packageRoot = index === -1 ? null : process.argv[index + 1];",
    "const missing = !packageRoot || !fs.existsSync(packageRoot);",
    "const configured = process.argv.includes('--execute');",
    "const source = missing ? { status: 'BLOCKED', reason: 'package manifest is missing', commands: [] } : JSON.parse(process.env.PROBE_PAYLOAD);",
    "const payload = !missing && process.env.REQUIRE_EXECUTE === '1' && !configured ? { ...source, status: 'NOT_RUN', surfaceResults: (source.surfaceResults || []).map((entry) => ({ ...entry, status: 'NOT_RUN', reasons: ['execute required'] })) } : source;",
    'process.stdout.write(JSON.stringify(payload));',
    "if (payload && payload.verdict) process.exit(['FAIL', 'BLOCKED'].includes(payload.verdict) ? 1 : 0);",
    'if (missing) process.exit(1);',
  ));
  writeHarnessEntry(root);
  writeDhpkBin(root);
  fs.writeFileSync(path.join(root, '.probe-payload.json'), JSON.stringify(payload));
  gitInit(root);
  gitCommit(root, 'probe fixture');
  return root;
}

function temporaryGateFixture(payload, inventory = '{}\n', markerPaths = []) {
  const root = fs.realpathSync(tmpDir('dhpk-harness-gate-fixture-'));
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'manifests'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts', 'release'), { recursive: true });
  fs.writeFileSync(path.join(root, 'manifests', 'distribution-inventory.json'), inventory);
  for (const relative of markerPaths) {
    const destination = path.join(root, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(path.join(ROOT, relative), destination, { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'scripts', 'release', 'consumer-gate.js'), script(
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    `const fixturePayload = ${JSON.stringify(payload)};`,
    "if (process.env.MUTATE_REQUIREMENTS_SOURCE_FILE) fs.writeFileSync(process.env.MUTATE_REQUIREMENTS_SOURCE_FILE, '{\"schema\":\"dhpk.consumer-requirements.v1\",\"selectedSurfaces\":[\"agy-plugin\"],\"checks\":[]}\\n');",
    "const surfaceIndex = args.indexOf('--surface');",
    "const selectedSurface = surfaceIndex === -1 ? null : args[surfaceIndex + 1];",
    'const payload = fixturePayload && fixturePayload.bySurface && selectedSurface',
    '  ? fixturePayload.bySurface[selectedSurface]',
    '  : fixturePayload;',
    'fs.writeFileSync(process.env.GATE_ARGS_FILE, JSON.stringify(args));',
    'if (process.env.GATE_CALLS_FILE) {',
    "  const index = args.indexOf('--requirements');",
    "  const requirementsText = index === -1 ? null : fs.readFileSync(args[index + 1], 'utf8');",
    "  const requirements = index === -1 ? null : JSON.parse(fs.readFileSync(args[index + 1], 'utf8'));",
    '  fs.appendFileSync(process.env.GATE_CALLS_FILE, `${JSON.stringify({ args, requirements, requirementsText })}\\n`);',
    '}',
    'process.stdout.write(JSON.stringify(payload));',
    "const verdict = payload && payload.acceptance && payload.acceptance.verdict;",
    "if (process.env.GATE_EXIT_BY_VERDICT === '1' && verdict) process.exitCode = ['FAIL', 'BLOCKED'].includes(verdict) ? 1 : 0;",
  ));
  writeHarnessEntry(root);
  writeDhpkBin(root);
  gitInit(root);
  gitCommit(root, 'gate fixture');
  return root;
}

// Runs a harness command against a consumer-gate fixture that replays `evidence`.
function gateRun(evidence, args, { env = {}, markers = [], inventory = '{}\n', timeout, calls = false } = {}) {
  const root = temporaryGateFixture(evidence, inventory, markers);
  const argsFile = tmpFile('dhpk-gate-args');
  const callsFile = calls ? tmpFile('dhpk-gate-calls', '.jsonl') : undefined;
  const result = invokeWithReceipts(root, args, {
    GATE_ARGS_FILE: argsFile,
    ...(calls ? { GATE_CALLS_FILE: callsFile } : {}),
    ...env,
  }, timeout);
  return { root, result, argsFile, callsFile };
}

// Consumer-gate evidence builders.
function consumerRow(surface, overrides = {}) {
  return {
    surface,
    status: 'NOT_RUN',
    stage: 'CONSUMER',
    producer: 'consumer-gate',
    adapter: { id: `${surface}-installer`, version: '1.0.0' },
    commands: [],
    environment: { network: 'disabled' },
    artifacts: [],
    diagnostics: [],
    reasons: [],
    checkedClaims: ['consumer-route'],
    installationEvidence: { status: 'PASS' },
    runtimeEvidence: { status: 'NOT_RUN' },
    ...overrides,
  };
}

function installCheck(surface, reason = 'The selected installation contract passed.', status = 'PASS') {
  return { id: `install.${surface}`, surface, kind: 'installation', reason, status, evidenceRef: `surfaceResults.${surface}.installationEvidence` };
}

function runtimeExclusion(surface, reason) {
  return { id: `runtime.${surface}`, surface, kind: 'native', reason, status: 'NOT_RUN', evidenceRef: `surfaceResults.${surface}.runtimeEvidence` };
}

function gateEvidence({ verdict = 'PASS', required, excluded = [], rows, ...extra }) {
  return {
    schemaVersion: 2,
    stage: 'CONSUMER',
    verdict,
    ...extra,
    acceptance: { verdict, requiredChecks: required, excludedChecks: excluded },
    surfaceResults: rows,
  };
}

function passingSurfaceEvidence(surface) {
  return gateEvidence({ required: [installCheck(surface)], rows: [consumerRow(surface)] });
}

function requirementCheck({ id, surface, host, capability, reason, question }) {
  return { id, surface, host, capability, trigger: 'new-host', reason, question, evidenceKind: 'contract', authorization: { authorized: false } };
}

function restrictedClaudeGateEvidence({ additionalRows = [], additionalChecks = [], additionalExclusions = [] } = {}) {
  const reason = 'Claude installation was restricted because it may write a shared cache.';
  const runtimeReason = 'Claude runtime was not executed.';
  return gateEvidence({
    verdict: 'BLOCKED',
    required: [installCheck('claude', reason, 'BLOCKED'), ...additionalChecks],
    excluded: [runtimeExclusion('claude', runtimeReason), ...additionalExclusions],
    rows: [consumerRow('claude', {
      producerSurface: 'claude',
      adapter: { id: 'claude-plugin-cli', version: '1.0.0' },
      reasons: [reason],
      installationEvidence: { status: 'BLOCKED', reason },
      runtimeEvidence: { status: 'NOT_RUN', reason: runtimeReason },
    }), ...additionalRows],
  });
}

// The selected Cursor sync installation passes beside a restricted Claude installation.
function cursorSyncBesideClaude(adapterId) {
  const runtimeReason = 'Cursor runtime was not selected.';
  return {
    additionalRows: [consumerRow('cursor-sync', {
      producerSurface: 'cursor-sync',
      adapter: { id: adapterId, version: '1.0.0' },
      runtimeEvidence: { status: 'NOT_RUN', reason: runtimeReason },
    })],
    additionalChecks: [installCheck('cursor-sync', 'The selected Cursor installation contract passed.')],
    additionalExclusions: [runtimeExclusion('cursor-sync', runtimeReason)],
  };
}

// A harness.execute context: a package fixture (or the given root) plus a private receipt root.
function harnessCtx(root) {
  const receiptRoot = temporaryReceiptRoot();
  const fixtureRoot = root === undefined ? temporaryPackageFixture() : root;
  const env = { ...process.env, DHPK_HARNESS_RECEIPT_ROOT: receiptRoot };
  return {
    receiptRoot,
    fixtureRoot,
    execute: (argv, phaseExecutor) => harness.execute(argv, { root: fixtureRoot, env, phaseExecutor }),
  };
}

const passingSurfaceResults = () => SURFACES.map((surface) => ({ surface, status: 'PASS' }));

test('dispatches every public phase and rejects unknown options before execution', () => {
  const phases = ['preflight', 'plan', 'generate', 'validate', 'test', 'probe', 'verify', 'release'];
  for (const phase of phases) {
    const result = invoke([phase, '--help']);
    assert.strictEqual(result.status, 0, `${phase}: ${result.stderr}`);
    assert.match(result.stdout, new RegExp(`dhpk harness ${phase}`));
  }

  const unknown = invoke(['preflight', '--unknown']);
  assert.strictEqual(unknown.status, 64);
  assert.match(unknown.stderr, /unknown|usage|option/i);
  assert.strictEqual(unknown.stdout.trim(), '');
});

test('test phase uses the bounded runner and emits one compact JSON result', () => {
  const receiptRoot = temporaryReceiptRoot();
  const result = invoke([
    'test',
    '--test-file',
    'tests/harness-facade-contract.test.js',
    '--task-id',
    'facade-cli-test',
    '--json',
  ], { DHPK_HARNESS_RECEIPT_ROOT: receiptRoot });
  assert.strictEqual(result.status, 0, result.stderr);
  const payload = parseSingleJson(result.stdout);
  assert.strictEqual(payload.phase, 'test');
  assert.strictEqual(payload.outcome, 'PASS');
  assert.strictEqual(payload.exitCode, 0);
  assert.ok(payload.receiptReference);
  assert.match(payload.resumeCommand, /bin\/dhpk harness test/);
  assert.strictEqual(result.stdout.includes('harness-facade-contract:'), false);
});

test('JSON and diagnostics are redacted and the receipt is linked to the result', () => {
  const receiptRoot = temporaryReceiptRoot();
  const marker = 'HARNESS_FACADE_SECRET_MARKER_123456789';
  const result = invoke([
    'preflight',
    '--diagnostic',
    `Authorization: Bearer ${marker}`,
    '--task-id',
    'facade-redaction-test',
    '--json',
  ], { DHPK_HARNESS_RECEIPT_ROOT: receiptRoot });
  const payload = parseSingleJson(result.stdout);
  assert.doesNotMatch(result.stdout, new RegExp(marker));
  assert.doesNotMatch(result.stderr, new RegExp(marker));
  assert.doesNotMatch(JSON.stringify(payload), new RegExp(marker));
  assert.ok(payload.receiptReference);
  assert.match(payload.resumeCommand, /--task-id facade-redaction-test/);
  const attemptFiles = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name === 'attempt.json' || /^\d{4}\.json$/.test(entry.name)) attemptFiles.push(file);
    }
  };
  walk(receiptRoot);
  assert.ok(attemptFiles.length >= 2, `receipt files missing under ${receiptRoot}`);
  for (const file of attemptFiles) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), new RegExp(marker));
  }
});

test('cross-phase receipt handoff is validated and operation keys replay the original attempt', () => {
  const { execute } = harnessCtx();
  let executions = 0;
  const planned = execute(['plan', '--task-id', 'handoff-task', '--operation-key', 'handoff-plan', '--json'], () => {
    executions += 1;
    return { outcome: 'PASS', requiredSurfaces: ['claude-core'] };
  });
  assert.strictEqual(planned.status, 0);
  assert.strictEqual(executions, 1);
  const plannedAttempt = attemptOf(planned.result.receiptReference);
  assert.strictEqual(plannedAttempt.operationKey, 'handoff-plan');
  assert.strictEqual(plannedAttempt.idempotencyKey, 'handoff-plan');

  const verified = execute([
    'verify', '--surface', 'agent-plugin', '--task-id', 'handoff-task',
    '--previous-receipt', planned.result.receiptReference,
    '--operation-key', 'handoff-verify', '--json',
  ], () => {
    executions += 1;
    return { outcome: 'PASS', identity: { surface: 'agent-plugin', stage: 'structural' } };
  });
  assert.strictEqual(verified.status, 0);
  assert.strictEqual(executions, 2);
  const verifiedAttempt = attemptOf(verified.result.receiptReference);
  assert.strictEqual(verifiedAttempt.previousReceipt.taskId, 'handoff-task');
  assert.strictEqual(verifiedAttempt.previousReceipt.attemptId, plannedAttempt.attemptId);
  assert.strictEqual(verifiedAttempt.previousReceipt.phase, 'plan');
  assert.strictEqual(verifiedAttempt.previousReceipt.outcome, 'PASS');

  const replay = execute([
    'verify', '--surface', 'agent-plugin', '--task-id', 'handoff-task',
    '--operation-key', 'handoff-verify', '--json',
  ], () => {
    executions += 1;
    return { outcome: 'FAIL' };
  });
  assert.strictEqual(replay.status, 0);
  assert.strictEqual(replay.result.receiptReference, verified.result.receiptReference);
  assert.strictEqual(executions, 2, 'idempotent replay must not rerun the phase');
});

test('receipt handoff mismatches are BLOCKED instead of internal failures', () => {
  const { execute } = harnessCtx(ROOT);
  const planned = execute(['plan', '--task-id', 'handoff-owner', '--json'], () => ({ outcome: 'PASS' }));
  assert.strictEqual(planned.status, 0);
  const blocked = execute([
    'verify', '--surface', 'agent-plugin', '--task-id', 'different-task',
    '--previous-receipt', planned.result.receiptReference, '--json',
  ], () => { throw new Error('phase executor must not run'); });
  assert.strictEqual(blocked.status, 2);
  assert.strictEqual(blocked.result.outcome, 'BLOCKED');
  assert.strictEqual(blocked.result.internalError, undefined);
  assert.match(blocked.result.diagnostics.join(' '), /belongs to task/i);
});

test('cross-phase handoff enforces predecessor order, eligible outcome, and surface scope', () => {
  const { execute } = harnessCtx();
  const failedPlan = execute(['plan', '--task-id', 'handoff-contract', '--attempt-id', 'failed-plan', '--json'], () => ({ outcome: 'FAIL' }));
  assert.strictEqual(failedPlan.status, 1);
  const failedOutcome = execute([
    'generate', '--surface', 'agent-plugin', '--task-id', 'handoff-contract',
    '--previous-receipt', failedPlan.result.receiptReference, '--json',
  ], () => { throw new Error('ineligible handoff must not execute'); });
  assert.strictEqual(failedOutcome.status, 2);
  assert.match(failedOutcome.result.diagnostics.join(' '), /outcome|pass|eligible/i);

  const verify = execute(['verify', '--surface', 'agent-plugin', '--task-id', 'handoff-contract', '--attempt-id', 'verify-attempt', '--json'],
    () => ({ outcome: 'PASS', identity: { surface: 'agent-plugin', planFingerprint: `sha256:${'a'.repeat(64)}` } }));
  assert.strictEqual(verify.status, 0);
  const wrongOrder = execute([
    'generate', '--surface', 'cursor-plugin', '--task-id', 'handoff-contract',
    '--previous-receipt', verify.result.receiptReference, '--json',
  ], () => { throw new Error('wrong-order handoff must not execute'); });
  assert.strictEqual(wrongOrder.status, 2);
  assert.match(wrongOrder.result.diagnostics.join(' '), /phase|order|prior/i);
});

test('idempotent replay preserves release evidence and rejects a phase mismatch', () => {
  const { execute } = harnessCtx();
  let executions = 0;
  const releaseArgs = ['release', '--task-id', 'replay-shape', '--operation-key', 'replay-shape-key', '--json'];
  const first = execute(releaseArgs, () => {
    executions += 1;
    return { outcome: 'PASS', requiredSurfaces: SURFACES, surfaceResults: passingSurfaceResults() };
  });
  assert.strictEqual(first.status, 0);
  const replay = execute(releaseArgs, () => { throw new Error('replay must not execute the phase'); });
  assert.strictEqual(replay.status, 0);
  assert.strictEqual(replay.result.phase, 'release');
  assert.deepStrictEqual(replay.result.requiredSurfaces, first.result.requiredSurfaces);
  assert.deepStrictEqual(replay.result.surfaceResults, first.result.surfaceResults);
  assert.strictEqual(executions, 1);

  const wrongPhase = execute(['plan', '--task-id', 'replay-shape', '--operation-key', 'replay-shape-key', '--json'],
    () => { throw new Error('phase mismatch must not execute'); });
  assert.strictEqual(wrongPhase.status, 2);
  assert.strictEqual(wrongPhase.result.outcome, 'BLOCKED');
  assert.match(wrongPhase.result.diagnostics.join(' '), /phase/i);
});

// A conflicting reservation owned by another attempt must block release before the phase runs.
function assertReservationBlocksRelease(key, owner, claimant) {
  const { execute, receiptRoot } = harnessCtx();
  let executions = 0;
  receipts.reserveOperationKey(receiptRoot, key, owner);
  const blocked = execute([
    'release', '--task-id', claimant.taskId, '--attempt-id', claimant.attemptId,
    '--operation-key', key, '--json',
  ], () => {
    executions += 1;
    return { outcome: 'PASS' };
  });
  assert.strictEqual(blocked.status, 2);
  assert.strictEqual(blocked.result.outcome, 'BLOCKED');
  return executions;
}

test('operation claims are reserved before a conflicting phase can execute', () => {
  const executions = assertReservationBlocksRelease(
    'reserved-before-execution',
    { taskId: 'owner-task', attemptId: 'owner-attempt' },
    { taskId: 'other-task', attemptId: 'other-attempt' },
  );
  assert.strictEqual(executions, 0, 'a conflicting operation must be blocked before phase execution');
});

test('operation reservations are exclusive even when public task and attempt IDs repeat', () => {
  const identity = { taskId: 'same-task', attemptId: 'same-attempt' };
  assert.strictEqual(assertReservationBlocksRelease('same-public-identity', identity, identity), 0);
});

test('operation replay rejects a different surface intent', () => {
  const { execute } = harnessCtx();
  let executions = 0;
  const first = execute([
    'verify', '--surface', 'agent-plugin', '--task-id', 'surface-replay',
    '--operation-key', 'surface-replay-key', '--json',
  ], () => {
    executions += 1;
    return { outcome: 'PASS', identity: { surface: 'agent-plugin' } };
  });
  assert.strictEqual(first.status, 0);
  const blocked = execute([
    'verify', '--surface', 'cursor-plugin', '--task-id', 'surface-replay',
    '--operation-key', 'surface-replay-key', '--json',
  ], () => {
    executions += 1;
    return { outcome: 'FAIL' };
  });
  assert.strictEqual(blocked.status, 2);
  assert.strictEqual(blocked.result.outcome, 'BLOCKED');
  assert.strictEqual(executions, 1);
});

test('operation replay binds requirements bytes and plural surface scope', () => {
  const { execute } = harnessCtx();
  const requirementsFile = tmpFile('dhpk-replay-requirements');
  let executions = 0;
  const phaseExecutor = (_root, parsed) => {
    executions += 1;
    const selected = parsed.surfaces || ['codex-sync'];
    return {
      outcome: 'COMPLETE',
      requiredSurfaces: selected,
      requiredRuntimeSurfaces: [],
      surfaceResults: selected.map((surface) => ({ surface, status: 'NOT_RUN' })),
    };
  };
  const requirement = (surface, id) => ({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: [surface],
    checks: [requirementCheck({
      id,
      surface,
      host: surface === 'agy-plugin' ? 'agy' : 'codex',
      capability: 'plugin-install',
      reason: `Verify ${surface} installation.`,
      question: `Does ${surface} installation satisfy the contract?`,
    })],
  });
  fs.writeFileSync(requirementsFile, `${JSON.stringify(requirement('codex-sync', 'codex-contract'))}\n`);
  const releaseWith = (selector, name, key, executor) => execute([
    'release', ...selector, '--task-id', name, '--operation-key', key, '--json',
  ], executor);
  const firstRequirements = releaseWith(['--requirements', requirementsFile], 'replay-requirements', 'replay-requirements-key', phaseExecutor);
  assert.strictEqual(firstRequirements.status, 0);

  fs.writeFileSync(requirementsFile, `${JSON.stringify(requirement('agy-plugin', 'agy-native-contract'))}\n`);
  const changedRequirements = releaseWith(['--requirements', requirementsFile], 'replay-requirements', 'replay-requirements-key',
    () => { throw new Error('changed requirements must not replay'); });
  assert.strictEqual(changedRequirements.status, 2);
  assert.strictEqual(changedRequirements.result.outcome, 'BLOCKED');
  assert.match(changedRequirements.result.diagnostics.join(' '), /intent|requirements|scope/i);
  assert.strictEqual(executions, 1);

  const firstSurfaces = releaseWith(['--surfaces', 'codex-sync'], 'replay-surfaces', 'replay-surfaces-key', phaseExecutor);
  assert.strictEqual(firstSurfaces.status, 0);
  const changedSurfaces = releaseWith(['--surfaces', 'cursor-sync'], 'replay-surfaces', 'replay-surfaces-key',
    () => { throw new Error('changed surface scope must not replay'); });
  assert.strictEqual(changedSurfaces.status, 2);
  assert.strictEqual(changedSurfaces.result.outcome, 'BLOCKED');
  assert.match(changedSurfaces.result.diagnostics.join(' '), /intent|scope/i);
  assert.strictEqual(executions, 2);
});

test('operation replay rejects an incomplete receipt envelope', () => {
  const { execute, receiptRoot, fixtureRoot } = harnessCtx();
  let executions = 0;
  const sourceCommit = git(fixtureRoot, ['rev-parse', 'HEAD']).trim();
  receipts.createAttempt({
    root: receiptRoot,
    command: 'harness release --operation-key incomplete-replay',
    phase: 'release',
    taskId: 'incomplete-replay',
    attemptId: 'attempt-1',
    sourceCommit,
    sourceTree: receipts.resolveGitTree(fixtureRoot, sourceCommit),
    targetCommit: sourceCommit,
    targetTree: receipts.resolveGitTree(fixtureRoot, sourceCommit),
    worktree: 'CLEAN',
    operationKey: 'incomplete-replay',
    identity: { operationIntent: { phase: 'release', surface: null, testFile: null } },
    outcome: 'PASS',
    lifecyclePhase: 'VERIFIED',
  });
  const blocked = execute(['release', '--task-id', 'incomplete-replay', '--operation-key', 'incomplete-replay', '--json'], () => {
    executions += 1;
    return { outcome: 'FAIL' };
  });
  assert.strictEqual(blocked.status, 2);
  assert.strictEqual(blocked.result.outcome, 'BLOCKED');
  assert.strictEqual(executions, 0);
});

test('dirty operation receipts cannot be replayed as exact checkout evidence', () => {
  const { execute, fixtureRoot } = harnessCtx();
  let executions = 0;
  const releaseArgs = ['release', '--task-id', 'dirty-replay', '--operation-key', 'dirty-replay-key', '--json'];
  fs.writeFileSync(path.join(fixtureRoot, 'dirty.txt'), 'dirty bytes\n');
  const first = execute(releaseArgs, () => {
    executions += 1;
    return { outcome: 'PASS' };
  });
  assert.strictEqual(first.status, 0);
  assert.strictEqual(first.result.worktree, 'DIRTY');
  const replay = execute(releaseArgs, () => {
    executions += 1;
    return { outcome: 'FAIL' };
  });
  assert.strictEqual(replay.status, 2);
  assert.strictEqual(replay.result.outcome, 'BLOCKED');
  assert.strictEqual(executions, 1);
  assert.match(replay.result.diagnostics.join(' '), /clean|dirty|exact/i);
});

// Runs `validate --surface agent-plugin` against the package fixture and asserts the shared artifact identity.
function validatePackageFixture(taskId) {
  const root = temporaryPackageFixture();
  const result = invokeWithReceipts(root, ['validate', '--surface', 'agent-plugin', '--task-id', taskId, '--json']);
  assert.strictEqual(result.status, 0, result.stderr);
  const payload = parseSingleJson(result.stdout);
  assert.strictEqual(payload.outcome, 'PASS');
  assert.strictEqual(payload.artifacts[0].generatedFromCommit.length, 40);
  assert.strictEqual(payload.artifacts[0].targetCommit, payload.sourceCommit);
  assert.strictEqual(payload.artifacts[0].targetTree, payload.sourceTree);
  return { root, payload };
}

test('public distribution evidence accepts a retained package from an ancestor checkout when adapter bytes pass', () => {
  const { root, payload } = validatePackageFixture('facade-package-identity');
  assert.match(JSON.stringify(payload.artifacts), /artifactFingerprint/);
  assert.match(JSON.stringify(payload.artifacts), /provenanceFingerprint/);
  const checked = receipts.validateReceipt(payload.receiptReference, {
    root,
    expectedIdentity: { surface: 'agent-plugin', stage: 'structural', producer: 'distribution-adapter' },
  });
  assert.strictEqual(checked.ok, true, checked.errors.join('; '));
});

test('package provenance keeps generated-input identity separate from final target receipt identity', () => {
  const { payload } = validatePackageFixture('facade-generated-input-identity');
  const attempt = attemptOf(payload.receiptReference);
  assert.strictEqual(attempt.targetCommit, payload.sourceCommit);
  assert.strictEqual(attempt.targetTree, payload.sourceTree);
  assert.strictEqual(attempt.generatedFromCommit, payload.artifacts[0].generatedFromCommit);
});

test('generation records post-generation DIRTY binding and blocks a previous-receipt handoff', () => {
  const root = temporaryPackageFixture({ mutateDistribution: true });
  const receiptRoot = temporaryReceiptRoot();
  const provenancePath = path.join(root, 'plugins', 'dhpk-agent', 'provenance.json');
  const cleanProvenance = fs.readFileSync(provenancePath, 'utf8');
  const generated = invokeAt(root, [
    'generate', '--surface', 'agent-plugin', '--task-id', 'facade-post-generation-dirty', '--attempt-id', 'generate-attempt', '--json',
  ], { DHPK_HARNESS_RECEIPT_ROOT: receiptRoot });
  assert.strictEqual(generated.status, 0, generated.stderr);
  const generatedPayload = parseSingleJson(generated.stdout);
  assert.strictEqual(generatedPayload.outcome, 'PASS');
  assert.strictEqual(generatedPayload.worktree, 'DIRTY');
  assert.strictEqual(attemptOf(generatedPayload.receiptReference).worktree, 'DIRTY');

  fs.writeFileSync(provenancePath, cleanProvenance);
  const handoff = invokeAt(root, [
    'verify', '--surface', 'agent-plugin', '--task-id', 'facade-post-generation-dirty',
    '--previous-receipt', generatedPayload.receiptReference, '--json',
  ], { DHPK_HARNESS_RECEIPT_ROOT: receiptRoot });
  assert.strictEqual(handoff.status, 2);
  const handoffPayload = parseSingleJson(handoff.stdout);
  assert.strictEqual(handoffPayload.outcome, 'BLOCKED');
  assert.match(handoffPayload.diagnostics.join(' '), /clean|dirty|worktree/i);
});

test('release JSON preserves the gate-configured acceptance scope at the public boundary', () => {
  const { root, result, argsFile } = gateRun(
    restrictedClaudeGateEvidence(cursorSyncBesideClaude('cursor-sync-installer')),
    ['release', '--task-id', 'facade-release-surfaces', '--json'],
    { markers: ['.claude-plugin'], inventory: repoInventory(), env: RESTRICTED_GATE_ENV, timeout: RELEASE_INVOKE_TIMEOUT_MS },
  );
  const payload = parseSingleJson(result.stdout);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(result.status, 1, `${result.stderr}\n${result.stdout}`);
  assert.strictEqual(payload.exitCode, 1);
  assert.strictEqual(payload.outcome, 'BLOCKED');
  assert.strictEqual(payload.acceptance.verdict, 'BLOCKED');
  assert.deepStrictEqual(payload.requiredSurfaces, ['claude-core', 'cursor-sync']);
  assert.deepStrictEqual(payload.requiredRuntimeSurfaces, ['claude-core']);
  assert.deepStrictEqual(payload.acceptance.requiredChecks.map((check) => check.id), [
    'install.claude-core', 'install.cursor-sync',
  ]);
  assert.deepStrictEqual(payload.acceptance.requiredChecks.map((check) => check.status), ['BLOCKED', 'PASS']);
  assert.strictEqual(payload.acceptance.requiredChecks[0].evidenceRef, 'surfaceResults.claude-core.installationEvidence');
  assert.strictEqual(payload.surfaceResults.find((row) => row.surface === 'claude-core').producerSurface, 'claude');
  const gateArgs = readJson(argsFile);
  assert.strictEqual(gateArgs[gateArgs.indexOf('--repo-root') + 1], root);
  assert.ok(gateArgs.includes('--skip-claude-reinstall'));
  assert.ok(!gateArgs.includes('--surface'));
  assert.ok(!gateArgs.includes('--requirements'));
  assert.ok(payload.requiredRuntimeSurfaces.every((surface) => payload.requiredSurfaces.includes(surface)));
  assert.strictEqual(payload.surfaceResults.length, payload.requiredSurfaces.length);
  assert.deepStrictEqual(
    payload.surfaceResults.map((entry) => entry.surface).sort(),
    [...payload.requiredSurfaces].sort(),
  );
  assert.ok(payload.surfaceResults.every((entry) => entry.stage === 'CONSUMER'));
  assert.ok(payload.surfaceResults.every((entry) => typeof entry.producer === 'string' && entry.producer.length > 0));
  const cursorSync = payload.surfaceResults.find((entry) => entry.surface === 'cursor-sync');
  assert.strictEqual(cursorSync.status, 'NOT_RUN', JSON.stringify(cursorSync));
  assert.strictEqual(cursorSync.producer, 'consumer-gate');
  assert.strictEqual(cursorSync.adapter.id, 'cursor-sync-installer');
  assert.strictEqual(result.status, payload.exitCode);
  const attempt = attemptOf(payload.receiptReference);
  const event = readJson(payload.receiptReference, 'events', '0001.json');
  assert.strictEqual(attempt.outcome, payload.outcome);
  assert.deepStrictEqual(attempt.requiredRuntimeSurfaces, payload.requiredRuntimeSurfaces);
  assert.strictEqual(attempt.artifacts.length, 2);
  assert.strictEqual(event.artifacts.length, 2);
});

test('preflight and plan receipts preserve the required runtime surface list', () => {
  const receiptRoot = temporaryReceiptRoot();
  for (const phase of ['preflight', 'plan']) {
    const result = invoke([phase, '--task-id', `facade-${phase}-runtime-list`, '--json'], {
      DHPK_HARNESS_RECEIPT_ROOT: receiptRoot,
    });
    assert.ok([0, 2].includes(result.status), `${phase}: ${result.stderr}`);
    const payload = parseSingleJson(result.stdout);
    assert.strictEqual(result.status, payload.exitCode, `${phase}: process/result exit mismatch`);
    assert.deepStrictEqual(payload.requiredRuntimeSurfaces, [
      'claude-core', 'codex-sync', 'codex-native', 'cursor-plugin',
      'agent-plugin', 'agy-plugin',
    ]);
    assert.deepStrictEqual(attemptOf(payload.receiptReference).requiredRuntimeSurfaces, payload.requiredRuntimeSurfaces);
  }
});

const completeExecutor = () => ({ outcome: 'COMPLETE', requiredSurfaces: SURFACES, surfaceResults: passingSurfaceResults() });

test('clean aggregate receipt keeps terminal lifecycle COMPLETE and target identity', () => {
  const { execute } = harnessCtx();
  const invocation = execute(['release', '--task-id', 'facade-complete-receipt', '--json'], completeExecutor);
  assert.strictEqual(invocation.status, 0);
  const payload = invocation.result;
  assert.strictEqual(payload.outcome, 'COMPLETE');
  const attempt = attemptOf(payload.receiptReference);
  const event = readJson(payload.receiptReference, 'events', '0001.json');
  assert.strictEqual(attempt.lifecyclePhase, 'COMPLETE');
  assert.strictEqual(attempt.outcome, 'COMPLETE');
  assert.strictEqual(attempt.worktree, 'CLEAN');
  assert.strictEqual(attempt.targetCommit, payload.targetCommit);
  assert.strictEqual(attempt.targetTree, payload.targetTree);
  assert.strictEqual(event.lifecyclePhase, 'COMPLETE');
  assert.strictEqual(event.outcome, 'COMPLETE');
});

test('dirty aggregate receipt cannot promote COMPLETE or omit target identity', () => {
  const { execute, fixtureRoot } = harnessCtx();
  fs.appendFileSync(path.join(fixtureRoot, 'manifests', 'distribution-inventory.json'), '\n');
  const invocation = execute(['release', '--task-id', 'facade-dirty-complete', '--json'], completeExecutor);
  assert.strictEqual(invocation.status, 2);
  assert.strictEqual(invocation.result.outcome, 'NO_SHIP');
  assert.strictEqual(invocation.result.worktree, 'DIRTY');
  const attempt = attemptOf(invocation.result.receiptReference);
  assert.strictEqual(attempt.worktree, 'DIRTY');
  assert.strictEqual(attempt.targetCommit, invocation.result.targetCommit);
  assert.strictEqual(attempt.targetTree, invocation.result.targetTree);
});

test('dirty-at-start receipt remains DIRTY when phase execution restores a clean checkout', () => {
  const { execute, fixtureRoot } = harnessCtx();
  const dirtyPath = path.join(fixtureRoot, 'dirty-before-execution.txt');
  fs.writeFileSync(dirtyPath, 'dirty before execution\n');
  const invocation = execute(['release', '--task-id', 'facade-dirty-before-clean-after', '--json'], () => {
    fs.rmSync(dirtyPath);
    return completeExecutor();
  });
  assert.strictEqual(invocation.status, 2);
  assert.strictEqual(invocation.result.outcome, 'NO_SHIP');
  assert.strictEqual(invocation.result.worktree, 'DIRTY');
  const attempt = attemptOf(invocation.result.receiptReference);
  assert.strictEqual(attempt.outcome, 'NO_SHIP');
  assert.strictEqual(attempt.worktree, 'DIRTY');
  assert.strictEqual(attempt.targetCommit, invocation.result.targetCommit);
  assert.strictEqual(attempt.targetTree, invocation.result.targetTree);
});

function temporaryCursorProbeRoot() {
  const root = fs.realpathSync(tmpDir('dhpk-harness-cursor-probe-'));
  for (const directory of ['bin', '.claude-plugin', 'manifests', path.join('scripts', 'release')]) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }
  fs.copyFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), path.join(root, '.claude-plugin', 'plugin.json'));
  fs.copyFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), path.join(root, 'manifests', 'distribution-inventory.json'));
  for (const scriptName of ['consumer-gate.js', 'consumer-platform-probe.js']) {
    const realScript = path.join(ROOT, 'scripts', 'release', scriptName);
    fs.writeFileSync(path.join(root, 'scripts', 'release', scriptName), script(
      "'use strict';",
      "const { spawnSync } = require('node:child_process');",
      `const result = spawnSync(process.execPath, [${JSON.stringify(realScript)}, ...process.argv.slice(2)], { stdio: 'inherit' });`,
      'if (result.error) process.stderr.write(`${result.error.message}\\n`);',
      'process.exitCode = result.status === null ? 1 : result.status;',
    ));
  }
  writeHarnessEntry(root);
  writeDhpkBin(root);
  fs.writeFileSync(path.join(root, '.gitignore'), '/dist/on-demand/\n');
  gitInit(root);
  gitCommit(root, 'cursor probe root');
  installBuiltPackage(root, 'agent-plugin');
  installBuiltPackage(root, 'cursor-plugin');
  return root;
}

test('probe acceptance stays separate from a runtime-unavailable surface observation', () => {
  const root = temporaryCursorProbeRoot();
  const result = invokeWithReceipts(root, ['probe', '--surface', 'cursor-plugin', '--task-id', 'facade-cursor-probe', '--json']);
  const payload = expectPayload(result, 0);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(payload.outcome, 'PASS');
  assert.strictEqual(payload.acceptance.verdict, 'PASS');
  assert.strictEqual(payload.surfaceResults.length, 1);
  const [cursorPlugin] = payload.surfaceResults;
  assert.strictEqual(cursorPlugin.surface, 'cursor-plugin');
  assert.strictEqual(cursorPlugin.status, 'UNAVAILABLE');
  assert.ok(payload.surfaceResults.every((entry) => entry.stage === 'CONSUMER'));
  assert.ok(payload.surfaceResults.every((entry) => entry.status !== 'PASS'));
  assert.strictEqual(cursorPlugin.producer, 'consumer-gate');
  assert.notStrictEqual(cursorPlugin.runtimeEvidence.status, 'PASS');
  assert.match(JSON.stringify(cursorPlugin), /Cursor|loader|unavailable/i);
  assert.ok(payload.receiptReference);
  const attempt = attemptOf(payload.receiptReference);
  assert.strictEqual(attempt.surface, 'cursor-plugin');
  assert.strictEqual(attempt.stage, 'CONSUMER');
  assert.strictEqual(attempt.producer, 'consumer-gate');
});

test('probe facade delegates the Cursor project-local sync route to the consumer gate', () => {
  const result = invokeWithReceipts(ROOT, ['probe', '--surface', 'cursor-sync', '--task-id', 'facade-cursor-sync-probe', '--json']);
  const payload = expectPayload(result, 0);
  assert.strictEqual(payload.outcome, 'PASS');
  assert.strictEqual(payload.acceptance.verdict, 'PASS');
  assert.strictEqual(payload.surfaceResults.length, 1);
  assert.strictEqual(payload.surfaceResults[0].surface, 'cursor-sync');
  assert.strictEqual(payload.surfaceResults[0].status, 'NOT_RUN');
  assert.strictEqual(payload.surfaceResults[0].producer, 'consumer-gate');
  assert.strictEqual(payload.surfaceResults[0].adapter.id, 'cursor-sync-installer');
});

test('standard Agent Plugin rejects Codex marketplace evidence without a portable loader result', () => {
  const producerPayload = {
    surfaceResults: [{
      surface: 'codex-marketplace',
      status: 'PASS',
      stage: 'CONSUMER',
      commands: [],
      environment: { network: 'disabled' },
      artifacts: [],
      diagnostics: [],
      reasons: [],
      checkedClaims: ['consumer-route'],
    }],
  };
  const root = temporaryProbeFixture(producerPayload, 'agent');
  const result = invokeWithReceipts(root, ['probe', '--surface', 'agent-plugin', '--task-id', 'facade-agent-execute', '--json'], {
    CI: '1',
    REQUIRE_EXECUTE: '1',
    PROBE_PAYLOAD: JSON.stringify(producerPayload),
  });
  assert.strictEqual(result.status, 1, result.stderr);
  const payload = parseSingleJson(result.stdout);
  assert.strictEqual(payload.surfaceResults[0].surface, 'agent-plugin');
  assert.strictEqual(payload.surfaceResults[0].status, 'FAIL');
  assert.strictEqual(payload.surfaceResults[0].producer, 'consumer-platform-probe');
  assert.strictEqual(payload.surfaceResults[0].adapter.id, 'consumer-platform-probe');
  assert.match(payload.surfaceResults[0].reasons.join('\n'), /unexpected surface|codex-marketplace/i);
});

test('probe facade preserves BLOCKED status for a missing package producer result', () => {
  const root = temporaryProbeFixture({ status: 'PASS' });
  fs.rmSync(path.join(root, 'dist', 'on-demand', 'dhpk-cursor'), { recursive: true, force: true });
  const result = invokeWithReceipts(root, ['probe', '--surface', 'cursor-plugin', '--task-id', 'facade-missing-package', '--json'], {
    PROBE_PAYLOAD: JSON.stringify({ status: 'PASS' }),
  });
  assert.strictEqual(result.status, 2, result.stderr);
  const payload = parseSingleJson(result.stdout);
  assert.strictEqual(payload.outcome, 'BLOCKED');
  assert.strictEqual(payload.surfaceResults.length, 1);
  assert.strictEqual(payload.surfaceResults[0].status, 'BLOCKED');
  assert.match(payload.diagnostics.join('\n'), /package manifest is missing/i);
});

test('probe facade fails closed for malformed or ambiguous producer evidence', () => {
  const cases = [
    {
      payload: {
        status: 'PASS',
        surfaceResults: [
          { surface: 'cursor-plugin', status: 'PASS', environment: 'local' },
          { surface: 'cursor-plugin', status: 'FAIL', environment: 'local' },
        ],
      },
      diagnostic: /exactly one surface result/i,
    },
    {
      payload: {
        status: 'UNAVAILABLE',
        surfaceResults: [{ surface: 'cursor-plugin', status: 'UNAVAILABLE', stage: 'PACKAGE', environment: 'local' }],
      },
      diagnostic: /evidence is invalid|stage/i,
    },
    {
      payload: {
        status: 'PASS',
        surfaceResults: [{
          surface: 'cursor-plugin',
          status: 'PASS',
          environment: 'local',
          planFingerprint: `sha256:${'1'.repeat(64)}`,
        }],
      },
      diagnostic: /evidence is invalid|artifact binding/i,
    },
  ];
  for (const fixture of cases) {
    const root = temporaryProbeFixture(fixture.payload);
    const result = invokeWithReceipts(root, ['probe', '--surface', 'cursor-plugin', '--task-id', 'facade-malformed-probe', '--json'], {
      PROBE_PAYLOAD: JSON.stringify(fixture.payload),
    });
    assert.strictEqual(result.status, 1, result.stderr);
    const payload = parseSingleJson(result.stdout);
    assert.strictEqual(payload.outcome, 'FAIL');
    assert.strictEqual(payload.surfaceResults.length, 1);
    assert.strictEqual(payload.surfaceResults[0].status, 'FAIL');
    assert.match(payload.diagnostics.join('\n'), fixture.diagnostic);
  }
});

test('probe facade delegates configured sync surfaces to the canonical consumer gate', () => {
  const { root, result, argsFile } = gateRun(
    {
      surfaceResults: [{
        surface: 'codex-sync',
        status: 'PASS',
        stage: 'CONSUMER',
        adapter: { id: 'codex-sync-installer', version: '1.0.0' },
        commands: [],
        environment: { network: 'disabled' },
        artifacts: [],
        diagnostics: [],
        reasons: [],
        checkedClaims: ['consumer-route'],
      }],
    },
    ['probe', '--surface', 'codex-sync', '--task-id', 'facade-codex-sync-probe', '--json'],
    { env: { CI: 'false' } },
  );
  const payload = expectPayload(result, 0);
  assert.strictEqual(payload.surfaceResults.length, 1);
  assert.strictEqual(payload.surfaceResults[0].surface, 'codex-sync');
  assert.strictEqual(payload.surfaceResults[0].stage, 'CONSUMER');
  assert.strictEqual(payload.surfaceResults[0].producer, 'consumer-gate');
  assert.deepStrictEqual(readJson(argsFile), ['--repo-root', root, '--surface', 'codex-sync', '--skip-claude-reinstall']);
});

test('probe facade preserves current BLOCKED acceptance when Claude execution is restricted', () => {
  const { root, result, argsFile } = gateRun(
    restrictedClaudeGateEvidence(),
    ['probe', '--surface', 'claude-core', '--task-id', 'facade-claude-restricted-probe', '--json'],
    { inventory: repoInventory(), env: RESTRICTED_GATE_ENV },
  );
  const payload = expectPayload(result, 1);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(payload.acceptance.verdict, 'BLOCKED');
  assert.strictEqual(payload.acceptance.requiredChecks[0].status, 'BLOCKED');
  assert.strictEqual(payload.surfaceResults[0].surface, 'claude-core');
  assert.strictEqual(payload.surfaceResults[0].status, 'NOT_RUN');
  assert.strictEqual(payload.surfaceResults[0].installationEvidence.status, 'BLOCKED');
  assert.strictEqual(payload.surfaceResults[0].runtimeEvidence.status, 'NOT_RUN');
  assert.deepStrictEqual(payload.surfaceResults[0].commands, []);
  assert.deepStrictEqual(readJson(argsFile), ['--repo-root', root, '--surface', 'claude-core', '--skip-claude-reinstall']);
});

test('configured release forwards Claude cache restriction and keeps current acceptance', () => {
  const { result, argsFile } = gateRun(
    restrictedClaudeGateEvidence(),
    ['release', '--task-id', 'configured-claude-restricted', '--json'],
    { markers: ['.claude-plugin'], inventory: repoInventory(), env: RESTRICTED_GATE_ENV, timeout: RELEASE_INVOKE_TIMEOUT_MS },
  );
  const payload = expectPayload(result, 1);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(payload.acceptance.verdict, 'BLOCKED');
  assert.deepStrictEqual(payload.requiredSurfaces, ['claude-core']);
  assert.strictEqual(payload.surfaceResults[0].surface, 'claude-core');
  assert.strictEqual(payload.surfaceResults[0].status, 'NOT_RUN');
  assert.strictEqual(payload.surfaceResults[0].installationEvidence.status, 'BLOCKED');
  assert.strictEqual(payload.surfaceResults[0].runtimeEvidence.status, 'NOT_RUN');
  assert.deepStrictEqual(payload.surfaceResults[0].commands, []);
  assert.ok(readJson(argsFile).includes('--skip-claude-reinstall'));
});

test('requirements release keeps Claude BLOCKED and independent selected cursor evidence', () => {
  const requirements = {
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['claude-core', 'cursor-sync'],
    checks: [
      requirementCheck({
        id: 'claude-installation',
        surface: 'claude-core',
        host: 'claude',
        capability: 'installation-contract',
        reason: 'Verify the selected Claude installation contract.',
        question: 'Did the Claude installation contract pass?',
      }),
      requirementCheck({
        id: 'cursor-installation',
        surface: 'cursor-sync',
        host: 'cursor',
        capability: 'installation-contract',
        reason: 'Verify the selected Cursor installation contract.',
        question: 'Did the Cursor installation contract pass?',
      }),
    ],
  };
  const requirementsFile = tmpFile('dhpk-restricted-requirements');
  fs.writeFileSync(requirementsFile, `${JSON.stringify(requirements, null, 2)}\n`);
  const { result, argsFile } = gateRun(
    restrictedClaudeGateEvidence(cursorSyncBesideClaude('cursor-sync-fixture')),
    ['release', '--requirements', requirementsFile, '--task-id', 'requirements-claude-restricted', '--json'],
    { inventory: repoInventory(), env: RESTRICTED_GATE_ENV, timeout: RELEASE_INVOKE_TIMEOUT_MS },
  );

  const payload = expectPayload(result, 1);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(payload.acceptance.verdict, 'BLOCKED');
  assert.deepStrictEqual(payload.requiredSurfaces, ['claude-core', 'cursor-sync']);
  assert.deepStrictEqual(payload.surfaceResults.map((row) => row.surface), ['claude-core', 'cursor-sync']);
  assert.strictEqual(payload.surfaceResults[0].installationEvidence.status, 'BLOCKED');
  assert.strictEqual(payload.surfaceResults[0].runtimeEvidence.status, 'NOT_RUN');
  assert.strictEqual(payload.surfaceResults[1].installationEvidence.status, 'PASS');
  assert.ok(readJson(argsFile).includes('--skip-claude-reinstall'));
});

test('probe facade canonicalizes Claude producer rows while preserving producer identity', () => {
  const requirementEvidence = {
    check1: {
      id: 'claude-installation',
      host: 'claude',
      capability: 'installation-contract',
      trigger: 'new-host',
      reason: 'Verify only the selected Claude installation contract.',
      question: 'Did the selected Claude installation contract pass?',
      requestedEvidenceKind: 'contract',
      evidenceKind: 'contract',
      authorized: false,
      checkKey: 'claude:installation-contract:contract',
      status: 'PASS',
      adapter: { id: 'consumer-gate', version: '1.0.0' },
      contractEvidence: {
        status: 'PASS',
        adapterRoute: 'consumer-gate-installation',
        reason: 'Installation evidence was observed.',
        evidenceRef: 'surfaceResults.claude.installationEvidence',
      },
    },
  };
  const installReason = 'The selected Claude installation contract passed.';
  const evidence = gateEvidence({
    required: [installCheck('claude', installReason), {
      id: 'requirement.claude-installation',
      surface: 'claude',
      kind: 'contract',
      reason: installReason,
      status: 'PASS',
      evidenceRef: 'surfaceResults.claude.requirementEvidence.check1',
    }],
    excluded: [runtimeExclusion('claude', 'Native execution was not required.')],
    rows: [consumerRow('claude', {
      producerSurface: 'claude',
      adapter: { id: 'claude-plugin-cli', version: '1.0.0' },
      requirementEvidence,
    })],
  });
  const { root, result, argsFile } = gateRun(
    evidence,
    ['probe', '--surface', 'claude-core', '--task-id', 'facade-claude-alias-probe', '--json'],
    { inventory: repoInventory(), env: { DHPK_HARNESS_ALLOW_REAL_CONSUMER_PROBE: '1' } },
  );

  const payload = expectPayload(result, 0);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(payload.acceptance.verdict, 'PASS');
  assert.strictEqual(payload.acceptance.requiredChecks[0].surface, 'claude-core');
  assert.strictEqual(payload.acceptance.requiredChecks[0].evidenceRef, 'surfaceResults.claude-core.installationEvidence');
  assert.strictEqual(payload.acceptance.excludedChecks[0].surface, 'claude-core');
  assert.strictEqual(payload.acceptance.excludedChecks[0].evidenceRef, 'surfaceResults.claude-core.runtimeEvidence');
  assert.strictEqual(payload.acceptance.requiredChecks[1].id, 'requirement.claude-installation');
  assert.strictEqual(payload.acceptance.requiredChecks[1].evidenceRef, 'surfaceResults.claude-core.requirementEvidence.check1');
  assert.strictEqual(payload.surfaceResults[0].surface, 'claude-core');
  assert.strictEqual(payload.surfaceResults[0].producerSurface, 'claude');
  assert.strictEqual(payload.surfaceResults[0].status, 'NOT_RUN');
  assert.strictEqual(payload.surfaceResults[0].runtimeEvidence.status, 'NOT_RUN');
  assert.strictEqual(
    payload.surfaceResults[0].requirementEvidence.check1.contractEvidence.evidenceRef,
    'surfaceResults.claude-core.installationEvidence',
  );
  assert.deepStrictEqual(readJson(argsFile), ['--repo-root', root, '--surface', 'claude-core']);
});

// Fixture surfaces that report an installation PASS with raw runtime NOT_RUN, as the gate emits them.
function fixtureSurfaceRows(surfaces, runtimeEvidence = { status: 'NOT_RUN' }) {
  return surfaces.map((surface) => consumerRow(surface, {
    producerSurface: surface,
    adapter: { id: `${surface}-fixture`, version: '1.0.0' },
    runtimeEvidence,
  }));
}

test('release forwards the complete requirements declaration in one consumer-gate call', () => {
  const requirements = {
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['codex-sync', 'cursor-plugin'],
    checks: [
      requirementCheck({
        id: 'codex-installation',
        surface: 'codex-sync',
        host: 'codex',
        capability: 'plugin-install',
        reason: 'Verify the selected Codex installation contract.',
        question: 'Does the selected Codex installation satisfy the contract?',
      }),
      requirementCheck({
        id: 'cursor-installation',
        surface: 'cursor-plugin',
        host: 'cursor',
        capability: 'plugin-install',
        reason: 'Verify the selected Cursor installation contract.',
        question: 'Does the selected Cursor installation satisfy the contract?',
      }),
    ],
  };
  const requirementsFile = tmpFile('dhpk-requirements');
  fs.writeFileSync(requirementsFile, `${JSON.stringify(requirements, null, 2)}\n`);
  const { result, callsFile } = gateRun(
    gateEvidence({
      required: requirements.selectedSurfaces.map((surface) => installCheck(surface)),
      rows: fixtureSurfaceRows(requirements.selectedSurfaces),
    }),
    ['release', '--requirements', requirementsFile, '--task-id', 'facade-atomic-requirements', '--json'],
    { inventory: repoInventory(), calls: true, env: { MUTATE_REQUIREMENTS_SOURCE_FILE: requirementsFile }, timeout: RELEASE_INVOKE_TIMEOUT_MS },
  );

  assert.notStrictEqual(result.status, 64, `${result.stderr}\n${result.stdout}`);
  assert.ok(fs.existsSync(callsFile), 'the consumer gate was not invoked');
  const calls = readCalls(callsFile);
  assert.strictEqual(calls.length, 1, JSON.stringify(calls));
  assert.deepStrictEqual(calls[0].requirements, requirements);
  assert.strictEqual(calls[0].args.filter((arg) => arg === '--requirements').length, 1);
  assert.ok(!calls[0].args.includes('--surface'), calls[0].args.join(' '));
  assert.notDeepStrictEqual(readJson(requirementsFile), requirements);
});

test('release derives omitted requirements scope in declaration order without rewriting input bytes', () => {
  const checks = ['cursor-sync', 'codex-sync', 'cursor-sync'].map((surface, index) => requirementCheck({
    id: `installation-${index + 1}`,
    surface,
    host: surface.startsWith('cursor') ? 'cursor' : 'codex',
    capability: 'installation-contract',
    reason: `Verify the selected ${surface} installation contract.`,
    question: `Did the selected ${surface} installation satisfy the contract?`,
  }));
  const requirements = { schema: 'dhpk.consumer-requirements.v1', checks };
  const requirementsBytes = `${JSON.stringify(requirements, null, 2)}\n`;
  const selectedSurfaces = ['cursor-sync', 'codex-sync'];
  const runtimeReason = 'Runtime evidence was not selected.';
  const requirementsFile = tmpFile('dhpk-derived-requirements');
  fs.writeFileSync(requirementsFile, requirementsBytes);
  const { result, callsFile, argsFile } = gateRun(
    gateEvidence({
      required: selectedSurfaces.map((surface) => installCheck(surface)),
      excluded: selectedSurfaces.map((surface) => runtimeExclusion(surface, runtimeReason)),
      rows: fixtureSurfaceRows(selectedSurfaces, { status: 'NOT_RUN', reason: runtimeReason }),
    }),
    ['release', '--requirements', requirementsFile, '--task-id', 'derived-requirements-scope', '--json'],
    { inventory: repoInventory(), calls: true, env: { MUTATE_REQUIREMENTS_SOURCE_FILE: requirementsFile }, timeout: RELEASE_INVOKE_TIMEOUT_MS },
  );

  const payload = expectPayload(result, 0);
  assert.deepStrictEqual(payload.requiredSurfaces, selectedSurfaces);
  const calls = readCalls(callsFile);
  assert.strictEqual(calls.length, 1, JSON.stringify(calls));
  assert.strictEqual(calls[0].requirementsText, requirementsBytes);
  assert.deepStrictEqual(calls[0].requirements, requirements);
  assert.deepStrictEqual(readJson(argsFile).filter((arg) => arg === '--requirements').length, 1);
  assert.notStrictEqual(fs.readFileSync(requirementsFile, 'utf8'), requirementsBytes, 'fixture did not exercise source-file replacement');
});

const bySurfaceEvidence = (surfaces, evidenceFor) => ({ bySurface: Object.fromEntries(surfaces.map((surface) => [surface, evidenceFor(surface)])) });

test('release aggregates current consumer-gate acceptance across all seven selected surfaces', () => {
  const evidence = bySurfaceEvidence(SURFACES, (surface) => gateEvidence({
    required: [installCheck(surface)],
    excluded: [runtimeExclusion(surface, 'Native execution was not authorized by this facade probe.')],
    rows: [consumerRow(surface, { producerSurface: surface === 'claude-core' ? 'claude' : surface })],
  }));
  const { result, callsFile } = gateRun(
    evidence,
    ['release', '--surfaces', SURFACES.join(','), '--task-id', 'facade-seven-current-surfaces', '--json'],
    { inventory: repoInventory(), calls: true, env: { DHPK_HARNESS_ALLOW_REAL_CONSUMER_PROBE: '1' }, timeout: RELEASE_INVOKE_TIMEOUT_MS },
  );
  const payload = expectPayload(result, 0);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(payload.acceptance.verdict, 'PASS');
  assert.strictEqual(payload.outcome, 'COMPLETE');
  assert.strictEqual(payload.exitCode, 0);
  assert.deepStrictEqual(payload.requiredSurfaces, SURFACES);
  assert.ok(payload.surfaceResults.every((entry) => entry.status === 'NOT_RUN'));
  assert.ok(!Object.prototype.hasOwnProperty.call(payload, 'preflight'));
  const calls = readCalls(callsFile);
  assert.strictEqual(calls.length, SURFACES.length, JSON.stringify(calls));
  assert.deepStrictEqual(calls.map((call) => call.args[call.args.indexOf('--surface') + 1]), SURFACES);
  assert.ok(calls.every((call) => call.args.includes('--surface') && !call.args.includes('--execute')));
});

test('release explicit subset limits current acceptance to the selected surfaces', () => {
  const selectedSurfaces = ['codex-sync', 'cursor-sync'];
  const { result, callsFile } = gateRun(
    bySurfaceEvidence(selectedSurfaces, passingSurfaceEvidence),
    ['release', '--surfaces', selectedSurfaces.join(','), '--task-id', 'facade-current-subset', '--json'],
    { inventory: repoInventory(), calls: true, timeout: RELEASE_INVOKE_TIMEOUT_MS },
  );
  const payload = expectPayload(result, 0);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(payload.acceptance.verdict, 'PASS');
  assert.deepStrictEqual(payload.requiredSurfaces, selectedSurfaces);
  assert.strictEqual(payload.outcome, 'COMPLETE');
  assert.strictEqual(payload.exitCode, 0);
  const calls = readCalls(callsFile);
  assert.strictEqual(calls.length, selectedSurfaces.length, JSON.stringify(calls));
  assert.deepStrictEqual(calls.map((call) => call.args[call.args.indexOf('--surface') + 1]), selectedSurfaces);
});

test('release current acceptance uses bounded coordinator and transports current mode', () => {
  const root = temporaryPackageFixture();
  fs.writeFileSync(path.join(root, 'manifests', 'distribution-inventory.json'), repoInventory());
  const coordinator = path.join(root, 'scripts', 'release', 'parallel-consumer-probes.js');
  const argsFile = tmpFile('dhpk-current-coordinator-args');
  fs.mkdirSync(path.dirname(coordinator), { recursive: true });
  fs.writeFileSync(coordinator, script(
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    'const value = (name) => args[args.indexOf(name) + 1];',
    'const surfaces = value(\'--surfaces\').split(\',\');',
    'fs.writeFileSync(process.env.BATCH_ARGS_FILE, JSON.stringify(args));',
    'const results = surfaces.map((surface, index) => ({',
    '  surface, namespace: `fixture-${surface}-${index}`, diagnostic: null,',
    '  execution: {',
    "    schemaVersion: 2, stage: 'CONSUMER', outcome: 'PASS',",
    "    acceptance: { verdict: 'PASS', requiredChecks: [{ id: `install.${surface}`, surface, kind: 'installation', reason: 'The selected installation contract passed.', status: 'PASS', evidenceRef: `surfaceResults.${surface}.installationEvidence` }], excludedChecks: [] },",
    "    surfaceResults: [{ surface, status: 'NOT_RUN', stage: 'CONSUMER', producer: 'consumer-gate', adapter: { id: `${surface}-installer`, version: '1.0.0' }, commands: [], environment: { network: 'disabled' }, artifacts: [], diagnostics: [], reasons: [], checkedClaims: ['consumer-route'], installationEvidence: { status: 'PASS' }, runtimeEvidence: { status: 'NOT_RUN' } }],",
    '  },',
    '}));',
    "process.stdout.write(JSON.stringify({ schema: 'dhpk.release-consumer-probe-batch.v1', concurrency: Number(value('--concurrency')), timeoutMs: Number(value('--timeout-ms')), wallTimeMs: 1, surfaces, results }));",
  ));
  gitCommit(root, 'fixture bounded consumer coordinator', ['manifests/distribution-inventory.json', 'scripts/release/parallel-consumer-probes.js']);
  const result = invokeWithReceipts(root, [
    'release', '--surfaces', SURFACES.join(','), '--task-id', 'facade-current-parallel', '--json',
  ], {
    CI: 'false',
    DHPK_HARNESS_ALLOW_REAL_CONSUMER_PROBE: '0',
    DHPK_HARNESS_RELEASE_PROBE_CONCURRENCY: '2',
    BATCH_ARGS_FILE: argsFile,
    GATE_ARGS_FILE: argsFile,
  }, RELEASE_INVOKE_TIMEOUT_MS);

  assert.ok(fs.existsSync(argsFile), 'current release did not use the bounded coordinator');
  const payload = parseSingleJson(result.stdout);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.deepStrictEqual(payload.requiredSurfaces, SURFACES);
  assert.deepStrictEqual(payload.surfaceResults.map((row) => row.surface), SURFACES);
  assert.strictEqual(payload.probeExecution && payload.probeExecution.mode, 'bounded-child-processes');
  assert.strictEqual(payload.probeExecution.concurrency, 2);
  assert.strictEqual(readJson(argsFile).includes('--current-acceptance'), true);
});

test('current install-only release completes when the unrequired raw runtime is unavailable', () => {
  const surface = 'cursor-sync';
  const { result, callsFile } = gateRun(
    gateEvidence({
      required: [installCheck(surface, 'The selected Cursor sync installation contract passed.')],
      rows: [consumerRow(surface, {
        status: 'UNAVAILABLE',
        adapter: { id: 'cursor-sync-installer', version: '1.0.0' },
        reasons: ['Runtime execution is not part of Cursor sync installation acceptance.'],
        runtimeEvidence: { status: 'UNAVAILABLE' },
      })],
    }),
    ['release', '--surfaces', surface, '--task-id', 'facade-cursor-sync-install-only', '--json'],
    { inventory: repoInventory(), calls: true, timeout: RELEASE_INVOKE_TIMEOUT_MS },
  );
  const payload = expectPayload(result, 0);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(payload.acceptance.verdict, 'PASS');
  assert.deepStrictEqual(payload.requiredSurfaces, [surface]);
  assert.deepStrictEqual(payload.requiredRuntimeSurfaces, []);
  assert.strictEqual(payload.surfaceResults[0].status, 'UNAVAILABLE');
  assert.strictEqual(payload.surfaceResults[0].runtimeEvidence.status, 'UNAVAILABLE');
  assert.strictEqual(payload.outcome, 'COMPLETE');
  assert.strictEqual(payload.exitCode, 0);
  assert.ok(!Object.prototype.hasOwnProperty.call(payload, 'preflight'));
  assert.strictEqual(readLines(callsFile).length, 1);
});

test('requirements files reject FIFOs, symlinks, and non-regular files without invoking the gate', () => {
  const surface = 'codex-sync';
  const root = temporaryGateFixture(passingSurfaceEvidence(surface), repoInventory());
  const requirements = tmpFile('dhpk-invalid-requirements');
  const regularTarget = track(`${requirements}.target`);
  const symlink = track(`${requirements}.symlink`);
  const fifo = track(`${requirements}.fifo`);
  const directory = track(`${requirements}.directory`);
  const gateCallsFile = tmpFile('dhpk-invalid-requirements-calls', '.jsonl');
  const gateArgsFile = tmpFile('dhpk-invalid-requirements-args');
  const receiptRoot = temporaryReceiptRoot();
  fs.writeFileSync(regularTarget, `${JSON.stringify({ schema: 'dhpk.consumer-requirements.v1', selectedSurfaces: [surface], checks: [] })}\n`);
  fs.symlinkSync(regularTarget, symlink);
  execFileSync('mkfifo', [fifo]);
  fs.mkdirSync(directory);
  const invalidPaths = [
    // Still catches an infinite FIFO open hang while giving bash+node startup
    // enough headroom under heavy machine load.
    { path: fifo, timeout: 10_000, kind: 'FIFO' },
    { path: symlink, timeout: DEFAULT_INVOKE_TIMEOUT_MS, kind: 'symlink' },
    { path: directory, timeout: DEFAULT_INVOKE_TIMEOUT_MS, kind: 'directory' },
  ];
  const failures = [];
  for (const entry of invalidPaths) {
    fs.rmSync(gateCallsFile, { force: true });
    const result = invokeAt(root, [
      'release', '--requirements', entry.path, '--task-id', `invalid-requirements-${entry.kind}`, '--json',
    ], {
      DHPK_HARNESS_RECEIPT_ROOT: receiptRoot,
      GATE_CALLS_FILE: gateCallsFile,
      GATE_ARGS_FILE: gateArgsFile,
    }, entry.timeout);
    try {
      assert.notStrictEqual(result.status, null, `${entry.kind} read exceeded the bounded timeout`);
      assert.strictEqual(result.status, 2, `${entry.kind}: ${result.stderr}\n${result.stdout}`);
      const payload = parseSingleJson(result.stdout);
      assert.strictEqual(payload.outcome, 'BLOCKED', `${entry.kind}: ${JSON.stringify(payload)}`);
      assert.match(payload.diagnostics.join(' '), /requirements|regular|fifo|symlink/i);
      assert.ok(!fs.existsSync(gateCallsFile), `${entry.kind} invoked consumer gate`);
    } catch (error) {
      failures.push(`${entry.kind}: ${error.message}`);
    }
  }
  assert.strictEqual(failures.length, 0, failures.join('\n'));
});

test('malformed current evidence redacts bearer and password canaries in both release catches', () => {
  const sensitiveStage = 'Authorization: Bearer CANARY_BEARER_853 password=CANARY_PASSWORD_853';
  const surface = 'codex-sync';
  const root = temporaryGateFixture(gateEvidence({
    required: [installCheck(surface)],
    rows: [consumerRow(surface, { status: 'PASS', stage: sensitiveStage })],
  }), repoInventory());
  const requirementsFile = tmpFile('dhpk-malformed-requirements');
  const env = {
    DHPK_HARNESS_RECEIPT_ROOT: temporaryReceiptRoot(),
    GATE_CALLS_FILE: tmpFile('dhpk-malformed-evidence-calls', '.jsonl'),
    GATE_ARGS_FILE: tmpFile('dhpk-malformed-evidence-args'),
  };
  fs.writeFileSync(requirementsFile, `${JSON.stringify({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: [surface],
    checks: [],
  })}\n`);
  const invocations = [
    ['release', '--requirements', requirementsFile, '--task-id', 'malformed-requirements-canary', '--json'],
    ['release', '--task-id', 'malformed-configured-canary', '--json'],
  ];
  for (const args of invocations) {
    const payload = expectPayload(invokeAt(root, args, env, RELEASE_INVOKE_TIMEOUT_MS), 1);
    assert.ok(['PUBLISHED_UNHEALTHY', 'BLOCKED'].includes(payload.outcome), JSON.stringify(payload));
    assert.strictEqual(payload.exitCode, 1);
    const serialized = JSON.stringify(payload);
    assert.ok(!serialized.includes('CANARY_BEARER_853'), serialized);
    assert.ok(!serialized.includes('CANARY_PASSWORD_853'), serialized);
  }
});

test('release with no configured consumer surface returns the gate scope block', () => {
  const surfaces = ['claude-core', 'codex-sync', 'codex-native', 'cursor-sync', 'agent-plugin', 'cursor-plugin', 'agy-plugin'];
  const evidence = gateEvidence({
    verdict: 'BLOCKED',
    producer: 'consumer-gate',
    adapter: { id: 'consumer-gate', version: '1.0.0' },
    required: [{
      id: 'scope.configuration',
      surface: 'consumer-scope',
      kind: 'contract',
      reason: 'No configured consumer surface exists.',
      status: 'BLOCKED',
      evidenceRef: null,
    }],
    excluded: surfaces.map((surface) => ({
      id: `scope.${surface}`,
      surface,
      kind: 'installation',
      reason: 'No configured-target marker was found.',
      status: 'NOT_CONFIGURED',
      evidenceRef: null,
    })),
    rows: [],
  });
  const { result, callsFile } = gateRun(
    evidence,
    ['release', '--task-id', 'facade-no-configured-consumer', '--json'],
    { inventory: repoInventory(), calls: true, timeout: RELEASE_INVOKE_TIMEOUT_MS },
  );
  const payload = expectPayload(result, 1);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(payload.acceptance.verdict, 'BLOCKED');
  assert.strictEqual(payload.outcome, 'BLOCKED');
  assert.deepStrictEqual(payload.requiredSurfaces, []);
  const calls = readCalls(callsFile);
  assert.strictEqual(calls.length, 1, JSON.stringify(calls));
  assert.ok(!calls[0].args.includes('--surface'), calls[0].args.join(' '));
  assert.ok(!calls[0].args.includes('--requirements'), calls[0].args.join(' '));
});

test('probe facade carries passing installation acceptance beside raw native NOT_RUN evidence', () => {
  const evidence = gateEvidence({
    runtimeVerified: false,
    required: [installCheck('codex-sync')],
    excluded: [runtimeExclusion('codex-sync', 'Native execution was not required.')],
    rows: [consumerRow('codex-sync', { producerSurface: 'codex-sync' })],
  });
  const { result } = gateRun(evidence, ['probe', '--surface', 'codex-sync', '--task-id', 'facade-acceptance-probe', '--json']);
  const payload = expectPayload(result, 0);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(payload.outcome, 'PASS');
  assert.deepStrictEqual(payload.acceptance, evidence.acceptance);
  assert.strictEqual(payload.surfaceResults[0].status, 'NOT_RUN');
  assert.strictEqual(payload.surfaceResults[0].installationEvidence.status, 'PASS');
  assert.strictEqual(payload.surfaceResults[0].runtimeEvidence.status, 'NOT_RUN');
  assert.notStrictEqual(payload.runtimeVerified, true);
});

test('probe facade maps required BLOCKED acceptance to exit 1 while preserving raw observations', () => {
  const evidence = gateEvidence({
    verdict: 'BLOCKED',
    runtimeVerified: false,
    required: [installCheck('codex-sync', 'The selected installation contract is unavailable.', 'UNAVAILABLE')],
    rows: [consumerRow('codex-sync', { producerSurface: 'codex-sync', installationEvidence: { status: 'UNAVAILABLE' } })],
  });
  const { result } = gateRun(evidence, ['probe', '--surface', 'codex-sync', '--task-id', 'facade-blocked-acceptance', '--json']);
  const payload = expectPayload(result, 1);
  assert.strictEqual(payload.schema, RESULT_SCHEMA, JSON.stringify(payload));
  assert.strictEqual(payload.outcome, 'BLOCKED');
  assert.strictEqual(payload.exitCode, 1);
  assert.deepStrictEqual(payload.acceptance, evidence.acceptance);
  assert.strictEqual(payload.surfaceResults[0].status, 'NOT_RUN');
  assert.strictEqual(payload.surfaceResults[0].installationEvidence.status, 'UNAVAILABLE');
  assert.strictEqual(payload.surfaceResults[0].runtimeEvidence.status, 'NOT_RUN');
  assert.notStrictEqual(payload.runtimeVerified, true);
});

test('probe facade routes AGY installation through the consumer gate with native NOT_RUN evidence', () => {
  const surface = 'agy-plugin';
  const evidence = gateEvidence({
    required: [installCheck(surface, 'The selected AGY installation contract passed.')],
    excluded: [runtimeExclusion(surface, 'Native AGY execution was not required.')],
    rows: [consumerRow(surface, { producerSurface: surface })],
  });
  const { result, argsFile } = gateRun(evidence, ['probe', '--surface', surface, '--task-id', 'facade-agy-install-probe', '--json']);

  const payload = expectPayload(result, 0);
  const gateArgs = readJson(argsFile);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(payload.outcome, 'PASS');
  assert.deepStrictEqual(payload.acceptance, evidence.acceptance);
  assert.strictEqual(payload.surfaceResults[0].producer, 'consumer-gate');
  assert.strictEqual(payload.surfaceResults[0].status, 'NOT_RUN');
  assert.strictEqual(payload.surfaceResults[0].installationEvidence.status, 'PASS');
  assert.strictEqual(payload.surfaceResults[0].runtimeEvidence.status, 'NOT_RUN');
  assert.ok(gateArgs.includes('--surface') && gateArgs.includes(surface), gateArgs.join(' '));
  assert.ok(!gateArgs.includes('--execute'), gateArgs.join(' '));
});

test('probe facade preserves blocked AGY project installation evidence from the consumer gate', () => {
  const surface = 'agy-plugin';
  const reason = 'The physical AGY project receipt is invalid.';
  const evidence = gateEvidence({
    verdict: 'BLOCKED',
    required: [installCheck(surface, reason, 'BLOCKED')],
    excluded: [runtimeExclusion(surface, 'Native AGY execution was not required.')],
    rows: [consumerRow(surface, {
      producerSurface: surface,
      adapter: { id: 'agy-project-direct-file', version: '1.0.0' },
      reasons: [reason],
      installationEvidence: { status: 'BLOCKED' },
    })],
  });
  const { result } = gateRun(evidence, ['probe', '--surface', surface, '--task-id', 'facade-agy-project-probe', '--json']);

  const payload = expectPayload(result, 1);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(payload.outcome, 'BLOCKED');
  assert.strictEqual(payload.exitCode, 1);
  assert.deepStrictEqual(payload.acceptance, evidence.acceptance);
  assert.strictEqual(payload.surfaceResults[0].adapter.id, 'agy-project-direct-file');
  assert.strictEqual(payload.surfaceResults[0].installationEvidence.status, 'BLOCKED');
  assert.strictEqual(payload.surfaceResults[0].runtimeEvidence.status, 'NOT_RUN');
});

test('probe facade does not trust CI=false as permission for shared consumer probes', () => {
  const result = invokeWithReceipts(ROOT, ['probe', '--surface', 'claude-core', '--task-id', 'facade-ci-false-probe', '--json'], {
    CI: 'false',
    DHPK_HARNESS_ALLOW_REAL_CONSUMER_PROBE: '',
  });
  assert.strictEqual(result.status, 1, result.stderr);
  const payload = parseSingleJson(result.stdout);
  assert.strictEqual(payload.schema, RESULT_SCHEMA);
  assert.strictEqual(payload.acceptance.verdict, 'BLOCKED');
  assert.strictEqual(payload.surfaceResults[0].status, 'NOT_RUN');
  assert.strictEqual(payload.surfaceResults[0].installationEvidence.status, 'BLOCKED');
  assert.strictEqual(payload.surfaceResults[0].runtimeEvidence.status, 'NOT_RUN');
});

test('ambient cursor-agent is never invoked by any harness case in this file', () => {
  assert.strictEqual(invocationCount(AMBIENT_STUB_LOG), 0,
    `ambient cursor-agent was invoked:\n${fs.existsSync(AMBIENT_STUB_LOG) ? fs.readFileSync(AMBIENT_STUB_LOG, 'utf8') : ''}`);
});

test('explicit per-test PATH override still exposes an owned cursor-agent stub', () => {
  const stubRoot = tmpDir('dhpk-owned-cursor-agent-');
  const ownedLog = writeCursorAgentStub(stubRoot, { createLogs: false });
  invokeWithReceipts(ROOT, ['preflight', '--task-id', 'facade-owned-cursor-stub', '--json'], {
    PATH: [stubRoot, NODE_BASH_ONLY_PATH].join(path.delimiter),
  });
  assert.ok(invocationCount(ownedLog) >= 1, 'explicit PATH override was not honored');
  assert.strictEqual(invocationCount(AMBIENT_STUB_LOG), 0);
});
run('harness-facade-cli');
