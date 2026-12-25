'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const primitives = require('../scripts/lib/receipt-primitives');
const harness = require('../scripts/lib/harness-receipt');

test('canonical JSON and SHA-256 preserve the established byte contract', () => {
  const canonical = primitives.canonicalJson({ b: 2, a: 1 });
  assert.strictEqual(canonical, '{"a":1,"b":2}');
  assert.strictEqual(
    primitives.sha256(canonical),
    '43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777'
  );
  assert.notStrictEqual(primitives.sha256(Buffer.from([0x80])), primitives.sha256(Buffer.from([0x81])));
});

test('identity comparison remains case-normalized only for digest fields', () => {
  const expected = { sourceCommit: 'A'.repeat(40), sessionId: 'Session-A' };
  assert.strictEqual(primitives.compareIdentity(expected, {
    sourceCommit: 'a'.repeat(40),
    sessionId: 'Session-A',
  }).ok, true);
  assert.strictEqual(primitives.compareIdentity(expected, {
    sourceCommit: 'a'.repeat(40),
    sessionId: 'session-a',
  }).ok, false);
});

test('redaction removes credential values before persistence', () => {
  const marker = 'RECEIPT_PRIMITIVE_SECRET_12345678901234567890';
  const value = primitives.redact({
    token: marker,
    privateKey: marker,
    setCookie: marker,
    neutral: `-----BEGIN PRIVATE KEY-----\n${marker}`,
    note: `Authorization: Bearer ${marker}`,
  });
  assert.doesNotMatch(JSON.stringify(value), new RegExp(marker));
  assert.match(JSON.stringify(value), /redacted/i);
});

test('evidence redaction preserves only numeric canonical model-token metrics', () => {
  const value = primitives.redactEvidence({
    acceptedOutcomeCost: {
      schema: 'dhpk.accepted-outcome-cost.v1',
      metrics: { modelTokens: 1200 },
    },
    metrics: { modelTokens: 2400, unavailableModelTokens: null },
    modelTokens: 'secret-token-value',
    apiToken: 'secret-api-token',
  });
  assert.strictEqual(value.acceptedOutcomeCost.metrics.modelTokens, 1200);
  assert.strictEqual(value.metrics.modelTokens, '<redacted>');
  assert.strictEqual(value.metrics.unavailableModelTokens, '<redacted>');
  assert.strictEqual(value.modelTokens, '<redacted>');
  assert.strictEqual(value.apiToken, '<redacted>');
});

test('evidence redaction is descriptor-safe and bounded without losing private-material protection', () => {
  const marker = 'RECEIPT_REDACTION_SECRET_1234567890';
  let invoked = false;
  const accessor = {};
  Object.defineProperty(accessor, 'value', {
    enumerable: true,
    get: () => {
      invoked = true;
      return marker;
    },
  });
  const symbolValue = { visible: marker };
  symbolValue[Symbol('secret')] = marker;
  const sparse = [];
  sparse.length = 1;
  const oversized = Array.from({ length: 201 }, () => 'entry');
  const deep = {};
  let cursor = deep;
  for (let index = 0; index < 14; index += 1) {
    cursor.next = {};
    cursor = cursor.next;
  }
  const value = primitives.redactEvidence({
    accessor,
    symbolValue,
    sparse,
    oversized,
    deep,
    privateKey: `-----BEGIN PRIVATE KEY-----\n${marker}`,
    acceptedOutcomeCost: {
      schema: 'dhpk.accepted-outcome-cost.v1',
      metrics: { modelTokens: 1200 },
    },
  });
  assert.strictEqual(invoked, false);
  assert.strictEqual(value.accessor.value, '<redacted>');
  assert.strictEqual(value.symbolValue, '<redacted>');
  assert.strictEqual(value.sparse, '<redacted>');
  assert.strictEqual(value.oversized, '<redacted>');
  let truncated = value.deep;
  for (let index = 0; index < 12; index += 1) truncated = truncated.next;
  assert.strictEqual(truncated, '<truncated>');
  assert.strictEqual(value.privateKey, '<redacted>');
  assert.strictEqual(value.acceptedOutcomeCost.metrics.modelTokens, 1200);
  assert.doesNotMatch(JSON.stringify(value), new RegExp(marker));
});

