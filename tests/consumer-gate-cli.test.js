'use strict';
// dhpk:requires-on-demand-packages

// CLI-level coverage for scripts/release/consumer-gate.js. Stubs the `claude`
// and `codex` binaries (same pattern as tests/release-runner.test.js) so
// this suite NEVER touches the real global Claude plugin cache or a real
// Codex install — consumer-gate.js is only ever run for real inside the
// tag-triggered release.yml job, on an ephemeral, clean CI runner.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'release', 'consumer-gate.js');
const {
  discoverCodexSurface,
  discoverCodexSurfaces,
  evaluateCodexSurfaceMatrix,
  fingerprintDir,
  fingerprintPath,
  fingerprintProjectSkill,
  redactEvidence,
  runCodexNamedRoleProbe,
  validateCodexAgentMaterialization,
} = require(CLI);
const { inspectCodexDiscovery } = require('../scripts/lib/host-observation');
const { normalizeConsumerEvidence } = require('../scripts/lib/release-evidence');
const { materializeAgyPluginPackage } = require('../scripts/lib/agy-plugin-package');
const { installBuiltPackage } = require('./_lib/on-demand-packages-fixture');
const { materializeAgentsSkillsProjection } = require('../scripts/lib/agents-skills-package');

function mkBinStub(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), body, { mode: 0o755 });
}

function withConsumerGateBin(fn) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-gate-bin-'));
  try {
    return fn(bin);
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

function successfulCodexRoleProbeStub(logFile) {
  return `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}
if [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi
if [ "$1" != "exec" ]; then exit 93; fi
case "$*" in
  *"values: security-reviewer."*) role=security-reviewer ;;
  *"values: explorer."*) role=explorer ;;
  *"values: scoped-worker."*) role=scoped-worker ;;
  *) echo 'expected one exact role in prompt' >&2; exit 94 ;;
esac
role_path=$(printf '%s' "$role" | tr '-' '_')
session_dir="$CODEX_HOME/sessions/2026/01/01"
mkdir -p "$session_dir"
printf '%s\\n' '{"type":"session_meta","payload":{"id":"parent-1","thread_source":"root"}}' > "$session_dir/rollout-parent.jsonl"
printf '{"type":"session_meta","payload":{"id":"thread-%s","thread_source":"subagent","parent_thread_id":"parent-1","agent_role":"%s","agent_path":"/root/dhpk_probe_%s"}}\\n' "$role" "$role" "$role_path" > "$session_dir/rollout-child.jsonl"
printf '%s\\n' '{"type":"event_msg","payload":{"type":"task_complete"}}' >> "$session_dir/rollout-child.jsonl"
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"CODEX_DHPK_NAMED_ROLES=PASS"}}'
exit 0
`;
}

// PATH containing real node/bash but deliberately excluding wherever the
// real `claude` CLI lives, so "claude absent" is genuinely absent rather
// than relying on ordering against the host's real PATH.
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');

// The codex-sync check verifies the installed manifest version against the
// target; use the real repo's own current version so these tests don't
// depend on a fixture package tree.
const REAL_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;

function projectRootForCodexProbe() {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-codex-role-probe-')));
  const agents = path.join(project, '.codex', 'agents');
  fs.mkdirSync(path.join(project, '.git'));
  fs.mkdirSync(agents, { recursive: true });
  for (const role of ['explorer', 'deep-reasoner', 'code-reviewer', 'doc-reviewer']) {
    fs.writeFileSync(path.join(agents, `${role}.toml`), [
      `name = "${role}"`,
      `description = "Fixture ${role} role"`,
      'developer_instructions = "Complete the standalone probe task and report the result."',
      '',
    ].join('\n'));
  }
  return project;
}

test('Codex consumer validation rejects linked agent roles and mismatched receipt modes', () => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-codex-agent-shape-')));
  try {
    const agents = path.join(project, '.codex', 'agents');
    fs.mkdirSync(agents, { recursive: true });
    const source = path.join(project, 'source.toml');
    fs.writeFileSync(source, 'name = "demo"\n');
    fs.copyFileSync(source, path.join(agents, 'physical.toml'));
    fs.symlinkSync(source, path.join(agents, 'linked.toml'));
    const manifest = {
      managed_entries: {
        agents: {
          'physical.toml': { destination: 'agents/physical.toml', mode: 'symlink' },
          'linked.toml': { destination: 'agents/linked.toml', mode: 'symlink' },
        },
      },
    };

    const errors = validateCodexAgentMaterialization(project, manifest);
    assert.ok(errors.some((error) => /physical\.toml.*mode.*copy/i.test(error)), errors.join('\n'));
    assert.ok(errors.some((error) => /linked\.toml.*physical|linked\.toml.*symlink/i.test(error)), errors.join('\n'));
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('Codex named-role probe relies on physical project-role auto-discovery and rejects ELOOP', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'codex-argv.log');
    const homeLog = path.join(bin, 'codex-home.log');
    const configLog = path.join(bin, 'codex-config.log');
    const configModeLog = path.join(bin, 'codex-config-mode.log');
    const authTargetLog = path.join(bin, 'codex-auth-target.log');
    const sourceCodexHome = path.join(bin, 'source-codex-home');
    const sourceAuth = path.join(sourceCodexHome, 'auth.json');
    fs.mkdirSync(sourceCodexHome);
    fs.writeFileSync(sourceAuth, '{"fixture":"unchanged"}\n', { mode: 0o600 });
    mkBinStub(bin, 'codex', `#!/bin/sh
printf '%s\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi
printf '%s\n' "$CODEX_HOME" > ${JSON.stringify(homeLog)}
cat "$CODEX_HOME/config.toml" > ${JSON.stringify(configLog)}
mode=$(stat -c '%a' "$CODEX_HOME/config.toml" 2>/dev/null || stat -f '%Lp' "$CODEX_HOME/config.toml")
printf '%s\n' "$mode" > ${JSON.stringify(configModeLog)}
readlink "$CODEX_HOME/auth.json" > ${JSON.stringify(authTargetLog)}
SESS="$CODEX_HOME/sessions/2026/01/01"
mkdir -p "$SESS"
printf '%s\n' '{"type":"session_meta","payload":{"id":"parent-1","thread_source":"root"}}' > "$SESS/rollout-parent.jsonl"
printf '%s\n' '{"type":"session_meta","payload":{"id":"thread-explorer","thread_source":"subagent","parent_thread_id":"parent-1","agent_role":"explorer","agent_path":"/root/dhpk_probe_explorer"}}' > "$SESS/rollout-explorer.jsonl"
printf '%s\n' '{"type":"event_msg","payload":{"type":"task_complete"}}' >> "$SESS/rollout-explorer.jsonl"
printf '%s\n' '{"type":"session_meta","payload":{"id":"thread-deep","thread_source":"subagent","parent_thread_id":"parent-1","agent_role":"deep-reasoner","agent_path":"/root/dhpk_probe_deep_reasoner"}}' > "$SESS/rollout-deep-reasoner.jsonl"
printf '%s\n' '{"type":"event_msg","payload":{"type":"task_complete"}}' >> "$SESS/rollout-deep-reasoner.jsonl"
printf '%s\n' '{"type":"session_meta","payload":{"id":"thread-code","thread_source":"subagent","parent_thread_id":"parent-1","agent_role":"code-reviewer","agent_path":"/root/dhpk_probe_code_reviewer"}}' > "$SESS/rollout-code-reviewer.jsonl"
printf '%s\n' '{"type":"event_msg","payload":{"type":"task_complete"}}' >> "$SESS/rollout-code-reviewer.jsonl"
printf '%s\n' '{"type":"session_meta","payload":{"id":"thread-doc","thread_source":"subagent","parent_thread_id":"parent-1","agent_role":"doc-reviewer","agent_path":"/root/dhpk_probe_doc_reviewer"}}' > "$SESS/rollout-doc-reviewer.jsonl"
printf '%s\n' '{"type":"event_msg","payload":{"type":"task_complete"}}' >> "$SESS/rollout-doc-reviewer.jsonl"
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"CODEX_DHPK_NAMED_ROLES=PASS"}}'
exit 0
`);
    const project = projectRootForCodexProbe();
    try {
      const result = runCodexNamedRoleProbe(project, {
        env: { ...process.env, CODEX_HOME: sourceCodexHome, PATH: `${bin}:${NODE_BASH_ONLY_PATH}` },
      });
      assert.strictEqual(result.status, 'PASS', JSON.stringify(result));
      assert.deepStrictEqual(result.runtimeEvidence, {
        registryPreconditions: {
          disposableCodexHome: true,
          authReference: 'symlink',
          projectTrust: 'trusted',
          userConfigIgnored: false,
        },
        roles: [
          { id: 'explorer', agentTypeAccepted: true, threadId: 'thread-explorer', childCompleted: true },
          { id: 'deep-reasoner', agentTypeAccepted: true, threadId: 'thread-deep', childCompleted: true },
          { id: 'code-reviewer', agentTypeAccepted: true, threadId: 'thread-code', childCompleted: true },
          { id: 'doc-reviewer', agentTypeAccepted: true, threadId: 'thread-doc', childCompleted: true },
        ],
      });
      const argv = fs.readFileSync(log, 'utf8');
      for (const role of ['explorer', 'deep-reasoner', 'code-reviewer', 'doc-reviewer']) {
        assert.doesNotMatch(argv, new RegExp(`agents\\.\\"${role}\\"\\.config_file`), argv);
        assert.match(argv, new RegExp(`task_name=\\"dhpk_probe_${role.replace(/-/g, '_')}\\"`), argv);
      }
      assert.doesNotMatch(argv, /-c agents\./, argv);
      assert.doesNotMatch(argv, /--ignore-user-config/, argv);
      assert.doesNotMatch(argv, /--ephemeral/, argv);
      const disposableCodexHome = fs.readFileSync(homeLog, 'utf8').trim();
      assert.notStrictEqual(disposableCodexHome, sourceCodexHome);
      assert.strictEqual(fs.existsSync(disposableCodexHome), false);
      assert.strictEqual(fs.readFileSync(authTargetLog, 'utf8').trim(), sourceAuth);
      assert.strictEqual(fs.readFileSync(configModeLog, 'utf8').trim(), '600');
      assert.strictEqual(fs.readFileSync(configLog, 'utf8'), [
        `[projects.${JSON.stringify(project)}]`,
        'trust_level = "trusted"',
        '',
      ].join('\n'));
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }

    mkBinStub(bin, 'codex', `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"spawn_agent does not support an agent_type parameter, so the requested role cannot be typed"}}'
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"CODEX_DHPK_NAMED_ROLES=PASS"}}'
exit 0
`);
    const falsePositiveProject = projectRootForCodexProbe();
    try {
      const falsePositive = runCodexNamedRoleProbe(falsePositiveProject, {
        env: { ...process.env, CODEX_HOME: sourceCodexHome, PATH: `${bin}:${NODE_BASH_ONLY_PATH}` },
      });
      assert.strictEqual(falsePositive.status, 'FAIL', JSON.stringify(falsePositive));
      assert.strictEqual(falsePositive.reasonCode, 'CUSTOM_AGENT_REGISTRY_UNAVAILABLE');
      assert.match(falsePositive.diagnostic, /spawn|dispatch evidence|receiver/i);
    } finally {
      fs.rmSync(falsePositiveProject, { recursive: true, force: true });
    }

    mkBinStub(bin, 'codex', `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi
SESS="$CODEX_HOME/sessions/2026/01/01"
mkdir -p "$SESS"
printf '%s\n' '{"type":"session_meta","payload":{"id":"parent-1","thread_source":"root"}}' > "$SESS/rollout-parent.jsonl"
printf '%s\n' '{"type":"session_meta","payload":{"id":"thread-shared","thread_source":"subagent","parent_thread_id":"parent-1","agent_role":"explorer","agent_path":"/root/dhpk_probe_explorer"}}' > "$SESS/rollout-explorer.jsonl"
printf '%s\n' '{"type":"event_msg","payload":{"type":"task_complete"}}' >> "$SESS/rollout-explorer.jsonl"
printf '%s\n' '{"type":"session_meta","payload":{"id":"thread-shared","thread_source":"subagent","parent_thread_id":"parent-1","agent_role":"deep-reasoner","agent_path":"/root/dhpk_probe_deep_reasoner"}}' > "$SESS/rollout-deep-reasoner.jsonl"
printf '%s\n' '{"type":"event_msg","payload":{"type":"task_complete"}}' >> "$SESS/rollout-deep-reasoner.jsonl"
printf '%s\n' '{"type":"session_meta","payload":{"id":"thread-shared","thread_source":"subagent","parent_thread_id":"parent-1","agent_role":"code-reviewer","agent_path":"/root/dhpk_probe_code_reviewer"}}' > "$SESS/rollout-code-reviewer.jsonl"
printf '%s\n' '{"type":"event_msg","payload":{"type":"task_complete"}}' >> "$SESS/rollout-code-reviewer.jsonl"
printf '%s\n' '{"type":"session_meta","payload":{"id":"thread-shared","thread_source":"subagent","parent_thread_id":"parent-1","agent_role":"doc-reviewer","agent_path":"/root/dhpk_probe_doc_reviewer"}}' > "$SESS/rollout-doc-reviewer.jsonl"
printf '%s\n' '{"type":"event_msg","payload":{"type":"task_complete"}}' >> "$SESS/rollout-doc-reviewer.jsonl"
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"CODEX_DHPK_NAMED_ROLES=PASS"}}'
exit 0
`);
    const aliasedProject = projectRootForCodexProbe();
    try {
      const aliased = runCodexNamedRoleProbe(aliasedProject, {
        env: { ...process.env, CODEX_HOME: sourceCodexHome, PATH: `${bin}:${NODE_BASH_ONLY_PATH}` },
      });
      assert.strictEqual(aliased.status, 'FAIL', JSON.stringify(aliased));
      assert.match(aliased.diagnostic, /distinct|spawn evidence|receiver/i);
    } finally {
      fs.rmSync(aliasedProject, { recursive: true, force: true });
    }

    mkBinStub(bin, 'codex', `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi
SESS="$CODEX_HOME/sessions/2026/01/01"
mkdir -p "$SESS"
printf '%s\n' '{"type":"session_meta","payload":{"id":"parent-1","thread_source":"root"}}' > "$SESS/rollout-parent.jsonl"
printf '%s\n' '{"type":"session_meta","payload":{"id":"thread-explorer","thread_source":"subagent","parent_thread_id":"parent-1","agent_role":"explorer","agent_path":"/root/dhpk_probe_explorer"}}' > "$SESS/rollout-explorer.jsonl"
printf '%s\n' '{"type":"event_msg","payload":{"type":"task_complete"}}' >> "$SESS/rollout-explorer.jsonl"
printf '%s\n' '{"type":"session_meta","payload":{"id":"thread-deep","thread_source":"subagent","parent_thread_id":"parent-1","agent_role":"deep-reasoner","agent_path":"/root/dhpk_probe_deep_reasoner"}}' > "$SESS/rollout-deep-reasoner.jsonl"
printf '%s\n' '{"type":"event_msg","payload":{"type":"task_complete"}}' >> "$SESS/rollout-deep-reasoner.jsonl"
printf '%s\n' '{"type":"session_meta","payload":{"id":"thread-code","thread_source":"subagent","parent_thread_id":"parent-1","agent_role":"code-reviewer","agent_path":"/root/dhpk_probe_code_reviewer"}}' > "$SESS/rollout-code-reviewer.jsonl"
printf '%s\n' '{"type":"event_msg","payload":{"type":"task_complete"}}' >> "$SESS/rollout-code-reviewer.jsonl"
printf '%s\n' '{"type":"session_meta","payload":{"id":"thread-doc","thread_source":"subagent","parent_thread_id":"parent-1","agent_role":"doc-reviewer","agent_path":"/root/dhpk_probe_doc_reviewer"}}' > "$SESS/rollout-doc-reviewer.jsonl"
printf '%s\n' '{"type":"event_msg","payload":{"type":"task_complete"}}' >> "$SESS/rollout-doc-reviewer.jsonl"
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"CODEX_DHPK_NAMED_ROLES=PASS"}}' >&2
echo 'CODEX_DHPK_NAMED_ROLES=PASS marker only present on stderr, not stdout' >&2
exit 0
`);
    const stderrProject = projectRootForCodexProbe();
    try {
      const stderrOnly = runCodexNamedRoleProbe(stderrProject, {
        env: { ...process.env, CODEX_HOME: sourceCodexHome, PATH: `${bin}:${NODE_BASH_ONLY_PATH}` },
      });
      assert.strictEqual(stderrOnly.status, 'FAIL', JSON.stringify(stderrOnly));
      assert.match(stderrOnly.diagnostic, /stdout|spawn evidence|receiver/i);
    } finally {
      fs.rmSync(stderrProject, { recursive: true, force: true });
    }

    mkBinStub(bin, 'codex', `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi
echo 'failed to apply role to config: Symbolic link loop (os error 40)' >&2
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"CODEX_DHPK_NAMED_ROLES=FAIL"}}'
exit 0
`);
    const failedProject = projectRootForCodexProbe();
    try {
      const failed = runCodexNamedRoleProbe(failedProject, {
        env: { ...process.env, CODEX_HOME: sourceCodexHome, PATH: `${bin}:${NODE_BASH_ONLY_PATH}` },
      });
      assert.strictEqual(failed.status, 'FAIL', JSON.stringify(failed));
      assert.strictEqual(failed.reasonCode, undefined);
      assert.match(failed.diagnostic, /Symbolic link loop|os error 40/i);
    } finally {
      fs.rmSync(failedProject, { recursive: true, force: true });
    }

    mkBinStub(bin, 'codex', `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi
echo 'remote worker service unavailable' >&2
exit 1
`);
    const genericFailureProject = projectRootForCodexProbe();
    try {
      const genericFailure = runCodexNamedRoleProbe(genericFailureProject, {
        env: { ...process.env, CODEX_HOME: sourceCodexHome, PATH: `${bin}:${NODE_BASH_ONLY_PATH}` },
      });
      assert.strictEqual(genericFailure.status, 'FAIL', JSON.stringify(genericFailure));
      assert.strictEqual(genericFailure.reasonCode, undefined);
      assert.match(genericFailure.diagnostic, /remote worker service unavailable/i);
    } finally {
      fs.rmSync(genericFailureProject, { recursive: true, force: true });
    }
  });
});

