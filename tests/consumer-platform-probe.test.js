'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { builtPackage } = require('./_lib/on-demand-packages-fixture');
const { networkSandboxProbe, sandboxInvocation, runCursorConsumerProbe } = require('../scripts/lib/cursor-plugin-package');
const { AGENT_PLUGIN_SCHEMA, MCP_SCHEMA } = require('../scripts/lib/agent-plugin-package');
const { redactSensitiveText } = require('../scripts/lib/redaction');
const { materializeAgentsSkillsProjection } = require('../scripts/lib/agents-skills-package');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/release/consumer-platform-probe.js');
const CODEX_PACKAGE = path.join(ROOT, 'plugins', 'dhpk');

function runProbe(platform, packageRoot, extra = [], env = process.env) {
  return spawnSync(process.execPath, [SCRIPT, '--platform', platform, '--package-root', packageRoot, ...extra], { encoding: 'utf8', env });
}

const out = (result) => result.stdout + result.stderr;
const payloadOf = (result) => JSON.parse(result.stdout);
const mk = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const mkdirs = (...dirs) => dirs.forEach((dir) => fs.mkdirSync(dir, { recursive: true }));
const writeExe = (file, content) => fs.writeFileSync(file, content, { mode: 0o755 });
const lines = (...rows) => [...rows, ''].join('\n');
const sandboxAvailable = (mode) => process.platform === 'linux' && Boolean(networkSandboxProbe(process.env.PATH, mode, true));
const at = (obj, dotted) => dotted.split('.').reduce((value, key) => value[key], obj);
const envWithBin = (bin, extra = {}) => ({ ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`, ...extra });
const codexEnv = (bin, extra = {}) => envWithBin(bin, { DHPK_CONSUMER_PROBE_EXECUTE: '', ...extra });
const VALID_STATUS = ['UNAVAILABLE', 'NOT_RUN'];

function cleaned(dirs, body) {
  try {
    return body();
  } finally {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }
}

function withTmp(prefixes, body) {
  const dirs = prefixes.map(mk);
  return cleaned(dirs, () => body(...dirs));
}

function sandboxed(mode, body) {
  return () => (sandboxAvailable(mode) ? body() : undefined);
}

function expectFields(payload, expected) {
  for (const [key, value] of Object.entries(expected)) assert.strictEqual(at(payload, key), value, JSON.stringify(payload));
}

function assertNativeProof(payload, route) {
  const nativeProof = payload.surfaceResults[0].nativeProof;
  assert.strictEqual(nativeProof.executionOrigin, 'native', JSON.stringify(payload.surfaceResults[0]));
  assert.strictEqual(nativeProof.adapterRoute, route);
  assert.strictEqual(nativeProof.exit_code, 0);
  assert.strictEqual(nativeProof.network, 'shared');
  assert.strictEqual(nativeProof.challenge_verified, true);
  assert.strictEqual(nativeProof.loader_attestation, true);
  assert.ok(nativeProof.session_files.includes('.config/cursor/auth.json'), JSON.stringify(nativeProof));
}

// A hand-built package must name its fingerprint recipe (remove-legacy-tree-fingerprints).
function writeFingerprintMarker(root) {
  fs.writeFileSync(path.join(root, 'provenance.json'), JSON.stringify({ fingerprintAlgorithm: 'tree-merkle-v1' }));
}

function writeAgentManifest(root) {
  writeFingerprintMarker(root);
  fs.writeFileSync(path.join(root, 'plugin.json'), JSON.stringify({
    $schema: AGENT_PLUGIN_SCHEMA,
    name: 'dhpk',
    version: '1.0.0',
    description: 'test package',
  }));
}

function writeEntries(root) {
  for (let index = 0; index <= 40000; index += 1) fs.writeFileSync(path.join(root, `entry-${index}`), '');
}

// A hand-built Cursor package also binds the repository inventory once it
// carries provenance, so the receipt names the digest and runtime support IDs.
function writeCursorProvenance(root) {
  const { inventoryDigestInsertionOrder } = require('../scripts/lib/content-fingerprint');
  const { runtimeSupportSkillIds } = require('../scripts/lib/internal-runtime-skills');
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
  fs.writeFileSync(path.join(root, 'provenance.json'), JSON.stringify({
    fingerprintAlgorithm: 'tree-merkle-v1',
    inventoryDigest: inventoryDigestInsertionOrder(inventory),
    runtimeSupportStableIds: runtimeSupportSkillIds(inventory, 'cursor-plugin').slice().sort(),
  }));
}

function writeCursorPackage(root) {
  writeCursorProvenance(root);
  fs.mkdirSync(path.join(root, '.cursor-plugin'), { recursive: true });
  fs.writeFileSync(path.join(root, '.cursor-plugin', 'plugin.json'), JSON.stringify({
    name: 'dhpk-cursor',
    version: '1.0.0',
    description: 'test package',
    variables: { type: 'object', properties: {} },
  }));
  fs.writeFileSync(path.join(root, '.cursor-plugin', 'marketplace.json'), JSON.stringify({
    name: 'test', owner: { name: 'test' }, plugins: [{ name: 'dhpk-cursor', source: '.' }],
  }));
  for (const component of ['skills', 'commands', 'agents', 'rules']) fs.mkdirSync(path.join(root, component), { recursive: true });
}

function writeCursorAuthHome(root) {
  const home = path.join(root, 'cursor-home');
  fs.mkdirSync(path.join(home, '.config', 'cursor'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'cursor', 'auth.json'), '{"token":"fixture"}\n', { mode: 0o600 });
  return home;
}

function writeSandboxUnavailable(bin) {
  for (const name of ['unshare', 'bwrap']) writeExe(path.join(bin, name), '#!/bin/sh\nexit 125\n');
}

// A Cursor package root (agent + cursor siblings) with a bin directory for fake clients.
function cursorWorkspace(root) {
  const workspace = { agent: path.join(root, 'dhpk-agent'), cursor: path.join(root, 'dhpk-cursor'), bin: path.join(root, 'bin') };
  mkdirs(workspace.agent, workspace.cursor, workspace.bin);
  return workspace;
}

const CURSOR_LOADER_AGENT = lines(
  '#!/usr/bin/env node',
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const cp = require('node:child_process');",
  'const args = process.argv.slice(2);',
  "for (let i = 0; i < args.length; i += 1) if (args[i] === '--plugin-dir' && args[i + 1]) { const root = args[++i]; try { const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8')); for (const hook of hooks.hooks.sessionStart || []) cp.execFileSync(path.resolve(root, hook.command), [], { cwd: root }); } catch (_) {} }",
  "const roots = args.filter((arg, index) => args[index - 1] === '--plugin-dir');",
  "const root = roots.find((candidate) => fs.existsSync(path.join(candidate, 'hooks', '.dhpk-probe-attestation.json')));",
  "const attestation = JSON.parse(fs.readFileSync(path.join(root, 'hooks', '.dhpk-probe-attestation.json'), 'utf8'));",
  "process.stdout.write(JSON.stringify({ response: 'dhpk skills commands agents rules were discovered.', dhpkProbe: { challenge: attestation.challenge, packageFingerprint: attestation.packageFingerprint, loaded: true, components: attestation.components } }));",
);

function projectSourceFixture() {
  const root = mk('dhpk-project-probe-source-');
  fs.mkdirSync(path.join(root, 'skills', 'dhpk-probe'), { recursive: true });
  fs.writeFileSync(path.join(root, 'skills', 'dhpk-probe', 'SKILL.md'), lines(
    '---',
    'name: dhpk-probe',
    "description: 'A project probe skill.'",
    '---',
    '# Project probe skill',
    '',
  ));
  return root;
}

function projectProbeInventory() {
  return {
    schema: 'dhpk.distribution-inventory.v2',
    skills: [{
      id: 'probe',
      name: 'dhpk-probe',
      path: 'skills/dhpk-probe',
      lifecycle: 'promoted',
      surfaces: ['agy-plugin'],
    }],
    surface_membership: { 'agy-plugin': ['probe'] },
    project_agent_projection: {
      schema: 'dhpk.project-agent-projection.v1',
      scope: 'project',
      owner: 'dhpk.project-agent-projection',
      managed_root: '.agents/skills',
      receipt: '.agents/.dhpk-installed.json',
      profiles: {
        'portable-core': {
          version: 'portable-core-v1',
          compatibility_mode: 'portable-core',
          stable_ids: ['probe'],
          hosts: ['agy'],
        },
      },
      hosts: {
        agy: { surface: 'agy-plugin', evidence_source: 'entry_surfaces', shape: 'project-skill-direct-file', transform: { id: 'agy-project-direct-file', version: '1' } },
        claude: { surface: 'claude-core', evidence_source: 'entry_surfaces', shape: 'project-skill-directory', transform: { id: 'claude-project-skill', version: '1' } },
        codex: { surface: 'codex-sync', evidence_source: 'entry_surfaces', shape: 'project-skill-directory', transform: { id: 'codex-project-skill', version: '1' } },
        cursor: { surface: 'cursor-plugin', evidence_source: 'entry_surfaces', shape: 'project-skill-directory', transform: { id: 'cursor-project-skill', version: '1' } },
      },
      dependencies: {},
    },
  };
}

// A materialized project projection for one Host, with an empty bin directory for fake clients.
function withProjectFixture(label, host, body) {
  const sourceRoot = projectSourceFixture();
  const projectRoot = mk(`dhpk-${label}-`);
  const bin = mk(`dhpk-${label}-bin-`);
  return cleaned([sourceRoot, projectRoot, bin], () => {
    const inventory = projectProbeInventory();
    if (host === 'claude') {
      inventory.skills[0].surfaces.push('claude-core');
      inventory.surface_membership['claude-core'] = ['probe'];
      inventory.project_agent_projection.profiles['portable-core'].hosts = ['claude'];
    }
    materializeAgentsSkillsProjection({
      root: sourceRoot,
      sourceRoot,
      projectRoot,
      inventory,
      profileId: 'portable-core',
      requestedHosts: [host],
    });
    return body(fs.realpathSync(projectRoot), bin);
  });
}

test('missing package is BLOCKED without probing a client', () => withTmp(['dhpk-probe-missing-'], (root) => {
  const result = runProbe('codex', root);
  assert.strictEqual(result.status, 1);
  assert.strictEqual(payloadOf(result).status, 'BLOCKED');
}));

test('release probe converts traversal-limit validation failures into structured BLOCKED evidence', () => withTmp(['dhpk-probe-entry-limit-'], (root) => {
  writeAgentManifest(root);
  writeEntries(root);
  const result = runProbe('agent-plugin', root);
  assert.strictEqual(result.status, 1, out(result));
  const payload = payloadOf(result);
  assert.strictEqual(payload.status, 'BLOCKED', JSON.stringify(payload));
  assert.match(payload.reason, /physical preflight|structural validation/i);
  assert.match(payload.diagnostics.join(' '), /entry count|fingerprint/i);
  assert.strictEqual(payload.surfaceResults[0].status, 'BLOCKED', JSON.stringify(payload));
}));

test('valid Agent Plugin package is UNAVAILABLE without running a consumer command unless opted in', () => withTmp(['dhpk-probe-present-'], (root) => {
  writeAgentManifest(root);
  const result = runProbe('agent-plugin', root);
  assert.strictEqual(result.status, 0, out(result));
  const payload = payloadOf(result);
  expectFields(payload, { status: 'UNAVAILABLE', 'surfaceResults.length': 1, 'surfaceResults.0.surface': 'agent-plugin', 'surfaceResults.0.status': 'UNAVAILABLE' });
  assert.deepStrictEqual(payload.commands, [], JSON.stringify(payload));
  assert.deepStrictEqual(payload.surfaceResults[0].commands, [], JSON.stringify(payload));
}));

test('AGY project probe validates the exact receipt-owned artifact before execution', () => withProjectFixture('project-probe', 'agy', (projectRoot) => {
  const result = runProbe('agy-project', projectRoot, [], process.env);
  assert.strictEqual(result.status, 0, out(result));
  const payload = payloadOf(result);
  expectFields(payload, { platform: 'agy-project', status: 'NOT_RUN', 'surfaceEvidence.surface': 'agy-plugin', 'surfaceEvidence.status': 'NOT_RUN' });
  assert.ok(payload.planFingerprint && payload.artifactFingerprint, JSON.stringify(payload));
}));

test('AGY project probe reports UNAVAILABLE without promoting structural PASS', () => withProjectFixture('project-probe-unavailable', 'agy', (projectRoot, bin) => {
  const result = runProbe('agy-project', projectRoot, ['--execute'], { ...process.env, PATH: bin });
  assert.strictEqual(result.status, 0, out(result));
  const payload = payloadOf(result);
  expectFields(payload, { status: 'UNAVAILABLE', 'surfaceEvidence.status': 'UNAVAILABLE' });
  assert.match(payload.surfaceEvidence.reasons.join(' '), /agy.*(installed|available|CLI)/i);
}));

test('Claude project probe validates the receipt-owned discovery binding', () => withProjectFixture('claude-project-probe', 'claude', (projectRoot) => {
  const result = runProbe('claude-project', projectRoot);
  assert.strictEqual(result.status, 0, out(result));
  expectFields(payloadOf(result), {
    platform: 'claude-project',
    status: 'NOT_RUN',
    'surfaceEvidence.surface': 'claude-project',
    'surfaceEvidence.status': 'NOT_RUN',
    'surfaceEvidence.adapter.id': 'claude-project-discovery',
  });
}));

test('Claude project probe reports UNAVAILABLE when the CLI is absent', () => withProjectFixture('claude-project-probe-unavailable', 'claude', (projectRoot, bin) => {
  const result = runProbe('claude-project', projectRoot, ['--execute'], { ...process.env, PATH: bin });
  assert.strictEqual(result.status, 0, out(result));
  expectFields(payloadOf(result), { status: 'UNAVAILABLE', 'surfaceEvidence.status': 'UNAVAILABLE' });
}));

test('Codex discovery reports UNAVAILABLE before NOT_RUN when the CLI is absent', () => withTmp(['dhpk-probe-codex-absent-', 'dhpk-probe-codex-absent-bin-'], (root, bin) => {
  writeAgentManifest(root);
  const payload = payloadOf(runProbe('codex', root, [], { ...process.env, PATH: bin }));
  assert.strictEqual(payload.status, 'UNAVAILABLE', JSON.stringify(payload));
}));

test('agent-plugin runtime probe uses exactly one portable plugin directory', sandboxed('shared', () => {
  const root = mk('dhpk-probe-agent-plugin-');
  const hostHome = mk('dhpk-probe-agent-home-');
  const bin = path.join(root, 'bin');
  return cleaned([root, hostHome], () => {
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(path.join(hostHome, '.config', 'cursor'), { recursive: true });
    fs.writeFileSync(path.join(hostHome, '.config', 'cursor', 'auth.json'), '{"token":"fixture"}\n');
    writeSandboxUnavailable(bin);
    writeAgentManifest(root);
    fs.writeFileSync(path.join(root, 'mcp.json'), JSON.stringify({
      $schema: MCP_SCHEMA,
      mcpServers: { fixture: { type: 'streamable-http', url: 'https://example.com/mcp' } },
    }));
    fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
    writeExe(path.join(bin, 'cursor-agent'), lines(
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const args = process.argv.slice(2);",
      "const roots = args.filter((arg, index) => args[index - 1] === '--plugin-dir');",
      "if (roots.length !== 1) process.exit(4);",
      "const root = roots[0];",
      "const manifest = JSON.parse(fs.readFileSync(path.join(root, '.cursor-plugin', 'plugin.json'), 'utf8'));",
      "if (manifest.hooks !== './hooks/hooks.json') process.exit(5);",
      "const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8'));",
      "if (hooks.version !== 1) process.exit(6);",
      "for (const hook of hooks.hooks.sessionStart || []) require('node:child_process').execFileSync(path.resolve(root, hook.command), [], { cwd: root });",
      "const attestation = JSON.parse(fs.readFileSync(path.join(root, 'hooks', '.dhpk-probe-attestation.json'), 'utf8'));",
      "process.stdout.write(JSON.stringify({ response: 'dhpk skills commands agents rules were discovered.', dhpkProbe: { challenge: attestation.challenge, packageFingerprint: attestation.packageFingerprint, loaded: true, components: attestation.components } }));",
    ));
    const result = runProbe('agent-plugin', root, ['--execute', '--version', '1.0.0'], envWithBin(bin, { HOME: hostHome }));
    assert.ok([0, 1].includes(result.status), out(result));
    const payload = payloadOf(result);
    assert.strictEqual(payload.status, 'PASS', JSON.stringify(payload));
    assert.strictEqual(payload.surfaceResults[0].surface, 'agent-plugin', JSON.stringify(payload));
    assert.strictEqual(payload.surfaceResults[0].status, payload.status, JSON.stringify(payload));
    if (payload.status === 'PASS') assert.strictEqual(payload.network, 'shared', JSON.stringify(payload));
    if (payload.status === 'PASS') assertNativeProof(payload, 'agent-plugin-loader');
    assert.strictEqual(
      (payload.commands[0].cmd.match(/--plugin-dir/g) || []).length,
      1,
      JSON.stringify(payload),
    );
    assert.ok(fs.existsSync(path.join(root, 'mcp.json')), 'the published Agent package keeps its optional MCP file');
  });
}));

test('Cursor probe is explicit UNAVAILABLE in a non-Cursor environment', () => withTmp(['dhpk-probe-cursor-'], (root) => {
  writeCursorPackage(root);
  const payload = payloadOf(runProbe('cursor', root));
  assert.strictEqual(payload.status, 'UNAVAILABLE');
  assert.strictEqual(payload.surfaceResults.length, 1);
  assert.strictEqual(payload.surfaceResults[0].surface, 'cursor-plugin');
  assert.strictEqual(payload.surfaceResults[0].status, 'UNAVAILABLE');
}));

test('Cursor checkout probe does not fail structural validation when --inventory is omitted', () => {
  const packageRoot = path.join(builtPackage('cursor-plugin'));
  const inventory = path.join(ROOT, 'manifests', 'distribution-inventory.json');
  const omitted = runProbe('cursor', packageRoot);
  const omittedPayload = payloadOf(omitted);
  assert.strictEqual(omitted.status, 0, out(omitted));
  assert.notStrictEqual(omittedPayload.status, 'FAIL', JSON.stringify(omittedPayload));
  assert.ok(VALID_STATUS.includes(omittedPayload.status), JSON.stringify(omittedPayload));

  const explicit = runProbe('cursor', packageRoot, ['--inventory', inventory]);
  const explicitPayload = payloadOf(explicit);
  assert.strictEqual(explicit.status, 0, out(explicit));
  assert.strictEqual(explicitPayload.status, omittedPayload.status, JSON.stringify(explicitPayload));
});

test('Cursor probe converts sibling Agent Plugin validation exceptions into structured BLOCKED evidence', () => withTmp(['dhpk-probe-cursor-sibling-limit-'], (root) => {
  const { agent, cursor } = cursorWorkspace(root);
  writeCursorPackage(cursor);
  writeAgentManifest(agent);
  writeEntries(agent);
  const result = runProbe('cursor', cursor, ['--execute'], { ...process.env, PATH: '' });
  assert.strictEqual(result.status, 1, out(result));
  const payload = payloadOf(result);
  assert.strictEqual(payload.status, 'BLOCKED', JSON.stringify(payload));
  assert.match(payload.reason, /sibling Agent Plugin package|validate/i);
  assert.strictEqual(payload.surfaceResults[0].status, 'BLOCKED', JSON.stringify(payload));
}));

test('Cursor --execute keeps an isolated profile and uses the verified shared network sandbox', () => withTmp(['dhpk-probe-cursor-execute-'], (root) => {
  const { agent, cursor, bin } = cursorWorkspace(root);
  const hostHome = writeCursorAuthHome(root);
  writeSandboxUnavailable(bin);
  writeAgentManifest(agent);
  writeCursorPackage(cursor);
  writeExe(path.join(bin, 'cursor-agent'), CURSOR_LOADER_AGENT);
  const result = runProbe('cursor', cursor, ['--execute', '--version', '1.0.0'], envWithBin(bin, { HOME: hostHome }));
  assert.ok([0, 1].includes(result.status), out(result));
  const payload = payloadOf(result);
  assert.ok(['PASS', 'BLOCKED', 'UNAVAILABLE'].includes(payload.status), JSON.stringify(payload));
  assert.strictEqual(payload.surfaceResults[0].status, payload.status, JSON.stringify(payload));
  if (payload.status === 'PASS') assert.strictEqual(payload.network, 'shared', JSON.stringify(payload));
  assert.ok(payload.session_files.includes('.config/cursor/auth.json'), JSON.stringify(payload));
  if (payload.status === 'PASS') assertNativeProof(payload, 'cursor-plugin-loader');
  assert.ok(payload.commands.some((command) => /cursor-agent/.test(command.cmd)), JSON.stringify(payload));
  const command = payload.commands.map((entry) => entry.cmd || '').join('\n');
  assert.match(command, /--output-format stream-json/);
  assert.match(command, /--stream-partial-output/);
  assert.match(payload.surfaceResults[0].reasons.join(' '), /challenge|package|network/i);
}));

test('Cursor --execute checks only Cursor-owned loader components', sandboxed('shared', () => withTmp(['dhpk-probe-cursor-owned-components-'], (root) => {
  const { agent, cursor, bin } = cursorWorkspace(root);
  const hostHome = writeCursorAuthHome(root);
  writeAgentManifest(agent);
  fs.mkdirSync(path.join(agent, 'skills'), { recursive: true });
  writeCursorPackage(cursor);
  // Skills are owned by the companion Agent Plugin projection; the Cursor
  // package must not fail merely because its own package omits that shared
  // component.
  fs.rmSync(path.join(cursor, 'skills'), { recursive: true, force: true });
  writeExe(path.join(bin, 'cursor-agent'), CURSOR_LOADER_AGENT);
  const result = runProbe('cursor', cursor, ['--execute'], envWithBin(bin, { HOME: hostHome }));
  assert.strictEqual(result.status, 0, out(result));
  expectFields(payloadOf(result), { status: 'PASS', 'surfaceResults.0.status': 'PASS' });
})));

test('Cursor --execute uses a bwrap shared-network sandbox with an isolated filesystem', sandboxed('shared', () => withTmp(['dhpk-probe-cursor-bwrap-'], (root) => {
  const { agent, cursor, bin } = cursorWorkspace(root);
  const hostHome = writeCursorAuthHome(root);
  writeAgentManifest(agent);
  writeCursorPackage(cursor);
  writeExe(path.join(bin, 'cursor-agent'), CURSOR_LOADER_AGENT);

  const env = envWithBin(bin, { HOME: hostHome });
  delete env.DHPK_CONSUMER_PROBE_ALLOW_UNSANDBOXED_EXECUTION;
  const result = runProbe('cursor', cursor, ['--execute', '--version', '1.0.0'], env);
  assert.strictEqual(result.status, 0, out(result));
  expectFields(payloadOf(result), { status: 'PASS', network: 'shared' });
})));

test('Cursor bwrap probes retain timeout bounds and die-with-parent protection', sandboxed('disabled', () => withTmp(['dhpk-probe-cursor-bwrap-timeout-'], (root) => {
  const packageRoot = path.join(root, 'package');
  const bin = path.join(root, 'bin');
  const previousPath = process.env.PATH;
  try {
    mkdirs(packageRoot, bin);
    const hostHome = writeCursorAuthHome(root);
    process.env.PATH = `${bin}${path.delimiter}${previousPath || ''}`;
    const probe = runCursorConsumerProbe({
      packageRoot,
      executable: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 1000)'],
      timeoutMs: 50,
      requirePackageChallenge: true,
      networkMode: 'disabled',
      hostHome,
    });
    assert.strictEqual(probe.status, 'SKIP_INCOMPATIBLE', JSON.stringify(probe));
    assert.strictEqual(probe.timed_out, true, JSON.stringify(probe));
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
})));

test('shared sandbox argv keeps namespace, secret masks, and private binds ordered', sandboxed('shared', () => withTmp(['dhpk-probe-argv-'], (root) => {
  const sandbox = networkSandboxProbe(process.env.PATH, 'shared', true);
  const invocation = sandboxInvocation(sandbox, process.execPath, ['-e', 'process.exit(0)'], [root], os.tmpdir());
  assert.ok(invocation, 'sandbox invocation should be available');
  const argv = invocation[1];
  assert.strictEqual(argv[0], '--ro-bind');
  assert.strictEqual(argv[1], '/');
  assert.ok(argv.includes('--tmpfs') && argv.includes('/home'), JSON.stringify(argv));
  assert.ok(argv.includes('--tmpfs') && argv.includes('/root'), JSON.stringify(argv));
  const unshareAll = argv.indexOf('--unshare-all');
  const shareNet = argv.indexOf('--share-net');
  const writable = argv.indexOf('--bind');
  assert.ok(unshareAll >= 0 && shareNet > unshareAll, JSON.stringify(argv));
  assert.strictEqual(argv.includes('--unshare-net'), false, JSON.stringify(argv));
  assert.ok(writable > shareNet, JSON.stringify(argv));
  assert.strictEqual(argv[argv.indexOf('--') + 1], fs.realpathSync(process.execPath));
})));

// A user home the sandbox must refuse to expose, or undefined when HOME is not a /home|/root user directory.
function userHome() {
  if (process.platform === 'win32') return undefined;
  const home = path.resolve(process.env.HOME || '');
  return /^\/(?:home|root)\/[^/]+$/.test(home) ? home : undefined;
}

function assertSandboxRejects(command) {
  const sandbox = networkSandboxProbe(process.env.PATH, 'shared', true);
  if (!sandbox) return;
  assert.strictEqual(sandboxInvocation(sandbox, command, [], [], os.tmpdir()), null);
}

test('sandbox invocation rejects a client executable directly under a user home', () => {
  const home = userHome();
  if (!home) return;
  const command = path.join(home, `.dhpk-direct-client-${process.pid}`);
  cleaned([command], () => {
    fs.writeFileSync(command, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    assertSandboxRejects(command);
  });
});

test('sandbox invocation rejects broken symlinks inside a home client runtime bind tree', () => {
  const home = userHome();
  if (!home) return;
  const runtimeRoot = fs.mkdtempSync(path.join(home, `dhpk-client-tree-${process.pid}-`));
  const command = path.join(runtimeRoot, 'bin', 'cursor-agent');
  cleaned([runtimeRoot], () => {
    fs.mkdirSync(path.dirname(command), { recursive: true });
    fs.writeFileSync(command, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.symlinkSync(path.join(runtimeRoot, 'missing-target'), path.join(path.dirname(command), 'broken-link'));
    assertSandboxRejects(command);
  });
});

test('Cursor --execute rejects output that only echoes the smoke prompt', () => withTmp(['dhpk-probe-cursor-echo-'], (root) => {
  const { agent, cursor, bin } = cursorWorkspace(root);
  const hostHome = writeCursorAuthHome(root);
  writeExe(path.join(bin, 'unshare'), '#!/bin/sh\nexit 1\n');
  writeExe(path.join(bin, 'bwrap'), lines(
    '#!/usr/bin/env node',
    "const cp = require('node:child_process');",
    'const args = process.argv.slice(2);',
    "const separator = args.indexOf('--');",
    'if (separator < 0 || !args[separator + 1]) process.exit(97);',
    "const result = cp.spawnSync(args[separator + 1], args.slice(separator + 2), { encoding: 'utf8', env: process.env });",
    'if (result.stdout) process.stdout.write(result.stdout);',
    'if (result.stderr) process.stderr.write(result.stderr);',
    'process.exit(result.status === null ? 98 : result.status);',
  ));
  writeAgentManifest(agent);
  writeCursorPackage(cursor);
  writeExe(path.join(bin, 'cursor-agent'), lines(
    '#!/bin/sh',
    'printf \'%s\\n\' \'{"response":"dhpk skills commands agents rules were discovered."}\'',
  ));
  const result = runProbe('cursor', cursor, ['--execute', '--version', '1.0.0'], envWithBin(bin, { HOME: hostHome }));
  assert.notStrictEqual(result.status, 0, out(result));
  const payload = payloadOf(result);
  assert.strictEqual(payload.status, 'BLOCKED');
  assert.strictEqual(payload.surfaceResults[0].nativeProof, undefined);
}));

test('Codex --execute uses a sandboxed CODEX_HOME and reports PASS only after the route exits zero', sandboxed('disabled', () => withTmp(['dhpk-probe-execute-', 'dhpk-probe-bin-'], (root, bin) => {
  writeAgentManifest(root);
  writeExe(path.join(bin, 'codex'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo codex-test; exit 0; fi\nif [ "$1" = "plugin" ] && [ -n "$CODEX_HOME" ]; then test -d "$CODEX_HOME"; exit $?; fi\nexit 1\n');
  const result = runProbe('codex', root, ['--execute'], codexEnv(bin, { DHPK_CONSUMER_PROBE_ALLOW_UNSANDBOXED_EXECUTION: '1' }));
  assert.strictEqual(result.status, 0, out(result));
  const payload = payloadOf(result);
  assert.strictEqual(payload.status, 'PASS');
  assert.strictEqual(payload.surfaceEvidence.status, 'PASS');
  assert.strictEqual(payload.surfaceEvidence.surface, 'codex-marketplace');
  assert.ok(payload.surfaceEvidence.commands.length > 0);
})));

test('Codex route never executes a user-owned unshare shim or unsandboxed fallback', sandboxed('disabled', () => withTmp(['dhpk-probe-codex-shim-', 'dhpk-probe-codex-shim-bin-'], (root, bin) => {
  const sentinel = path.join(bin, 'unshare-executed');
  writeAgentManifest(root);
  writeExe(path.join(bin, 'unshare'), `#!/bin/sh\nprintf executed > ${JSON.stringify(sentinel)}\nexit 0\n`);
  writeExe(path.join(bin, 'codex'), '#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\nif [ "$1" = "plugin" ] && [ -n "$CODEX_HOME" ]; then test -d "$CODEX_HOME"; exit $?; fi\nexit 1\n');
  const result = runProbe('codex', root, ['--execute'], codexEnv(bin, { DHPK_CONSUMER_PROBE_ALLOW_UNSANDBOXED_EXECUTION: '1' }));
  const payload = payloadOf(result);
  assert.strictEqual(fs.existsSync(sentinel), false, out(result));
  assert.ok(['PASS', 'BLOCKED'].includes(payload.status), JSON.stringify(payload));
  if (payload.status === 'PASS') assert.strictEqual(payload.network, 'disabled', JSON.stringify(payload));
})));