test('redaction rejects length-one array with extra property and missing index without value leak', () => {
  const marker = 'WRITER_E_ARRAY_PROPERTY_PRIVATE_MARKER';
  const safeArray = primitives.redactEvidence(['safe']);
  assert.deepStrictEqual(safeArray, ['safe']);

  const value = [];
  value.length = 1;
  Object.defineProperty(value, 'privateMarker', {
    configurable: true,
    enumerable: true,
    value: marker,
  });
  const redacted = primitives.redactEvidence(value);

  assert.strictEqual(value.length, 1);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(value, '0'), false);
  assert.strictEqual(redacted, '<redacted>');
  assert.doesNotMatch(JSON.stringify(redacted), new RegExp(marker));
});

test('evidence redaction replaces non-enumerable array indexes and never invokes index getters', () => {
  const marker = 'WRITER_E_NON_ENUMERABLE_ARRAY_INDEX_PRIVATE_MARKER';
  const safeArray = primitives.redactEvidence(['safe']);
  assert.deepStrictEqual(safeArray, ['safe']);

  let getterInvoked = false;
  const accessorArray = [];
  Object.defineProperty(accessorArray, '0', {
    configurable: true,
    enumerable: true,
    get() {
      getterInvoked = true;
      return marker;
    },
  });
  const accessorRedacted = primitives.redactEvidence(accessorArray);
  assert.deepStrictEqual(accessorRedacted, ['<redacted>']);
  assert.strictEqual(getterInvoked, false);

  const nonEnumerableArray = [];
  Object.defineProperty(nonEnumerableArray, '0', {
    configurable: true,
    enumerable: false,
    writable: true,
    value: marker,
  });
  const nonEnumerableRedacted = primitives.redactEvidence(nonEnumerableArray);
  assert.strictEqual(nonEnumerableArray.length, 1);
  assert.deepStrictEqual(nonEnumerableRedacted, ['<redacted>']);
  assert.doesNotMatch(JSON.stringify(nonEnumerableRedacted), new RegExp(marker));
});

test('evidence redaction fails closed when Proxy ownKeys enumeration throws', () => {
  const marker = 'WRITER_E_PROXY_PRIVATE_MARKER';
  const safeValue = primitives.redactEvidence({ value: 'safe' });
  assert.deepStrictEqual(safeValue, { value: 'safe' });

  let getterInvoked = false;
  const target = {};
  Object.defineProperty(target, 'privateMarker', {
    configurable: true,
    enumerable: true,
    get() {
      getterInvoked = true;
      return marker;
    },
  });
  const proxy = new Proxy(target, {
    ownKeys() {
      throw new Error('descriptor enumeration denied');
    },
  });
  const redacted = primitives.redactEvidence(proxy);

  assert.strictEqual(redacted, '<redacted>');
  assert.strictEqual(getterInvoked, false);
  assert.doesNotMatch(JSON.stringify(redacted), new RegExp(marker));
});

test('evidence redaction fails closed when Proxy property descriptor enumeration throws', () => {
  const marker = 'WRITER_E_PROXY_DESCRIPTOR_PRIVATE_MARKER';
  const safeValue = primitives.redactEvidence({ value: 'safe' });
  assert.deepStrictEqual(safeValue, { value: 'safe' });

  let getterInvoked = false;
  const target = {};
  Object.defineProperty(target, 'privateMarker', {
    configurable: true,
    enumerable: true,
    get() {
      getterInvoked = true;
      return marker;
    },
  });
  const proxy = new Proxy(target, {
    ownKeys() {
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor() {
      throw new Error('descriptor enumeration denied');
    },
  });
  const redacted = primitives.redactEvidence(proxy);

  assert.strictEqual(redacted, '<redacted>');
  assert.strictEqual(getterInvoked, false);
  assert.doesNotMatch(JSON.stringify(redacted), new RegExp(marker));
});

test('evidence redaction rejects a Proxy-reported string array length', () => {
  const safeArray = primitives.redactEvidence(['safe']);
  assert.deepStrictEqual(safeArray, ['safe']);

  const proxyWithReportedLength = (reportedLength) => new Proxy([], {
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      return key === 'length' && descriptor
        ? { ...descriptor, value: reportedLength }
        : descriptor;
    },
  });
  assert.strictEqual(primitives.redactEvidence(proxyWithReportedLength('private marker')), '<redacted>');
});

test('evidence redaction rejects a Proxy-reported negative array length', () => {
  const safeArray = primitives.redactEvidence(['safe']);
  assert.deepStrictEqual(safeArray, ['safe']);

  const proxy = new Proxy([], {
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      return key === 'length' && descriptor ? { ...descriptor, value: -1 } : descriptor;
    },
  });
  assert.strictEqual(primitives.redactEvidence(proxy), '<redacted>');
});

