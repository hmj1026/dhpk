'use strict';

// RED-first tests for harness-facade-receipt-contract task 1.2.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const receipts = require('../scripts/lib/harness-receipt');

const ROOT = path.join(__dirname, '..');

function temporaryReceiptRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-harness-receipt-'));
}

function withAttempt(taskId, fn) {
  const root = temporaryReceiptRoot();
  const input = {
    root,
    command: 'harness verify',
    taskId,
    attemptId: 'attempt-1',
    sourceCommit: 'a'.repeat(40),
    sourceTree: 'b'.repeat(40),
  };
  try {
    return fn(receipts.createAttempt(input), input);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const eventPath = (attempt, sequence) => path.join(attempt.eventsPath, `${String(sequence).padStart(4, '0')}.json`);

// Rewrites an event with a digest and chain that are consistent with each other.
function forgeEvent(attempt, sequence, changes, previousChain) {
  const { event_sha256: _digest, chain_sha256: _chain, ...payload } = JSON.parse(fs.readFileSync(eventPath(attempt, sequence), 'utf8'));
  const forged = { ...payload, ...changes };
  const digest = receipts.sha256(receipts.canonicalJson(forged));
  fs.writeFileSync(eventPath(attempt, sequence), JSON.stringify({
    ...forged,
    event_sha256: digest,
    chain_sha256: receipts.sha256(`${previousChain}${digest}`),
  }));
}

test('creates an exact-checkout-bound attempt envelope and immutable event chain', () => {
  const root = temporaryReceiptRoot();
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  try {
    const attempt = receipts.createAttempt({
      root,
      command: 'harness preflight',
      taskId: 'task-1',
      attemptId: 'attempt-1',
      sourceCommit,
      sourceTree: receipts.resolveGitTree(ROOT, sourceCommit),
    });
    assert.deepStrictEqual(attempt.envelope.diagnostics, []);
    assert.deepStrictEqual(attempt.envelope.artifacts, []);
    assert.strictEqual(attempt.envelope.resumeCommand, null);
    assert.deepStrictEqual(attempt.envelope.byteReferences, []);
    const first = receipts.appendEvent(attempt, {
      lifecyclePhase: 'PLANNED',
      outcome: 'PASS',
      planFingerprint: 'sha256:' + 'a'.repeat(64),
    });
    const second = receipts.appendEvent(attempt, {
      lifecyclePhase: 'VERIFIED',
      outcome: 'PASS',
      artifactFingerprint: 'sha256:' + 'b'.repeat(64),
    });
    assert.strictEqual(first.sequence, 1);
    assert.ok(Array.isArray(first.diagnostics));
    assert.ok(Array.isArray(first.artifacts));
    assert.strictEqual(first.resumeCommand, null);
    assert.ok(Array.isArray(first.byteReferences));
    assert.strictEqual(second.sequence, 2);
    assert.match(first.eventSha256, /^[a-f0-9]{64}$/);
    assert.match(first.chainSha256, /^[a-f0-9]{64}$/);
    assert.notStrictEqual(first.eventSha256, second.eventSha256);
    assert.strictEqual(receipts.validateReceipt(attempt.path).ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects a receipt event whose digest or stored chain hash was rewritten', () => {
  const root = temporaryReceiptRoot();
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  try {
    const attempt = receipts.createAttempt({
      root,
      command: 'harness verify',
      taskId: 'task-2',
      attemptId: 'attempt-1',
      sourceCommit,
      sourceTree: receipts.resolveGitTree(ROOT, sourceCommit),
    });
    receipts.appendEvent(attempt, { lifecyclePhase: 'PLANNED', outcome: 'PASS' });
    const firstEventPath = path.join(attempt.path, 'events', '0001.json');
    const originalFirstEvent = fs.readFileSync(firstEventPath);
    const firstEvent = JSON.parse(originalFirstEvent.toString('utf8'));
    firstEvent.outcome = 'COMPLETE';
    fs.writeFileSync(firstEventPath, JSON.stringify(firstEvent, null, 2) + '\n');
    const digestResult = receipts.validateReceipt(attempt.path);
    assert.strictEqual(digestResult.ok, false);
    assert.ok(digestResult.errors.includes('event 1 digest mismatch'), digestResult.errors.join('\n'));

    fs.writeFileSync(firstEventPath, originalFirstEvent);
    receipts.appendEvent(attempt, { lifecyclePhase: 'VERIFIED', outcome: 'PASS' });
    const secondEventPath = path.join(attempt.path, 'events', '0002.json');
    const secondEvent = JSON.parse(fs.readFileSync(secondEventPath, 'utf8'));
    secondEvent.chain_sha256 = '0'.repeat(64);
    fs.writeFileSync(secondEventPath, JSON.stringify(secondEvent, null, 2) + '\n');
    const chainResult = receipts.validateReceipt(attempt.path);
    assert.strictEqual(chainResult.ok, false);
    assert.ok(chainResult.errors.includes('event 2 chain mismatch'), chainResult.errors.join('\n'));
    assert.ok(!chainResult.errors.some((error) => /event 2 digest mismatch/.test(error)), chainResult.errors.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('preserves append-lock conflict behavior while allowing a later append', () => {
  const root = temporaryReceiptRoot();
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  try {
    const attempt = receipts.createAttempt({
      root,
      command: 'harness verify',
      taskId: 'task-lock',
      attemptId: 'attempt-1',
      sourceCommit,
      sourceTree: receipts.resolveGitTree(ROOT, sourceCommit),
    });
    const lockPath = path.join(attempt.path, '.append.lock');
    fs.writeFileSync(lockPath, `${process.pid}\n`, { mode: 0o600 });
    assert.throws(
      () => receipts.appendEvent(attempt, { lifecyclePhase: 'PLANNED', outcome: 'PASS' }),
      /concurrent append is already in progress/
    );
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), `${process.pid}\n`);
    fs.unlinkSync(lockPath);
    assert.strictEqual(
      receipts.appendEvent(attempt, { lifecyclePhase: 'PLANNED', outcome: 'PASS' }).sequence,
      1
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('redacts secrets before receipt values are persisted', () => {
  const marker = 'HARNESS_RECEIPT_SECRET_MARKER_123456789';
  const redacted = receipts.redact({ token: marker, diagnostics: `Authorization: Bearer ${marker}` });
  assert.doesNotMatch(JSON.stringify(redacted), new RegExp(marker));
  assert.match(JSON.stringify(redacted), /redacted/i);
  assert.deepStrictEqual(receipts.redact([{ token: marker }]), [{ token: '<redacted>' }]);
});

test('redaction covers private keys, cookies, and key material in neutral fields', () => {
  const marker = 'RECEIPT_PRIMITIVE_SECRET_12345678901234567890';
  const value = receipts.redact({
    privateKey: marker,
    setCookie: marker,
    neutral: `-----BEGIN PRIVATE KEY-----\n${marker}`,
  });
  assert.deepStrictEqual(value, { privateKey: '<redacted>', setCookie: '<redacted>', neutral: '<redacted>' });
});

test('append reclaims a lock whose owner process is dead', () => {
  withAttempt('task-dead-lock', (attempt) => {
    const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
    fs.writeFileSync(path.join(attempt.path, '.append.lock'), `${deadPid}\n`, { mode: 0o600 });
    assert.strictEqual(receipts.appendEvent(attempt, { outcome: 'PASS' }).sequence, 1);
    assert.deepStrictEqual(fs.readdirSync(attempt.path).sort(), ['attempt.json', 'events']);
  });
});

test('append refuses a lock owned by another live process', () => {
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    withAttempt('task-live-lock', (attempt) => {
      const lockPath = path.join(attempt.path, '.append.lock');
      fs.writeFileSync(lockPath, `${owner.pid}\n`, { mode: 0o600 });
      assert.throws(() => receipts.appendEvent(attempt, { outcome: 'PASS' }), /concurrent append is already in progress/);
      assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), `${owner.pid}\n`);
      assert.deepStrictEqual(fs.readdirSync(attempt.eventsPath), []);
    });
  } finally {
    owner.kill('SIGKILL');
  }
});

test('a duplicate attempt never overwrites the persisted envelope', () => {
  withAttempt('task-duplicate', (attempt, input) => {
    const before = fs.readFileSync(attempt.envelopePath);
    assert.throws(
      () => receipts.createAttempt({ ...input, command: 'harness replace' }),
      (error) => error.code === 'EEXIST' && /refusing to overwrite 'attempt\.json'/.test(error.message),
    );
    assert.deepStrictEqual(fs.readFileSync(attempt.envelopePath), before);
    assert.deepStrictEqual(fs.readdirSync(attempt.path).sort(), ['attempt.json', 'events']);
  });
});

test('validation rejects a renumbered event even when its digest and chain are recomputed', () => {
  withAttempt('task-sequence', (attempt) => {
    const first = receipts.appendEvent(attempt, { outcome: 'PASS' });
    receipts.appendEvent(attempt, { outcome: 'PASS' });
    forgeEvent(attempt, 2, { sequence: 3 }, first.chainSha256);
    assert.deepStrictEqual(receipts.validateReceipt(attempt.path).errors, ['event 2 sequence is not monotonic']);
  });
});

test('validation rejects a rewritten predecessor through the next event chain', () => {
  withAttempt('task-previous-chain', (attempt) => {
    receipts.appendEvent(attempt, { outcome: 'PASS' });
    receipts.appendEvent(attempt, { outcome: 'PASS' });
    forgeEvent(attempt, 1, { outcome: 'FAIL' }, '');
    assert.deepStrictEqual(receipts.validateReceipt(attempt.path).errors, ['event 2 chain mismatch']);
  });
});

// Characterization pins recorded from the implementation that existed before
// the digest helpers moved to scripts/lib/content-fingerprint.js. They must not
// change: harness receipts persist these values.
test('sha256 pins published vectors for strings, empty input, and raw bytes', () => {
  assert.strictEqual(receipts.sha256(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.strictEqual(receipts.sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.strictEqual(receipts.sha256('é'), receipts.sha256(Buffer.from('é', 'utf8')));
  assert.strictEqual(receipts.sha256(Buffer.from([0x80])), '76be8b528d0075f7aae98d6fa57a6d3c83ae480a8469e668d7b0af968995ac71');
  assert.strictEqual(
    receipts.sha256(receipts.canonicalJson({ b: 2, a: 1 })),
    '43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777',
  );
});

test('canonicalJson pins deep key sorting, array order, null, and dropped undefined', () => {
  assert.strictEqual(
    receipts.canonicalJson({ z: [{ y: 1, x: [3, { b: 1, a: 2 }] }], a: null, 'é': '€', u: undefined }),
    '{"a":null,"z":[{"x":[3,{"a":2,"b":1}],"y":1}],"é":"€"}',
  );
  assert.strictEqual(receipts.canonicalJson([]), '[]');
  assert.strictEqual(receipts.canonicalJson('x'), '"x"');
});

const DIRECTORY_FINGERPRINT = 'sha256:c998499fbdd7157a0996c1abad90ebac4f258174cc02f0f25237a74dfdaaa7db';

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
    assert.strictEqual(receipts.fingerprintDirectory(dir), DIRECTORY_FINGERPRINT);
    fs.chmodSync(path.join(dir, 'b.txt'), 0o644);
    assert.notStrictEqual(receipts.fingerprintDirectory(dir), DIRECTORY_FINGERPRINT, 'file mode must be part of the fingerprint');
    fs.chmodSync(path.join(dir, 'b.txt'), 0o755);
    fs.rmdirSync(path.join(dir, 'empty'));
    assert.notStrictEqual(receipts.fingerprintDirectory(dir), DIRECTORY_FINGERPRINT, 'empty directory must be part of the fingerprint');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fingerprintDirectory refuses symlink entries, file roots, and symlinked roots', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-fingerprint-refuse-'));
  try {
    fs.writeFileSync(path.join(dir, 'real.txt'), 'x');
    assert.throws(() => receipts.fingerprintDirectory(path.join(dir, 'real.txt')), /is not a physical directory/);
    fs.symlinkSync('real.txt', path.join(dir, 'link.txt'));
    assert.throws(() => receipts.fingerprintDirectory(dir), /cannot fingerprint symlink 'link.txt'/);
    fs.rmSync(path.join(dir, 'link.txt'));
    fs.symlinkSync(dir, `${dir}-alias`);
    try {
      assert.throws(() => receipts.fingerprintDirectory(`${dir}-alias`), /is not a physical directory/);
    } finally {
      fs.rmSync(`${dir}-alias`, { force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation compares a directory byte reference against its recorded fingerprint', () => {
  const dir = receiptFingerprintFixture();
  try {
    withAttempt('task-directory-reference', (attempt) => {
      const check = (fingerprint) => receipts.validateReceipt(attempt.path, {
        byteReferences: [{ kind: 'directory', path: dir, fingerprint }],
      });
      assert.deepStrictEqual(check(DIRECTORY_FINGERPRINT).errors, []);
      assert.deepStrictEqual(check(`sha256:${'0'.repeat(64)}`).errors, [
        'byte reference 1: byte reference fingerprint does not match persisted digest',
      ]);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

run('harness-operation-receipts');
