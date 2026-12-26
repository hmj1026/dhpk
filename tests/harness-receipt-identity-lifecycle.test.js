'use strict';

// RED-first coverage for harness-facade-receipt-contract tasks 2.3 and 2.4.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const receipts = require('../scripts/lib/harness-receipt');

const ROOT = path.join(__dirname, '..');
const PLAN = 'sha256:' + '1'.repeat(64);
const ARTIFACT = 'sha256:' + '2'.repeat(64);
const FOREIGN = 'sha256:' + 'f'.repeat(64);

const temporaryReceiptRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-harness-identity-'));
const rmAll = (...dirs) => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

// Runs fn(receiptRoot[, checkoutRoot]) and always removes the scratch directories.
function withRoot(fn, makeCheckout = null) {
  const root = temporaryReceiptRoot();
  const checkoutRoot = makeCheckout ? makeCheckout() : null;
  try {
    return fn(root, checkoutRoot);
  } finally {
    rmAll(root, ...(checkoutRoot ? [checkoutRoot] : []));
  }
}

function sourceBinding(revision = 'HEAD', root = ROOT) {
  const sourceCommit = git(root, 'rev-parse', `${revision}^{commit}`);
  return { sourceCommit, sourceTree: receipts.resolveGitTree(root, sourceCommit) };
}

function temporaryCheckout(prefix, finish) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'initial\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  git(root, 'config', 'user.email', 'harness-test@example.invalid');
  git(root, 'config', 'user.name', 'Harness Test');
  git(root, 'add', 'tracked.txt');
  git(root, 'commit', '-qm', 'fixture initial');
  finish(root);
  return root;
}

function temporaryCleanCheckout() {
  return temporaryCheckout('dhpk-harness-checkout-clean-', (root) => {
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'second\n');
    git(root, 'commit', '-qam', 'fixture second');
  });
}

const temporaryDirtyCheckout = () => temporaryCheckout('dhpk-harness-checkout-', (root) => fs.writeFileSync(path.join(root, 'tracked.txt'), 'dirty\n'));

function makeAttempt(root, options = {}) {
  const checkoutRoot = options.checkoutRoot || ROOT;
  const binding = sourceBinding(options.revision || 'HEAD', checkoutRoot);
  const current = sourceBinding('HEAD', checkoutRoot);
  return receipts.createAttempt({
    root,
    command: 'harness verify --json',
    taskId: 'task-identity',
    attemptId: options.attemptId || 'attempt-1',
    sourceCommit: binding.sourceCommit,
    sourceTree: binding.sourceTree,
    sessionId: 'session-1',
    dispatch: { wave: 1, dispatchId: 'dispatch-1' },
    scopeId: 'scope-1',
    diffId: 'diff-1',
    planFingerprint: PLAN,
    artifactFingerprint: ARTIFACT,
    surface: options.surface || 'agent-plugin',
    adapter: options.adapter || 'codex-sync',
    stage: options.stage || 'verify',
    producer: options.producer || 'harness-test',
    ...(options.surfaceResults ? { surfaceResults: options.surfaceResults } : {}),
    ...(options.consumerEvidence ? { consumerEvidence: options.consumerEvidence } : {}),
    ...(options.outcome ? { outcome: options.outcome } : {}),
    identity: {
      targetCommit: current.sourceCommit,
      targetTree: current.sourceTree,
      worktree: receipts.resolveGitWorktree(checkoutRoot),
    },
    operationKey: options.operationKey,
    retryOf: options.retryOf,
    backupReference: options.backupReference,
  });
}

// Receipt for a checkout fixture with an explicit identity block.
function identityAttempt(root, taskId, current, identity, extra = {}) {
  return receipts.createAttempt({
    root,
    command: 'harness verify --json',
    taskId,
    attemptId: 'attempt-1',
    sourceCommit: current.sourceCommit,
    sourceTree: current.sourceTree,
    identity,
    ...extra,
  });
}

const CONSUMER = { surface: 'codex-sync', stage: 'CONSUMER', producer: 'consumer-gate' };
const thrown = (fn) => {
  try {
    fn();
  } catch (caught) {
    return caught;
  }
  return null;
};
const requiredCheck = (id, surface, kind, reason, evidenceRef, status = 'PASS') => ({ id, surface, kind, reason, status, evidenceRef });
const installCheck = (surface, reason = 'The selected installation contract passed.') =>
  requiredCheck(`install.${surface}`, surface, 'installation', reason, `surfaceResults.${surface}.installationEvidence`);
const nativeExcluded = (surface) =>
  requiredCheck(`native.${surface}`, surface, 'native', 'Native execution was not required.', `surfaceResults.${surface}.runtimeEvidence`, 'NOT_RUN');

