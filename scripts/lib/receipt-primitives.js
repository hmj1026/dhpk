'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { redactSensitiveText } = require('./redaction');
const {
  DEFAULT_LIMITS,
  ReceiptJsonPrimitiveError,
  cloneBoundedJson,
  deepFreeze,
} = require('./receipt-json-primitives');
const { writePhysicalImmutable } = require('./physical-file');
const {
  sha256Hex,
  canonicalJson,
  directoryEntriesFingerprint,
  collectDirectoryEntries,
} = require('./content-fingerprint');

const SHA256 = /^[a-f0-9]{64}$/i;
const COMMIT = /^[a-f0-9]{40}$/i;
const TREE = /^[a-f0-9]{40}$/i;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const FINGERPRINT = /^(?:sha256:)?[a-f0-9]{64}$/i;
const PRIVATE_KEY_MATERIAL = /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----/i;
const sha256 = sha256Hex;

function isFingerprint(value) {
  return typeof value === 'string' && FINGERPRINT.test(value);
}

function normalizeComparable(field, value) {
  if (typeof value === 'string' && (field === 'sourceCommit' || field === 'sourceTree'
    || field === 'generatedFromCommit' || field === 'generatedFromTree'
    || field === 'baseCommit' || field === 'targetCommit' || field === 'targetTree'
    || /Fingerprint$/.test(field))) {
    return value.toLowerCase();
  }
  return value;
}

function compareIdentity(expected, actual) {
  const errors = [];
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) {
    return { ok: false, errors: ['expected identity must be an object'] };
  }
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) {
    return { ok: false, errors: ['actual identity must be an object'] };
  }
  Object.keys(expected).forEach((field) => {
    const expectedValue = expected[field];
    if (expectedValue === undefined || expectedValue === null) return;
    if (!Object.prototype.hasOwnProperty.call(actual, field)
      || actual[field] === undefined
      || actual[field] === null) {
      errors.push(`identity field '${field}' is missing`);
      return;
    }
    const left = normalizeComparable(field, expectedValue);
    const right = normalizeComparable(field, actual[field]);
    if (canonicalJson(left) !== canonicalJson(right)) errors.push(`identity field '${field}' does not match`);
  });
  return { ok: errors.length === 0, errors };
}

function fingerprintForBytes(file) {
  return `sha256:${sha256(fs.readFileSync(file))}`;
}

function fingerprintDirectory(directory) {
  return directoryEntriesFingerprint(collectDirectoryEntries(directory));
}

function revalidateBytes(reference, expectedFingerprint = null) {
  const descriptor = reference && typeof reference === 'object' && !Array.isArray(reference)
    ? reference
    : { path: reference, fingerprint: expectedFingerprint };
  const file = descriptor.path;
  const expected = descriptor.fingerprint || expectedFingerprint;
  const errors = [];
  if (typeof file !== 'string' || !file) errors.push('byte reference path is required');
  if (!isFingerprint(expected)) errors.push('byte reference fingerprint must be a SHA-256 digest');
  if (errors.length > 0) return { ok: false, errors, path: file || null, expectedFingerprint: expected || null };
  let actualFingerprint;
  try {
    actualFingerprint = descriptor.kind === 'directory'
      ? fingerprintDirectory(file)
      : fingerprintForBytes(file);
  } catch (error) {
    return {
      ok: false,
      errors: [`byte reference is unreadable: ${error.message}`],
      path: file,
      expectedFingerprint: expected,
    };
  }
  if (actualFingerprint.toLowerCase() !== expected.toLowerCase()) {
    errors.push('byte reference fingerprint does not match persisted digest');
  }
  return { ok: errors.length === 0, errors, path: file, expectedFingerprint: expected, actualFingerprint };
}

const SENSITIVE_KEY = /authorization|proxy.?authorization|token|password|secret|api.?key|private.?key|signing.?key|cookie|credential/i;

const isOverwriteConflict = (error) => Boolean(error)
  && (error.code === 'EEXIST' || /refusing to overwrite/.test(error.message));

function redactString(value) {
  return PRIVATE_KEY_MATERIAL.test(value) ? '<redacted>' : redactSensitiveText(value, { maxLength: 4096 });
}

