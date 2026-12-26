'use strict';

// Codex surface discovery: enumerates the project-local (.codex) and native
// package (dist/plugin) skills and agents, fingerprints each entry, and decides
// ownership from the install receipt, Portable Core provenance, and the shared
// projection's native-link Host Bindings. Read-only; it runs no host CLI.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { validatePortableCoreProvenance } = require('../build/check-package');
const { createTraversalBudget, readFileBounded, readDirectoryEntries } = require('./bounded-filesystem');
const {
  requireTreeMerkle,
  treeFingerprint,
  collectDirectoryEntries,
} = require('./content-fingerprint');
const { redactEvidence } = require('./redaction');

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function canonicalAllowedRoots(roots) {
  return Array.isArray(roots) ? roots.map((root) => fs.realpathSync(path.resolve(root))) : [];
}

function isContainedPath(candidate, roots) {
  return roots.some((root) => candidate === root || candidate.startsWith(`${root}${path.sep}`));
}

function resolveSurfaceRoot(surfaceRoot, { allowedRoots = [], rejectSymlinkAncestors = false } = {}) {
  const lexical = path.resolve(surfaceRoot);
  const canonical = fs.realpathSync(surfaceRoot);
  if (rejectSymlinkAncestors && lexical !== canonical) {
    throw new Error(`surface root or ancestor is a symlink: ${surfaceRoot}`);
  }
  const roots = canonicalAllowedRoots(allowedRoots);
  if (roots.length > 0 && !isContainedPath(canonical, roots)) {
    throw new Error(`surface root resolves outside approved roots: ${surfaceRoot}`);
  }
  return canonical;
}

function normalizeFingerprintOptions(options = {}) {
  return {
    ...options,
    canonicalRoots: canonicalAllowedRoots(options.allowedRoots),
  };
}

function resolveCanonicalPath(current, { allowedRoots = [], canonicalRoots = null } = {}) {
  const lexical = path.resolve(current);
  const resolved = fs.realpathSync(current);
  if (allowedRoots.length === 0 && lexical !== resolved) {
    throw new Error(`symlinked path is not allowed without an approved root: ${current}`);
  }
  const roots = canonicalRoots || canonicalAllowedRoots(allowedRoots);
  if (roots.length > 0 && !isContainedPath(resolved, roots)) {
    throw new Error(`symlink target is outside approved roots: ${current}`);
  }
  return resolved;
}

