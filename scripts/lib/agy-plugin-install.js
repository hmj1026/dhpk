'use strict';

// Receipt-owned installation for the native AGY package.  The installer is
// intentionally conservative: a target without a matching AGY receipt is
// foreign, and a changed owned file is a collision rather than an overwrite.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PACKAGE_SCHEMA, validateAgyPluginPackage } = require('./agy-plugin-package');
const { readPackageProvenance } = require('./platform-provenance');
const {
  createTraversalBudget,
  readFileBounded,
  readDirectoryEntries,
  listPhysicalFiles,
  lstatOrNull,
  isInside,
  assertPhysicalAncestors,
} = require('./bounded-filesystem');
const { sha256Hex } = require('./content-fingerprint');
const {
  loadAgyPathContract,
  resolveAgyInstallPaths,
} = require('./agy-path-contract');
const planBoundary = require('./plan-boundary-envelope');
const { agyUninstallRemediation, nativeRemediation, nativeUpdateRemediation } = require('./retired-install-routes');

const SURFACE = 'agy-plugin';
const NATIVE_RECEIPT_SCHEMA = 'dhpk.portable-core-package.v1';
const PACKAGE_METADATA = new Set(['plugin.json', 'provenance.json', 'fingerprints.json']);
const DIAGNOSTIC_SCHEMA = 'dhpk.agy-install-plan.v1';
const DIFF_PREVIEW_LIMIT = 20;
const INCIDENTAL_CANDIDATE_ENTRIES = new Set(['.DS_Store']);

function assertPhysicalPath(root, candidate, label) {
  const rootPath = path.resolve(root);
  const candidatePath = path.resolve(candidate);
  if (!isInside(rootPath, candidatePath)) throw new Error(`${label} escapes root: ${candidate}`);
  let current = candidatePath;
  while (true) {
    const stat = lstatOrNull(current);
    if (stat && stat.isSymbolicLink()) throw new Error(`refusing symlinked ${label} ancestor: ${current}`);
    if (current === rootPath) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return candidatePath;
}

function ensurePhysicalDirectory(directory, label) {
  const resolved = path.resolve(directory);
  assertPhysicalAncestors(resolved, label);
  const stat = lstatOrNull(resolved);
  if (stat && stat.isSymbolicLink()) throw new Error(`refusing symlinked ${label}: ${resolved}`);
  if (stat && !stat.isDirectory()) throw new Error(`${label} must be a directory: ${resolved}`);
  if (!stat) fs.mkdirSync(resolved, { recursive: true });
  return resolved;
}

function assertExistingPhysicalAncestors(directory, label) {
  let current = path.resolve(directory);
  while (true) {
    const stat = lstatOrNull(current);
    if (stat) {
      if (stat.isSymbolicLink()) throw new Error(`refusing symlinked ${label} ancestor: ${current}`);
      if (!stat.isDirectory()) throw new Error(`${label} ancestor must be a directory: ${current}`);
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

const INSTALL_WALK_LABELS = Object.freeze({
  symlink: 'symlink is not allowed in AGY installation',
  unsupported: 'unsupported AGY installation entry',
});

function copyTreePreservingEntries(sourceRoot, destinationRoot, directoryModes) {
  const budget = createTraversalBudget();
  const copyEntry = (source, destination) => {
    const stat = lstatOrNull(source);
    if (!stat) throw new Error(`AGY staging source disappeared: ${source}`);
    if (stat.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(source), destination);
      return;
    }
    if (stat.isDirectory()) {
      fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
      directoryModes.set(destination, stat.mode & 0o7777);
      for (const entry of readDirectoryEntries(source, { budget, sort: true, localeSort: true })) {
        copyEntry(path.join(source, entry.name), path.join(destination, entry.name));
      }
      return;
    }
    if (!stat.isFile()) throw new Error(`unsupported AGY staging entry: ${source}`);
    fs.copyFileSync(source, destination);
    fs.chmodSync(destination, stat.mode & 0o7777);
  };

  for (const entry of readDirectoryEntries(sourceRoot, { budget, sort: true, localeSort: true })) {
    copyEntry(path.join(sourceRoot, entry.name), path.join(destinationRoot, entry.name));
  }
}

function makeStagingParentsWritable(root, candidate) {
  let current = path.dirname(candidate);
  while (isInside(root, current)) {
    const stat = lstatOrNull(current);
    if (!stat) {
      fs.mkdirSync(current, { recursive: true, mode: 0o700 });
    } else {
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`AGY staging parent is unsafe: ${current}`);
      fs.chmodSync(current, stat.mode | 0o700);
    }
    if (current === root) break;
    current = path.dirname(current);
  }
}

function removeStagedEntry(root, relative) {
  const target = assertPhysicalPath(root, path.join(root, relative), 'AGY staging path');
  const stat = lstatOrNull(target);
  if (!stat) return;
  if (stat.isSymbolicLink() || stat.isDirectory()) throw new Error(`AGY staging path is not a regular file: ${relative}`);
  if (!stat.isFile()) throw new Error(`unsupported AGY staging entry: ${relative}`);
  fs.unlinkSync(target);
}

function copySourceFileToStaging(sourceRoot, stagingRoot, relative) {
  const source = assertPhysicalPath(sourceRoot, path.join(sourceRoot, relative), 'AGY source path');
  const sourceStat = lstatOrNull(source);
  if (!sourceStat || sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    throw new Error(`AGY source file is not a regular file: ${relative}`);
  }
  const destination = assertPhysicalPath(stagingRoot, path.join(stagingRoot, relative), 'AGY staging path');
  makeStagingParentsWritable(stagingRoot, destination);
  removeStagedEntry(stagingRoot, relative);
  fs.copyFileSync(source, destination);
  fs.chmodSync(destination, sourceStat.mode & 0o7777);
}

function restoreDirectoryModes(directoryModes) {
  for (const [directory, mode] of [...directoryModes.entries()].sort((left, right) => right[0].length - left[0].length)) {
    const stat = lstatOrNull(directory);
    if (stat && stat.isDirectory() && !stat.isSymbolicLink()) fs.chmodSync(directory, mode);
  }
}

function readReceipt(root) {
  const receiptPath = path.join(root, 'provenance.json');
  const receiptStat = lstatOrNull(receiptPath);
  if (!receiptStat) return null;
  if (receiptStat.isSymbolicLink() || !receiptStat.isFile()) throw new Error('AGY target receipt is not a regular file');
  // The installed Package Receipt is this installer's ownership record.
  const checked = readPackageProvenance(root, { surface: SURFACE, requirePackageRoot: false });
  if (!checked.ok) throw new Error(`AGY target receipt is not owned by dhpk: ${checked.errors.join('; ')}`);
  return checked.provenance;
}

function readJsonFile(root, relative, label) {
  const target = assertPhysicalPath(root, path.join(root, relative), label);
  const stat = lstatOrNull(target);
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`${label} is not a regular file: ${relative}`);
  try {
    return JSON.parse(readFileBounded(target).toString('utf8'));
  } catch (error) {
    throw new Error(`${label} is invalid JSON: ${error.message}`);
  }
}

function sourceFileDigests(sourceRoot, sourceFiles, budget = createTraversalBudget()) {
  const files = {};
  for (const relative of sourceFiles) {
    const source = assertPhysicalPath(sourceRoot, path.join(sourceRoot, relative), 'AGY source path');
    const stat = lstatOrNull(source);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`AGY source file is not a regular file: ${relative}`);
    }
    files[relative] = sha256Hex(budget.readFile(source, stat, `AGY source path: ${relative}`));
  }
  return files;
}