test('evidence redaction rejects a Proxy-reported fractional array length', () => {
  const safeArray = primitives.redactEvidence(['safe']);
  assert.deepStrictEqual(safeArray, ['safe']);

  const proxy = new Proxy([], {
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      return key === 'length' && descriptor ? { ...descriptor, value: 0.5 } : descriptor;
    },
  });
  assert.strictEqual(primitives.redactEvidence(proxy), '<redacted>');
});

test('evidence redaction rejects a legal Proxy array with 201 descriptor-backed indexes', () => {
  const safeArray = primitives.redactEvidence(Array.from({ length: 200 }, () => 'safe'));
  assert.strictEqual(safeArray.length, 200);
  assert.strictEqual(safeArray[199], 'safe');

  const virtualIndexes = Array.from({ length: 201 }, (_, index) => String(index));
  const largeProxy = new Proxy([], {
    ownKeys: () => ['length', ...virtualIndexes],
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      if (key === 'length' && descriptor) return { ...descriptor, value: 201 };
      if (virtualIndexes.includes(key)) {
        return { value: 'safe', writable: true, enumerable: true, configurable: true };
      }
      return descriptor;
    },
  });

  const descriptors = Object.getOwnPropertyDescriptors(largeProxy);
  assert.strictEqual(descriptors.length.value, 201);
  assert.strictEqual(Object.keys(descriptors).length, 202);
  assert.strictEqual(primitives.redactEvidence(largeProxy), '<redacted>');
});

test('evidence redaction bounds huge sparse arrays before allocation or getter access', () => {
  const sparse = [];
  let getterInvoked = false;
  Object.defineProperty(sparse, '0', {
    configurable: true,
    enumerable: true,
    get() {
      getterInvoked = true;
      return 'must-not-be-read';
    },
  });
  sparse.length = 100_000_000;
  const originalFrom = Array.from;
  let attemptedLength = null;
  Array.from = function guardedFrom(arrayLike, ...args) {
    attemptedLength = arrayLike && arrayLike.length;
    if (attemptedLength > 200) throw new Error('unbounded array materialization');
    return Reflect.apply(originalFrom, this, [arrayLike, ...args]);
  };
  try {
    assert.strictEqual(primitives.redactEvidence(sparse), '<redacted>');
  } finally {
    Array.from = originalFrom;
  }
  assert.strictEqual(attemptedLength, null);
  assert.strictEqual(getterInvoked, false);
});

