#!/usr/bin/env node
'use strict';

// CONSUMER release gate: verifies each surface's proof at its own support
// level and never substitutes one for another.
//   - Claude plugin update/reinstall (supported): `claude plugin
//     marketplace add` + `install --scope project` + `plugin list` in a
//     clean temp project, then uninstalls the project-scope plugin and
//     removes the project-scope marketplace before deleting the temp dir.
//     Only safe to run for real on an ephemeral CI runner (a dev machine's
//     `claude plugin install` writes to the shared global plugin cache) —
//     absent from PATH rather than skipped silently.
//   - Native Codex marketplace (experimental support tier, but a REAL
//     verified proof): runs
//     tests/codex-native-install-smoke.test.js, which uses the real codex CLI
//     to install dist/plugin/ (Portable Core) into a sandboxed CODEX_HOME,
//     removes the staged marketplace, and verifies the cached skills and
//     absence of symlinks. Reported UNAVAILABLE (never PASS) when the codex CLI is
//     absent — matching design.md decision 7: missing consumer tooling
//     blocks graduation but never blocks an ordinary release, since native
//     support stays Experimental regardless (task 4.3). Always reported
//     separately from the supported-tier verdict.
//
// Prints the stage as JSON on stdout; exit code mirrors the verdict.
//
// Usage: node scripts/release/consumer-gate.js --version X.Y.Z [--repo-root <path>]

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { validatePortableCoreProvenance } = require('../build/check-package');
const {
  VERDICTS,
  normalizeConsumerEvidence,
} = require('../lib/release-evidence');
const {
  requireTreeMerkle,
  treeFingerprint,
  collectDirectoryEntries,
} = require('../lib/content-fingerprint');
const { createTraversalBudget, readFileBounded, readDirectoryEntries } = require('../lib/bounded-filesystem');
const { redactSensitiveText } = require('../lib/redaction');
const { runHostCliProbe } = require('../lib/host-cli-probe');

const DEFAULT_ROOT = path.join(__dirname, '..', '..');
const CLAUDE_CLI_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(?:\s+\([^()\r\n]+\))?$/;
const CONSUMER_SURFACES = Object.freeze([
  'claude-core',
  'codex-native',
]);
// A requirements file that still names one of these is refused by name.
const REMOVED_CONSUMER_SURFACES = Object.freeze([
  'codex-sync', 'cursor-sync', 'agent-plugin', 'cursor-plugin', 'agy-plugin',
]);
const CONSUMER_REQUIREMENTS_SCHEMA = 'dhpk.consumer-requirements.v1';
const CONSUMER_SURFACE_HOSTS = Object.freeze({
  'claude-core': 'claude',
  'codex-native': 'codex',
});
const CONSUMER_HOST_CONFIG_MARKERS = Object.freeze({
  claude: Object.freeze(['.claude-plugin/plugin.json']),
  codex: Object.freeze(['.codex/config.toml']),
});
const CONSUMER_REQUIREMENT_TRIGGERS = new Set([
  'new-host',
  'loader-change',
  'role-registration-change',
  'tool-mapping-change',
  'activation-defect',
  'explicit-native',
]);
const MAX_REQUIREMENTS_BYTES = 64 * 1024;
const MAX_REQUIREMENT_CHECKS = 64;
const MAX_CONSUMER_EVIDENCE_BYTES = 4 * 1024 * 1024;
const MAX_CONSUMER_EVIDENCE_ENVELOPES = 16;
const MAX_CONSUMER_EVIDENCE_CHECKS = 100;
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REQUIREMENT_TEXT_CONTROL = /[\u0000-\u001f\u007f]/;

function requirementText(value, label, maximum) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum
    || REQUIREMENT_TEXT_CONTROL.test(value)) {
    throw new Error(`requirements ${label} must be a bounded, non-empty single-line string`);
  }
  return value.trim();
}

function readBoundedDescriptor(descriptor, openedStat, maximumBytes) {
  if (openedStat.size > maximumBytes) return { status: 'TOO_LARGE' };

  const buffer = Buffer.alloc(openedStat.size);
  let offset = 0;
  while (offset < buffer.length) {
    const count = fs.readSync(descriptor, buffer, offset, Math.min(16 * 1024, buffer.length - offset), offset);
    if (count === 0) return { status: 'CHANGED' };
    offset += count;
  }
  const extra = Buffer.alloc(1);
  if (fs.readSync(descriptor, extra, 0, 1, offset) !== 0) return { status: 'TOO_LARGE' };

  const finalStat = fs.fstatSync(descriptor);
  if (openedStat.dev !== finalStat.dev || openedStat.ino !== finalStat.ino
    || openedStat.size !== finalStat.size
    || openedStat.mtimeMs !== finalStat.mtimeMs
    || openedStat.ctimeMs !== finalStat.ctimeMs) {
    return { status: 'CHANGED' };
  }
  return { status: 'PASS', buffer, finalStat };
}

function readRequirementsFileBounded(filePath) {
  const initialStat = fs.lstatSync(filePath);
  if (!initialStat.isFile() || initialStat.isSymbolicLink()) {
    throw new Error('requirements input must be a regular file');
  }

  const flags = fs.constants.O_RDONLY
    | (fs.constants.O_NONBLOCK || 0)
    | (fs.constants.O_NOFOLLOW || 0);
  const descriptor = fs.openSync(filePath, flags);
  try {
    const openedStat = fs.fstatSync(descriptor);
    if (!openedStat.isFile()) throw new Error('requirements input must be a regular file');
    if (initialStat.dev !== openedStat.dev || initialStat.ino !== openedStat.ino) {
      throw new Error('requirements file changed before it could be read');
    }
    const snapshot = readBoundedDescriptor(descriptor, openedStat, MAX_REQUIREMENTS_BYTES);
    if (snapshot.status === 'TOO_LARGE') throw new Error('requirements file exceeds the configured byte limit');
    if (snapshot.status !== 'PASS') throw new Error('requirements file changed while it was read');
    return snapshot.buffer;
  } finally {
    fs.closeSync(descriptor);
  }
}

