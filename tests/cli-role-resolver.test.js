'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSessionDiagnostics, resolveConfig, resolvePublication, resolveRole } = require('../scripts/cli-role-resolver');

// --- cli role resolver ---

const digest = (fields) => crypto.createHash('sha256')
  .update(JSON.stringify(fields, Object.keys(fields).sort()))
  .digest('hex');

test('canonical provider role IDs resolve to their fixed mode and immutable role contract', () => {
  const cases = [
    ['codex-worker', 'workspace-write', 'cli-worker'],
    ['cli-reasoner', 'read-only', 'cli-reasoner'],
    ['cli-reviewer', 'read-only', 'cli-reviewer'],
    ['codex-reasoner', 'read-only', 'cli-reasoner'],
    ['codex-reviewer', 'read-only', 'cli-reviewer'],
    ['agy-worker', 'workspace-write', 'cli-worker'],
  ];
  for (const [requestedRole, mode, effective] of cases) {
    const result = resolveRole({ requestedRole, mode });
    assert.strictEqual(result.status, 'RESOLVED');
    assert.strictEqual(result.requested_role, requestedRole);
    assert.strictEqual(result.effective_role, effective);
    assert.strictEqual(result.role_contract.schema, 'dhpk.role-contract.v1');
    assert.strictEqual(result.role_contract.authority, mode);
    assert.strictEqual(Object.isFrozen(result.role_contract), true);
    const fields = {
      requested_role: requestedRole,
      effective_role: effective,
      authority: mode,
      source_id: 'dhpk.cli-role-resolver',
    };
    assert.strictEqual(result.role_contract.evidence_sha256, digest(fields));
  }
});

test('retired worker and reasoner aliases fail closed at the boundary', () => {
  for (const [requestedRole, mode, successor] of [
    ['codex-fast-worker', 'workspace-write', 'codex-worker'],
    ['codex-deep-reasoner', 'read-only', 'codex-reasoner'],
    ['agy-fast-worker', 'workspace-write', 'agy-worker'],
  ]) {
    const result = resolveRole({ requestedRole, mode });
    assert.strictEqual(result.status, 'BLOCKED');
    assert.ok(result.reason.includes(successor));
    assert.ok(result.reason.includes('0.66.1'));
  }
});

test('the retired standalone bridge role rejects both authorities', () => {
  for (const mode of ['read-only', 'workspace-write']) {
    assert.strictEqual(resolveRole({ requestedRole: 'codex-bridge', mode }).status, 'BLOCKED');
  }
});

test('unknown, missing, and contradictory role or mode inputs fail closed', () => {
  const cases = [
    {},
    { requestedRole: 'codex-bridge' },
    { requestedRole: 'codex-bridge', mode: 'admin' },
    { requestedRole: 'codex-worker', mode: 'read-only' },
    { requestedRole: 'codex-reviewer', mode: 'workspace-write' },
    { requestedRole: 'cli-reviewer', mode: 'workspace-write' },
    { requestedRole: 'invented-role', mode: 'read-only' },
  ];
  for (const input of cases) {
    const result = resolveRole(input);
    assert.strictEqual(result.status, 'BLOCKED');
    assert.strictEqual(result.role_contract, undefined);
  }
});

test('a provider cannot resolve a role that belongs to a different dispatch identity', () => {
  const result = resolveRole({ requestedRole: 'agy-worker', mode: 'workspace-write', provider: 'codex' });
  assert.deepStrictEqual(result, {
    status: 'BLOCKED',
    reason: 'role agy-worker is not bound to provider codex',
  });
});

test('retired aliases do not emit an executable deprecation warning', () => {
  const diagnostics = [];
  const session = createSessionDiagnostics((message) => diagnostics.push(message));
  assert.strictEqual(resolveRole({ requestedRole: 'codex-fast-worker', mode: 'workspace-write', diagnostics: session }).status, 'BLOCKED');
  assert.strictEqual(diagnostics.length, 0);
});

test('provider-neutral roles resolve authority independently from an optional Provider constraint', () => {
  const worker = resolveRole({ requestedRole: 'worker', mode: 'workspace-write', provider: 'codex-cli' });
  assert.strictEqual(worker.status, 'RESOLVED');
  assert.strictEqual(worker.effective_role, 'worker');
  assert.strictEqual(worker.canonical_role, 'worker');
  assert.strictEqual(worker.provider_constraint, 'codex-cli');
  assert.strictEqual(worker.role_contract.authority, 'workspace-write');

  const reviewer = resolveRole({ requestedRole: 'reviewer', mode: 'read-only', provider: 'agy' });
  assert.strictEqual(reviewer.status, 'RESOLVED');
  assert.strictEqual(reviewer.canonical_role, 'reviewer');
  assert.strictEqual(reviewer.provider_constraint, 'agy');
});

