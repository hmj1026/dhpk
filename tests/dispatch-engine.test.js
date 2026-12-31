'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { FAILURE_CLASSES, decideFallback, resolveTarget } = require('../scripts/lib/dispatch-engine');
const contract = require('../scripts/lib/dispatch-contract');

const { SCHEMAS, agentForAlias, createDispatchReceipt, createDispatchRequest, createExecutionTarget, createHostProfile, createHostProfileSet, createProviderModelCatalog, matchCatalogRoutes, translateLegacyRequest } = contract;
const catalog = require('../manifests/provider-model-catalog.json');
const profiles = require('../manifests/host-profiles.json');

const hostOf = (host) => profiles.profiles.find((profile) => profile.host === host);
const cursorProfile = hostOf('cursor');
const codexProfile = hostOf('codex-cli');
const { CLI_UNAVAILABLE, AUTHENTICATION_OR_MODEL_UNAVAILABLE, QUOTA_OR_RATE_LIMIT, SAFETY_OR_USER_DENIAL, TASK_OR_SEMANTIC_FAILURE,
  TIMEOUT_OR_INTERRUPTION } = FAILURE_CLASSES;

const request = (hostProfile, overrides = {}) => {
  const input = {
    schema: SCHEMAS.REQUEST,
    host_profile: hostProfile,
    task_id: 'engine-task-1',
    attempt_id: 'engine-attempt-1',
    role: 'reasoner',
    authority: 'read-only',
    task: { description_digest: 'a'.repeat(64) },
    scope: {
      workdir: '/workspace/project',
      assigned_files: [],
      prompt_evidence: { path: '/workspace/project/.dhpk/prompt.txt', dev: 1, ino: 2, sha256: 'b'.repeat(64) },
    },
    effort: 'high',
    fallback: { allow: true, retry_budget: 1 },
    parallelism: { dependencies: [], max_concurrency: 1 },
    ...overrides,
  };
  if (input.target && Object.prototype.hasOwnProperty.call(input.target, 'route')) {
    const { route, ...target } = input.target;
    input.target = target;
  }
  return input;
};

const avail = (evidence) => ({ status: 'AVAILABLE', evidence });
const withAccess = (profile, access) => ({ ...profile, access: { ...profile.access, ...access } });
const nativeTarget = (target_agent, provider, model_id) => ({ target_agent, provider, model_id, route: 'native', transport: 'native-runtime' });
const CODEX_TARGET = nativeTarget('codex-cli', 'openai', 'gpt-5.6-sol-high');
const CLAUDE_TARGET = nativeTarget('claude-code', 'anthropic', 'claude-opus-5-5-high');
const AGY_CANDIDATE = { target_agent: 'agy', provider: 'google', model_id: 'gemini-3.8-flash-high' };
const AGY_TARGET = { ...AGY_CANDIDATE, route: 'native', transport: 'native-runtime' };
const WORKER = { role: 'worker', authority: 'workspace-write' };
const CODEX_FIRST = ['codex-cli', 'cursor-native'];
const resolvedTarget = (agent, provider, model, native) => ({
  target_agent: agent, provider, model_id: model, model, effort: 'high', route: 'native', transport: 'native-runtime', native, identity: `${agent}/${model}`,
});
const resolve = (profile, overrides = {}, options = {}) => resolveTarget(request(profile, overrides), { catalog, ...options });
const decide = (input) => decideFallback({ sideEffects: 'none', catalog, ...input });
const hostNativeOnly = (profile, overrides) => ({
  ...profile,
  role_defaults: Object.fromEntries(Object.entries(profile.role_defaults)
    .map(([role, pair]) => [role, { ...pair, ...nativeTarget('cursor', 'cursor', 'composer-2.5') }])),
  role_fallbacks: { planner: [], reasoner: [], worker: [], reviewer: [] },
  ...overrides,
});
const capEvidence = (id, overrides = {}) => Object.fromEntries(Object.entries({
  kind: 'host-executable-capability', state: 'OBSERVED_AVAILABLE', status: 'AVAILABLE', source: 'stub Host executor',
  observed_at: '2026-10-08T00:00:00.000Z', session_id: `session-${id}`, binding_id: `binding-${id}`, host: 'cursor', target_agent: 'cursor',
  provider: 'openai', model_id: 'fresh-model', role: 'reasoner', authority: 'read-only', effort: 'high', effort_binding: 'parameter',
  route: 'headless-cli', transport: 'local-cli', ...overrides,
}).filter(([, value]) => value !== undefined));
const boundEvidence = (id, overrides, bindingId = id) => ({
  capability_evidence: capEvidence(id, overrides),
  execution_binding: { session_id: `session-${bindingId}`, binding_id: `binding-${bindingId}` },
});
const FRESH_TARGET = { target_agent: 'cursor', provider: 'openai', model_id: 'fresh-model' };
const NATIVE_CURSOR_EVIDENCE = {
  provider: 'cursor', model_id: null, role: 'worker', authority: 'workspace-write', effort: null, effort_binding: 'unsupported', route: 'native',
  transport: 'native-runtime',
};

test('explicit Cursor to Codex target preserves the neutral Role', () => {
  const result = resolve(withAccess(cursorProfile, { openai: avail('bounded local-cli probe') }), { target: CODEX_TARGET });
  assert.strictEqual(result.status, 'RESOLVED');
  assert.strictEqual(result.capability.status, 'AVAILABLE');
  assert.deepStrictEqual(result.target, resolvedTarget('codex-cli', 'openai', 'gpt-5.6-sol-high', false));
  assert.strictEqual(result.request.role, 'reasoner');
});

test('explicit Cursor to Claude target preserves Provider, Model, and Route', () => {
  const result = resolve(withAccess(cursorProfile, { anthropic: avail('bounded Claude runtime probe') }), { target: CLAUDE_TARGET });
  assert.strictEqual(result.status, 'RESOLVED');
  assert.deepStrictEqual(result.target, resolvedTarget('claude-code', 'anthropic', 'claude-opus-5-5-high', false));
  assert.strictEqual(result.request.role, 'reasoner');
  assert.strictEqual(result.request.authority, 'read-only');
});

test('explicit target is blocked when the Host policy denies its Provider', () => {
  const denied = hostNativeOnly(cursorProfile, {
    allowed_providers: ['cursor', 'openai'],
    access: { ...cursorProfile.access, anthropic: { status: 'BLOCKED', evidence: 'Host policy denies Claude' } },
  });
  const result = resolve(denied, { target: CLAUDE_TARGET });
  assert.strictEqual(result.status, 'BLOCKED');
  assert.ok(result.reason.includes('does not allow Provider anthropic'));
  assert.strictEqual(result.probe_performed, false);
});

test('automatic selection prefers the declared Host-native target when available', () => {
  const result = resolve(withAccess(cursorProfile, { cursor: avail('native runtime ready'), openai: avail('external CLI ready') }), WORKER);
  assert.strictEqual(result.status, 'RESOLVED');
  assert.strictEqual(result.target.identity, 'cursor/composer-2.5');
  assert.strictEqual(result.target.native, true);
  assert.strictEqual(result.capability.status, 'AVAILABLE');
});

test('AGY Host-native resolution uses Gemini 4 Neon High by default', () => {
  const result = resolve(hostOf('agy'), WORKER);
  assert.strictEqual(result.status, 'RESOLVED');
  assert.deepStrictEqual(result.target, resolvedTarget('agy', 'google', 'gemini-4-neon-high', true));
});

test('Claude Code Host-native reasoner resolves to Opus 5.6 by default', () => {
  const result = resolve(hostOf('claude-code'));
  assert.strictEqual(result.status, 'RESOLVED');
  assert.deepStrictEqual(result.target, resolvedTarget('claude-code', 'anthropic', 'claude-opus-5-6', true));
});

test('an explicit Opus 5.5 target still resolves on the Claude Code Host', () => {
  const target = nativeTarget('claude-code', 'anthropic', 'claude-opus-5-5');
  const result = resolve(hostOf('claude-code'), { target });
  assert.strictEqual(result.status, 'RESOLVED');
  assert.deepStrictEqual(result.target, resolvedTarget('claude-code', 'anthropic', 'claude-opus-5-5', false));
});

test('automatic selection skips NOT_RUN external capability and records evidence', () => {
  const result = resolve(cursorProfile, {}, { preferenceOrder: CODEX_FIRST });
  assert.strictEqual(result.status, 'NOT_RUN');
  assert.ok(result.rejected_candidates.some((candidate) => candidate.provider === 'openai' && candidate.status === 'NOT_RUN'));
});

test('string and object cursor-native preferences resolve to the same Cursor target with a legacy diagnostic', () => {
  const worker = { ...WORKER, effort: 'medium' };
  const forms = [
    ['cursor-native/composer-2.5:medium'],
    [{ provider: 'cursor-native', model_id: 'composer-2.5', effort: 'medium' }],
    [{ target_agent: 'cursor-native', model_id: 'composer-2.5', effort: 'medium' }],
  ].map((preferenceOrder) => resolve(cursorProfile, worker, { preferenceOrder }));
  for (const result of forms) {
    assert.strictEqual(result.status, 'RESOLVED');
    assert.strictEqual(result.target.target_agent, 'cursor');
    assert.strictEqual(result.target.provider, 'cursor');
    assert.strictEqual(result.target.model_id, 'composer-2.5');
    assert.strictEqual(result.diagnostic, 'legacy provider/route target spelling translated at input boundary');
  }
  assert.deepStrictEqual(forms[1].target, forms[0].target);
  assert.deepStrictEqual(forms[2].target, forms[0].target);
});

const codexAvailable = withAccess(cursorProfile, { openai: avail('bounded local-cli probe') });

test('configured external preference selects an available Codex target', () => {
  const result = resolve(codexAvailable, {}, { preferenceOrder: CODEX_FIRST });
  assert.strictEqual(result.status, 'RESOLVED');
  assert.strictEqual(result.target.identity, 'codex-cli/gpt-5.6-sol-high');
  assert.strictEqual(result.request.role, 'reasoner');
});

test('a preference text with a model takes the vendor of its route', () => {
  const available = withAccess(cursorProfile, { xai: avail('fixture') });
  const result = resolve(available, WORKER, { preferenceOrder: ['cursor/cursor-grok-4.6-high'] });
  assert.strictEqual(result.status, 'RESOLVED', result.reason);
  assert.strictEqual(result.target.provider, 'xai');
});

test('a preference text whose model has no route keeps the vendor of its Target Agent', () => {
  const result = resolve(hostOf('codex-cli'), WORKER, { preferenceOrder: ['codex-cli/no-such'] });
  assert.strictEqual(result.status, 'UNAVAILABLE');
  assert.strictEqual(result.rejected_candidates[0].provider, 'openai');
});

test('Provider-scoped preference entries may carry an explicit normalized Effort', () => {
  const entry = { target_agent: 'codex-cli', provider: 'openai', model_id: 'gpt-5.6-sol-high', effort: 'high' };
  const result = resolve(codexAvailable, {}, { preferenceOrder: [entry, 'cursor'] });
  assert.strictEqual(result.status, 'RESOLVED');
  assert.strictEqual(result.target.identity, 'codex-cli/gpt-5.6-sol-high');
  assert.strictEqual(result.target.effort, 'high');
});

test('explicit unknown Model is unavailable and is never inferred from another Provider', () => {
  const result = resolve(withAccess(cursorProfile, { openai: avail('ready') }), {
    target: { target_agent: 'codex-cli', provider: 'openai', model_id: 'opus5', route: 'headless-cli', transport: 'local-cli' },
  });
  assert.strictEqual(result.status, 'UNAVAILABLE');
  assert.ok(result.reason.includes('opus5'));
});

test('bound current Host evidence resolves a model absent from a stale catalog', () => {
  const staleCatalog = { ...catalog, models: { ...catalog.models }, routes: catalog.routes.filter((route) => route.model_id !== 'fresh-model') };
  const result = resolve(withAccess(cursorProfile, { openai: avail('stale profile access') }),
    { target: FRESH_TARGET, ...boundEvidence('919') }, { catalog: staleCatalog });
  assert.strictEqual(result.status, 'RESOLVED');
  assert.strictEqual(result.target.model_id, 'fresh-model');
  assert.strictEqual(result.target.route, 'headless-cli');
  assert.strictEqual(result.capability.source, 'stub Host executor');
});

test('unbound capability evidence cannot authorize a target', () => {
  assert.throws(() => resolve(cursorProfile, { target: FRESH_TARGET, capability_evidence: { status: 'AVAILABLE', provider: 'openai' } }), /capability evidence/i);
});

test('capability evidence with the wrong executor binding is blocked', () => {
  const result = resolve(cursorProfile, { target: FRESH_TARGET, ...boundEvidence('real', {}, 'other') });
  assert.strictEqual(result.status, 'BLOCKED');
  assert.match(result.reason, /bound to the injected executor/i);
});

test('declared capability evidence does not authorize execution', () => {
  const result = resolve(cursorProfile, { target: FRESH_TARGET, ...boundEvidence('declared', { state: 'DECLARED', source: 'static declaration' }) });
  assert.strictEqual(result.status, 'NOT_RUN');
});

test('exposed Host capability authorizes invocation without claiming observed identity', () => {
  const result = resolve(cursorProfile, {
    ...WORKER, effort: undefined, target: { target_agent: 'cursor', provider: 'cursor' },
    ...boundEvidence('exposed', { ...NATIVE_CURSOR_EVIDENCE, state: 'EXPOSED', source: 'injected Host executable contract' }),
  });
  assert.strictEqual(result.status, 'RESOLVED');
  assert.strictEqual(result.capability.state, 'EXPOSED');
  assert.strictEqual(result.capability.model_id, null);
  assert.strictEqual(result.capability.effort, null);
});

test('strict requested effort remains blocked when observed effort is unknown', () => {
  const result = resolve(withAccess(cursorProfile, { openai: avail('stub access') }), {
    target: FRESH_TARGET, ...boundEvidence('919', { effort: undefined, effort_binding: 'unsupported' }),
  });
  assert.strictEqual(result.status, 'BLOCKED');
  assert.match(result.reason, /Effort high|effort/i);
});

test('same Provider alternate Route remains same-Provider evidence', () => {
  const result = resolve(cursorProfile, {
    ...WORKER, effort: 'high', target: { ...FRESH_TARGET, model_id: 'route-alias' },
    ...boundEvidence('route', { source: 'stub alternate route', model_id: 'route-alias', role: 'worker', authority: 'workspace-write' }),
  });
  assert.strictEqual(result.status, 'RESOLVED');
  assert.strictEqual(result.target.provider, 'openai');
  assert.strictEqual(result.target.route, 'headless-cli');
  assert.strictEqual(result.capability.provider, result.target.provider);
});

test('receipt keeps unknown observed Model and Effort explicit', () => {
  const resolution = resolve(cursorProfile, {
    ...WORKER, effort: undefined, target: { target_agent: 'cursor', provider: 'cursor' },
    ...boundEvidence('unknown', { ...NATIVE_CURSOR_EVIDENCE, source: 'stub unknown target' }),
  });
  assert.strictEqual(resolution.status, 'RESOLVED');
  const receipt = createDispatchReceipt({
    receipt_id: 'receipt-unknown-target', request: resolution.request, target: resolution.target,
    status: 'SUCCEEDED', verification: 'NOT_RUN', allow_unknown_effort: true, capability_evidence: resolution.capability,
  });
  assert.strictEqual(receipt.resolved_target.model_id, null);
  assert.strictEqual(receipt.resolved_target.effort, null);
  assert.strictEqual(receipt.effort, undefined);
});

test('automatic selection requires Host policy opt-in for an external Provider', () => {
  const restricted = hostNativeOnly(cursorProfile, {
    allowed_providers: ['cursor'], access: { cursor: avail('native runtime ready') }, quota_pools: { cursor: 'native' }, concurrency_limits: { native: 1 },
  });
  const result = resolve(restricted, {}, { preferenceOrder: CODEX_FIRST });
  assert.strictEqual(result.status, 'BLOCKED');
  assert.strictEqual(result.rejected_candidates[0].status, 'BLOCKED');
});

test('unsupported Role and Effort are reported instead of silently downgraded', () => {
  const host = withAccess(cursorProfile, { google: avail('ready') });
  assert.strictEqual(resolve(host, { role: 'reviewer', authority: 'read-only', target: AGY_TARGET }).status, 'UNAVAILABLE');

  const effortResult = resolve(host, { ...WORKER, effort: 'max', target: AGY_TARGET });
  assert.strictEqual(effortResult.status, 'UNAVAILABLE');
  assert.ok(/effort/i.test(effortResult.reason));
});