function installationOnlyConsumerEvidence(observationStatus = 'NOT_RUN') {
  return {
    schemaVersion: 2,
    stage: 'CONSUMER',
    verdict: 'PASS',
    runtimeVerified: true,
    acceptance: { verdict: 'PASS', requiredChecks: [installCheck('codex-sync')], excludedChecks: [nativeExcluded('codex-sync')] },
    surfaceResults: [{
      surface: 'codex-sync',
      status: observationStatus,
      stage: 'CONSUMER',
      producer: 'consumer-gate',
      producerSurface: 'codex-sync',
      adapter: { id: 'codex-sync-installer', version: '1.0.0' },
      environment: { network: 'disabled' },
      artifacts: [],
      diagnostics: [],
      reasons: [],
      checkedClaims: ['consumer-route'],
      installationEvidence: { status: 'PASS' },
      runtimeEvidence: { status: 'NOT_RUN' },
    }],
  };
}

// This follows requirementEvidenceReport in tests/release-evidence.test.js:
// aggregate runtimeVerified is absent, while the required native capability
// record carries the typed proof and its own runtimeVerified claim.
const NATIVE_IDENTITY = {
  contractVersion: 'consumer-check-identity.v1',
  sourceFingerprint: `sha256:${'3'.repeat(64)}`,
  artifactFingerprint: `sha256:${'4'.repeat(64)}`,
  selectionFingerprint: `sha256:${'5'.repeat(64)}`,
  hostVersion: 'cursor fixture',
  configFingerprint: `sha256:${'6'.repeat(64)}`,
};
const NATIVE_LOADER_PROOF = {
  executionOrigin: 'native',
  adapterRoute: 'agent-plugin-loader',
  exit_code: 0,
  network: 'shared',
  challenge_verified: true,
  loader_attestation: true,
  session_files: ['.config/cursor/auth.json'],
};
const NATIVE_REUSE = {
  decision: 'REUSED',
  origin: { envelopeIndex: 0, surface: 'agent-plugin', slot: 'check1', checkId: 'selected-capability' },
  mismatchFields: [],
};
const REDACTED = {
  apiToken: '<redacted>',
  diagnostic: 'Authorization: <redacted>',
  summary: 'password: <redacted>',
  transcript: '<redacted>',
};

function nativeRequirementConsumerEvidence() {
  return {
    version: '0.43.0',
    stage: 'CONSUMER',
    producer: 'consumer-gate',
    adapter: { id: 'consumer-gate', version: '1.0.0' },
    planFingerprint: PLAN,
    artifactFingerprint: ARTIFACT,
    schemaVersion: 2,
    verdict: 'PASS',
    surfaceResults: [{
      surface: 'agent-plugin',
      status: 'PASS',
      adapter: { id: 'consumer-platform-probe', version: '1.0.0' },
      commands: [],
      environment: { CI: 'true' },
      artifacts: [],
      diagnostics: [],
      reasons: [],
      checkedClaims: [],
      installationEvidence: { status: 'PASS', reason: 'Selected installation contract passed.' },
      runtimeEvidence: { status: 'NOT_RUN', reason: 'No aggregate runtime claim was made.' },
      syntheticEvidence: {
        apiToken: 'wave1b-synthetic-surface-token-canary',
        diagnostic: 'Authorization: Bearer wave1b-synthetic-bearer-canary',
        summary: 'password=wave1b-synthetic-password-canary',
        transcript: '-----BEGIN PRIVATE KEY-----\nwave1b-synthetic-private-key-canary\n-----END PRIVATE KEY-----',
      },
      requirementEvidence: {
        check1: {
          id: 'selected-capability',
          host: 'cursor',
          capability: 'package-loader',
          trigger: 'explicit-native',
          reason: 'Verify only the selected capability.',
          question: 'Did the selected check pass?',
          requestedEvidenceKind: 'native',
          evidenceKind: 'native',
          authorized: true,
          checkKey: 'agent-plugin:package-loader:native',
          status: 'PASS',
          adapter: { id: 'consumer-platform-probe', version: '1.0.0' },
          nativeProof: JSON.parse(JSON.stringify(NATIVE_LOADER_PROOF)),
          identity: { ...NATIVE_IDENTITY },
          evidenceReuse: JSON.parse(JSON.stringify(NATIVE_REUSE)),
          runtimeVerified: true,
        },
      },
    }],
    acceptance: {
      verdict: 'PASS',
      requiredChecks: [
        installCheck('agent-plugin', 'Selected installation contract passed.'),
        requiredCheck('requirement.selected-capability', 'agent-plugin', 'native', 'Verify only the selected capability.', 'surfaceResults.agent-plugin.requirementEvidence.check1'),
      ],
      excludedChecks: [],
    },
  };
}

