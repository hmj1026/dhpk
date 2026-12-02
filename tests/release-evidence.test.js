'use strict';

// Coverage for scripts/lib/release-evidence.js: the three-named-stage
// release verdict (SOURCE, PACKAGE, CONSUMER) and its overall-state
// derivation. A source PASS must never collapse into consumer readiness
// (openspec/changes/harden-dhpk-release-contracts/specs/consumer-post-install-validation/spec.md).
// Also covers normalize-consumer-evidence: a structural/package PASS is never a
// runtime proof, and legacy top-level fields remain observable beside the
// richer per-surface records.

const { test, run, assert } = require('./_lib/tinytest');
const releaseEvidence = require('../scripts/lib/release-evidence');

const { buildEvidence, validateEvidence, normalizeConsumerEvidence, combineConsumerEvidence, STAGES, VERDICTS, OVERALL_STATES } = releaseEvidence;

const sha = (char) => `sha256:${char.repeat(64)}`;
const PLAN = sha('a');
const ARTIFACT = sha('b');
const CLOSED_STATUSES = ['PASS', 'FAIL', 'NOT_RUN', 'NOT_CONFIGURED', 'SKIP_INCOMPATIBLE', 'BLOCKED', 'UNAVAILABLE'];
const PROBE_ADAPTER = { id: 'consumer-platform-probe', version: '1.0.0' };
const GATE_ADAPTER = { id: 'consumer-gate', version: '1.0.0' };
const REQ_REF = 'surfaceResults.codex-sync.requirementEvidence.check1';

const CONSUMER_CHECK_IDENTITY = {
  contractVersion: 'consumer-check-identity.v1',
  sourceFingerprint: sha('1'),
  artifactFingerprint: sha('2'),
  selectionFingerprint: sha('3'),
  hostVersion: 'codex-cli fixture 1.0',
  configFingerprint: sha('4'),
};

function codexProof(threadId = 'thread-1', extra = {}) {
  return {
    executionOrigin: 'native',
    adapterRoute: 'codex-named-role',
    roles: [{ id: 'security-reviewer', agentTypeAccepted: true, threadId, childCompleted: true }],
    registryPreconditions: { disposableCodexHome: true, authReference: 'symlink', projectTrust: 'trusted', userConfigIgnored: false },
    ...extra,
  };
}

const CODEX_NATIVE_PROOF = codexProof('thread-previous', { cliVersion: 'codex-cli fixture 1.0' });
const REUSE = {
  decision: 'REUSED',
  origin: { envelopeIndex: 0, surface: 'codex-sync', slot: 'check1', checkId: 'prior-capability' },
  mismatchFields: [],
};

const clone = (value) => JSON.parse(JSON.stringify(value));
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const evidenceOf = (report) => report.surfaceResults[0].requirementEvidence.check1;
const chk = (id, surface, kind, reason, status, evidenceRef) => ({ id, surface, kind, reason, status, evidenceRef });
const acceptance = (verdict, requiredChecks, excludedChecks = []) => ({ verdict, requiredChecks, excludedChecks });
const installCheck = (reason, overrides = {}) => ({
  ...chk('install.cursor-plugin', 'cursor-plugin', 'installation', reason, 'PASS', 'surfaceResults.cursor-plugin.installationEvidence'),
  ...overrides,
});

function stage(verdict, overrides = {}) {
  return {
    verdict,
    commands: [{ cmd: 'node tests/run-all.js', exitCode: verdict === VERDICTS.PASS ? 0 : 1 }],
    environment: 'ubuntu-latest',
    artifacts: [],
    failureReasons: verdict === VERDICTS.PASS ? [] : ['example failure'],
    ...overrides,
  };
}

const pending = () => stage(VERDICTS.PENDING, { commands: [], failureReasons: [] });
const build = (SOURCE, PACKAGE, CONSUMER) => buildEvidence({ version: '1.0.0', stages: { SOURCE, PACKAGE, CONSUMER } });
const pass = () => stage(VERDICTS.PASS);

function requirementEvidenceReport({
  surface = 'codex-sync',
  host = 'codex',
  capability = 'named-role-security-reviewer',
  trigger = 'explicit-native',
  requestedEvidenceKind = 'native',
  evidenceKind = requestedEvidenceKind,
  status = 'PASS',
  adapter = { id: 'codex-named-role-probe', version: '1.0.0' },
  nativeProof = null,
  contractEvidence = null,
  identity = null,
  authorized = true,
  evidenceReuse = null,
} = {}) {
  const verdict = status === 'PASS' ? 'PASS' : status === 'FAIL' ? 'FAIL' : 'BLOCKED';
  const evidence = {
    id: 'selected-capability',
    host,
    capability,
    trigger,
    reason: 'Verify only the selected capability.',
    question: 'Did the selected check pass?',
    requestedEvidenceKind,
    evidenceKind,
    authorized,
    checkKey: `${surface}:${capability}:${evidenceKind}`,
    status,
    adapter,
    ...(identity ? { identity } : {}),
    ...(evidenceReuse ? { evidenceReuse } : {}),
    ...(contractEvidence ? { contractEvidence } : {}),
    ...(nativeProof ? { nativeProof } : {}),
    ...(evidenceKind === 'native' && status === 'PASS' ? { runtimeVerified: true } : {}),
  };
  return {
    version: '0.43.0',
    stage: 'CONSUMER',
    producer: 'consumer-gate',
    adapter: GATE_ADAPTER,
    planFingerprint: PLAN,
    artifactFingerprint: ARTIFACT,
    schemaVersion: 2,
    verdict,
    runtimeVerified: true,
    surfaceResults: [{
      surface,
      status: 'PASS',
      adapter,
      commands: [],
      environment: { CI: 'true' },
      artifacts: [],
      diagnostics: [],
      reasons: [],
      checkedClaims: [],
      installationEvidence: { status: 'PASS', reason: 'Selected installation contract passed.' },
      runtimeEvidence: { status: 'NOT_RUN', reason: 'No aggregate runtime claim was made.' },
      requirementEvidence: { check1: evidence },
    }],
    acceptance: acceptance(verdict, [
      chk(`install.${surface}`, surface, 'installation', 'Selected installation contract passed.', 'PASS', `surfaceResults.${surface}.installationEvidence`),
      chk('requirement.selected-capability', surface, evidenceKind, 'Verify only the selected capability.', status, `surfaceResults.${surface}.requirementEvidence.check1`),
    ]),
  };
}