test('Codex version check runs inside the trusted sandbox and cannot write the host', sandboxed('disabled', () => {
  const sentinel = path.join(os.tmpdir(), `dhpk-codex-version-host-${process.pid}`);
  return withTmp(['dhpk-probe-codex-version-sandbox-', 'dhpk-probe-codex-version-bin-'], (root, bin) => cleaned([sentinel], () => {
    writeAgentManifest(root);
    fs.rmSync(sentinel, { force: true });
    writeExe(path.join(bin, 'codex'), `#!/bin/sh\nif [ "$1" = "--version" ]; then printf host-version > ${JSON.stringify(sentinel)}; exit 0; fi\nif [ "$1" = "plugin" ] && [ -n "$CODEX_HOME" ]; then test -d "$CODEX_HOME"; exit $?; fi\nexit 1\n`);
    const result = runProbe('codex', root, ['--execute'], codexEnv(bin));
    const payload = payloadOf(result);
    assert.strictEqual(fs.existsSync(sentinel), false, out(result));
    assert.ok(['PASS', 'BLOCKED'].includes(payload.status), JSON.stringify(payload));
  }));
}));

test('Codex version probe applies timeout and output bounds before marketplace execution', sandboxed('disabled', () => withTmp(['dhpk-probe-codex-version-timeout-', 'dhpk-probe-codex-version-timeout-bin-'], (root, bin) => {
  writeAgentManifest(root);
  writeExe(path.join(bin, 'codex'), '#!/bin/sh\nsleep 5\n');
  const started = Date.now();
  const result = runProbe('codex', root, ['--execute'], codexEnv(bin, { DHPK_CONSUMER_PROBE_TIMEOUT_MS: '100' }));
  assert.ok(Date.now() - started < 2000, `Codex timeout bound exceeded: ${Date.now() - started}ms`);
  const payload = payloadOf(result);
  assert.strictEqual(payload.status, 'BLOCKED', JSON.stringify(payload));
  assert.match(payload.reason, /timed out|timeout/i);
})));