function preview(values) {
  return values.slice(0, DIFF_PREVIEW_LIMIT);
}

function compareSourceInventory(sourceRoot, targetRoot, sourceFiles, sourceDigests, budget = createTraversalBudget()) {
  const same = [];
  const changed = [];
  const missing = [];
  const unsafe = [];
  for (const relative of sourceFiles) {
    let target;
    try {
      target = assertPhysicalPath(targetRoot, path.join(targetRoot, relative), 'AGY target path');
    } catch (error) {
      unsafe.push(relative);
      changed.push(relative);
      continue;
    }
    const stat = lstatOrNull(target);
    if (!stat) {
      missing.push(relative);
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      changed.push(relative);
      continue;
    }
    if (sha256Hex(budget.readFile(target, stat, `AGY target path: ${relative}`)) === sourceDigests[relative]) same.push(relative);
    else changed.push(relative);
  }
  return {
    counts: { same: same.length, changed: changed.length, missing: missing.length },
    changed_preview: preview(changed),
    missing_preview: preview(missing),
    unsafe_preview: preview(unsafe),
    preview_limit: DIFF_PREVIEW_LIMIT,
  };
}

function inspectAgyPlugin({ sourceRoot, targetRoot } = {}) {
  if (!sourceRoot || !targetRoot) throw new Error('sourceRoot and targetRoot are required');
  const source = path.resolve(sourceRoot);
  const target = path.resolve(targetRoot);
  if (isInside(source, target) || isInside(target, source)) {
    throw new Error('AGY source and target roots must be independent directories');
  }
  const checked = validateAgyPluginPackage(source);
  if (!checked.ok) throw new Error(`AGY source package is invalid: ${checked.errors.join('; ')}`);
  assertExistingPhysicalAncestors(path.dirname(target), 'AGY target');

  const sourceManifest = readJsonFile(source, 'plugin.json', 'AGY source manifest');
  const sourceFiles = listPhysicalFiles(source, INSTALL_WALK_LABELS);
  const sourceDigests = sourceFileDigests(source, sourceFiles);
  const sourceFingerprint = sha256Hex(JSON.stringify(sourceDigests));
  const sourceReport = {
    version: sourceManifest && sourceManifest.version,
    fingerprint: sourceFingerprint,
    file_count: sourceFiles.length,
  };
  const targetStat = lstatOrNull(target);
  const baseTarget = {
    root: target,
    exists: Boolean(targetStat),
    git_marker: { present: false, physical: false },
    manifest: { present: false, valid: false },
    receipt: { present: false, valid: false },
  };
  if (!targetStat) {
    return {
      schema: DIAGNOSTIC_SCHEMA,
      status: 'PASS',
      state: 'READY',
      classification: 'ABSENT',
      source: sourceReport,
      target: baseTarget,
      diff: { counts: { same: 0, changed: 0, missing: sourceFiles.length }, changed_preview: [], missing_preview: preview(sourceFiles), unsafe_preview: [], preview_limit: DIFF_PREVIEW_LIMIT },
      next_action: 'run install-agy-plugin.js install after reviewing the source package',
      mutation: { performed: false },
    };
  }
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    return {
      schema: DIAGNOSTIC_SCHEMA,
      status: 'BLOCKED',
      state: 'BLOCKED',
      classification: 'UNSAFE_TARGET',
      source: sourceReport,
      target: { ...baseTarget, error: 'AGY target root must be a physical directory' },
      diff: { counts: { same: 0, changed: 0, missing: sourceFiles.length }, changed_preview: [], missing_preview: preview(sourceFiles), unsafe_preview: [], preview_limit: DIFF_PREVIEW_LIMIT },
      next_action: 'owner must inspect and replace the unsafe target root before installation',
      mutation: { performed: false },
    };
  }

  const gitMarker = lstatOrNull(path.join(target, '.git'));
  baseTarget.git_marker = {
    present: Boolean(gitMarker),
    physical: Boolean(gitMarker && !gitMarker.isSymbolicLink()),
  };
  try {
    const manifest = readJsonFile(target, 'plugin.json', 'AGY target manifest');
    baseTarget.manifest = {
      present: Boolean(manifest),
      valid: Boolean(manifest && typeof manifest === 'object'),
      name: manifest && manifest.name,
      version: manifest && manifest.version,
    };
  } catch (error) {
    baseTarget.manifest = { present: true, valid: false, error: error.message };
  }
  let originalReceipt = null;
  const receiptPathStat = lstatOrNull(path.join(target, 'provenance.json'));
  let receiptUnsafe = Boolean(receiptPathStat && (receiptPathStat.isSymbolicLink() || !receiptPathStat.isFile()));
  try {
    originalReceipt = readReceipt(target);
    baseTarget.receipt = {
      present: Boolean(lstatOrNull(path.join(target, 'provenance.json'))),
      valid: Boolean(originalReceipt),
      schema: originalReceipt && originalReceipt.schema,
      source_version: originalReceipt && originalReceipt.sourceVersion,
    };
  } catch (error) {
    receiptUnsafe = receiptUnsafe || Boolean(receiptPathStat && (receiptPathStat.isSymbolicLink() || !receiptPathStat.isFile()));
    baseTarget.receipt = {
      present: Boolean(lstatOrNull(path.join(target, 'provenance.json'))),
      valid: false,
      error: error.message,
    };
  }
  const diff = compareSourceInventory(source, target, sourceFiles, sourceDigests);
  const ownership = originalReceipt
    ? inspectReceiptOwnership(target, originalReceipt)
    : { changed: [], unsafe: [] };
  const unownedSourcePaths = originalReceipt
    ? findUnownedSourcePaths(target, sourceFiles, originalReceipt)
    : { unowned: [], unsafe: [] };
  const sourcePathSet = new Set(sourceFiles);
  const removedOwnedPaths = originalReceipt
    ? Object.keys(originalReceipt.fingerprints || {}).filter((relative) => !sourcePathSet.has(relative))
    : [];
  let classification = 'AGY_OWNED';
  let state = 'CURRENT';
  let status = 'PASS';
  let nextAction = null;
  if (baseTarget.git_marker.present && !baseTarget.git_marker.physical) {
    classification = 'UNSAFE_TARGET';
    state = 'BLOCKED';
    status = 'BLOCKED';
    nextAction = 'owner must inspect and replace the symlinked .git marker before installation';
  } else if (baseTarget.git_marker.present && !baseTarget.receipt.valid) {
    classification = 'FOREIGN_CHECKOUT';
    state = 'BLOCKED';
    status = 'BLOCKED';
    nextAction = 'owner must independently back up, move, or retire the foreign checkout, then run a clean AGY install';
  } else if (!baseTarget.receipt.valid) {
    classification = 'UNOWNED_TARGET';
    state = 'BLOCKED';
    status = 'BLOCKED';
    nextAction = 'owner must independently back up, move, or retire the unowned target, then run a clean AGY install';
  } else if (receiptUnsafe || ownership.unsafe.length || unownedSourcePaths.unsafe.length) {
    classification = 'UNSAFE_TARGET';
    state = 'BLOCKED';
    status = 'BLOCKED';
    nextAction = 'owner must review changed target files and receipt ownership before running AGY update';
  } else if (ownership.changed.length || unownedSourcePaths.unowned.length) {
    classification = 'OWNED_CHANGED';
    state = 'BLOCKED';
    status = 'BLOCKED';
    nextAction = 'owner must review changed target files and receipt ownership before running AGY update';
  } else if (diff.counts.changed || diff.counts.missing || removedOwnedPaths.length) {
    classification = 'AGY_OWNED';
    state = 'STALE';
    status = 'PASS';
    nextAction = 'run install-agy-plugin.js update after reviewing the source package';
  }
  return {
    schema: DIAGNOSTIC_SCHEMA,
    status,
    state,
    classification,
    source: sourceReport,
    target: baseTarget,
    diff,
    next_action: nextAction,
    mutation: { performed: false },
  };
}