const nativeReport = (overrides = {}) => requirementEvidenceReport({ identity: CONSUMER_CHECK_IDENTITY, nativeProof: CODEX_NATIVE_PROOF, ...overrides });
const contractReport = (contractEvidence) => requirementEvidenceReport({
  requestedEvidenceKind: 'contract',
  evidenceKind: 'contract',
  trigger: 'activation-defect',
  adapter: { id: 'codex-role-materialization', version: '1.0.0' },
  contractEvidence,
});
const roleContract = (resourcePath) => ({
  status: 'PASS',
  adapterRoute: 'codex-role-materialization',
  role: { path: 'agents/security-reviewer.toml', sourceFingerprint: 'c'.repeat(64), destinationFingerprint: 'c'.repeat(64) },
  resources: [{ path: resourcePath, sourceFingerprint: 'd'.repeat(64), destinationFingerprint: 'd'.repeat(64) }],
});

function normalize(input) {
  assert.strictEqual(
    typeof releaseEvidence.normalizeConsumerEvidence,
    'function',
    'RED: release-evidence must export normalizeConsumerEvidence',
  );
  return releaseEvidence.normalizeConsumerEvidence(input);
}

function baseSurface(overrides = {}) {
  return {
    surface: 'cursor-plugin',
    status: 'PASS',
    adapter: PROBE_ADAPTER,
    commands: [{ cmd: 'node scripts/release/consumer-platform-probe.js --platform cursor', exitCode: 0 }],
    environment: { CI: 'true', DHPK_CONSUMER_PROBE_NETWORK: 'disabled' },
    artifacts: [{ path: '<sandbox>/plugin.json', fingerprint: ARTIFACT }],
    diagnostics: [{ stream: 'stdout', text: 'cursor probe completed' }],
    reasons: [],
    checkedClaims: ['manifest', 'consumer-route'],
    ...overrides,
  };
}

function baseEvidence(overrides = {}) {
  return {
    version: '0.43.0',
    stage: 'CONSUMER',
    producer: 'consumer-platform-probe',
    adapter: PROBE_ADAPTER,
    planFingerprint: PLAN,
    artifactFingerprint: ARTIFACT,
    surfaceResults: [baseSurface()],
    ...overrides,
  };
}

const v2 = (overrides) => baseEvidence({ schemaVersion: 2, ...overrides });
const scopeExclusion = (surface, reason = `No ${surface} marker was found`) => chk(`scope.${surface}`, surface, 'installation', reason, 'NOT_RUN', null);
const installed = (status, extra = {}) => baseSurface({ installationEvidence: { status, ...extra } });

function currentConsumerEnvelope({
  surface,
  installationStatus = 'PASS',
  observationStatus = 'PASS',
  runtimeStatus = 'NOT_RUN',
  excludedChecks = [],
}) {
  const row = baseSurface({
    surface,
    status: observationStatus,
    producer: `${surface}-row-producer`,
    adapter: { id: `${surface}-surface-adapter`, version: '1.0.0' },
    commands: [{ cmd: `probe ${surface}`, exitCode: 0 }],
    environment: { CI: 'true', surface },
    artifacts: [{ path: `<sandbox>/${surface}.json`, fingerprint: ARTIFACT }],
    diagnostics: [{ stream: 'stdout', text: `${surface} evidence recorded` }],
    reasons: [`raw ${surface} observation`],
    installationEvidence: {
      status: installationStatus,
      producer: `${surface}-installer`,
      adapter: { id: `${surface}-installer`, version: '1.0.0' },
      proof: { artifactFingerprint: ARTIFACT },
    },
    runtimeEvidence: {
      status: runtimeStatus,
      adapter: { id: `${surface}-runtime`, version: '1.0.0' },
      proof: { observation: `runtime ${surface}` },
    },
  });
  const verdict = installationStatus === 'FAIL' ? 'FAIL' : (installationStatus === 'PASS' ? 'PASS' : 'BLOCKED');
  return baseEvidence({
    producer: 'consumer-gate',
    adapter: { id: `${surface}-envelope-adapter`, version: '1.0.0' },
    schemaVersion: 2,
    verdict,
    surfaceResults: [row],
    acceptance: acceptance(
      verdict,
      [chk(`install.${surface}`, surface, 'installation', `Installation evidence for ${surface}`, installationStatus, `surfaceResults.${surface}.installationEvidence`)],
      [chk(`runtime.${surface}`, surface, 'native', `Native runtime for ${surface} was excluded`, runtimeStatus, `surfaceResults.${surface}.runtimeEvidence`), ...excludedChecks],
    ),
  });
}

test('STAGES has exactly SOURCE, PACKAGE, CONSUMER', () => {
  assert.deepStrictEqual([...STAGES].sort(), ['CONSUMER', 'PACKAGE', 'SOURCE'].sort());
});

test('buildEvidence rejects a missing stage', () => {
  assert.throws(() => buildEvidence({ version: '1.0.0', stages: { SOURCE: stage(VERDICTS.PASS) } }), /PACKAGE|CONSUMER/);
});

test('source PASS + package FAIL yields overall BLOCKED, not consumer readiness', () => {
  const evidence = build(pass(), stage(VERDICTS.FAIL, { failureReasons: ['staged package missing declared asset'] }), pending());
  assert.strictEqual(evidence.stages.SOURCE.verdict, VERDICTS.PASS);
  assert.strictEqual(evidence.stages.PACKAGE.verdict, VERDICTS.FAIL);
  assert.strictEqual(evidence.overall, OVERALL_STATES.BLOCKED);
});

test('an UNAVAILABLE package smoke test blocks publication (does not count as PASS)', () => {
  const evidence = build(pass(), stage(VERDICTS.UNAVAILABLE, { failureReasons: ['smoke test environment unavailable'] }), pending());
  assert.strictEqual(evidence.overall, OVERALL_STATES.BLOCKED);
});

test('SOURCE and PACKAGE PASS with CONSUMER pending reports PUBLISHED_PENDING, not COMPLETE', () => {
  const evidence = build(pass(), pass(), pending());
  assert.strictEqual(evidence.overall, OVERALL_STATES.PUBLISHED_PENDING);
  assert.notStrictEqual(evidence.overall, OVERALL_STATES.COMPLETE);
});