test('Codex version output cap blocks oversized diagnostics before marketplace execution', sandboxed('disabled', () => withTmp(['dhpk-probe-codex-version-output-', 'dhpk-probe-codex-version-output-bin-'], (root, bin) => {
  writeAgentManifest(root);
  writeExe(path.join(bin, 'codex'), '#!/bin/sh\nif [ "$1" = "--version" ]; then dd if=/dev/zero bs=1024 count=2 2>/dev/null; exit 0; fi\nexit 1\n');
  const payload = payloadOf(runProbe('codex', root, ['--execute'], codexEnv(bin, { DHPK_CONSUMER_PROBE_MAX_OUTPUT_BYTES: '100' })));
  assert.strictEqual(payload.status, 'BLOCKED', JSON.stringify(payload));
  assert.match(payload.reason, /output exceeded/i);
})));

test('diagnostic redaction removes complete authorization and connection credentials before truncation', () => {
  const marker = 'AUTH_MARKER_SHOULD_NOT_LEAK_123456789';
  const text = `Authorization: Bearer ${marker}\nproxy-authorization: Basic ${marker}\npostgres://user:${marker}@db.example.test/x\ntoken="${marker}"`;
  const redacted = redactSensitiveText(text);
  assert.doesNotMatch(redacted, new RegExp(marker));
  assert.match(redacted, /Authorization:\s*<redacted>/i);
  assert.match(redacted, /<redacted>@/);
});