function ownedFileMatches(root, relative, receipt, budget = null) {
  const target = assertPhysicalPath(root, path.join(root, relative), 'AGY target path');
  const stat = lstatOrNull(target);
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`AGY owned path is not a regular file: ${relative}`);
  if (!receipt.fingerprints || !receipt.fingerprints[relative]) return false;
  const content = budget
    ? budget.readFile(target, stat, `AGY target path: ${relative}`)
    : readFileBounded(target);
  return sha256Hex(content) === receipt.fingerprints[relative];
}

function metadataMatches(root, relative, receipt, budget = null) {
  if (!PACKAGE_METADATA.has(relative)) return false;
  const target = assertPhysicalPath(root, path.join(root, relative), 'AGY metadata path');
  const stat = lstatOrNull(target);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
  const content = budget
    ? budget.readFile(target, stat, `AGY metadata path: ${relative}`)
    : readFileBounded(target);
  if (relative === 'provenance.json') {
    return content.toString('utf8') === `${JSON.stringify(receipt)}\n`;
  }
  if (relative !== 'fingerprints.json') return false;
  return content.toString('utf8') === `${JSON.stringify({ files: receipt.fingerprints || {}, schema: PACKAGE_SCHEMA })}\n`;
}

function inspectReceiptOwnership(root, receipt) {
  const changed = [];
  const unsafe = [];
  const budget = createTraversalBudget();
  const inspectPath = (relative, matches) => {
    let target;
    try {
      target = assertPhysicalPath(root, path.join(root, relative), 'AGY target path');
    } catch (error) {
      unsafe.push(relative);
      return;
    }
    const stat = lstatOrNull(target);
    if (!stat) {
      changed.push(relative);
      return;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      unsafe.push(relative);
      return;
    }
    if (!matches()) changed.push(relative);
  };

  for (const relative of Object.keys(receipt.fingerprints || {}).sort()) {
    inspectPath(relative, () => ownedFileMatches(root, relative, receipt, budget));
  }
  for (const relative of ['fingerprints.json', 'provenance.json']) {
    inspectPath(relative, () => metadataMatches(root, relative, receipt, budget));
  }
  return { changed, unsafe };
}