test('all three stages PASS reports COMPLETE', () => {
  assert.strictEqual(build(pass(), pass(), pass()).overall, OVERALL_STATES.COMPLETE);
});

test('a CONSUMER FAIL after publication reports PUBLISHED_UNHEALTHY, never COMPLETE', () => {
  const evidence = build(pass(), pass(), stage(VERDICTS.FAIL, { failureReasons: ['installed cache cannot load released assets'] }));
  assert.strictEqual(evidence.overall, OVERALL_STATES.PUBLISHED_UNHEALTHY);
});

test('a SOURCE FAIL reports BLOCKED regardless of other stages', () => {
  const evidence = build(stage(VERDICTS.FAIL, { failureReasons: ['tests/run-all.js failed'] }), pending(), pending());
  assert.strictEqual(evidence.overall, OVERALL_STATES.BLOCKED);
});

test('validateEvidence rejects an unknown verdict value', () => {
  const result = validateEvidence({ version: '1.0.0', stages: { SOURCE: stage('MAYBE'), PACKAGE: pass(), CONSUMER: pass() } });
  assert.strictEqual(result.ok, false);
  assert.ok(result.errors.some((e) => /verdict/i.test(e)));
});

test('validateEvidence passes a well-formed evidence document', () => {
  const result = validateEvidence(build(pass(), pass(), pass()));
  assert.strictEqual(result.ok, true, JSON.stringify(result.errors));
});

test('combines current consumer evidence in selected order without losing typed provenance', () => {
  const codex = nativeReport({ authorized: false, evidenceReuse: REUSE });
  codex.surfaceResults[0] = {
    ...codex.surfaceResults[0],
    producer: 'codex-row-producer',
    commands: [{ cmd: 'probe codex-sync', exitCode: 0 }],
    environment: { CI: 'true', DHPK_CONSUMER_PROBE_NETWORK: 'disabled' },
    artifacts: [{ path: '<sandbox>/codex-sync.json', fingerprint: ARTIFACT }],
    diagnostics: [{ stream: 'stdout', text: 'codex evidence retained' }],
    reasons: ['codex raw observation'],
    installationEvidence: {
      status: 'PASS',
      producer: 'codex-installer',
      adapter: { id: 'codex-installer', version: '1.0.0' },
      proof: { artifactFingerprint: ARTIFACT },
    },
    runtimeEvidence: { status: 'PASS', adapter: { id: 'codex-runtime', version: '1.0.0' }, proof: CODEX_NATIVE_PROOF },
  };
  codex.acceptance.excludedChecks = [
    chk('runtime.codex-sync', 'codex-sync', 'native', 'No current native execution was requested', 'PASS', 'surfaceResults.codex-sync.runtimeEvidence'),
    scopeExclusion('cursor-plugin'),
    scopeExclusion('agent-plugin'),
  ];
  const cursor = currentConsumerEnvelope({
    surface: 'cursor-plugin',
    observationStatus: 'NOT_RUN',
    runtimeStatus: 'PASS',
    excludedChecks: [scopeExclusion('codex-sync'), scopeExclusion('agent-plugin')],
  });
  const inputs = [cursor, codex];
  const originalInputs = clone(inputs);
  const combined = combineConsumerEvidence(inputs, ['codex-sync', 'cursor-plugin']);

  assert.strictEqual(combined.schemaVersion, 2);
  assert.strictEqual(combined.acceptance.verdict, 'PASS');
  assert.strictEqual(combined.producer, 'consumer-gate');
  assert.deepStrictEqual(combined.surfaceResults.map((entry) => entry.surface), ['codex-sync', 'cursor-plugin']);
  assert.deepStrictEqual(combined.surfaceResults.map((entry) => entry.status), ['PASS', 'NOT_RUN']);
  assert.deepStrictEqual(combined.acceptance.requiredChecks.map((check) => check.id), [
    'install.codex-sync', 'requirement.selected-capability', 'install.cursor-plugin',
  ]);
  assert.deepStrictEqual(combined.acceptance.excludedChecks.map((check) => check.id), [
    'runtime.codex-sync', 'runtime.cursor-plugin', 'scope.agent-plugin',
  ]);
  assert.strictEqual(combined.surfaceResults[0].producer, 'codex-row-producer');
  assert.deepStrictEqual(combined.surfaceResults[0].installationEvidence, codex.surfaceResults[0].installationEvidence);
  assert.deepStrictEqual(combined.surfaceResults[0].runtimeEvidence.proof, CODEX_NATIVE_PROOF);
  for (const field of ['commands', 'environment', 'artifacts', 'diagnostics', 'reasons']) {
    assert.deepStrictEqual(combined.surfaceResults[1][field], cursor.surfaceResults[0][field]);
  }
  const reused = evidenceOf(combined);
  assert.deepStrictEqual(reused.identity, CONSUMER_CHECK_IDENTITY);
  assert.deepStrictEqual(reused.nativeProof, CODEX_NATIVE_PROOF);
  assert.deepStrictEqual(reused.evidenceReuse.origin, REUSE.origin);
  assert.notStrictEqual(combined.runtimeVerified, true, 'excluded runtime evidence cannot verify aggregate execution');
  assert.deepStrictEqual(inputs, originalInputs, 'combination must leave caller inputs unchanged');
});

test('combiner rejects duplicate, foreign, and missing observations and conflicting exclusions', () => {
  const codex = currentConsumerEnvelope({ surface: 'codex-sync' });
  const cursor = currentConsumerEnvelope({ surface: 'cursor-plugin' });
  assert.throws(() => combineConsumerEvidence([cursor, cursor], ['cursor-plugin']), /duplicate|observation|surface/i);
  assert.throws(() => combineConsumerEvidence([codex, cursor], ['codex-sync']), /foreign|unselected|surface/i);
  assert.throws(() => combineConsumerEvidence([codex], ['codex-sync', 'cursor-plugin']), /missing|selected|surface/i);
  const conflicting = currentConsumerEnvelope({
    surface: 'cursor-plugin',
    excludedChecks: [scopeExclusion('agent-plugin', 'Different scope reason')],
  });
  const duplicated = currentConsumerEnvelope({ surface: 'codex-sync', excludedChecks: [scopeExclusion('agent-plugin')] });
  assert.throws(() => combineConsumerEvidence([duplicated, conflicting], ['codex-sync', 'cursor-plugin']), /conflict|excluded/i);
});