test('Codex named-role probe blocks when the source auth file is unavailable', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'codex', `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi
exit 99
`);
    const project = projectRootForCodexProbe();
    const emptyCodexHome = path.join(bin, 'empty-codex-home');
    fs.mkdirSync(emptyCodexHome);
    try {
      const result = runCodexNamedRoleProbe(project, {
        env: { ...process.env, CODEX_HOME: emptyCodexHome, PATH: `${bin}:${NODE_BASH_ONLY_PATH}` },
      });
      assert.strictEqual(result.status, 'BLOCKED', JSON.stringify(result));
      assert.strictEqual(result.reasonCode, undefined);
      assert.match(result.diagnostic, /auth\.json/i);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});

test('Codex named-role probe treats an inner exit 124 as a timeout with partial diagnostics', () => {
  withConsumerGateBin((bin) => {
    const sourceCodexHome = path.join(bin, 'source-codex-home');
    fs.mkdirSync(sourceCodexHome);
    fs.writeFileSync(path.join(sourceCodexHome, 'auth.json'), '{"fixture":"unchanged"}\n', { mode: 0o600 });
    mkBinStub(bin, 'codex', `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi
echo 'spawned explorer; waiting for children' >&2
exit 124
`);
    const project = projectRootForCodexProbe();
    try {
      const result = runCodexNamedRoleProbe(project, {
        env: { ...process.env, CODEX_HOME: sourceCodexHome, PATH: `${bin}:${NODE_BASH_ONLY_PATH}` },
      });
      assert.strictEqual(result.status, 'BLOCKED', JSON.stringify(result));
      assert.strictEqual(result.probe.exitCode, 124);
      assert.strictEqual(result.probe.timedOut, true);
      assert.ok(Number.isInteger(result.probe.durationMs));
      assert.match(result.diagnostic, /timed out/);
      assert.match(result.probe.stderrTail, /waiting for children/);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});

test('Codex named-role probe reports NOT_RUN when the CLI is absent', () => {
  const project = projectRootForCodexProbe();
  try {
    const result = runCodexNamedRoleProbe(project, {
      env: { ...process.env, PATH: NODE_BASH_ONLY_PATH },
    });
    assert.strictEqual(result.status, 'NOT_RUN', JSON.stringify(result));
    assert.match(result.diagnostic, /codex CLI not found/i);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

function runCli(env, extraArgs = []) {
  return runCliAtRoot(ROOT, env, extraArgs);
}

function runCliAtRoot(root, env = {}, extraArgs = []) {
  return spawnSync('node', [CLI, '--version', REAL_VERSION, '--repo-root', root, ...extraArgs], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function runRequirements(requirements, env = {}, extraArgs = []) {
  return runRequirementsAtRoot(ROOT, requirements, env, extraArgs);
}

function runRequirementsAtRoot(root, requirements, env = {}, extraArgs = []) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-requirements-'));
  const file = path.join(directory, 'requirements.json');
  try {
    fs.writeFileSync(file, JSON.stringify(requirements));
    return runCliAtRoot(root, env, ['--requirements', file, ...extraArgs]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function makeConfiguredScopeRoot(markerPaths = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-scope-'));
  for (const relative of markerPaths) {
    const source = path.join(ROOT, relative);
    const destination = path.join(root, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
  }
  return root;
}

function makeProjectedPackageRoot({ includeAgent = true, includeCursor = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-projected-consumer-root-'));
  const probeDirectory = path.join(root, 'scripts', 'release');
  const pluginsDirectory = path.join(root, 'plugins');
  const manifestsDirectory = path.join(root, 'manifests');
  fs.mkdirSync(probeDirectory, { recursive: true });
  fs.mkdirSync(pluginsDirectory, { recursive: true });
  fs.mkdirSync(manifestsDirectory, { recursive: true });
  const realProbe = path.join(ROOT, 'scripts', 'release', 'consumer-platform-probe.js');
  fs.writeFileSync(path.join(probeDirectory, 'consumer-platform-probe.js'), [
    "'use strict';",
    "const { spawnSync } = require('node:child_process');",
    `const result = spawnSync(process.execPath, [${JSON.stringify(realProbe)}, ...process.argv.slice(2)], { encoding: 'utf8' });`,
    'process.stdout.write(result.stdout || "");',
    'process.stderr.write(result.stderr || "");',
    'process.exitCode = result.status === null ? 1 : result.status;',
  ].join('\n'));
  const packageNames = [
    ...(includeAgent ? ['dhpk-agent'] : []),
    ...(includeCursor ? ['dhpk-cursor'] : []),
  ];
  for (const packageName of packageNames) {
    installBuiltPackage(root, packageName === 'dhpk-agent' ? 'agent-plugin' : 'cursor-plugin');
  }
  fs.copyFileSync(
    path.join(ROOT, 'manifests', 'distribution-inventory.json'),
    path.join(manifestsDirectory, 'distribution-inventory.json'),
  );
  return root;
}

function makeAgyGateRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-agy-gate-'));
  const inventory = {
    schema: 'dhpk.distribution-inventory.v2',
    skills: [{ id: 'sample', path: 'skills/dhpk-sample', surfaces: ['agy-plugin'] }],
    modules: [],
    surface_membership: { 'agy-plugin': ['sample'] },
    agy_plugin: {
      agents: ['sample.md'],
      rules: ['rules/sample.md'],
      install_paths: {
        schema: 'dhpk.agy-install-path.v1',
        plugin_name: 'dhpk',
        canonical_relative: '.gemini/config/plugins/dhpk',
        legacy_relatives: ['.gemini/antigravity-cli/plugins/dhpk'],
        sandbox_home: '/home/agy',
        observed_agy_versions: {
          '.gemini/config/plugins/dhpk': '1.5.32',
          '.gemini/antigravity-cli/plugins/dhpk': '1.4.12',
        },
      },
    },
  };
  fs.mkdirSync(path.join(root, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(root, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(root, 'skills', 'dhpk-sample'), { recursive: true });
  fs.mkdirSync(path.join(root, 'manifests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'sample.md'), [
    '---', 'name: sample', 'description: Sample', 'tools: ["view_file"]', 'model: inherit', '---', '', '# Agent', '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'rules', 'sample.md'), '# Rule\n');
  fs.writeFileSync(path.join(root, 'skills', 'dhpk-sample', 'SKILL.md'), [
    '---', 'name: dhpk-sample', 'description: Sample', '---', '# Skill', '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'manifests', 'distribution-inventory.json'), `${JSON.stringify(inventory)}\n`);
  materializeAgyPluginPackage({
    root,
    inventory,
    outDir: path.join(root, 'dist', 'on-demand', 'dhpk-agy'),
    version: REAL_VERSION,
    sourceVersion: REAL_VERSION,
    sourceCommit: 'b'.repeat(40),
  });
  return root;
}

function materializeAgyProjectGateBinding(projectRoot) {
  const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-agy-project-source-'));
  fs.mkdirSync(path.join(sourceRoot, 'skills', 'dhpk-probe'), { recursive: true });
  fs.writeFileSync(path.join(sourceRoot, 'skills', 'dhpk-probe', 'SKILL.md'), [
    '---',
    'name: dhpk-probe',
    "description: 'A project probe skill.'",
    '---',
    '# Project probe skill',
    '',
  ].join('\n'));
  const inventory = {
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
        agy: {
          surface: 'agy-plugin',
          evidence_source: 'entry_surfaces',
          shape: 'project-skill-direct-file',
          transform: { id: 'agy-project-direct-file', version: '1' },
        },
        claude: {
          surface: 'claude-core',
          evidence_source: 'entry_surfaces',
          shape: 'project-skill-directory',
          transform: { id: 'claude-project-skill', version: '1' },
        },
        codex: {
          surface: 'codex-sync',
          evidence_source: 'entry_surfaces',
          shape: 'project-skill-directory',
          transform: { id: 'codex-project-skill', version: '1' },
        },
        cursor: {
          surface: 'cursor-plugin',
          evidence_source: 'entry_surfaces',
          shape: 'project-skill-directory',
          transform: { id: 'cursor-project-skill', version: '1' },
        },
      },
      dependencies: {},
    },
  };
  try {
    materializeAgentsSkillsProjection({
      root: sourceRoot,
      sourceRoot,
      projectRoot,
      inventory,
      profileId: 'portable-core',
      requestedHosts: ['agy'],
    });
    return sourceRoot;
  } catch (error) {
    fs.rmSync(sourceRoot, { recursive: true, force: true });
    throw error;
  }
}

function successfulCursorLoaderProbeStub(expectedPluginDirs) {
  return `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('Cursor CLI fixture\\n');
  process.exit(0);
}
const roots = args.filter((arg, index) => args[index - 1] === '--plugin-dir');
if (roots.length !== ${expectedPluginDirs}) process.exit(4);
for (const root of roots) {
  try {
    const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8'));
    for (const hook of hooks.hooks.sessionStart || []) {
      cp.execFileSync(path.resolve(root, hook.command), [], { cwd: root });
    }
  } catch (_) { /* packages without session-start hooks are valid */ }
}
const loadedRoot = roots.find((root) => fs.existsSync(path.join(root, 'hooks', '.dhpk-probe-attestation.json')));
if (!loadedRoot) process.exit(5);
const attestation = JSON.parse(fs.readFileSync(path.join(loadedRoot, 'hooks', '.dhpk-probe-attestation.json'), 'utf8'));
process.stdout.write(JSON.stringify({
  response: 'dhpk skills commands agents rules were discovered.',
  dhpkProbe: {
    challenge: attestation.challenge,
    packageFingerprint: attestation.packageFingerprint,
    loaded: true,
    components: attestation.components,
  },
}));
`;
}

function testCursorSandboxSimulation(root, bin) {
  const bwrap = path.join(bin, 'bwrap');
  const binAlias = path.join(root, 'fixture-bin-alias');
  const preload = path.join(root, 'cursor-sandbox-fixture.js');
  // Darwin CI has no OS bwrap backend; this wrapper only runs the controlled
  // cursor-agent fixture, so it exercises the CLI proof path without a Host call.
  fs.writeFileSync(bwrap, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then printf "bubblewrap fixture\\n"; exit 0; fi',
    'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done',
    '[ "$#" -gt 0 ] || exit 97',
    'shift',
    '[ "$#" -gt 0 ] || exit 98',
    'exec "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.symlinkSync(bin, binAlias, 'dir');
  fs.writeFileSync(preload, [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const bwrapValue = process.env.DHPK_TEST_CURSOR_BWRAP;',
    "if (!bwrapValue) throw new Error('test sandbox fixture requires a bwrap path');",
    'const bwrap = fs.realpathSync(path.resolve(bwrapValue));',
    'const trustedPaths = new Set();',
    'for (let current = path.dirname(bwrap); ; current = path.dirname(current)) {',
    '  trustedPaths.add(current);',
    "  if (current === path.parse(current).root) break;",
    '}',
    'const originalStatSync = fs.statSync;',
    'fs.statSync = function statSync(target, options) {',
    '  const result = originalStatSync.call(fs, target, options);',
    '  const stack = new Error().stack || \'\';',
    "  if (!stack.includes('verifiedSandboxExecutable')) return result;",
    '  let resolved;',
    '  try { resolved = fs.realpathSync(target); } catch (_) { return result; }',
    '  if (resolved !== bwrap && !trustedPaths.has(resolved)) return result;',
    '  return new Proxy(result, {',
    '    get(stats, key) {',
    "      if (key === 'uid') return 0;",
    '      if (key === \'mode\') return stats.mode & ~0o022;',
    '      const value = Reflect.get(stats, key, stats);',
    "      return typeof value === 'function' ? value.bind(stats) : value;",
    '    },',
    '  });',
    '};',
    "if (process.env.DHPK_TEST_CURSOR_SANDBOX === '1'",
    "  && /(?:consumer-gate|consumer-platform-probe)\\.js$/.test(process.argv[1] || '')) {",
    "  Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' });",
    '}',
    '',
  ].join('\n'), { mode: 0o600 });
  return {
    DHPK_TEST_CURSOR_SANDBOX: '1',
    DHPK_TEST_CURSOR_BWRAP: path.join(binAlias, 'bwrap'),
    PATH: `${binAlias}:${NODE_BASH_ONLY_PATH}`,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require="${preload}"`].filter(Boolean).join(' '),
  };
}

function recordingClaudeScript(logFile, {
  listVersion = REAL_VERSION,
  installExit = 0,
  uninstallExit = 0,
  marketplaceRemoveExit = 0,
} = {}) {
  return `#!/bin/sh
LOG=${JSON.stringify(logFile)}
printf '%s\\n' "$*" >> "$LOG"
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace add" ]; then exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace remove" ] || [ "$1 $2 $3" = "plugin marketplace rm" ]; then
  if [ ! -d "$PWD" ]; then echo 'MARKETPLACE_REMOVE_CWD_MISSING' >> "$LOG"; exit 1; fi
  printf 'MARKETPLACE_REMOVE_CWD=%s\\n' "$PWD" >> "$LOG"
  exit ${marketplaceRemoveExit}
fi
if [ "$1 $2" = "plugin install" ]; then exit ${installExit}; fi
if [ "$1 $2" = "plugin uninstall" ] || [ "$1 $2" = "plugin remove" ]; then
  if [ ! -d "$PWD" ]; then echo 'UNINSTALL_CWD_MISSING' >> "$LOG"; exit 1; fi
  printf 'UNINSTALL_CWD=%s\\n' "$PWD" >> "$LOG"
  exit ${uninstallExit}
fi
if [ "$1 $2" = "plugin list" ]; then echo '[{"id":"dhpk@dhpk","version":"${listVersion}","scope":"project","installPath":"'"$PWD"'"}]'; exit 0; fi
exit 0
`;
}

function assertClaudeProjectTeardown(logText, stage) {
  assert.match(logText, /plugin uninstall dhpk@dhpk/, logText);
  assert.match(logText, /plugin marketplace remove dhpk/, logText);
  assert.match(logText, /--scope project/, logText);
  assert.ok(stage.commands.some((c) => /plugin uninstall/.test(c.cmd)), JSON.stringify(stage.commands));
  assert.ok(stage.commands.some((c) => /marketplace remove/.test(c.cmd)), JSON.stringify(stage.commands));
  const uninstallCwd = /UNINSTALL_CWD=(.+)/.exec(logText);
  assert.ok(uninstallCwd, logText);
  assert.ok(!fs.existsSync(uninstallCwd[1].trim()), `temp project still exists: ${uninstallCwd[1]}`);
  assert.doesNotMatch(logText, /UNINSTALL_CWD_MISSING|MARKETPLACE_REMOVE_CWD_MISSING/);
}

test('keeps Claude and native Codex UNAVAILABLE when their CLIs are absent', () => {
  const env = { PATH: NODE_BASH_ONLY_PATH };
  const claudeStage = JSON.parse(runCli(env, ['--surface', 'claude-core']).stdout);
  assert.strictEqual(claudeStage.verdict, 'BLOCKED', JSON.stringify(claudeStage));
  assert.strictEqual(claudeStage.acceptance.verdict, 'BLOCKED');
  assert.strictEqual(claudeStage.surfaceResults[0].surface, 'claude');
  assert.strictEqual(claudeStage.surfaceResults[0].status, 'UNAVAILABLE');
  assert.ok(claudeStage.failureReasons.some((reason) => /claude/i.test(reason)));

  const nativeStage = JSON.parse(runCli(env, ['--surface', 'codex-native']).stdout);
  assert.strictEqual(nativeStage.verdict, 'BLOCKED', JSON.stringify(nativeStage));
  assert.strictEqual(nativeStage.acceptance.verdict, 'BLOCKED');
  assert.strictEqual(nativeStage.surfaceResults[0].surface, 'codex-native');
  assert.strictEqual(nativeStage.surfaceResults[0].status, 'UNAVAILABLE');
  assert.ok(nativeStage.failureReasons.some((reason) => /native.*codex|codex.*native/i.test(reason)));
});

test('configured Claude with a missing CLI keeps raw UNAVAILABLE and typed BLOCKED installation evidence', () => {
  const root = makeConfiguredScopeRoot(['.claude-plugin/plugin.json']);
  try {
    const result = runCliAtRoot(root, { PATH: NODE_BASH_ONLY_PATH });
    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    const raw = stage.surfaceResults.find((entry) => entry.surface === 'claude');
    assert.strictEqual(raw.status, 'UNAVAILABLE');

    const normalized = normalizeConsumerEvidence(stage);
    assert.strictEqual(normalized.schemaVersion, 2);
    const row = normalized.surfaceResults.find((entry) => entry.surface === 'claude');
    const installation = normalized.acceptance.requiredChecks.find((check) => check.id === 'install.claude');
    assert.strictEqual(row.status, 'UNAVAILABLE');
    assert.ok(row.installationEvidence, JSON.stringify(row));
    assert.strictEqual(row.installationEvidence.status, 'BLOCKED');
    assert.match(row.installationEvidence.reason, /claude CLI not found on PATH/i);
    assert.strictEqual(installation.status, 'BLOCKED');
    assert.strictEqual(installation.evidenceRef, 'surfaceResults.claude.installationEvidence');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('all seven public consumer surfaces round-trip through final evidence normalization', () => {
  const surfaces = [
    ['claude-core', 'claude'],
    ['codex-sync', 'codex-sync'],
    ['codex-native', 'codex-native'],
    ['cursor-sync', 'cursor-sync'],
    ['agent-plugin', 'agent-plugin'],
    ['cursor-plugin', 'cursor-plugin'],
    ['agy-plugin', 'agy-plugin'],
  ];
  for (const [selectedSurface, expectedSurface] of surfaces) {
    const result = runCli({ PATH: NODE_BASH_ONLY_PATH }, ['--surface', selectedSurface]);
    assert.ok([0, 1].includes(result.status), `${selectedSurface}: ${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    assert.deepStrictEqual(stage.surfaceResults.map((surface) => surface.surface), [expectedSurface]);
    assert.doesNotThrow(
      () => normalizeConsumerEvidence(stage),
      `${selectedSurface} final consumer evidence should normalize`,
    );
  }
});

test('selected AGY installation passes without native runtime even when execute flags are set', () => {
  const root = makeAgyGateRoot();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-agy-home-'));
  try {
    withConsumerGateBin((bin) => {
      const calls = path.join(bin, 'agy-calls.log');
      mkBinStub(bin, 'agy', `#!/bin/sh\nprintf 'unexpected native invocation\\n' >> ${JSON.stringify(calls)}\nexit 0\n`);
      const result = runCliAtRoot(root, {
        PATH: `${bin}:${NODE_BASH_ONLY_PATH}`,
        HOME: home,
        CI: 'true',
        DHPK_CONSUMER_PROBE_EXECUTE: '1',
      }, ['--surface', 'agy-plugin']);

      assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const stage = JSON.parse(result.stdout);
      const row = stage.surfaceResults.find((entry) => entry.surface === 'agy-plugin');
      const installation = stage.acceptance.requiredChecks.find((check) => check.id === 'install.agy-plugin');
      const runtime = stage.acceptance.excludedChecks.find((check) => check.id === 'runtime.agy-plugin');
      assert.strictEqual(stage.acceptance.verdict, 'PASS', JSON.stringify(stage.acceptance));
      assert.strictEqual(installation.status, 'PASS');
      assert.strictEqual(row.status, 'NOT_RUN');
      assert.strictEqual(row.installationEvidence.status, 'PASS');
      assert.strictEqual(row.runtimeEvidence.status, 'NOT_RUN');
      assert.strictEqual(runtime.status, 'NOT_RUN');
      assert.notStrictEqual(stage.runtimeVerified, true);
      assert.strictEqual(fs.existsSync(calls), false);
      assert.deepStrictEqual(fs.readdirSync(home), []);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('configured AGY package is selected with the AGY executable absent from PATH', () => {
  const root = makeAgyGateRoot();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-agy-configured-home-'));
  try {
    const result = runCliAtRoot(root, { PATH: NODE_BASH_ONLY_PATH, HOME: home });

    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    const row = stage.surfaceResults.find((entry) => entry.surface === 'agy-plugin');
    assert.ok(row, JSON.stringify(stage.surfaceResults));
    assert.strictEqual(stage.acceptance.requiredChecks.find((check) => check.id === 'install.agy-plugin').status, 'PASS');
    assert.strictEqual(row.installationEvidence.status, 'PASS');
    assert.strictEqual(row.runtimeEvidence.status, 'NOT_RUN');
    assert.deepStrictEqual(fs.readdirSync(home), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a corrupt AGY package fails the selected installation requirement', () => {
  const root = makeAgyGateRoot();
  try {
    fs.appendFileSync(path.join(root, 'dist', 'on-demand', 'dhpk-agy', 'agents', 'sample.md'), '\n# Tampered after packaging\n');
    const result = runCliAtRoot(root, { PATH: NODE_BASH_ONLY_PATH }, ['--surface', 'agy-plugin']);

    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    const row = stage.surfaceResults.find((entry) => entry.surface === 'agy-plugin');
    assert.strictEqual(stage.acceptance.verdict, 'FAIL', JSON.stringify(stage.acceptance));
    assert.strictEqual(stage.acceptance.requiredChecks.find((check) => check.id === 'install.agy-plugin').status, 'FAIL');
    assert.strictEqual(row.installationEvidence.status, 'FAIL');
    assert.strictEqual(row.runtimeEvidence.status, 'NOT_RUN');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an invalid physical AGY project receipt cannot fall back to the package route', () => {
  const root = makeAgyGateRoot();
  try {
    fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(root, '.agents', '.dhpk-installed.json'), '{ malformed receipt\n');
    const result = runCliAtRoot(root, { PATH: NODE_BASH_ONLY_PATH }, ['--surface', 'agy-plugin']);

    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    const row = stage.surfaceResults.find((entry) => entry.surface === 'agy-plugin');
    const installation = stage.acceptance.requiredChecks.find((check) => check.id === 'install.agy-plugin');
    assert.notStrictEqual(stage.acceptance.verdict, 'PASS', JSON.stringify(stage.acceptance));
    assert.ok(['FAIL', 'BLOCKED'].includes(installation.status), JSON.stringify(installation));
    assert.strictEqual(row.adapter.id, 'agy-project-direct-file');
    assert.notStrictEqual(row.installationEvidence.status, 'PASS');
    assert.strictEqual(row.runtimeEvidence.status, 'NOT_RUN');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unsafe physical AGY receipt cannot fall back to the valid package route', () => {
  const root = makeAgyGateRoot();
  try {
    const agents = path.join(root, '.agents');
    fs.mkdirSync(agents, { recursive: true });
    fs.symlinkSync(
      path.join(root, 'dist', 'on-demand', 'dhpk-agy', 'plugin.json'),
      path.join(agents, '.dhpk-installed.json'),
    );
    const result = runCliAtRoot(root, { PATH: NODE_BASH_ONLY_PATH }, ['--surface', 'agy-plugin']);

    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    const row = stage.surfaceResults.find((entry) => entry.surface === 'agy-plugin');
    const installation = stage.acceptance.requiredChecks.find((check) => check.id === 'install.agy-plugin');
    assert.ok(['FAIL', 'BLOCKED'].includes(installation.status), JSON.stringify(installation));
    assert.strictEqual(row.adapter.id, 'agy-project-direct-file');
    assert.notStrictEqual(row.installationEvidence.status, 'PASS');
    assert.strictEqual(row.runtimeEvidence.status, 'NOT_RUN');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a symlinked AGY receipt ancestor cannot fall back to the valid package route', () => {
  const root = makeAgyGateRoot();
  const externalAgents = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-agy-external-agents-'));
  try {
    fs.writeFileSync(path.join(externalAgents, '.dhpk-installed.json'), '{ malformed receipt\n');
    fs.symlinkSync(externalAgents, path.join(root, '.agents'));
    const result = runCliAtRoot(root, { PATH: NODE_BASH_ONLY_PATH }, ['--surface', 'agy-plugin']);

    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    const row = stage.surfaceResults.find((entry) => entry.surface === 'agy-plugin');
    const installation = stage.acceptance.requiredChecks.find((check) => check.id === 'install.agy-plugin');
    assert.ok(['FAIL', 'BLOCKED'].includes(installation.status), JSON.stringify(installation));
    assert.strictEqual(row.adapter.id, 'agy-project-direct-file');
    assert.notStrictEqual(row.installationEvidence.status, 'PASS');
    assert.strictEqual(row.runtimeEvidence.status, 'NOT_RUN');
  } finally {
    fs.rmSync(externalAgents, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a valid AGY project binding passes installation while its raw runtime stays NOT_RUN', () => {
  const root = makeAgyGateRoot();
  const sourceRoot = materializeAgyProjectGateBinding(root);
  try {
    const result = runCliAtRoot(root, { PATH: NODE_BASH_ONLY_PATH }, ['--surface', 'agy-plugin']);

    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    const row = stage.surfaceResults.find((entry) => entry.surface === 'agy-plugin');
    const installation = stage.acceptance.requiredChecks.find((check) => check.id === 'install.agy-plugin');
    const runtime = stage.acceptance.excludedChecks.find((check) => check.id === 'runtime.agy-plugin');
    assert.strictEqual(stage.acceptance.verdict, 'PASS', JSON.stringify(stage.acceptance));
    assert.strictEqual(installation.status, 'PASS', JSON.stringify(installation));
    assert.strictEqual(row.status, 'NOT_RUN');
    assert.strictEqual(row.adapter.id, 'agy-project-direct-file');
    assert.strictEqual(row.installationEvidence.status, 'PASS');
    assert.match(row.installationEvidence.planFingerprint, /^sha256:[a-f0-9]{64}$/i);
    assert.match(row.installationEvidence.artifactFingerprint, /^sha256:[a-f0-9]{64}$/i);
    assert.ok(row.installationEvidence.artifacts.some((artifact) => /\/\.agents\/\.dhpk-installed\.json$/.test(artifact.path)));
    assert.ok(row.installationEvidence.artifacts.some((artifact) => /\/\.agents\/skills\/dhpk-probe\.md$/.test(artifact.path)));
    assert.strictEqual(row.runtimeEvidence.status, 'NOT_RUN');
    assert.strictEqual(runtime.status, 'NOT_RUN');
    assert.notStrictEqual(stage.runtimeVerified, true);
  } finally {
    fs.rmSync(sourceRoot, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unauthorized explicit AGY native requirement remains blocked without invoking AGY', () => {
  const root = makeAgyGateRoot();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-agy-native-home-'));
  try {
    withConsumerGateBin((bin) => {
      const calls = path.join(bin, 'agy-calls.log');
      mkBinStub(bin, 'agy', `#!/bin/sh\nprintf 'unexpected native invocation\\n' >> ${JSON.stringify(calls)}\nexit 0\n`);
      const result = runRequirementsAtRoot(root, {
        schema: 'dhpk.consumer-requirements.v1',
        selectedSurfaces: ['agy-plugin'],
        checks: [{
          id: 'agy-loader',
          surface: 'agy-plugin',
          host: 'agy',
          capability: 'plugin-loader',
          trigger: 'explicit-native',
          reason: 'This test deliberately withholds native authorization.',
          question: 'Was the AGY plugin loader executed?',
          evidenceKind: 'native',
          authorization: { authorized: false },
        }],
      }, {
        PATH: `${bin}:${NODE_BASH_ONLY_PATH}`,
        HOME: home,
        CI: 'true',
        DHPK_CONSUMER_PROBE_EXECUTE: '1',
      });

      assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
      const stage = JSON.parse(result.stdout);
      const required = stage.acceptance.requiredChecks.find((check) => check.id === 'requirement.agy-loader');
      const row = stage.surfaceResults.find((entry) => entry.surface === 'agy-plugin');
      assert.strictEqual(required.status, 'BLOCKED', JSON.stringify(required));
      assert.strictEqual(row.requirementEvidence.check1.status, 'BLOCKED');
      assert.notStrictEqual(row.runtimeEvidence.status, 'PASS');
      assert.notStrictEqual(stage.runtimeVerified, true);
      assert.strictEqual(fs.existsSync(calls), false);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an authorized but unsupported AGY plugin-loader requirement stays blocked without invoking AGY', () => {
  const root = makeAgyGateRoot();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-agy-authorized-home-'));
  try {
    withConsumerGateBin((bin) => {
      const calls = path.join(bin, 'agy-calls.log');
      mkBinStub(bin, 'agy', `#!/bin/sh\nprintf 'unexpected native invocation\\n' >> ${JSON.stringify(calls)}\nexit 0\n`);
      const result = runRequirementsAtRoot(root, {
        schema: 'dhpk.consumer-requirements.v1',
        selectedSurfaces: ['agy-plugin'],
        checks: [{
          id: 'agy-loader-authorized',
          surface: 'agy-plugin',
          host: 'agy',
          capability: 'plugin-loader',
          trigger: 'explicit-native',
          reason: 'Authorization does not make the unsupported native adapter available.',
          question: 'Was the AGY plugin loader executed?',
          evidenceKind: 'native',
          authorization: { authorized: true },
        }],
      }, {
        PATH: `${bin}:${NODE_BASH_ONLY_PATH}`,
        HOME: home,
        CI: 'true',
        DHPK_CONSUMER_PROBE_EXECUTE: '1',
      });

      assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
      const stage = JSON.parse(result.stdout);
      const required = stage.acceptance.requiredChecks.find((check) => check.id === 'requirement.agy-loader-authorized');
      const row = stage.surfaceResults.find((entry) => entry.surface === 'agy-plugin');
      assert.strictEqual(required.status, 'BLOCKED', JSON.stringify(required));
      assert.strictEqual(row.requirementEvidence.check1.status, 'BLOCKED');
      assert.strictEqual(row.runtimeEvidence.status, 'NOT_RUN');
      assert.notStrictEqual(stage.runtimeVerified, true);
      assert.strictEqual(fs.existsSync(calls), false);
      assert.deepStrictEqual(fs.readdirSync(home), []);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('default installation acceptance passes configured contracts while runtime remains excluded', () => {
  const root = makeConfiguredScopeRoot([
    '.claude-plugin', 'skills', 'agents', 'modules',
    'rules', 'cursor', 'scripts', 'manifests', 'docs',
    'AGENTS.md',
  ]);
  for (const surface of ['agent-plugin', 'cursor-plugin', 'agy-plugin']) installBuiltPackage(root, surface);
  try {
    withConsumerGateBin((bin) => {
      mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin marketplace" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then echo '[{"id":"dhpk@dhpk","version":"${REAL_VERSION}","scope":"project","installPath":"'"$PWD"'"}]'; exit 0; fi
exit 0
`);
      const res = runCliAtRoot(root, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}` });
      const stage = JSON.parse(res.stdout);
      assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
      assert.strictEqual(stage.acceptance.verdict, 'PASS');
      assert.strictEqual(res.status, 0);
      const expectedSurfaces = ['claude', 'cursor-sync', 'agent-plugin', 'cursor-plugin', 'agy-plugin'];
      assert.deepStrictEqual(stage.surfaceResults.map((row) => row.surface), expectedSurfaces);
      assert.deepStrictEqual(stage.acceptance.requiredChecks.map((check) => check.surface), expectedSurfaces);
      assert.ok(stage.acceptance.requiredChecks.every((check) => check.kind === 'installation' && check.status === 'PASS'));
      assert.ok(stage.surfaceResults.every((result) => result.stage === 'CONSUMER'));
      assert.ok(stage.surfaceResults.some((result) => result.surface === 'agent-plugin'));
      assert.strictEqual(stage.surfaceResults.find((result) => result.surface === 'cursor-sync').status, 'NOT_RUN');
      assert.ok(stage.commands.some((c) => /claude plugin validate .* --strict/.test(c.cmd) && c.exitCode === 0), JSON.stringify(stage));
      assert.ok(stage.acceptance.excludedChecks.some((check) => (
        check.surface === 'cursor-sync' && check.kind === 'native' && check.status === 'NOT_RUN'
      )), JSON.stringify(stage.acceptance));
      for (const surface of ['codex-sync', 'codex-native']) {
        assert.ok(stage.acceptance.excludedChecks.some((check) => (
          check.surface === surface && check.status === 'NOT_CONFIGURED'
        )), JSON.stringify(stage.acceptance));
      }
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('routes the portable Agent Plugin package through its dedicated probe', () => {
  const res = runCli({ PATH: NODE_BASH_ONLY_PATH, CI: 'true', DHPK_CONSUMER_PROBE_EXECUTE: '1' });
  const stage = JSON.parse(res.stdout);
  const agent = stage.surfaceResults.find((result) => result.surface === 'agent-plugin');
  assert.ok(agent, JSON.stringify(stage));
  assert.strictEqual(agent.status, 'UNAVAILABLE', JSON.stringify(agent));
  const agentCommands = agent.commands.map((command) => command.cmd).join('\n');
  assert.strictEqual(agentCommands, '');
  assert.doesNotMatch(agentCommands, /--execute/);
  assert.strictEqual(agent.installationEvidence.status, 'PASS', JSON.stringify(agent));
  assert.strictEqual(agent.runtimeEvidence.status, 'UNAVAILABLE', JSON.stringify(agent));
});

test('selected Agent Plugin evidence reports the portable runtime as unavailable when not executed', () => {
  const res = spawnSync('node', [CLI, '--version', REAL_VERSION, '--repo-root', ROOT, '--surface', 'agent-plugin'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: NODE_BASH_ONLY_PATH },
  });
  assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
  assert.strictEqual(stage.acceptance.verdict, 'PASS');
  assert.strictEqual(stage.surfaceResults.length, 1, JSON.stringify(stage));
  assert.strictEqual(stage.surfaceResults[0].surface, 'agent-plugin');
  assert.strictEqual(stage.surfaceResults[0].status, 'UNAVAILABLE');
});

test('Cursor plugin installation acceptance requires its sibling Agent package closure', () => {
  const validRoot = makeProjectedPackageRoot();
  const missingRoot = makeProjectedPackageRoot({ includeAgent: false });
  try {
    const valid = runCliAtRoot(validRoot, { PATH: NODE_BASH_ONLY_PATH }, ['--surface', 'cursor-plugin']);
    assert.strictEqual(valid.status, 0, valid.stdout + valid.stderr);
    const validStage = JSON.parse(valid.stdout);
    const validCursor = validStage.surfaceResults.find((result) => result.surface === 'cursor-plugin');
    assert.strictEqual(validStage.acceptance.verdict, 'PASS', JSON.stringify(validStage.acceptance));
    assert.strictEqual(validCursor.installationEvidence.status, 'PASS', JSON.stringify(validCursor));
    assert.strictEqual(validCursor.installationEvidence.companion.status, 'PASS', JSON.stringify(validCursor));
    assert.strictEqual(validCursor.runtimeEvidence.status, 'UNAVAILABLE', JSON.stringify(validCursor));

    const missing = runCliAtRoot(missingRoot, { PATH: NODE_BASH_ONLY_PATH }, ['--surface', 'cursor-plugin']);
    assert.strictEqual(missing.status, 1, missing.stdout + missing.stderr);
    const missingStage = JSON.parse(missing.stdout);
    const missingCursor = missingStage.surfaceResults.find((result) => result.surface === 'cursor-plugin');
    assert.strictEqual(missingStage.acceptance.verdict, 'FAIL', JSON.stringify(missingStage.acceptance));
    assert.strictEqual(missingCursor.status, 'UNAVAILABLE', JSON.stringify(missingCursor));
    assert.strictEqual(missingCursor.installationEvidence.status, 'FAIL', JSON.stringify(missingCursor));
    assert.strictEqual(missingCursor.installationEvidence.companion.status, 'FAIL', JSON.stringify(missingCursor));
    assert.notStrictEqual(missingStage.runtimeVerified, true);
  } finally {
    fs.rmSync(validRoot, { recursive: true, force: true });
    fs.rmSync(missingRoot, { recursive: true, force: true });
  }
});

test('verifies the Cursor project-local sync route in an isolated project', () => {
  const res = runCli({ PATH: NODE_BASH_ONLY_PATH });
  const stage = JSON.parse(res.stdout);
  const cursorSync = stage.surfaceResults.find((result) => result.surface === 'cursor-sync');
  assert.ok(cursorSync, JSON.stringify(stage));
  assert.strictEqual(cursorSync.status, 'NOT_RUN', JSON.stringify(cursorSync));
  assert.strictEqual(cursorSync.stage, 'CONSUMER');
  assert.strictEqual(cursorSync.adapter.id, 'cursor-sync-installer');
  assert.ok(cursorSync.artifacts.some((artifact) => artifact.receipt === '<sandbox>/.cursor/.dhpk-installed.json'), JSON.stringify(cursorSync));
  assert.ok(cursorSync.artifacts.some((artifact) => artifact.receipt === '<sandbox>/.agents/.dhpk-installed.json' && artifact.bindingShape === 'native-link'), JSON.stringify(cursorSync));
});

test('selected Cursor sync evidence keeps the gate pending without a Cursor client probe', () => {
  const res = spawnSync('node', [CLI, '--version', REAL_VERSION, '--repo-root', ROOT, '--surface', 'cursor-sync'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: NODE_BASH_ONLY_PATH },
  });
  assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
  assert.strictEqual(stage.acceptance.verdict, 'PASS');
  assert.strictEqual(stage.surfaceResults.length, 1, JSON.stringify(stage));
  assert.strictEqual(stage.surfaceResults[0].surface, 'cursor-sync');
  assert.strictEqual(stage.surfaceResults[0].status, 'NOT_RUN');
  assert.strictEqual(stage.surfaceResults[0].installationEvidence.status, 'PASS');
  assert.ok(stage.commands.some((command) => /install-cursor-harness/.test(command.cmd)), JSON.stringify(stage.commands));
});

test('selected Cursor sync accepts the installation contract while retaining native NOT_RUN evidence', () => {
  const res = runCli({ PATH: NODE_BASH_ONLY_PATH, CI: 'true' }, ['--surface', 'cursor-sync']);
  assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  const cursorSync = stage.surfaceResults.find((result) => result.surface === 'cursor-sync');

  assert.strictEqual(stage.schemaVersion, 2, JSON.stringify(stage));
  assert.strictEqual(stage.stage, 'CONSUMER');
  assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
  assert.strictEqual(stage.acceptance.verdict, 'PASS', JSON.stringify(stage.acceptance));
  assert.ok(stage.acceptance.requiredChecks.some((check) => (
    check.kind === 'installation'
      && check.surface === 'cursor-sync'
      && check.status === 'PASS'
      && check.evidenceRef === 'surfaceResults.cursor-sync.installationEvidence'
  )), JSON.stringify(stage.acceptance));
  assert.ok(stage.acceptance.excludedChecks.some((check) => (
    check.kind === 'native'
      && check.surface === 'cursor-sync'
      && check.status === 'NOT_RUN'
      && check.evidenceRef === 'surfaceResults.cursor-sync.runtimeEvidence'
  )), JSON.stringify(stage.acceptance));
  assert.strictEqual(cursorSync.status, 'NOT_RUN', JSON.stringify(cursorSync));
  assert.strictEqual(cursorSync.installationEvidence.status, 'PASS', JSON.stringify(cursorSync));
  assert.notStrictEqual(stage.runtimeVerified, true);
});

test('selected Codex sync accepts installation without running the named-role probe from CI or execute flags', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'codex-argv.log');
    const codexHome = path.join(bin, 'empty-codex-home');
    fs.mkdirSync(codexHome);
    mkBinStub(bin, 'codex', `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = "--version" ]; then echo 'codex-cli fixture'; fi
exit 0
`);

    const res = runCli({
      PATH: `${bin}:${NODE_BASH_ONLY_PATH}`,
      CODEX_HOME: codexHome,
      CI: 'true',
      DHPK_CONSUMER_PROBE_EXECUTE: '1',
    }, ['--surface', 'codex-sync']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    const stage = JSON.parse(res.stdout);
    const codexSync = stage.surfaceResults.find((result) => result.surface === 'codex-sync');

    assert.strictEqual(stage.schemaVersion, 2, JSON.stringify(stage));
    assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
    assert.strictEqual(stage.acceptance.verdict, 'PASS', JSON.stringify(stage.acceptance));
    assert.strictEqual(codexSync.installationEvidence.status, 'PASS', JSON.stringify(codexSync));
    assert.strictEqual(codexSync.runtimeEvidence.status, 'NOT_RUN', JSON.stringify(codexSync));
    assert.ok(stage.acceptance.excludedChecks.some((check) => (
      check.kind === 'native' && check.surface === 'codex-sync' && check.status === 'NOT_RUN'
    )), JSON.stringify(stage.acceptance));
    const codexArguments = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    assert.doesNotMatch(codexArguments, /(?:^|\n)exec(?:\s|$)/m, 'ordinary acceptance ran a Codex prompt');
    assert.notStrictEqual(stage.runtimeVerified, true);
  });
});

test('requirements select a deterministic surface and accept a passing installation contract', () => {
  const res = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['cursor-sync'],
    checks: [{
      id: 'cursor-receipt',
      surface: 'cursor-sync',
      host: 'cursor',
      capability: 'installation-contract',
      trigger: 'loader-change',
      reason: 'Confirm the installed project receipt.',
      question: 'Did the sync contract pass?',
      evidenceKind: 'contract',
      authorization: { authorized: false },
    }],
  }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.strictEqual(stage.acceptance.verdict, 'PASS', JSON.stringify(stage));
  assert.deepStrictEqual(stage.surfaceResults.map((result) => result.surface), ['cursor-sync']);
  assert.ok(stage.acceptance.requiredChecks.some((check) => (
    check.id === 'requirement.cursor-receipt'
      && check.status === 'PASS'
      && check.evidenceRef === 'surfaceResults.cursor-sync.requirementEvidence.check1'
  )), JSON.stringify(stage.acceptance));
  const normalized = normalizeConsumerEvidence(stage);
  assert.deepStrictEqual(normalized.acceptance, stage.acceptance);
});

test('requirements bind Agent Plugin and Cursor Plugin surfaces to the canonical Cursor Host', () => {
  const res = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['agent-plugin'],
    checks: [{
      id: 'agent-package',
      surface: 'agent-plugin',
      host: 'cursor',
      capability: 'installation-contract',
      trigger: 'loader-change',
      reason: 'Confirm the portable package contract.',
      question: 'Does the Agent Plugin package satisfy the contract?',
      evidenceKind: 'contract',
      authorization: { authorized: false },
    }],
  }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.strictEqual(stage.acceptance.verdict, 'PASS', JSON.stringify(stage.acceptance));
  assert.strictEqual(stage.acceptance.requiredChecks.find((check) => check.id === 'requirement.agent-package').status, 'PASS');
  assert.strictEqual(stage.surfaceResults.find((result) => result.surface === 'agent-plugin').runtimeEvidence.status, 'UNAVAILABLE');
});

test('unsupported native capabilities stay BLOCKED without invoking native adapters', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'codex-argv.log');
    const codexHome = path.join(bin, 'empty-codex-home');
    fs.mkdirSync(codexHome);
    mkBinStub(bin, 'codex', `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 0\n`);
    const res = runRequirements({
      schema: 'dhpk.consumer-requirements.v1',
      selectedSurfaces: ['codex-sync'],
      checks: [{
        id: 'named-role-runtime',
        surface: 'codex-sync',
        host: 'codex',
        capability: 'named-agent-dispatch',
        trigger: 'role-registration-change',
        reason: 'Verify native named-role dispatch.',
        question: 'Can the host discover the registered role?',
        evidenceKind: 'native',
        authorization: { authorized: true },
      }],
    }, {
      PATH: `${bin}:${NODE_BASH_ONLY_PATH}`,
      CODEX_HOME: codexHome,
      CI: 'true',
      DHPK_CONSUMER_PROBE_EXECUTE: '1',
    });
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
    assert.ok(stage.acceptance.requiredChecks.some((check) => (
      check.id === 'requirement.named-role-runtime' && check.status === 'BLOCKED'
    )), JSON.stringify(stage.acceptance));
    const codexArguments = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    assert.doesNotMatch(codexArguments, /(?:^|\n)exec(?:\s|$)/m, 'native requirement ran a Codex prompt');
  });
});

test('activation defects for a mapped Codex role pass only with receipt-bound role and resource evidence', () => {
  const res = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['codex-sync'],
    checks: [{
      id: 'security-reviewer-materialization',
      surface: 'codex-sync',
      host: 'codex',
      capability: 'named-role-security-reviewer',
      trigger: 'activation-defect',
      reason: 'Reproduce the affected role materialization path.',
      question: 'Are the role and its prompt-defense resource installed from the current receipt?',
      evidenceKind: 'contract',
      authorization: { authorized: false },
    }],
  }, { PATH: NODE_BASH_ONLY_PATH });

  assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  const codex = stage.surfaceResults.find((entry) => entry.surface === 'codex-sync');
  const evidence = codex.requirementEvidence.check1;
  assert.strictEqual(stage.acceptance.verdict, 'PASS', JSON.stringify(stage.acceptance));
  assert.strictEqual(stage.acceptance.requiredChecks.find((check) => check.id === 'requirement.security-reviewer-materialization').status, 'PASS');
  assert.strictEqual(evidence.id, 'security-reviewer-materialization');
  assert.strictEqual(evidence.host, 'codex');
  assert.strictEqual(evidence.capability, 'named-role-security-reviewer');
  assert.strictEqual(evidence.trigger, 'activation-defect');
  assert.strictEqual(evidence.reason, 'Reproduce the affected role materialization path.');
  assert.strictEqual(evidence.question, 'Are the role and its prompt-defense resource installed from the current receipt?');
  assert.strictEqual(evidence.requestedEvidenceKind, 'contract');
  assert.strictEqual(evidence.evidenceKind, 'contract');
  assert.strictEqual(evidence.authorized, false);
  assert.strictEqual(evidence.checkKey, 'codex-sync:named-role-security-reviewer:contract');
  assert.strictEqual(evidence.contractEvidence.status, 'PASS');
  assert.strictEqual(evidence.contractEvidence.role.path, 'agents/security-reviewer.toml');
  assert.match(evidence.contractEvidence.role.fingerprint, /^[a-f0-9]{64}$/);
  assert.ok(evidence.contractEvidence.resources.some((resource) => (
    resource.path === '.codex/dhpk/agent-traps/_common/prompt-defense.md'
      && /^[a-f0-9]{64}$/.test(resource.fingerprint)
  )), JSON.stringify(evidence.contractEvidence.resources));
  assert.strictEqual(codex.runtimeEvidence.status, 'NOT_RUN');
  assert.notStrictEqual(evidence.runtimeVerified, true);
  assert.notStrictEqual(stage.runtimeVerified, true);
});

test('a tampered installed role remains a required capability failure after installer success', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'bash', `#!/bin/sh
/bin/bash "$@"
result=$?
case "$1" in
  */install-codex-skills.sh)
    if [ "$result" -eq 0 ]; then
      printf '\\n# changed after install\\n' >> "$PWD/.codex/agents/security-reviewer.toml"
    fi
    ;;
esac
exit "$result"
`);
    const res = runRequirements({
      schema: 'dhpk.consumer-requirements.v1',
      selectedSurfaces: ['codex-sync'],
      checks: [{
        id: 'security-reviewer-materialization',
        surface: 'codex-sync',
        host: 'codex',
        capability: 'named-role-security-reviewer',
        trigger: 'activation-defect',
        reason: 'Reproduce the affected role materialization path.',
        question: 'Does the exact role still match its receipt fingerprint?',
        evidenceKind: 'contract',
        authorization: { authorized: false },
      }],
    }, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}` });

    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    const stage = JSON.parse(res.stdout);
    const check = stage.acceptance.requiredChecks.find((entry) => entry.id === 'requirement.security-reviewer-materialization');
    const evidence = stage.surfaceResults.find((entry) => entry.surface === 'codex-sync').requirementEvidence.check1;
    assert.strictEqual(stage.acceptance.verdict, 'FAIL', JSON.stringify(stage.acceptance));
    assert.strictEqual(check.status, 'FAIL', JSON.stringify(check));
    assert.strictEqual(check.evidenceRef, 'surfaceResults.codex-sync.requirementEvidence.check1');
    assert.strictEqual(evidence.contractEvidence.status, 'FAIL', JSON.stringify(evidence));
    assert.strictEqual(evidence.contractEvidence.role.path, 'agents/security-reviewer.toml');
    assert.ok(!stage.acceptance.excludedChecks.some((entry) => entry.id === check.id));
  });
});

test('native Codex requirements execute authorized singleton roles once per capability', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'codex-argv.log');
    const codexHome = path.join(bin, 'source-codex-home');
    fs.mkdirSync(codexHome);
    fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"fixture":"local-only"}\\n', { mode: 0o600 });
    mkBinStub(bin, 'codex', successfulCodexRoleProbeStub(log));
    const makeCheck = (id, capability, authorized) => ({
      id,
      surface: 'codex-sync',
      host: 'codex',
      capability,
      trigger: 'explicit-native',
      reason: 'Verify the selected role dispatch.',
      question: 'Did the exact role start and complete?',
      evidenceKind: 'native',
      authorization: { authorized },
    });
    const res = runRequirements({
      schema: 'dhpk.consumer-requirements.v1',
      selectedSurfaces: ['codex-sync'],
      checks: [
        makeCheck('security-reviewer-authorized', 'named-role-security-reviewer', true),
        makeCheck('security-reviewer-unauthorized', 'named-role-security-reviewer', false),
        makeCheck('explorer-authorized', 'named-role-explorer', true),
        makeCheck('scoped-worker-authorized', 'named-role-scoped-worker', true),
      ],
    }, {
      PATH: `${bin}:${NODE_BASH_ONLY_PATH}`,
      CODEX_HOME: codexHome,
      CI: 'true',
      DHPK_CONSUMER_PROBE_EXECUTE: '1',
    });

    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    const stage = JSON.parse(res.stdout);
    const codex = stage.surfaceResults.find((entry) => entry.surface === 'codex-sync');
    const evidence = codex.requirementEvidence;
    assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
    assert.strictEqual(evidence.check1.status, 'PASS', JSON.stringify(evidence.check1));
    assert.strictEqual(evidence.check1.nativeProof.roles.length, 1);
    assert.deepStrictEqual(evidence.check1.nativeProof.roles[0], {
      id: 'security-reviewer',
      agentTypeAccepted: true,
      threadId: evidence.check1.nativeProof.roles[0].threadId,
      childCompleted: true,
    });
    assert.ok(evidence.check1.nativeProof.roles[0].threadId);
    assert.strictEqual(evidence.check1.nativeProof.cliVersion, 'codex-cli fixture');
    assert.strictEqual(evidence.check1.runtimeVerified, true);
    assert.strictEqual(evidence.check2.status, 'BLOCKED', JSON.stringify(evidence.check2));
    assert.notStrictEqual(evidence.check2.runtimeVerified, true);
    assert.strictEqual(evidence.check1.checkKey, evidence.check2.checkKey);
    assert.notStrictEqual(evidence.check1.checkKey, evidence.check3.checkKey);
    assert.strictEqual(evidence.check3.status, 'PASS', JSON.stringify(evidence.check3));
    assert.strictEqual(evidence.check3.nativeProof.roles.length, 1);
    assert.strictEqual(evidence.check3.nativeProof.roles[0].id, 'explorer');
    assert.strictEqual(evidence.check3.nativeProof.roles[0].agentTypeAccepted, true);
    assert.ok(evidence.check3.nativeProof.roles[0].threadId);
    assert.strictEqual(evidence.check3.nativeProof.roles[0].childCompleted, true);
    assert.strictEqual(evidence.check4.status, 'PASS', JSON.stringify(evidence.check4));
    assert.strictEqual(evidence.check4.nativeProof.roles[0].id, 'scoped-worker');
    assert.strictEqual(evidence.check4.nativeProof.roles[0].agentTypeAccepted, true);
    assert.ok(evidence.check4.nativeProof.roles[0].threadId);
    assert.strictEqual(evidence.check4.nativeProof.roles[0].childCompleted, true);
    assert.match(evidence.check4.identity.sourceFingerprint, /^sha256:[a-f0-9]{64}$/);
    assert.strictEqual(codex.runtimeEvidence.status, 'NOT_RUN');
    assert.notStrictEqual(stage.runtimeVerified, true);
    const roundTrip = normalizeConsumerEvidence(stage);
    const roundTripCodex = roundTrip.surfaceResults.find((entry) => entry.surface === 'codex-sync');
    assert.deepStrictEqual(roundTrip.acceptance, stage.acceptance);
    assert.deepStrictEqual(
      roundTripCodex.requirementEvidence.check1.nativeProof,
      evidence.check1.nativeProof,
    );
    assert.strictEqual(roundTripCodex.requirementEvidence.check1.runtimeVerified, true);
    assert.notStrictEqual(roundTripCodex.runtimeVerified, true);
    assert.notStrictEqual(roundTrip.runtimeVerified, true);
    assert.strictEqual(
      roundTrip.acceptance.requiredChecks.find((check) => check.id === 'requirement.security-reviewer-authorized').evidenceRef,
      'surfaceResults.codex-sync.requirementEvidence.check1',
    );
    const prompts = fs.readFileSync(log, 'utf8').split(/\r?\n/).filter((line) => /^exec /.test(line));
    assert.strictEqual(prompts.length, 3, 'one authorized check per unique role should execute');
    assert.ok(prompts.some((line) => /values: security-reviewer\./.test(line)), prompts.join('\n'));
    assert.ok(prompts.some((line) => /values: explorer\./.test(line)), prompts.join('\n'));
    assert.ok(prompts.some((line) => /values: scoped-worker\./.test(line)), prompts.join('\n'));
    assert.ok(prompts.every((line) => !/values: explorer,|values: security-reviewer,/.test(line)), prompts.join('\n'));
  });
});

test('explicit-native upgrades a contract request and unauthorized package loaders do not inherit execution opt-ins', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'client-argv.log');
    mkBinStub(bin, 'cursor-agent', `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 0\n`);
    const res = runRequirements({
      schema: 'dhpk.consumer-requirements.v1',
      selectedSurfaces: ['agent-plugin'],
      checks: [{
        id: 'agent-loader-native',
        surface: 'agent-plugin',
        host: 'cursor',
        capability: 'package-loader',
        trigger: 'explicit-native',
        reason: 'Explicitly verify package loading.',
        question: 'Did Cursor load the challenged package?',
        evidenceKind: 'contract',
        authorization: { authorized: false },
      }],
    }, {
      PATH: `${bin}:${NODE_BASH_ONLY_PATH}`,
      CI: 'true',
      DHPK_CONSUMER_PROBE_EXECUTE: '1',
    });

    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    const stage = JSON.parse(res.stdout);
    const check = stage.acceptance.requiredChecks.find((entry) => entry.id === 'requirement.agent-loader-native');
    const evidence = stage.surfaceResults.find((entry) => entry.surface === 'agent-plugin').requirementEvidence.check1;
    assert.strictEqual(check.status, 'BLOCKED', JSON.stringify(check));
    assert.strictEqual(check.kind, 'native');
    assert.strictEqual(evidence.requestedEvidenceKind, 'contract');
    assert.strictEqual(evidence.evidenceKind, 'native');
    assert.strictEqual(evidence.authorized, false);
    assert.strictEqual(evidence.checkKey, 'agent-plugin:package-loader:native');
    assert.strictEqual(fs.existsSync(log), false, 'CI and inherited execute flags must not run an unauthorized loader');
  });
});

function assertAuthorizedLoaderAcceptance(result, surface, adapterRoute) {
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const stage = JSON.parse(result.stdout);
  const surfaceResult = stage.surfaceResults.find((entry) => entry.surface === surface);
  const evidence = surfaceResult.requirementEvidence.check1;
  const accepted = stage.acceptance.requiredChecks.find((check) => check.id === 'requirement.loader-native');
  assert.strictEqual(stage.acceptance.verdict, 'PASS', JSON.stringify(stage.acceptance));
  assert.strictEqual(accepted.status, 'PASS', JSON.stringify(accepted));
  assert.strictEqual(accepted.kind, 'native');
  assert.strictEqual(accepted.evidenceRef, `surfaceResults.${surface}.requirementEvidence.check1`);
  assert.strictEqual(evidence.status, 'PASS', JSON.stringify(evidence));
  assert.strictEqual(evidence.requestedEvidenceKind, 'contract');
  assert.strictEqual(evidence.evidenceKind, 'native');
  assert.strictEqual(evidence.authorized, true);
  assert.deepStrictEqual(evidence.adapter, { id: 'consumer-platform-probe', version: '1.0.0' });
  assert.strictEqual(evidence.runtimeVerified, true);
  assert.strictEqual(evidence.nativeProof.executionOrigin, 'native');
  assert.strictEqual(evidence.nativeProof.adapterRoute, adapterRoute);
  assert.strictEqual(evidence.nativeProof.exit_code, 0);
  assert.strictEqual(evidence.nativeProof.network, 'shared');
  assert.strictEqual(evidence.nativeProof.challenge_verified, true);
  assert.strictEqual(evidence.nativeProof.loader_attestation, true);
  assert.ok(evidence.nativeProof.session_files.includes('.config/cursor/auth.json'));
  assert.notStrictEqual(stage.runtimeVerified, true);
  assert.notStrictEqual(surfaceResult.runtimeVerified, true);
  const roundTrip = normalizeConsumerEvidence(stage);
  const roundTripSurface = roundTrip.surfaceResults.find((entry) => entry.surface === surface);
  assert.deepStrictEqual(roundTrip.acceptance, stage.acceptance);
  assert.deepStrictEqual(roundTripSurface.requirementEvidence.check1.nativeProof, evidence.nativeProof);
  assert.strictEqual(roundTripSurface.requirementEvidence.check1.runtimeVerified, true);
  assert.notStrictEqual(roundTrip.runtimeVerified, true);
  assert.notStrictEqual(roundTripSurface.runtimeVerified, true);
}

test('authorized Agent Plugin loader requirement passes through the challenged one-package CLI route', () => {
  const root = makeProjectedPackageRoot({ includeAgent: true, includeCursor: false });
  try {
    const bin = path.join(root, 'fixture-bin');
    const home = path.join(root, 'fixture-home');
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(path.join(home, '.config', 'cursor'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'cursor', 'auth.json'), '{"fixture":"local-only"}\n', { mode: 0o600 });
    mkBinStub(bin, 'cursor-agent', successfulCursorLoaderProbeStub(1));
    const sandboxFixture = testCursorSandboxSimulation(root, bin);

    const result = runRequirementsAtRoot(root, {
      schema: 'dhpk.consumer-requirements.v1',
      selectedSurfaces: ['agent-plugin'],
      checks: [{
        id: 'loader-native',
        surface: 'agent-plugin',
        host: 'cursor',
        capability: 'package-loader',
        trigger: 'explicit-native',
        reason: 'Verify the authorized portable package loader.',
        question: 'Did Cursor load the challenged Agent Plugin package?',
        evidenceKind: 'contract',
        authorization: { authorized: true },
      }],
    }, { ...sandboxFixture, HOME: home });

    assertAuthorizedLoaderAcceptance(result, 'agent-plugin', 'agent-plugin-loader');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('authorized Cursor Plugin loader requirement passes through the challenged two-package CLI route', () => {
  const root = makeProjectedPackageRoot({ includeAgent: true, includeCursor: true });
  try {
    const bin = path.join(root, 'fixture-bin');
    const home = path.join(root, 'fixture-home');
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(path.join(home, '.config', 'cursor'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'cursor', 'auth.json'), '{"fixture":"local-only"}\n', { mode: 0o600 });
    mkBinStub(bin, 'cursor-agent', successfulCursorLoaderProbeStub(2));
    const sandboxFixture = testCursorSandboxSimulation(root, bin);

    const result = runRequirementsAtRoot(root, {
      schema: 'dhpk.consumer-requirements.v1',
      selectedSurfaces: ['cursor-plugin'],
      checks: [{
        id: 'loader-native',
        surface: 'cursor-plugin',
        host: 'cursor',
        capability: 'package-loader',
        trigger: 'explicit-native',
        reason: 'Verify the authorized Cursor package loader.',
        question: 'Did Cursor load the challenged Cursor Plugin package?',
        evidenceKind: 'contract',
        authorization: { authorized: true },
      }],
    }, { ...sandboxFixture, HOME: home });

    assertAuthorizedLoaderAcceptance(result, 'cursor-plugin', 'cursor-plugin-loader');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('requirements reject malformed schemas and conflicting CLI surface scope before adapters', () => {
  const malformed = runRequirements({ schema: 'unknown', checks: [] }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(malformed.status, 2, malformed.stdout + malformed.stderr);
  assert.match(malformed.stderr, /requirements.*schema/i);

  const validCheck = {
    id: 'codex-native', surface: 'codex-sync', host: 'codex', capability: 'named-role-registration',
    trigger: 'explicit-native', reason: 'Check native dispatch.', question: 'Can it dispatch?',
    evidenceKind: 'native', authorization: { authorized: true },
  };
  const mismatched = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['codex-sync'],
    checks: [validCheck],
  }, { PATH: NODE_BASH_ONLY_PATH }, ['--surface', 'cursor-sync']);
  assert.strictEqual(mismatched.status, 2, mismatched.stdout + mismatched.stderr);
  assert.match(mismatched.stderr, /surface.*conflict/i);

  const wrongHost = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['codex-sync'],
    checks: [{ ...validCheck, host: 'cursor' }],
  }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(wrongHost.status, 2, wrongHost.stdout + wrongHost.stderr);
  assert.match(wrongHost.stderr, /host.*surface/i);

  const dottedId = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['codex-sync'],
    checks: [{ ...validCheck, id: 'codex.roles.native' }],
  }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(dottedId.status, 2, dottedId.stdout + dottedId.stderr);
  assert.match(dottedId.stderr, /id.*invalid/i);

  const oversized = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['codex-sync'],
    checks: [validCheck],
    ignored: 'x'.repeat(65 * 1024),
  }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(oversized.status, 2, oversized.stdout + oversized.stderr);
  assert.match(oversized.stderr, /bound/i);
});

test('out-of-scope explicit native requirements remain required without invoking their adapter', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'codex-argv.log');
    const codexHome = path.join(bin, 'empty-codex-home');
    fs.mkdirSync(codexHome);
    mkBinStub(bin, 'codex', `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 0\n`);
    const res = runRequirements({
      schema: 'dhpk.consumer-requirements.v1',
      selectedSurfaces: ['cursor-sync'],
      checks: [{
        id: 'cursor-contract', surface: 'cursor-sync', host: 'cursor', capability: 'sync',
        trigger: 'new-host', reason: 'Check cursor sync.', question: 'Did sync pass?',
        evidenceKind: 'contract', authorization: { authorized: false },
      }, {
        id: 'codex-native', surface: 'codex-sync', host: 'codex', capability: 'runtime',
        trigger: 'explicit-native', reason: 'Check native dispatch.', question: 'Can it dispatch?',
        evidenceKind: 'native', authorization: { authorized: true },
      }],
    }, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}`, CODEX_HOME: codexHome });
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
    assert.ok(stage.acceptance.requiredChecks.some((check) => (
      check.id === 'requirement.codex-native' && check.status === 'BLOCKED'
    )), JSON.stringify(stage.acceptance));
    assert.ok(stage.acceptance.excludedChecks.every((check) => check.id !== 'requirement.codex-native'));
    assert.deepStrictEqual(stage.surfaceResults.map((result) => result.surface), ['cursor-sync', 'codex-sync']);
    assert.strictEqual(fs.existsSync(log), false, 'unselected Codex adapter ran');
  });
});

test('activation-defect requirements cannot pass from installation evidence alone', () => {
  const res = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['cursor-sync'],
    checks: [{
      id: 'cursor-activation-defect',
      surface: 'cursor-sync',
      host: 'cursor',
      capability: 'installation-contract',
      trigger: 'activation-defect',
      reason: 'A known activation defect is under investigation.',
      question: 'Does the native loader activate the package?',
      evidenceKind: 'contract',
      authorization: { authorized: false },
    }],
  }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(res.status, 1, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
  assert.ok(stage.acceptance.requiredChecks.some((check) => (
    check.id === 'requirement.cursor-activation-defect' && check.status === 'BLOCKED'
  )), JSON.stringify(stage.acceptance));
  assert.strictEqual(stage.surfaceResults[0].installationEvidence.status, 'PASS');
});

test('unsupported contract capabilities stay required and BLOCKED', () => {
  const res = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['cursor-sync'],
    checks: [{
      id: 'cursor-custom-loader',
      surface: 'cursor-sync',
      host: 'cursor',
      capability: 'custom-loader-activation',
      trigger: 'loader-change',
      reason: 'Verify custom loader activation.',
      question: 'Does this loader activate?',
      evidenceKind: 'contract',
      authorization: { authorized: false },
    }],
  }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(res.status, 1, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.ok(stage.acceptance.requiredChecks.some((check) => (
    check.id === 'requirement.cursor-custom-loader' && check.status === 'BLOCKED'
  )), JSON.stringify(stage.acceptance));
});

test('default scope runs configured targets and excludes unconfigured Hosts without probing them', () => {
  const configuredRoot = makeConfiguredScopeRoot([
    '.claude-plugin',
    'skills',
    'agents',
    'modules',
  ]);
  try {
    withConsumerGateBin((bin) => {
      const codexLog = path.join(bin, 'codex-argv.log');
      mkBinStub(bin, 'claude', recordingClaudeScript(path.join(bin, 'claude-argv.log')));
      mkBinStub(bin, 'codex', `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(codexLog)}\nexit 0\n`);

      const result = runCliAtRoot(configuredRoot, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}` });
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      const stage = JSON.parse(result.stdout);
      assert.strictEqual(stage.acceptance.verdict, 'PASS', JSON.stringify(stage.acceptance));
      assert.deepStrictEqual(stage.surfaceResults.map((entry) => entry.surface), ['claude']);
      assert.deepStrictEqual(stage.acceptance.requiredChecks.map((check) => check.surface), ['claude']);
      assert.ok(['codex-sync', 'codex-native', 'cursor-sync', 'agent-plugin', 'cursor-plugin']
        .every((surface) => stage.acceptance.excludedChecks.some((check) => (
          check.surface === surface && check.status === 'NOT_CONFIGURED'
        ))), JSON.stringify(stage.acceptance.excludedChecks));
      assert.strictEqual(fs.existsSync(codexLog), false, 'unconfigured Codex adapters were invoked');
    });
  } finally {
    fs.rmSync(configuredRoot, { recursive: true, force: true });
  }
});

test('default scope with no configured target blocks without invoking adapters', () => {
  const emptyRoot = makeConfiguredScopeRoot();
  try {
    const result = runCliAtRoot(emptyRoot, { PATH: NODE_BASH_ONLY_PATH });
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    const stage = JSON.parse(result.stdout);
    assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
    assert.deepStrictEqual(stage.surfaceResults, []);
    assert.deepStrictEqual(stage.commands, []);
    assert.ok(stage.acceptance.requiredChecks.some((check) => (
      check.id === 'scope.configuration'
        && check.surface === 'consumer-scope'
        && check.status === 'BLOCKED'
        && check.evidenceRef === null
    )), JSON.stringify(stage.acceptance));
    assert.strictEqual(stage.acceptance.excludedChecks.length, 7, JSON.stringify(stage.acceptance));
    assert.ok(stage.acceptance.excludedChecks.every((check) => check.status === 'NOT_CONFIGURED'));
    assert.doesNotThrow(() => normalizeConsumerEvidence(stage));
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('an explicit surface runs its adapter even when no default configuration marker exists', () => {
  const emptyRoot = makeConfiguredScopeRoot();
  try {
    const result = runCliAtRoot(emptyRoot, { PATH: NODE_BASH_ONLY_PATH }, ['--surface', 'codex-native']);
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    const stage = JSON.parse(result.stdout);
    assert.deepStrictEqual(stage.surfaceResults.map((entry) => entry.surface), ['codex-native']);
    assert.strictEqual(stage.surfaceResults[0].status, 'UNAVAILABLE');
    assert.ok(stage.acceptance.requiredChecks.some((check) => check.surface === 'codex-native'));
    assert.ok(!stage.acceptance.excludedChecks.some((check) => check.surface === 'codex-native'));
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('successful Codex native smoke evidence round-trips through final consumer normalization', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-codex-native-gate-fixture-'));
  try {
    const tests = path.join(root, 'tests');
    fs.mkdirSync(tests, { recursive: true });
    fs.writeFileSync(
      path.join(tests, 'codex-native-install-smoke.test.js'),
      "console.log('controlled Codex native installation fixture');\n",
    );
    withConsumerGateBin((bin) => {
      mkBinStub(bin, 'codex', `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi
exit 0
`);
      const result = runCliAtRoot(root, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'codex-native']);
      assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const stage = JSON.parse(result.stdout);
      assert.strictEqual(stage.surfaceResults[0].status, 'PASS', JSON.stringify(stage));
      assert.strictEqual(stage.surfaceResults[0].installationEvidence.status, 'PASS', JSON.stringify(stage));
      const normalized = normalizeConsumerEvidence(stage);
      assert.strictEqual(normalized.acceptance.requiredChecks[0].evidenceRef, 'surfaceResults.codex-native.installationEvidence');
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('authorized explicit-native installation-contract checks remain BLOCKED when unsupported', () => {
  const res = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['cursor-sync'],
    checks: [{
      id: 'native-trigger-check',
      surface: 'cursor-sync',
      host: 'cursor',
      capability: 'installation-contract',
      trigger: 'explicit-native',
      reason: 'Verify the explicitly requested native behavior.',
      question: 'Was the native behavior observed?',
      evidenceKind: 'contract',
      authorization: { authorized: true },
    }],
  }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(res.status, 1, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
  assert.deepStrictEqual(
    stage.acceptance.requiredChecks.filter((check) => check.id.startsWith('requirement.'))
      .map((check) => check.status),
    ['BLOCKED'],
  );
});

test('valid hyphenated requirement IDs normalize without dangling evidence references', () => {
  const res = runRequirements({
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['cursor-sync'],
    checks: [{
      id: 'token-mapping',
      surface: 'cursor-sync',
      host: 'cursor',
      capability: 'installation-contract',
      trigger: 'loader-change',
      reason: 'Confirm the loader mapping contract.',
      question: 'Does the installed contract include the mapping?',
      evidenceKind: 'contract',
      authorization: { authorized: false },
    }],
  }, { PATH: NODE_BASH_ONLY_PATH });
  assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  const stage = JSON.parse(res.stdout);
  assert.doesNotThrow(() => normalizeConsumerEvidence(stage));
  assert.strictEqual(
    stage.acceptance.requiredChecks.find((check) => check.id === 'requirement.token-mapping').status,
    'PASS',
  );
});

test('requirements FIFO inputs are rejected promptly without blocking the gate', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-fifo-'));
  const fifo = path.join(directory, 'requirements.json');
  try {
    const created = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
    assert.strictEqual(created.status, 0, created.stdout + created.stderr);
    const result = spawnSync(process.execPath, [
      CLI,
      '--version',
      REAL_VERSION,
      '--repo-root',
      ROOT,
      '--requirements',
      fifo,
    ], {
      encoding: 'utf8',
      env: { ...process.env, PATH: NODE_BASH_ONLY_PATH },
      timeout: 1500,
    });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /requirements file could not be read/i);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Claude strict validation uses a consumer-shaped staged package without the development root instructions', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-validation.log');
    const installedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-installed-cache-'));
    try {
      mkBinStub(bin, 'claude', `#!/bin/sh
LOG=${JSON.stringify(log)}
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then
  printf 'VALIDATE_CWD=%s\\n' "$PWD" >> "$LOG"
  printf 'VALIDATE_MANIFEST=%s\\n' "$3" >> "$LOG"
  printf 'VALIDATE_FLAG=%s\\n' "$4" >> "$LOG"
  case "$PWD" in
    *dhpk-claude-validation-*)
  for path in .claude-plugin/plugin.json skills agents modules; do
    if [ ! -e "$PWD/$path" ]; then printf 'MISSING=%s\\n' "$path" >> "$LOG"; exit 2; fi
  done
  if [ -e "$PWD/CLAUDE.md" ]; then printf 'ROOT_CLAUDE_PRESENT=1\\n' >> "$LOG"; exit 3; fi
      ;;
  esac
  exit 0
fi
if [ "$1 $2 $3" = "plugin marketplace add" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then echo '[{"id":"dhpk@dhpk","version":"${REAL_VERSION}","scope":"project","installPath":${JSON.stringify(installedRoot)}}]'; exit 0; fi
if [ "$1 $2" = "plugin uninstall" ] || [ "$1 $2" = "plugin remove" ]; then exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace remove" ] || [ "$1 $2 $3" = "plugin marketplace rm" ]; then exit 0; fi
exit 0
`);
      const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      const stage = JSON.parse(res.stdout);
      assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));

      const logText = fs.readFileSync(log, 'utf8');
      const validationCwd = /^VALIDATE_CWD=(.+)$/m.exec(logText);
      const validationManifest = /^VALIDATE_MANIFEST=(.+)$/m.exec(logText);
      const validationFlag = /^VALIDATE_FLAG=(.+)$/m.exec(logText);
      assert.ok(validationCwd, logText);
      assert.ok(validationManifest, logText);
      assert.ok(validationFlag, logText);
      assert.strictEqual(validationFlag[1], '--strict');
      // macOS may render /var/folders as /private/var/folders in $PWD while
      // Node retains the lexical temp path in the argv; compare the unique
      // stage directory rather than the symlinked prefix.
      assert.strictEqual(
        path.basename(path.dirname(path.dirname(validationManifest[1]))),
        path.basename(validationCwd[1]),
      );
      assert.match(validationManifest[1], /[\\/]\.claude-plugin[\\/]plugin\.json$/);
      assert.notStrictEqual(validationCwd[1], ROOT);
      assert.match(validationCwd[1], /[\\/]dhpk-claude-validation-/);
      assert.doesNotMatch(logText, /MISSING=|ROOT_CLAUDE_PRESENT/);
    } finally {
      fs.rmSync(installedRoot, { recursive: true, force: true });
    }
  });
});

test('fails closed when Claude omits the installed cache path', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace add" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then echo '[{"id":"dhpk@dhpk","version":"${REAL_VERSION}","scope":"project"}]'; exit 0; fi
if [ "$1 $2" = "plugin uninstall" ] || [ "$1 $2" = "plugin remove" ]; then exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace remove" ] || [ "$1 $2 $3" = "plugin marketplace rm" ]; then exit 0; fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0, res.stdout + res.stderr);
    const stage = JSON.parse(res.stdout);
    const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
    assert.strictEqual(claude.status, 'FAIL', JSON.stringify(stage));
    assert.match(claude.reasons.join('\n'), /installPath|installed-cache.*NOT RUN/i);
    assert.ok(claude.commands.some((command) => command.status === 'NOT RUN' && /<installed>/.test(command.cmd)), JSON.stringify(stage));
  });
});

test('Claude consumer gate validates the installed cache manifest after marketplace install', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-installed-validation.log');
    const installedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-installed-cache-'));
    try {
      mkBinStub(bin, 'claude', `#!/bin/sh
LOG=${JSON.stringify(log)}
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then
  printf 'VALIDATE_CWD=%s\\n' "$PWD" >> "$LOG"
  printf 'VALIDATE_MANIFEST=%s\\n' "$3" >> "$LOG"
  exit 0
fi
if [ "$1 $2 $3" = "plugin marketplace add" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then
  echo '[{"id":"dhpk@dhpk","version":"${REAL_VERSION}","scope":"project","installPath":${JSON.stringify(installedRoot)}}]'
  exit 0
fi
if [ "$1 $2" = "plugin uninstall" ] || [ "$1 $2" = "plugin remove" ]; then exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace remove" ] || [ "$1 $2 $3" = "plugin marketplace rm" ]; then exit 0; fi
exit 0
`);
      const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      const stage = JSON.parse(res.stdout);
      assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
      assert.ok(stage.commands.some((command) => command.cmd === 'claude plugin validate <installed>/.claude-plugin/plugin.json --strict' && command.exitCode === 0), JSON.stringify(stage));
      const logText = fs.readFileSync(log, 'utf8');
      assert.strictEqual((logText.match(/^VALIDATE_MANIFEST=/gm) || []).length, 2, logText);
      assert.match(logText, new RegExp(`VALIDATE_CWD=.*${path.basename(installedRoot)}`));
    } finally {
      fs.rmSync(installedRoot, { recursive: true, force: true });
    }
  });
});

test('fails when the stubbed claude CLI reports a version mismatch after install', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin marketplace" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then echo '[{"id":"dhpk@dhpk","version":"0.0.1"}]'; exit 0; fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'FAIL');
    assert.ok(stage.failureReasons.some((r) => /0\.0\.1/.test(r)));
  });
});

test('selects the project-scoped Claude installation when a stale user installation is listed first', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin marketplace" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then
  echo '[{"id":"dhpk@dhpk","version":"0.44.0","scope":"user"},{"id":"dhpk@dhpk","version":"${REAL_VERSION}","scope":"project","projectPath":"'"$PWD"'","installPath":"'"$PWD"'"}]'
  exit 0
fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
    const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
    assert.ok(claude, JSON.stringify(stage));
    assert.strictEqual(claude.status, 'PASS', JSON.stringify(claude));
  });
});

test('rejects an explicitly user-scoped Claude installation when project scope is absent', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin marketplace" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then
  echo '[{"id":"dhpk@dhpk","version":"${REAL_VERSION}","scope":"user"}]'
  exit 0
fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0, res.stdout + res.stderr);
    const stage = JSON.parse(res.stdout);
    const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
    assert.ok(claude, JSON.stringify(stage));
    assert.strictEqual(claude.status, 'FAIL', JSON.stringify(stage));
    assert.match(claude.reasons.join('\n'), /not present|scope|project/i);
  });
});

test('blocks the consumer gate when official Claude strict validation fails', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '2.1.223'; exit 0; fi
if [ "$1 $2" = "plugin marketplace" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then echo 'skills/dhpk-ios-platform/SKILL.md: YAML frontmatter failed to parse' >&2; exit 1; fi
if [ "$1 $2" = "plugin list" ]; then echo '[{"id":"dhpk@dhpk","version":"${REAL_VERSION}"}]'; exit 0; fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'FAIL', JSON.stringify(stage));
    assert.ok(stage.failureReasons.some((r) => /official.*strict|claude.*validate|ios-platform/i.test(r)), JSON.stringify(stage));
    assert.ok(stage.commands.some((c) => /claude plugin validate .* --strict/.test(c.cmd) && c.exitCode !== 0), JSON.stringify(stage));
  });
});

test('duplicate Codex surfaces use the deterministic PASS/WARN/BLOCKED matrix', () => {
  const base = { id: 'dhpk:demo', version: '1.0.0', owned: true, current: true };
  assert.strictEqual(evaluateCodexSurfaceMatrix({
    project: { ...base, fingerprint: 'same' },
    native: { ...base, fingerprint: 'same' },
    precedence: 'project-local',
    nativeExperimental: true,
  }).verdict, 'PASS');
  assert.strictEqual(evaluateCodexSurfaceMatrix({
    project: { ...base, fingerprint: 'project' },
    native: { ...base, fingerprint: 'native' },
    precedence: 'project-local',
    nativeExperimental: true,
  }).verdict, 'WARN');
  assert.strictEqual(evaluateCodexSurfaceMatrix({
    project: { ...base, owned: false, fingerprint: 'same' },
    native: { ...base, fingerprint: 'same' },
    precedence: 'project-local',
    nativeExperimental: true,
  }).verdict, 'BLOCKED');
  assert.strictEqual(evaluateCodexSurfaceMatrix({
    project: { ...base, fingerprint: 'same' },
    native: { ...base, fingerprint: 'same' },
    precedence: null,
    nativeExperimental: true,
  }).verdict, 'BLOCKED');
  assert.strictEqual(evaluateCodexSurfaceMatrix({
    project: { ...base, fingerprint: 'same' },
    native: { ...base, current: false, fingerprint: 'same' },
    precedence: 'project-local',
    nativeExperimental: true,
  }).verdict, 'BLOCKED');
});

test('consumer gate resolves a relative repository root before entering its sandbox', () => {
  const res = spawnSync('node', [CLI, '--version', REAL_VERSION, '--repo-root', '.', '--surface', 'claude-core'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PATH: NODE_BASH_ONLY_PATH },
  });
  assert.strictEqual(res.status, 1, `${res.stdout}\n${res.stderr}`);
  const stage = JSON.parse(res.stdout);
  assert.strictEqual(stage.verdict, 'BLOCKED', JSON.stringify(stage));
});

test('consumer gate rejects a missing --surface value instead of running every probe', () => {
  const res = spawnSync('node', [CLI, '--version', REAL_VERSION, '--surface'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PATH: NODE_BASH_ONLY_PATH },
  });
  assert.strictEqual(res.status, 2, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stderr, /surface|value|required/i);
});

test('Codex surface discovery includes both skill and agent inventories', () => {
  const surfaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-surface-'));
  try {
    fs.mkdirSync(path.join(surfaceRoot, 'skills', 'demo-skill'), { recursive: true });
    fs.writeFileSync(path.join(surfaceRoot, 'skills', 'demo-skill', 'SKILL.md'), 'skill\n');
    fs.mkdirSync(path.join(surfaceRoot, 'agents', 'demo-agent'), { recursive: true });
    fs.writeFileSync(path.join(surfaceRoot, 'agents', 'demo-agent', 'AGENT.md'), 'agent\n');
    const entries = discoverCodexSurface({
      root: surfaceRoot,
      surfaceRoot,
      label: 'project-local',
      version: '1.0.0',
      manifest: {
        schema_version: 2,
        plugin_version: '1.0.0',
        managed_entries: {
          skills: { 'demo-skill': { destination_fingerprint: require(CLI).fingerprintPath(path.join(surfaceRoot, 'skills', 'demo-skill')) } },
          agents: { 'demo-agent': { destination_fingerprint: require(CLI).fingerprintPath(path.join(surfaceRoot, 'agents', 'demo-agent')) } },
        },
      },
    });
    assert.deepStrictEqual(entries.map((entry) => `${entry.kind}:${entry.id}`), ['agents:demo-agent', 'skills:demo-skill']);
    assert.ok(entries.every((entry) => entry.owned && entry.current));
  } finally {
    fs.rmSync(surfaceRoot, { recursive: true, force: true });
  }
});

test('Codex native-link Host Bindings count as owned project-local skills', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-native-link-owned-'));
  try {
    const project = path.join(root, 'project');
    const shared = path.join(project, '.agents', 'skills', 'demo-skill');
    const dest = path.join(project, '.codex', 'skills', 'demo-skill');
    const nativeRoot = path.join(root, 'dist', 'plugin');
    const nativeSkill = path.join(nativeRoot, 'skills', 'demo-skill');
    fs.mkdirSync(shared, { recursive: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.mkdirSync(nativeSkill, { recursive: true });
    fs.writeFileSync(path.join(shared, 'SKILL.md'), '# demo\n');
    fs.writeFileSync(path.join(nativeSkill, 'SKILL.md'), '# demo\n');
    fs.symlinkSync('../../.agents/skills/demo-skill', dest);
    fs.writeFileSync(path.join(project, '.codex', '.dhpk-installed.json'), `${JSON.stringify({
      schema_version: 3,
      plugin_version: '1.0.0',
      managed_entries: { skills: {}, agents: {}, supporting_assets: { x: {} } },
    })}\n`);
    fs.writeFileSync(path.join(project, '.agents', '.dhpk-installed.json'), `${JSON.stringify({
      hostBindings: {
        codex: {
          bindingShape: 'native-link',
          bindings: [{
            shape: 'native-link',
            path: '.codex/skills/demo-skill',
            target: '../../.agents/skills/demo-skill',
          }],
        },
      },
    })}\n`);

    const surfaces = discoverCodexSurfaces({
      root,
      project,
      version: '1.0.0',
      nativeRoot,
    });
    const skill = surfaces.project.find((entry) => entry.kind === 'skills' && entry.id === 'demo-skill');
    assert.ok(skill, JSON.stringify(surfaces.project));
    assert.strictEqual(skill.owned, true);
    assert.strictEqual(skill.current, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('project-local skill fingerprints use the native canonical contract while retaining receipt ownership', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-canonical-skill-'));
  try {
    const sourceSkill = path.join(root, 'source', 'skills', 'demo-skill');
    const project = path.join(root, 'project');
    const projectSkill = path.join(project, '.codex', 'skills', 'demo-skill');
    const native = path.join(root, 'native');
    const nativeSkill = path.join(native, 'skills', 'demo-skill');
    fs.mkdirSync(path.join(sourceSkill, '__pycache__'), { recursive: true });
    fs.mkdirSync(nativeSkill, { recursive: true });
    fs.mkdirSync(path.dirname(projectSkill), { recursive: true });
    fs.writeFileSync(path.join(sourceSkill, 'SKILL.md'), '# demo\n');
    fs.writeFileSync(path.join(nativeSkill, 'SKILL.md'), '# demo\n');
    fs.writeFileSync(path.join(sourceSkill, '__pycache__', 'fixture.pyc'), Buffer.from('generated bytecode'));
    fs.symlinkSync(sourceSkill, projectSkill, 'dir');

    const projectEntries = discoverCodexSurface({
      root,
      surfaceRoot: path.join(project, '.codex'),
      label: 'project-local',
      version: '1.0.0',
      allowedRoots: [root],
      fingerprintFnByKind: { skills: fingerprintProjectSkill },
      ownershipFingerprintFn: fingerprintPath,
      manifest: {
        schema_version: 3,
        plugin_version: '1.0.0',
        managed_entries: {
          skills: {
            'demo-skill': {
              destination_fingerprint: fingerprintPath(projectSkill, { allowedRoots: [root] }),
            },
          },
        },
      },
    });
    const nativeEntries = discoverCodexSurface({
      root,
      surfaceRoot: native,
      label: 'native-experimental',
      version: '1.0.0',
      provenance: { valid: true, current: true },
      expectedFingerprints: { 'demo-skill': fingerprintDir(nativeSkill) },
      fingerprintFn: fingerprintDir,
      expectedFingerprintFn: fingerprintDir,
    });
    const report = inspectCodexDiscovery({
      project: projectEntries,
      native: nativeEntries,
      precedence: ['project-local'],
    });

    assert.strictEqual(projectEntries[0].owned, true);
    assert.strictEqual(projectEntries[0].fingerprint, fingerprintDir(nativeSkill));
    assert.strictEqual(report.verdict, 'PASS');
    assert.strictEqual(report.duplicates.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('consumer Codex fingerprints include destination Python bytecode integrity', () => {
  const surfaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-bytecode-'));
  try {
    const target = path.join(surfaceRoot, 'skills', 'demo-skill');
    const cache = path.join(target, '__pycache__');
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(target, 'SKILL.md'), 'skill\n');
    const bytecode = path.join(cache, 'fixture.pyc');
    fs.writeFileSync(bytecode, Buffer.from('bytecode-v1'));
    const before = fingerprintPath(target);
    fs.writeFileSync(bytecode, Buffer.from('bytecode-v2'));
    assert.notStrictEqual(fingerprintPath(target), before,
      'consumer ownership must detect a changed destination bytecode file');
    assert.notStrictEqual(before, '');
  } finally {
    fs.rmSync(surfaceRoot, { recursive: true, force: true });
  }
});

test('project-local fingerprinting rejects symlinks that resolve outside approved roots', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-project-link-'));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-outside-link-'));
  try {
    const target = path.join(projectRoot, '.codex', 'skills', 'demo-skill');
    const outside = path.join(outsideRoot, 'demo-skill');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'SKILL.md'), 'outside\n');
    fs.symlinkSync(outside, target, 'dir');
    const entries = discoverCodexSurface({
      root: projectRoot,
      surfaceRoot: path.join(projectRoot, '.codex'),
      label: 'project-local',
      version: '1.0.0',
      allowedRoots: [projectRoot],
      fingerprintFnByKind: { skills: fingerprintProjectSkill },
      ownershipFingerprintFn: fingerprintPath,
    });
    assert.strictEqual(entries.length, 1);
    assert.match(entries[0].fingerprintError, /approved root|outside|symlink/i);
    assert.strictEqual(entries[0].owned, false);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('project-local fingerprinting rejects a symlinked surface ancestor', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-project-ancestor-'));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-outside-ancestor-'));
  try {
    const outsideSkills = path.join(outsideRoot, 'skills');
    fs.mkdirSync(path.join(outsideSkills, 'demo-skill'), { recursive: true });
    fs.writeFileSync(path.join(outsideSkills, 'demo-skill', 'SKILL.md'), 'outside\n');
    fs.mkdirSync(path.join(projectRoot, '.codex'), { recursive: true });
    fs.symlinkSync(outsideSkills, path.join(projectRoot, '.codex', 'skills'), 'dir');
    assert.throws(() => discoverCodexSurface({
      root: projectRoot,
      surfaceRoot: path.join(projectRoot, '.codex'),
      label: 'project-local',
      version: '1.0.0',
      allowedRoots: [projectRoot],
      fingerprintFnByKind: { skills: fingerprintProjectSkill },
      ownershipFingerprintFn: fingerprintPath,
    }), /approved root|outside|symlink/i);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('native surface fingerprinting rejects a symlinked skill root', () => {
  const nativeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-native-link-'));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-native-outside-'));
  try {
    const target = path.join(nativeRoot, 'skills', 'demo-native');
    const outside = path.join(outsideRoot, 'demo-native');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'SKILL.md'), 'outside\n');
    fs.symlinkSync(outside, target, 'dir');
    const entries = discoverCodexSurface({
      root: nativeRoot,
      surfaceRoot: nativeRoot,
      label: 'native-experimental',
      version: '1.0.0',
      fingerprintFn: fingerprintDir,
      expectedFingerprintFn: fingerprintDir,
    });
    assert.strictEqual(entries.length, 1);
    assert.match(entries[0].fingerprintError, /symlink/i);
    assert.strictEqual(entries[0].owned, false);
  } finally {
    fs.rmSync(nativeRoot, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('native surface fingerprinting rejects a symlinked ancestor', () => {
  const nativeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-native-ancestor-'));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-native-outside-ancestor-'));
  try {
    const outsideSkills = path.join(outsideRoot, 'skills');
    fs.mkdirSync(path.join(outsideSkills, 'demo-native'), { recursive: true });
    fs.writeFileSync(path.join(outsideSkills, 'demo-native', 'SKILL.md'), 'outside\n');
    fs.symlinkSync(outsideSkills, path.join(nativeRoot, 'skills'), 'dir');
    assert.throws(() => discoverCodexSurface({
      root: nativeRoot,
      surfaceRoot: nativeRoot,
      label: 'native-experimental',
      version: '1.0.0',
      fingerprintFn: fingerprintDir,
      expectedFingerprintFn: fingerprintDir,
    }), /symlink/i);
  } finally {
    fs.rmSync(nativeRoot, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('consumer fingerprint traversal rejects excessive directory depth before unbounded recursion', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-fingerprint-depth-'));
  try {
    let current = root;
    for (let depth = 0; depth < 4; depth += 1) {
      current = path.join(current, `level-${depth}`);
      fs.mkdirSync(current);
    }
    fs.writeFileSync(path.join(current, 'SKILL.md'), 'bounded\n');
    assert.throws(
      () => fingerprintPath(root, { maxDepth: 2 }),
      /maximum directory depth/i,
    );
    assert.throws(
      () => fingerprintPath(root, { maxBytes: 1 }),
      /byte budget/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('native surface ownership requires a tracked content fingerprint, not provenance shape alone', () => {
  const surfaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-native-surface-'));
  try {
    const target = path.join(surfaceRoot, 'skills', 'demo-native');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'SKILL.md'), 'native\n');
    const actual = fingerprintDir(target);
    const valid = discoverCodexSurface({
      root: surfaceRoot,
      surfaceRoot,
      label: 'native-experimental',
      version: '1.0.0',
      provenance: { valid: true, current: true },
      expectedFingerprints: { 'demo-native': actual },
      fingerprintFn: fingerprintPath,
      expectedFingerprintFn: fingerprintDir,
    });
    assert.strictEqual(valid[0].owned, true);
    const tampered = discoverCodexSurface({
      root: surfaceRoot,
      surfaceRoot,
      label: 'native-experimental',
      version: '1.0.0',
      provenance: { valid: true, current: true },
      expectedFingerprints: { 'demo-native': '0'.repeat(64) },
      fingerprintFn: fingerprintPath,
      expectedFingerprintFn: fingerprintDir,
    });
    assert.strictEqual(tampered[0].owned, false);
  } finally {
    fs.rmSync(surfaceRoot, { recursive: true, force: true });
  }
});

test('consumer failure evidence redacts sandbox and repository paths', () => {
  const privateText = `installer failed at ${path.join(os.tmpdir(), 'private-project')} from ${ROOT}/dist/plugin Authorization: Bearer AUTH_MARKER_SHOULD_NOT_LEAK postgres://u:DB_MARKER@db.example`;
  const redacted = redactEvidence(privateText, ROOT);
  assert.doesNotMatch(redacted, new RegExp(os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(redacted, new RegExp(ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(redacted, /<sandbox>/);
  assert.match(redacted, /<repo>/);
  assert.doesNotMatch(redacted, /AUTH_MARKER_SHOULD_NOT_LEAK|DB_MARKER/);
});

test('consumer failure evidence keeps repository identity when the checkout is under the sandbox', () => {
  const sandboxRoot = path.join(os.tmpdir(), `dhpk-redaction-repo-${process.pid}`);
  const privateText = `installer failed at ${path.join(os.tmpdir(), 'private-project')} from ${sandboxRoot}/dist/plugin`;
  const redacted = redactEvidence(privateText, sandboxRoot);
  assert.match(redacted, /<sandbox>/);
  assert.match(redacted, /<repo>\/dist\/plugin/);
});

test('Claude consumer-gate uninstalls the project-scope plugin before deleting the temp project', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-argv.log');
    mkBinStub(bin, 'claude', recordingClaudeScript(log));
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
    assert.strictEqual(stage.surfaceResults[0].installationEvidence.status, 'PASS', JSON.stringify(stage));
    assert.doesNotThrow(() => normalizeConsumerEvidence(stage));
    assertClaudeProjectTeardown(fs.readFileSync(log, 'utf8'), stage);
  });
});

test('Claude consumer-gate still tears down after a project-scope install failure', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-argv.log');
    mkBinStub(bin, 'claude', recordingClaudeScript(log, { installExit: 1 }));
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'FAIL', JSON.stringify(stage));
    assert.ok(stage.failureReasons.some((r) => /plugin install exited/i.test(r)), JSON.stringify(stage));
    assertClaudeProjectTeardown(fs.readFileSync(log, 'utf8'), stage);
  });
});

test('Claude registry teardown failure records WARN without failing the selected surface', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-argv.log');
    mkBinStub(bin, 'claude', recordingClaudeScript(log, { uninstallExit: 1 }));
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'PASS', JSON.stringify(stage));
    assert.strictEqual(res.status, 0);
    assertClaudeProjectTeardown(fs.readFileSync(log, 'utf8'), stage);
    assert.ok(stage.commands.some((c) => /plugin uninstall/.test(c.cmd) && c.exitCode !== 0), JSON.stringify(stage.commands));
    assert.ok(
      (stage.surfaceResults[0].warnings || []).some((warning) => /uninstall|teardown/i.test(warning)),
      JSON.stringify(stage.surfaceResults[0]),
    );
    assert.ok(
      !(stage.failureReasons || []).some((r) => /uninstall|marketplace remove|teardown/i.test(r)),
      JSON.stringify(stage.failureReasons),
    );
  });
});

test('restricted Claude installation evidence stays NOT_RUN without resolving or invoking the CLI', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-argv.log');
    mkBinStub(bin, 'claude', recordingClaudeScript(log));
    const result = runCli(
      { PATH: `${bin}:${NODE_BASH_ONLY_PATH}` },
      ['--surface', 'claude-core', '--skip-claude-reinstall'],
    );

    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    const claude = stage.surfaceResults.find((row) => row.surface === 'claude');
    assert.strictEqual(stage.schemaVersion, 2, JSON.stringify(stage));
    assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
    assert.strictEqual(claude.status, 'NOT_RUN', JSON.stringify(claude));
    assert.strictEqual(claude.installationEvidence.status, 'BLOCKED', JSON.stringify(claude));
    assert.strictEqual(claude.runtimeEvidence.status, 'NOT_RUN', JSON.stringify(claude));
    assert.deepStrictEqual(claude.commands, []);
    assert.deepStrictEqual(claude.artifacts, []);
    assert.strictEqual(claude.adapter.version, null);
    assert.ok(stage.acceptance.requiredChecks.some((check) => (
      check.id === 'install.claude' && check.status === 'BLOCKED'
    )), JSON.stringify(stage.acceptance));
    assert.strictEqual(fs.existsSync(log), false, 'restricted Claude check resolved or invoked the CLI');
  });
});

test('restricted configured Claude selection returns typed BLOCKED without probing another host', () => {
  const configuredRoot = makeConfiguredScopeRoot([
    '.claude-plugin', 'skills', 'agents', 'modules',
  ]);
  try {
    withConsumerGateBin((bin) => {
      const log = path.join(bin, 'claude-argv.log');
      mkBinStub(bin, 'claude', recordingClaudeScript(log));
      const result = runCliAtRoot(configuredRoot, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, [
        '--skip-claude-reinstall',
      ]);

      assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
      const stage = JSON.parse(result.stdout);
      const claude = stage.surfaceResults.find((row) => row.surface === 'claude');
      assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
      assert.deepStrictEqual(stage.surfaceResults.map((row) => row.surface), ['claude']);
      assert.strictEqual(claude.status, 'NOT_RUN', JSON.stringify(claude));
      assert.strictEqual(claude.installationEvidence.status, 'BLOCKED', JSON.stringify(claude));
      assert.strictEqual(fs.existsSync(log), false, 'configured restriction resolved or invoked Claude');
    });
  } finally {
    fs.rmSync(configuredRoot, { recursive: true, force: true });
  }
});

test('restricted Claude requirements preserve an independently passing selected cursor result', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-argv.log');
    mkBinStub(bin, 'claude', recordingClaudeScript(log));
    const result = runRequirements({
      schema: 'dhpk.consumer-requirements.v1',
      selectedSurfaces: ['claude-core', 'cursor-sync'],
      checks: [{
        id: 'claude-install',
        surface: 'claude-core',
        host: 'claude',
        capability: 'installation-contract',
        trigger: 'loader-change',
        reason: 'Confirm the selected Claude installation contract.',
        question: 'Did the selected Claude installation contract pass?',
        evidenceKind: 'contract',
        authorization: { authorized: false },
      }],
    }, { PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--skip-claude-reinstall']);

    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const stage = JSON.parse(result.stdout);
    const claude = stage.surfaceResults.find((row) => row.surface === 'claude');
    const cursor = stage.surfaceResults.find((row) => row.surface === 'cursor-sync');
    assert.strictEqual(stage.schemaVersion, 2, JSON.stringify(stage));
    assert.strictEqual(stage.acceptance.verdict, 'BLOCKED', JSON.stringify(stage.acceptance));
    assert.deepStrictEqual(stage.surfaceResults.map((row) => row.surface), ['claude', 'cursor-sync']);
    assert.strictEqual(claude.status, 'NOT_RUN', JSON.stringify(claude));
    assert.strictEqual(claude.installationEvidence.status, 'BLOCKED', JSON.stringify(claude));
    assert.strictEqual(claude.runtimeEvidence.status, 'NOT_RUN', JSON.stringify(claude));
    assert.strictEqual(cursor.installationEvidence.status, 'PASS', JSON.stringify(cursor));
    assert.ok(stage.acceptance.requiredChecks.some((check) => (
      check.id === 'requirement.claude-install' && check.status === 'BLOCKED'
    )), JSON.stringify(stage.acceptance));
    assert.ok(stage.acceptance.requiredChecks.some((check) => (
      check.id === 'install.cursor-sync' && check.status === 'PASS'
    )), JSON.stringify(stage.acceptance));
    assert.strictEqual(fs.existsSync(log), false, 'requirements restriction resolved or invoked Claude');
  });
});

test('withConsumerGateBin removes the stub PATH dir after success', () => {
  let captured;
  const result = withConsumerGateBin((bin) => {
    captured = bin;
    assert.ok(fs.existsSync(bin));
    fs.writeFileSync(path.join(bin, 'marker'), 'x');
    return 'ok';
  });
  assert.strictEqual(result, 'ok');
  assert.ok(captured);
  assert.ok(!fs.existsSync(captured), `leftover stub dir: ${captured}`);
});

test('withConsumerGateBin removes the stub PATH dir after a thrown error', () => {
  let captured;
  assert.throws(() => {
    withConsumerGateBin((bin) => {
      captured = bin;
      throw new Error('boom');
    });
  }, /boom/);
  assert.ok(captured);
  assert.ok(!fs.existsSync(captured), `leftover stub dir after throw: ${captured}`);
});

test('records the resolved Claude CLI version in consumer evidence', () => {
  withConsumerGateBin((bin) => {
    const version = '2.1.274 (Claude Code)';
    const installedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-installed-cache-'));
    try {
      mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '${version}'; exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace add" ]; then exit 0; fi
if [ "$1 $2" = "plugin install" ]; then exit 0; fi
if [ "$1 $2" = "plugin validate" ]; then exit 0; fi
if [ "$1 $2" = "plugin list" ]; then echo '[{"id":"dhpk@dhpk","version":"${REAL_VERSION}","scope":"project","installPath":"${installedRoot}"}]'; exit 0; fi
if [ "$1 $2" = "plugin uninstall" ] || [ "$1 $2 $3" = "plugin marketplace remove" ]; then exit 0; fi
exit 0
`);
      const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
      const stage = JSON.parse(res.stdout);
      const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
      assert.strictEqual(claude.status, 'PASS', JSON.stringify(stage));
      assert.strictEqual(claude.adapter.version, version, JSON.stringify(claude));
      assert.deepStrictEqual(claude.versionDiscovery, {
        cmd: 'claude --version',
        status: 'PASS',
        exitCode: 0,
        version,
      });
      assert.ok(stage.commands.some((command) => command.claudeVersion === version), JSON.stringify(stage.commands));
    } finally {
      fs.rmSync(installedRoot, { recursive: true, force: true });
    }
  });
});

test('records unavailable Claude CLI discovery without inventing a version', () => {
  const res = runCli({ PATH: NODE_BASH_ONLY_PATH }, ['--surface', 'claude-core']);
  assert.strictEqual(res.status, 1, `${res.stdout}\n${res.stderr}`);
  const stage = JSON.parse(res.stdout);
  const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
  assert.strictEqual(stage.verdict, 'BLOCKED');
  assert.strictEqual(stage.acceptance.verdict, 'BLOCKED');
  assert.strictEqual(claude.status, 'UNAVAILABLE', JSON.stringify(stage));
  assert.strictEqual(claude.adapter.version, null, JSON.stringify(claude));
  assert.strictEqual(claude.versionDiscovery.status, 'UNAVAILABLE', JSON.stringify(claude));
  assert.strictEqual(claude.versionDiscovery.version, null, JSON.stringify(claude));
  assert.ok(claude.versionDiscovery.diagnostic, JSON.stringify(claude));
});

test('fails closed on malformed Claude CLI version output', () => {
  withConsumerGateBin((bin) => {
    const log = path.join(bin, 'claude-argv.log');
    mkBinStub(bin, 'claude', `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = "--version" ]; then echo 'version unavailable'; exit 0; fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const stage = JSON.parse(res.stdout);
    const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
    assert.strictEqual(claude.status, 'FAIL', JSON.stringify(stage));
    assert.strictEqual(claude.adapter.version, null, JSON.stringify(claude));
    assert.strictEqual(claude.versionDiscovery.status, 'FAIL', JSON.stringify(claude));
    assert.strictEqual(claude.versionDiscovery.version, null, JSON.stringify(claude));
    assert.match(claude.versionDiscovery.diagnostic, /version|format|malformed/i);
    assert.strictEqual(fs.readFileSync(log, 'utf8').trim(), '--version');
  });
});

test('records a failed Claude CLI version command explicitly', () => {
  withConsumerGateBin((bin) => {
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'version probe failed' >&2; exit 7; fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const stage = JSON.parse(res.stdout);
    const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
    assert.strictEqual(claude.status, 'FAIL', JSON.stringify(stage));
    assert.strictEqual(claude.adapter.version, null, JSON.stringify(claude));
    assert.strictEqual(claude.versionDiscovery.status, 'FAIL', JSON.stringify(claude));
    assert.strictEqual(claude.versionDiscovery.exitCode, 7, JSON.stringify(claude));
    assert.strictEqual(claude.versionDiscovery.version, null, JSON.stringify(claude));
  });
});

test('retains Claude CLI version evidence when a consumer probe fails', () => {
  withConsumerGateBin((bin) => {
    const version = '2.1.274 (Claude Code)';
    mkBinStub(bin, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then echo '${version}'; exit 0; fi
if [ "$1 $2 $3" = "plugin marketplace add" ]; then exit 1; fi
exit 0
`);
    const res = runCli({ PATH: `${bin}:${NODE_BASH_ONLY_PATH}` }, ['--surface', 'claude-core']);
    assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const stage = JSON.parse(res.stdout);
    const claude = stage.surfaceResults.find((result) => result.surface === 'claude');
    assert.strictEqual(claude.status, 'FAIL', JSON.stringify(stage));
    assert.strictEqual(claude.adapter.version, version, JSON.stringify(claude));
    assert.strictEqual(claude.versionDiscovery.status, 'PASS', JSON.stringify(claude));
    assert.ok(claude.reasons.some((reason) => /marketplace add/i.test(reason)), JSON.stringify(claude));
  });
});

run('consumer-gate-cli');