function claudeContractConsumerEvidence() {
  return {
    schemaVersion: 2,
    stage: 'CONSUMER',
    verdict: 'PASS',
    acceptance: {
      verdict: 'PASS',
      requiredChecks: [
        installCheck('claude-core', 'The selected Claude installation contract passed.'),
        requiredCheck('requirement.claude-installation', 'claude-core', 'contract', 'The selected Claude installation contract passed.', 'surfaceResults.claude-core.requirementEvidence.check1'),
      ],
      excludedChecks: [nativeExcluded('claude-core')],
    },
    surfaceResults: [{
      surface: 'claude-core',
      producerSurface: 'claude',
      status: 'NOT_RUN',
      stage: 'CONSUMER',
      producer: 'consumer-gate',
      adapter: { id: 'claude-plugin-cli', version: '1.0.0' },
      commands: [],
      environment: { network: 'disabled' },
      artifacts: [],
      diagnostics: [],
      reasons: [],
      checkedClaims: ['consumer-route'],
      installationEvidence: { status: 'PASS' },
      runtimeEvidence: { status: 'NOT_RUN' },
      requirementEvidence: {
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
          checkKey: 'claude-core:installation-contract:contract',
          status: 'PASS',
          adapter: { id: 'consumer-gate', version: '1.0.0' },
          contractEvidence: {
            status: 'PASS',
            adapterRoute: 'consumer-gate-installation',
            reason: 'Installation evidence was observed.',
            evidenceRef: 'surfaceResults.claude-core.installationEvidence',
          },
        },
      },
    }],
  };
}

function rewriteEnvelope(attempt, mutate) {
  const envelopePath = path.join(attempt.path, 'attempt.json');
  const envelope = JSON.parse(fs.readFileSync(envelopePath, 'utf8'));
  mutate(envelope);
  fs.writeFileSync(envelopePath, JSON.stringify(envelope, null, 2) + '\n');
}

const writeConsumerEvidence = (attempt, consumerEvidence) => rewriteEnvelope(attempt, (envelope) => { envelope.consumerEvidence = consumerEvidence; });

test('exact source commit and resolved tree must match the consuming checkout', () => {
  withRoot((root, checkoutRoot) => {
    const current = sourceBinding('HEAD', checkoutRoot);
    const attempt = makeAttempt(root, { checkoutRoot });
    const accepted = receipts.validateReceipt(attempt.path, {
      root: checkoutRoot,
      expectedSourceCommit: current.sourceCommit,
      expectedSourceTree: current.sourceTree,
    });
    assert.strictEqual(accepted.ok, true, accepted.errors.join('; '));

    const stale = sourceBinding('HEAD^', checkoutRoot);
    const rejected = receipts.validateReceipt(attempt.path, {
      root: checkoutRoot,
      expectedSourceCommit: stale.sourceCommit,
      expectedSourceTree: stale.sourceTree,
    });
    assert.strictEqual(rejected.ok, false);
    assert.match(rejected.errors.join('\n'), /commit|tree|current|expected/i);
  }, temporaryCleanCheckout);
});

test('receipt v1 preserves the current consumer acceptance envelope as optional evidence', () => {
  const consumerEvidence = {
    schemaVersion: 2,
    stage: 'CONSUMER',
    verdict: 'PASS',
    runtimeVerified: false,
    acceptance: { verdict: 'PASS', requiredChecks: [installCheck('codex-sync')], excludedChecks: [nativeExcluded('codex-sync')] },
    surfaceResults: [{
      surface: 'codex-sync',
      status: 'NOT_RUN',
      stage: 'CONSUMER',
      producer: 'consumer-gate',
      producerSurface: 'codex-sync',
      adapter: { id: 'codex-sync-installer', version: '1.0.0' },
      installationEvidence: { status: 'PASS' },
      runtimeEvidence: { status: 'NOT_RUN' },
    }],
  };
  withRoot((root) => {
    const attempt = makeAttempt(root, {
      ...CONSUMER,
      adapter: 'codex-sync-installer',
      surfaceResults: consumerEvidence.surfaceResults,
      consumerEvidence,
      outcome: 'PASS',
    });
    const checked = receipts.validateReceipt(attempt.path);
    assert.strictEqual(checked.ok, true, checked.errors.join('; '));
    assert.strictEqual(checked.envelope.schema, 'dhpk.harness.receipt.v1');
    assert.deepStrictEqual(checked.envelope.surfaceResults, consumerEvidence.surfaceResults);
    assert.deepStrictEqual(checked.envelope.consumerEvidence, consumerEvidence);
  });
});

test('receipt validation rejects acceptance references that do not resolve to the selected observation', () => {
  withRoot((root) => {
    const surfaceResults = [{ surface: 'codex-sync', status: 'PASS', installationEvidence: { status: 'FAIL' } }];
    const attempt = makeAttempt(root, { ...CONSUMER, surfaceResults, outcome: 'PASS' });
    writeConsumerEvidence(attempt, {
      schemaVersion: 2,
      stage: 'CONSUMER',
      verdict: 'PASS',
      acceptance: {
        verdict: 'PASS',
        requiredChecks: [{ ...installCheck('codex-sync'), evidenceRef: 'surfaceResults.cursor-sync.installationEvidence' }],
        excludedChecks: [],
      },
      surfaceResults,
    });

    const checked = receipts.validateReceipt(attempt.path);
    assert.strictEqual(checked.ok, false);
    assert.match(checked.errors.join('\n'), /acceptance|evidence|surface|reference/i);
  });
});