test('required FAIL dominates and other required non-PASS states remain BLOCKED', () => {
  const failure = currentConsumerEnvelope({ surface: 'cursor-plugin', installationStatus: 'FAIL', observationStatus: 'PASS' });
  const notRun = currentConsumerEnvelope({ surface: 'codex-sync', installationStatus: 'NOT_RUN', observationStatus: 'UNAVAILABLE' });
  const failed = combineConsumerEvidence([notRun, failure], ['cursor-plugin', 'codex-sync']);
  assert.strictEqual(failed.acceptance.verdict, 'FAIL');
  assert.deepStrictEqual(failed.acceptance.requiredChecks.map((check) => check.status), ['FAIL', 'NOT_RUN']);
  assert.deepStrictEqual(failed.surfaceResults.map((entry) => entry.status), ['PASS', 'UNAVAILABLE']);

  const passing = currentConsumerEnvelope({ surface: 'cursor-plugin' });
  const blocked = combineConsumerEvidence([notRun, passing], ['codex-sync', 'cursor-plugin']);
  assert.strictEqual(blocked.acceptance.verdict, 'BLOCKED');
  assert.deepStrictEqual(blocked.acceptance.requiredChecks.map((check) => check.status), ['NOT_RUN', 'PASS']);
});

test('requires one installation check per selected surface and unique required IDs', () => {
  const codex = nativeReport({ authorized: true });
  const missingInstallation = clone(codex);
  missingInstallation.acceptance.requiredChecks = missingInstallation.acceptance.requiredChecks.filter((check) => check.kind !== 'installation');
  assert.throws(() => combineConsumerEvidence([missingInstallation], ['codex-sync']), /exactly one installation check/i);

  const duplicateRequirement = requirementEvidenceReport({
    surface: 'cursor-plugin',
    host: 'cursor',
    capability: 'package-loader',
    status: 'BLOCKED',
    adapter: PROBE_ADAPTER,
    authorized: false,
  });
  assert.throws(() => combineConsumerEvidence([codex, duplicateRequirement], ['codex-sync', 'cursor-plugin']), /duplicate required acceptance check/i);
});

test('normalizes schema-v2 AGY requirement Host identity', () => {
  const agy = requirementEvidenceReport({
    surface: 'agy-plugin',
    host: 'agy',
    capability: 'installation-contract',
    trigger: 'activation-defect',
    requestedEvidenceKind: 'contract',
    evidenceKind: 'contract',
    status: 'BLOCKED',
    adapter: GATE_ADAPTER,
    authorized: false,
  });
  assert.strictEqual(evidenceOf(normalizeConsumerEvidence(agy)).host, 'agy');
});

test('normalizes schema-v2 acceptance checks and preserves their observed states', () => {
  const accepted = acceptance(
    'PASS',
    [installCheck('Selected package structure and resource closure passed')],
    [chk('runtime.cursor-plugin', 'cursor-plugin', 'native', 'Native runtime was not requested', 'UNAVAILABLE', 'surfaceResults.cursor-plugin.runtimeEvidence')],
  );
  const surface = baseSurface({
    installationEvidence: { status: 'PASS', reason: 'Package structure passed' },
    runtimeEvidence: { status: 'UNAVAILABLE', reason: 'No Cursor client was configured' },
  });
  const evidence = normalize(v2({ acceptance: accepted, surfaceResults: [surface] }));

  assert.strictEqual(evidence.schemaVersion, 2);
  assert.deepStrictEqual(evidence.acceptance, accepted);
  assert.deepStrictEqual(evidence.surfaceResults[0].installationEvidence, surface.installationEvidence);
  assert.deepStrictEqual(evidence.surfaceResults[0].runtimeEvidence, surface.runtimeEvidence);
});

test('rejects arbitrary caller fields as evidence for a passing acceptance check', () => {
  assert.throws(() => normalize(v2({
    verdict: 'PASS',
    acceptance: acceptance('PASS', [installCheck('Claimed installation evidence', { evidenceRef: 'surfaceResults.cursor-plugin.fakeProof' })]),
    surfaceResults: [baseSurface({ fakeProof: { status: 'PASS' } })],
  })), /evidenceRef|typed|supported/i);
});

test('does not accept runtime observations as installation evidence', () => {
  assert.throws(() => normalize(v2({
    verdict: 'PASS',
    acceptance: acceptance('PASS', [installCheck('Claimed installation evidence', { evidenceRef: 'surfaceResults.cursor-plugin.runtimeEvidence' })]),
    surfaceResults: [baseSurface({
      installationEvidence: { status: 'FAIL', reason: 'Installation was invalid' },
      runtimeEvidence: { status: 'PASS', reason: 'Runtime was observed' },
    })],
  })), /evidenceRef|typed|supported/i);
});

test('rejects malformed schema-v2 acceptance checks instead of preserving them as valid evidence', () => {
  assert.throws(() => normalize(v2({
    acceptance: acceptance('PASS', [{ id: 'install.cursor-plugin', surface: 'cursor-plugin', status: 'PASS' }]),
  })), /acceptance/i);
});

test('allows only a blocked scope-selection receipt to carry empty surface results', () => {
  const evidence = normalize({
    version: '0.43.0',
    stage: 'CONSUMER',
    producer: 'consumer-gate',
    adapter: GATE_ADAPTER,
    schemaVersion: 2,
    surfaceResults: [],
    acceptance: acceptance(
      'BLOCKED',
      [chk('scope.configuration', 'consumer-scope', 'contract', 'No configured or explicitly selected consumer surface exists', 'BLOCKED', null)],
      [chk('scope.claude-core', 'claude-core', 'installation', 'No configured-target marker was found', 'NOT_CONFIGURED', null)],
    ),
  });
  assert.deepStrictEqual(evidence.surfaceResults, []);
  assert.strictEqual(evidence.acceptance.verdict, 'BLOCKED');

  assert.throws(() => normalize({
    stage: 'CONSUMER',
    producer: 'consumer-gate',
    schemaVersion: 2,
    surfaceResults: [],
    acceptance: acceptance('PASS', [chk('scope.configuration', 'consumer-scope', 'contract', 'No scope', 'PASS', null)]),
  }), /surface results|scope-selection/i);
});