test('canonical provider roles expose canonical Role and Provider metadata', () => {
  const result = resolveRole({ requestedRole: 'codex-worker', mode: 'workspace-write' });
  assert.strictEqual(result.canonical_role, 'worker');
  assert.strictEqual(result.provider_constraint, 'codex-cli');
  assert.strictEqual(result.compatibility_source, 'legacy-role-alias');
  const role = resolveRole({ requestedRole: 'cli-reasoner', mode: 'read-only', provider: 'codex' });
  assert.strictEqual(role.compatibility_source, 'legacy-provider-role');
  assert.strictEqual(role.provider_constraint, 'codex-cli');
});

test('resolveConfig returns the dispatch-config reader value and source for every CLI Role Agent', () => {
  const { resolveRoleConfig } = require('../scripts/lib/dispatch-config');
  const config = {
    worker_target: 'codex-cli/gpt-6-luna:xhigh',
    reasoner_target: 'codex-cli/gpt-6.1-sol:high',
    reviewer_target: 'codex-cli/gpt-6.1-sol:medium',
    codex_worker_timeout_secs: '90',
    codex_reasoner_timeout_secs: '120',
    codex_reviewer_timeout_secs: '60',
  };
  for (const role of ['codex-worker', 'cli-reasoner', 'cli-reviewer', 'codex-reasoner', 'codex-reviewer', 'agy-worker']) {
    const provider = role.startsWith('cli-') ? 'codex' : undefined;
    assert.deepStrictEqual(resolveConfig({ effectiveRole: role, config, provider }), resolveRoleConfig({ role, config, provider }), role);
  }
  for (const [role, key, seconds] of [
    ['cli-reasoner', 'codex_reasoner_timeout_secs', 120], ['codex-reasoner', 'codex_reasoner_timeout_secs', 120],
    ['cli-reviewer', 'codex_reviewer_timeout_secs', 60], ['codex-reviewer', 'codex_reviewer_timeout_secs', 60],
  ]) {
    assert.deepStrictEqual(resolveConfig({ effectiveRole: role, config, provider: 'codex' }).timeout_secs, { value: seconds, source: key }, role);
  }
  assert.deepStrictEqual(resolveConfig({ effectiveRole: 'codex-worker', config }), {
    model: { value: 'gpt-6-luna', source: 'worker_target' },
    effort: { value: 'xhigh', source: 'worker_target' },
    timeout_secs: { value: 90, source: 'codex_worker_timeout_secs' },
  });
});

test('each CLI role takes the target and the time-out of the CLI of the call', () => {
  const config = { reviewer_target: 'grok/grok-4.7:high', grok_timeout_secs: '200', grok_worker_timeout_secs: '50', codex_timeout_secs: '70' };
  const resolved = (role, provider) => resolveConfig({ effectiveRole: role, config, provider });
  assert.deepStrictEqual(resolved('cli-reviewer', 'grok'), {
    model: { value: 'grok-4.7', source: 'reviewer_target' },
    effort: { value: 'high', source: 'reviewer_target' },
    timeout_secs: { value: 200, source: 'grok_timeout_secs' },
  });
  assert.strictEqual(resolved('cli-worker', 'grok').timeout_secs.value, 50);
  const codex = resolved('cli-reviewer', 'codex');
  assert.deepStrictEqual([codex.model.value, codex.timeout_secs.value], [undefined, 70]);
  assert.strictEqual(resolved('cli-reviewer').status, 'BLOCKED');
});

test('resolveConfig reads no removed legacy key', () => {
  const removed = {
    codex_worker_model: 'removed-model',
    codex_fast_worker_model: 'removed-model',
    codex_worker_effort: 'high',
    codex_fast_worker_effort: 'low',
    codex_fast_worker_timeout_secs: '30',
    codex_deep_reasoner_timeout_secs: '30',
    codex_bridge_timeout_secs: '30',
    agy_fast_worker_model: 'removed-model',
  };
  const none = { value: undefined, source: undefined };
  for (const role of ['codex-worker', 'cli-reasoner', 'cli-reviewer', 'codex-reasoner', 'codex-reviewer', 'agy-worker']) {
    const timeout = role === 'agy-worker' ? none : { value: 360, source: 'default' };
    assert.deepStrictEqual(resolveConfig({ effectiveRole: role, config: removed, provider: role.startsWith('cli-') ? 'codex' : undefined }),
      { model: none, effort: none, timeout_secs: timeout }, role);
  }
});

test('a Target Agent mismatch in the canonical target is not applied to a CLI Role Agent', () => {
  const resolved = resolveConfig({ effectiveRole: 'agy-worker', config: { worker_target: 'codex-cli/gpt-6-luna:xhigh' } });
  assert.strictEqual(resolved.model.value, undefined);
  assert.strictEqual(resolved.effort.value, undefined);
});

test('the provider pin rejects a foreign Provider for every CLI Role Agent', () => {
  for (const [requestedRole, mode, foreign] of [
    ['codex-worker', 'workspace-write', 'agy'],
    ['codex-reasoner', 'read-only', 'agy'],
    ['codex-reviewer', 'read-only', 'agy'],
    ['cli-reasoner', 'read-only', 'agy'],
    ['cli-reviewer', 'read-only', 'agy'],
    ['agy-worker', 'workspace-write', 'codex'],
  ]) {
    const result = resolveRole({ requestedRole, mode, provider: foreign });
    assert.strictEqual(result.status, 'BLOCKED', requestedRole);
    assert.match(result.reason, /not bound to provider/);
    assert.strictEqual(result.role_contract, undefined);
  }
});