function findUnownedSourcePaths(root, sourceFiles, receipt) {
  const unowned = [];
  const unsafe = [];
  const fingerprints = receipt.fingerprints || {};
  for (const relative of sourceFiles) {
    if (relative === 'provenance.json' || relative === 'fingerprints.json'
      || Object.prototype.hasOwnProperty.call(fingerprints, relative)) continue;
    let target;
    try {
      target = assertPhysicalPath(root, path.join(root, relative), 'AGY target path');
    } catch (error) {
      unsafe.push(relative);
      continue;
    }
    const stat = lstatOrNull(target);
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isFile()) unsafe.push(relative);
    else unowned.push(relative);
  }
  return { unowned, unsafe };
}

function removeEmptyDirectories(root) {
  const directories = [];
  const budget = createTraversalBudget();
  const walk = (directory, depth) => {
    const realDirectory = budget.enterDirectory(directory, depth);
    try {
      for (const entry of readDirectoryEntries(directory, { budget })) {
        const child = path.join(directory, entry.name);
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          walk(child, depth + 1);
          directories.push(child);
        }
      }
    } finally {
      budget.leaveDirectory(realDirectory);
    }
  };
  walk(root, 0);
  directories.push(root);
  for (const directory of directories.sort((a, b) => b.length - a.length)) {
    if (readDirectoryEntries(directory).length === 0) fs.rmdirSync(directory);
  }
}