function hasConfiguredHostMarker(root, marker) {
  let current = path.resolve(root);
  const parts = marker.split('/');
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (_) {
      return false;
    }
    if (stat.isSymbolicLink()) return false;
    if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) return false;
  }
  return true;
}

function configuredHostMarkers(root, surface) {
  return CONSUMER_HOST_CONFIG_MARKERS[CONSUMER_SURFACE_HOSTS[surface]]
    .filter((marker) => hasConfiguredHostMarker(root, marker));
}

function configuredConsumerSurfaces(root) {
  return CONSUMER_SURFACES.filter((surface) => configuredHostMarkers(root, surface).length > 0);
}

function parseRequirementsFile(filePath) {
  let source;
  try {
    source = readRequirementsFileBounded(filePath).toString('utf8');
  } catch (_) {
    throw new Error('requirements file could not be read within the configured bounds');
  }
  let requirements;
  try {
    requirements = JSON.parse(source);
  } catch (_) {
    throw new Error('requirements file is not valid JSON');
  }
  if (!requirements || typeof requirements !== 'object' || Array.isArray(requirements)
    || Object.keys(requirements).some((key) => !['schema', 'selectedSurfaces', 'checks'].includes(key))) {
    throw new Error('requirements must be an object with only schema, selectedSurfaces, and checks');
  }
  if (requirements.schema !== CONSUMER_REQUIREMENTS_SCHEMA) {
    throw new Error(`requirements schema must be '${CONSUMER_REQUIREMENTS_SCHEMA}'`);
  }
  if (!Array.isArray(requirements.checks) || requirements.checks.length === 0
    || requirements.checks.length > MAX_REQUIREMENT_CHECKS) {
    throw new Error(`requirements checks must contain 1-${MAX_REQUIREMENT_CHECKS} entries`);
  }
  const namedSurfaces = [
    ...(Array.isArray(requirements.selectedSurfaces) ? requirements.selectedSurfaces : []),
    ...requirements.checks.map((check) => check && check.surface),
  ];
  const removedSurface = namedSurfaces.find((surface) => REMOVED_CONSUMER_SURFACES.includes(surface));
  if (removedSurface) throw new Error(`requirements names the removed consumer surface '${removedSurface}'`);
  let selectedSurfaces = null;
  if (requirements.selectedSurfaces !== undefined) {
    if (!Array.isArray(requirements.selectedSurfaces) || requirements.selectedSurfaces.length === 0
      || requirements.selectedSurfaces.length > CONSUMER_SURFACES.length) {
      throw new Error('requirements selectedSurfaces must be a non-empty bounded array');
    }
    if (requirements.selectedSurfaces.some((surface) => !CONSUMER_SURFACES.includes(surface))
      || new Set(requirements.selectedSurfaces).size !== requirements.selectedSurfaces.length) {
      throw new Error('requirements selectedSurfaces contains an unknown or duplicate surface');
    }
    selectedSurfaces = requirements.selectedSurfaces.slice();
  }
  const seen = new Set();
  const checks = requirements.checks.map((check) => {
    const allowedFields = ['id', 'surface', 'host', 'capability', 'trigger', 'reason', 'question', 'evidenceKind', 'authorization'];
    if (!check || typeof check !== 'object' || Array.isArray(check)
      || Object.keys(check).some((key) => !allowedFields.includes(key))) {
      throw new Error('requirements check contains an unknown field or is not an object');
    }
    if (typeof check.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(check.id) || seen.has(check.id)) {
      throw new Error('requirements check id is invalid or duplicated');
    }
    seen.add(check.id);
    if (!CONSUMER_SURFACES.includes(check.surface)) throw new Error(`requirements check '${check.id}' has an unknown surface`);
    if (check.host !== CONSUMER_SURFACE_HOSTS[check.surface]) {
      throw new Error(`requirements check '${check.id}' host does not match its surface`);
    }
    if (!CONSUMER_REQUIREMENT_TRIGGERS.has(check.trigger)) throw new Error(`requirements check '${check.id}' has an unknown trigger`);
    if (!['contract', 'native'].includes(check.evidenceKind)) {
      throw new Error(`requirements check '${check.id}' evidenceKind must be contract or native`);
    }
    if (!check.authorization || typeof check.authorization !== 'object' || Array.isArray(check.authorization)
      || Object.keys(check.authorization).some((key) => key !== 'authorized')
      || typeof check.authorization.authorized !== 'boolean') {
      throw new Error(`requirements check '${check.id}' authorization.authorized must be a boolean`);
    }
    const capability = requirementText(check.capability, `check '${check.id}' capability`, 80);
    if (!/^[a-z][a-z0-9-]{0,79}$/.test(capability)) {
      throw new Error(`requirements check '${check.id}' capability must be a bounded identifier`);
    }
    return {
      id: check.id,
      surface: check.surface,
      host: check.host,
      capability,
      trigger: check.trigger,
      reason: requirementText(check.reason, `check '${check.id}' reason`, 240),
      question: requirementText(check.question, `check '${check.id}' question`, 240),
      evidenceKind: check.evidenceKind,
      authorization: { authorized: check.authorization.authorized },
    };
  });
  if (selectedSurfaces === null) selectedSurfaces = [...new Set(checks.map((check) => check.surface))];
  return { schema: CONSUMER_REQUIREMENTS_SCHEMA, selectedSurfaces, checks };
}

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