// Digest of a file, or of a directory by tree-merkle-v1, the only recipe. The
// walk is policy: it follows links inside the approved roots and keeps
// bytecode. options.algorithm may only be omitted or name tree-merkle-v1; any
// other value throws the version-boundary diagnostic. A single file digests to
// sha256("file\0" + bytes), which is the tree-merkle-v1 leaf, so identity
// digests keep their value.
function fingerprintPath(target, options = {}) {
  if (options.algorithm !== undefined) requireTreeMerkle(options.algorithm, 'algorithm');
  const normalizedOptions = normalizeFingerprintOptions(options);
  const budget = createTraversalBudget(normalizedOptions);
  const fileDigest = (canonical, stat) => crypto.createHash('sha256')
    .update('file\0').update(budget.readFile(canonical, stat)).digest('hex');
  const collectFiles = (current, relative, depth, files) => {
    const canonical = resolveCanonicalPath(current, normalizedOptions);
    const stat = fs.lstatSync(canonical);
    if (!stat.isDirectory()) {
      files.push({ path: relative, type: 'file', content: budget.readFile(canonical, stat) });
      return;
    }
    const realDirectory = budget.enterDirectory(canonical, depth);
    try {
      for (const entry of readDirectoryEntries(canonical, { budget, sort: true })) {
        collectFiles(path.join(canonical, entry.name), relative ? `${relative}/${entry.name}` : entry.name, depth + 1, files);
      }
    } finally {
      budget.leaveDirectory(realDirectory);
    }
  };
  const hashTree = (current) => {
    const canonical = resolveCanonicalPath(current, normalizedOptions);
    const stat = fs.lstatSync(canonical);
    if (!stat.isDirectory()) return fileDigest(canonical, stat);
    const files = [];
    collectFiles(canonical, '', 0, files);
    return treeFingerprint(files);
  };
  try {
    return hashTree(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return '';
    throw error;
  }
}

// Keep the discovery module's public fingerprint helper stable while the
// retired native-package generator is removed. Portable Core uses the same
// tree-merkle recipe for its Codex projection, with the same strict physical
// tree checks as the former native verifier.
function fingerprintDir(target, options = {}) {
  requireTreeMerkle(options.algorithm === undefined ? 'tree-merkle-v1' : options.algorithm, 'fingerprintAlgorithm');
  const budget = createTraversalBudget(options);
  if (path.resolve(target) !== fs.realpathSync(target)) {
    throw new Error(`cannot fingerprint symlinked root or ancestor: ${target}`);
  }
  const entries = collectDirectoryEntries(target, { budget, skipBytecode: true, symlinks: 'refuse' })
    .filter((entry) => entry.type === 'file');
  return treeFingerprint(entries);
}

// Recipe named by a receipt's `fingerprint_algorithm`: tree-merkle-v1 or a
// throw. An absent or unrecognized value fails closed with the version-boundary
// diagnostic naming the field and value.
function receiptFingerprintAlgorithm(receipt) {
  const value = receipt !== null && typeof receipt === 'object' ? receipt.fingerprint_algorithm : undefined;
  return requireTreeMerkle(value, 'fingerprint_algorithm');
}

function fingerprintProjectSkill(target, options = {}) {
  const normalizedOptions = normalizeFingerprintOptions(options);
  const canonical = resolveCanonicalPath(target, normalizedOptions);
  return fingerprintDir(canonical, normalizedOptions);
}

function fingerprintOptions(fingerprintFn, allowedRoots) {
  return fingerprintFn === fingerprintPath || fingerprintFn === fingerprintProjectSkill
    ? { allowedRoots }
    : {};
}

function relativeEvidencePath(root, target, label) {
  const relative = path.relative(root, target).split(path.sep).join('/');
  return relative && !relative.startsWith('../') ? relative : `${label}/${path.basename(target)}`;
}

function discoverCodexSurface({
  root,
  surfaceRoot,
  label,
  version,
  manifest = null,
  provenance = null,
  expectedFingerprints = null,
  fingerprintFn = fingerprintPath,
  expectedFingerprintFn = fingerprintFn,
  fingerprintFnByKind = {},
  ownershipFingerprintFn = null,
  allowedRoots = [],
  algorithmError = null,
}) {
  const redactFingerprintError = (text) => {
    const redacted = redactEvidence(redactEvidence(text, root), surfaceRoot);
    return redacted && redacted.trim() ? redacted : 'fingerprint validation failed';
  };
  return ['skills', 'agents'].flatMap((kind) => {
    const kindRoot = path.join(surfaceRoot, kind);
    let kindStat;
    try { kindStat = fs.lstatSync(kindRoot); } catch (error) {
      if (error && error.code === 'ENOENT') return [];
      throw error;
    }
    if (!kindStat.isDirectory() && !kindStat.isSymbolicLink()) {
      throw new Error(`surface root is not a directory: ${kindRoot}`);
    }
    const contentFingerprintFn = fingerprintFnByKind[kind] || fingerprintFn;
    const ownershipFn = ownershipFingerprintFn || contentFingerprintFn;
    const enumerationRoot = resolveSurfaceRoot(kindRoot, {
      allowedRoots,
      rejectSymlinkAncestors: contentFingerprintFn === fingerprintPath
        || contentFingerprintFn === fingerprintProjectSkill
        || contentFingerprintFn === fingerprintDir,
    });
    const managed = manifest && manifest.managed_entries && manifest.managed_entries[kind];
    return readDirectoryEntries(enumerationRoot, { sort: true }).map((entry) => entry.name).flatMap((id) => {
      const target = path.join(kindRoot, id);
      let stat;
      try { stat = fs.lstatSync(target); } catch (_) { return []; }
      if (!stat.isDirectory() && !stat.isSymbolicLink()) return [];
      let fingerprint = '';
      let ownershipFingerprint = '';
      let expectedFingerprint = null;
      let fingerprintError = null;
      const receiptEntry = managed && managed[id];
      try {
        if (algorithmError) throw new Error(algorithmError);
        // An entry-level marker may only name tree-merkle-v1; a legacy entry is
        // never verified.
        if (receiptEntry && Object.prototype.hasOwnProperty.call(receiptEntry, 'fingerprint_algorithm')) {
          requireTreeMerkle(receiptEntry.fingerprint_algorithm, `managed_entries.${kind}.${id}.fingerprint_algorithm`);
        }
        fingerprint = contentFingerprintFn(target, fingerprintOptions(contentFingerprintFn, allowedRoots));
        if (!fingerprint) {
          fingerprintError = redactFingerprintError('fingerprint validation failed: empty or missing target');
        } else {
          expectedFingerprint = expectedFingerprints
            ? expectedFingerprintFn(target, fingerprintOptions(expectedFingerprintFn, allowedRoots))
            : null;
          ownershipFingerprint = ownershipFn === contentFingerprintFn
            ? fingerprint
            : ownershipFn(target, fingerprintOptions(ownershipFn, allowedRoots));
        }
      } catch (error) {
        const errorText = error && typeof error.message === 'string' && error.message
          ? error.message
          : (typeof error === 'string' && error ? error : 'fingerprint validation failed');
        fingerprintError = redactFingerprintError(errorText);
      }
      const owned = manifest
        ? Boolean(receiptEntry && receiptEntry.destination_fingerprint === ownershipFingerprint)
        : Boolean(provenance && provenance.valid && expectedFingerprints && expectedFingerprints[id] === expectedFingerprint);
      const current = manifest
        ? Boolean(manifest.plugin_version === version && manifest.schema_version >= 2)
        : Boolean(provenance && provenance.current && expectedFingerprints && Object.prototype.hasOwnProperty.call(expectedFingerprints, id));
      return [{
        id,
        kind,
        surface: label,
        version,
        fingerprint,
        owned,
        current,
        ...(fingerprintError ? { fingerprintError } : {}),
        ...(provenance ? { provenance: { ...provenance } } : {}),
        sourcePath: relativeEvidencePath(root, target, label),
      }];
    });
  }).sort((left, right) => `${left.kind}:${left.id}`.localeCompare(`${right.kind}:${right.id}`));
}

function readJsonBounded(file) {
  return JSON.parse(readFileBounded(file).toString('utf8'));
}

// An absent or unknown marker is a failed fingerprint check (not a crash) that
// names the field and value.
function resolveAlgorithmOrError(resolve) {
  try {
    return { algorithm: resolve(), error: null };
  } catch (error) {
    return { algorithm: undefined, error: error.message };
  }
}

function readNativePackageAlgorithm(provenance) {
  const value = provenance !== null && typeof provenance === 'object' ? provenance.fingerprintAlgorithm : undefined;
  return resolveAlgorithmOrError(() => requireTreeMerkle(value, 'fingerprintAlgorithm'));
}

function verifyPortableCoreFiles(packageRoot, provenance) {
  return validatePortableCoreProvenance(packageRoot).ok
    && provenance
    && provenance.schema === 'dhpk.portable-core-package.v1';
}

function portableCoreEntryFingerprints(packageRoot) {
  const expected = {};
  for (const kind of ['skills', 'agents']) {
    const directory = path.join(packageRoot, kind);
    let entries;
    try { entries = readDirectoryEntries(directory, { sort: true }); } catch (_) { continue; }
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      try { expected[entry.name] = fingerprintDir(target); } catch (_) { /* discovery reports the failure */ }
    }
  }
  return expected;
}

