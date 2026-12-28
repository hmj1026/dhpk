'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { discoverCodexSurfaces, fingerprintDir, fingerprintPath } = require('../scripts/lib/codex-discovery');
const { exportPortableCore } = require('../scripts/lib/portable-core-export');
const preflight = require('../scripts/lib/consumer-runtime-preflight');
const receipts = require('../scripts/lib/harness-receipt');
const harness = require('../scripts/lib/harness');
const releasePreflight = require('../scripts/release/consumer-runtime-preflight');

// --- gate fingerprint algorithm ---

// The consumer gate verifies a receipt only by tree-merkle-v1 (OpenSpec
// remove-legacy-tree-fingerprints, consumer-post-install-validation delta).
// Receipts here are built by hand with an independent tree-merkle-v1 oracle; the
// frozen previous-installer receipt serves as the marker-less fixture.

const FIXTURE = path.join(__dirname, 'fixtures', 'tree-fingerprint', 'installer');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const tempDir = (label) => fs.realpathSync(makeTempDir(`dhpk-gatealg-${label}-`));
const leafDigest = (file) => crypto.createHash('sha256').update('file\0').update(fs.readFileSync(file)).digest('hex');

// `tree-merkle-v1` of a directory without links or empty directories, written
// independently of the library function.
function treeDigest(directory) {
  const digest = crypto.createHash('sha256').update('directory\0');
  for (const name of fs.readdirSync(directory).sort()) {
    const child = path.join(directory, name);
    const value = fs.statSync(child).isDirectory() ? treeDigest(child) : leafDigest(child);
    digest.update(name).update('\0').update(value).update('\0');
  }
  return digest.digest('hex');
}

function minimalPlugin() {
  const plugin = tempDir('plugin');
  fs.mkdirSync(path.join(plugin, 'manifests'), { recursive: true });
  writeJson(path.join(plugin, 'manifests', 'distribution-inventory.json'), {
    skills: [{
      id: 'sample', name: 'sample-skill', path: 'skills/sample-skill', legacy_names: [],
      lifecycle: 'promoted', surfaces: ['codex-sync'],
    }],
    supporting_assets: [],
  });
  return plugin;
}

function projectRoot() {
  const project = tempDir('project');
  fs.mkdirSync(path.join(project, '.git'));
  return project;
}

function installedProject() {
  const project = projectRoot();
  const codex = path.join(project, '.codex');
  fs.cpSync(path.join(FIXTURE, 'destination'), codex, { recursive: true });
  const receiptPath = path.join(codex, '.dhpk-installed.json');
  writeJson(receiptPath, {
    schema_version: 3,
    plugin_version: '0.0.0',
    fingerprint_algorithm: 'tree-merkle-v1',
    managed_entries: {
      skills: { 'sample-skill': { destination_fingerprint: treeDigest(path.join(codex, 'skills', 'sample-skill')) } },
      agents: {},
      supporting_assets: {},
    },
  });
  return { project, plugin: minimalPlugin(), receiptPath };
}

// A project a pre-0.69 installer left behind: no fingerprint_algorithm.
function legacyProject() {
  const project = projectRoot();
  const codex = path.join(project, '.codex');
  fs.cpSync(path.join(FIXTURE, 'destination'), codex, { recursive: true });
  const receiptPath = path.join(codex, '.dhpk-installed.json');
  fs.copyFileSync(path.join(FIXTURE, 'legacy-receipt.json'), receiptPath);
  return { project, plugin: minimalPlugin(), receiptPath };
}

function projectEntries({ project, plugin }) {
  const emptyNative = path.join(plugin, 'dist', 'plugin');
  const { project: entries } = discoverCodexSurfaces({ root: plugin, project, version: '0.0.0', nativeRoot: emptyNative });
  return entries;
}

const skillOf = (entries) => entries.find((entry) => entry.kind === 'skills' && entry.id === 'sample-skill');
const editSkill = (project) => fs.appendFileSync(path.join(project, '.codex', 'skills', 'sample-skill', 'references', 'notes.md'), 'edited\n');

test('a receipt naming tree-merkle-v1 verifies every unchanged entry', () => {
  const installed = installedProject();
  const entries = projectEntries(installed);
  assert.ok(skillOf(entries), 'the nested skill directory is discovered');
  for (const entry of entries) {
    assert.strictEqual(entry.fingerprintError, undefined, `${entry.kind}/${entry.id}`);
    assert.strictEqual(entry.owned, true, `${entry.kind}/${entry.id}`);
  }
});