test('rejects acceptance checks that mismatch their referenced surface or observed status', () => {
  const passingCheck = installCheck('Package installation contract passed');
  const baseAcceptance = acceptance('PASS', [passingCheck]);
  assert.throws(() => normalize(v2({
    acceptance: baseAcceptance,
    surfaceResults: [installed('FAIL')],
  })), /acceptance.*status|status.*acceptance/i);

  assert.throws(() => normalize(v2({
    acceptance: { ...baseAcceptance, requiredChecks: [{ ...passingCheck, surface: 'agent-plugin' }] },
    surfaceResults: [installed('PASS'), baseSurface({ surface: 'agent-plugin', installationEvidence: { status: 'PASS' } })],
  })), /acceptance.*surface|surface.*acceptance/i);

  assert.throws(() => normalize(v2({
    acceptance: {
      ...baseAcceptance,
      requiredChecks: [{ ...passingCheck, evidenceRef: 'surfaceResults.cursor-plugin.installationEvidence.reason' }],
    },
    surfaceResults: [installed('FAIL', { reason: 'package is invalid' })],
  })), /acceptance.*status|status.*acceptance/i);
});

test('rejects dangling acceptance references through null intermediate values', () => {
  assert.throws(() => normalize(v2({
    acceptance: acceptance('BLOCKED', [
      chk('runtime.cursor-plugin', 'cursor-plugin', 'native', 'Runtime evidence was not requested', 'PENDING', 'surfaceResults.cursor-plugin.runtimeEvidence.status'),
    ]),
    surfaceResults: [baseSurface({ runtimeEvidence: null })],
  })), /acceptance.*evidenceRef|evidenceRef.*acceptance/i);
});

test('bounds schema-v2 required and excluded acceptance check counts', () => {
  const checks = (prefix) => Array.from({ length: 101 }, (_, index) => (
    chk(`${prefix}-${index}`, 'cursor-plugin', 'native', 'Bounded pending native check', 'PENDING', null)
  ));
  assert.throws(() => normalize(v2({
    acceptance: acceptance('BLOCKED', checks('required')),
  })), /acceptance.*count|too many.*acceptance/i);
  assert.throws(() => normalize(v2({
    acceptance: acceptance('PASS', [installCheck('Package structure passed')], checks('excluded')),
    surfaceResults: [installed('PASS')],
  })), /acceptance.*count|too many.*acceptance/i);
});

test('keeps historical consumer evidence unversioned and without synthesized acceptance', () => {
  const historical = normalize(baseEvidence());
  assert.strictEqual(historical.schemaVersion, undefined);
  assert.strictEqual(historical.acceptance, undefined);
});

test('does not preserve runtimeVerified on schema-v2 installation-only acceptance', () => {
  const evidence = normalize(v2({
    runtimeVerified: true,
    acceptance: acceptance('PASS', [installCheck('Package installation structure passed')]),
    surfaceResults: [baseSurface({
      status: 'PASS',
      installationEvidence: { status: 'PASS', reason: 'Package installation structure passed' },
    })],
  }));
  assert.strictEqual(hasOwn(evidence, 'runtimeVerified'), false);

  const historical = normalize(baseEvidence({ runtimeVerified: true }));
  assert.strictEqual(historical.runtimeVerified, true, 'legacy behavior remains unchanged without acceptance');
});

test('roundtrips a flat capability identity and typed proof for an explicitly reused native result', () => {
  const source = nativeReport({ authorized: false, evidenceReuse: REUSE });

  const normalized = normalizeConsumerEvidence(clone(source));
  const evidence = evidenceOf(normalized);
  assert.deepStrictEqual(evidence.identity, CONSUMER_CHECK_IDENTITY);
  assert.deepStrictEqual(evidence.nativeProof, CODEX_NATIVE_PROOF);
  assert.strictEqual(evidence.authorized, false, 'reuse must not copy execution authorization');
  assert.strictEqual(evidence.evidenceReuse.decision, 'REUSED');
  assert.strictEqual(evidence.evidenceReuse.origin.checkId, 'prior-capability');

  const roundTripEvidence = evidenceOf(normalizeConsumerEvidence(clone(normalized)));
  assert.deepStrictEqual(roundTripEvidence.identity, CONSUMER_CHECK_IDENTITY);
  assert.deepStrictEqual(roundTripEvidence.nativeProof, CODEX_NATIVE_PROOF);
  assert.strictEqual(roundTripEvidence.evidenceReuse.origin.envelopeIndex, 0);
  assert.strictEqual(roundTripEvidence.runtimeVerified, true);
});

test('rejects malformed capability identity fields instead of filling missing values', () => {
  assert.strictEqual(typeof releaseEvidence.normalizeConsumerCheckIdentity, 'function');
  assert.deepStrictEqual(
    releaseEvidence.normalizeConsumerCheckIdentity(CONSUMER_CHECK_IDENTITY),
    CONSUMER_CHECK_IDENTITY,
  );
  for (const identity of [
    { ...CONSUMER_CHECK_IDENTITY, sourceFingerprint: undefined },
    { ...CONSUMER_CHECK_IDENTITY, artifactFingerprint: 'not-a-sha256' },
    { ...CONSUMER_CHECK_IDENTITY, contractVersion: 'consumer-check-identity.v2' },
    { ...CONSUMER_CHECK_IDENTITY, extra: 'not in the frozen identity contract' },
  ]) {
    assert.throws(() => releaseEvidence.normalizeConsumerCheckIdentity(identity));
  }
});

const EXPECTED_MATCH = {
  checkKey: 'codex-sync:named-role-security-reviewer:native',
  evidenceKind: 'native',
  identity: CONSUMER_CHECK_IDENTITY,
};

test('matches native evidence by exact capability identity while ignoring request attribution', () => {
  assert.strictEqual(typeof releaseEvidence.matchConsumerCheckEvidence, 'function');
  const oldEnvelope = normalizeConsumerEvidence(nativeReport({ authorized: true }));
  oldEnvelope.producer = 'harness';
  oldEnvelope.workflow = 'different-workflow';
  const previous = evidenceOf(oldEnvelope);
  previous.id = 'old-request-id';
  previous.reason = 'old request reason';
  previous.question = 'old request question';
  const candidate = {
    envelopeIndex: 0,
    surface: 'codex-sync',
    slot: 'check1',
    evidence: previous,
    producer: oldEnvelope.producer,
    workflow: oldEnvelope.workflow,
  };

  const selected = releaseEvidence.matchConsumerCheckEvidence(EXPECTED_MATCH, [candidate]);
  assert.strictEqual(selected.decision, 'REUSED');
  assert.strictEqual(selected.selected.id, 'old-request-id');
  assert.deepStrictEqual(selected.mismatchFields, []);
});