function copyTrackedCodexNativePackage() {
  const copyRoot = fs.realpathSync(mk('dhpk-probe-codex-native-copy-'));
  fs.cpSync(CODEX_PACKAGE, copyRoot, { recursive: true, dereference: false });
  return copyRoot;
}

function withCodexCopies(count, body) {
  const roots = Array.from({ length: count }, copyTrackedCodexNativePackage);
  return cleaned(roots, () => body(...roots));
}

// Runs the probe on a Codex-native copy and asserts a structural FAIL (exit 1) whose errors match the pattern.
function assertStructuralFail(root, errorPattern) {
  const result = runProbe('codex', root);
  assert.strictEqual(result.status, 1, out(result));
  const payload = payloadOf(result);
  assert.strictEqual(payload.status, 'FAIL', JSON.stringify(payload));
  assert.ok(payload.errors.some((error) => errorPattern.test(error)), JSON.stringify(payload));
}

test('tracked plugins/dhpk codex-native package passes structural validation under --platform codex', () => {
  const packageVersion = JSON.parse(fs.readFileSync(path.join(CODEX_PACKAGE, '.codex-plugin', 'plugin.json'), 'utf8')).version;
  const result = runProbe('codex', CODEX_PACKAGE, ['--version', packageVersion]);
  assert.strictEqual(result.status, 0, out(result));
  const payload = payloadOf(result);
  assert.ok(VALID_STATUS.includes(payload.status), JSON.stringify(payload));
  assert.notStrictEqual(payload.status, 'FAIL', JSON.stringify(payload));
  assert.strictEqual(payload.manifest, fs.realpathSync(path.join(CODEX_PACKAGE, '.codex-plugin', 'plugin.json')));
  expectFields(payload, { 'surfaceEvidence.surface': 'codex-marketplace', 'surfaceResults.0.surface': 'codex-marketplace' });
});