function redactSandboxPath(value) {
  if (!value) return value;
  const tempRoot = path.resolve(os.tmpdir()).split(path.sep).join('/');
  const normalized = String(value).split(path.sep).join('/');
  return normalized.startsWith(`${tempRoot}/`)
    ? `<sandbox>/${normalized.slice(tempRoot.length + 1)}`
    : normalized;
}

function redactEvidence(value, root = DEFAULT_ROOT) {
  if (!value) return value;
  let redacted = String(value);
  const replacements = [
    [path.resolve(root), '<repo>'],
    [path.resolve(os.tmpdir()), '<sandbox>'],
  ].map(([prefix, label]) => [prefix.split(path.sep).join('/'), label]);
  redacted = redacted.split(path.sep).join('/');
  for (const [prefix, label] of replacements) {
    redacted = redacted.split(prefix).join(label);
  }
  return redactSandboxPath(redactSensitiveText(redacted));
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

function readConsumerEvidenceFileBounded(filePath) {
  let initialStat;
  try {
    initialStat = fs.lstatSync(filePath);
  } catch (_) {
    throw new Error('evidence input could not be read safely');
  }
  if (!initialStat.isFile() || initialStat.isSymbolicLink()) {
    throw new Error('evidence input must be a physical regular file');
  }

  const flags = fs.constants.O_RDONLY
    | (fs.constants.O_NONBLOCK || 0)
    | (fs.constants.O_NOFOLLOW || 0);
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, flags);
  } catch (_) {
    throw new Error('evidence input could not be opened safely');
  }
  try {
    const openedStat = fs.fstatSync(descriptor);
    if (!openedStat.isFile()) throw new Error('evidence input must be a physical regular file');
    if (initialStat.dev !== openedStat.dev || initialStat.ino !== openedStat.ino) {
      throw new Error('evidence input changed before it could be read');
    }
    const snapshot = readBoundedDescriptor(descriptor, openedStat, MAX_CONSUMER_EVIDENCE_BYTES);
    if (snapshot.status === 'TOO_LARGE') throw new Error('evidence input exceeds the 4 MiB size bound');
    if (snapshot.status !== 'PASS') throw new Error('evidence input changed while it was read');
    let pathStat;
    try { pathStat = fs.lstatSync(filePath); } catch (_) { pathStat = null; }
    if (!pathStat || !pathStat.isFile() || pathStat.isSymbolicLink()
      || snapshot.finalStat.dev !== pathStat.dev || snapshot.finalStat.ino !== pathStat.ino) {
      throw new Error('evidence input changed while it was read');
    }
    return snapshot.buffer;
  } finally {
    fs.closeSync(descriptor);
  }
}