test('reports each changed identity component and rejects non-native or contradictory candidates', () => {
  assert.strictEqual(typeof releaseEvidence.matchConsumerCheckEvidence, 'function');
  const match = (...candidates) => releaseEvidence.matchConsumerCheckEvidence(EXPECTED_MATCH, candidates);
  const passEvidence = evidenceOf(normalizeConsumerEvidence(nativeReport({ authorized: true })));
  const candidate = (evidence, envelopeIndex = 0) => ({ envelopeIndex, surface: 'codex-sync', slot: 'check1', evidence });

  for (const field of ['sourceFingerprint', 'artifactFingerprint', 'selectionFingerprint', 'hostVersion', 'configFingerprint']) {
    const changed = {
      ...passEvidence,
      identity: { ...CONSUMER_CHECK_IDENTITY, [field]: field === 'hostVersion' ? 'codex-cli fixture 2.0' : sha('f') },
    };
    const rejected = match(candidate(changed));
    assert.strictEqual(rejected.decision, 'REJECTED', field);
    assert.ok(rejected.mismatchFields.includes(field), `${field}: ${JSON.stringify(rejected)}`);
  }

  const markerOnly = match(candidate({ ...passEvidence, nativeProof: undefined, runtimeVerified: true }));
  assert.notStrictEqual(markerOnly.decision, 'REUSED', 'runtimeVerified alone cannot replace typed native proof');

  const failed = evidenceOf(normalizeConsumerEvidence(requirementEvidenceReport({
    identity: CONSUMER_CHECK_IDENTITY,
    status: 'FAIL',
    nativeProof: null,
  })));
  assert.strictEqual(match(candidate(passEvidence, 0), candidate(failed, 1)).decision, 'CONFLICT');
});

test('exports exactly the closed canonical consumer status vocabulary', () => {
  assert.ok(releaseEvidence.CONSUMER_EVIDENCE_STATUSES, 'RED: missing CONSUMER_EVIDENCE_STATUSES');
  assert.deepStrictEqual(Object.values(releaseEvidence.CONSUMER_EVIDENCE_STATUSES).sort(), [...CLOSED_STATUSES].sort());
});

test('normalizes a platform result into one stage-bound per-surface record', () => {
  const evidence = normalize(baseEvidence());
  assert.strictEqual(evidence.stage, 'CONSUMER');
  assert.strictEqual(evidence.producer, 'consumer-platform-probe');
  assert.deepStrictEqual(evidence.adapter, PROBE_ADAPTER);
  assert.strictEqual(evidence.planFingerprint, PLAN);
  assert.strictEqual(evidence.artifactFingerprint, ARTIFACT);
  assert.ok(Array.isArray(evidence.surfaceResults));
  assert.strictEqual(evidence.surfaceResults.length, 1);
  assert.strictEqual(evidence.surfaceResults[0].surface, 'cursor-plugin');
  assert.strictEqual(evidence.surfaceResults[0].status, 'PASS');
});

test('retains commands, environment, artifacts, diagnostics, reasons, and checked claims', () => {
  const surface = baseSurface({
    commands: [{ cmd: 'probe --safe', exitCode: 17, durationMs: 42 }],
    environment: { HOME: '<sandbox>', PATH: '<allowlisted>', CI: 'true' },
    artifacts: [{ path: '<sandbox>/output.json', fingerprint: sha('c') }],
    diagnostics: [{ stream: 'stderr', text: 'bounded diagnostic', code: 'E_PROBE' }],
    reasons: ['consumer route exited 17'],
    checkedClaims: ['manifest', 'version', 'fingerprint'],
    status: 'FAIL',
  });
  const evidence = normalize(baseEvidence({ surfaceResults: [surface] }));
  for (const field of ['commands', 'environment', 'artifacts', 'diagnostics', 'reasons', 'checkedClaims']) {
    assert.deepStrictEqual(evidence.surfaceResults[0][field], surface[field]);
  }
});

test('normalization redacts credentials and bounds oversized diagnostics', () => {
  const marker = 'CONSUMER_EVIDENCE_SECRET_MARKER_123456789';
  const evidence = normalize(baseEvidence({
    surfaceResults: [baseSurface({
      diagnostics: [{ stream: 'stderr', text: `Authorization: Bearer ${marker}\n${'x'.repeat(20000)}` }],
    })],
  }));
  const diagnosticText = JSON.stringify(evidence.surfaceResults[0].diagnostics);
  assert.doesNotMatch(diagnosticText, new RegExp(marker));
  assert.match(diagnosticText, /<redacted>/i);
  assert.ok(diagnosticText.length < 12000, `diagnostics were not bounded: ${diagnosticText.length}`);
});

test('normalization redacts sensitive adapter metadata as well as result values', () => {
  const marker = 'ADAPTER_SECRET_MARKER_123456789';
  const evidence = normalize(baseEvidence({
    adapter: { id: 'consumer-platform-probe', version: '1.0.0', token: marker },
    surfaceResults: [baseSurface({ adapter: { id: 'consumer-platform-probe', token: marker } })],
  }));
  const serialized = JSON.stringify(evidence);
  assert.doesNotMatch(serialized, new RegExp(marker));
  assert.match(serialized, /redacted/i);
});

test('rejects an invalid status rather than synthesizing consumer PASS', () => {
  assert.throws(() => normalize(baseEvidence({ surfaceResults: [baseSurface({ status: 'PENDING' })] })), /status|verdict|closed|invalid/i);
  assert.throws(() => normalize(baseEvidence({ surfaceResults: [baseSurface({ status: 'WARN' })] })), /status|closed|invalid/i);
});

test('rejects missing stage, surface, or status fields as a structured normalization failure', () => {
  for (const [label, patch] of [
    ['stage', { stage: undefined }],
    ['surface', { surfaceResults: [baseSurface({ surface: undefined })] }],
    ['status', { surfaceResults: [baseSurface({ status: undefined })] }],
  ]) {
    assert.throws(() => normalize(baseEvidence(patch)), /stage|surface|status|verdict|required|missing/i, `missing ${label} must fail closed`);
  }
  assert.throws(() => normalize({ surfaceResults: [baseSurface()] }), /stage|missing|invalid/i);
  assert.throws(() => normalize(baseEvidence({ stage: 'RUNTIME' })), /stage|invalid/i);
});