test('receipt validation rejects v2 installation PASS beside runtime NOT_RUN with aggregate runtimeVerified true', () => {
  withRoot((root) => {
    const attempt = makeAttempt(root, CONSUMER);
    writeConsumerEvidence(attempt, installationOnlyConsumerEvidence('NOT_RUN'));

    const rejected = receipts.validateReceipt(attempt.path);
    assert.strictEqual(rejected.ok, false);
    assert.match(rejected.errors.join('\n'), /runtimeVerified|runtime proof|runtime evidence/i);
  });
});

test('receipt validation rejects v2 aggregate runtimeVerified based only on an unrelated surface PASS', () => {
  withRoot((root) => {
    const attempt = makeAttempt(root, CONSUMER);
    writeConsumerEvidence(attempt, installationOnlyConsumerEvidence('PASS'));

    const rejected = receipts.validateReceipt(attempt.path);
    assert.strictEqual(rejected.ok, false);
    assert.match(rejected.errors.join('\n'), /runtimeVerified|runtime proof|runtime evidence/i);
  });
});

// Redacted synthetic evidence appears on the nested and top-level surface rows and never leaks.
function assertRedacted(result) {
  for (const row of [result.envelope.consumerEvidence.surfaceResults[0], result.envelope.surfaceResults[0]]) {
    assert.deepStrictEqual(row.syntheticEvidence, REDACTED);
  }
  assert.doesNotMatch(JSON.stringify(result.envelope), /wave1b-synthetic-(?:surface-token|bearer|password|private-key)-canary/);
}

test('receipt creation and replay preserve typed v2 native proof without an aggregate runtime claim', () => {
  const consumerEvidence = nativeRequirementConsumerEvidence();
  withRoot((root) => {
    const attempt = makeAttempt(root, {
      ...CONSUMER,
      adapter: 'consumer-platform-probe',
      outcome: 'PASS',
      surfaceResults: consumerEvidence.surfaceResults,
      consumerEvidence,
    });
    receipts.appendEvent(attempt, { lifecyclePhase: 'VERIFIED', outcome: 'PASS' });
    const receiptBytes = fs.readFileSync(attempt.envelopePath);
    const eventBytes = fs.readFileSync(path.join(attempt.eventsPath, '0001.json'));

    const accepted = receipts.validateReceipt(attempt.path);
    assert.strictEqual(accepted.ok, true, accepted.errors.join('; '));
    assert.strictEqual(accepted.envelope.consumerEvidence.runtimeVerified, undefined);
    assert.strictEqual(accepted.envelope.consumerEvidence.surfaceResults[0].runtimeEvidence.status, 'NOT_RUN');
    assert.strictEqual(accepted.envelope.consumerEvidence.surfaceResults[0].requirementEvidence.check1.runtimeVerified, true);
    assert.strictEqual(accepted.envelope.consumerEvidence.acceptance.requiredChecks[1].kind, 'native');
    const nestedCheck = accepted.envelope.consumerEvidence.surfaceResults[0].requirementEvidence.check1;
    const topLevelCheck = accepted.envelope.surfaceResults[0].requirementEvidence.check1;
    for (const check of [nestedCheck, topLevelCheck]) {
      assert.deepStrictEqual(check.nativeProof, NATIVE_LOADER_PROOF);
      assert.deepStrictEqual(check.identity, NATIVE_IDENTITY);
      assert.deepStrictEqual(check.evidenceReuse, NATIVE_REUSE);
      assert.strictEqual(check.runtimeVerified, true);
    }
    assertRedacted(accepted);
    assert.strictEqual(accepted.eventCount, 1);

    const replayed = receipts.validateReceipt(attempt.path);
    assert.strictEqual(replayed.ok, true, replayed.errors.join('; '));
    assert.strictEqual(replayed.eventCount, 1);
    assert.deepStrictEqual(replayed.lastEvent, accepted.lastEvent);
    assertRedacted(replayed);
    assert.deepStrictEqual(fs.readFileSync(attempt.envelopePath), receiptBytes);
    assert.deepStrictEqual(fs.readFileSync(path.join(attempt.eventsPath, '0001.json')), eventBytes);
  });
});

test('receipt creation preserves the nested adapter and evidence reference in current Claude contract evidence', () => {
  const consumerEvidence = claudeContractConsumerEvidence();
  withRoot((root) => {
    const attempt = makeAttempt(root, {
      surface: 'claude-core',
      adapter: 'claude-plugin-cli',
      stage: 'CONSUMER',
      producer: 'consumer-gate',
      surfaceResults: consumerEvidence.surfaceResults,
      consumerEvidence,
      outcome: 'PASS',
    });
    const accepted = receipts.validateReceipt(attempt.path);
    assert.strictEqual(accepted.ok, true, accepted.errors.join('; '));
    for (const row of [accepted.envelope.consumerEvidence.surfaceResults[0], accepted.envelope.surfaceResults[0]]) {
      const requirement = row.requirementEvidence.check1;
      assert.strictEqual(requirement.adapter.id, 'consumer-gate');
      assert.strictEqual(requirement.contractEvidence.evidenceRef, 'surfaceResults.claude-core.installationEvidence');
      assert.strictEqual(requirement.contractEvidence.adapterRoute, 'consumer-gate-installation');
    }
  });
});