test('an edited destination fails ownership under the tree recipe', () => {
  const prepared = installedProject();
  editSkill(prepared.project);
  assert.strictEqual(skillOf(projectEntries(prepared)).owned, false);
});

test('a marker-less receipt is a failed fingerprint check naming the field and the 0.70.0 boundary', () => {
  const legacy = legacyProject();
  assert.ok(!('fingerprint_algorithm' in readJson(legacy.receiptPath)));
  const entries = projectEntries(legacy);
  assert.ok(skillOf(entries));
  for (const entry of entries) {
    assert.match(entry.fingerprintError, /fingerprint_algorithm.*absent.*0\.70\.0/, `${entry.kind}/${entry.id}`);
    assert.strictEqual(entry.owned, false, `${entry.kind}/${entry.id}`);
  }
});

test('an unknown algorithm in the receipt is a failed fingerprint check naming the field and value', () => {
  const prepared = installedProject();
  const receipt = readJson(prepared.receiptPath);
  receipt.fingerprint_algorithm = 'tree-merkle-v9';
  writeJson(prepared.receiptPath, receipt);
  const entries = projectEntries(prepared);
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    assert.match(entry.fingerprintError, /fingerprint_algorithm.*tree-merkle-v9/, `${entry.kind}/${entry.id}`);
    assert.strictEqual(entry.owned, false);
  }
});

test('an entry-level legacy marker in a tree-merkle-v1 receipt fails that entry', () => {
  const prepared = installedProject();
  const receipt = readJson(prepared.receiptPath);
  receipt.managed_entries.skills['sample-skill'].fingerprint_algorithm = 'legacy';
  writeJson(prepared.receiptPath, receipt);
  const entries = projectEntries(prepared);
  const skill = skillOf(entries);
  assert.match(skill.fingerprintError, /fingerprint_algorithm.*"legacy"/);
  assert.strictEqual(skill.owned, false);
});

function nativePackage(provenance) {
  const nativeRoot = tempDir('native');
  fs.cpSync(path.join(FIXTURE, 'destination', 'skills'), path.join(nativeRoot, 'skills'), { recursive: true });
  if (provenance) writeJson(path.join(nativeRoot, 'provenance.json'), provenance);
  return nativeRoot;
}

function nativeEntries(nativeRoot) {
  const plugin = minimalPlugin();
  const project = projectRoot();
  return discoverCodexSurfaces({ root: plugin, project, version: '0.0.0', nativeRoot }).native;
}

test('a native package without provenance.json is a failed fingerprint check naming the field', () => {
  const entries = nativeEntries(nativePackage(null));
  assert.ok(entries.length > 0);
  for (const entry of entries) assert.match(entry.fingerprintError, /fingerprintAlgorithm.*absent.*0\.70\.0/);
});

test('a native package whose provenance lacks fingerprintAlgorithm fails naming the field', () => {
  const entries = nativeEntries(nativePackage({ packageVersion: '0.0.0' }));
  assert.ok(entries.length > 0);
  for (const entry of entries) assert.match(entry.fingerprintError, /fingerprintAlgorithm.*absent/);
});

test('a native package naming an unknown fingerprintAlgorithm fails naming field and value', () => {
  const entries = nativeEntries(nativePackage({ fingerprintAlgorithm: 'tree-merkle-v9' }));
  assert.ok(entries.length > 0);
  for (const entry of entries) assert.match(entry.fingerprintError, /fingerprintAlgorithm.*tree-merkle-v9/);
});

test('a project without any receipt is not a fingerprint failure', () => {
  const project = projectRoot();
  fs.cpSync(path.join(FIXTURE, 'destination'), path.join(project, '.codex'), { recursive: true });
  const entries = projectEntries({ project, plugin: minimalPlugin() });
  assert.ok(entries.length > 0);
  for (const entry of entries) assert.strictEqual(entry.fingerprintError, undefined);
});

test('fingerprintPath follows a symlinked file inside the approved roots', () => {
  const dir = tempDir('link');
  const source = path.join(dir, 'source.md');
  const link = path.join(dir, 'link.md');
  fs.writeFileSync(source, 'resource\n');
  fs.symlinkSync(source, link);
  const value = fingerprintPath(link, { allowedRoots: [dir], algorithm: 'tree-merkle-v1' });
  assert.strictEqual(value, leafDigest(source));
});