function collectConsumerEvidenceCandidates(filePath) {
  let bytes;
  try {
    bytes = readConsumerEvidenceFileBounded(filePath);
  } catch (error) {
    throw new Error(`evidence file is invalid: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (_) {
    throw new Error('evidence JSON is malformed');
  }
  const envelopes = Array.isArray(parsed) ? parsed : [parsed];
  if (envelopes.length === 0 || envelopes.length > MAX_CONSUMER_EVIDENCE_ENVELOPES) {
    throw new Error('evidence file must contain between 1 and 16 Consumer Evidence envelopes');
  }

  const candidates = [];
  for (const [envelopeIndex, envelope] of envelopes.entries()) {
    let normalized;
    try {
      normalized = normalizeConsumerEvidence(envelope);
    } catch (_) {
      throw new Error(`evidence envelope ${envelopeIndex} is not a valid normalized Consumer Evidence envelope`);
    }
    if (normalized.stage !== 'CONSUMER') {
      throw new Error(`evidence envelope ${envelopeIndex} must use the CONSUMER stage`);
    }
    for (const surfaceResult of normalized.surfaceResults) {
      const requirementEvidence = surfaceResult.requirementEvidence || {};
      for (const [slot, evidence] of Object.entries(requirementEvidence)) {
        candidates.push({ envelopeIndex, surface: surfaceResult.surface, slot, evidence });
        if (candidates.length > MAX_CONSUMER_EVIDENCE_CHECKS) {
          throw new Error('evidence file exceeds the 100 consumer check bound');
        }
      }
    }
  }
  return candidates;
}

function parseArgs(argv) {
  const args = { root: DEFAULT_ROOT, skipClaudeReinstall: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version') args.version = argv[++i];
    else if (arg === '--repo-root') args.root = argv[++i];
    else if (arg === '--skip-claude-reinstall') args.skipClaudeReinstall = true;
    else if (arg === '--surface') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        console.error('consumer-gate: a value is required for --surface');
        process.exit(2);
      }
      args.surface = value;
    }
    else if (arg === '--requirements') {
      const value = argv[++i];
      if (!value || value.startsWith('--') || args.requirementsFile) {
        console.error('consumer-gate: --requirements requires one JSON file path');
        process.exit(2);
      }
      args.requirementsFile = value;
    }
    else if (arg === '--evidence') {
      const value = argv[++i];
      if (!value || value.startsWith('--') || args.evidenceFile) {
        console.error('consumer-gate: --evidence requires one JSON file path');
        process.exit(2);
      }
      args.evidenceFile = value;
    }
    else {
      console.error(`consumer-gate: unknown argument '${arg}'`);
      process.exit(2);
    }
  }
  if (!args.version) {
    console.error('usage: consumer-gate.js --version X.Y.Z [--repo-root <path>] [--surface <surface>] [--requirements <json-file>] [--evidence <json-file>] [--skip-claude-reinstall]');
    process.exit(2);
  }
  if (args.surface && !CONSUMER_SURFACES.includes(args.surface)) {
    console.error(`consumer-gate: unknown surface '${args.surface}'`);
    process.exit(2);
  }
  if (args.requirementsFile) {
    try {
      args.requirements = parseRequirementsFile(args.requirementsFile);
    } catch (error) {
      console.error(`consumer-gate: invalid --requirements: ${error.message}`);
      process.exit(2);
    }
    if (args.surface && (args.requirements.selectedSurfaces.length !== 1
      || args.requirements.selectedSurfaces[0] !== args.surface)) {
      console.error('consumer-gate: --surface conflicts with the --requirements selected surface scope');
      process.exit(2);
    }
  }
  if (args.evidenceFile) {
    if (!args.requirementsFile) {
      console.error('consumer-gate: --evidence requires --requirements');
      process.exit(2);
    }
    try {
      // No remaining check reuses evidence; the input is still validated.
      collectConsumerEvidenceCandidates(args.evidenceFile);
    } catch (error) {
      console.error(`consumer-gate: invalid --evidence: ${error.message}`);
      process.exit(2);
    }
  }
  args.root = path.resolve(args.root);
  return args;
}

function mkTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-consumer-gate-'));
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

function claudeCliVersion() {
  const result = runHostCliProbe('claude', ['--version'], { timeoutMs: 10000, maxBuffer: 64 * 1024 });
  const output = [result.stdout, result.stderr]
    .flatMap((value) => value.split(/\r?\n/))
    .map((value) => value.trim())
    .find(Boolean) || null;
  if (result.error && result.error.code === 'ENOENT') {
    return {
      cmd: 'claude --version',
      status: 'UNAVAILABLE',
      exitCode: null,
      version: null,
      diagnostic: 'claude CLI not found on PATH',
    };
  }
  if (result.timedOut) {
    return {
      cmd: 'claude --version',
      status: 'FAIL',
      exitCode: result.exitCode,
      timedOut: true,
      durationMs: result.durationMs,
      version: null,
      diagnostic: `claude --version timed out after ${result.durationMs} ms`,
    };
  }
  if (result.error) {
    return {
      cmd: 'claude --version',
      status: 'FAIL',
      exitCode: result.exitCode,
      version: null,
      diagnostic: `claude --version failed: ${result.error.message}`,
    };
  }
  if (result.exitCode !== 0) {
    return {
      cmd: 'claude --version',
      status: 'FAIL',
      exitCode: result.exitCode,
      version: null,
      diagnostic: `claude --version exited ${result.exitCode}`,
    };
  }
  if (!output || !CLAUDE_CLI_VERSION_PATTERN.test(output)) {
    return {
      cmd: 'claude --version',
      status: 'FAIL',
      exitCode: result.exitCode,
      version: null,
      diagnostic: 'claude --version returned malformed version output',
    };
  }
  return { cmd: 'claude --version', status: 'PASS', exitCode: result.exitCode, version: output };
}

const CLAUDE_CLI_TIMEOUT_MS = 60000;
const CLAUDE_PLUGIN_INSTALL_TIMEOUT_MS = 120000;

function teardownClaudeProjectRegistry(project, commands, warnings, root) {
  const uninstall = runHostCliProbe(
    'claude',
    ['plugin', 'uninstall', 'dhpk@dhpk', '--scope', 'project', '-y'],
    { cwd: project, timeoutMs: CLAUDE_CLI_TIMEOUT_MS },
  );
  commands.push({ cmd: 'claude plugin uninstall dhpk@dhpk --scope project', exitCode: uninstall.exitCode });
  if (uninstall.exitCode !== 0) {
    const detail = redactEvidence((uninstall.stderr || '').trim(), root);
    warnings.push(`plugin uninstall exited ${uninstall.exitCode}${detail ? `: ${detail}` : ''}`);
  }
  const remove = runHostCliProbe(
    'claude',
    ['plugin', 'marketplace', 'remove', 'dhpk', '--scope', 'project'],
    { cwd: project, timeoutMs: CLAUDE_CLI_TIMEOUT_MS },
  );
  commands.push({ cmd: 'claude plugin marketplace remove dhpk --scope project', exitCode: remove.exitCode });
  if (remove.exitCode !== 0) {
    const detail = redactEvidence((remove.stderr || '').trim(), root);
    warnings.push(`marketplace remove exited ${remove.exitCode}${detail ? `: ${detail}` : ''}`);
  }
}

function verifyClaudeReinstall(root, version, { skipReinstall = false } = {}) {
  const strictCommand = 'claude plugin validate <manifest> --strict';
  if (skipReinstall) {
    const reason = 'Claude consumer gate is opt-in outside CI because the CLI may write a shared global cache; set DHPK_HARNESS_ALLOW_REAL_CONSUMER_PROBE=1 on an isolated runner';
    return {
      status: 'NOT_RUN',
      verdict: 'NOT_RUN',
      reason,
      commands: [],
      artifacts: [],
      cliVersion: null,
      installationEvidence: { status: VERDICTS.BLOCKED, reason },
      runtimeEvidence: {
        status: 'NOT_RUN',
        reason: 'Claude runtime was not executed by the restricted installation check',
      },
      reasons: [reason],
    };
  }
  const versionDiscovery = claudeCliVersion();
  const versionCommand = {
    cmd: 'claude --version',
    status: versionDiscovery.status,
    exitCode: versionDiscovery.exitCode,
    ...(versionDiscovery.version === null ? { version: null } : { claudeVersion: versionDiscovery.version }),
    ...(versionDiscovery.diagnostic ? { diagnostic: versionDiscovery.diagnostic } : {}),
  };
  const finish = (result) => ({
    ...result,
    ...(result.verdict === VERDICTS.PASS
      ? {
          installationEvidence: {
            status: VERDICTS.PASS,
            reason: 'official strict validation and project-scoped installed-cache validation passed',
          },
        }
      : {}),
    cliVersion: versionDiscovery.version,
    versionDiscovery,
  });
  const strictFailureDetail = (result) => {
    const output = redactEvidence(`${result.stdout || ''}\n${result.stderr || ''}`.trim(), root);
    if (result.timedOut && !output) return ': timed out';
    return output ? `: ${output}` : '';
  };
  if (versionDiscovery.status !== 'PASS') {
    const unavailable = versionDiscovery.status === 'UNAVAILABLE';
    const reason = unavailable
      ? `${versionDiscovery.diagnostic} — official strict validation is NOT RUN; Claude update/reinstall proof requires a clean CI runner or a fresh session`
      : `${versionDiscovery.diagnostic} — official strict validation is NOT RUN`;
    return finish({
      verdict: unavailable ? VERDICTS.UNAVAILABLE : VERDICTS.FAIL,
      commands: [versionCommand, { cmd: strictCommand, exitCode: null, status: 'NOT RUN' }],
      officialValidation: {
        verdict: 'NOT RUN',
        command: strictCommand,
        exitCode: null,
        reason,
      },
      reasons: [reason],
    });
  }
  const commands = [versionCommand];
  const cliVersion = versionDiscovery.version;
  // Validate the consumer-shaped staged package. The source checkout carries a
  // development-only root CLAUDE.md; Claude warns that this file is not loaded
  // from a plugin, so leaving it in the stage would fail strict validation.
  const validationStage = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-validation-'));
  let strictEvidence;
  try {
    for (const relative of ['.claude-plugin', 'skills', 'agents', 'modules']) {
      const source = path.join(root, relative);
      if (fs.existsSync(source)) {
        fs.cpSync(source, path.join(validationStage, relative), { recursive: true, dereference: true });
      }
    }
    const stagedManifest = path.join(validationStage, '.claude-plugin', 'plugin.json');
    const strict = runHostCliProbe('claude', ['plugin', 'validate', stagedManifest, '--strict'], {
      cwd: validationStage,
      timeoutMs: CLAUDE_CLI_TIMEOUT_MS,
    });
    strictEvidence = {
      cmd: strictCommand,
      manifest: '<staged>/.claude-plugin/plugin.json',
      exitCode: strict.exitCode,
      claudeVersion: cliVersion,
    };
    commands.push(strictEvidence);
    if (strict.exitCode !== 0) {
      return finish({
        verdict: VERDICTS.FAIL,
        commands,
        officialValidation: {
          verdict: 'FAIL',
          ...strictEvidence,
        },
        reasons: [`official Claude strict validation failed (exit ${strict.exitCode})${strictFailureDetail(strict)}`],
      });
    }
  } finally {
    fs.rmSync(validationStage, { recursive: true, force: true });
  }
  const officialValidation = { verdict: 'PASS', ...strictEvidence };
  const warnings = [];
  const fail = (reason) => finish({ verdict: VERDICTS.FAIL, commands, officialValidation, reasons: [reason], warnings });
  const project = mkTempProject();
  try {
    const add = runHostCliProbe('claude', ['plugin', 'marketplace', 'add', root, '--scope', 'project'], {
      cwd: project,
      timeoutMs: CLAUDE_CLI_TIMEOUT_MS,
    });
    commands.push({ cmd: 'claude plugin marketplace add <root> --scope project', exitCode: add.exitCode });
    if (add.exitCode !== 0) {
      return fail(`marketplace add exited ${add.exitCode}: ${redactEvidence((add.stderr || '').trim(), root)}`);
    }

    const install = runHostCliProbe('claude', ['plugin', 'install', 'dhpk@dhpk', '--scope', 'project'], {
      cwd: project,
      timeoutMs: CLAUDE_PLUGIN_INSTALL_TIMEOUT_MS,
    });
    commands.push({ cmd: 'claude plugin install dhpk@dhpk --scope project', exitCode: install.exitCode });
    if (install.exitCode !== 0) {
      return fail(`plugin install exited ${install.exitCode}: ${redactEvidence((install.stderr || '').trim(), root)}`);
    }

    const list = runHostCliProbe('claude', ['plugin', 'list', '--json'], {
      cwd: project,
      timeoutMs: CLAUDE_CLI_TIMEOUT_MS,
    });
    commands.push({ cmd: 'claude plugin list --json', exitCode: list.exitCode });
    if (list.exitCode !== 0) {
      return fail(`plugin list exited ${list.exitCode}`);
    }
    const installedEntries = JSON.parse(list.stdout || '[]');
    const matchingEntries = installedEntries.filter((p) => p.id === 'dhpk@dhpk');
    const identityPath = (value) => {
      try { return fs.realpathSync(value); } catch (_) { return path.resolve(value); }
    };
    const installed = matchingEntries.find((p) => {
      if (p.scope !== 'project') return false;
      // `claude plugin list --json` can include a stale user-scoped copy before
      // the project-scoped install. When available, bind the row to this
      // isolated project as an additional identity check.
      return !p.projectPath || identityPath(p.projectPath) === identityPath(project);
    }) || (matchingEntries.length === 1 && matchingEntries[0].scope === undefined ? matchingEntries[0] : null);
    if (!installed) {
      return fail("'dhpk@dhpk' not present in 'claude plugin list --json' after install");
    }
    if (installed.version !== version) {
      return fail(`installed plugin reports version '${installed.version}', expected '${version}'`);
    }
    if (installed.installPath) {
      const installedRoot = path.resolve(installed.installPath);
      const installedManifest = path.join(installedRoot, '.claude-plugin', 'plugin.json');
      const installedStrict = runHostCliProbe('claude', ['plugin', 'validate', installedManifest, '--strict'], {
        cwd: installedRoot,
        timeoutMs: CLAUDE_CLI_TIMEOUT_MS,
      });
      const installedEvidence = {
        cmd: 'claude plugin validate <installed>/.claude-plugin/plugin.json --strict',
        manifest: '<installed>/.claude-plugin/plugin.json',
        exitCode: installedStrict.exitCode,
        claudeVersion: cliVersion,
      };
      commands.push(installedEvidence);
      if (installedStrict.exitCode !== 0) {
        return finish({
          verdict: VERDICTS.FAIL,
          commands,
          officialValidation: { verdict: 'FAIL', ...installedEvidence },
          reasons: [`official Claude strict validation failed on installed cache (exit ${installedStrict.exitCode})${strictFailureDetail(installedStrict)}`],
          warnings,
        });
      }
    } else {
      const reason = 'installed Claude plugin did not report installPath; installed-cache strict validation was NOT RUN';
      const installedEvidence = {
        cmd: 'claude plugin validate <installed>/.claude-plugin/plugin.json --strict',
        manifest: '<installed>/.claude-plugin/plugin.json',
        exitCode: null,
        status: 'NOT RUN',
        claudeVersion: cliVersion,
      };
      commands.push(installedEvidence);
      warnings.push(reason);
      return finish({
        verdict: VERDICTS.FAIL,
        commands,
        officialValidation: { verdict: 'NOT RUN', ...installedEvidence, reason },
        reasons: [reason],
        warnings,
      });
    }
    return finish({
      verdict: VERDICTS.PASS,
      commands,
      officialValidation,
      reasons: [],
      warnings,
    });
  } finally {
    try {
      teardownClaudeProjectRegistry(project, commands, warnings, root);
    } catch (error) {
      warnings.push(`registry teardown threw: ${error.message}`);
    }
    fs.rmSync(project, { recursive: true, force: true });
  }
}

function codexCliVersion() {
  const res = runHostCliProbe('codex', ['--version'], { timeoutMs: 10000, maxBuffer: 64 * 1024 });
  return res.exitCode === 0 ? res.stdout.trim() : null;
}

// Native Codex marketplace consumer proof installs dist/plugin/ (Portable Core)
// via the real codex CLI, removes the staged marketplace, and verifies the
// installed cache. Reported UNAVAILABLE —
// never PASS — when the codex CLI is absent; a missing/failed native probe
// never fails or blocks the supported-tier (Claude) verdict below,
// and native support stays Experimental regardless of this result (design.md
// decision 7). Records the CLI version and installed cache path (task 3.3),
// without secrets — both come from the smoke test's own stdout, never from
// environment/config values.
function verifyCodexNative(root) {
  const cliVersion = codexCliVersion();
  if (!cliVersion) {
    return { verdict: VERDICTS.UNAVAILABLE, commands: [], reasons: ['codex CLI not found on PATH — native Codex marketplace consumer proof requires a live codex binary; native support remains Experimental regardless'] };
  }
  const smokeTest = path.join(root, 'tests', 'codex-native-install-smoke.test.js');
  const res = spawnSync('node', [smokeTest], { encoding: 'utf8' });
  const commands = [{ cmd: `node ${path.relative(root, smokeTest)}`, exitCode: res.status, codexCliVersion: cliVersion }];
  const installedRootMatch = /CODEX_NATIVE_INSTALLED_ROOT=(.+)/.exec(res.stdout || '');
  if (installedRootMatch) commands[0].installedCachePath = redactSandboxPath(installedRootMatch[1].trim());
  if (res.status !== 0) {
    return { verdict: VERDICTS.FAIL, commands, reasons: [`codex-native-install-smoke exited ${res.status}: ${redactEvidence((res.stdout + res.stderr).trim().slice(-800), root)}`] };
  }
  return {
    verdict: VERDICTS.PASS,
    installationEvidence: {
      status: VERDICTS.PASS,
      reason: 'native Codex installation smoke test passed',
    },
    commands,
    reasons: [],
  };
}

function normalizeGateSurface(surface, producer, adapter, result, environment) {
  const surfaceResults = [{
    surface,
    status: result.status || result.verdict,
    commands: result.commands || [],
    environment,
    artifacts: result.artifacts || [],
    diagnostics: result.diagnostics || result.diagnostic || [],
    reasons: result.failureReasons || result.reasons || [],
    checkedClaims: result.checkedClaims || [],
    ...(result.versionDiscovery ? { versionDiscovery: result.versionDiscovery } : {}),
  }];
  const normalized = normalizeConsumerEvidence({
    stage: 'CONSUMER',
    producer,
    adapter,
    surfaceResults,
  });
  return normalized.surfaceResults.map((entry) => ({
    ...entry,
    installationEvidence: result.installationEvidence || entry.installationEvidence || {
      status: (result.status || result.verdict) === 'FAIL' ? 'FAIL' : 'BLOCKED',
      reason: entry.reasons && entry.reasons[0]
        ? entry.reasons[0]
        : `installation evidence was not produced for raw ${entry.status} observation`,
    },
    ...(result.runtimeEvidence ? { runtimeEvidence: result.runtimeEvidence } : {}),
    ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
    ...(result.surfaceVerdict ? { legacySurfaceStatus: result.surfaceVerdict } : {}),
    ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
  }));
}

function resolveRequirementCheck(check) {
  const evidenceKind = check.trigger === 'explicit-native' ? 'native' : check.evidenceKind;
  const evidenceSurface = check.surface === 'claude-core' ? 'claude' : check.surface;
  const checkKey = `${evidenceSurface}:${check.capability}:${evidenceKind}`;
  const route = check.capability === 'installation-contract'
    && evidenceKind === 'contract'
    && !['activation-defect', 'explicit-native'].includes(check.trigger)
    ? 'installation-contract'
    : null;
  return {
    ...check,
    requestedEvidenceKind: check.evidenceKind,
    evidenceKind,
    checkKey,
    route,
  };
}

function requirementAdapter(check) {
  if (check.route === 'installation-contract') return { id: 'consumer-gate', version: '1.0.0' };
  return null;
}

function runGate(args) {
  const requirements = args.requirements || null;
  const configurationMarkers = Object.fromEntries(CONSUMER_SURFACES.map((surface) => (
    [surface, configuredHostMarkers(args.root, surface)]
  )));
  const scope = requirements
    ? requirements.selectedSurfaces
    : (args.surface ? [args.surface] : configuredConsumerSurfaces(args.root));
  const resolvedRequirements = requirements ? requirements.checks.map(resolveRequirementCheck) : [];
  const selectedOrAll = (surface) => scope.includes(surface);
  const claude = selectedOrAll('claude-core')
    ? verifyClaudeReinstall(args.root, args.version, { skipReinstall: args.skipClaudeReinstall })
    : null;
  const native = selectedOrAll('codex-native') ? verifyCodexNative(args.root) : null;

  const environment = process.env.CI ? 'ci' : 'local';
  const observedSurfaceResults = [
    ...(claude ? normalizeGateSurface('claude', 'consumer-gate', { id: 'claude-plugin-cli', version: claude.cliVersion }, claude, environment) : []),
    ...(native ? normalizeGateSurface('codex-native', 'consumer-gate', { id: 'codex-native-install-smoke', version: '1.0.0' }, native, environment) : []),
  ];

  const requirementSurface = (surface) => (surface === 'claude-core' ? 'claude' : surface);
  const observedSurfaceNames = new Set(observedSurfaceResults.map((entry) => entry.surface));
  const requirementSurfaces = requirements
    ? [...new Set(requirements.checks
      .filter((check) => !scope.includes(check.surface))
      .map((check) => requirementSurface(check.surface)))]
    : [];
  const excludedRequirementSurfaces = requirementSurfaces
    .filter((surface) => !observedSurfaceNames.has(surface))
    .map((surface) => ({
      surface,
      status: 'NOT_RUN',
      commands: [],
      environment,
      artifacts: [],
      diagnostics: [],
      reasons: ['surface was outside the selected requirements scope; no adapter was invoked'],
      checkedClaims: [],
      stage: 'CONSUMER',
      adapter: { id: 'consumer-gate-requirements', version: '1.0.0' },
    }));
  const allObservedAndExcluded = [...observedSurfaceResults, ...excludedRequirementSurfaces];
  const surfaceResults = allObservedAndExcluded.map((entry) => {
    if (!requirements) return entry;
    const requirementChecks = requirements.checks
      .map((check, index) => ({ check, index }))
      .filter(({ check }) => requirementSurface(check.surface) === entry.surface);
    if (requirementChecks.length === 0) return entry;
    const requirementEvidence = Object.fromEntries(requirementChecks.map(({ check, index }) => {
      const resolved = resolvedRequirements[index];
      const selected = scope.includes(check.surface);
      let status = 'BLOCKED';
      let observedStatus;
      let outcomeReason;
      let contractEvidence;
      const installationEvidence = entry.installationEvidence;

      if (!selected) {
        outcomeReason = 'surface was outside the selected requirements scope; no adapter was invoked';
      } else if (resolved.evidenceKind === 'native' && !check.authorization.authorized) {
        outcomeReason = 'native execution is not authorized';
      } else if (resolved.route === 'installation-contract') {
        if (installationEvidence && installationEvidence.status) {
          status = installationEvidence.status;
          observedStatus = status;
          outcomeReason = installationEvidence.reason || 'installation contract observed';
          contractEvidence = {
            status,
            adapterRoute: 'consumer-gate-installation',
            reason: outcomeReason,
            evidenceRef: `surfaceResults.${entry.surface}.installationEvidence`,
          };
        } else {
          observedStatus = entry.status;
          outcomeReason = 'installation contract evidence was not produced';
        }
      } else {
        observedStatus = entry.status;
        outcomeReason = `capability '${check.capability}' is not mapped to a supported evidence adapter`;
      }

      const result = {
        id: check.id,
        host: check.host,
        capability: check.capability,
        trigger: check.trigger,
        reason: check.reason,
        question: check.question,
        requestedEvidenceKind: check.evidenceKind,
        evidenceKind: resolved.evidenceKind,
        authorized: check.authorization.authorized,
        checkKey: resolved.checkKey,
        status,
        ...(requirementAdapter(resolved) ? { adapter: requirementAdapter(resolved) } : {}),
        ...(observedStatus ? { observedStatus } : {}),
        ...(outcomeReason ? { outcomeReason: outcomeReason.slice(0, 512) } : {}),
        ...(contractEvidence ? { contractEvidence } : {}),
      };
      return [`check${index + 1}`, result];
    }));
    return { ...entry, requirementEvidence };
  });

  const commands = [
    ...(claude ? claude.commands : []),
    ...(native ? native.commands : []),
  ];
  const failureReasons = [
    ...(claude ? claude.reasons.map((r) => `claude-reinstall: ${r}`) : []),
    ...(native ? native.reasons.map((r) => `native-codex-marketplace: ${r}`) : []),
  ];

  const requiredChecks = observedSurfaceResults.map((entry) => ({
    id: `install.${entry.surface}`,
    surface: entry.surface,
    kind: 'installation',
    reason: entry.installationEvidence
      ? entry.installationEvidence.reason
      : `Selected ${entry.surface} installation contract must pass`,
    status: entry.installationEvidence ? entry.installationEvidence.status : entry.status,
    evidenceRef: entry.installationEvidence
      ? `surfaceResults.${entry.surface}.installationEvidence`
      : `surfaceResults.${entry.surface}`,
  }));
  if (scope.length === 0) {
    requiredChecks.push({
      id: 'scope.configuration',
      surface: 'consumer-scope',
      kind: 'contract',
      reason: 'No configured or explicitly selected consumer surface exists; select a target or add a supported configuration marker',
      status: 'BLOCKED',
      evidenceRef: null,
    });
  }
  const unselectedSurfaceChecks = CONSUMER_SURFACES
    .filter((surface) => !scope.includes(surface))
    .map((surface) => {
      const markers = configurationMarkers[surface];
      return {
        id: `scope.${surface}`,
        surface,
        kind: 'installation',
        reason: markers.length > 0
          ? `Configured by ${markers.join(', ')} but outside the selected scope; no adapter was invoked`
          : `No configured-target marker found (${CONSUMER_HOST_CONFIG_MARKERS[CONSUMER_SURFACE_HOSTS[surface]].join(', ')}); no adapter was invoked`,
        status: markers.length > 0 ? 'NOT_RUN' : 'NOT_CONFIGURED',
        evidenceRef: null,
      };
    });
  const excludedChecks = observedSurfaceResults.flatMap((entry) => (
    entry.runtimeEvidence
      ? [{
        id: `runtime.${entry.surface}`,
        surface: entry.surface,
        kind: 'native',
        reason: entry.runtimeEvidence.reason,
        status: entry.runtimeEvidence.status,
        evidenceRef: `surfaceResults.${entry.surface}.runtimeEvidence`,
      }]
      : []
  ));
  excludedChecks.unshift(...unselectedSurfaceChecks);
  if (requirements) {
    requirements.checks.forEach((check, index) => {
      const surface = requirementSurface(check.surface);
      const entry = surfaceResults.find((row) => row.surface === surface);
      const evidenceSlot = `check${index + 1}`;
      const requirementEvidence = entry.requirementEvidence[evidenceSlot];
      const result = {
        id: `requirement.${check.id}`,
        surface,
        kind: resolvedRequirements[index].evidenceKind,
        reason: requirementEvidence.reason,
        status: requirementEvidence.status,
        evidenceRef: `surfaceResults.${surface}.requirementEvidence.${evidenceSlot}`,
      };
      requiredChecks.push(result);
    });
  }
  const acceptance = {
    verdict: requiredChecks.some((check) => check.status === 'FAIL')
      ? 'FAIL'
      : (requiredChecks.some((check) => check.status !== 'PASS') ? 'BLOCKED' : 'PASS'),
    requiredChecks,
    excludedChecks,
  };
  const verdict = acceptance.verdict;

  const stage = {
    schemaVersion: 2,
    verdict,
    commands,
    environment,
    artifacts: !CONSUMER_SURFACES.every((surface) => scope.includes(surface))
      ? []
      : [
      `claude-official-strict: ${claude.officialValidation ? claude.officialValidation.verdict : 'NOT RUN'}${claude.officialValidation && claude.officialValidation.reason ? ` (${claude.officialValidation.reason})` : ''}`,
      `native-codex-marketplace: ${native.verdict} (experimental support tier; consumer proof does not itself graduate the support tier)`,
      ...(Array.isArray(claude.warnings) && claude.warnings.length > 0
        ? [`claude-registry-teardown: WARN (${claude.warnings.join('; ')})`]
        : (claude.commands || []).some((c) => /plugin uninstall/.test(c.cmd))
          ? ['claude-registry-teardown: PASS']
          : []),
    ],
    failureReasons,
    stage: 'CONSUMER',
    producer: 'consumer-gate',
    adapter: { id: 'consumer-gate', version: '1.0.0' },
    surfaceResults,
    acceptance,
  };

  return requirements ? normalizeConsumerEvidence(stage) : stage;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const stage = runGate(args);
  const output = `${JSON.stringify(stage, null, 2)}\n`;
  const exitCode = [VERDICTS.FAIL, VERDICTS.BLOCKED].includes(stage.verdict) ? 1 : 0;
  process.stdout.write(output, () => process.exit(exitCode));
}

module.exports = {
  discoverCodexSurface,
  discoverCodexSurfaces,
  fingerprintDir,
  fingerprintPath,
  fingerprintProjectSkill,
  redactEvidence,
  runGate,
};