test('current consumer evidence rejects unsafe nested values before creating an attempt', () => {
  const createEvidence = () => {
    const evidence = installationOnlyConsumerEvidence('PASS');
    evidence.runtimeVerified = false;
    return evidence;
  };
  const unsafeInputs = [
    ['cycle', (evidence) => {
      evidence.surfaceResults[0].unsafePayload = {};
      evidence.surfaceResults[0].unsafePayload.self = evidence.surfaceResults[0].unsafePayload;
    }],
    ['nested getter', (evidence, state) => {
      Object.defineProperty(evidence.surfaceResults[0], 'unsafeValue', {
        enumerable: true,
        get() {
          state.getterCalls += 1;
          return 'wave1b-private-getter-canary';
        },
      });
    }],
    ['oversized string', (evidence) => {
      evidence.surfaceResults[0].unsafePayload = 'x'.repeat(16_385);
    }],
    ...['__proto__', 'constructor', 'prototype'].map((key) => [key, (evidence) => {
      Object.defineProperty(evidence.surfaceResults[0], key, {
        configurable: true,
        enumerable: true,
        value: 'unsafe-property-canary',
        writable: true,
      });
    }]),
  ];

  for (const [label, mutate] of unsafeInputs) {
    withRoot((root) => {
      const state = { getterCalls: 0 };
      const evidence = createEvidence();
      mutate(evidence, state);
      const error = thrown(() => makeAttempt(root, { consumerEvidence: evidence }));
      assert.ok(error, `${label} must be rejected`);
      assert.match(error.message, /consumer evidence/i);
      assert.doesNotMatch(error.message, /wave1b-private-getter-canary|unsafeValue|unsafe-property-canary/);
      assert.strictEqual(state.getterCalls, 0, `${label} getter must not be invoked`);
      assert.strictEqual(fs.existsSync(path.join(root, 'task-identity', 'attempt-1')), false, `${label} must reject before receipt creation`);
    });
  }

  withRoot((root) => {
    const state = { schemaGetterCalls: 0 };
    const evidence = createEvidence();
    delete evidence.schemaVersion;
    Object.defineProperty(evidence, 'schemaVersion', {
      configurable: true,
      enumerable: true,
      get() {
        state.schemaGetterCalls += 1;
        return 2;
      },
    });
    const error = thrown(() => makeAttempt(root, { consumerEvidence: evidence }));
    assert.ok(error, 'schemaVersion accessor must be rejected');
    assert.match(error.message, /consumer evidence/i);
    assert.doesNotMatch(error.message, /schemaVersion|wave1b/);
    assert.strictEqual(state.schemaGetterCalls, 0);
    assert.strictEqual(fs.existsSync(path.join(root, 'task-identity', 'attempt-1')), false);
  });
});

// Persists `payload` inside current consumer evidence and returns what was stored.
function persistPayload(payload) {
  return withRoot((root) => {
    const consumerEvidence = { ...installationOnlyConsumerEvidence('PASS'), runtimeVerified: false };
    consumerEvidence.surfaceResults[0].payload = payload;
    const attempt = makeAttempt(root, { consumerEvidence });
    return JSON.parse(fs.readFileSync(attempt.envelopePath, 'utf8')).consumerEvidence.surfaceResults[0].payload;
  });
}

function assertUnsafePayload(label, payload) {
  const error = thrown(() => persistPayload(payload));
  assert.ok(error, `${label} must be rejected`);
  assert.strictEqual(error.message, 'harness receipt: consumer evidence rejected (CURRENT_EVIDENCE_UNSAFE_JSON)', label);
}

const withProperty = (target, key, descriptor) => Object.defineProperty(target, key, { configurable: true, enumerable: true, ...descriptor });
const nested = (levels) => (levels === 0 ? {} : { next: nested(levels - 1) });
const filled = (length, value) => Array.from({ length }, () => value);
const keyed = (length) => Object.fromEntries(Array.from({ length }, (_, index) => [`k${index}`, 1]));

test('current consumer evidence rejects symbols, hidden properties, and non-plain containers', () => {
  const customArray = ['value'];
  Object.setPrototypeOf(customArray, { custom: true });
  const cases = {
    'symbol key': { visible: 'ok', [Symbol('hidden')]: 'secret' },
    'non-enumerable property': withProperty({}, 'hidden', { value: 'secret', enumerable: false }),
    'custom object prototype': Object.assign(Object.create({ inherited: true }), { visible: 'ok' }),
    'custom array prototype': customArray,
    'sparse array': new Array(1),
    'array with an extra property': Object.assign(['value'], { extra: true }),
    'sparse array with an extra property': Object.assign(new Array(1), { extra: true }),
    'non-enumerable array index': withProperty([], '0', { value: 'secret', enumerable: false }),
    // Validation covers values that redaction would replace anyway.
    'unsafe value under a sensitive key': { token: { value: 1n } },
  };
  for (const [label, payload] of Object.entries(cases)) assertUnsafePayload(label, payload);
});