test('immutable writes never replace an existing claim', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-receipt-primitives-'));
  const file = path.join(root, 'claims', 'claim.json');
  try {
    primitives.writeImmutable(file, 'first\n');
    assert.throws(() => primitives.writeImmutable(file, 'second\n'), /refusing to overwrite/);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'first\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('physical-root immutable writes reject an ancestor swap before opening the temporary file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-receipt-primitives-physical-root-'));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-receipt-primitives-outside-'));
  const directory = path.join(root, 'claims');
  const outsideDirectory = path.join(outsideRoot, 'claims');
  const file = path.join(directory, 'claim.json');
  const backup = `${directory}.security-test-backup`;
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.mkdirSync(outsideDirectory, { mode: 0o700 });
  const originalOpenSync = fs.openSync;
  let swapped = false;
  let thrown = null;
  fs.openSync = (target, ...args) => {
    if (!swapped && typeof target === 'string'
      && path.resolve(path.dirname(target)) === path.resolve(directory)
      && path.basename(target).startsWith(`${path.basename(file)}.`)
      && path.basename(target).endsWith('.tmp')) {
      fs.renameSync(directory, backup);
      fs.symlinkSync(outsideDirectory, directory, 'dir');
      swapped = true;
    }
    return originalOpenSync(target, ...args);
  };
  try {
    try {
      primitives.writeImmutable(file, 'must-stay-inside\n', { physicalRoot: root });
    } catch (error) {
      thrown = error;
    }
  } finally {
    fs.openSync = originalOpenSync;
    if (swapped) {
      fs.unlinkSync(directory);
      fs.renameSync(backup, directory);
    }
  }
  try {
    assert.ok(swapped, 'the pre-link ancestor swap seam was not exercised');
    assert.ok(thrown, 'a physical-root ancestor swap must fail closed');
    assert.strictEqual(fs.existsSync(path.join(outsideDirectory, 'claim.json')), false);
    assert.strictEqual(fs.existsSync(file), false);
    assert.strictEqual(fs.readdirSync(outsideDirectory).length, 0);
    assert.strictEqual(fs.lstatSync(directory).isSymbolicLink(), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('sequenced JSON replay owns ordering, digest, and predecessor verification', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-receipt-replay-'));
  const issues = [];
  const writeRecord = (sequence, previousChain, payload) => {
    const digest = primitives.sha256(primitives.canonicalJson(payload));
    const chain = primitives.sha256(`${previousChain}${digest}`);
    fs.writeFileSync(path.join(root, `${String(sequence).padStart(4, '0')}.json`), JSON.stringify({
      sequence,
      previousChain,
      payload,
      digest,
      chain,
    }));
    return chain;
  };
  try {
    const firstChain = writeRecord(1, '', { status: 'PLANNED' });
    const finalChain = writeRecord(2, firstChain, { status: 'COMPLETE' });
    const replayed = primitives.replayJsonSequence({
      directory: root,
      includeName: (name) => /^\d{4}\.json$/.test(name),
      expectedName: (sequence) => `${String(sequence).padStart(4, '0')}.json`,
      initialChain: '',
      validateRecord: (record, context) => {
        if (record.sequence !== context.sequence) context.report({ type: 'SEQUENCE' });
      },
      payloadForDigest: (record) => record.payload,
      digestForPayload: (payload) => primitives.sha256(primitives.canonicalJson(payload)),
      storedDigest: (record) => record.digest,
      previousChain: (record) => record.previousChain,
      chainFor: (previous, digest) => primitives.sha256(`${previous}${digest}`),
      storedChain: (record) => record.chain,
      onIssue: (issue) => issues.push(issue),
    });
    assert.deepStrictEqual(issues, []);
    assert.strictEqual(replayed.recordCount, 2);
    assert.strictEqual(replayed.chainDigest, finalChain);

    const secondPath = path.join(root, '0002.json');
    const second = JSON.parse(fs.readFileSync(secondPath, 'utf8'));
    second.previousChain = 'tampered';
    fs.writeFileSync(secondPath, JSON.stringify(second));
    primitives.replayJsonSequence({
      directory: root,
      expectedName: (sequence) => `${String(sequence).padStart(4, '0')}.json`,
      initialChain: '',
      payloadForDigest: (record) => record.payload,
      digestForPayload: (payload) => primitives.sha256(primitives.canonicalJson(payload)),
      storedDigest: (record) => record.digest,
      previousChain: (record) => record.previousChain,
      chainFor: (previous, digest) => primitives.sha256(`${previous}${digest}`),
      storedChain: (record) => record.chain,
      onIssue: (issue) => issues.push(issue),
    });
    assert.ok(issues.some((issue) => issue.type === 'PREVIOUS_CHAIN'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('process locks reclaim only dead owners and require ownership to release', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-receipt-lease-'));
  const file = path.join(root, 'lease.json');
  const options = {
    file,
    pid: 101,
    isProcessAlive: () => true,
    conflictError: () => new Error('active lease'),
    unavailableError: () => new Error('lease unavailable'),
    ownershipError: () => new Error('foreign lease'),
  };
  try {
    assert.strictEqual(primitives.acquireProcessLock(options), true);
    assert.throws(() => primitives.acquireProcessLock({ ...options, pid: 202 }), /active lease/);
    assert.throws(() => primitives.releaseProcessLock({ ...options, pid: 202 }), /foreign lease/);
    assert.strictEqual(fs.existsSync(file), true);
    assert.strictEqual(primitives.releaseProcessLock(options), true);
    primitives.writeImmutable(file, '303\n');
    assert.strictEqual(primitives.acquireProcessLock({
      ...options,
      pid: 202,
      isProcessAlive: (owner) => owner !== 303,
    }), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('harness receipt remains a compatibility facade for extracted primitives', () => {
  for (const name of [
    'sha256', 'canonicalJson', 'redact', 'compareIdentity',
    'fingerprintForBytes', 'fingerprintDirectory', 'revalidateBytes',
    'replayJsonSequence', 'acquireProcessLock', 'releaseProcessLock',
    'resolveGitTree', 'resolveGitCommit', 'resolveGitBinding', 'resolveGitWorktree',
    'validateGitBinding',
  ]) {
    assert.strictEqual(harness[name], primitives[name], `${name} compatibility export drifted`);
  }
});

// Characterization pins recorded from the implementation that existed before
// the digest helpers moved to scripts/lib/content-fingerprint.js. They must not
// change: harness receipts persist these values.
test('sha256 pins published vectors for strings, empty input, and raw bytes', () => {
  assert.strictEqual(primitives.sha256(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.strictEqual(primitives.sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.strictEqual(primitives.sha256('é'), primitives.sha256(Buffer.from('é', 'utf8')));
  assert.strictEqual(primitives.sha256(Buffer.from([0x80])), '76be8b528d0075f7aae98d6fa57a6d3c83ae480a8469e668d7b0af968995ac71');
});

test('canonicalJson pins deep key sorting, array order, null, and dropped undefined', () => {
  assert.strictEqual(
    primitives.canonicalJson({ z: [{ y: 1, x: [3, { b: 1, a: 2 }] }], a: null, 'é': '€', u: undefined }),
    '{"a":null,"z":[{"x":[3,{"a":2,"b":1}],"y":1}],"é":"€"}',
  );
  assert.strictEqual(primitives.canonicalJson([]), '[]');
  assert.strictEqual(primitives.canonicalJson('x'), '"x"');
});

// 原 fixture 的大小寫同名檔案無法跨平台共存，改用不衝突的磁碟名稱。
function receiptFingerprintFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-fingerprint-'));
  fs.cpSync(path.join(__dirname, 'fixtures', 'content-fingerprint', 'adversarial'), dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'empty'));
  fs.mkdirSync(path.join(dir, '__pycache__'));
  fs.writeFileSync(path.join(dir, '__pycache__', 'x.pyc'), 'pyc');
  fs.writeFileSync(path.join(dir, 'skip.pyc'), 'pyc2');
  for (const file of ['a.txt', 'a/inner.txt', 'upper-B.txt', 'b.txt', 'sub/Z.txt', 'sub/a.txt', 'sub/binary.bin']) {
    fs.chmodSync(path.join(dir, file), 0o644);
  }
  fs.chmodSync(path.join(dir, 'b.txt'), 0o755);
  return dir;
}

test('fingerprintDirectory pins the recorded value, recording modes, empty directories, and bytecode', () => {
  const dir = receiptFingerprintFixture();
  try {
    const before = primitives.fingerprintDirectory(dir);
    assert.strictEqual(before, 'sha256:c998499fbdd7157a0996c1abad90ebac4f258174cc02f0f25237a74dfdaaa7db');
    fs.chmodSync(path.join(dir, 'b.txt'), 0o644);
    assert.notStrictEqual(primitives.fingerprintDirectory(dir), before, 'file mode must be part of the fingerprint');
    fs.chmodSync(path.join(dir, 'b.txt'), 0o755);
    fs.rmdirSync(path.join(dir, 'empty'));
    assert.notStrictEqual(primitives.fingerprintDirectory(dir), before, 'empty directory must be part of the fingerprint');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fingerprintDirectory refuses symlink entries, file roots, and symlinked roots', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-fingerprint-refuse-'));
  try {
    fs.writeFileSync(path.join(dir, 'real.txt'), 'x');
    assert.throws(() => primitives.fingerprintDirectory(path.join(dir, 'real.txt')), /is not a physical directory/);
    fs.symlinkSync('real.txt', path.join(dir, 'link.txt'));
    assert.throws(() => primitives.fingerprintDirectory(dir), /cannot fingerprint symlink 'link.txt'/);
    fs.rmSync(path.join(dir, 'link.txt'));
    fs.symlinkSync(dir, `${dir}-alias`);
    try {
      assert.throws(() => primitives.fingerprintDirectory(`${dir}-alias`), /is not a physical directory/);
    } finally {
      fs.rmSync(`${dir}-alias`, { force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('revalidateBytes compares a directory reference against fingerprintDirectory', () => {
  const dir = receiptFingerprintFixture();
  try {
    const expected = 'sha256:c998499fbdd7157a0996c1abad90ebac4f258174cc02f0f25237a74dfdaaa7db';
    assert.strictEqual(primitives.revalidateBytes({ kind: 'directory', path: dir, fingerprint: expected }).ok, true);
    assert.strictEqual(primitives.revalidateBytes({ kind: 'directory', path: dir, fingerprint: `sha256:${'0'.repeat(64)}` }).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

run('receipt-primitives');
