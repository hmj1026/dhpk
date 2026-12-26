'use strict';

// A release artifact manifest binds the committed packages consumed after
// publish to the exact checkout that passed the release package gate. It is
// deliberately an identity record, not a cache: every field is checked again
// in the consumer job before any runtime probe is allowed to run.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  canonicalJsonSha256Prefixed,
  collectDirectoryEntries,
  packageContentAndModeFingerprints,
} = require('./content-fingerprint');
const { execFileSync } = require('node:child_process');
const { environmentOutsideProject } = require('./host-executable');

const SCHEMA = 'dhpk.release-artifact-manifest.v2';
const PRODUCER = 'verify-platform-packages';
const COMMIT = /^[a-f0-9]{40}$/i;
const TREE = /^[a-f0-9]{40}$/i;
// The committed packages and the receipt schema that each one carries.
const RECEIPT_SCHEMAS = Object.freeze({
  'dist/plugin': 'dhpk.portable-core-package.v1',
  'dist/stacks': 'dhpk.portable-core-stacks.v1',
});
const PACKAGE_ROOTS = Object.freeze(Object.keys(RECEIPT_SCHEMAS));

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    env: environmentOutsideProject(process.env, { projectRoot: root }),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function assertSafePackageRoot(root) {
  const lexical = path.resolve(root);
  const canonicalRoot = fs.realpathSync(root);
  if (lexical !== canonicalRoot) throw new Error(`package root is symlinked: ${root}`);
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory()) throw new Error(`package root is not a directory: ${root}`);
}

function packageFingerprints(root) {
  assertSafePackageRoot(root);
  return packageContentAndModeFingerprints(
    collectDirectoryEntries(root, { order: 'locale', skipBytecode: true }),
  );
}

// Identity record bound by bindingFingerprint.
function packageIdentity(root, relativeRoot) {
  const packageRoot = path.join(root, relativeRoot);
  const fingerprints = packageFingerprints(packageRoot);
  const receipt = fs.readFileSync(path.join(packageRoot, 'provenance.json'));
  const receiptSchema = RECEIPT_SCHEMAS[relativeRoot];
  if (JSON.parse(receipt.toString('utf8')).schema !== receiptSchema) {
    throw new Error(`${relativeRoot} receipt schema must be ${receiptSchema}`);
  }
  return {
    packageRoot: relativeRoot,
    receiptSchema,
    receiptSha256: `sha256:${crypto.createHash('sha256').update(receipt).digest('hex')}`,
    fingerprints,
  };
}

function buildReleaseArtifactManifest({
  root,
  targetCommit = git(root, ['rev-parse', 'HEAD']),
  targetTree = git(root, ['rev-parse', 'HEAD^{tree}']),
  runId = null,
  version = null,
} = {}) {
  if (!root) throw new Error('release artifact manifest root is required');
  if (!COMMIT.test(targetCommit) || !TREE.test(targetTree)) throw new Error('release artifact manifest target commit/tree is invalid');
  const packages = PACKAGE_ROOTS.map((relativeRoot) => {
    const entry = packageIdentity(root, relativeRoot);
    return { ...entry, bindingFingerprint: canonicalJsonSha256Prefixed(entry) };
  });
  const manifest = {
    schema: SCHEMA,
    producer: { id: PRODUCER, trust: 'same-release-workflow' },
    ...(runId ? { runId: String(runId) } : {}),
    ...(version ? { version } : {}),
    target: { commit: targetCommit, tree: targetTree },
    packageRoots: PACKAGE_ROOTS,
    packages,
  };
  return {
    ...manifest,
    manifestFingerprint: canonicalJsonSha256Prefixed(manifest),
  };
}

function validateReleaseArtifactManifest(manifest, {
  root,
  targetCommit = git(root, ['rev-parse', 'HEAD']),
  targetTree = git(root, ['rev-parse', 'HEAD^{tree}']),
  expectedRunId = null,
  expectedVersion = null,
} = {}) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: ['release artifact manifest must be an object'] };
  }
  if (manifest.schema !== SCHEMA) errors.push(`manifest schema must be ${SCHEMA}`);
  if (!manifest.producer || manifest.producer.id !== PRODUCER || manifest.producer.trust !== 'same-release-workflow') {
    errors.push('manifest producer is not the trusted release package gate');
  }
  if (expectedRunId !== null && String(manifest.runId || '') !== String(expectedRunId)) errors.push('manifest belongs to a different workflow run');
  if (expectedVersion !== null && manifest.version !== expectedVersion) errors.push('manifest version does not match the release version');
  if (!manifest.target || manifest.target.commit !== targetCommit || manifest.target.tree !== targetTree) {
    errors.push('manifest target commit/tree is stale or foreign to this checkout');
  }
  if ('packageSurfaces' in manifest || JSON.stringify(manifest.packageRoots) !== JSON.stringify(PACKAGE_ROOTS)) {
    errors.push('manifest package root list is not canonical');
  }
  if (!Array.isArray(manifest.packages) || manifest.packages.length !== PACKAGE_ROOTS.length) {
    errors.push('manifest must contain exactly one entry for each committed package');
    return { ok: false, errors };
  }
  PACKAGE_ROOTS.forEach((relativeRoot, index) => {
    const entry = manifest.packages[index];
    if (!entry || entry.packageRoot !== relativeRoot) {
      errors.push(`manifest entry ${index} must bind '${relativeRoot}'`);
      return;
    }
    try {
      const current = packageIdentity(root, relativeRoot);
      const currentBinding = canonicalJsonSha256Prefixed(current);
      const { bindingFingerprint, ...recorded } = entry;
      if (currentBinding !== bindingFingerprint) errors.push(`${relativeRoot} artifact identity or bytes/modes drifted after package verification`);
      if (canonicalJsonSha256Prefixed(recorded) !== currentBinding) errors.push(`${relativeRoot} manifest identity does not match the current package`);
    } catch (error) {
      errors.push(`${relativeRoot} artifact is missing, unreadable, or unsafe: ${error.message}`);
    }
  });
  const { manifestFingerprint, ...withoutFingerprint } = manifest;
  if (manifestFingerprint !== canonicalJsonSha256Prefixed(withoutFingerprint)) errors.push('manifest fingerprint is malformed or stale');
  return { ok: errors.length === 0, errors, manifest };
}

module.exports = {
  SCHEMA,
  PRODUCER,
  PACKAGE_ROOTS,
  buildReleaseArtifactManifest,
  validateReleaseArtifactManifest,
  packageFingerprints,
};