function discoverCodexSurfaces({ root, project, version, nativeRoot = path.join(root, 'dist', 'plugin') }) {
  const manifestPath = path.join(project, '.codex', '.dhpk-installed.json');
  let manifest = null;
  try { manifest = readJsonBounded(manifestPath); } catch (_) { manifest = null; }
  // Missing or unreadable provenance carries no algorithm marker and no claims.
  const provenancePath = path.join(nativeRoot, 'provenance.json');
  let provenance = null;
  try { provenance = readJsonBounded(provenancePath); } catch (_) { provenance = null; }
  const nativeAlgorithm = provenance && provenance.schema === 'dhpk.portable-core-package.v1'
    ? { algorithm: undefined, error: null }
    : readNativePackageAlgorithm(provenance);
  // A project with no receipt has nothing to verify by marker.
  const receiptAlgorithm = manifest
    ? resolveAlgorithmOrError(() => receiptFingerprintAlgorithm(manifest))
    : { algorithm: undefined, error: null };
  const projectEntries = discoverCodexSurface({
    root,
    surfaceRoot: path.join(project, '.codex'),
    label: 'project-local',
    version,
    manifest,
    allowedRoots: [project, root],
    fingerprintFnByKind: { skills: fingerprintProjectSkill },
    ownershipFingerprintFn: fingerprintPath,
    algorithmError: receiptAlgorithm.error,
  });
  let nativeVersion = version;
  const nativeManifestPath = path.join(nativeRoot, '.codex-plugin', 'plugin.json');
  try {
    nativeVersion = readJsonBounded(nativeManifestPath).version || version;
  } catch (_) {
    nativeVersion = provenance && provenance.sourceVersion ? provenance.sourceVersion : version;
  }
  let nativeProvenance = { valid: false, current: false, packageVersion: nativeVersion, sourceVersion: null };
  let nativeFingerprints = portableCoreEntryFingerprints(nativeRoot);
  const inventoryPath = path.join(root, 'manifests', 'distribution-inventory.json');
  let inventory = null;
  try {
    inventory = readJsonBounded(inventoryPath);
    if (!(provenance && provenance.schema === 'dhpk.portable-core-package.v1')) {
      nativeFingerprints = readJsonBounded(path.join(nativeRoot, 'fingerprints.json'));
    }
  } catch (_) {
    inventory = null;
    if (!(provenance && provenance.schema === 'dhpk.portable-core-package.v1')) nativeFingerprints = {};
  }
  if (provenance !== null) {
    try {
      const portableCore = provenance.schema === 'dhpk.portable-core-package.v1';
      const validCommit = portableCore;
      const validDigest = portableCore && verifyPortableCoreFiles(nativeRoot, provenance);
      const validVersion = portableCore && provenance.sourceVersion === version;
      const fingerprintsWellFormed = Object.keys(nativeFingerprints).length > 0 && Object.values(nativeFingerprints).every((value) => /^[a-f0-9]{64}$/i.test(value));
      nativeProvenance = {
        valid: Boolean(validCommit && validDigest && validVersion && fingerprintsWellFormed),
        current: Boolean(validVersion && validDigest),
        packageVersion: nativeVersion,
        sourceVersion: provenance.sourceVersion || null,
        sourceCommit: null,
        inventoryDigest: null,
        generatorVersion: provenance.generatorVersion || null,
      };
    } catch (_) { /* retain invalid provenance */ }
  }
  const nativeEntries = discoverCodexSurface({
    root,
    surfaceRoot: nativeRoot,
    label: 'native-experimental',
    version: nativeVersion,
    manifest: null,
    provenance: nativeProvenance,
    expectedFingerprints: nativeFingerprints,
    fingerprintFn: fingerprintDir,
    expectedFingerprintFn: fingerprintDir,
    algorithmError: nativeAlgorithm.error,
  });
  const nonInvokableSkillNames = inventory && Array.isArray(inventory.skills)
    ? inventory.skills.filter((skill) => skill.invokable === false).map((skill) => skill.name || skill.id).sort()
    : [];
  return {
    project: applyCodexHostBindingOwnership(project, projectEntries),
    native: nativeEntries,
    manifest,
    nonInvokableSkillNames,
  };
}