function removeReceiptOwned(root, receipt) {
  const removed = [];
  const files = Object.keys(receipt.fingerprints || {}).sort();
  // Preflight every generated file and metadata before deleting anything so a
  // later collision cannot leave a partially rolled-back package.
  for (const relative of files) {
    if (!ownedFileMatches(root, relative, receipt)) throw new Error(`AGY rollback collision: ${relative} was changed outside the receipt`);
  }
  for (const relative of ['fingerprints.json', 'provenance.json']) {
    const target = assertPhysicalPath(root, path.join(root, relative), 'AGY rollback path');
    const stat = lstatOrNull(target);
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`AGY rollback metadata is not a regular file: ${relative}`);
    if (!metadataMatches(root, relative, receipt)) throw new Error(`AGY rollback collision: ${relative} was changed outside the receipt`);
  }
  for (const relative of files) {
    fs.unlinkSync(path.join(root, relative));
    removed.push(relative);
  }
  for (const relative of ['fingerprints.json', 'provenance.json']) {
    const target = path.join(root, relative);
    const stat = lstatOrNull(target);
    if (!stat) continue;
    fs.unlinkSync(target);
    removed.push(relative);
  }
  removeEmptyDirectories(root);
  return removed.sort();
}

function resolveAgyInstallRoot(homeDirectory = os.homedir(), contract = loadAgyPathContract()) {
  return resolveAgyInstallPaths(homeDirectory, contract).canonical;
}

function resolveAgyInstallCandidates(homeDirectory = os.homedir(), contract = loadAgyPathContract()) {
  return resolveAgyInstallPaths(homeDirectory, contract);
}

function observeAgyInstallCandidate(candidate) {
  const stat = lstatOrNull(candidate.root);
  const base = {
    role: candidate.role,
    root: candidate.root,
    exists: Boolean(stat),
    installed: false,
    classification: 'ABSENT',
  };
  if (!stat) return base;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { ...base, installed: true, classification: 'FOREIGN_CHECKOUT', reason: 'candidate root is not a physical directory' };
  }

  let entries;
  try {
    entries = readDirectoryEntries(candidate.root, { sort: true, localeSort: true });
  } catch (error) {
    return { ...base, installed: true, classification: 'FOREIGN_CHECKOUT', reason: `candidate root cannot be inspected: ${error.message}` };
  }
  const names = entries.map((entry) => entry.name);
  const incidentalOnly = names.length === 0 || names.every((name) => INCIDENTAL_CANDIDATE_ENTRIES.has(name));
  const gitMarker = lstatOrNull(path.join(candidate.root, '.git'));
  let receipt = null;
  let receiptError = null;
  try {
    receipt = readReceipt(candidate.root);
  } catch (error) {
    receiptError = error;
  }
  if (receipt) {
    const ownership = inspectReceiptOwnership(candidate.root, receipt);
    if (ownership.unsafe.length > 0 || ownership.changed.length > 0) {
      return {
        ...base,
        installed: true,
        classification: 'MODIFIED_MANAGED',
        reason: 'receipt-owned AGY content is missing, changed, or unsafe',
        receipt: { valid: true, changed: ownership.changed, unsafe: ownership.unsafe },
      };
    }
    return { ...base, installed: true, classification: 'AGY_OWNED', receipt: { valid: true } };
  }
  if (gitMarker) {
    return {
      ...base,
      installed: true,
      classification: 'FOREIGN_CHECKOUT',
      receipt: { present: Boolean(lstatOrNull(path.join(candidate.root, 'provenance.json'))), valid: false },
    };
  }
  if (receiptError) {
    return {
      ...base,
      installed: true,
      classification: 'INVALID_RECEIPT',
      reason: receiptError.message,
      receipt: { present: true, valid: false },
    };
  }
  if (incidentalOnly) return { ...base, classification: 'EMPTY_INCIDENTAL' };
  return { ...base, installed: true, classification: 'LEGACY_UNBOUND' };
}