function redact(value, depth = 0, key = '') {
  if (depth > 5) return '<truncated>';
  if (SENSITIVE_KEY.test(key)) return '<redacted>';
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.slice(0, 200).map((entry) => redact(entry, depth + 1, key));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).slice(0, 200).map(([entryKey, entry]) => [
    entryKey,
    redact(entry, depth + 1, entryKey),
  ]));
}

const ACCEPTED_OUTCOME_COST_SCHEMA = 'dhpk.accepted-outcome-cost.v1';

function canonicalModelTokenPath(path, value, costSchema) {
  return path.slice(-3).join('.') === 'acceptedOutcomeCost.metrics.modelTokens'
    && costSchema === ACCEPTED_OUTCOME_COST_SCHEMA
    && (value === null || (Number.isSafeInteger(value) && value >= 0));
}

function redactionPath(context, key) {
  const base = context && Array.isArray(context.path) ? context.path : [];
  return base.concat(key ? [key] : []);
}

function redactEvidenceScalar(value, key, path, costSchema) {
  const safeMetric = canonicalModelTokenPath(path, value, costSchema);
  if (!safeMetric && SENSITIVE_KEY.test(key)) {
    return { handled: true, value: '<redacted>' };
  }
  if (typeof value === 'string') {
    return { handled: true, value: redactString(value) };
  }
  if (value === null || typeof value !== 'object') return { handled: true, value };
  return { handled: false, value };
}

function redactEvidenceDescriptors(value) {
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(descriptors).some((entryKey) => typeof entryKey === 'symbol')) return null;
    return descriptors;
  } catch (_) {
    return null;
  }
}

function redactEvidenceArray(value, depth, path, descriptors, costSchema) {
  const lengthDescriptor = descriptors.length;
  const length = lengthDescriptor && Object.prototype.hasOwnProperty.call(lengthDescriptor, 'value')
    ? lengthDescriptor.value : -1;
  if (length > 200) return '<redacted>';
  const names = Object.keys(descriptors);
  const dense = Number.isSafeInteger(length) && length >= 0
    ? ['length', ...Array.from({ length }, (_, index) => String(index))] : [];
  if (names.length !== dense.length || !dense.every((name) => names.includes(name))) {
    return '<redacted>';
  }
  const entries = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = descriptors[String(index)];
    if (!descriptor || !descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      entries.push('<redacted>');
    } else {
      entries.push(redactEvidenceAt(descriptor.value, depth + 1, '', { path, costSchema }));
    }
  }
  return entries;
}

function redactEvidenceRecord(depth, path, descriptors, costSchema) {
  const schemaDescriptor = descriptors.schema;
  const nextCostSchema = path.slice(-1)[0] === 'acceptedOutcomeCost'
    && schemaDescriptor && Object.prototype.hasOwnProperty.call(schemaDescriptor, 'value')
    ? schemaDescriptor.value : costSchema;
  const result = {};
  for (const entryKey of Object.keys(descriptors)) {
    const descriptor = descriptors[entryKey];
    const childPath = path.concat(entryKey);
    if (!descriptor || !descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      result[entryKey] = '<redacted>';
      continue;
    }
    result[entryKey] = redactEvidenceAt(descriptor.value, depth + 1, entryKey, {
      path,
      costSchema: nextCostSchema,
    });
    if (entryKey === 'modelTokens' && !canonicalModelTokenPath(childPath, descriptor.value, nextCostSchema)) {
      result[entryKey] = '<redacted>';
    }
  }
  return result;
}

function redactEvidenceAt(value, depth, key, context) {
  if (depth > 12) return '<truncated>';
  const path = redactionPath(context, key);
  const costSchema = context && context.costSchema ? context.costSchema : null;
  const scalar = redactEvidenceScalar(value, key, path, costSchema);
  if (scalar.handled) return scalar.value;
  const descriptors = redactEvidenceDescriptors(value);
  if (!descriptors) return '<redacted>';
  if (Array.isArray(value)) return redactEvidenceArray(value, depth, path, descriptors, costSchema);
  return redactEvidenceRecord(depth, path, descriptors, costSchema);
}

function redactEvidence(value) {
  return redactEvidenceAt(value, 0, '', { path: [], costSchema: null });
}