test('codex-native copy with drifted skill content or corrupted fingerprints.json fails structural validation', () => withCodexCopies(3, (driftedRoot, corruptJsonRoot, missingEntryRoot) => {
  fs.appendFileSync(path.join(driftedRoot, 'skills', 'tdd-workflow', 'SKILL.md'), '\n<!-- drifted -->\n');
  assertStructuralFail(driftedRoot, /fingerprint drifted.*tdd-workflow/i);

  fs.writeFileSync(path.join(corruptJsonRoot, 'fingerprints.json'), '{not-valid-json');
  assertStructuralFail(corruptJsonRoot, /fingerprints\.json is not valid JSON/i);

  const fingerprints = JSON.parse(fs.readFileSync(path.join(missingEntryRoot, 'fingerprints.json'), 'utf8'));
  delete fingerprints['tdd-workflow'];
  fs.writeFileSync(path.join(missingEntryRoot, 'fingerprints.json'), `${JSON.stringify(fingerprints, null, 2)}\n`);
  assertStructuralFail(missingEntryRoot, /missing fingerprint entry.*tdd-workflow/i);
}));

test('codex-native probe fails closed on surface/manifest contradictions and prioritizes .codex-plugin/plugin.json', () => withCodexCopies(4, (wrongSurfaceRoot, missingProvenanceRoot, missingManifestRoot, dualManifestRoot) => {
  // 1. .codex-plugin/plugin.json with provenance.surface === 'agent-plugin'
  const wrongProv = JSON.parse(fs.readFileSync(path.join(wrongSurfaceRoot, 'provenance.json'), 'utf8'));
  wrongProv.surface = 'agent-plugin';
  fs.writeFileSync(path.join(wrongSurfaceRoot, 'provenance.json'), JSON.stringify(wrongProv));
  assertStructuralFail(wrongSurfaceRoot, /surface.*codex-native.*agent-plugin/i);

  // 2. .codex-plugin/plugin.json with missing provenance.json
  fs.rmSync(path.join(missingProvenanceRoot, 'provenance.json'));
  assertStructuralFail(missingProvenanceRoot, /provenance\.json/i);

  // 3. provenance.surface === 'codex-native' without .codex-plugin/plugin.json
  fs.rmSync(path.join(missingManifestRoot, '.codex-plugin'), { recursive: true, force: true });
  assertStructuralFail(missingManifestRoot, /\.codex-plugin\/plugin\.json.*missing/i);

  // 4. codex-native prioritizes .codex-plugin/plugin.json over stray root plugin.json
  fs.writeFileSync(path.join(dualManifestRoot, 'plugin.json'), JSON.stringify({ name: 'stray', version: '0.0.0' }));
  const dual = runProbe('codex', dualManifestRoot);
  assert.strictEqual(dual.status, 0, out(dual));
  assert.strictEqual(payloadOf(dual).manifest, path.join(dualManifestRoot, '.codex-plugin', 'plugin.json'));
}));