// The package of the native route (`agy plugin install dist/plugin`), or null.
// It needs its manifest and the package receipt of `dist/plugin`, which is never
// the receipt of this installer.
function readNativeAgyPackage(root) {
  try {
    const manifest = readJsonFile(root, path.join('.antigravity-plugin', 'plugin.json'), 'AGY native manifest');
    if (!manifest || manifest.name !== 'dhpk') return null;
    const receipt = readJsonFile(root, 'provenance.json', 'AGY target receipt');
    if (!receipt || receipt.schema !== NATIVE_RECEIPT_SCHEMA) return null;
    const { version } = manifest;
    return { version: typeof version === 'string' && version ? version : null };
  } catch (_) {
    return null;
  }
}

// The roots that hold anything, custom or native.
function installedAgyRoots(homeDirectory = os.homedir(), contract = loadAgyPathContract()) {
  return existingTargets(resolveAgyInstallCandidates(path.resolve(homeDirectory), contract)).map((candidate) => candidate.root);
}

// The uninstall of this installer works only for an unchanged install that it owns.
function ownedAgyRemovals(roots) {
  return [...new Set(roots)]
    .filter((root) => observeAgyInstallCandidate({ role: 'target', root }).classification === 'AGY_OWNED')
    .map(agyUninstallRemediation);
}

// The removal that works for these roots. The native package has its own
// client, and any other target is left to its owner.
function agyRemovalRemediation(roots) {
  const owned = ownedAgyRemovals(roots);
  if (owned.length) return owned;
  if (!roots.length) {
    return [planBoundary.remediation('manual-inspection', 'The AGY installer has nothing installed; there is nothing to uninstall.')];
  }
  if (roots.every((root) => readNativeAgyPackage(root))) {
    return [planBoundary.remediation('uninstall', 'Remove the native dhpk package with the AGY client.', {
      command: 'agy plugin uninstall dhpk',
    })];
  }
  return [planBoundary.remediation('manual-inspection',
    `Inspect ${roots.join(', ')} yourself; the AGY installer cannot remove it.`)];
}

// Whether the directory is gone after the uninstall of this installer: it owns
// the install, and no other file is in it.
function isRemovedByUninstall(root) {
  if (observeAgyInstallCandidate({ role: 'target', root }).classification !== 'AGY_OWNED') return false;
  const owned = new Set([...Object.keys(readReceipt(root).fingerprints || {}), 'fingerprints.json', 'provenance.json']);
  const budget = createTraversalBudget();
  const onlyOwned = (directory, depth) => {
    const realDirectory = budget.enterDirectory(directory, depth);
    try {
      return readDirectoryEntries(directory, { budget }).every((entry) => {
        const child = path.join(directory, entry.name);
        return entry.isDirectory()
          ? onlyOwned(child, depth + 1)
          : owned.has(path.relative(root, child).split(path.sep).join('/'));
      });
    } finally {
      budget.leaveDirectory(realDirectory);
    }
  };
  try {
    return onlyOwned(root, 0);
  } catch (_) {
    return false;
  }
}

// The way from the installed roots to the native package. `agy plugin install`
// replaces an existing directory without a question, so its command is given
// only when no file outside the package can be lost.
function agyNativeSteps(roots) {
  const present = roots.filter((root) => observeAgyInstallCandidate({ role: 'target', root }).installed);
  const custom = present.filter((root) => !readNativeAgyPackage(root));
  const removals = ownedAgyRemovals(custom);
  const kept = custom.filter((root) => !isRemovedByUninstall(root));
  if (kept.length) {
    // The native install replaces the canonical directory only.
    const canonical = path.join(path.sep, loadAgyPathContract().canonical_relative);
    const replaced = kept.filter((root) => path.resolve(root).endsWith(canonical));
    return [...removals, planBoundary.remediation('manual-inspection',
      `Back up ${kept.join(', ')} and move it away: it holds files that the AGY installer does not remove`
      + `${replaced.length ? `, and the native install replaces the directory at ${replaced.join(', ')}` : ''}. `
      + 'Then follow docs/platform-installation.md#native-agy.')];
  }
  return [...removals, ...(custom.length < present.length
    ? [nativeUpdateRemediation('agy-plugin')]
    : nativeRemediation('agy-plugin'))];
}

function candidateRoots(paths) {
  return [
    { role: 'canonical', root: paths.canonical },
    ...paths.legacy.map((root, index) => ({ role: `legacy-${index + 1}`, root })),
  ];
}

function existingTargets(paths) {
  return candidateRoots(paths)
    .map(observeAgyInstallCandidate)
    .filter((candidate) => candidate.installed);
}

