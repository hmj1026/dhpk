'use strict';

// Read-only view of an installed AGY package for status and dhpk-install.  The
// custom installer is retired: a root counts as owned only when its receipt and
// every file that the receipt names still match.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PACKAGE_RECEIPT_SURFACES, readPackageProvenance } = require('./platform-provenance');
const {
  createTraversalBudget,
  readFileBounded,
  readDirectoryEntries,
  lstatOrNull,
  isInside,
} = require('./bounded-filesystem');
const { sha256Hex } = require('./content-fingerprint');
const {
  loadAgyPathContract,
  resolveAgyInstallPaths,
} = require('./agy-path-contract');
const planBoundary = require('./plan-boundary-envelope');
const { NATIVE_HOSTS } = require('./native-hosts');
const { LAST_UNINSTALL_RELEASE, agyUninstallRemediation, nativeRemediation, nativeUpdateRemediation } = require('./retired-install-routes');

const SURFACE = 'agy-plugin';
const PACKAGE_SCHEMA = PACKAGE_RECEIPT_SURFACES['agy-plugin'].schema;
const NATIVE_RECEIPT_SCHEMA = 'dhpk.portable-core-package.v1';
const PACKAGE_METADATA = new Set(['plugin.json', 'provenance.json', 'fingerprints.json']);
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

function readReceipt(root) {
  const receiptPath = path.join(root, 'provenance.json');
  const receiptStat = lstatOrNull(receiptPath);
  if (!receiptStat) return null;
  if (receiptStat.isSymbolicLink() || !receiptStat.isFile()) throw new Error('AGY target receipt is not a regular file');
  // The installed Package Receipt is the retired installer's ownership record.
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

function ownedFileMatches(root, relative, receipt, budget) {
  const target = assertPhysicalPath(root, path.join(root, relative), 'AGY target path');
  const stat = lstatOrNull(target);
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`AGY owned path is not a regular file: ${relative}`);
  if (!receipt.fingerprints || !receipt.fingerprints[relative]) return false;
  const content = budget.readFile(target, stat, `AGY target path: ${relative}`);
  return sha256Hex(content) === receipt.fingerprints[relative];
}

function metadataMatches(root, relative, receipt, budget) {
  if (!PACKAGE_METADATA.has(relative)) return false;
  const target = assertPhysicalPath(root, path.join(root, relative), 'AGY metadata path');
  const stat = lstatOrNull(target);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
  const content = budget.readFile(target, stat, `AGY metadata path: ${relative}`);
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

function realPathOrNull(target) {
  try {
    return fs.realpathSync(target);
  } catch (_) {
    return null;
  }
}

// The canonical root and each legacy root. AGY 1.6.4 moves the legacy `plugins`
// directory to the canonical one and leaves a symlink, so a legacy root can be
// the canonical directory under its old name. `aliasOf` marks that root.
function listAgyInstallCandidates(homeDirectory = os.homedir(), contract = loadAgyPathContract()) {
  const paths = resolveAgyInstallPaths(homeDirectory, contract);
  const canonicalReal = realPathOrNull(paths.canonical);
  return [
    { role: 'canonical', root: paths.canonical },
    ...paths.legacy.map((root, index) => {
      const candidate = { role: `legacy-${index + 1}`, root };
      const isAlias = canonicalReal !== null && realPathOrNull(root) === canonicalReal;
      return isAlias ? { ...candidate, aliasOf: paths.canonical } : candidate;
    }),
  ];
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
  // The canonical candidate reports this directory; it is not a second install.
  if (candidate.aliasOf) return { ...base, classification: 'CANONICAL_ALIAS', aliasOf: candidate.aliasOf };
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
// the receipt of the retired installer.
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
  return listAgyInstallCandidates(path.resolve(homeDirectory), contract)
    .map(observeAgyInstallCandidate)
    .filter((candidate) => candidate.installed)
    .map((candidate) => candidate.root);
}

// The advice for each unchanged custom install that the retired installer owns.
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
      command: NATIVE_HOSTS.agy.remove.join(' && '),
    })];
  }
  return [planBoundary.remediation('manual-inspection',
    `Inspect ${roots.join(', ')} yourself; this release cannot remove it.`)];
}

// The way from the installed roots to the native package. `agy plugin install`
// replaces an existing directory without a question, so its command is not given
// while a custom install is there.
function agyNativeSteps(roots) {
  const present = roots.filter((root) => observeAgyInstallCandidate({ role: 'target', root }).installed);
  const custom = present.filter((root) => !readNativeAgyPackage(root));
  if (custom.length) {
    // The native install replaces the canonical directory only.
    const canonical = path.join(path.sep, loadAgyPathContract().canonical_relative);
    const replaced = custom.filter((root) => path.resolve(root).endsWith(canonical));
    return [planBoundary.remediation('manual-inspection',
      `Back up ${custom.join(', ')} and move it away: this release cannot uninstall the custom AGY install, `
      + `and dhpk ${LAST_UNINSTALL_RELEASE} is the last release that can`
      + `${replaced.length ? `. The native install replaces the directory at ${replaced.join(', ')}` : ''}. `
      + 'Then follow docs/platform-installation.md#native-agy.')];
  }
  return present.length
    ? [nativeUpdateRemediation('agy-plugin')]
    : nativeRemediation('agy-plugin');
}

module.exports = {
  listAgyInstallCandidates,
  observeAgyInstallCandidate,
  readNativeAgyPackage,
  installedAgyRoots,
  ownedAgyRemovals,
  agyRemovalRemediation,
  agyNativeSteps,
};