test('current consumer evidence rejects hostile proxies and never runs accessors', () => {
  let getterCalls = 0;
  const get = () => { getterCalls += 1; return 'must-not-be-read'; };
  const deny = () => { throw new Error('descriptor enumeration denied'); };
  const guarded = withProperty({}, 'value', { get });
  const reportedLength = (value) => new Proxy([], {
    getOwnPropertyDescriptor(target, key) {
      return { ...Reflect.getOwnPropertyDescriptor(target, key), value };
    },
  });
  assertUnsafePayload('array index getter', withProperty([], '0', { get }));
  assertUnsafePayload('ownKeys trap', new Proxy(guarded, { ownKeys: deny }));
  assertUnsafePayload('descriptor trap', new Proxy(guarded, { getOwnPropertyDescriptor: deny }));
  assertUnsafePayload('prototype trap', new Proxy({}, { getPrototypeOf: deny }));
  for (const length of ['private marker', -1, 0.5]) assertUnsafePayload(`reported length ${length}`, reportedLength(length));
  assert.strictEqual(getterCalls, 0);
});

test('current consumer evidence bounds huge sparse arrays before allocation', () => {
  const sparse = [];
  sparse.length = 100_000_000;
  const originalFrom = Array.from;
  let largest = 0;
  Array.from = function guardedFrom(arrayLike, ...args) {
    const { length } = arrayLike;
    if (length > 200) {
      largest = length;
      throw new Error('unbounded array materialization');
    }
    return Reflect.apply(originalFrom, this, [arrayLike, ...args]);
  };
  try {
    assertUnsafePayload('huge sparse array', sparse);
  } finally {
    Array.from = originalFrom;
  }
  assert.strictEqual(largest, 0);
});

test('current consumer evidence accepts values at each bound and rejects values past it', () => {
  // The payload itself sits at depth 3 of the 12 allowed levels.
  const bounds = {
    depth: [nested(9), nested(10)],
    'object keys': [keyed(200), keyed(201)],
    'array length': [filled(200, 1), filled(201, 1)],
    'string bytes': ['x'.repeat(16_384), 'x'.repeat(16_385)],
    'multi-byte string': ['é'.repeat(8_192), 'é'.repeat(8_193)],
    'key bytes': [{ ['k'.repeat(4_096)]: 1 }, { ['k'.repeat(4_097)]: 1 }],
    nodes: [[filled(200, filled(200, 1))], filled(2, filled(200, filled(200, 1)))],
    'total bytes': [filled(200, 'x'.repeat(16_384)), filled(2, filled(200, 'x'.repeat(16_384)))],
  };
  for (const [label, [allowed, rejected]] of Object.entries(bounds)) {
    assert.strictEqual(thrown(() => persistPayload(allowed)), null, `${label} at the bound must be accepted`);
    assertUnsafePayload(label, rejected);
  }
});

test('current consumer evidence copies shared references and null-prototype records', () => {
  const shared = { nested: { value: 1 } };
  const record = Object.assign(Object.create(null), { visible: 'ok' });
  assert.deepStrictEqual(persistPayload({ left: shared, right: shared, record }), {
    left: { nested: { value: 1 } },
    right: { nested: { value: 1 } },
    record: { visible: 'ok' },
  });
});

test('current consumer evidence keeps only canonical numeric model-token metrics', () => {
  const cost = (modelTokens, schema = 'dhpk.accepted-outcome-cost.v1') => ({
    acceptedOutcomeCost: { schema, metrics: { modelTokens, apiToken: 'secret' } },
  });
  const persistedTokens = (payload) => {
    const { metrics } = persistPayload(payload).acceptedOutcomeCost;
    assert.strictEqual(metrics.apiToken, '<redacted>');
    return metrics.modelTokens;
  };
  assert.strictEqual(persistedTokens(cost(1200)), 1200);
  assert.strictEqual(persistedTokens(cost(0)), 0);
  assert.strictEqual(persistedTokens(cost(null)), null);
  for (const unsafe of ['secret-token-value', -1, 1.5, { value: 1 }]) assert.strictEqual(persistedTokens(cost(unsafe)), '<redacted>');
  assert.strictEqual(persistedTokens(cost(1200, 'dhpk.accepted-outcome-cost.v2')), '<redacted>');
  assert.deepStrictEqual(persistPayload({
    schema: 'dhpk.accepted-outcome-cost.v1',
    metrics: { modelTokens: 2400, unavailableModelTokens: null },
    modelTokens: 1,
  }), {
    schema: 'dhpk.accepted-outcome-cost.v1',
    metrics: { modelTokens: '<redacted>', unavailableModelTokens: '<redacted>' },
    modelTokens: '<redacted>',
  });
});