function inspectAgyInstallTargets({ sourceRoot, targetRoot = null, homeDirectory = os.homedir(), contract = loadAgyPathContract() } = {}) {
  if (targetRoot) {
    return inspectAgyPlugin({ sourceRoot, targetRoot });
  }
  const paths = resolveAgyInstallCandidates(homeDirectory, contract);
  const observations = candidateRoots(paths).map(observeAgyInstallCandidate);
  const existing = observations.filter((candidate) => candidate.installed);
  if (existing.length > 1) {
    return {
      schema: DIAGNOSTIC_SCHEMA,
      status: 'BLOCKED',
      state: 'BLOCKED',
      classification: 'AMBIGUOUS_TARGETS',
      contract: paths.contract,
      candidates: observations.map((candidate) => ({
        role: candidate.role,
        root: candidate.root,
        exists: candidate.exists,
        installed: candidate.installed,
        classification: candidate.classification,
      })),
      next_action: 'choose one owner-approved target and use --target explicitly, or run migrate after removing the ambiguity',
      mutation: { performed: false },
    };
  }
  const selected = existing[0] || { role: 'canonical', root: paths.canonical };
  const report = inspectAgyPlugin({ sourceRoot, targetRoot: selected.root });
  report.contract = paths.contract;
  report.target_role = selected.role;
  if (selected.role !== 'canonical' && report.status === 'PASS' && report.classification === 'AGY_OWNED') {
    report.state = 'LEGACY';
    report.classification = 'LEGACY_OWNED';
    report.next_action = 'run install-agy-plugin.js migrate after reviewing the legacy receipt';
  }
  return report;
}

function resolveAgyInstallTarget({ targetRoot = null, homeDirectory = os.homedir(), contract = loadAgyPathContract() } = {}) {
  if (targetRoot) return path.resolve(targetRoot);
  const paths = resolveAgyInstallCandidates(homeDirectory, contract);
  const existing = existingTargets(paths);
  if (existing.length > 1) throw new Error(`AGY installation has ambiguous targets: ${existing.map((candidate) => candidate.root).join(', ')}`);
  if (existing.some((candidate) => candidate.role !== 'canonical')) {
    throw new Error(`AGY legacy installation detected at ${existing[0].root}; use the explicit migrate action before installing at the canonical path`);
  }
  return paths.canonical;
}

function migrateAgyPlugin({ sourceRoot, homeDirectory = os.homedir(), contract = loadAgyPathContract() } = {}) {
  if (!sourceRoot) throw new Error('sourceRoot is required');
  const paths = resolveAgyInstallCandidates(homeDirectory, contract);
  const existing = existingTargets(paths);
  if (existing.length !== 1 || existing[0].role === 'canonical') {
    throw new Error(existing.length === 0
      ? 'AGY legacy installation is absent'
      : 'AGY migration requires exactly one receipt-owned legacy target');
  }
  const legacy = existing[0].root;
  const inspected = inspectAgyPlugin({ sourceRoot, targetRoot: legacy });
  if (inspected.status !== 'PASS' || !['AGY_OWNED', 'LEGACY_OWNED'].includes(inspected.classification)) {
    throw new Error(`AGY migration is blocked for ${legacy}: ${inspected.classification || inspected.state}`);
  }
  const installed = installAgyPlugin({ sourceRoot, targetRoot: paths.canonical, mode: 'install' });
  try {
    const removed = rollbackAgyPlugin({ targetRoot: legacy });
    return {
      schema: DIAGNOSTIC_SCHEMA,
      status: 'PASS',
      state: 'MIGRATED',
      classification: 'MIGRATED_LEGACY',
      contract: paths.contract,
      fromRoot: legacy,
      targetRoot: paths.canonical,
      removed: removed.removed,
      receipt: installed.receipt,
      mutation: { performed: true },
    };
  } catch (error) {
    try { rollbackAgyPlugin({ targetRoot: paths.canonical }); } catch (rollbackError) { /* preserve original failure */ }
    throw new Error(`AGY migration rollback restored the legacy target after failure: ${error.message}`);
  }
}