test('a mode contradicting the role authority is BLOCKED without a role_contract', () => {
  for (const [requestedRole, mode] of [['codex-worker', 'read-only'], ['cli-reasoner', 'workspace-write'],
    ['cli-reviewer', 'workspace-write'], ['codex-reasoner', 'workspace-write'], ['codex-reviewer', 'workspace-write'],
    ['agy-worker', 'read-only']]) {
    const result = resolveRole({ requestedRole, mode });
    assert.strictEqual(result.status, 'BLOCKED', requestedRole);
    assert.match(result.reason, /contradicts mode/);
    assert.strictEqual(result.role_contract, undefined);
  }
});

test('the resolver defines no private alias, vendor, role, or legacy-config tables', () => {
  const source = require('node:fs').readFileSync(require.resolve('../scripts/cli-dispatch/dispatch-runtime/cli-role-resolver'), 'utf8');
  for (const identifier of ['PROVIDER_ALIASES', 'LEGACY_CONFIG', 'configValue', 'RETIRED_ROLES = Object.freeze']) {
    assert.ok(!source.includes(identifier), `${identifier} must not be defined in the resolver`);
  }
});

test('cli-worker takes the CLI of the call and has no constraint without one', () => {
  for (const [provider, constraint] of [['codex', 'codex-cli'], ['codex-cli', 'codex-cli'], ['agy', 'agy'], [undefined, null]]) {
    const result = resolveRole({ requestedRole: 'cli-worker', mode: 'workspace-write', provider });
    assert.strictEqual(result.status, 'RESOLVED', `${provider}: ${result.reason}`);
    assert.deepStrictEqual(
      [result.effective_role, result.canonical_role, result.provider_constraint, result.compatibility_source,
        result.deprecated_alias, result.role_contract.authority],
      ['cli-worker', 'worker', constraint, 'legacy-provider-role', false, 'workspace-write'], String(provider));
  }
  assert.deepStrictEqual(resolveRole({ requestedRole: 'cli-worker', mode: 'workspace-write', provider: 'claude-code' }),
    { status: 'BLOCKED', reason: 'role cli-worker is not bound to provider claude-code' });
  assert.deepStrictEqual(resolveRole({ requestedRole: 'cli-worker', mode: 'read-only', provider: 'agy' }),
    { status: 'BLOCKED', reason: 'role cli-worker contradicts mode read-only' });
});

test('an alias gives the new role on its own CLI, refuses the other CLI, and warns once', () => {
  for (const [alias, role, mode, own, other, constraint] of [
    ['codex-worker', 'cli-worker', 'workspace-write', 'codex', 'agy', 'codex-cli'],
    ['agy-worker', 'cli-worker', 'workspace-write', 'agy', 'codex', 'agy'],
    ['codex-reasoner', 'cli-reasoner', 'read-only', 'codex', 'agy', 'codex-cli'],
    ['codex-reviewer', 'cli-reviewer', 'read-only', 'codex', 'agy', 'codex-cli'],
  ]) {
    for (const provider of [own, undefined]) {
      const messages = [];
      const diagnostics = createSessionDiagnostics((message) => messages.push(message));
      const result = resolveRole({ requestedRole: alias, mode, provider, diagnostics });
      resolveRole({ requestedRole: alias, mode, provider, diagnostics });
      assert.deepStrictEqual(
        [result.status, result.requested_role, result.effective_role, result.provider_constraint,
          result.deprecated_alias, result.deprecation_evidence],
        ['RESOLVED', alias, role, constraint, true, `deprecated role alias: ${alias}`], alias);
      assert.deepStrictEqual(messages, [`deprecated role alias ${alias}; use ${role}`]);
    }
    assert.deepStrictEqual(resolveRole({ requestedRole: alias, mode, provider: other }),
      { status: 'BLOCKED', reason: `role ${alias} is not bound to provider ${other}` });
    assert.strictEqual(resolvePublication({ role: alias, target: 'shared-runner' }).status, 'AVAILABLE', alias);
  }
});

test('the config reader takes the cli-worker row from the CLI of the call', () => {
  const { resolveRoleConfig } = require('../scripts/lib/dispatch-config');
  const config = { codex_worker_timeout_secs: '90', agy_worker_timeout_secs: 60, codex_timeout_secs: '900' };
  for (const [alias, providers] of [['codex-worker', ['codex', 'codex-cli']], ['agy-worker', ['agy']]]) {
    for (const provider of providers) {
      for (const layers of [config, { codex_timeout_secs: '900' }, {}]) {
        assert.deepStrictEqual(resolveRoleConfig({ role: 'cli-worker', config: layers, provider }),
          resolveRoleConfig({ role: alias, config: layers }), `${alias} ${provider}`);
      }
    }
  }
  assert.strictEqual(resolveRoleConfig({ role: 'cli-worker', config, provider: 'codex' }).timeout_secs.value, 90);
  assert.strictEqual(resolveRoleConfig({ role: 'cli-worker', config, provider: 'agy' }).timeout_secs.value, 60);
  assert.strictEqual(resolveRoleConfig({ role: 'cli-worker', config: { codex_timeout_secs: '900' }, provider: 'agy' })
    .timeout_secs.value, undefined);
  for (const provider of [undefined, 'claude-code', 'constructor']) {
    const result = resolveRoleConfig({ role: 'cli-worker', config, provider });
    assert.strictEqual(result.status, 'BLOCKED', String(provider));
    assert.match(result.reason, /role cli-worker needs a CLI that has it: codex or agy/);
  }
});