test('rejects duplicate surface records instead of silently merging evidence', () => {
  assert.throws(() => normalize(baseEvidence({ surfaceResults: [baseSurface(), baseSurface()] })), /duplicate|surface/i);
});

test('rejects missing or stale projection bindings when plan and artifact identities apply', () => {
  assert.throws(() => normalize(baseEvidence({ artifactFingerprint: undefined })), /artifact|binding|fingerprint|required/i);
  assert.throws(
    () => normalize(baseEvidence({ surfaceResults: [baseSurface({ planFingerprint: sha('d') })] })),
    /plan|stale|mismatch|binding|fingerprint/i,
  );
});

test('rejects a surface stage override and incomplete per-surface identity pair', () => {
  assert.throws(() => normalize(baseEvidence({ surfaceResults: [baseSurface({ stage: 'PACKAGE' })] })), /stage|enclosing/i);
  assert.throws(
    () => normalize(baseEvidence({ planFingerprint: undefined, artifactFingerprint: undefined, surfaceResults: [baseSurface({ planFingerprint: PLAN })] })),
    /pair|artifact|binding/i,
  );
  assert.throws(
    () => normalize(baseEvidence({ surfaceResults: [baseSurface({ artifactFingerprint: 'not-a-fingerprint' })] })),
    /pair|fingerprint|invalid/i,
  );
});

test('keeps structural PASS separate from consumer-runtime proof', () => {
  const evidence = normalize(baseEvidence({
    stage: 'PACKAGE',
    producer: 'package-gate',
    adapter: { id: 'package-validator', version: '1.0.0' },
    runtimeVerified: true,
    runtimeStatus: 'PASS',
    surfaceResults: [baseSurface({
      surface: 'agent-plugin',
      status: 'PASS',
      checkedClaims: ['package-manifest', 'planned-output-fingerprints'],
    })],
  }));
  assert.strictEqual(evidence.stage, 'PACKAGE');
  assert.strictEqual(evidence.surfaceResults[0].status, 'PASS');
  assert.notStrictEqual(evidence.runtimeVerified, true, 'structural PASS must not claim runtime verification');
  assert.notStrictEqual(evidence.runtimeStatus, 'PASS', 'structural PASS must not become runtime PASS');
  assert.strictEqual(hasOwn(evidence, 'runtimeVerified'), false);
  const unavailable = normalize(baseEvidence({ runtimeVerified: true, surfaceResults: [baseSurface({ status: 'UNAVAILABLE' })] }));
  assert.strictEqual(hasOwn(unavailable, 'runtimeVerified'), false);
});

test('preserves each non-pass surface outcome when aggregate evidence is PASS-compatible', () => {
  const evidence = normalize(baseEvidence({
    aggregate: { verdict: 'PASS', legacySurfaceStatus: 'WARN', warnings: ['native surface differs'] },
    surfaceResults: [
      baseSurface({ surface: 'codex-sync', status: 'PASS' }),
      baseSurface({ surface: 'codex-native', status: 'UNAVAILABLE', reasons: ['codex CLI is not installed'] }),
    ],
  }));
  assert.strictEqual(evidence.aggregate.verdict, 'PASS');
  assert.strictEqual(evidence.aggregate.legacySurfaceStatus, 'WARN');
  assert.deepStrictEqual(evidence.aggregate.warnings, ['native surface differs']);
  const native = evidence.surfaceResults.find((r) => r.surface === 'codex-native');
  assert.strictEqual(native.status, 'UNAVAILABLE');
  assert.notStrictEqual(native.status, 'PASS');
});

test('does not merge install lifecycle summaries into the canonical consumer vocabulary', () => {
  assert.throws(
    () => normalize(baseEvidence({ lifecycle: { aggregate: 'INSTALL_PASS' }, surfaceResults: [baseSurface({ status: 'INSTALL_PASS' })] })),
    /status|verdict|lifecycle|closed|invalid/i,
  );
  const evidence = normalize(baseEvidence({ lifecycle: { aggregate: 'INSTALL_PASS' } }));
  assert.deepStrictEqual(evidence.lifecycle, { aggregate: 'INSTALL_PASS' });
  assert.ok(CLOSED_STATUSES.includes(evidence.surfaceResults[0].status));
});

test('legacy compatibility marker preserves top-level gate fields and does not create false runtime PASS', () => {
  const legacy = {
    version: '0.43.0',
    stage: 'CONSUMER',
    compatibility: { legacy: true },
    verdict: 'UNAVAILABLE',
    commands: [{ cmd: 'node scripts/release/consumer-gate.js', exitCode: 0 }],
    environment: 'ci',
    artifacts: ['claude-official-strict: NOT RUN'],
    failureReasons: ['claude CLI not found on PATH'],
    surfaceResults: [baseSurface({ surface: 'claude', status: 'UNAVAILABLE' })],
  };
  const evidence = normalize(legacy);
  assert.strictEqual(evidence.verdict, 'UNAVAILABLE');
  assert.deepStrictEqual(evidence.commands, legacy.commands);
  assert.strictEqual(evidence.environment, legacy.environment);
  assert.deepStrictEqual(evidence.artifacts, legacy.artifacts);
  assert.deepStrictEqual(evidence.failureReasons, legacy.failureReasons);
  assert.deepStrictEqual(evidence.compatibility, { legacy: true });
  assert.strictEqual(evidence.surfaceResults[0].status, 'UNAVAILABLE');
});

test('accepts a bounded singleton Codex role proof only on its capability evidence', () => {
  const normalized = normalizeConsumerEvidence(requirementEvidenceReport({
    nativeProof: codexProof('thread-1', { cliVersion: 'codex-cli fixture' }),
  }));
  const requirement = evidenceOf(normalized);
  assert.strictEqual(requirement.status, 'PASS');
  assert.deepStrictEqual(requirement.nativeProof.roles, [{
    id: 'security-reviewer',
    agentTypeAccepted: true,
    threadId: 'thread-1',
    childCompleted: true,
  }]);
  assert.strictEqual(requirement.nativeProof.cliVersion, 'codex-cli fixture');
  assert.strictEqual(requirement.runtimeVerified, true);
  assert.notStrictEqual(normalized.runtimeVerified, true);
  assert.strictEqual(normalized.acceptance.requiredChecks[1].evidenceRef, REQ_REF);
});