test('receipt validation preserves historical non-v2 runtimeVerified compatibility', () => {
  const consumerEvidence = {
    stage: 'CONSUMER',
    verdict: 'PASS',
    runtimeVerified: true,
    surfaceResults: [{
      surface: 'codex-sync',
      status: 'PASS',
      stage: 'CONSUMER',
      producer: 'consumer-gate',
      adapter: { id: 'codex-sync-installer', version: '1.0.0' },
      commands: [],
      environment: { network: 'disabled' },
      artifacts: [],
      diagnostics: [],
      reasons: [],
      checkedClaims: ['consumer-route'],
    }],
  };
  withRoot((root) => {
    const attempt = makeAttempt(root, {
      ...CONSUMER,
      adapter: 'codex-sync-installer',
      surfaceResults: consumerEvidence.surfaceResults,
      consumerEvidence,
      outcome: 'PASS',
    });

    const accepted = receipts.validateReceipt(attempt.path);
    assert.strictEqual(accepted.ok, true, accepted.errors.join('; '));
    assert.strictEqual(accepted.envelope.consumerEvidence.runtimeVerified, true);
    assert.strictEqual(accepted.envelope.consumerEvidence.schemaVersion, undefined);
  });
});

test('final target receipt identity must match the checkout independently of generated-input identity', () => {
  withRoot((root, checkoutRoot) => {
    const current = sourceBinding('HEAD', checkoutRoot);
    const generated = sourceBinding('HEAD^', checkoutRoot);
    const attempt = identityAttempt(root, 'task-target', current, {
      generatedFromCommit: generated.sourceCommit,
      generatedFromTree: generated.sourceTree,
      targetCommit: current.sourceCommit,
      targetTree: current.sourceTree,
      worktree: receipts.resolveGitWorktree(checkoutRoot),
    });
    const validated = receipts.validateReceipt(attempt.path, { root: checkoutRoot });
    assert.strictEqual(validated.ok, true, validated.errors?.join('; '));

    rewriteEnvelope(attempt, (tampered) => {
      tampered.targetCommit = generated.sourceCommit;
      tampered.targetTree = generated.sourceTree;
    });
    const rejected = receipts.validateReceipt(attempt.path, { root: checkoutRoot });
    assert.strictEqual(rejected.ok, false);
    assert.match(rejected.errors.join('\n'), /target (commit|tree)|current checkout/i);
  }, temporaryCleanCheckout);
});

test('generated-input commit and tree must be a matching pair', () => {
  withRoot((root, checkoutRoot) => {
    const current = sourceBinding('HEAD', checkoutRoot);
    const generated = sourceBinding('HEAD^', checkoutRoot);
    const target = { targetCommit: current.sourceCommit, targetTree: current.sourceTree, worktree: 'DIRTY' };
    const attempt = identityAttempt(root, 'task-generated-pair', current, {
      generatedFromCommit: generated.sourceCommit,
      generatedFromTree: current.sourceTree,
      ...target,
    });
    const mismatchedTree = receipts.validateReceipt(attempt.path, { root: checkoutRoot });
    assert.strictEqual(mismatchedTree.ok, false);
    assert.match(mismatchedTree.errors.join('\n'), /generated|tree|commit/i);

    const missingTree = identityAttempt(root, 'task-generated-pair-missing', current, { generatedFromCommit: generated.sourceCommit, ...target });
    const missing = receipts.validateReceipt(missingTree.path, { root: checkoutRoot });
    assert.strictEqual(missing.ok, false);
    assert.match(missing.errors.join('\n'), /generated.*tree|pair|missing/i);
  }, temporaryCleanCheckout);
});

test('receipt validation rejects a forged CLEAN declaration on a dirty checkout', () => {
  withRoot((root, checkoutRoot) => {
    const current = sourceBinding('HEAD', checkoutRoot);
    const attempt = identityAttempt(
      root,
      'task-forged-clean',
      current,
      { targetCommit: current.sourceCommit, targetTree: current.sourceTree, worktree: 'CLEAN' },
      { outcome: 'COMPLETE', lifecyclePhase: 'COMPLETE' },
    );
    const rejected = receipts.validateReceipt(attempt.path, { root: checkoutRoot });
    assert.strictEqual(rejected.ok, false);
    assert.match(rejected.errors.join('\n'), /worktree|clean|dirty/i);
  }, temporaryDirtyCheckout);
});

test('plan, artifact, and strong identity bindings reject foreign evidence', () => {
  withRoot((root) => {
    const attempt = makeAttempt(root);
    const expected = {
      taskId: 'task-identity',
      attemptId: 'attempt-1',
      scopeId: 'scope-1',
      diffId: 'diff-1',
      sessionId: 'session-1',
      dispatch: { wave: 1, dispatchId: 'dispatch-1' },
      planFingerprint: PLAN,
      artifactFingerprint: ARTIFACT,
      surface: 'agent-plugin',
      adapter: 'codex-sync',
      stage: 'verify',
      producer: 'harness-test',
    };
    const errorsFor = (changes) => receipts.validateReceipt(attempt.path, { expectedIdentity: { ...expected, ...changes } }).errors;
    assert.deepStrictEqual(errorsFor({}), []);
    assert.deepStrictEqual(errorsFor({ artifactFingerprint: FOREIGN }), ["identity field 'artifactFingerprint' does not match"]);
    assert.deepStrictEqual(errorsFor({ sessionId: 'foreign-session' }), ["identity field 'sessionId' does not match"]);
    assert.deepStrictEqual(errorsFor({ baseCommit: 'a'.repeat(40) }), ["identity field 'baseCommit' is missing"]);
    // Case is normalized only for digest fields.
    assert.deepStrictEqual(errorsFor({ sourceCommit: attempt.envelope.sourceCommit.toUpperCase() }), []);
    assert.deepStrictEqual(errorsFor({ sessionId: 'Session-1' }), ["identity field 'sessionId' does not match"]);
  });
});