test('cli-reviewer and its alias remain shared-runner-only until the native read-only capability is present', () => {
  for (const role of ['cli-reviewer', 'codex-reviewer']) {
    assert.deepStrictEqual(resolvePublication({ role, target: 'codex-native', capabilities: [] }), {
      status: 'UNAVAILABLE', reason: 'missing capability: codex-native-read-only-reviewer',
    }, role);
    assert.deepStrictEqual(resolvePublication({ role, target: 'shared-runner', capabilities: [] }), {
      status: 'AVAILABLE', role,
    });
    assert.deepStrictEqual(resolvePublication({ role, target: 'codex-native', capabilities: ['codex-native-read-only-reviewer'] }), {
      status: 'AVAILABLE', role,
    });
  }
});

{
  // Source suite: cli-dispatch-context.
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const { test, assert } = require('./_lib/tinytest');
  const { createSessionDiagnostics } = require('../scripts/cli-dispatch/dispatch-runtime/cli-role-resolver');
  const { buildContext } = require('../scripts/cli-dispatch/dispatch-runtime/build-cli-dispatch-context');

  const ROOT = path.join(__dirname, '..');

  function dispatchInput(overrides = {}) {
    return {
      dispatching_agent: 'claude',
      execution_provider: 'codex',
      requested_role: 'codex-worker',
      mode: 'workspace-write',
      config: {
        worker_target: 'codex-cli/canonical-codex-model:high',
        codex_worker_timeout_secs: 90,
      },
      workdir: '/trusted/workspace',
      prompt_file: '/trusted/workspace/prompt.txt',
      artifact_root: '/trusted/workspace/.dhpk/cli-receipts',
      receipt_path: '/trusted/workspace/.dhpk/cli-receipts/receipt.json',
      context_path: '/trusted/workspace/.dhpk/cli-receipts/context.json',
      assigned_files: ['src/worker.js'],
      report_only: true,
      task_id: 'task-123',
      attempt_id: 'attempt-1',
      runtime_path: '/trusted/bin:/usr/bin',
      prompt_evidence: { path: '/trusted/workspace/prompt.txt', dev: 1, ino: 2, sha256: 'a'.repeat(64) },
      ...overrides,
    };
  }

  test('Codex canonical context keeps requested identity and uses canonical configuration', () => {
    const diagnostics = [];
    const session = createSessionDiagnostics((message) => diagnostics.push(message));
    const writes = [];
    const writeFile = (filePath, payload, options) => writes.push({ filePath, payload, options });

    const first = buildContext(dispatchInput(), { writeFile, diagnostics: session });
    const second = buildContext(dispatchInput({
      requested_role: 'codex-reasoner',
      mode: 'read-only',
      config: { codex_reasoner_timeout_secs: 90 },
    }), { diagnostics: session });

    assert.strictEqual(first.status, 'READY');
    assert.strictEqual(Object.isFrozen(first), true);
    assert.strictEqual(Object.isFrozen(first.context), true);
    assert.strictEqual(first.context.requested_role, 'codex-worker');
    assert.strictEqual(first.context.effective_role, 'cli-worker');
    assert.strictEqual(second.context.requested_role, 'codex-reasoner');
    assert.strictEqual(second.context.effective_role, 'cli-reasoner');
    assert.strictEqual(first.context.dispatching_agent, 'claude');
    assert.strictEqual(first.context.execution_provider, 'codex');
    assert.strictEqual(first.context.provider, 'codex');
    assert.strictEqual(first.context.transport, 'codex-exec');
    assert.strictEqual(first.context.stdin_mode, 'prompt');
    assert.strictEqual(first.context.requested_model, 'canonical-codex-model');
    assert.strictEqual(first.context.requested_effort, 'high');
    assert.strictEqual(first.context.timeout_secs, 90);
    assert.strictEqual(first.legacyReport.requested_role, 'codex-worker');
    assert.strictEqual(first.legacyReport.model_source, 'worker_target');
    assert.strictEqual(writes.length, 1);
    const independentlyComputedSha256 = crypto.createHash('sha256')
      .update(writes[0].payload, 'utf8')
      .digest('hex');
    assert.strictEqual(first.contextSha256, independentlyComputedSha256);
    assert.deepStrictEqual(writes, [{
      filePath: '/trusted/workspace/.dhpk/cli-receipts/context.json',
      payload: JSON.stringify(first.context),
      options: { mode: 0o600, atomic: true, noFollow: true },
    }]);
    assert.deepStrictEqual(diagnostics, ['deprecated role alias codex-worker; use cli-worker']);
    assert.strictEqual(second.status, 'READY');
  });

  test('a removed config key is BLOCKED naming the key and its replacement, never ignored', () => {
    const cases = [
      ['codex_fast_worker_model', 'worker_target'],
      ['codex_worker_effort', 'worker_target'],
      ['codex_fast_worker_timeout_secs', 'codex_worker_timeout_secs'],
    ];
    for (const [key, replacement] of cases) {
      const writes = [];
      const result = buildContext(dispatchInput({
        config: { worker_target: 'codex-cli/canonical-codex-model:high', codex_worker_timeout_secs: 90, [key]: 'removed-value' },
      }), { writeFile: (...args) => writes.push(args) });
      assert.strictEqual(result.status, 'BLOCKED', key);
      assert.ok(result.reason.includes(key), `${key}: ${result.reason}`);
      assert.ok(result.reason.includes(replacement), `${key}: ${result.reason}`);
      assert.strictEqual(writes.length, 0, key);
    }
  });

  const agyContext = (target) => buildContext(dispatchInput({
    execution_provider: 'agy', requested_role: 'agy-worker', config: { worker_target: target, agy_worker_timeout_secs: 90 },
  }));

  test('an AGY target of an embedded route gives a context without an effort', () => {
    for (const target of ['agy/gemini-4-neon-high', 'agy/gemini-4-neon-high:high',
      { target_agent: 'agy', model_id: 'gemini-4-neon-high', effort: 'high' }, 'agy/unlisted-model']) {
      const result = agyContext(target);
      assert.strictEqual(result.status, 'READY', `${JSON.stringify(target)}: ${result.reason}`);
      assert.strictEqual(result.context.requested_effort, null, JSON.stringify(target));
    }
  });

  test('an AGY effort that the route does not list is BLOCKED naming the valid target', () => {
    const low = agyContext('agy/gemini-4-neon-high:low');
    assert.strictEqual(low.status, 'BLOCKED');
    assert.ok(low.reason.includes('agy/gemini-4-neon-high:high'), low.reason);
    const unlisted = agyContext('agy/unlisted-model:high');
    assert.strictEqual(unlisted.status, 'BLOCKED');
    assert.ok(unlisted.reason.includes('agy/unlisted-model without an effort'), unlisted.reason);
  });

  test('attested failure classification is optional, canonical, and carried to transport', () => {
    const valid = buildContext(dispatchInput({ failure_class: 'AUTHENTICATION_OR_MODEL_UNAVAILABLE' }));
    assert.strictEqual(valid.status, 'READY');
    assert.strictEqual(valid.context.failure_class, 'AUTHENTICATION_OR_MODEL_UNAVAILABLE');

    const absent = buildContext(dispatchInput());
    assert.strictEqual(absent.status, 'READY');
    assert.strictEqual(absent.context.failure_class, null);

    const invalid = buildContext(dispatchInput({ failure_class: 'PROVIDER_EXHAUSTED' }));
    assert.strictEqual(invalid.status, 'BLOCKED');
    assert.match(invalid.reason, /failure_class/i);
  });

  test('cross-provider identity is BLOCKED without a write', () => {
    const writes = [];
    const result = buildContext(dispatchInput({ execution_provider: 'agy' }), {
      writeFile: (...args) => writes.push(args),
    });

    assert.strictEqual(result.status, 'BLOCKED');
    assert.strictEqual(result.reason, 'role codex-worker is not bound to provider agy');
    assert.strictEqual(result.context, undefined);
    assert.strictEqual(result.contextPath, undefined);
    assert.deepStrictEqual(writes, []);
  });

  test('dispatching agent identity is independent from the execution provider that binds the role', () => {
    const result = buildContext(dispatchInput({
      dispatching_agent: 'codex',
      execution_provider: 'agy',
      requested_role: 'agy-worker',
      config: { worker_target: 'agy/canonical-agy-model', agy_worker_timeout_secs: 90 },
    }));

    assert.strictEqual(result.status, 'READY');
    assert.strictEqual(result.context.dispatching_agent, 'codex');
    assert.strictEqual(result.context.execution_provider, 'agy');
    assert.strictEqual(result.context.provider, 'agy');
    assert.strictEqual(result.context.effective_role, 'cli-worker');
  });

  test('legacy provider input cannot substitute for explicit dispatch and execution identities', () => {
    const result = buildContext(dispatchInput({
      dispatching_agent: undefined,
      execution_provider: undefined,
      provider: 'codex',
    }));

    assert.strictEqual(result.status, 'BLOCKED');
    assert.match(result.reason, /dispatching_agent|execution_provider/);
    assert.strictEqual(result.context, undefined);
  });

  test('malformed prompt evidence is BLOCKED before a writer is called', () => {
    const malformed = [
      { path: '/trusted/workspace/prompt.txt', ino: 2, sha256: 'a'.repeat(64) },
      { path: '/trusted/workspace/prompt.txt', dev: 1, ino: -1, sha256: 'a'.repeat(64) },
      { path: '/trusted/workspace/prompt.txt', dev: 1, ino: 2, sha256: 'A'.repeat(64) },
    ];

    for (const promptEvidence of malformed) {
      const writes = [];
      const result = buildContext(dispatchInput({ prompt_evidence: promptEvidence }), {
        writeFile: (...args) => writes.push(args),
      });

      assert.strictEqual(result.status, 'BLOCKED');
      assert.match(result.reason, /prompt_evidence/i);
      assert.deepStrictEqual(writes, []);
    }
  });

  test('legacy report preserves only bounded selector metadata and cannot inject authority or paths', () => {
    const result = buildContext(dispatchInput({
      legacy_report: {
        status: 'selected',
        requested_backend: 'codex',
        selected_backend: 'codex',
        fallback: 'none',
        requested_role: 'agy-worker',
        effective_role: 'agy-worker',
        provider: 'agy',
        mode: 'read-only',
        transport: 'agy-print',
        authority: 'workspace-write',
        private_path: '/home/user/.ssh/id_rsa',
        reason: 'contains /private/path and should not cross the boundary',
      },
    }));

    assert.strictEqual(result.status, 'READY');
    assert.deepStrictEqual(result.legacyReport, {
      status: 'selected',
      requested_backend: 'codex',
      selected_backend: 'codex',
      fallback: 'none',
      requested_role: 'codex-worker',
      effective_role: 'cli-worker',
      provider: 'codex',
      mode: 'workspace-write',
      transport: 'codex-exec',
      stdin_mode: 'prompt',
      requested_model: 'canonical-codex-model',
      requested_effort: 'high',
      timeout_secs: 90,
      model_source: 'worker_target',
      effort_source: 'worker_target',
      timeout_source: 'codex_worker_timeout_secs',
    });
    assert.strictEqual(Object.prototype.hasOwnProperty.call(result.legacyReport, 'authority'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(result.legacyReport, 'private_path'), false);
  });

  test('AGY worker context binds the AGY print and confirmation transports', () => {
    const result = buildContext(dispatchInput({
      execution_provider: 'agy',
      requested_role: 'agy-worker',
      config: { worker_target: 'agy/canonical-agy-model', agy_worker_timeout_secs: 90 },
    }));

    assert.strictEqual(result.status, 'READY');
    assert.strictEqual(result.context.provider, 'agy');
    assert.strictEqual(result.context.requested_role, 'agy-worker');
    assert.strictEqual(result.context.effective_role, 'cli-worker');
    assert.strictEqual(result.context.transport, 'agy-print');
    assert.strictEqual(result.context.stdin_mode, 'agy-confirmation');
    assert.strictEqual(result.context.requested_model, 'canonical-agy-model');
    assert.strictEqual(result.context.timeout_secs, 90);
  });

  test('AGY without an explicit resolved model is BLOCKED before the trusted writer', () => {
    const writes = [];
    const result = buildContext(dispatchInput({
      execution_provider: 'agy',
      requested_role: 'agy-worker',
      config: { agy_worker_timeout_secs: 90 },
    }), { writeFile: (...args) => writes.push(args) });

    assert.strictEqual(result.status, 'BLOCKED');
    assert.match(result.reason, /AGY model/i);
    assert.deepStrictEqual(writes, []);
  });

  test('projected builder loads the resolver from its package-local source', () => {
    const sourceBuilder = path.join(ROOT, 'scripts', 'cli-dispatch', 'dispatch-runtime', 'build-cli-dispatch-context.js');
    const sourceResolver = path.join(ROOT, 'scripts', 'cli-dispatch', 'dispatch-runtime', 'cli-role-resolver.js');

    const projectionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-cli-dispatch-context-projection-'));
    try {
      const scripts = path.join(projectionRoot, 'scripts', 'cli-dispatch', 'dispatch-runtime');
      fs.mkdirSync(scripts, { recursive: true });
      fs.copyFileSync(sourceBuilder, path.join(scripts, 'build-cli-dispatch-context.js'));
      fs.copyFileSync(sourceResolver, path.join(scripts, 'cli-role-resolver.js'));
      // The resolver's transitive require closure, laid out as in a generated package.
      for (const file of [
        'scripts/lib/dispatch-capability-evidence.js', 'scripts/lib/dispatch-config.js', 'scripts/lib/dispatch-contract.js',
        'scripts/lib/dispatch-engine.js', 'manifests/provider-model-catalog.json',
        'scripts/lib/cli-registry.js', 'manifests/cli-registry.json',
      ]) {
        fs.mkdirSync(path.dirname(path.join(projectionRoot, file)), { recursive: true });
        fs.copyFileSync(path.join(ROOT, file), path.join(projectionRoot, file));
      }
      const modulePath = path.join(scripts, 'build-cli-dispatch-context.js');
      const probe = spawnSync(process.execPath, ['-e', `
        const { buildContext } = require(${JSON.stringify(modulePath)});
        const result = buildContext(${JSON.stringify(dispatchInput())});
        if (result.status !== 'READY') {
          console.error(JSON.stringify(result));
          process.exit(2);
        }
        process.stdout.write(result.context.transport);
      `], { cwd: projectionRoot, env: { ...process.env, NODE_PATH: '' }, encoding: 'utf8' });

      assert.strictEqual(probe.status, 0, probe.stderr);
      assert.strictEqual(probe.stdout, 'codex-exec');
    } finally {
      fs.rmSync(projectionRoot, { recursive: true, force: true });
    }
  });
}

const PROTOTYPE_KEYS = ['constructor', 'toString', 'hasOwnProperty', '__proto__'];

for (const key of PROTOTYPE_KEYS) {
  test(`resolveRole blocks inherited Object.prototype key ${key} as an unknown role`, () => {
    const result = resolveRole({ requestedRole: key, mode: 'read-only' });
    assert.strictEqual(result.status, 'BLOCKED');
    assert.strictEqual(result.reason, `unknown role: ${key}`);
  });

  test(`resolvePublication reports inherited Object.prototype key ${key} as an unknown role`, () => {
    const result = resolvePublication({ role: key, target: 'shared-runner' });
    assert.strictEqual(result.status, 'UNAVAILABLE');
    assert.strictEqual(result.reason, `unknown role: ${key}`);
  });
}

// --- codex role neighbors ---

// RED characterization for the shared Codex role-neighbor fence.  These
// tests use only the generator command and projection/runtime validators; all
// mutations are confined to disposable copies of the public projection.

const ROOT = path.join(__dirname, '..');
const {
  collectCodexCoverageErrors,
  collectCodexProjectionReferenceErrors,
} = require(path.join(ROOT, 'scripts', 'ci', '_lib', 'codex-runtime'));
const {
  collectCodexRoleNeighborErrors,
} = require(path.join(ROOT, 'scripts', 'lib', 'codex-role-neighbors'));

const CODEX_ONLY_ROLES = ['ui-verifier', 'scoped-worker'];

function tmpRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dhpk-${prefix}-`));
}

function cloneProjectionFixture(prefix) {
  const root = tmpRoot(prefix);
  for (const entry of ['agents', 'agent-traps', 'codex', 'manifests', 'modules']) {
    fs.cpSync(path.join(ROOT, entry), path.join(root, entry), { recursive: true });
  }
  return root;
}

function appendDeveloperInstructions(file, text) {
  const source = fs.readFileSync(file, 'utf8');
  const closing = source.lastIndexOf('"""');
  assert.ok(closing > 0, `${file}: developer_instructions closing delimiter missing`);
  fs.writeFileSync(file, `${source.slice(0, closing)}\n${text.trim()}\n${source.slice(closing)}`);
}

function neighborErrors(errors, token) {
  return errors.filter((error) => error.includes(token));
}

function assertNeighborDiagnostic(error, { source, token, state }) {
  assert.match(error, new RegExp(source));
  assert.match(error, new RegExp(token));
  assert.match(error, new RegExp(`\\b${state}\\b`, 'i'));
  assert.match(error, /direct Codex role|explicit manual fallback/i);
}

test('known direct role neighbors pass the committed projection fence', () => {
  const root = cloneProjectionFixture('codex-neighbor-direct-control');
  try {
    appendDeveloperInstructions(
      path.join(root, 'codex', 'agents', 'code-reviewer.toml'),
      'dispatch `architect` for a design review when the route requires it.',
    );
    const errors = collectCodexProjectionReferenceErrors(root);
    assert.deepStrictEqual(errors, [], errors.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex-only scoped roles are direct package-owned roles with separate authoring sources', () => {
  const ownership = JSON.parse(fs.readFileSync(path.join(ROOT, 'codex', 'agent-projection-manifest.json'), 'utf8'));
  const roleMap = JSON.parse(fs.readFileSync(path.join(ROOT, 'codex', 'agent-role-map.json'), 'utf8'));
  for (const role of CODEX_ONLY_ROLES) {
    assert.ok(ownership.generated_roles.includes(role), `${role}: generated role missing`);
    assert.ok(ownership.package_roles.includes(role), `${role}: package role missing`);
    assert.deepStrictEqual(roleMap.roles[role], { status: 'direct', target: role }, role);
    assert.ok(fs.existsSync(path.join(ROOT, 'codex', 'agent-sources', `${role}.md`)), `${role}: authoring source missing`);
    assert.ok(fs.existsSync(path.join(ROOT, 'codex', 'agents', `${role}.toml`)), `${role}: generated TOML missing`);
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'agents', `${role}.md`)), false, `${role} must not enter shared discovery`);
  }
});

test('direct matrix targets still fail when their target is unresolved', () => {
  const root = cloneProjectionFixture('codex-neighbor-unresolved-direct');
  try {
    const mapPath = path.join(root, 'codex', 'agent-role-map.json');
    const matrix = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    matrix.roles.architect.target = 'ghost-role';
    fs.writeFileSync(mapPath, `${JSON.stringify(matrix, null, 2)}\n`);
    const errors = collectCodexCoverageErrors(root);
    assert.ok(
      errors.some((error) => /direct role 'architect'.*ghost-role/i.test(error)),
      errors.join('\n'),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unknown executable neighbors remain associated across wrapped list items and table rows', () => {
  const root = cloneProjectionFixture('codex-neighbor-logical-units-red');
  try {
    appendDeveloperInstructions(
      path.join(root, 'codex', 'agents', 'code-reviewer.toml'),
      [
        '- dispatch a wrapped handoff',
        '  to `list-ghost` (punctuation must not end the logical item).',
        '',
        '| action | target | note |',
        '| --- | --- | --- |',
        '| dispatch `table-ghost` with escaped \\| delimiter | target | ordinary note |',
      ].join('\n'),
    );
    const errors = collectCodexProjectionReferenceErrors(root);
    const listDiagnostics = neighborErrors(errors, 'list-ghost');
    const tableDiagnostics = neighborErrors(errors, 'table-ghost');
    assert.ok(listDiagnostics.length > 0, errors.join('\n'));
    assert.ok(tableDiagnostics.length > 0, errors.join('\n'));
    assertNeighborDiagnostic(listDiagnostics[0], {
      source: 'code-reviewer',
      token: 'list-ghost',
      state: 'unknown',
    });
    assertNeighborDiagnostic(tableDiagnostics[0], {
      source: 'code-reviewer',
      token: 'table-ghost',
      state: 'unknown',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('general-purpose in an executable logical unit is an unknown neighbor', () => {
  const errors = collectCodexRoleNeighborErrors({
    sourceRole: 'architect',
    text: 'use a read-only `general-purpose` child; spawn it for the scoped task.',
    roleMap: { roles: {} },
    generatedRoles: ['architect'],
    packageRoles: [],
    resolvableTargets: [],
  });
  assert.strictEqual(errors.length, 1, errors.join('\n'));
  assertNeighborDiagnostic(errors[0], {
    source: 'architect',
    token: 'general-purpose',
    state: 'unknown',
  });
});

test('direct status still requires a physical target in the shared fence', () => {
  const errors = collectCodexRoleNeighborErrors({
    sourceRole: 'code-reviewer',
    text: 'dispatch `architect` for the design review.',
    roleMap: { roles: { architect: { status: 'direct', target: 'worker' } } },
    generatedRoles: ['code-reviewer'],
    packageRoles: ['worker'],
    resolvableTargets: ['code-reviewer', 'architect'],
  });
  assert.strictEqual(errors.length, 1, errors.join('\n'));
  assert.match(errors[0], /architect/);
  assert.match(errors[0], /not a resolvable package role/);
});

test('unknown context matching is exact lower-case and candidates stay single-backtick', () => {
  const errors = collectCodexRoleNeighborErrors({
    sourceRole: 'architect',
    text: [
      'Dispatch `upper-ghost` from this sentence.',
      'dispatch `lower-ghost` from this sentence.',
      'dispatch ``double-ghost`` and \\`escaped-ghost`.',
    ].join('\n'),
    roleMap: { roles: {} },
    generatedRoles: ['architect'],
    packageRoles: [],
    resolvableTargets: [],
  });
  assert.strictEqual(errors.length, 1, errors.join('\n'));
  assertNeighborDiagnostic(errors[0], {
    source: 'architect',
    token: 'lower-ghost',
    state: 'unknown',
  });
  assert.ok(!errors.some((error) => /upper-ghost|double-ghost|escaped-ghost/.test(error)), errors.join('\n'));
});

test('escaped table delimiters stay in context while unescaped delimiters isolate cells', () => {
  const errors = collectCodexRoleNeighborErrors({
    sourceRole: 'architect',
    text: [
      '| action | note |',
      '| dispatch `escaped-ghost` with escaped \\| delimiter | note |',
      '| dispatch | `isolated-ghost` | note |',
    ].join('\n'),
    roleMap: { roles: {} },
    generatedRoles: ['architect'],
    packageRoles: [],
    resolvableTargets: [],
  });
  assert.strictEqual(errors.length, 1, errors.join('\n'));
  assertNeighborDiagnostic(errors[0], {
    source: 'architect',
    token: 'escaped-ghost',
    state: 'unknown',
  });
  assert.ok(!errors.some((error) => error.includes('isolated-ghost')), errors.join('\n'));
});

test('prose, tool names, paths, versions, and fenced code are false positives', () => {
  const root = cloneProjectionFixture('codex-neighbor-false-positives-red');
  try {
    appendDeveloperInstructions(
      path.join(root, 'codex', 'agents', 'code-reviewer.toml'),
      [
        'Historical prose mentions `prose-ghost`, `data-testid`, and `playwright-cli`.',
        'The version marker is `v1-2-3`, while the file name is `agents/prose-ghost.md`.',
        '',
        '```text',
        'dispatch `fenced-ghost-role`',
        '```',
      ].join('\n'),
    );
    const errors = collectCodexProjectionReferenceErrors(root);
    assert.deepStrictEqual(errors, [], errors.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('cli-role-resolver');