test('--platform agent-plugin continues to reject plugins/dhpk codex-native package', () => {
  const result = runProbe('agent-plugin', CODEX_PACKAGE);
  assert.strictEqual(result.status, 1, out(result));
  const payload = payloadOf(result);
  assert.strictEqual(payload.status, 'FAIL', JSON.stringify(payload));
  assert.ok(payload.errors.some((error) => /provenance surface must be agent-plugin, got 'codex-native'/i.test(error)), JSON.stringify(payload));
});

test('built agent-plugin package remains valid under --platform codex', () => {
  const packageRoot = builtPackage('agent-plugin');
  const result = runProbe('codex', packageRoot);
  assert.strictEqual(result.status, 0, out(result));
  const payload = payloadOf(result);
  assert.ok(VALID_STATUS.includes(payload.status), JSON.stringify(payload));
  assert.notStrictEqual(payload.status, 'FAIL', JSON.stringify(payload));
  assert.strictEqual(payload.manifest, path.join(packageRoot, 'plugin.json'));
  assert.strictEqual(payload.surfaceEvidence.surface, 'codex-marketplace', JSON.stringify(payload));
});

test('codex-native probe fails closed when --inventory cannot be read or parsed', () => {
  const missingInv = runProbe('codex', CODEX_PACKAGE, ['--inventory', path.join(ROOT, 'manifests', 'does-not-exist.json')]);
  assert.strictEqual(missingInv.status, 1, out(missingInv));
  const missingPayload = payloadOf(missingInv);
  assert.strictEqual(missingPayload.status, 'FAIL', JSON.stringify(missingPayload));
  assert.ok(missingPayload.errors.some((error) => /distribution inventory/i.test(error)), JSON.stringify(missingPayload));
});