test('unavailable explicit target may use contextual native fallback before side effects', () => {
  const unavailable = withAccess(cursorProfile, {
    cursor: avail('native runtime ready'),
    openai: { status: 'UNAVAILABLE', evidence: 'missing executable: codex' },
  });
  const initial = resolve(unavailable, { target: CODEX_TARGET, fallback: { allow: true, retry_budget: 1, cross_provider: true } });
  const result = decide({ request: initial.request, resolution: initial, failureClass: CLI_UNAVAILABLE });
  assert.strictEqual(result.status, 'FALLBACK');
  assert.strictEqual(result.target.identity, 'cursor/composer-2.5');
  assert.strictEqual(result.fallback_history[0].provider, 'openai');
  assert.strictEqual(result.fallback_history[0].model_id, 'gpt-5.6-sol-high');
  assert.strictEqual(result.retry_budget_remaining, 0);
});

test('fallback enters reconciliation after an observed side effect', () => {
  const result = decide({
    request: request(cursorProfile, { target: CODEX_TARGET }),
    resolution: { status: 'UNAVAILABLE', reason: 'timeout after launch', target: CODEX_TARGET },
    failureClass: TIMEOUT_OR_INTERRUPTION,
    sideEffects: 'unknown',
  });
  assert.strictEqual(result.status, 'RECONCILIATION_REQUIRED');
  assert.strictEqual(result.target, null);
  assert.strictEqual(result.retry_budget_remaining, 1);
});

const cursorWorkerHost = (quotaPools) => ({
  ...withAccess(cursorProfile, { google: avail('native AGY fallback fixture') }),
  ...(quotaPools ? { quota_pools: quotaPools } : {}),
});
const cursorTarget = { ...nativeTarget('cursor', 'cursor', 'composer-2.5'), effort: 'medium', identity: 'cursor/composer-2.5' };
const CODEX_CURSOR_TARGET = { ...nativeTarget('codex-cli', 'cursor', 'composer-2.5'), effort: 'medium', route: 'headless-cli', transport: 'local-cli' };
const workerRequest = (hostProfile, fallback) => request(hostProfile, { ...WORKER, fallback });
const failedResolution = (target) => ({ status: 'UNAVAILABLE', reason: 'failed', target, fallback_eligible: true });
const hop = (req, target, failureClass) => decide({ request: req, resolution: failedResolution(target), failureClass });
const OPT_IN = { allow: true, retry_budget: 2, cross_provider: true };

test('fallback does not retry the same resolved target identity', () => {
  const result = decide({
    request: workerRequest(cursorWorkerHost(), { ...OPT_IN, retry_budget: 1 }),
    resolution: failedResolution(cursorTarget),
    failureClass: CLI_UNAVAILABLE,
  });
  assert.strictEqual(result.status, 'FALLBACK');
  assert.strictEqual(result.target.identity, 'agy/gemini-3.8-flash-high');
});

test('fallback distinguishes cross-Agent targets from the Host-native route', () => {
  const result = decide({
    request: request(cursorProfile, { ...WORKER, target: { target_agent: 'codex-cli', provider: 'cursor', model_id: 'composer-2.5', transport: 'local-cli' } }),
    resolution: { ...failedResolution({ ...CODEX_CURSOR_TARGET, identity: 'codex-cli/composer-2.5' }), reason: 'cross-Agent route unavailable' },
    failureClass: CLI_UNAVAILABLE,
  });
  assert.strictEqual(result.status, 'FALLBACK');
  assert.strictEqual(result.target.identity, 'cursor/composer-2.5');
});

test('Codex Host native fallback is derived from its Host profile', () => {
  const unavailable = withAccess(codexProfile, { anthropic: { status: 'UNAVAILABLE', evidence: 'missing claude CLI' } });
  const initial = resolve(unavailable, {
    role: 'reviewer', target: { target_agent: 'claude-code', provider: 'anthropic', model_id: 'claude-opus-5-5', route: 'headless-cli', transport: 'local-cli' },
  });
  const result = decide({ request: initial.request, resolution: initial, failureClass: AUTHENTICATION_OR_MODEL_UNAVAILABLE });
  assert.strictEqual(result.status, 'FALLBACK');
  assert.strictEqual(result.target.identity, 'codex-cli/gpt-6.1-sol');
  assert.strictEqual(result.target.native, true);
});

test('the fallback contract exposes the six canonical failure classes', () => {
  assert.deepStrictEqual(Object.values(FAILURE_CLASSES), [
    'CLI_UNAVAILABLE', 'AUTHENTICATION_OR_MODEL_UNAVAILABLE', 'QUOTA_OR_RATE_LIMIT', 'SAFETY_OR_USER_DENIAL', 'TASK_OR_SEMANTIC_FAILURE', 'TIMEOUT_OR_INTERRUPTION',
  ]);
});

test('failure classes that are not availability failures never switch Provider and keep the budget', () => {
  for (const [failureClass, status, action] of [
    [QUOTA_OR_RATE_LIMIT, 'BLOCKED', 'stop'],
    [SAFETY_OR_USER_DENIAL, 'BLOCKED', 'stop'],
    [TASK_OR_SEMANTIC_FAILURE, 'BLOCKED', 'repair'],
    [TIMEOUT_OR_INTERRUPTION, 'RECONCILIATION_REQUIRED', undefined],
  ]) {
    const result = hop(request(cursorProfile, { target: CODEX_TARGET, fallback: { allow: true, retry_budget: 3 } }), CODEX_TARGET, failureClass);
    assert.strictEqual(result.status, status, failureClass);
    assert.strictEqual(result.action, action, failureClass);
    assert.strictEqual(result.retry_budget_remaining, 3, failureClass);
  }
});

test('an exhausted retry budget blocks fallback even for an availability failure', () => {
  const result = decide({
    request: request(cursorProfile, { target: CODEX_TARGET, fallback: { allow: true, retry_budget: 0 } }),
    resolution: { ...failedResolution(CODEX_TARGET), reason: 'missing executable: codex' },
    failureClass: CLI_UNAVAILABLE,
  });
  assert.strictEqual(result.status, 'BLOCKED');
  assert.strictEqual(result.action, 'stop');
  assert.strictEqual(result.retry_budget_remaining, 0);
});

test('a chained fallback never revisits a target that already failed', () => {
  const first = hop(workerRequest(cursorWorkerHost(), { ...OPT_IN, retry_budget: 3 }), cursorTarget, CLI_UNAVAILABLE);
  assert.strictEqual(first.status, 'FALLBACK');
  assert.strictEqual(first.target.identity, 'agy/gemini-3.8-flash-high');
  const second = hop(first.request, first.target, CLI_UNAVAILABLE);
  assert.strictEqual(second.status, 'BLOCKED');
  assert.strictEqual(second.action, 'stop');
});

test('the attempted list carried on the request excludes a target even without a resolution history', () => {
  const req = workerRequest(cursorWorkerHost(), { allow: true, retry_budget: 3, attempted_backends: ['cursor/cursor/composer-2.5/native/native-runtime'] });
  const result = hop(req, { ...cursorTarget, target_agent: 'agy', provider: 'google', model_id: 'gemini-3.8-flash-high' }, CLI_UNAVAILABLE);
  assert.strictEqual(result.status, 'BLOCKED');
});

test('the retry budget decrements across chained calls and blocks at zero', () => {
  const first = hop(workerRequest(cursorWorkerHost(), { ...OPT_IN, retry_budget: 1 }), cursorTarget, CLI_UNAVAILABLE);
  assert.strictEqual(first.status, 'FALLBACK');
  assert.strictEqual(first.request.fallback.retry_budget, 0);
  assert.strictEqual(first.retry_budget_remaining, 0);
  const second = hop(first.request, first.target, CLI_UNAVAILABLE);
  assert.strictEqual(second.status, 'BLOCKED');
  assert.strictEqual(second.reason, 'fallback retry budget is exhausted');
  assert.strictEqual(second.retry_budget_remaining, 0);
});

test('quota exhaustion with cross-provider opt-in selects a different quota pool', () => {
  const result = hop(workerRequest(cursorWorkerHost(), { ...OPT_IN, retry_budget: 1 }), cursorTarget, QUOTA_OR_RATE_LIMIT);
  assert.strictEqual(result.status, 'FALLBACK');
  assert.strictEqual(result.target.identity, 'agy/gemini-3.8-flash-high');
  assert.strictEqual(result.request.fallback.retry_budget, 0);
});

test('quota exhaustion without cross-provider opt-in stops', () => {
  const result = hop(workerRequest(cursorWorkerHost(), { allow: true, retry_budget: 1 }), cursorTarget, QUOTA_OR_RATE_LIMIT);
  assert.strictEqual(result.status, 'BLOCKED');
  assert.strictEqual(result.action, 'stop');
  assert.strictEqual(result.retry_budget_remaining, 1);
});

const SHARED_POOL_HOST = cursorWorkerHost({ ...cursorProfile.quota_pools, google: cursorProfile.quota_pools.cursor });

test('quota exhaustion with opt-in blocks when every candidate shares the exhausted pool', () => {
  const result = hop(workerRequest(SHARED_POOL_HOST, { ...OPT_IN, retry_budget: 1 }), cursorTarget, QUOTA_OR_RATE_LIMIT);
  assert.strictEqual(result.status, 'BLOCKED');
  assert.strictEqual(result.action, 'stop');
  assert.match(result.reason, /no declared fallback target is available/);
});

test('CLI unavailability without cross-provider opt-in refuses a declared cross-provider fallback', () => {
  const result = hop(workerRequest(cursorWorkerHost(), { allow: true, retry_budget: 2 }), cursorTarget, CLI_UNAVAILABLE);
  assert.strictEqual(result.status, 'BLOCKED');
  assert.strictEqual(result.action, 'stop');
  assert.strictEqual(result.retry_budget_remaining, 2);
});

test('authentication failure with cross-provider opt-in may use the declared cross-provider fallback', () => {
  const result = hop(workerRequest(cursorWorkerHost(), OPT_IN), cursorTarget, AUTHENTICATION_OR_MODEL_UNAVAILABLE);
  assert.strictEqual(result.status, 'FALLBACK');
  assert.strictEqual(result.target.identity, 'agy/gemini-3.8-flash-high');
});

test('CLI unavailability without opt-in still falls back to the Host-native target', () => {
  const result = hop(workerRequest(cursorWorkerHost(), { allow: true, retry_budget: 2 }), CODEX_CURSOR_TARGET, CLI_UNAVAILABLE);
  assert.strictEqual(result.status, 'FALLBACK');
  assert.strictEqual(result.target.identity, 'cursor/composer-2.5');
});

const repairContext = (overrides) => {
  const resolution = resolve(codexProfile, {
    ...WORKER, strict_target: true, effort: 'max', target: { target_agent: 'codex-cli', provider: 'openai', model_id: 'gpt-6-luna' }, ...overrides,
  });
  assert.strictEqual(resolution.status, 'RESOLVED');
  const normalized = resolution.request;
  const reconciliation = { status: 'PASSED', task_id: normalized.task_id, attempt_id: normalized.attempt_id,
    scope_contained: true, wip_preserved: true, diff_verified: true, out_of_scope: [] };
  const repair = (candidate) => decide({ request: normalized, resolution, failureClass: TASK_OR_SEMANTIC_FAILURE, sideEffects: 'observed',
    reconciliation, recovery_action: 'repair', candidate_request: candidate });
  return { normalized, repair };
};

test('recovery next_request carries the decremented shared budget, not the caller-supplied one', () => {
  const { normalized, repair } = repairContext({ fallback: { allow: true, retry_budget: 3 } });
  const result = repair({ ...normalized, fallback: { allow: true, retry_budget: 9 } });
  assert.strictEqual(result.status, 'FALLBACK');
  assert.strictEqual(result.retry_budget_remaining, 2);
  assert.strictEqual(result.next_request.fallback.retry_budget, 2);
});

const substitute = (fallback, candidateOverrides = {}, failureClass = CLI_UNAVAILABLE) => {
  const base = workerRequest(cursorWorkerHost(), fallback);
  return decide({ request: base, resolution: failedResolution(cursorTarget), failureClass, recovery_action: 'substitute',
    candidate_request: { ...base, target: AGY_CANDIDATE, effort: 'high', ...candidateOverrides } });
};

test('provider substitution requires cross-provider opt-in for a non-native Provider', () => {
  const blocked = substitute({ allow: true, retry_budget: 2 });
  assert.strictEqual(blocked.status, 'BLOCKED');
  assert.strictEqual(blocked.reason, 'Provider substitution requires cross-provider opt-in');
  assert.strictEqual(substitute(OPT_IN).status, 'FALLBACK');
});

test('provider substitution rejects a candidate already attempted or unavailable', () => {
  for (const list of ['attempted_backends', 'unavailable_backends']) {
    const result = substitute({ ...OPT_IN, [list]: ['agy/google/gemini-3.8-flash-high//'] });
    assert.strictEqual(result.status, 'BLOCKED', list);
    assert.strictEqual(result.reason, 'recovery candidate was already attempted', list);
  }
});

test('provider substitution rejects the failed target as its own candidate', () => {
  const result = substitute(OPT_IN, { target: { target_agent: 'cursor', provider: 'cursor', model_id: 'composer-2.5' } });
  assert.strictEqual(result.status, 'BLOCKED');
  assert.strictEqual(result.reason, 'recovery candidate was already attempted');
});

test('provider substitution records the failed identity so a later fallback excludes it', () => {
  const result = substitute(OPT_IN);
  assert.strictEqual(result.status, 'FALLBACK');
  const failed = 'cursor/cursor/composer-2.5/native/native-runtime';
  assert.deepStrictEqual(result.next_request.fallback.attempted_backends, [failed]);
  assert.deepStrictEqual(result.next_request.fallback.unavailable_backends, [failed]);
});

test('fallback attempted and unavailable lists are bounded', () => {
  const many = Array.from({ length: 65 }, (_, index) => `b${index}`);
  for (const key of ['attempted_backends', 'unavailable_backends']) {
    assert.throws(() => createDispatchRequest(workerRequest(cursorWorkerHost(), { allow: true, retry_budget: 1, [key]: many })), new RegExp(key));
    assert.doesNotThrow(() => createDispatchRequest(workerRequest(cursorWorkerHost(), { allow: true, retry_budget: 1, [key]: many.slice(0, 64) })));
  }
});

test('an alternate Route of the same Model is not excluded by a failed Route', () => {
  const req = workerRequest(cursorWorkerHost(), { allow: true, retry_budget: 2 });
  const result = hop(req, { ...cursorTarget, route: 'headless-cli', transport: 'local-cli' }, CLI_UNAVAILABLE);
  assert.strictEqual(result.status, 'FALLBACK');
  assert.strictEqual(result.request.fallback.attempted_backends[0], 'cursor/cursor/composer-2.5/headless-cli/local-cli');
});