function applyCodexHostBindingOwnership(project, entries) {
  const projectionPath = path.join(project, '.agents', '.dhpk-installed.json');
  let projection;
  try {
    projection = readJsonBounded(projectionPath);
  } catch {
    return entries;
  }
  const host = projection && projection.hostBindings && projection.hostBindings.codex;
  const bindings = host && Array.isArray(host.bindings) ? host.bindings : [];
  const expectedByName = new Map();
  for (const binding of bindings) {
    if (!binding || binding.shape !== 'native-link' || typeof binding.path !== 'string' || typeof binding.target !== 'string') {
      continue;
    }
    const name = binding.path.split('/').pop();
    const expectedPath = `.codex/skills/${name}`;
    const expectedTarget = `../../.agents/skills/${name}`;
    if (binding.path !== expectedPath || binding.target !== expectedTarget || !SKILL_NAME_PATTERN.test(name)) continue;
    expectedByName.set(name, expectedTarget);
  }
  if (expectedByName.size === 0) return entries;
  return entries.map((entry) => {
    if (!entry || entry.kind !== 'skills' || entry.owned === true) return entry;
    const expectedTarget = expectedByName.get(entry.id);
    if (!expectedTarget) return entry;
    const dest = path.join(project, '.codex', 'skills', entry.id);
    try {
      if (!fs.lstatSync(dest).isSymbolicLink() || fs.readlinkSync(dest) !== expectedTarget) return entry;
    } catch {
      return entry;
    }
    return { ...entry, owned: true };
  });
}

module.exports = { discoverCodexSurfaces, fingerprintDir, fingerprintPath };