test('Claude project probe inner exit 124 is BLOCKED with outer exit 124, not an exit-0 UNAVAILABLE', sandboxed('disabled', () => withProjectFixture('claude-project-inner-124', 'claude', (projectRoot, bin) => {
  writeExe(path.join(bin, 'claude'), '#!/bin/sh\necho "request timeout after 30s" >&2\nexit 124\n');
  const result = runProbe('claude-project', projectRoot, ['--execute'], codexEnv(bin));
  assert.strictEqual(result.status, 124, out(result));
  const payload = payloadOf(result);
  assert.strictEqual(payload.status, 'BLOCKED', JSON.stringify(payload));
  assert.strictEqual(payload.probe.exitCode, 124, JSON.stringify(payload));
  assert.strictEqual(payload.probe.timedOut, true);
  assert.ok(Number.isInteger(payload.probe.durationMs));
  assert.match(payload.probe.stderrTail, /request timeout after 30s/);
})));

test('Claude project probe non-zero exit keeps the exact inner exit code in the envelope', sandboxed('disabled', () => withProjectFixture('claude-project-inner-7', 'claude', (projectRoot, bin) => {
  writeExe(path.join(bin, 'claude'), '#!/bin/sh\necho "skill loader crashed" >&2\nexit 7\n');
  const result = runProbe('claude-project', projectRoot, ['--execute'], codexEnv(bin));
  assert.strictEqual(result.status, 1, out(result));
  const payload = payloadOf(result);
  assert.strictEqual(payload.status, 'FAIL', JSON.stringify(payload));
  assert.strictEqual(payload.probe.exitCode, 7, JSON.stringify(payload));
  assert.strictEqual(payload.probe.timedOut, false);
})));

test('Codex probe timeout keeps bounded partial stderr and exits 124', sandboxed('disabled', () => withTmp(['dhpk-probe-codex-partial-timeout-', 'dhpk-probe-codex-partial-bin-'], (root, bin) => {
  writeAgentManifest(root);
  writeExe(path.join(bin, 'codex'), '#!/bin/sh\necho "PARTIAL_CODEX_DIAG" >&2\nsleep 30\n');
  const startedAt = Date.now();
  const result = runProbe('codex', root, ['--execute'], codexEnv(bin, { DHPK_CONSUMER_PROBE_TIMEOUT_MS: '1000' }));
  assert.ok(Date.now() - startedAt < 15000, 'a hung Codex probe must not wait for the child to finish');
  assert.strictEqual(result.status, 124, out(result));
  const payload = payloadOf(result);
  assert.strictEqual(payload.status, 'BLOCKED', JSON.stringify(payload));
  assert.strictEqual(payload.probe.timedOut, true, JSON.stringify(payload));
  assert.strictEqual(payload.probe.exitCode, null);
  assert.match(payload.probe.stderrTail, /PARTIAL_CODEX_DIAG/);
})));

run('consumer-platform-probe');