test('readiness revalidates artifact bytes instead of trusting a marker or mtime', () => {
  withRoot((root) => {
    const artifactPath = path.join(root, 'artifact.txt');
    fs.writeFileSync(artifactPath, 'artifact-v1');
    const reference = {
      path: artifactPath,
      fingerprint: 'sha256:d25252040204953b4a9926344bf5de38d5bbd36d01e71eb25b4c68a535f99248',
    };
    const attempt = makeAttempt(root);
    const check = () => receipts.validateReceipt(attempt.path, { byteReferences: [reference] });
    assert.deepStrictEqual(check().errors, []);
    fs.writeFileSync(artifactPath, 'artifact-v2');
    const stale = check();
    assert.strictEqual(stale.ok, false);
    assert.match(stale.errors.join('\n'), /digest|fingerprint|modified|stale/i);
  });
});

test('lifecycle transitions are forward-only and keep outcome separate', () => {
  withRoot((root) => {
    const attempt = makeAttempt(root);
    for (const [lifecyclePhase, outcome] of [['PLANNED', 'PASS'], ['RED', 'FAIL'], ['GREEN', 'PASS'], ['REFACTOR', 'PASS'], ['VERIFIED', 'PASS']]) {
      receipts.appendEvent(attempt, { lifecyclePhase, outcome });
    }
    const complete = receipts.appendEvent(attempt, { lifecyclePhase: 'COMPLETE', outcome: 'COMPLETE' });
    assert.strictEqual(complete.lifecyclePhase, 'COMPLETE');
    assert.strictEqual(complete.outcome, 'COMPLETE');
    assert.throws(() => receipts.appendEvent(attempt, { lifecyclePhase: 'GREEN', outcome: 'PASS' }), /transition|monotonic|backward|terminal/i);
    assert.strictEqual(receipts.validateReceipt(attempt.path).ok, true);
  });
});

test('failed current surface serialization does not reserve the operation key', () => {
  const operationKey = 'publish:agent-plugin:surface-retry';
  withRoot((root) => {
    const unsafeSurfaceResults = nativeRequirementConsumerEvidence().surfaceResults;
    unsafeSurfaceResults[0].unsafePayload = {};
    unsafeSurfaceResults[0].unsafePayload.self = unsafeSurfaceResults[0].unsafePayload;

    assert.throws(() => makeAttempt(root, {
      consumerEvidence: nativeRequirementConsumerEvidence(),
      surfaceResults: unsafeSurfaceResults,
      operationKey,
    }), /CURRENT_EVIDENCE_UNSAFE_JSON/i);
    assert.deepStrictEqual(fs.readdirSync(root), []);

    const retry = makeAttempt(root, {
      attemptId: 'attempt-2',
      operationKey,
      consumerEvidence: nativeRequirementConsumerEvidence(),
      surfaceResults: nativeRequirementConsumerEvidence().surfaceResults,
    });
    assert.strictEqual(receipts.findAttemptByOperationKey(root, operationKey).attemptId, 'attempt-2');
    assert.strictEqual(receipts.validateReceipt(retry.path).ok, true);
  });
});

test('operation keys are idempotent and retries preserve prior identity and backup references', () => {
  withRoot((root) => {
    const first = makeAttempt(root, {
      operationKey: 'publish:agent-plugin:1',
      backupReference: { path: '/runtime/backups/agent-plugin-1', fingerprint: ARTIFACT },
    });
    const found = receipts.findAttemptByOperationKey(root, 'publish:agent-plugin:1');
    assert.strictEqual(found.attemptId, 'attempt-1');
    assert.deepStrictEqual(first.envelope.backupReference, {
      path: '/runtime/backups/agent-plugin-1',
      fingerprint: ARTIFACT,
    });
    assert.throws(() => makeAttempt(root, {
      attemptId: 'attempt-2',
      operationKey: 'publish:agent-plugin:1',
    }), /operation|idempot|existing|replay/i);

    const retry = makeAttempt(root, {
      attemptId: 'attempt-2',
      operationKey: 'publish:agent-plugin:2',
      retryOf: { taskId: first.envelope.taskId, attemptId: first.envelope.attemptId },
    });
    assert.deepStrictEqual(retry.envelope.retryOf, { taskId: 'task-identity', attemptId: 'attempt-1' });
    assert.strictEqual(receipts.validateReceipt(retry.path).ok, true);
  });
});

run('harness-receipt-identity-lifecycle');