// Fallback Policy guarantee table (#1244): every guarantee runs through both the
// general path (no candidate_request) and the recovery path (candidate_request).
const FAILED_CURSOR_ID = 'cursor/cursor/composer-2.5/native/native-runtime';
const AGY_ID = 'agy/google/gemini-3.8-flash-high/native/native-runtime';
const agyHistoryEntry = { ...AGY_TARGET, status: 'UNAVAILABLE', reason: 'failed earlier' };
const policyCase = ({ fallback = OPT_IN, failureClass = CLI_UNAVAILABLE, sideEffects = 'none', resolution = {}, hostProfile = cursorWorkerHost() } = {}) => ({
  request: workerRequest(hostProfile, fallback),
  resolution: { ...failedResolution(cursorTarget), ...resolution },
  failureClass, sideEffects, catalog,
});
const generalPath = (input) => decideFallback(policyCase(input));
const recoveryPath = ({ candidate = AGY_CANDIDATE, action = 'substitute', ...input } = {}) => {
  const base = policyCase(input);
  return decideFallback({ ...base, recovery_action: action, candidate_request: { ...base.request, target: candidate, effort: 'high' } });
};
const nextFallbackOf = (result) => (result.next_request || result.request).fallback;
const same = (expected) => ({ general: expected, recovery: expected });
const CURSOR_SELF = { target_agent: 'cursor', provider: 'cursor', model_id: 'composer-2.5' };
const NO_OPT_IN = { allow: true, retry_budget: 2 };
const BLOCKED_STOP = { status: 'BLOCKED', action: 'stop' };
const FALLBACK_POLICY_GUARANTEES = [
  { guarantee: 'timeout or interruption requires reconciliation',
    general: { input: { failureClass: TIMEOUT_OR_INTERRUPTION }, status: 'RECONCILIATION_REQUIRED' },
    recovery: { input: { failureClass: TIMEOUT_OR_INTERRUPTION, action: 'resume', candidate: CURSOR_SELF }, status: 'RECONCILIATION_REQUIRED' } },
  { guarantee: 'side effects other than none require reconciliation', ...same({ input: { sideEffects: 'observed' }, status: 'RECONCILIATION_REQUIRED' }) },
  { guarantee: 'fallback_eligible false blocks Provider fallback', ...same({ input: { resolution: { fallback_eligible: false } }, ...BLOCKED_STOP }) },
  { guarantee: 'safety or user denial is not an eligible failure class', ...same({ input: { failureClass: SAFETY_OR_USER_DENIAL }, ...BLOCKED_STOP }) },
  { guarantee: 'quota failure without cross-provider opt-in stops', ...same({ input: { failureClass: QUOTA_OR_RATE_LIMIT, fallback: NO_OPT_IN }, ...BLOCKED_STOP }) },
  { guarantee: 'quota failure with opt-in: general path switches pool; recovery substitution stays availability-only',
    general: { input: { failureClass: QUOTA_OR_RATE_LIMIT }, status: 'FALLBACK' },
    recovery: { input: { failureClass: QUOTA_OR_RATE_LIMIT }, ...BLOCKED_STOP } },
  { guarantee: 'allow false blocks fallback and keeps the budget', ...same({ input: { fallback: { ...OPT_IN, allow: false } }, status: 'BLOCKED', budget: 2 }) },
  { guarantee: 'a zero retry budget blocks fallback', ...same({ input: { fallback: { ...OPT_IN, retry_budget: 0 } }, status: 'BLOCKED', budget: 0 }) },
  { guarantee: 'a target in attempted_backends is excluded', ...same({ input: { fallback: { ...OPT_IN, attempted_backends: [AGY_ID] } }, status: 'BLOCKED' }) },
  { guarantee: 'a target in unavailable_backends is excluded', ...same({ input: { fallback: { ...OPT_IN, unavailable_backends: [AGY_ID] } }, status: 'BLOCKED' }) },
  { guarantee: 'a target in the resolution fallback_history is excluded', ...same({ input: { resolution: { fallback_history: [agyHistoryEntry] } }, status: 'BLOCKED' }) },
  { guarantee: 'the failed target itself is excluded',
    general: { input: { fallback: NO_OPT_IN }, status: 'BLOCKED' },
    recovery: { input: { candidate: CURSOR_SELF }, status: 'BLOCKED' } },
  { guarantee: 'a non-native Provider requires cross-provider opt-in',
    general: { input: { fallback: NO_OPT_IN }, status: 'BLOCKED' },
    recovery: { input: { fallback: NO_OPT_IN }, status: 'BLOCKED', reason: 'Provider substitution requires cross-provider opt-in' } },
  { guarantee: 'quota failure never reuses the exhausted quota pool', ...same({ input: { failureClass: QUOTA_OR_RATE_LIMIT, hostProfile: SHARED_POOL_HOST }, status: 'BLOCKED' }) },
  { guarantee: 'the next hop carries the decremented retry budget', ...same({ input: {}, status: 'FALLBACK', budget: 1, nextBudget: 1 }) },
  { guarantee: 'the next hop attempted list is the union of tried identities',
    ...same({ input: { fallback: { ...OPT_IN, attempted_backends: ['x/x/a//'], unavailable_backends: ['y/y/b//'] } },
      status: 'FALLBACK', attempted: ['x/x/a//', 'y/y/b//', FAILED_CURSOR_ID] }) },
  { guarantee: 'an availability failure records the failed target as unavailable',
    ...same({ input: { failureClass: AUTHENTICATION_OR_MODEL_UNAVAILABLE }, status: 'FALLBACK', unavailable: [FAILED_CURSOR_ID] }) },
];

for (const row of FALLBACK_POLICY_GUARANTEES) {
  for (const [pathName, runPath] of [['general', generalPath], ['recovery', recoveryPath]]) {
    test(`Fallback Policy guarantee (${pathName}): ${row.guarantee}`, () => {
      const expected = row[pathName];
      const result = runPath(expected.input);
      assert.strictEqual(result.status, expected.status, result.reason);
      if (expected.action !== undefined) assert.strictEqual(result.action, expected.action);
      if (expected.reason !== undefined) assert.strictEqual(result.reason, expected.reason);
      if (expected.budget !== undefined) assert.strictEqual(result.retry_budget_remaining, expected.budget);
      if (expected.nextBudget !== undefined) assert.strictEqual(nextFallbackOf(result).retry_budget, expected.nextBudget);
      if (expected.attempted !== undefined) assert.deepStrictEqual(nextFallbackOf(result).attempted_backends, expected.attempted);
      if (expected.unavailable !== undefined) assert.deepStrictEqual(nextFallbackOf(result).unavailable_backends, expected.unavailable);
    });
  }
}

test('the Host-native target is the first general fallback candidate when the Role has no default', () => {
  const { worker, ...otherDefaults } = cursorProfile.role_defaults;
  const result = hop(workerRequest({ ...cursorWorkerHost(), role_defaults: otherDefaults }, NO_OPT_IN), CODEX_CURSOR_TARGET, CLI_UNAVAILABLE);
  assert.strictEqual(result.status, 'FALLBACK');
  assert.strictEqual(result.target.identity, 'cursor/composer-2.5');
  assert.strictEqual(result.target.native, true);
});

test('the shared catalog route matcher agrees with the former inline dispatch-config predicate', () => {
  const catalogData = createProviderModelCatalog(catalog);
  // Independent oracle: the predicate dispatch-config inlined before #1244.
  const inline = ({ host, targetAgent, provider, modelId, role, effort, authority }) => catalogData.routes.filter((route) => route.host === host
    && route.provider === provider
    && (!targetAgent || route.target_agent === (agentForAlias(targetAgent) || targetAgent))
    && (!modelId || route.model_id === modelId)
    && route.roles.includes(role)
    && (!effort || route.efforts.includes(effort))
    && (!authority || route.authorities.includes(authority)));
  let compared = 0;
  for (const profile of profiles.profiles) {
    for (const route of catalogData.routes.filter((entry) => entry.host === profile.host)) {
      for (const role of ['planner', 'reasoner', 'worker', 'reviewer']) {
        for (const criteria of [
          { host: profile.host, targetAgent: route.target_agent, provider: route.provider, modelId: route.model_id, role, effort: 'high', authority: 'read-only' },
          { host: profile.host, targetAgent: route.target_agent, provider: route.provider, role },
          { host: profile.host, provider: route.provider, modelId: route.model_id, role, effort: 'medium' },
        ]) {
          assert.deepStrictEqual(matchCatalogRoutes(catalogData, criteria), inline(criteria), JSON.stringify(criteria));
          compared += 1;
        }
      }
    }
  }
  assert.ok(compared > 0);
});

// Independent oracle: the design D5 mapping table plus the keys the code already
// diagnosed (codex_deep_reasoner_*, architect_*, reviewer_effort).
const EXPECTED_REMOVED_KEYS = Object.fromEntries(Object.entries({
  worker_target: ['fast_worker_backend', 'fast_worker_model', 'fast_worker_effort', 'codex_worker_model', 'codex_fast_worker_model', 'codex_worker_effort',
    'codex_fast_worker_effort', 'agy_worker_model', 'agy_fast_worker_model'],
  preference_order: ['fast_worker_backend_order'],
  fallback_allow: ['fast_worker_fallback'],
  reasoner_target: ['deep_reasoner_model', 'deep_reasoner_effort', 'codex_reasoner_model', 'codex_reasoner_effort', 'codex_deep_reasoner_model',
    'codex_deep_reasoner_effort', 'architect_model', 'architect_effort'],
  planner_target: ['planner_model', 'planner_effort'],
  reviewer_target: ['reviewer_model', 'reviewer_effort', 'codex_reviewer_model', 'codex_reviewer_effort'],
  codex_worker_timeout_secs: ['codex_fast_worker_timeout_secs'],
  codex_reasoner_timeout_secs: ['codex_deep_reasoner_timeout_secs'],
  codex_reviewer_timeout_secs: ['codex_bridge_timeout_secs'],
}).flatMap(([replacement, keys]) => keys.map((key) => [key, replacement])));