function installAgyPlugin({ sourceRoot, targetRoot, mode = 'update' } = {}) {
  if (!sourceRoot || !targetRoot) throw new Error('sourceRoot and targetRoot are required');
  if (!['install', 'update'].includes(mode)) throw new Error(`unsupported AGY install mode: ${mode}`);
  const source = path.resolve(sourceRoot);
  const target = path.resolve(targetRoot);
  if (isInside(source, target) || isInside(target, source)) {
    throw new Error('AGY source and target roots must be independent directories');
  }
  const checked = validateAgyPluginPackage(source);
  if (!checked.ok) throw new Error(`AGY source package is invalid: ${checked.errors.join('; ')}`);
  ensurePhysicalDirectory(path.dirname(target), 'AGY target parent');
  const targetStat = lstatOrNull(target);
  if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isDirectory())) throw new Error(`AGY target root must be a physical directory: ${target}`);

  const existingReceipt = readReceipt(target);
  const sourceFiles = listPhysicalFiles(source, INSTALL_WALK_LABELS);
  const collisions = [];
  for (const relative of sourceFiles) {
    const destination = path.join(target, relative);
    const stat = lstatOrNull(destination);
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isFile()) {
      collisions.push(relative);
      continue;
    }
    if (!existingReceipt || ((relative === 'provenance.json' || relative === 'fingerprints.json')
      ? !metadataMatches(target, relative, existingReceipt)
      : (!existingReceipt.fingerprints || !Object.prototype.hasOwnProperty.call(existingReceipt.fingerprints, relative) || !ownedFileMatches(target, relative, existingReceipt)))) {
      collisions.push(relative);
    }
  }
  if (collisions.length > 0) throw new Error(`AGY installation collision with foreign or changed files: ${collisions.sort().join(', ')}`);

  const staleFiles = [];
  if (existingReceipt) {
    const sourceFileSet = new Set(sourceFiles);
    for (const relative of Object.keys(existingReceipt.fingerprints || {}).sort()) {
      if (sourceFileSet.has(relative)) continue;
      if (!ownedFileMatches(target, relative, existingReceipt)) throw new Error(`AGY update collision: stale owned file changed: ${relative}`);
      staleFiles.push(relative);
    }
  }

  // Build the complete next installation beside the target.  Nothing in the
  // live target is deleted or overwritten until every source copy and receipt
  // check has succeeded.  Foreign files (including foreign symlinks) are
  // copied as entries, never followed, so an update remains receipt-owned and
  // preserves user material.
  const stagingRoot = fs.mkdtempSync(path.join(path.dirname(target), `.agy-plugin-stage-${process.pid}-`));
  const directoryModes = new Map();
  const removed = [...staleFiles];
  let promoted = false;
  try {
    const targetMode = targetStat ? targetStat.mode & 0o7777 : 0o755;
    fs.chmodSync(stagingRoot, targetMode | 0o700);
    directoryModes.set(stagingRoot, targetMode);
    if (targetStat) copyTreePreservingEntries(target, stagingRoot, directoryModes);
    for (const relative of staleFiles) removeStagedEntry(stagingRoot, relative);
    for (const relative of sourceFiles) copySourceFileToStaging(source, stagingRoot, relative);
    removeEmptyDirectories(stagingRoot);
    restoreDirectoryModes(directoryModes);
    fs.chmodSync(stagingRoot, targetMode);

    const stagedReceipt = readReceipt(stagingRoot);
    if (!stagedReceipt) throw new Error('AGY staged installation has no owner receipt');
    const backup = targetStat ? path.join(path.dirname(target), `.agy-plugin-backup-${process.pid}-${Date.now()}`) : null;
    if (backup) {
      fs.renameSync(target, backup);
      try {
        fs.renameSync(stagingRoot, target);
      } catch (error) {
        fs.renameSync(backup, target);
        promoted = false;
        throw error;
      }
      promoted = true;
      fs.rmSync(backup, { recursive: true, force: true });
    } else {
      fs.renameSync(stagingRoot, target);
      promoted = true;
    }
    return {
      targetRoot: target,
      mode,
      installed: sourceFiles,
      removed: removed.sort(),
      previousReceipt: existingReceipt,
      receipt: stagedReceipt,
    };
  } finally {
    if (!promoted && lstatOrNull(stagingRoot)) fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

function rollbackAgyPlugin({ targetRoot, receipt = null } = {}) {
  if (!targetRoot) throw new Error('targetRoot is required');
  const target = path.resolve(targetRoot);
  const stat = lstatOrNull(target);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`AGY target root is missing or unsafe: ${target}`);
  const current = readReceipt(target);
  if (!current) throw new Error('AGY target has no owner receipt');
  if (receipt && JSON.stringify(receipt.fingerprints || {}) !== JSON.stringify(current.fingerprints || {})) {
    throw new Error('AGY rollback receipt does not match the installed owner receipt');
  }
  const removed = removeReceiptOwned(target, current);
  return { targetRoot: target, removed, receipt: current };
}

function uninstallAgyPlugin(options = {}) {
  return rollbackAgyPlugin(options);
}

module.exports = {
  SURFACE,
  resolveAgyInstallRoot,
  resolveAgyInstallCandidates,
  observeAgyInstallCandidate,
  readNativeAgyPackage,
  installedAgyRoots,
  ownedAgyRemovals,
  agyRemovalRemediation,
  agyNativeSteps,
  inspectAgyInstallTargets,
  resolveAgyInstallTarget,
  migrateAgyPlugin,
  inspectAgyPlugin,
  sourceFileDigests,
  compareSourceInventory,
  installAgyPlugin,
  rollbackAgyPlugin,
  uninstallAgyPlugin,
};