test('accepts Cursor package-loader native proof only with a challenged sandboxed authenticated session', () => {
  const makeReport = (nativeProof) => requirementEvidenceReport({
    surface: 'cursor-plugin',
    host: 'cursor',
    capability: 'package-loader',
    adapter: PROBE_ADAPTER,
    nativeProof,
  });
  const validProof = {
    executionOrigin: 'native',
    adapterRoute: 'cursor-plugin-loader',
    exit_code: 0,
    network: 'shared',
    challenge_verified: true,
    loader_attestation: true,
    session_files: ['.config/cursor/auth.json'],
  };
  assert.deepStrictEqual(evidenceOf(normalizeConsumerEvidence(makeReport(validProof))).nativeProof, validProof);
  for (const invalidProof of [
    { ...validProof, network: 'unknown' },
    { ...validProof, challenge_verified: false },
    { ...validProof, loader_attestation: false },
    { ...validProof, session_files: [] },
    { ...validProof, exit_code: 1 },
  ]) {
    assert.throws(() => normalizeConsumerEvidence(makeReport(invalidProof)), /native|proof|runtime|evidence/i);
  }
});

test('fixture and mismatched Codex role proofs cannot satisfy native acceptance', () => {
  const proof = codexProof();
  const origin = /native|proof|origin|evidence/i;
  assert.throws(() => normalizeConsumerEvidence(requirementEvidenceReport({ nativeProof: { ...proof, executionOrigin: 'fixture' } })), origin);
  assert.throws(() => normalizeConsumerEvidence(requirementEvidenceReport({ nativeProof: { ...proof, executionOrigin: 'static' } })), origin);
  assert.throws(
    () => normalizeConsumerEvidence(requirementEvidenceReport({ capability: 'named-role-explorer', nativeProof: proof })),
    /native|proof|role|capability/i,
  );
  assert.throws(
    () => normalizeConsumerEvidence(requirementEvidenceReport({ surface: 'codex-native', nativeProof: proof })),
    /native|proof|surface|capability/i,
  );
});

test('contract proof cannot set runtimeVerified and preserves receipt-bound hashes beyond envelope depth', () => {
  const report = contractReport(roleContract('.codex/dhpk/agent-traps/_common/prompt-defense.md'));
  evidenceOf(report).runtimeVerified = true;
  const normalized = normalizeConsumerEvidence(report);
  const requirement = evidenceOf(normalized);
  assert.strictEqual(requirement.contractEvidence.role.path, 'agents/security-reviewer.toml');
  assert.strictEqual(requirement.contractEvidence.role.sourceFingerprint, 'c'.repeat(64));
  assert.strictEqual(requirement.contractEvidence.role.destinationFingerprint, 'c'.repeat(64));
  assert.strictEqual(requirement.contractEvidence.resources[0].sourceFingerprint, 'd'.repeat(64));
  assert.notStrictEqual(requirement.runtimeVerified, true);
  assert.notStrictEqual(normalized.runtimeVerified, true);
});

test('Codex role contract rejects resource paths that exceed the bounded evidence length', () => {
  const report = contractReport(roleContract(`.codex/dhpk/${'a'.repeat(20_000)}.md`));
  assert.throws(() => normalizeConsumerEvidence(report), /resource.*(?:invalid|bounded|length|path)|path.*(?:invalid|bounded|length)/i);
});

test('binds each requirement evidence slot bijectively to one exact required acceptance check', () => {
  const invalidReports = [
    ['omitted required check', (report) => {
      report.acceptance.requiredChecks = report.acceptance.requiredChecks
        .filter((check) => check.id !== 'requirement.selected-capability');
    }],
    ['excluded requirement', (report) => {
      const [installation, requirement] = report.acceptance.requiredChecks;
      report.acceptance.requiredChecks = [installation];
      report.acceptance.excludedChecks.push(requirement);
    }],
    ['substituted installation reference', (report) => {
      report.acceptance.requiredChecks[1].evidenceRef = 'surfaceResults.codex-sync.installationEvidence';
    }],
    ['mismatched requirement id', (report) => {
      report.acceptance.requiredChecks[1].id = 'requirement.different-capability';
    }],
    ['mismatched effective evidence kind', (report) => {
      report.acceptance.requiredChecks[1].kind = 'contract';
    }],
    ['mismatched requirement status', (report) => {
      report.acceptance.requiredChecks[1].status = 'BLOCKED';
      report.acceptance.verdict = 'BLOCKED';
      report.verdict = 'BLOCKED';
    }],
    ['duplicate reference to one evidence slot', (report) => {
      report.acceptance.requiredChecks.push({ ...report.acceptance.requiredChecks[1], id: 'requirement.duplicate-reference' });
    }],
    ['unreferenced requirement evidence slot', (report) => {
      report.surfaceResults[0].requirementEvidence.check2 = { ...evidenceOf(report), id: 'unreferenced-capability' };
    }],
  ];

  for (const [label, mutate] of invalidReports) {
    const report = requirementEvidenceReport({ nativeProof: codexProof() });
    mutate(report);
    assert.throws(() => normalizeConsumerEvidence(report), /requirement|acceptance|evidenceRef/i, label);
  }

  const blockedLoader = requirementEvidenceReport({
    surface: 'cursor-plugin',
    host: 'cursor',
    capability: 'package-loader',
    status: 'BLOCKED',
    adapter: PROBE_ADAPTER,
  });
  Object.assign(evidenceOf(blockedLoader), { authorized: false, observedStatus: 'UNAVAILABLE' });
  blockedLoader.acceptance.requiredChecks = blockedLoader.acceptance.requiredChecks
    .filter((check) => check.id === 'install.cursor-plugin');
  blockedLoader.acceptance.verdict = 'PASS';
  blockedLoader.verdict = 'PASS';
  assert.throws(
    () => normalizeConsumerEvidence(blockedLoader),
    /requirement|acceptance/i,
    'a blocked native loader cannot pass through installation-only acceptance',
  );

  assert.doesNotThrow(() => normalizeConsumerEvidence(requirementEvidenceReport({ status: 'BLOCKED' })));
  assert.doesNotThrow(() => normalizeConsumerEvidence(requirementEvidenceReport({ status: 'FAIL' })));
});

run('release-evidence');