// Source suite: dispatch-config.test.js
{
  const dispatchConfigModule = require('../scripts/lib/dispatch-config');
  const { applyDispatchConfig, createDispatchConfigReport, diagnoseDispatchConfig, resolveDispatchConfig, resolveRoleConfig } = dispatchConfigModule;

  test('canonical project target wins over legacy and global values with observable source', () => {
    const result = resolveDispatchConfig({
      project: { worker_target: 'codex-cli/gpt-5.6-sol-high:high', fast_worker_backend: 'agy' },
      global: { worker_target: 'claude-code/opus5:medium' },
    });
    assert.deepStrictEqual(result.worker_target, { target_agent: 'codex-cli', model_id: 'gpt-5.6-sol-high', effort: 'high' });
    assert.strictEqual(result.source.worker_target, 'project.worker_target');
    assert.deepStrictEqual(result.legacy_sources, []);
  });

  test('REMOVED_KEYS is the frozen key-to-replacement table and the translation tables are gone', () => {
    assert.ok(Object.isFrozen(dispatchConfigModule.REMOVED_KEYS));
    assert.deepStrictEqual({ ...dispatchConfigModule.REMOVED_KEYS }, EXPECTED_REMOVED_KEYS);
    for (const name of ['LEGACY_KEYS', 'LEGACY_EFFORT_KEYS', 'LEGACY_KEY_AGENTS', 'translateLegacyTarget']) {
      assert.strictEqual(dispatchConfigModule[name], undefined, `${name} must not be exported`);
    }
  });

  test('docs/configuration.md and the zh-TW page list exactly REMOVED_KEYS with the same replacements', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const tableAfter = (file, heading) => {
      const lines = fs.readFileSync(path.join(__dirname, '..', file), 'utf8').split('\n');
      const start = lines.findIndex((line) => line.trim() === heading);
      assert.ok(start >= 0, `${file} lacks heading ${heading}`);
      const rows = {};
      for (const line of lines.slice(start + 1)) {
        if (/^## /.test(line)) break;
        const match = /^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|/.exec(line);
        if (match) rows[match[1]] = match[2];
      }
      return rows;
    };
    const expected = { ...dispatchConfigModule.REMOVED_KEYS };
    assert.deepStrictEqual(tableAfter('docs/configuration.md', '## Removed in 0.69.0'), expected);
    assert.deepStrictEqual(tableAfter('docs/configuration.zh-TW.md', '## 0.69.0 移除的設定'), expected);
  });

  test('every removed key in project, global, and environment yields a BLOCKED diagnostic and is never applied', () => {
    for (const [key, replacement] of Object.entries(EXPECTED_REMOVED_KEYS)) {
      for (const layer of ['project', 'global', 'environment']) {
        const result = resolveDispatchConfig({ [layer]: { [key]: 'codex' } });
        assert.deepStrictEqual(result.diagnostics, [{
          field: key,
          status: 'BLOCKED',
          layer,
          key,
          replacement,
          source: `${layer}.${key}`,
          reason: `removed in 0.69.0; use ${replacement}`,
        }], `${layer}.${key}`);
        for (const role of ['worker', 'reasoner', 'planner', 'reviewer']) {
          assert.strictEqual(result[`${role}_target`], null, `${layer}.${key} applied to ${role}`);
          assert.strictEqual(result.source[`${role}_target`], 'default');
        }
        assert.deepStrictEqual(result.preference_order, []);
        assert.strictEqual(result.fallback_allow, true);
        assert.strictEqual(result.source.preference_order, 'default');
        assert.strictEqual(result.source.fallback_allow, 'default');
        assert.deepStrictEqual(result.legacy_sources, []);
      }
    }
  });

  test('a removed key with an empty value is still reported, not silently ignored', () => {
    const result = resolveDispatchConfig({ project: { fast_worker_model: '' } });
    assert.strictEqual(result.diagnostics.length, 1);
    assert.strictEqual(result.diagnostics[0].source, 'project.fast_worker_model');
  });

  test('a removed key does not displace the canonical key and is still reported', () => {
    const result = resolveDispatchConfig({ project: { worker_target: 'codex-cli/gpt-5.6-sol-high:high', codex_worker_model: 'gpt-6-luna' } });
    assert.deepStrictEqual(result.worker_target, { target_agent: 'codex-cli', model_id: 'gpt-5.6-sol-high', effort: 'high' });
    assert.strictEqual(result.source.worker_target, 'project.worker_target');
    assert.deepStrictEqual(result.diagnostics.map((entry) => entry.source), ['project.codex_worker_model']);
  });

  test('a clean configuration produces no removed-key diagnostic', () => {
    const result = resolveDispatchConfig({
      project: { worker_target: 'codex-cli/gpt-5.6-sol-high:high', codex_worker_timeout_secs: 90 },
      global: { fallback_allow: false, preference_order: 'codex-cli/gpt-5.6-sol-high' },
    });
    assert.deepStrictEqual(result.diagnostics, []);
  });

  test('role config comes from the canonical target and the surviving timeout key only', () => {
    const config = {
      worker_target: 'codex-cli/gpt-6-luna:xhigh',
      codex_worker_timeout_secs: '90',
      codex_worker_model: 'removed-model',
      codex_fast_worker_effort: 'removed-effort',
      codex_fast_worker_timeout_secs: '1',
    };
    assert.deepStrictEqual(resolveRoleConfig({ role: 'codex-worker', config }), {
      model: { value: 'gpt-6-luna', source: 'worker_target' },
      effort: { value: 'xhigh', source: 'worker_target' },
      timeout_secs: { value: 90, source: 'codex_worker_timeout_secs' },
    });
    const empty = resolveRoleConfig({ role: 'codex-reasoner', config: { codex_reasoner_model: 'removed', codex_deep_reasoner_timeout_secs: '5' } });
    assert.deepStrictEqual(empty, {
      model: { value: undefined, source: undefined },
      effort: { value: undefined, source: undefined },
      timeout_secs: { value: 360, source: 'default' },
    });
  });

  test('role config ignores a canonical target for a different Target Agent and blocks unknown roles', () => {
    const mismatch = resolveRoleConfig({ role: 'agy-worker', config: { worker_target: 'codex-cli/gpt-6-luna:xhigh' } });
    assert.strictEqual(mismatch.model.value, undefined);
    assert.strictEqual(mismatch.effort.value, undefined);
    const agy = resolveRoleConfig({ role: 'agy-worker', config: { worker_target: 'agy/gemini-3.8-flash-high' } });
    assert.deepStrictEqual(agy.model, { value: 'gemini-3.8-flash-high', source: 'worker_target' });
    assert.strictEqual(resolveRoleConfig({ role: 'no-such-role', config: {} }).status, 'BLOCKED');
    assert.strictEqual(resolveRoleConfig({ role: 'codex-worker', config: { worker_target: 'bare-model' } }).status, 'BLOCKED');
  });

  test('a CLI Role Agent never applies a role target that names a different Target Agent', () => {
    for (const [role, key] of [['codex-reviewer', 'reviewer_target'], ['codex-reasoner', 'reasoner_target'], ['codex-worker', 'worker_target']]) {
      const other = resolveRoleConfig({ role, config: { [key]: 'claude-code/opus5:medium' } });
      assert.strictEqual(other.model.value, undefined, role);
      assert.strictEqual(other.effort.value, undefined, role);
      const own = resolveRoleConfig({ role, config: { [key]: 'codex-cli/gpt-6-luna:xhigh' } });
      assert.deepStrictEqual(own.model, { value: 'gpt-6-luna', source: key }, role);
    }
    const canonical = resolveRoleConfig({ role: 'reviewer', config: { reviewer_target: 'claude-code/opus5:medium' } });
    assert.deepStrictEqual(canonical.model, { value: 'opus5', source: 'reviewer_target' });
  });

  test('invalid canonical values block only the invalid field and retain orchestration kill switch semantics', () => {
    const result = resolveDispatchConfig({ project: { orchestration_dispatch: 'off', reasoner_target: 'bare-model' } });
    assert.strictEqual(result.orchestration_dispatch, 'off');
    assert.ok(result.diagnostics.some((entry) => entry.field === 'reasoner_target'));

    const invalidOrchestration = resolveDispatchConfig({ project: { orchestration_dispatch: 'maybe' } });
    assert.deepStrictEqual(invalidOrchestration.diagnostics, [{
      field: 'orchestration_dispatch',
      status: 'BLOCKED',
      reason: 'orchestration_dispatch must be on or off',
    }]);
    assert.strictEqual(invalidOrchestration.source.orchestration_dispatch, 'project.orchestration_dispatch');
  });

  test('config targets reject caller-selected routes', () => {
    const result = resolveDispatchConfig({ project: { worker_target: { target_agent: 'codex-cli', model_id: 'gpt-5.6-sol-high', route: 'native' } } });
    assert.ok(result.diagnostics.some((entry) => entry.field === 'worker_target' && /route.*catalog.*config boundary/i.test(entry.reason)));
    assert.strictEqual(result.worker_target, null);
  });

  test('config diagnostics honor an explicit vendor for a Target-Agent route', () => {
    const config = resolveDispatchConfig({ project: {
      reasoner_target: { target_agent: 'agy', provider: 'anthropic', model_id: 'claude-opus-5-5-high', effort: 'high' },
    } });
    const result = diagnoseDispatchConfig({ config, catalog, hostProfile: hostOf('agy'), role: 'reasoner', authority: 'read-only', effort: 'high' });
    assert.strictEqual(result.catalog_support, 'SUPPORTED');
    assert.strictEqual(result.host_access, 'NOT_RUN');
    assert.strictEqual(result.runtime, 'NOT_RUN');
  });

  test('the diagnostic and the report take the vendor of the matched route when a target names none', () => {
    for (const [host, role, target, vendor] of [
      ['agy', 'reasoner', 'agy/claude-opus-5-5-high:high', 'anthropic'],
      ['cursor', 'worker', 'cursor/cursor-grok-4.6-high:high', 'xai'],
      ['cursor', 'worker', 'cursor/no-such-model:high', 'cursor'],
    ]) {
      const hostProfile = withAccess(hostOf(host), { [vendor]: { status: 'UNAVAILABLE', evidence: 'marks the vendor' } });
      const config = resolveDispatchConfig({ project: { [`${role}_target`]: target } });
      const authority = role === 'worker' ? 'workspace-write' : 'read-only';
      const result = diagnoseDispatchConfig({ config, catalog, hostProfile, role, authority });
      assert.strictEqual(result.host_access, 'UNAVAILABLE', target);
      assert.strictEqual(result.catalog_support, target.includes('no-such') ? 'UNSUPPORTED' : 'SUPPORTED', target);
      const report = createDispatchConfigReport({ config, hostProfile, catalog });
      assert.strictEqual(report.roles[role].effective_target.provider, vendor, target);
    }
  });

  test('diagnostics keep catalog support, Host access, runtime, and fallback distinct', () => {
    const config = resolveDispatchConfig({ project: { reasoner_target: 'codex-cli/gpt-5.6-sol-high:high', fallback_allow: true } });
    const result = diagnoseDispatchConfig({ config, catalog, hostProfile: cursorProfile, role: 'reasoner', authority: 'read-only', effort: 'high' });
    assert.strictEqual(result.catalog_support, 'SUPPORTED');
    assert.strictEqual(result.host_access, 'NOT_RUN');
    assert.strictEqual(result.runtime, 'NOT_RUN');
    assert.strictEqual(result.fallback, 'only UNAVAILABLE candidates advance; NOT_RUN and BLOCKED do not fall back');
  });

  test('string and object cursor-native config targets share one resolution and the ADR removal version', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { LEGACY_REMOVAL_VERSION } = require('../scripts/lib/dispatch-config');
    const adr = fs.readFileSync(path.join(__dirname, '../docs/adr/0020-provider-is-a-model-vendor-not-a-host-runtime.md'), 'utf8');
    const stringConfig = resolveDispatchConfig({ project: { worker_target: 'cursor-native/composer-2.5:medium' } });
    const providerObject = resolveDispatchConfig({ project: { worker_target: { provider: 'cursor-native', model_id: 'composer-2.5', effort: 'medium' } } });
    const agentObject = resolveDispatchConfig({ project: { worker_target: { target_agent: 'cursor-native', model_id: 'composer-2.5', effort: 'medium' } } });
    const expected = { target_agent: 'cursor', model_id: 'composer-2.5', effort: 'medium' };
    assert.deepStrictEqual(stringConfig.worker_target, expected);
    assert.deepStrictEqual(providerObject.worker_target, expected);
    assert.deepStrictEqual(agentObject.worker_target, expected);
    for (const config of [stringConfig, providerObject, agentObject]) {
      assert.ok(config.legacy_sources.some((entry) => entry.field === 'worker_target'
        && entry.diagnostic === 'legacy provider/route target spelling translated at input boundary'
        && entry.removal_version === '0.67.0')); // dhpk:historical-version-fixture
    }
    assert.strictEqual(LEGACY_REMOVAL_VERSION, '0.67.0'); // dhpk:historical-version-fixture
    assert.ok(adr.includes('0.67.0')); // dhpk:historical-version-fixture
    assert.ok(adr.includes('0.66.0 shipped'));
  });

  test('session-start report keeps invalid configuration and runtime evidence separate', () => {
    const config = resolveDispatchConfig({ project: { worker_target: 'codex-cli/gpt-5.6-luna-high:high', fallback_allow: false } });
    const report = createDispatchConfigReport({ config });
    assert.strictEqual(report.schema, 'dhpk.dispatch.config-report.v1');
    assert.strictEqual(report.targets.worker.target_agent, 'codex-cli');
    assert.deepStrictEqual(report.status, { catalog_support: 'NOT_RUN', host_access: 'NOT_RUN', runtime: 'NOT_RUN', fallback: 'disabled' });
    assert.deepStrictEqual(report.diagnostics, []);
  });

  test('effective role report presentation contract', () => {
    const claude = hostOf('claude-code');
    const config = resolveDispatchConfig({
      project: { worker_target: 'auto', reasoner_target: 'codex-cli/gpt-5.6-sol-high:high', planner_target: 'bare-model' },
    });
    const report = createDispatchConfigReport({ config, hostProfile: claude, catalog });
    const workerDefault = claude.role_defaults.worker;
    const { worker, reasoner, planner } = report.roles;

    assert.strictEqual(report.schema, 'dhpk.dispatch.config-report.v1');
    assert.strictEqual(report.orchestration_dispatch, 'on');
    assert.ok(report.targets);
    assert.ok(report.sources);
    assert.ok(Array.isArray(report.legacy_sources));
    assert.ok(Array.isArray(report.diagnostics));
    for (const key of ['catalog_support', 'host_access', 'runtime']) assert.strictEqual(report.status[key], 'NOT_RUN');
    assert.ok(Object.prototype.hasOwnProperty.call(report.status, 'fallback'));

    assert.strictEqual(worker.configured_target, 'auto');
    assert.strictEqual(worker.configured_source, 'project.worker_target');
    assert.strictEqual(worker.effective_source, 'host_profile.role_defaults.worker');
    assert.notStrictEqual(worker.configured_source, worker.effective_source);
    for (const key of ['target_agent', 'provider', 'model_id', 'effort', 'route']) assert.strictEqual(worker.effective_target[key], workerDefault[key]);

    assert.deepStrictEqual(reasoner.configured_target, { target_agent: 'codex-cli', model_id: 'gpt-5.6-sol-high', effort: 'high' });
    assert.strictEqual(reasoner.configured_source, 'project.reasoner_target');
    assert.strictEqual(reasoner.effective_source, 'project.reasoner_target');
    assert.strictEqual(reasoner.effective_target.target_agent, 'codex-cli');
    assert.strictEqual(reasoner.effective_target.model_id, 'gpt-5.6-sol-high');
    assert.strictEqual(reasoner.effective_target.effort, 'high');

    assert.notStrictEqual(planner.configured_target, 'auto');
    assert.strictEqual(planner.effective_target, null);
    assert.ok(report.diagnostics.some((entry) => entry.field === 'planner_target' && entry.status === 'BLOCKED'));
    assert.strictEqual(worker.configured_target, 'auto');
    assert.deepStrictEqual(reasoner.configured_target.target_agent, 'codex-cli');

    const unresolved = createDispatchConfigReport({ config });
    assert.strictEqual(unresolved.host.status, 'unresolved');
    assert.strictEqual(unresolved.host.execution, 'not executed');
    assert.strictEqual(unresolved.host.id, null);
    assert.strictEqual(unresolved.roles.worker.effective_target, null);

    assert.strictEqual(worker.status.runtime, 'NOT_RUN');
    assert.notStrictEqual(worker.status.runtime, 'AVAILABLE');
    assert.strictEqual(worker.fallback.kind, 'candidate_policy');
    assert.strictEqual(worker.fallback.selected, false);
    assert.strictEqual(worker.fallback.executed, false);
    assert.ok(Array.isArray(worker.fallback.candidates));
    assert.ok(worker.fallback.candidates.length > 0);
    assert.strictEqual(worker.fallback.allow, true);
  });

  test('applying a canonical role target keeps Effort top-level for the v2 request', () => {
    const config = resolveDispatchConfig({ project: { worker_target: 'codex-cli/gpt-5.6-luna-high:high', fallback_allow: true } });
    const applied = applyDispatchConfig({ config, role: 'worker', request: { task_id: 'task', effort: 'medium' } });
    assert.deepStrictEqual(applied.target, { target_agent: 'codex-cli', model_id: 'gpt-5.6-luna-high' });
    assert.strictEqual(applied.effort, 'high');
    assert.strictEqual(applied.fallback.allow, true);
  });

  const claude = hostOf('claude-code');

  test('architect keys are BLOCKED removed keys and do not change reasoner_target', () => {
    const config = resolveDispatchConfig({ project: { architect_model: 'fable', architect_effort: 'low' } });
    assert.strictEqual(config.reasoner_target, null);
    assert.deepStrictEqual(config.diagnostics.map((entry) => [entry.status, entry.source, entry.replacement]), [
      ['BLOCKED', 'project.architect_model', 'reasoner_target'],
      ['BLOCKED', 'project.architect_effort', 'reasoner_target'],
    ]);
  });

  test('retired codex_deep_reasoner keys are BLOCKED removed keys naming reasoner_target', () => {
    const config = resolveDispatchConfig({ project: { codex_deep_reasoner_model: 'gpt-6.1-sol', codex_deep_reasoner_effort: 'high' } });
    assert.strictEqual(config.reasoner_target, null);
    for (const key of ['codex_deep_reasoner_model', 'codex_deep_reasoner_effort']) {
      assert.ok(config.diagnostics.some((entry) => entry.status === 'BLOCKED' && entry.field === key
        && entry.source === `project.${key}` && /removed in 0\.69\.0; use reasoner_target/.test(entry.reason)));
    }
  });

  test('canonical reasoner_target still wins over a published Claude alias', () => {
    const config = resolveDispatchConfig({ project: { reasoner_target: 'claude-code/opus5:high', deep_reasoner_model: 'sonnet' } });
    assert.deepStrictEqual(config.reasoner_target, { target_agent: 'claude-code', model_id: 'opus5', effort: 'high' });
    assert.strictEqual(config.source.reasoner_target, 'project.reasoner_target');
    const result = diagnoseDispatchConfig({ config, catalog, hostProfile: claude, role: 'reasoner', authority: 'read-only', effort: 'high' });
    assert.strictEqual(result.catalog_support, 'SUPPORTED');
  });
}