function writeImmutable(file, content, { physicalRoot = null } = {}) {
  if (physicalRoot) return writePhysicalImmutable(physicalRoot, file, content);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(temporary, file);
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      const conflict = new Error(`harness receipt: refusing to overwrite '${path.basename(file)}'`);
      conflict.code = 'EEXIST';
      throw conflict;
    }
    throw error;
  } finally {
    try { fs.unlinkSync(temporary); } catch (_) { /* already cleaned */ }
  }
  const directoryFd = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
}
function replayJsonSequence({
  directory,
  includeName = () => true,
  listNames = (target) => (fs.existsSync(target) ? fs.readdirSync(target) : []),
  readFile = (file) => fs.readFileSync(file, 'utf8'),
  expectedName = null,
  initialChain = null,
  validateRecord = null,
  payloadForDigest,
  digestForPayload,
  storedDigest = null,
  previousChain = null,
  chainFor = (_previous, digest) => digest,
  storedChain,
  onRecord = () => {},
  onIssue = () => {},
}) {
  const names = listNames(directory).filter(includeName).sort();
  const records = [];
  let chainDigest = initialChain;
  names.forEach((name, index) => {
    const sequence = index + 1;
    const file = path.join(directory, name);
    const report = (issue) => onIssue({ sequence, name, file, ...issue });
    if (expectedName && name !== expectedName(sequence)) report({ type: 'ORDER' });
    let record;
    try {
      record = JSON.parse(readFile(file));
    } catch (error) {
      report({ type: 'UNREADABLE', error });
      return;
    }
    if (validateRecord) validateRecord(record, { sequence, name, file, previousChain: chainDigest, report });
    const digest = digestForPayload(payloadForDigest(record));
    if (storedDigest && storedDigest(record) !== digest) report({ type: 'DIGEST', digest });
    if (previousChain && previousChain(record) !== chainDigest) report({ type: 'PREVIOUS_CHAIN', digest });
    const computedChain = chainFor(chainDigest, digest, record);
    const persistedChain = storedChain(record);
    if (persistedChain !== computedChain) report({ type: 'CHAIN', digest, computedChain });
    chainDigest = persistedChain;
    records.push(record);
    onRecord(record, { sequence, name, file, digest, computedChain });
  });
  return {
    files: names.map((name) => path.join(directory, name)),
    records,
    recordCount: names.length,
    chainDigest,
  };
}
function readFileLease(file) {
  let bytes;
  try {
    bytes = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { exists: false, value: null };
    throw error;
  }
  return { exists: true, value: Number.parseInt(bytes.trim(), 10) };
}
function acquireProcessLock({
  file,
  pid = process.pid,
  isProcessAlive = (owner) => {
    try {
      process.kill(owner, 0);
      return true;
    } catch (error) {
      if (error && error.code === 'ESRCH') return false;
      throw error;
    }
  },
  attempts = 3,
  conflictError = () => new Error('file lease is already active'),
  unavailableError = () => new Error('file lease could not be acquired'),
}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      writeImmutable(file, `${pid}\n`);
      return true;
    } catch (error) {
      if (!isOverwriteConflict(error)) throw error;
    }
    const current = readFileLease(file);
    if (!current.exists) continue;
    if (!Number.isInteger(current.value) || current.value <= 0 || current.value === pid
      || isProcessAlive(current.value)) throw conflictError();
    const stalePath = `${file}.stale.${crypto.randomBytes(8).toString('hex')}`;
    try {
      fs.renameSync(file, stalePath);
      fs.unlinkSync(stalePath);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
  }
  throw unavailableError();
}
function releaseProcessLock({
  file,
  pid = process.pid,
  missingIsSuccess = false,
  ownershipError = () => new Error('file lease ownership does not match'),
}) {
  const current = readFileLease(file);
  if (!current.exists) {
    if (missingIsSuccess) return false;
    throw ownershipError();
  }
  if (current.value !== pid) throw ownershipError();
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
    if (missingIsSuccess) return false;
    throw ownershipError();
  }
  return true;
}