test('fingerprintPath defaults to the tree recipe and agrees with fingerprintDir and project skill discovery', () => {
  const project = projectRoot();
  const dir = path.join(project, '.codex', 'skills', 'sample-skill');
  fs.mkdirSync(path.join(dir, 'a', 'empty'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a', 'x.md'), 'x');
  fs.writeFileSync(path.join(dir, 'b.md'), 'b');
  const options = { allowedRoots: [dir] };
  const viaDefault = fingerprintPath(dir, options);
  assert.strictEqual(fingerprintPath(dir, { ...options, algorithm: 'tree-merkle-v1' }), viaDefault);
  assert.strictEqual(skillOf(projectEntries({ project, plugin: minimalPlugin() })).fingerprint, viaDefault);
  assert.strictEqual(fingerprintDir(dir), viaDefault);
});

test('fingerprintPath rejects a legacy or unknown algorithm with the version-boundary diagnostic', () => {
  const dir = tempDir('reject');
  fs.writeFileSync(path.join(dir, 'b.md'), 'b');
  for (const algorithm of ['legacy', 'nope']) {
    assert.throws(
      () => fingerprintPath(dir, { allowedRoots: [dir], algorithm }),
      new RegExp(`'algorithm'.*"${algorithm}".*0\\.70\\.0`),
      algorithm,
    );
  }
});

test('a single-file identity digest keeps sha256("file\\0" + bytes), the tree-merkle-v1 leaf', () => {
  const dir = tempDir('identity');
  const file = path.join(dir, 'hello.txt');
  fs.writeFileSync(file, 'hello\n');
  // Pinned literal: printf 'file\0hello\n' | sha256sum, captured before hashNode was removed.
  const pinned = 'e9eccd80570fc6ff6c0f1a32492ca695b0cef8cd1937cd12bee7db8db5e81052';
  assert.strictEqual(fingerprintPath(file, { allowedRoots: [dir] }), pinned);
});

// --- gate portable core discovery ---

// Codex native discovery reads the Portable Core package (dist/plugin) since
// ADR-0045 retired plugins/dhpk: its provenance must be valid for the built
// tree and invalid once a packaged file changes.

const ROOT = path.join(__dirname, '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const TEMPS = [];
process.on('exit', () => TEMPS.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function fixture() {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-portable-core-discovery-'));
  TEMPS.push(tmp);
  const nativeRoot = path.join(tmp, 'plugin');
  fs.cpSync(exportPortableCore(), nativeRoot, { recursive: true });
  const project = path.join(tmp, 'project');
  fs.mkdirSync(project);
  return { nativeRoot, project };
}

function nativeEntriesCoreDiscovery({ nativeRoot, project }) {
  return discoverCodexSurfaces({ root: ROOT, project, version: VERSION, nativeRoot }).native;
}

test('the built Portable Core package has valid, current native provenance', () => {
  const entries = nativeEntriesCoreDiscovery(fixture());
  assert.ok(entries.length > 0, 'native discovery must list the packaged skills');
  for (const entry of entries) {
    assert.strictEqual(entry.surface, 'native-experimental');
    assert.strictEqual(entry.provenance.valid, true, `${entry.id} provenance must be valid`);
    assert.strictEqual(entry.provenance.current, true, `${entry.id} provenance must be current`);
  }
});

test('a changed packaged file makes the Portable Core provenance invalid', () => {
  const paths = fixture();
  const skill = fs.readdirSync(path.join(paths.nativeRoot, 'skills')).sort()[0];
  fs.appendFileSync(path.join(paths.nativeRoot, 'skills', skill, 'SKILL.md'), '\ntampered\n');
  for (const entry of nativeEntriesCoreDiscovery(paths)) {
    assert.strictEqual(entry.provenance.valid, false, `${entry.id} provenance must be invalid`);
  }
});

test('a version mismatch makes the Portable Core provenance stale', () => {
  const paths = fixture();
  const entries = discoverCodexSurfaces({ root: ROOT, project: paths.project, version: '0.0.0-other', nativeRoot: paths.nativeRoot }).native;
  for (const entry of entries) assert.strictEqual(entry.provenance.current, false, `${entry.id} must not be current`);
});

// --- measurement cli ---

// The consumer CLI must keep context/discovery research separate from normal
// installation acceptance. These probes run in a child process with only
// stub Host commands, so the suite cannot start a real model workflow.

const CLI = path.join(ROOT, 'scripts', 'release', 'consumer-gate.js');
const RESEARCH_MODULE = path.join(ROOT, 'scripts', 'lib', 'marketplace-runtime-acceptance.js');
const MEASUREMENT_CLI_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
const HOST_COMMANDS = ['agy', 'claude', 'codex', 'cursor-agent'];

function writeEvaluatorProbe(directory) {
  const probe = path.join(directory, 'evaluator-probe.js');
  fs.writeFileSync(probe, [
    "'use strict';",
    "const fs = require('node:fs');",
    "const Module = require('node:module');",
    'const instrumented = new WeakSet();',
    'const load = Module._load;',
    'Module._load = function (request, parent, isMain) {',
    '  const value = load.apply(this, arguments);',
    '  let resolved;',
    '  try { resolved = Module._resolveFilename(request, parent, isMain); } catch (_) { return value; }',
    '  if (resolved !== process.env.DHPK_RESEARCH_MODULE_PATH',
    "    || !value || typeof value.evaluateMarketplaceRuntimeAcceptance !== 'function' || instrumented.has(value)) return value;",
    '  instrumented.add(value);',
    '  const evaluate = value.evaluateMarketplaceRuntimeAcceptance;',
    '  value.evaluateMarketplaceRuntimeAcceptance = function () {',
    "    fs.appendFileSync(process.env.DHPK_RESEARCH_CALL_LOG, 'called\\n');",
    '    return evaluate.apply(this, arguments);',
    '  };',
    '  return value;',
    '};',
  ].join('\n'), { mode: 0o600 });
  return probe;
}

function writeHostStub(directory, command) {
  const stub = path.join(directory, command);
  fs.writeFileSync(stub, [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'fs.appendFileSync(process.env.DHPK_HOST_CALL_LOG, `${JSON.stringify({ command: path.basename(process.argv[1]), args: process.argv.slice(2) })}\\n`);',
    "if (process.argv[2] === 'plugin' && process.argv[3] === 'list') {",
    "  process.stdout.write(JSON.stringify([{ id: 'dhpk@dhpk', version: process.env.DHPK_STUB_VERSION, scope: 'project', installPath: process.cwd() }]));",
    '} else {',
    "  process.stdout.write('2.1.223\\n');",
    '}',
  ].join('\n'), { mode: 0o755 });
}

function readLines(file) {
  if (!fs.existsSync(file)) return [];
  const content = fs.readFileSync(file, 'utf8').trim();
  return content ? content.split('\n') : [];
}

test('ordinary selected consumer acceptance does not run context research or a Host workflow', () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-measurement-cli-'));
  const bin = path.join(temporaryDirectory, 'bin');
  fs.mkdirSync(bin);
  const evaluatorLog = path.join(temporaryDirectory, 'evaluator.log');
  const hostCallLog = path.join(temporaryDirectory, 'host-calls.jsonl');
  const evaluatorProbe = writeEvaluatorProbe(temporaryDirectory);
  HOST_COMMANDS.forEach((command) => writeHostStub(bin, command));

  try {
    const nodePath = path.dirname(process.execPath);
    const result = spawnSync(process.execPath, [
      CLI,
      '--version', MEASUREMENT_CLI_VERSION,
      '--repo-root', ROOT,
      '--surface', 'claude-core',
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: [bin, nodePath, '/usr/bin', '/bin'].join(path.delimiter),
        CI: 'true',
        DHPK_CONSUMER_PROBE_EXECUTE: '1',
        DHPK_STUB_VERSION: MEASUREMENT_CLI_VERSION,
        DHPK_HOST_CALL_LOG: hostCallLog,
        DHPK_RESEARCH_CALL_LOG: evaluatorLog,
        DHPK_RESEARCH_MODULE_PATH: RESEARCH_MODULE,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${evaluatorProbe}`].filter(Boolean).join(' '),
      },
    });

    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.acceptance.verdict, 'PASS');
    assert.deepStrictEqual(report.acceptance.requiredChecks.map((check) => [check.id, check.status]), [
      ['install.claude', 'PASS'],
    ]);

    const selected = report.surfaceResults.find((entry) => entry.surface === 'claude');
    assert.ok(selected, 'the selected installation result is present');
    assert.ok(!selected.runtimeEvidence || selected.runtimeEvidence.status !== 'PASS');
    assert.notStrictEqual(selected.runtimeVerified, true);
    assert.ok([...report.acceptance.requiredChecks, ...report.acceptance.excludedChecks]
      .every((check) => check.kind !== 'research'));
    assert.deepStrictEqual(readLines(evaluatorLog), []);

    const hostCalls = readLines(hostCallLog).map((line) => JSON.parse(line));
    const allowedNonInferenceCalls = hostCalls.filter((call) => (
      ['--version', '--help'].includes(call.args[0])
      || (call.command === 'claude' && call.args[0] === 'plugin')
      ||(call.command === 'codex' && JSON.stringify(call.args) === JSON.stringify(['plugin', 'list', '--json', '--marketplace', 'dhpk']))
    ));
    assert.deepStrictEqual(hostCalls, allowedNonInferenceCalls, `unexpected Host/model calls: ${JSON.stringify(hostCalls)}`);
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

// --- runtime preflight ---

const COMMIT = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TREE = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const TARGET = 'cccccccccccccccccccccccccccccccccccccccc';
const TARGET_TREE = 'dddddddddddddddddddddddddddddddddddddddd';

function identity(overrides = {}) {
  return {
    taskId: 'issue-237',
    attemptId: 'attempt-1',
    sourceCommit: COMMIT,
    sourceTree: TREE,
    targetCommit: TARGET,
    targetTree: TARGET_TREE,
    worktree: 'CLEAN',
    selectedSurfaces: ['claude-core', 'codex-native'],
    requiredRuntimeSurfaces: ['claude-core', 'codex-native'],
    ...overrides,
  };
}

test('preflight identity normalizes exact head and never retains credentials', () => {
  const result = preflight.normalizePreflightIdentity({
    ...identity(),
    diagnostics: 'Authorization: Bearer super-secret and /home/private/.oauth',
    sessionFiles: ['.gemini/oauth_creds.json', '.ssh/id_rsa'],
  });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.strictEqual(result.identity.sourceCommit, COMMIT);
  assert.strictEqual(result.identity.worktree, 'CLEAN');
  assert.deepStrictEqual(result.identity.sessionFiles, ['.gemini/oauth_creds.json']);
  assert.doesNotMatch(JSON.stringify(result), /super-secret|Bearer|\/home\/private/);
});

test('runner capabilities name no removed package surface', () => {
  const capabilities = preflight.collectRunnerCapabilities({
    pathValue: '/path/that/does/not/exist',
    env: { PATH: '/path/that/does/not/exist' },
  });
  for (const removed of ['agent-plugin', 'cursor-plugin', 'agy-plugin']) {
    assert.ok(!(removed in capabilities), removed);
    assert.ok(!preflight.RUNNER_CAPABILITY_NAMES.has(removed), removed);
  }
});

test('preflight identity rejects foreign or stale exact-head evidence', () => {
  const expected = preflight.normalizePreflightIdentity(identity()).identity;
  const actual = preflight.normalizePreflightIdentity(identity({ targetTree: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' })).identity;
  const checked = preflight.comparePreflightIdentity(expected, actual);
  assert.strictEqual(checked.ok, false);
  assert.match(checked.errors.join('; '), /targetTree|target tree/i);
});

test('preflight PASS is runner readiness and cannot promote runtime completion', () => {
  const ready = preflight.createPreflightResult({
    identity: identity(),
    status: 'PASS',
    surfaces: identity().selectedSurfaces.map((surface) => ({ surface, status: 'PASS', reasonCode: 'READY' })),
    runner: { agy: { status: 'PASS', version: '0.1.0' } },
  });
  assert.strictEqual(ready.status, 'PASS');
  const aggregate = preflight.aggregatePreflight({
    preflight: ready,
    requiredRuntimeSurfaces: identity().requiredRuntimeSurfaces,
    surfaceResults: identity().requiredRuntimeSurfaces.map((surface) => ({ surface, status: 'NOT_RUN' })),
  });
  assert.notStrictEqual(aggregate.outcome, 'COMPLETE');
  assert.strictEqual(aggregate.preflightStatus, 'PASS');
  assert.strictEqual(aggregate.runtimePromoted, false);
});

test('preflight reason codes and runner metadata are bounded and redacted', () => {
  const normalized = preflight.normalizeRunnerCapabilities({
    agy: {
      status: 'BLOCKED',
      reasonCode: 'AUTH_REQUIRED',
      version: 'agy /home/private/tool',
      diagnostic: 'token=SECRET_MARKER',
      capabilities: ['token=CAPABILITY_SECRET_MARKER', '/home/private/capability'],
    },
    session: { selectedFiles: ['.gemini/oauth_creds.json'], count: 1 },
  });
  assert.strictEqual(normalized.agy.reasonCode, 'AUTH_REQUIRED');
  assert.doesNotMatch(JSON.stringify(normalized), /SECRET_MARKER|token=|\/home\/private/i);
  assert.ok(preflight.REASON_CODES.has('AUTH_REQUIRED'));
});

test('preflight reports unavailable sandbox prerequisites even when a selected surface is local', () => {
  const result = preflight.preflightForCheckout({
    identity: identity({ selectedSurfaces: ['claude-core'], requiredRuntimeSurfaces: ['claude-core'] }),
    pathValue: '/path/that/does/not/exist',
    env: { PATH: '/path/that/does/not/exist', HOME: '/tmp' },
  });
  assert.strictEqual(result.status, 'UNAVAILABLE', JSON.stringify(result));
  assert.strictEqual(result.reasonCode, 'TOOL_UNAVAILABLE', JSON.stringify(result));
  assert.strictEqual(result.surfaces[0].status, 'PASS', JSON.stringify(result));
  assert.strictEqual(result.runner.bwrap.status, 'UNAVAILABLE', JSON.stringify(result));
});

test('executable resolution skips a cross-directory symlink and accepts a contained candidate later in PATH', () => {
  if (process.platform === 'win32') return;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-preflight-path-')));
  const linkDir = path.join(root, 'links');
  const realDir = path.join(root, 'real');
  fs.mkdirSync(linkDir);
  fs.mkdirSync(realDir);
  const executable = path.join(realDir, 'client');
  fs.writeFileSync(executable, '#!/usr/bin/env sh\nexit 0\n', { mode: 0o755 });
  fs.symlinkSync(executable, path.join(linkDir, 'client'));
  try {
    assert.strictEqual(preflight.resolveExecutable('client', linkDir), null);
    assert.strictEqual(
      preflight.resolveExecutable('client', [linkDir, realDir].join(path.delimiter)),
      executable,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('controlled preflight CLI binds default target identity to the current checkout', () => {
  const root = path.join(__dirname, '..');
  const result = releasePreflight.main([
    '--root', root,
    '--task-id', 'issue-237',
    '--attempt-id', 'attempt-cli-test',
  ], { ...process.env, PATH: '/path/that/does/not/exist' });
  assert.strictEqual(result.status, 2, JSON.stringify(result));
  assert.strictEqual(result.payload.identity.targetCommit, result.payload.identity.sourceCommit, JSON.stringify(result));
  assert.strictEqual(result.payload.identity.targetTree, result.payload.identity.sourceTree, JSON.stringify(result));
  assert.doesNotMatch((result.payload.diagnostics || []).join('; '), /targetCommit|targetTree does not match/i);
});

test('a stored receipt whose preflight holds a cursor runner capability still validates', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-preflight-stored-'));
  const created = preflight.createPreflightResult({ identity: identity(), status: 'PASS' });
  const stored = {
    ...created,
    identity: { ...created.identity, sessionFiles: ['.config/cursor/auth.json'], sessionFileCount: 1 },
    runner: { cursor: { status: 'PASS', reasonCode: 'READY', sessionFiles: ['.config/cursor/auth.json'], sessionFileCount: 1 } },
  };
  try {
    const attempt = receipts.createAttempt({
      root,
      command: 'harness preflight',
      phase: 'preflight',
      taskId: 'issue-237',
      attemptId: 'attempt-1',
      sourceCommit: COMMIT,
      sourceTree: TREE,
      identity: { targetCommit: TARGET, targetTree: TARGET_TREE, worktree: 'CLEAN', preflight: stored },
      preflight: stored,
      outcome: 'PASS',
      lifecyclePhase: 'VERIFIED',
    });
    receipts.appendEvent(attempt, { outcome: 'PASS', lifecyclePhase: 'VERIFIED', preflight: stored });
    const checked = receipts.validateReceipt(attempt.path);
    assert.strictEqual(checked.ok, true, JSON.stringify(checked.errors));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('receipt binds preflight identity and release keeps runtime rows independent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-preflight-receipt-'));
  const pf = preflight.createPreflightResult({
    identity: identity(),
    status: 'PASS',
    surfaces: identity().selectedSurfaces.map((surface) => ({ surface, status: 'PASS' })),
  });
  try {
    const attempt = receipts.createAttempt({
      root,
      command: 'harness preflight',
      phase: 'preflight',
      taskId: 'issue-237',
      attemptId: 'attempt-1',
      sourceCommit: COMMIT,
      sourceTree: TREE,
      identity: { targetCommit: TARGET, targetTree: TARGET_TREE, worktree: 'CLEAN', preflight: pf },
      preflight: pf,
      outcome: 'PASS',
      lifecyclePhase: 'VERIFIED',
    });
    receipts.appendEvent(attempt, { outcome: 'PASS', lifecyclePhase: 'VERIFIED', preflight: pf });
    const checked = receipts.validateReceipt(attempt.path);
    assert.strictEqual(checked.ok, true, JSON.stringify(checked.errors));

    const foreignPreflight = JSON.parse(JSON.stringify(pf));
    foreignPreflight.identity = { ...foreignPreflight.identity, attemptId: 'attempt-foreign' };
    const foreignAttempt = receipts.createAttempt({
      root,
      command: 'harness preflight foreign',
      phase: 'preflight',
      taskId: 'issue-237',
      attemptId: 'attempt-foreign-receipt',
      sourceCommit: COMMIT,
      sourceTree: TREE,
      identity: { targetCommit: TARGET, targetTree: TARGET_TREE, worktree: 'CLEAN', preflight: foreignPreflight },
      preflight: foreignPreflight,
      outcome: 'PASS',
      lifecyclePhase: 'VERIFIED',
    });
    receipts.appendEvent(foreignAttempt, { outcome: 'PASS', lifecyclePhase: 'VERIFIED', preflight: foreignPreflight });
    const foreignChecked = receipts.validateReceipt(foreignAttempt.path);
    assert.strictEqual(foreignChecked.ok, false, JSON.stringify(foreignChecked));
    assert.match(foreignChecked.errors.join('; '), /preflight identity.*attemptId|attemptId.*match/i);

    const required = identity().requiredRuntimeSurfaces;
    const aggregate = harness.runReleaseProbes('/tmp/dhpk-fixture', identity().selectedSurfaces, required, (rootPath, parsed) => ({
      outcome: 'NOT_RUN',
      surfaceResults: [{ surface: parsed.surface, status: 'NOT_RUN', stage: 'CONSUMER', producer: 'fixture' }],
    }), { preflight: pf, expectedIdentity: identity() });
    assert.strictEqual(aggregate.outcome, 'PUBLISHED_PENDING');
    assert.strictEqual(aggregate.preflight.status, 'PASS');

    const foreign = identity({ targetTree: 'e'.repeat(40) });
    const blocked = harness.runReleaseProbes('/tmp/dhpk-fixture', identity().selectedSurfaces, required, (rootPath, parsed) => ({
      outcome: 'PASS',
      surfaceResults: [{
        surface: parsed.surface,
        status: 'PASS',
        stage: 'CONSUMER',
        producer: 'fixture',
        preflightIdentity: foreign,
      }],
    }), { preflight: pf, expectedIdentity: identity() });
    assert.strictEqual(blocked.outcome, 'BLOCKED');
    assert.match(blocked.diagnostics.join('; '), /foreign preflight|targetTree/i);

    const malformed = harness.runReleaseProbes('/tmp/dhpk-fixture', identity().selectedSurfaces, required, () => ({
      outcome: 'PASS',
      surfaceResults: [{ surface: 'claude-core', status: 'PASS', stage: 'CONSUMER', producer: 'fixture' }],
    }), { preflight: { status: 'PASS' }, expectedIdentity: identity() });
    assert.strictEqual(malformed.outcome, 'BLOCKED');
    assert.match(malformed.diagnostics.join('; '), /invalid preflight|schema|identity/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('consumer-gate-checks');