// Source suite: dispatch-config-report.test.js
{
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { resolveDispatchConfig } = require('../scripts/lib/dispatch-config');
  const { environmentOptions, main, shouldReport } = require('../scripts/dispatch-config-report');

  function captureStdout(action) {
    let output = '';
    const originalWrite = process.stdout.write;
    process.stdout.write = (value) => { output += value; return true; };
    try {
      return { result: action(), output };
    } finally {
      process.stdout.write = originalWrite;
    }
  }

  function isolatedRoots() {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-report-'));
    return {
      projectRoot,
      globalSettingsPath: path.join(projectRoot, 'missing-global-settings.json'),
      cleanup() { fs.rmSync(projectRoot, { recursive: true, force: true }); },
    };
  }

  const rootsTest = (name, body) => test(name, () => {
    const roots = isolatedRoots();
    try { body(roots); } finally { roots.cleanup(); }
  });

  function writePluginOptions(file, options) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ pluginConfigs: { 'dhpk@dhpk': { options } } })}\n`);
  }

  const SOL_ENV = { CLAUDE_PLUGIN_OPTION_WORKER_TARGET: 'codex-cli/sol5.6:high' };
  const projectSettings = (roots) => path.join(roots.projectRoot, '.claude', 'settings.local.json');
  const writeProject = (roots, options) => writePluginOptions(projectSettings(roots), options);
  const writeBrokenProject = (roots) => {
    fs.mkdirSync(path.dirname(projectSettings(roots)), { recursive: true });
    fs.writeFileSync(projectSettings(roots), '{');
  };

  function readReport(environment, options) {
    const captured = captureStdout(() => main(environment, options));
    assert.strictEqual(captured.result, 0, captured.output);
    assert.ok(captured.output.endsWith('\n'), captured.output);
    const lines = captured.output.slice(0, -1).split(/\r?\n/u);
    assert.strictEqual(lines.length, 1, captured.output);
    return JSON.parse(lines[0]);
  }

  rootsTest('config report only emits for explicit non-default dispatch settings', (roots) => {
    assert.strictEqual(shouldReport({ CLAUDE_PLUGIN_OPTION_WORKER_TARGET: 'auto' }), false);
    assert.strictEqual(shouldReport(SOL_ENV), true);
    assert.strictEqual(shouldReport({ CLAUDE_PLUGIN_OPTION_FAST_WORKER_MODEL: 'sonnet' }), true);
    assert.strictEqual(shouldReport({ CLAUDE_PLUGIN_OPTION_ORCHESTRATION_DISPATCH: 'off' }), true);
    assert.strictEqual(shouldReport({ CLAUDE_PLUGIN_OPTION_FALLBACK_ALLOW: 'false' }), true);
    assert.strictEqual(shouldReport({ CLAUDE_PLUGIN_OPTION_PREFERENCE_ORDER: 'codex,claude' }), true);
    assert.strictEqual(shouldReport({
      CLAUDE_PLUGIN_OPTION_WORKER_TARGET: 'auto',
      CLAUDE_PLUGIN_OPTION_ORCHESTRATION_DISPATCH: 'on',
      CLAUDE_PLUGIN_OPTION_FALLBACK_ALLOW: 'true',
    }), false);
    assert.deepStrictEqual(environmentOptions(SOL_ENV), { worker_target: 'codex-cli/sol5.6:high' });
    assert.deepStrictEqual(environmentOptions({
      CLAUDE_PLUGIN_OPTION_FAST_WORKER_MODEL: 'sonnet',
      CLAUDE_PLUGIN_OPTION_FAST_WORKER_EFFORT: 'high',
      CLAUDE_PLUGIN_OPTION_CODEX_DEEP_REASONER_MODEL: 'gpt-5.6-sol-high',
      CLAUDE_PLUGIN_OPTION_ARCHITECT_MODEL: 'opus',
      CLAUDE_PLUGIN_OPTION_FAST_WORKER_BACKEND_ORDER: 'codex,claude',
      CLAUDE_PLUGIN_OPTION_FAST_WORKER_FALLBACK: 'none',
    }), {
      fast_worker_model: 'sonnet',
      fast_worker_effort: 'high',
      codex_deep_reasoner_model: 'gpt-5.6-sol-high',
      architect_model: 'opus',
      fast_worker_backend_order: 'codex,claude',
      fast_worker_fallback: 'none',
    });
    const defaults = captureStdout(() => main({}, roots));
    assert.strictEqual(defaults.result, 0);
    assert.strictEqual(defaults.output, '');
  });

  rootsTest('config report is bounded JSON and reports invalid values without failing startup', (roots) => {
    const report = readReport(SOL_ENV, roots);
    assert.strictEqual(report.schema, 'dhpk.dispatch.config-report.v1');
    assert.strictEqual(report.status.catalog_support, 'NOT_RUN');
    assert.strictEqual(report.status.runtime, 'NOT_RUN');
    assert.strictEqual(report.host.status, 'unresolved');
    assert.strictEqual(report.host.id, null);
    assert.deepStrictEqual(report.covered_inputs.layers, ['environment']);
    assert.strictEqual(report.covered_inputs.project, false);
    assert.strictEqual(report.covered_inputs.global, false);
    assert.strictEqual(report.covered_inputs.environment, true);
    assert.strictEqual(report.covered_inputs.complete, false);
    assert.strictEqual(report.covered_inputs.scope, 'environment-only');
    assert.strictEqual(report.covered_inputs.unreadable, undefined);

    const invalid = captureStdout(() => main({ CLAUDE_PLUGIN_OPTION_WORKER_TARGET: 'bare-model' }, roots));
    assert.strictEqual(invalid.result, 0);
    const invalidReport = JSON.parse(invalid.output);
    assert.strictEqual(invalidReport.schema, 'dhpk.dispatch.config-report.v1');
    assert.ok(invalidReport.diagnostics.some((entry) => entry.field === 'worker_target'));
  });

  rootsTest('removed keys in project, global, and environment are BLOCKED in the report and never applied', (roots) => {
    writeProject(roots, { fast_worker_model: 'sonnet' });
    writePluginOptions(roots.globalSettingsPath, { codex_worker_model: 'gpt-6-luna' });
    const report = readReport({ CLAUDE_PLUGIN_OPTION_FAST_WORKER_BACKEND: 'codex' }, roots);
    assert.deepStrictEqual(
      report.diagnostics.map((entry) => [entry.status, entry.source, entry.replacement]).sort(),
      [
        ['BLOCKED', 'environment.fast_worker_backend', 'worker_target'],
        ['BLOCKED', 'global.codex_worker_model', 'worker_target'],
        ['BLOCKED', 'project.fast_worker_model', 'worker_target'],
      ],
    );
    assert.strictEqual(report.sources.worker_target, 'default');
    assert.strictEqual(report.targets.worker, null);
    assert.deepStrictEqual(report.legacy_sources, []);
    assert.strictEqual(report.roles.worker.configured_target, 'auto');
    assert.deepStrictEqual(report.covered_inputs.layers, ['project', 'global', 'environment']);
  });

  rootsTest('a canonical key keeps its source while a removed key in a lower layer is still BLOCKED', (roots) => {
    writeProject(roots, { worker_target: 'codex-cli/sol5.6:high' });
    writePluginOptions(roots.globalSettingsPath, { fast_worker_model: 'sonnet' });
    const report = readReport({ CLAUDE_PLUGIN_OPTION_FAST_WORKER_MODEL: 'sonnet' }, roots);
    assert.strictEqual(report.sources.worker_target, 'project.worker_target');
    assert.deepStrictEqual(report.targets.worker, { target_agent: 'codex-cli', model_id: 'sol5.6', effort: 'high' });
    assert.deepStrictEqual(report.diagnostics.map((entry) => entry.source).sort(), ['environment.fast_worker_model', 'global.fast_worker_model']);
  });

  rootsTest('environment removed keys are reported, and a project overlay is not relabeled as environment', (roots) => {
    const report = readReport({ CLAUDE_PLUGIN_OPTION_FAST_WORKER_MODEL: 'sonnet' }, roots);
    assert.deepStrictEqual(report.diagnostics.map((entry) => entry.source), ['environment.fast_worker_model']);

    writeProject(roots, { fast_worker_model: 'sonnet' });
    const overlaid = readReport({ CLAUDE_PLUGIN_OPTION_FAST_WORKER_MODEL: 'sonnet', DHPK_PROJECT_OPTION_FAST_WORKER_MODEL: 'sonnet' }, roots);
    assert.deepStrictEqual(overlaid.diagnostics.map((entry) => entry.source), ['project.fast_worker_model']);
  });

  rootsTest('an empty-valued removed key in project settings still triggers a report', (roots) => {
    writeProject(roots, { fast_worker_fallback: 'true' });
    const report = readReport({}, roots);
    assert.deepStrictEqual(report.diagnostics.map((entry) => entry.source), ['project.fast_worker_fallback']);
  });

  rootsTest('removed keys block only themselves; invalid canonical values still block their role', (roots) => {
    writeProject(roots, { worker_target: 'bare-model', reviewer_model: 'sonnet', codex_deep_reasoner_model: 'gpt-5.6-sol-high', architect_model: 'opus' });
    const report = readReport({}, roots);
    assert.ok(report.diagnostics.some((entry) => entry.field === 'worker_target' && entry.status === 'BLOCKED'));
    assert.strictEqual(report.roles.worker.configured_target, null);
    for (const key of ['reviewer_model', 'codex_deep_reasoner_model', 'architect_model']) {
      assert.ok(report.diagnostics.some((entry) => entry.field === key && entry.status === 'BLOCKED'), key);
    }
    assert.strictEqual(report.sources.reviewer_target, 'default');
    assert.strictEqual(report.roles.reviewer.configured_target, 'auto');
    assert.strictEqual(report.status.runtime, 'NOT_RUN');
    assert.strictEqual(report.host.status, 'unresolved');
  });

  test('a missing settings file is absent, and an unreadable higher layer is not a complete result', () => {
    const missing = isolatedRoots();
    try {
      writePluginOptions(missing.globalSettingsPath, { worker_target: 'codex-cli/sol5.6:high' });
      const absent = readReport({}, missing);
      assert.strictEqual(absent.sources.worker_target, 'global.worker_target');
      assert.strictEqual(absent.covered_inputs.project, false);
      assert.strictEqual(absent.covered_inputs.global, true);
      assert.strictEqual(absent.covered_inputs.complete, false);
      assert.strictEqual(absent.covered_inputs.unreadable, undefined);
      assert.notStrictEqual(absent.covered_inputs.scope, 'incomplete');
      assert.notStrictEqual(absent.covered_inputs.scope, 'environment-only');
    } finally {
      missing.cleanup();
    }

    const invalid = isolatedRoots();
    try {
      writeBrokenProject(invalid);
      writePluginOptions(invalid.globalSettingsPath, { worker_target: 'codex-cli/sol5.6:high' });
      const report = readReport({ CLAUDE_PLUGIN_OPTION_REVIEWER_TARGET: 'codex-cli/sol5.6:high' }, invalid);
      assert.strictEqual(report.sources.worker_target, 'global.worker_target');
      assert.strictEqual(report.sources.reviewer_target, 'environment.reviewer_target');
      assert.strictEqual(report.covered_inputs.project, false);
      assert.strictEqual(report.covered_inputs.complete, false);
      assert.strictEqual(report.covered_inputs.scope, 'incomplete');
      assert.deepStrictEqual(report.covered_inputs.unreadable, [{ layer: 'project', reason: 'invalid-json' }]);
    } finally {
      invalid.cleanup();
    }
  });

  const SUMMARY_PREFIX = '[session-start] dispatch config: ';

  function readSummary(environment, options) {
    const captured = captureStdout(() => main(environment, { ...options, format: 'summary' }));
    assert.strictEqual(captured.result, 0, captured.output);
    assert.ok(captured.output.endsWith('\n'), captured.output);
    const body = captured.output.slice(0, -1);
    assert.ok(!body.includes('\n'), body);
    return body;
  }

  rootsTest('summary format fits 300 chars with prefix for four long roles plus legacy keys', (roots) => {
    const long = 'x'.repeat(40);
    const body = readSummary({
      CLAUDE_PLUGIN_OPTION_PLANNER_TARGET: `claude-code/anthropic/planner-${long}:high`,
      CLAUDE_PLUGIN_OPTION_REASONER_TARGET: `codex-cli/openai/reasoner-${long}:xhigh`,
      CLAUDE_PLUGIN_OPTION_WORKER_TARGET: `agy/google/worker-${long}:medium`,
      CLAUDE_PLUGIN_OPTION_REVIEWER_TARGET: `codex-cli/openai/reviewer-${long}:high`,
      CLAUDE_PLUGIN_OPTION_FAST_WORKER_MODEL: 'sonnet',
      CLAUDE_PLUGIN_OPTION_FAST_WORKER_EFFORT: 'high',
      CLAUDE_PLUGIN_OPTION_DEEP_REASONER_MODEL: 'opus',
      CLAUDE_PLUGIN_OPTION_PLANNER_MODEL: 'opus',
      CLAUDE_PLUGIN_OPTION_REVIEWER_MODEL: 'opus',
      CLAUDE_PLUGIN_OPTION_ORCHESTRATION_DISPATCH: 'off',
      CLAUDE_PLUGIN_OPTION_FALLBACK_ALLOW: 'false',
    }, roots);
    assert.ok(`${SUMMARY_PREFIX}${body}`.length <= 300, `${SUMMARY_PREFIX}${body}`.length);
    assert.ok(!body.includes('; full:'), body);
    assert.ok(body.includes('dispatch=off'), body);
    assert.ok(body.includes('fallback=deny'), body);
    assert.ok(body.includes('worker='), body);
    assert.ok(body.includes('blocked='), body);
  });

  rootsTest('summary format with every removed key stays within 300 chars and the full file lists them all', (roots) => {
    const environment = {};
    for (const key of Object.keys(EXPECTED_REMOVED_KEYS)) environment[`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`] = 'x';
    const fullOut = path.join(roots.projectRoot, 'removed.json');
    const body = readSummary(environment, { ...roots, fullOut });
    assert.ok(`${SUMMARY_PREFIX}${body}`.length <= 300, `${SUMMARY_PREFIX}${body}`.length);
    assert.ok(body.includes(`blocked=${Object.keys(EXPECTED_REMOVED_KEYS).length}`), body);
    assert.ok(!body.includes('{'), body);
    const full = JSON.parse(fs.readFileSync(fullOut, 'utf8'));
    assert.deepStrictEqual(full.diagnostics.map((entry) => entry.key).sort(), Object.keys(EXPECTED_REMOVED_KEYS).sort());
  });

  rootsTest('summary format with a clean configuration has no blocked token', (roots) => {
    const body = readSummary(SOL_ENV, roots);
    assert.ok(!body.includes('blocked='), body);
  });

  rootsTest('summary format names a configured role with agent, model and effort', (roots) => {
    const body = readSummary(SOL_ENV, roots);
    assert.ok(body.startsWith('worker=codex-cli/sol5.6:high'), body);
    assert.ok(!body.includes('{'), body);
  });

  rootsTest('summary format lists a lone removed key by layer with its replacement', (roots) => {
    const envBody = readSummary({ CLAUDE_PLUGIN_OPTION_FAST_WORKER_EFFORT: 'high' }, roots);
    assert.ok(envBody.includes('blocked=environment.fast_worker_effort->worker_target'), envBody);
    assert.ok(!envBody.includes('legacy='), envBody);
    writeProject(roots, { fast_worker_effort: 'high' });
    const projectBody = readSummary({}, roots);
    assert.ok(projectBody.includes('blocked=project.fast_worker_effort->worker_target'), projectBody);
  });

  rootsTest('summary format marks an unreadable settings layer as incomplete scope', (roots) => {
    writeBrokenProject(roots);
    const body = readSummary({}, roots);
    assert.ok(body.includes('scope=incomplete(project:invalid-json)'), body);
  });

  rootsTest('summary format says defaults when forced with nothing non-default', (roots) => {
    const body = readSummary({ DHPK_DISPATCH_CONFIG_REPORT: '1' }, roots);
    assert.ok(body.startsWith('defaults'), body);
    const silent = captureStdout(() => main({}, { ...roots, format: 'summary' }));
    assert.strictEqual(silent.output, '');
  });

  test('summary format with fullOut writes the full JSON and names its relative path', () => {
    const roots = isolatedRoots();
    const cwd = process.cwd();
    try {
      const fullOut = path.join(cwd, 'tmp-dhpk-fullout-test', 'nested', 'dispatch-config.json');
      try {
        const body = readSummary(SOL_ENV, { ...roots, fullOut });
        assert.ok(body.endsWith(`; full: ${path.relative(cwd, fullOut)}`), body);
        const raw = fs.readFileSync(fullOut, 'utf8');
        assert.ok(raw.endsWith('\n'), 'trailing newline');
        assert.strictEqual(JSON.parse(raw).schema, 'dhpk.dispatch.config-report.v1');
      } finally {
        fs.rmSync(path.join(cwd, 'tmp-dhpk-fullout-test'), { recursive: true, force: true });
      }
    } finally {
      roots.cleanup();
    }
  });

  rootsTest('summary format with an absolute fullOut outside cwd shows the absolute path', (roots) => {
    const fullOut = path.join(roots.projectRoot, 'out', 'report.json');
    const body = readSummary(SOL_ENV, { ...roots, fullOut });
    assert.ok(path.relative(process.cwd(), fullOut).startsWith('..') || path.isAbsolute(path.relative(process.cwd(), fullOut)));
    assert.ok(body.endsWith(`; full: ${fullOut}`), body);
    assert.ok(fs.existsSync(fullOut));
  });

  rootsTest('summary format without fullOut carries no full-report hint', (roots) => {
    const body = readSummary(SOL_ENV, roots);
    assert.ok(!body.includes('full:'), body);
  });

  rootsTest('summary format omits the hint and still exits 0 when fullOut is unwritable', (roots) => {
    const blocker = path.join(roots.projectRoot, 'regular-file');
    fs.writeFileSync(blocker, 'x');
    const body = readSummary(SOL_ENV, { ...roots, fullOut: path.join(blocker, 'sub', 'report.json') });
    assert.ok(body.startsWith('worker=codex-cli/sol5.6:high'), body);
    assert.ok(!body.includes('full:'), body);
  });

  rootsTest('summary format keeps 300 chars with a long fullOut hint and drops the hint when it alone cannot fit', (roots) => {
    const long = 'x'.repeat(40);
    const env = {
      CLAUDE_PLUGIN_OPTION_PLANNER_TARGET: `claude-code/anthropic/planner-${long}:high`,
      CLAUDE_PLUGIN_OPTION_WORKER_TARGET: `agy/google/worker-${long}:medium`,
    };
    const fullOut = path.join(roots.projectRoot, 'a'.repeat(40), 'report.json');
    const body = readSummary(env, { ...roots, fullOut });
    assert.ok(`${SUMMARY_PREFIX}${body}`.length <= 300, `${SUMMARY_PREFIX}${body}`.length);
    assert.ok(body.endsWith(`; full: ${fullOut}`), body);
    const huge = path.join(roots.projectRoot, 'b'.repeat(400), 'report.json');
    const dropped = readSummary(env, { ...roots, fullOut: huge });
    assert.ok(`${SUMMARY_PREFIX}${dropped}`.length <= 300, `${SUMMARY_PREFIX}${dropped}`.length);
    assert.ok(!dropped.includes('full:'), dropped);
  });

  rootsTest('summary format with diagnostics prints full JSON and also writes fullOut', (roots) => {
    const fullOut = path.join(roots.projectRoot, 'diag.json');
    const captured = captureStdout(() => main({ CLAUDE_PLUGIN_OPTION_WORKER_TARGET: 'bare-model' }, { ...roots, format: 'summary', fullOut }));
    assert.strictEqual(JSON.parse(captured.output).schema, 'dhpk.dispatch.config-report.v1');
    assert.strictEqual(JSON.parse(fs.readFileSync(fullOut, 'utf8')).schema, 'dhpk.dispatch.config-report.v1');
  });

  rootsTest('summary format falls back to full JSON when diagnostics are present', (roots) => {
    const captured = captureStdout(() => main({ CLAUDE_PLUGIN_OPTION_WORKER_TARGET: 'bare-model' }, { ...roots, format: 'summary' }));
    const parsed = JSON.parse(captured.output);
    assert.strictEqual(parsed.schema, 'dhpk.dispatch.config-report.v1');
    assert.ok(parsed.diagnostics.length > 0);
  });

  rootsTest('default format keeps the full JSON report', (roots) => {
    const report = readReport(SOL_ENV, roots);
    assert.strictEqual(report.schema, 'dhpk.dispatch.config-report.v1');
  });
}

const PROMPT_EVIDENCE = { path: '/workspace/prompt', dev: 1, ino: 2, sha256: 'b'.repeat(64) };
const ALL_ROLES = ['planner', 'reasoner', 'worker', 'reviewer'];
const READ_ONLY = { role: 'reasoner', authority: 'read-only' };
const buildRequest = (defaults, overrides) => ({
  schema: SCHEMAS.REQUEST, role: 'worker', authority: 'workspace-write', task: { description_digest: 'a'.repeat(64) }, effort: 'high',
  parallelism: { dependencies: [], max_concurrency: 1 }, ...defaults, ...overrides,
});
const legacyOf = (hostProfile, overrides) => translateLegacyRequest({
  schema: 'dhpk.cli.request.v1', host_profile: hostProfile, task_id: 'legacy-task', attempt_id: 'legacy-attempt',
  task: { description_digest: 'a'.repeat(64) }, scope: { workdir: '/workspace', assigned_files: [], prompt_evidence: PROMPT_EVIDENCE }, ...overrides,
});

// Source suite: dispatch-contract.test.js
{
  const HOST_PROFILE = {
    schema: SCHEMAS.HOST_PROFILE, version: 'host-profile.test.v2', host: 'cursor', native_target_agent: 'cursor', native_provider: 'cursor',
    native_model: 'composer-2.5', native_transport: 'native-runtime', allowed_providers: ['cursor', 'anthropic', 'openai', 'google'],
    access: {
      cursor: { status: 'AVAILABLE', evidence: 'fixture native runtime' },
      anthropic: { status: 'NOT_RUN', evidence: 'fixture probe not run' },
      openai: { status: 'AVAILABLE', evidence: 'fixture bounded probe' },
      google: { status: 'UNAVAILABLE', evidence: 'fixture executable missing' },
    },
    quota_pools: { cursor: 'native', anthropic: 'claude', openai: 'codex', google: 'agy' },
    concurrency_limits: { native: 1, claude: 1, codex: 2, agy: 1 },
    observed_at: '2026-09-11T00:00:00.000Z',
  };
  const request = (overrides = {}) => buildRequest({
    host_profile: HOST_PROFILE, task_id: 'task-contract-1', attempt_id: 'attempt-contract-1', fallback: { allow: true, retry_budget: 1 },
    scope: { workdir: '/workspace/project', assigned_files: ['src/example.js'], prompt_evidence: { ...PROMPT_EVIDENCE, path: '/workspace/project/.dhpk/prompt.txt' } },
  }, overrides);
  const legacy = (overrides) => legacyOf(HOST_PROFILE, { scope: request().scope, ...overrides });
  const SOL_TARGET = { target_agent: 'codex-cli', provider: 'openai', model_id: 'gpt-5.6-sol', transport: 'local-cli' };
  const noLeak = (value, ...secrets) => secrets.forEach((secret) => assert.ok(!JSON.stringify(value).includes(secret)));

  test('canonical request keeps Host, Provider-scoped target, Role, Effort, and authority distinct', () => {
    const normalized = createDispatchRequest(request({ ...READ_ONLY, target: SOL_TARGET }));
    assert.strictEqual(normalized.schema, SCHEMAS.REQUEST);
    assert.strictEqual(normalized.host_profile.host, 'cursor');
    assert.strictEqual(normalized.role, 'reasoner');
    assert.strictEqual(normalized.authority, 'read-only');
    assert.deepStrictEqual(normalized.target, SOL_TARGET);
    assert.strictEqual(normalized.effort, 'high');
    assert.strictEqual(Object.isFrozen(normalized), true);
    assert.strictEqual(Object.isFrozen(normalized.host_profile), true);
  });

  test('canonical contract exposes bounded role, authority, effort, and transport vocabularies', () => {
    assert.throws(() => createDispatchRequest(request({ effort: 'warp' })), /effort/i);
  });

  test('canonical requests preserve CLI xhigh and ultra efforts without downgrading', () => {
    for (const effort of ['xhigh', 'ultra']) {
      const normalized = createDispatchRequest(request({ ...READ_ONLY, effort, target: { ...SOL_TARGET, model_id: 'gpt-6.1-sol' } }));
      assert.strictEqual(normalized.effort, effort);
      assert.strictEqual(normalized.authority, 'read-only');
    }
  });

  test('provider-bound role names are rejected at the canonical seam', () => {
    assert.throws(() => createDispatchRequest(request({ role: 'codex-reasoner', authority: 'read-only' })), /canonical Role|unknown role|role/i);
    assert.throws(() => createDispatchRequest(request({ role: 'agy-worker' })), /canonical Role|unknown role|role/i);
  });

  test('bare Model names cannot identify a canonical execution target', () => {
    assert.throws(() => createDispatchRequest(request({ target: { model: 'opus5', transport: 'local-cli' } })), /Provider|provider-scoped|target/i);
  });

  test('read-only Roles cannot be widened to workspace-write', () => {
    for (const role of ['planner', 'reasoner', 'reviewer']) {
      assert.throws(() => createDispatchRequest(request({ role, authority: 'workspace-write' })), /authority/i);
    }
  });

  test('raw prompt/output/secret fields do not enter the canonical request', () => {
    const normalized = createDispatchRequest(request({
      prompt: 'do not persist this prompt', output: 'do not persist this output', secret: 'do not persist this secret',
    }));
    noLeak(normalized, 'do not persist this prompt', 'do not persist this output', 'do not persist this secret');
  });

  test('versioned catalog and Host profiles keep Provider capability separate from Host access', () => {
    const catalogData = createProviderModelCatalog(catalog);
    const profileSet = createHostProfileSet(profiles);
    assert.strictEqual(catalogData.version, 'model-catalog.v2');
    assert.deepStrictEqual(Object.keys(catalogData.models).slice(0, 2), ['anthropic/opus5', 'anthropic/sonnet5']);
    assert.strictEqual(catalogData.models['openai/gpt-6-sol'].model_id, 'gpt-6-sol');
    assert.ok(catalogData.routes.some((route) => route.provider === 'openai' && route.model_id === 'gpt-6-sol'));
    assert.strictEqual(catalogData.models['openai/gpt-6.1-sol'].model_id, 'gpt-6.1-sol');
    assert.ok(catalogData.routes.some((route) => route.provider === 'openai' && route.model_id === 'gpt-6.1-sol'));
    assert.deepStrictEqual(profileSet.profiles.map((profile) => profile.host).sort(), ['agy', 'claude-code', 'codex-cli', 'cursor']);
    const cursor = profileSet.profiles.find((profile) => profile.host === 'cursor');
    assert.strictEqual(cursor.native_provider, 'cursor');
    assert.strictEqual(cursor.access.openai.status, 'NOT_RUN');
    assert.strictEqual(Object.isFrozen(catalogData.models['anthropic/opus5']), true);
  });

  test('capability statuses are explicit and static catalog data cannot become runtime proof', () => {
    assert.throws(() => createHostProfile({
      ...HOST_PROFILE,
      access: { ...HOST_PROFILE.access, openai: { status: 'MAYBE', evidence: 'unrecognized access status' } },
    }), /host_profile\.access\.openai\.status/);
  });

  test('v1 compatibility translation preserves canonical provider role without pinning Provider', () => {
    const translated = legacy({ requested_role: 'codex-worker', mode: 'workspace-write', model: 'gpt-5.6-luna', effort: 'high' });
    assert.strictEqual(translated.request.schema, SCHEMAS.REQUEST);
    assert.strictEqual(translated.request.role, 'worker');
    assert.strictEqual(translated.request.target, undefined);
    assert.strictEqual(translated.compatibility.requested_alias, 'codex-worker');
    assert.strictEqual(translated.compatibility.canonical_role, 'worker');
    assert.strictEqual(translated.compatibility.provider_constraint, null);
    assert.strictEqual(translated.compatibility.deprecated, true);
  });

  test('the retired codex-bridge legacy request is rejected for every mode', () => {
    for (const mode of [undefined, 'read-only', 'workspace-write']) {
      assert.throws(() => legacy({ schema: 'dhpk.cli.context.v1', requested_role: 'codex-bridge', mode }), /unknown legacy role/);
    }
  });

  test('legacy request rejects Object.prototype member names as unknown legacy roles', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      assert.throws(() => legacy({ requested_role: name, mode: 'read-only' }), new RegExp(`^TypeError: unknown legacy role: ${name}$`));
    }
  });

  test('v2 receipt identifies target and verification without raw prompt, output, or secret content', () => {
    const receipt = createDispatchReceipt({
      receipt_id: 'receipt-contract-1',
      request: createDispatchRequest(request({ ...READ_ONLY, target: SOL_TARGET })),
      target: { target_agent: 'codex-cli', provider: 'openai', model_id: 'gpt-5.6-sol', effort: 'high', route: 'headless-cli', transport: 'local-cli' },
      status: 'SUCCEEDED',
      verification: 'PASSED',
      catalog_version: 'model-catalog.v2',
      adapter_version: 'codex-adapter.v1',
      capability_evidence: { status: 'AVAILABLE', source: 'fixture' },
      prompt: 'raw prompt must not be persisted',
      output: 'raw output must not be persisted',
      secret: 'secret must not be persisted',
    });
    assert.strictEqual(receipt.schema, SCHEMAS.RECEIPT);
    assert.strictEqual(receipt.requested_role, 'reasoner');
    assert.strictEqual(receipt.resolved_target.identity, 'codex-cli/gpt-5.6-sol');
    assert.strictEqual(receipt.verification, 'PASSED');
    assert.strictEqual(receipt.host_profile_version, HOST_PROFILE.version);
    noLeak(receipt, 'raw prompt must not be persisted', 'raw output must not be persisted', 'secret must not be persisted');
  });

  test('receipt evidence rejects raw or provider-private fields', () => {
    const normalized = createDispatchRequest(request(READ_ONLY));
    const receipt = (id, extra) => () => createDispatchReceipt({ receipt_id: id, request: normalized, status: 'BLOCKED', ...extra });
    assert.throws(receipt('receipt-contract-2', { fallback_history: [{ provider: 'codex-cli', raw_output: 'must not cross receipt boundary' }] }),
      /fallback_history.*unsupported/i);
    assert.throws(receipt('receipt-contract-3', { capability_evidence: { secret: 'must not cross receipt boundary' } }), /capability_evidence.*unsupported/i);
  });

  test('legacy transport names translate to the canonical local-cli transport', () => {
    const translated = legacy({ schema: 'dhpk.cli.context.v1', requested_role: 'codex-worker', mode: 'workspace-write', backend: 'codex',
      model: 'gpt-5.6-luna', transport: 'codex-exec' });
    assert.strictEqual(translated.request.target.target_agent, 'codex-cli');
    assert.strictEqual(translated.request.target.provider, 'openai');
    assert.strictEqual(translated.request.target.transport, 'local-cli');
  });
}

// Source suite: dispatch-projection.test.js
{
  const { SURFACES, buildDispatchProjection, validateDispatchProjection, validateDispatchProjectionSet } = require('../scripts/lib/dispatch-projection');
  const build = (surface) => buildDispatchProjection({ surface, catalog, hostProfiles: profiles });

  test('projection carries one canonical dispatch contract for each configured surface', () => {
    const projection = build('cursor-plugin');
    assert.strictEqual(projection.contract.request, 'dhpk.dispatch.request.v2');
    assert.strictEqual(projection.surface, 'cursor-plugin');
    assert.strictEqual(projection.contract.receipt, 'dhpk.dispatch.receipt.v2');
    assert.deepStrictEqual(projection.contract.roles.map((entry) => entry.role), ALL_ROLES);
    assert.strictEqual(projection.hosts.find((entry) => entry.host === 'cursor').native_provider, 'cursor');
    assert.deepStrictEqual(validateDispatchProjection(projection), { ok: true, errors: [] });
  });

  test('projection parity keeps the same dispatch contract across every configured surface', () => {
    const expectedSurfaces = ['agent-plugin', 'agy-plugin', 'claude-core', 'codex-native', 'codex-sync', 'cursor-plugin'];
    const result = validateDispatchProjectionSet(expectedSurfaces.map(build));
    assert.strictEqual(result.ok, true, result.errors.join('; '));
    assert.deepStrictEqual(result.surfaces, [...expectedSurfaces].sort());
    assert.throws(() => build('not-configured'), /unsupported dispatch projection surface/);
  });

  test('projection parity rejects contract drift on one surface', () => {
    const projections = SURFACES.map(build);
    projections[0].contract.roles[0].authority = 'workspace-write';
    const result = validateDispatchProjectionSet(projections);
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((error) => /contract drift/i.test(error)));
  });

  test('projection validator rejects Provider-bound role definitions', () => {
    const altered = JSON.parse(JSON.stringify(build('agent-plugin')));
    altered.contract.roles[0].role = 'codex-reasoner';
    assert.strictEqual(validateDispatchProjection(altered).ok, false);
  });
}

// Source suite: issue-534-p1-dispatch-contract.test.js
{
  const timestamp = '2026-09-16T00:00:00.000Z';
  const pricing = { unit: '1M tokens', input: 'unknown', output: 'unknown', currency: 'USD', source_url: 'not-published', observed_at: timestamp };
  const model = (provider, model_id, display_name) => [`${provider}/${model_id}`, { provider, model_id, display_name, pricing }];
  const route = (host, target_agent, provider, model_id, invocation_aliases, native, roles, efforts, authorities, effort_binding, parameter_mapping, source) => ({
    host, target_agent, provider, model_id, invocation_aliases, route: native ? 'native' : 'headless-cli', transport: native ? 'native-runtime' : 'local-cli',
    roles, efforts, authorities, effort_binding, parameter_mapping, source, observed_at: timestamp,
  });
  const BOTH = ['read-only', 'workspace-write'];
  const WRITE = ['workspace-write'];

  const fixtureCatalog = {
    schema: 'dhpk.model.catalog.v2',
    version: 'model-catalog.v2',
    observed_at: timestamp,
    models: Object.fromEntries([
      model('anthropic', 'sonnet-5', 'Claude Sonnet 5'),
      model('openai', 'gpt-5.6-luna', 'GPT-5.6 Luna'),
      model('google', 'gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'),
      model('xai', 'cursor-grok-4.6-high', 'Grok 4.6 (High)'),
    ]),
    routes: [
      route('claude-code', 'claude-code', 'anthropic', 'sonnet-5', ['claude', 'claude-code'], true, ALL_ROLES, ['low', 'medium', 'high', 'max'], BOTH,
        'parameter', { model: 'model_id', effort: '--effort' }, 'claude --help'),
      route('cursor', 'codex-cli', 'openai', 'gpt-5.6-luna', ['codex'], false, ['worker'], ['high'], WRITE, 'parameter',
        { model: '-m', effort: 'model_reasoning_effort' }, 'codex --help'),
      route('agy', 'agy', 'google', 'gemini-3.8-flash-high', ['agy'], true, ['worker'], ['high'], WRITE, 'embedded', { model: 'model_id' }, 'agy models'),
      route('cursor', 'cursor', 'xai', 'cursor-grok-4.6-high', ['cursor'], true, ALL_ROLES, ['high'], BOTH, 'embedded', { model: 'model_id' }, 'cursor-agent models'),
    ],
  };

  const profile = {
    schema: 'dhpk.host.profile.v1', version: 'cursor.v2', host: 'cursor',
    native_provider: 'xai', native_model: 'cursor-grok-4.6-high', native_transport: 'native-runtime',
    allowed_providers: ['xai', 'anthropic', 'openai', 'google'],
    access: {
      xai: { status: 'AVAILABLE', evidence: 'cursor native runtime fixture' },
      anthropic: { status: 'NOT_RUN', evidence: 'bounded probe not run' },
      openai: { status: 'NOT_RUN', evidence: 'bounded probe not run' },
      google: { status: 'NOT_RUN', evidence: 'bounded probe not run' },
    },
    quota_pools: { xai: 'cursor', anthropic: 'anthropic', openai: 'openai', google: 'google' },
    concurrency_limits: { cursor: 1, anthropic: 1, openai: 1, google: 1 }, observed_at: timestamp,
  };

  const request = (overrides = {}) => buildRequest({
    host_profile: profile, task_id: 'route-boundary-task', attempt_id: 'route-boundary-attempt', fallback: { allow: false, retry_budget: 0 },
    scope: { workdir: '/workspace', assigned_files: [], prompt_evidence: PROMPT_EVIDENCE },
  }, overrides);

  test('v2 catalog is a flat Host/Target-Agent/Provider/Model/Route matrix', () => {
    const normalized = createProviderModelCatalog(fixtureCatalog);
    assert.strictEqual(normalized.schema, SCHEMAS.CATALOG);
    assert.strictEqual(normalized.schema, 'dhpk.model.catalog.v2');
    assert.ok(normalized.models['anthropic/sonnet-5']);
    assert.strictEqual(normalized.routes.length, 4);
    assert.strictEqual(normalized.routes[0].target_agent, 'claude-code');
    assert.strictEqual(normalized.routes[0].provider, 'anthropic');
    assert.strictEqual(normalized.routes[0].model_id, 'sonnet-5');
    assert.strictEqual(normalized.routes[0].route, 'native');
    assert.strictEqual(normalized.routes[2].effort_binding, 'embedded');
    assert.ok(!normalized.routes.some((row) => row.provider === 'cursor-native'));
    assert.ok(!Object.keys(normalized.models).some((id) => id.endsWith('/cursor-default')));

    const missingModelRoute = { ...fixtureCatalog.routes[0], model_id: 'unlisted-model', invocation_aliases: [] };
    assert.throws(() => createProviderModelCatalog({ ...fixtureCatalog, routes: [...fixtureCatalog.routes, missingModelRoute] }), /references missing model/i);
  });

  test('canonical requests reject caller-selected routes', () => {
    assert.throws(() => createDispatchRequest(request({
      target: { target_agent: 'codex-cli', provider: 'openai', model_id: 'gpt-5.6-luna', route: 'headless-cli', transport: 'local-cli' },
    })), /target\.route.*catalog.*request boundary/i);
  });

  test('v2 catalog rejects duplicate route identity and placeholder Provider rows', () => {
    const [first] = fixtureCatalog.routes;
    assert.throws(() => createProviderModelCatalog({ ...fixtureCatalog, routes: [...fixtureCatalog.routes, first] }), /duplicate.*route|identity/i);
    assert.throws(() => createProviderModelCatalog({ ...fixtureCatalog, routes: [{ ...first, provider: 'cursor-native' }] }), /Provider|vendor|unsupported/i);
  });

  test('Host Profiles expose defaults separately from static catalog support', () => {
    const grok = { target_agent: 'cursor', provider: 'xai', model_id: 'cursor-grok-4.6-high', effort: 'high' };
    const normalized = createHostProfile({
      ...profile,
      role_defaults: Object.fromEntries(ALL_ROLES.map((role) => [role, grok])),
      role_fallbacks: { planner: [], reasoner: [], worker: [], reviewer: [] },
    });
    assert.strictEqual(normalized.role_defaults.worker.model_id, 'cursor-grok-4.6-high');
    assert.strictEqual(normalized.role_defaults.worker.route, 'native');
    assert.deepStrictEqual(normalized.role_fallbacks.worker, []);
    assert.strictEqual(normalized.access.openai.status, 'NOT_RUN');
    assert.ok(createProviderModelCatalog(fixtureCatalog).routes.some((row) => row.host === 'cursor' && row.provider === 'openai'));
    assert.throws(() => createHostProfile({
      ...profile,
      role_defaults: { worker: { target_agent: 'codex-cli', provider: 'openai', model_id: 'gpt-5.6-luna', effort: 'high', route: 'headless-cli', transport: 'local-cli' } },
    }), /role_defaults\.worker\.route must be native/);
  });

  test('legacy Role aliases carry only canonical Role and authority', () => {
    const translated = legacyOf(profile, { requested_role: 'codex-worker', mode: 'workspace-write', model: 'gpt-5.6-luna', effort: 'high' });
    assert.strictEqual(translated.compatibility.provider_constraint, null);
    assert.strictEqual(translated.request.target, undefined);
    assert.match(translated.compatibility.diagnostic, /explicit target/i);
  });
}

// Source suite: issue-534-p1-failure-matrix.test.js
{
  const { createAdapterRegistry } = require('../scripts/lib/provider-adapter');
  const LUNA_TARGET = nativeTarget('codex-cli', 'openai', 'gpt-5.6-luna-high');
  const matrixRequest = (overrides = {}) => request(cursorProfile, {
    ...WORKER, task_id: 'matrix-task', attempt_id: 'matrix-attempt',
    scope: { workdir: '/workspace', assigned_files: ['src/matrix.js'], prompt_evidence: PROMPT_EVIDENCE }, ...overrides,
  });
  const unsupportedEffortCatalog = {
    ...catalog,
    models: { ...catalog.models, 'xai/no-effort-model': { ...catalog.models['xai/cursor-grok-4.6-high'], model_id: 'no-effort-model', display_name: 'No Effort Model' } },
    routes: [...catalog.routes, {
      host: 'cursor', target_agent: 'cursor', provider: 'xai', model_id: 'no-effort-model', invocation_aliases: ['no-effort'], route: 'native',
      transport: 'native-runtime', roles: ['worker'], efforts: [], authorities: ['workspace-write'], effort_binding: 'unsupported',
      parameter_mapping: {}, source: 'fixture unsupported effort route', observed_at: catalog.observed_at,
    }],
  };

  test('cold start remains NOT_RUN and never probes or substitutes a target', () => {
    const result = resolveTarget(matrixRequest({ target: LUNA_TARGET }), { catalog });
    assert.strictEqual(result.status, 'NOT_RUN');
    assert.strictEqual(result.probe_performed, false);
    assert.strictEqual(result.fallback_eligible, false);
  });

  test('denied Provider and unsupported Effort fail closed without downgrade', () => {
    const deniedProfile = hostNativeOnly(cursorProfile, {
      allowed_providers: ['cursor'], access: { cursor: avail('native fixture') }, quota_pools: { cursor: 'native' }, concurrency_limits: { native: 1 },
    });
    const denied = resolveTarget(matrixRequest({ host_profile: deniedProfile, target: LUNA_TARGET }), { catalog });
    assert.strictEqual(denied.status, 'BLOCKED');

    const unsupported = resolveTarget(matrixRequest({ host_profile: withAccess(cursorProfile, { google: avail('agy fixture') }), target: AGY_TARGET, effort: 'max' }), { catalog });
    assert.strictEqual(unsupported.status, 'UNAVAILABLE');
    assert.match(unsupported.reason, /Effort/i);
  });

  test('unsupported effort binding blocks an explicit effort instead of reporting unavailable', () => {
    const result = resolveTarget(matrixRequest({
      host_profile: withAccess(cursorProfile, { xai: avail('fixture route') }),
      target: { target_agent: 'cursor', provider: 'xai', model_id: 'no-effort-model' },
      effort: 'high',
    }), { catalog: unsupportedEffortCatalog });
    assert.strictEqual(result.status, 'BLOCKED');
    assert.match(result.reason, /cannot express Effort high/i);
    assert.strictEqual(result.fallback_eligible, false);
  });

  test('unavailable runtime consumes one retry and only then selects the declared fallback', () => {
    const unavailable = resolveTarget(matrixRequest({
      host_profile: withAccess(cursorProfile, { openai: { status: 'UNAVAILABLE', evidence: 'missing codex executable' }, cursor: avail('native fixture') }),
      target: LUNA_TARGET,
    }), { catalog });
    assert.strictEqual(unavailable.status, 'UNAVAILABLE');
    const fallback = decide({ request: unavailable.request, resolution: unavailable, failureClass: CLI_UNAVAILABLE });
    assert.strictEqual(fallback.status, 'FALLBACK');
    assert.strictEqual(fallback.retry_budget_remaining, 0);
    assert.strictEqual(fallback.target.identity, 'cursor/composer-2.5');
  });

  test('partial writes, missing tools, and timeout stay on their safety paths', () => {
    const reconciliation = decide({
      request: matrixRequest(),
      resolution: { status: 'UNAVAILABLE', reason: 'writer started', target: LUNA_TARGET },
      failureClass: CLI_UNAVAILABLE,
      sideEffects: 'observed',
    });
    assert.strictEqual(reconciliation.status, 'RECONCILIATION_REQUIRED');

    const blocked = createAdapterRegistry().get('openai').execute({ ...LUNA_TARGET, effort: 'high' }, createDispatchRequest(matrixRequest()));
    assert.strictEqual(blocked.status, 'BLOCKED');
    assert.strictEqual(blocked.failure_class, 'ADAPTER_NOT_CONFIGURED');
  });
}

// Source suite: gen-dispatch-projection.test.js
{
  const fs = require('node:fs');
  const crypto = require('node:crypto');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');

  const ROOT = path.join(__dirname, '..');
  const CLI = path.join(ROOT, 'scripts', 'ci', 'gen-dispatch-projection.js');
  const runCli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' });
  const fingerprintOf = ({ fingerprint, ...shape }) => crypto.createHash('sha256').update(JSON.stringify(shape)).digest('hex');
  const withTempDir = (prefix, body) => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    try { body(directory); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  };
  const nativeModelOf = (projection, host) => projection.hosts.find((entry) => entry.host === host).native_model;

  test('dispatch projection generator emits the canonical contract and the AGY native model', () => withTempDir('dhpk-dispatch-projection-parity-', (directory) => {
    const output = path.join(directory, 'agy-plugin.json');
    const result = runCli('--surface', 'agy-plugin');
    assert.strictEqual(result.status, 0, result.stderr);
    const projection = JSON.parse(result.stdout);
    const written = runCli('--surface', 'agy-plugin', '--out', output);
    assert.strictEqual(written.status, 0, written.stderr);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(output, 'utf8')), projection, 'stdout and --out must publish the same projection');
    assert.strictEqual(projection.fingerprint, fingerprintOf(projection), 'fingerprint must bind the projection payload');
    assert.strictEqual(projection.schema, 'dhpk.dispatch.projection.v1');
    assert.strictEqual(projection.contract.request, 'dhpk.dispatch.request.v2');
    assert.strictEqual(nativeModelOf(projection, 'agy'), 'gemini-4-neon-high');
  }));

  test('dispatch projection generator writes a validated bounded artifact', () => withTempDir('dhpk-dispatch-projection-', (directory) => {
    const output = path.join(directory, 'projection.json');
    const result = runCli('--surface', 'cursor-plugin', '--out', output);
    assert.strictEqual(result.status, 0, result.stderr);
    const projection = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.match(projection.fingerprint, /^[0-9a-f]{64}$/);
    assert.strictEqual(projection.fingerprint, fingerprintOf(projection), 'fingerprint must bind the cursor projection payload');
    assert.deepStrictEqual(projection.contract.roles.map((entry) => entry.role), ALL_ROLES);
  }));

  test('dispatch projection generator can validate every configured surface together', () => {
    const result = runCli('--all');
    assert.strictEqual(result.status, 0, result.stderr);
    const document = JSON.parse(result.stdout);
    assert.strictEqual(document.schema, 'dhpk.dispatch.projections.v1');
    const expectedSurfaces = ['claude-core', 'agent-plugin', 'cursor-plugin', 'codex-native', 'codex-sync', 'agy-plugin'];
    const actualSurfaces = document.projections.map((entry) => entry.surface);
    assert.deepStrictEqual(actualSurfaces, expectedSurfaces);
    assert.strictEqual(new Set(actualSurfaces).size, 6);
    assert.strictEqual(nativeModelOf(document.projections.find((entry) => entry.surface === 'agy-plugin'), 'agy'), 'gemini-4-neon-high');
  });
}

test('recovery candidates retain binding, authority, scope and strict target independently of the public Host policy', () => {
  const { normalized, repair } = repairContext({
    execution_binding: { session_id: 'recovery-session', binding_id: 'recovery-binding' },
    scope: { workdir: '/workspace/project', assigned_files: ['src/receipt.js'], prompt_evidence: { ...PROMPT_EVIDENCE, path: '/workspace/project/prompt.txt' } },
  });
  for (const changes of [
    { target: { ...normalized.target, model_id: 'gpt-6.1-sol' } },
    { effort: 'high' },
    { execution_binding: { session_id: 'foreign-session', binding_id: 'foreign-binding' } },
    { authority: 'read-only' },
    { scope: { ...normalized.scope, assigned_files: ['src/receipt.js', 'outside.js'] } },
    { host_profile: { ...normalized.host_profile, native_model: 'gpt-6-sol' } },
  ]) {
    const result = repair({ ...normalized, ...changes });
    assert.strictEqual(result.status, 'BLOCKED');
    assert.strictEqual(result.retry_budget_remaining, 1);
  }
});

const t7NativeEvidence = (overrides = {}) => ({
  kind: 'host-executable-capability', state: 'EXPOSED', status: 'AVAILABLE', source: 'host-tool', observed_at: '2026-10-08T00:00:00Z',
  session_id: 't7-session', binding_id: 't7-binding', host: 'codex-cli', provider: 'openai', target_agent: 'codex-cli', model_id: null, role: 'reasoner',
  authority: 'read-only', effort: null, effort_binding: 'unsupported', route: 'native', transport: 'native-runtime', ...overrides,
});
const t7Resolve = (target, evidence, profile = codexProfile) => resolve(profile, {
  target, effort: undefined, execution_binding: { session_id: 't7-session', binding_id: 't7-binding' }, capability_evidence: t7NativeEvidence(evidence),
});
const CODEX_NULL_TARGET = { target_agent: 'codex-cli', provider: 'openai', model_id: null };

test('T7 canonical executable evidence cannot override explicit Host refusal', () => {
  const refused = withAccess(codexProfile, { openai: { status: 'BLOCKED', evidence: 'refused' } });
  assert.strictEqual(t7Resolve({ target_agent: 'codex-cli', provider: 'openai' }, {}, refused).status, 'BLOCKED');
});

test('T7 native null and exposed selector preserve unknown observations through adapters', () => {
  const { createExecutionAdapter } = require('../scripts/lib/provider-adapter');
  for (const model of [null, 'host-default-alias']) {
    const resolved = t7Resolve({ ...CODEX_NULL_TARGET, model_id: model }, { model_id: model });
    assert.strictEqual(resolved.status, 'RESOLVED');
    assert.strictEqual(resolved.target.model_id, model);
    assert.strictEqual(resolved.target.native, true);
    assert.strictEqual(resolved.target.identity, model === null ? null : `codex-cli/${model}`);
    assert.strictEqual(resolved.capability.observed_model, null);
    assert.strictEqual(resolved.capability.observed_effort, null);
    const normalized = createExecutionTarget({ ...resolved.target, allow_unknown_model: true, allow_unknown_effort: true });
    assert.strictEqual(normalized.model_id, model);
    const adapter = createExecutionAdapter({ provider: 'openai', execute: () => ({ status: 'SUCCEEDED', verification: 'PASSED' }) });
    assert.strictEqual(adapter.execute(resolved.target, resolved.request).receipt.resolved_target.model_id, model);
  }
  assert.strictEqual(createExecutionTarget({ target_agent: 'codex-cli', provider: 'openai', effort: 'high', transport: 'local-cli' }).model_id, 'unknown');
  assert.throws(() => createExecutionTarget({ ...CODEX_NULL_TARGET, effort: 'high', transport: 'local-cli', allow_unknown_model: true }));
});

test('T7 explicit nullable foreign and transport-conflicting targets stay blocked', () => {
  for (const target of [{ ...CODEX_NULL_TARGET, transport: 'local-cli' }, { target_agent: 'claude-code', provider: 'anthropic', model_id: null }]) {
    const result = t7Resolve(target, { target_agent: target.target_agent, provider: target.provider, model_id: 'concrete-host-selector' });
    assert.strictEqual(result.status, 'BLOCKED');
  }
});

test('T7 observed invocation availability keeps selector distinct from explicit observed identity', () => {
  for (const observed of [false, true]) {
    const result = t7Resolve({ ...CODEX_NULL_TARGET, model_id: 'dynamic-alias' }, {
      state: 'OBSERVED_AVAILABLE', model_id: 'dynamic-alias', ...(observed ? { observed_model: 'actual-host-model', observed_effort: 'high' } : {}),
    });
    assert.strictEqual(result.status, 'RESOLVED');
    assert.strictEqual(result.target.model_id, 'dynamic-alias');
    assert.strictEqual(result.capability.observed_model, observed ? 'actual-host-model' : null);
    assert.strictEqual(result.capability.observed_effort, observed ? 'high' : null);
  }
});

test('T7 explicit null Model cannot fall back to a static default without current bound capability', () => {
  assert.strictEqual(resolve(codexProfile, { target: CODEX_NULL_TARGET }).status, 'BLOCKED');
});

// Source suite: role-default-resolution-contract (tasks 5.3, 5.3a, 5.4, 5.5)
{
  const fs = require('node:fs');
  const path = require('node:path');
  const ROOT = path.join(__dirname, '..');
  const CLI_ROLE_AGENTS = ['codex-worker', 'cli-reasoner', 'cli-reviewer', 'codex-reasoner', 'codex-reviewer', 'agy-worker'];
  const RETIRED = [['codex-fast-worker', 'codex-worker'], ['codex-deep-reasoner', 'codex-reasoner'], ['agy-fast-worker', 'agy-worker']];

  test('CLI Role Agents are absent from ROLE_ALIASES and the catalog role_aliases', () => {
    for (const name of CLI_ROLE_AGENTS) {
      assert.ok(!Object.prototype.hasOwnProperty.call(contract.ROLE_ALIASES, name), `ROLE_ALIASES.${name}`);
      assert.ok(!Object.prototype.hasOwnProperty.call(catalog.role_aliases, name), `catalog.role_aliases.${name}`);
    }
  });

  test('LEGACY_ROLE_ALIASES is removed from the contract', () => {
    assert.strictEqual(contract.LEGACY_ROLE_ALIASES, undefined);
    assert.ok(!fs.readFileSync(path.join(ROOT, 'scripts/lib/dispatch-contract.js'), 'utf8').includes('LEGACY_ROLE_ALIASES'));
  });

  test('CLI Role Agent names still translate through a legacy request with canonical Role and authority only', () => {
    for (const [name, role, authority] of [['codex-worker', 'worker', 'workspace-write'], ['codex-reasoner', 'reasoner', 'read-only'], ['agy-worker', 'worker', 'workspace-write']]) {
      const translated = legacyOf(codexProfile, { requested_role: name, mode: authority, effort: 'high', scope: request(codexProfile).scope });
      assert.strictEqual(translated.request.role, role, name);
      assert.strictEqual(translated.compatibility.canonical_role, role, name);
      assert.strictEqual(translated.compatibility.provider_constraint, null, name);
    }
  });

  test('retired role names stay BLOCKED with the successor at the catalog and legacy request paths', () => {
    for (const [retired, successor] of RETIRED) {
      assert.deepStrictEqual(contract.RETIRED_ROLES[retired], successor);
      assert.throws(() => contract.translateLegacyRequest({ schema: 'dhpk.cli.request.v1', requested_role: retired }),
        new RegExp(`retired role ${retired}.*use ${successor}.*0\\.66\\.1`));
      assert.throws(() => contract.createProviderModelCatalog({ ...catalog, role_aliases: { [retired]: { role: 'worker', authority: 'workspace-write' } } }),
        new RegExp(`retired role ${retired}.*use ${successor}.*0\\.66\\.1`));
    }
  });

  test('retired role names are BLOCKED by the CLI role resolver and the selector', () => {
    const { resolveRole } = require('../scripts/cli-dispatch/dispatch-runtime/cli-role-resolver');
    const selector = require('../scripts/fast-worker-selector');
    for (const [retired, successor] of RETIRED) {
      const resolved = resolveRole({ requestedRole: retired, mode: retired.startsWith('codex-deep') ? 'read-only' : 'workspace-write' });
      assert.strictEqual(resolved.status, 'BLOCKED');
      assert.ok(resolved.reason.includes(successor));
      for (const result of [selector.select({ backend: retired }), selector.run(['--backend', retired], {})]) {
        assert.strictEqual(result.status, 'BLOCKED', retired);
        assert.ok(result.reason.includes(successor), result.reason);
        assert.ok(result.reason.includes('0.66.1'), result.reason);
      }
    }
  });

  test('the two alias tables are exported frozen from the contract with the specified entries', () => {
    assert.ok(Object.isFrozen(contract.TARGET_AGENT_ALIASES));
    assert.deepStrictEqual({ ...contract.TARGET_AGENT_ALIASES }, {
      claude: 'claude-code', 'claude-code': 'claude-code', codex: 'codex-cli', 'codex-cli': 'codex-cli', agy: 'agy', cursor: 'cursor', grok: 'cursor',
    });
    assert.ok(Object.isFrozen(contract.AGENT_PROVIDER));
    assert.deepStrictEqual({ ...contract.AGENT_PROVIDER }, { 'claude-code': 'anthropic', 'codex-cli': 'openai', agy: 'google', cursor: 'cursor' });
  });

  test('no module defines its own alias, vendor, or role-alias table', () => {
    const forbidden = ['PROVIDER_ALIASES', 'ADAPTER_PROVIDER_ALIASES', 'AGENT_PROVIDERS', 'LEGACY_VENDOR_MAP', 'TARGET_AGENT_PROVIDERS', 'LEGACY_ROLE_ALIASES'];
    const literals = [/'claude-code'\s*:\s*'anthropic'/, /'codex-cli'\s*:\s*'openai'/, /\bagy\s*:\s*'google'/, /\bcodex\s*:\s*'codex-cli'/, /\bclaude\s*:\s*'claude-code'/];
    const files = ['scripts/lib/dispatch-engine.js', 'scripts/lib/provider-adapter.js', 'scripts/lib/dispatch-config.js',
      'scripts/cli-dispatch/dispatch-runtime/cli-role-resolver.js', 'scripts/fast-worker-selector.js',
      'scripts/lib/cli-registry.js', 'manifests/cli-registry.json'];
    for (const file of files) {
      const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
      for (const name of forbidden) assert.ok(!source.includes(name), `${file} defines ${name}`);
      for (const pattern of literals) assert.ok(!pattern.test(source), `${file} repeats the alias/vendor table ${pattern}`);
    }
    const contractSource = fs.readFileSync(path.join(ROOT, 'scripts/lib/dispatch-contract.js'), 'utf8');
    for (const name of forbidden) assert.ok(!contractSource.includes(name), `dispatch-contract.js defines ${name}`);
    assert.strictEqual((contractSource.match(/'codex-cli'\s*:\s*'openai'/g) || []).length, 1, 'one vendor table in the contract');
  });

  const pin = (target_agent, provider, model_id, effort) => ({ target_agent, provider, model_id, effort });
  const COMPOSER_PIN = pin('cursor', 'cursor', 'composer-2.5', 'medium');
  const AGY_OPUS_PIN = pin('agy', 'anthropic', 'claude-opus-5-5-high', 'high');
  const ROLE_DEFAULT_PINS = {
    cursor: { planner: COMPOSER_PIN, reasoner: COMPOSER_PIN, worker: COMPOSER_PIN, reviewer: COMPOSER_PIN },
    agy: { planner: pin('agy', 'google', 'gemini-4-neon-high', 'high'), reasoner: AGY_OPUS_PIN, worker: pin('agy', 'google', 'gemini-4-neon-high', 'high'), reviewer: AGY_OPUS_PIN },
  };

  // A mixed default names its target but stays NOT_RUN until session-bound capability evidence exists.
  const ROLE_DEFAULT_STATUS = {
    cursor: { planner: 'RESOLVED', reasoner: 'RESOLVED', worker: 'RESOLVED', reviewer: 'RESOLVED' },
    agy: { planner: 'RESOLVED', reasoner: 'NOT_RUN', worker: 'RESOLVED', reviewer: 'NOT_RUN' },
  };

  const pinOf = ({ target_agent, provider, model_id, effort }) => ({ target_agent, provider, model_id, effort });

  test('cursor and agy mixed Role Defaults are pinned in the Host profiles', () => {
    for (const [host, roles] of Object.entries(ROLE_DEFAULT_PINS)) {
      for (const role of Object.keys(roles)) {
        const actual = hostOf(host).role_defaults[role];
        assert.deepStrictEqual(pinOf(actual), roles[role], `${host}.${role}`);
        assert.strictEqual(actual.route, 'native', `${host}.${role}.route`);
        assert.strictEqual(actual.transport, 'native-runtime', `${host}.${role}.transport`);
      }
    }
  });

  test('cursor and agy resolve their pinned Role Default per Role without an explicit target', () => {
    for (const [host, roles] of Object.entries(ROLE_DEFAULT_PINS)) {
      for (const [role, expected] of Object.entries(roles)) {
        const result = resolve(hostOf(host), { role, authority: role === 'worker' ? 'workspace-write' : 'read-only', effort: expected.effort });
        assert.strictEqual(result.status, ROLE_DEFAULT_STATUS[host][role], `${host}.${role}: ${result.reason}`);
        assert.deepStrictEqual(pinOf(result.target), expected, `${host}.${role}`);
      }
    }
  });
}

// Codex deadline on the dispatch path (#2581). Layers are listed lowest first,
// as the launcher receives them: global before project.
{
  const { buildContext } = require('../scripts/cli-dispatch/dispatch-runtime/build-cli-dispatch-context');

  const SHARED = 'codex_timeout_secs';
  const CODEX_ROLES = [
    ['codex-worker', 'workspace-write', 'codex_worker_timeout_secs'],
    ['codex-reasoner', 'read-only', 'codex_reasoner_timeout_secs'],
    ['codex-reviewer', 'read-only', 'codex_reviewer_timeout_secs'],
    ['cli-reasoner', 'read-only', 'codex_reasoner_timeout_secs'],
    ['cli-reviewer', 'read-only', 'codex_reviewer_timeout_secs'],
    ['worker', 'workspace-write', 'codex_worker_timeout_secs'],
    ['cli-worker', 'workspace-write', 'codex_worker_timeout_secs'],
  ];

  const dispatch = (config, { role = 'codex-worker', mode = 'workspace-write', provider = 'codex', writeFile } = {}) => buildContext({
    dispatching_agent: 'claude',
    execution_provider: provider,
    requested_role: role,
    mode,
    config,
    workdir: '/trusted/workspace',
    prompt_file: '/trusted/workspace/prompt.txt',
    artifact_root: '/trusted/workspace/.dhpk',
    receipt_path: '/trusted/workspace/.dhpk/receipt.json',
    context_path: '/trusted/workspace/.dhpk/context.json',
    assigned_files: ['src/worker.js'],
    report_only: true,
    task_id: 'task-123',
    attempt_id: 'attempt-1',
    runtime_path: '/usr/bin',
    prompt_evidence: { path: '/trusted/workspace/prompt.txt', dev: 1, ino: 2, sha256: 'a'.repeat(64) },
  }, { writeFile });

  const deadline = (layers, options) => {
    const result = dispatch(layers, options);
    assert.strictEqual(result.status, 'READY', result.reason);
    return [result.context.timeout_secs, result.legacyReport.timeout_source];
  };

  test('a Codex role takes the deadline from the shared key alone', () => {
    for (const [role, mode] of CODEX_ROLES) {
      const result = dispatch({ [SHARED]: '900' }, { role, mode });
      assert.strictEqual(result.status, 'READY', `${role}: ${result.reason}`);
      assert.strictEqual(result.context.timeout_secs, 900, role);
      assert.strictEqual(result.legacyReport.timeout_source, SHARED, role);
    }
  });

  test('the deadline precedence is layer first, then role-specific over shared, then the default', () => {
    for (const [role, mode, roleKey] of CODEX_ROLES) {
      const global = { [roleKey]: '30', [SHARED]: '40' };
      const options = { role, mode };
      assert.deepStrictEqual(deadline([global, { [roleKey]: '10', [SHARED]: '20' }], options), [10, roleKey], `${role}: project role`);
      assert.deepStrictEqual(deadline([global, { [SHARED]: '20' }], options), [20, SHARED], `${role}: project shared`);
      assert.deepStrictEqual(deadline([global, {}], options), [30, roleKey], `${role}: global role`);
      assert.deepStrictEqual(deadline([{ [SHARED]: '40' }, {}], options), [40, SHARED], `${role}: global shared`);
      assert.deepStrictEqual(deadline([{ [SHARED]: '40' }, { [roleKey]: 10 }], options), [10, roleKey], `${role}: project role over global shared`);
      assert.deepStrictEqual(deadline([], options), [360, 'default'], `${role}: default`);
    }
  });

  test('a shared key in a later layer leaves a role key of that same layer and of other roles intact', () => {
    const layers = [{ codex_worker_timeout_secs: '30' }, { codex_reasoner_timeout_secs: '10', [SHARED]: '20' }];
    assert.deepStrictEqual(deadline(layers, { role: 'codex-reasoner', mode: 'read-only' }), [10, 'codex_reasoner_timeout_secs']);
    assert.deepStrictEqual(deadline(layers), [20, SHARED]);
  });

  test('config layers keep later-layer precedence for every other key and mutate no input', () => {
    const low = { worker_target: 'codex-cli/base', codex_worker_timeout_secs: 30 };
    const high = { worker_target: 'codex-cli/task', [SHARED]: 20 };
    const snapshot = JSON.stringify([low, high]);
    const result = dispatch([low, high]);
    assert.strictEqual(result.context.requested_model, 'task', result.reason);
    assert.strictEqual(JSON.stringify([low, high]), snapshot);
  });

  test('a removed key in any config layer blocks', () => {
    const result = dispatch([{ codex_fast_worker_timeout_secs: 30 }, { [SHARED]: 20 }]);
    assert.strictEqual(result.status, 'BLOCKED');
    assert.match(result.reason, /removed config key codex_fast_worker_timeout_secs/);
  });

  test('the value 0 is kept as the deadline', () => {
    assert.deepStrictEqual(deadline([{ [SHARED]: '900' }, { [SHARED]: '0' }]), [0, SHARED]);
    assert.deepStrictEqual(deadline([{ codex_worker_timeout_secs: 0 }]), [0, 'codex_worker_timeout_secs']);
  });

  test('a malformed value of the selected key blocks before any context is written', () => {
    const lower = { [SHARED]: '40', codex_worker_timeout_secs: '30' };
    for (const value of ['', '-1', '1.5', 'nope', ' 5', '5s', '0x10', '1e3', '99999999999999999999', -1, 1.5, null, true, ['5'], {}]) {
      for (const key of ['codex_worker_timeout_secs', SHARED]) {
        // Project level (over a valid global value) and global level.
        for (const layers of [[lower, { [key]: value }], [{ [key]: value }]]) {
          const writes = [];
          const result = dispatch(layers, { writeFile: (...args) => writes.push(args) });
          const label = `${key}=${JSON.stringify(value)} in ${layers.length} layer(s)`;
          assert.strictEqual(result.status, 'BLOCKED', label);
          assert.ok(result.reason.startsWith(`${key} must be an integer number of seconds >= 0`), `${label}: ${result.reason}`);
          assert.deepStrictEqual(writes, [], label);
        }
      }
    }
  });

  test('an AGY role never takes the shared Codex key or the Codex default', () => {
    for (const role of ['agy-worker', 'cli-worker', 'worker']) {
      // The canonical worker role accepts an AGY provider; its model comes from a codex-cli target.
      const worker_target = role === 'worker' ? 'codex-cli/some-model' : 'agy/some-model';
      const result = dispatch({ worker_target, [SHARED]: '900' }, { role, provider: 'agy' });
      assert.strictEqual(result.status, 'BLOCKED', role);
      assert.match(result.reason, /resolved timeout_secs/, role);
    }
    // A later shared key leaves the key that the bare worker role reads on AGY.
    const layered = dispatch([{ worker_target: 'codex-cli/some-model', codex_worker_timeout_secs: 30 }, { [SHARED]: 900 }],
      { role: 'worker', provider: 'agy' });
    assert.strictEqual(layered.status, 'READY', layered.reason);
    assert.strictEqual(layered.context.timeout_secs, 30);
    const own = dispatch({ worker_target: 'agy/some-model', agy_worker_timeout_secs: 90, [SHARED]: 'nope' }, { role: 'agy-worker', provider: 'agy' });
    assert.strictEqual(own.status, 'READY', own.reason);
    assert.strictEqual(own.context.timeout_secs, 90);
  });
}

test('a target of an embedded route takes the effort of the route', () => {
  const host = withAccess(hostOf('claude-code'), { google: avail('agy fixture') });
  const target = { target_agent: 'agy', model_id: 'gemini-4-neon-high' };
  for (const effort of [undefined, 'high']) {
    const result = resolve(host, { ...WORKER, target, effort });
    assert.strictEqual(result.status, 'RESOLVED', `${effort}: ${result.reason}`);
    assert.strictEqual(result.target.effort, 'high');
  }
  const low = resolve(host, { ...WORKER, target, effort: 'low' });
  assert.strictEqual(low.status, 'UNAVAILABLE');
  assert.match(low.reason, /does not support Effort low/);
});

run('dispatch-engine');