function resolveGitTree(root, commit) {
  if (typeof root !== 'string' || !root) throw new Error('harness receipt: git root is required');
  if (!COMMIT.test(commit)) throw new Error('harness receipt: source commit must be a 40-character SHA');
  try {
    const tree = execFileSync('git', ['rev-parse', '--verify', `${commit}^{tree}`], { cwd: root, encoding: 'utf8' }).trim();
    if (!TREE.test(tree)) throw new Error('resolved source tree is not a 40-character SHA');
    return tree.toLowerCase();
  } catch (error) {
    throw new Error(`harness receipt: cannot resolve source tree: ${error.message}`);
  }
}

function resolveGitCommit(root, revision = 'HEAD') {
  if (typeof root !== 'string' || !root) throw new Error('harness receipt: git root is required');
  if (typeof revision !== 'string' || !revision.trim()) throw new Error('harness receipt: git revision is required');
  try {
    const commit = execFileSync('git', ['rev-parse', '--verify', `${revision}^{commit}`], { cwd: root, encoding: 'utf8' }).trim();
    if (!COMMIT.test(commit)) throw new Error('resolved source commit is not a 40-character SHA');
    return commit.toLowerCase();
  } catch (error) {
    throw new Error(`harness receipt: cannot resolve source commit: ${error.message}`);
  }
}

function resolveGitBinding(root, revision = 'HEAD') {
  const commit = resolveGitCommit(root, revision);
  return { sourceCommit: commit, sourceTree: resolveGitTree(root, commit) };
}

function resolveGitWorktree(root) {
  if (typeof root !== 'string' || !root) throw new Error('harness receipt: git root is required');
  try {
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
      cwd: root,
      encoding: 'utf8',
    });
    return status.trim().length === 0 ? 'CLEAN' : 'DIRTY';
  } catch (error) {
    throw new Error(`harness receipt: cannot resolve worktree status: ${error.message}`);
  }
}

function validateGitBinding(root, sourceCommit, sourceTree, {
  expectedSourceCommit = null,
  expectedSourceTree = null,
} = {}) {
  const errors = [];
  if (!COMMIT.test(sourceCommit)) errors.push('source commit is not a valid SHA');
  if (!TREE.test(sourceTree)) errors.push('source tree is not a valid SHA');
  if (expectedSourceCommit !== null && expectedSourceCommit !== undefined) {
    if (!COMMIT.test(expectedSourceCommit)) errors.push('expected source commit is not a valid SHA');
    else if (String(sourceCommit).toLowerCase() !== expectedSourceCommit.toLowerCase()) {
      errors.push('source commit does not match expected checkout');
    }
  }
  if (expectedSourceTree !== null && expectedSourceTree !== undefined) {
    if (!TREE.test(expectedSourceTree)) errors.push('expected source tree is not a valid SHA');
    else if (String(sourceTree).toLowerCase() !== expectedSourceTree.toLowerCase()) {
      errors.push('source tree does not match expected checkout');
    }
  }
  if (errors.length === 0 && root) {
    try {
      const current = resolveGitBinding(root);
      if (current.sourceCommit.toLowerCase() !== String(sourceCommit).toLowerCase()) errors.push('source commit does not match current checkout');
      if (current.sourceTree.toLowerCase() !== String(sourceTree).toLowerCase()) errors.push('source tree does not match current checkout');
      const resolved = resolveGitTree(root, sourceCommit);
      if (resolved.toLowerCase() !== sourceTree.toLowerCase()) errors.push('source tree does not match source commit');
    } catch (error) {
      errors.push(error.message);
    }
  }
  return { ok: errors.length === 0, errors };
}

module.exports = {
  DEFAULT_LIMITS,
  ReceiptJsonPrimitiveError,
  cloneBoundedJson,
  deepFreeze,
  SHA256,
  COMMIT,
  TREE,
  SAFE_ID,
  FINGERPRINT,
  sha256,
  canonicalJson,
  isFingerprint,
  compareIdentity,
  fingerprintForBytes,
  fingerprintDirectory,
  revalidateBytes,
  redact,
  redactEvidence,
  writeImmutable,
  replayJsonSequence,
  acquireProcessLock,
  releaseProcessLock,
  resolveGitTree,
  resolveGitCommit,
  resolveGitBinding,
  resolveGitWorktree,
  validateGitBinding,
};
