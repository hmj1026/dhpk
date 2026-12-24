'use strict';

// Apply a native projection plan and record its effects in the project journal.
const { OSError, ValueError, errorText, isDict, isDirFollow, isExit, isLink, isOSOrValueError, isStr, isValueError, lexists, pyJsonDumps, pyJsonLoads, pySorted, rethrowExit, sha256, uuidHex } = require('./python-compat');
const fs = require('node:fs');
const { lstatOrNull, readBoundedJson } = require('../bounded-filesystem');
const journalCore = require('../projection-journal');
const path = require('node:path');
const planBoundary = require('../plan-boundary-envelope');
const { installerUpdateCommand, projectSyncCommand } = require('../project-sync-command');
const { inspectProjectSyncReceipts, nativeReceiptFingerprintIssue, retainedSkillIds } = require('./project-sync-receipts');
const sharedBindings = require('../shared-projection-bindings');

const BACKUP_DIR = '.dhpk-backups';
const SHARED_LEDGER = '.agents/.dhpk-installed.json';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function createInstallerReconciliation({
  session, ADOPT_PATHS, CODEX_ROOT, DEST_REL, INSTALLER_ROOT, MANAGED_KINDS, MANIFEST,
  MIGRATE, NATIVE_STAGE, NATIVE_TOMBSTONES, PLUGIN_ROOT, PROJECT_ROOT, SOURCE_KINDS, SRC_REL,
  SURFACE_LABEL, UNINSTALL, UPDATE, backupRecords, beginTransaction, classifyLegacyNativeDeclaredSkills,
  compatibilityProvesSkill, consumerEvidenceEnvKey, copyFdEntry, copySourceIntoStage,
  declaredSkillPublicNames, effectiveMaterializationMode, ensureCodexRootSafe, ensureManifestSafe, env,
  evidencePaths, exactSourceMatch, exit, fdEntryExists, fingerprintFdEntry, fingerprintSource,
  fsyncFdEntry, isOrphanOnlyProjection, isOwned, makeEntry, markRollbackIncomplete,
  matchesEffectiveMaterialization, noteSharedProjectionSkip, openRelativeDirectory, print, printErr,
  printSummary, pyTruthy, receiptDestination, receiptDocument, receiptHasRetiredProfile,
  receiptOwnedNativeDeclaredDestsBlockSharedProjection, receiptPathMissing, receiptText, recordOwnership,
  recordPath, recordedCopyFingerprint, relocatableProjectOverlapsSource, removeFdEntry, reportManagedContentFailure,
  reportStaleReceipt, retireCompatibilityDuplicates, retirementForEntry, safeDestination, safeDestinationFingerprint,
  selectedSharedProjectionIds, sharedProjectionAvailable, sharedProjectionHost, skipNativeSkillKind,
  targetFor, uniqueRetirementRows, validateSourceTree, verifyStagedMaterialization,
}) {
  function txRelative(absolute) {
    return journalCore.effectRelative(PROJECT_ROOT, absolute);
  }

  // open_relative_directory(create=True) inside the transaction: missing
  // components are recorded, then created with mode 0700.
  function txDirectory(relative) {
    const target = relative ? path.join(CODEX_ROOT, ...relative.split('/')) : CODEX_ROOT;
    if (session.TX && !lexists(target)) journalCore.recordParents(session.TX, path.join(target, '.x'), PROJECT_ROOT, 0o700);
    return openRelativeDirectory(relative, { create: true });
  }

  function txTransientDirectory(name) {
    const target = path.join(CODEX_ROOT, name);
    if (!lexists(target)) {
      txDirectory('');
      journalCore.recordTransientDirectory(session.TX, target);
    }
    return target;
  }

  function backupRunDirectory() {
    const relative = `${BACKUP_DIR}/${session.BACKUP_RUN}`;
    const target = path.join(CODEX_ROOT, BACKUP_DIR, session.BACKUP_RUN);
    if (!lexists(target)) {
      txDirectory(BACKUP_DIR);
      session.TX.journal.native.backups = relative;
      // Kept after the commit as receipt evidence; removed by a rollback.
      journalCore.recordTransientDirectory(session.TX, target);
      fs.chmodSync(target, 0o700 & ~process.umask());
    }
    return target;
  }

  // Detach an entry into the run's tombstones; it is deleted only after the
  // commit point, so a rollback can put it back.
  function detachEntry(parent, name) {
    const tombstones = txTransientDirectory(NATIVE_TOMBSTONES);
    const target = path.join(tombstones, uuidHex());
    journalCore.recordRename(session.TX, path.join(parent, name), target);
    return target;
  }

  // Remove one receipt-relative entry (detach now, delete after commit).
  function removeRelativePath(relative, expectedFingerprint = null) {
    safeDestination(relative);
    const index = relative.lastIndexOf('/');
    const parent = openRelativeDirectory(index < 0 ? '' : relative.slice(0, index));
    const name = relative.slice(index + 1);
    if (!fdEntryExists(parent, name)) return;
    if (expectedFingerprint !== null && fingerprintFdEntry(parent, name) !== expectedFingerprint) throw new ValueError(`destination changed before removal: ${relative}`);
    const detached = detachEntry(parent, name);
    if (expectedFingerprint !== null && fingerprintFdEntry(path.dirname(detached), path.basename(detached)) !== expectedFingerprint) {
      journalCore.recordRename(session.TX, detached, path.join(parent, name));
      throw new ValueError(`destination changed during removal: ${relative}`);
    }
  }

  // Copy a proven managed target into the run's rollback-addressable backups.
  function backupDestination(relative, destination, reason) {
    safeDestination(relative);
    const index = relative.lastIndexOf('/');
    const sourceParent = openRelativeDirectory(index < 0 ? '' : relative.slice(0, index));
    const name = relative.slice(index + 1);
    if (!fdEntryExists(sourceParent, name)) return null;
    backupRunDirectory();
    const backupRelative = `${BACKUP_DIR}/${session.BACKUP_RUN}/${relative}`;
    const backupIndex = backupRelative.lastIndexOf('/');
    const backupParent = openRelativeDirectory(backupRelative.slice(0, backupIndex), { create: true });
    const backupName = backupRelative.slice(backupIndex + 1);
    if (fdEntryExists(backupParent, backupName)) throw new ValueError(`rollback backup already exists: ${relative}`);
    copyFdEntry(sourceParent, name, backupParent, backupName);
    fsyncFdEntry(backupParent, backupName);
    const originalFingerprint = fingerprintFdEntry(sourceParent, name);
    const publicBackup = `${DEST_REL}/${backupRelative}`;
    backupRecords.push({ path: publicBackup, original: relative, reason, fingerprint: originalFingerprint });
    recordPath('backed_up', relative);
    return publicBackup;
  }

  // Build the new projection in the run's stage, verify it, and publish it
  // with one recorded rename; an existing destination is detached first.
  function installDescriptorSafe(source, destination, replaceExisting = true) {
    const relative = path.relative(CODEX_ROOT, destination).split(path.sep).join('/');
    safeDestination(relative);
    validateSourceTree(source, 'install source', [PLUGIN_ROOT, INSTALLER_ROOT]);
    const sourceFp = fingerprintSource(source);
    const index = relative.lastIndexOf('/');
    const parentRelative = index < 0 ? '' : relative.slice(0, index);
    const name = relative.slice(index + 1);
    const stageRoot = txTransientDirectory(NATIVE_STAGE);
    const stage = path.join(stageRoot, uuidHex());
    fs.mkdirSync(stage, { mode: 0o700 });
    if (effectiveMaterializationMode(relative) === 'symlink') fs.symlinkSync(source, path.join(stage, name), isDirFollow(source) ? 'dir' : 'file');
    else copySourceIntoStage(source, name, stage, relative);
    fsyncFdEntry(stage, name);
    if (fingerprintSource(source) !== sourceFp) throw new ValueError(`install source changed during materialization: ${relative}; run a fresh update`);
    const expectedProjection = fingerprintFdEntry(stage, name, false);
    if (!verifyStagedMaterialization(source, relative, stage, name, sourceFp, expectedProjection)) throw new ValueError(`install materialization changed: ${relative}; run a fresh update`);
    const parent = txDirectory(parentRelative);
    if (fdEntryExists(parent, name)) {
      if (!replaceExisting) throw new ValueError(`install destination already exists: ${relative}`);
      detachEntry(parent, name);
    }
    journalCore.recordRename(session.TX, path.join(stage, name), path.join(parent, name));
    let publishedMatches = false;
    try {
      publishedMatches = verifyStagedMaterialization(source, relative, parent, name, sourceFp, expectedProjection);
    } catch (error) {
      if (!isOSOrValueError(error)) throw error;
    }
    let sourceMatches = false;
    try {
      sourceMatches = fingerprintSource(source) === sourceFp;
    } catch (error) {
      if (!isOSOrValueError(error)) throw error;
    }
    if (!publishedMatches || !sourceMatches) throw new ValueError(`install ${publishedMatches ? 'source' : 'published materialization'} changed: ${relative}; run a fresh update`);
  }

  function install(source, destination) {
    installDescriptorSafe(source, destination, true);
  }

  function installAtomic(source, destination) {
    installDescriptorSafe(source, destination, false);
  }

  // Publish one adoption: back up and quarantine the original, stage and
  // publish the replacement; the quarantine is deleted after the commit.
  function adoptMaterialized(source, destination, relative, expectedSource, expectedDestination) {
    const index = relative.lastIndexOf('/');
    const parentRelative = index < 0 ? '' : relative.slice(0, index);
    const name = relative.slice(index + 1);
    const parent = openRelativeDirectory(parentRelative);
    backupRunDirectory();
    const backupRelative = `${BACKUP_DIR}/${session.BACKUP_RUN}/${relative}`;
    const backupIndex = backupRelative.lastIndexOf('/');
    const backupParent = openRelativeDirectory(backupRelative.slice(0, backupIndex), { create: true });
    const backupName = backupRelative.slice(backupIndex + 1);
    if (!fdEntryExists(parent, name)) throw new ValueError(`adoption target disappeared: ${relative}; run a fresh plan`);
    if (fdEntryExists(backupParent, backupName)) throw new ValueError(`adoption backup already exists: ${relative}; retry with a fresh plan`);
    copyFdEntry(parent, name, backupParent, backupName);
    const actual = fingerprintFdEntry(backupParent, backupName);
    if (actual !== expectedDestination) {
      removeFdEntry(backupParent, backupName);
      throw new ValueError(`adoption preflight changed: ${relative}; run a fresh plan`);
    }
    fsyncFdEntry(backupParent, backupName);
    const publicBackup = `${DEST_REL}/${backupRelative}`;
    backupRecords.push({ path: publicBackup, original: relative, reason: 'explicit-adoption', fingerprint: actual });
    recordPath('backed_up', relative);
    const quarantine = detachEntry(parent, name);
    if (fingerprintFdEntry(path.dirname(quarantine), path.basename(quarantine)) !== expectedDestination) throw new ValueError(`adoption preflight changed: ${relative}; run a fresh plan`);
    if (fingerprintSource(source) !== expectedSource) throw new ValueError(`adoption source changed: ${relative}; run a fresh plan`);
    const stageRoot = txTransientDirectory(NATIVE_STAGE);
    const stage = path.join(stageRoot, uuidHex());
    fs.mkdirSync(stage, { mode: 0o700 });
    if (effectiveMaterializationMode(relative) === 'symlink') fs.symlinkSync(source, path.join(stage, name), isDirFollow(source) ? 'dir' : 'file');
    else copySourceIntoStage(source, name, stage, relative);
    fsyncFdEntry(stage, name);
    const expectedProjection = fingerprintFdEntry(stage, name, false);
    if (!verifyStagedMaterialization(source, relative, stage, name, expectedSource, expectedProjection)) throw new ValueError(`adoption materialization changed: ${relative}; run a fresh plan`);
    if (fingerprintSource(source) !== expectedSource) throw new ValueError(`adoption source changed: ${relative}; run a fresh plan`);
    if (fdEntryExists(parent, name)) throw new ValueError(`adoption target reappeared: ${relative}; run a fresh plan`);
    journalCore.recordRename(session.TX, path.join(stage, name), path.join(parent, name));
    let publishedMatches = false;
    try {
      publishedMatches = verifyStagedMaterialization(source, relative, parent, name, expectedSource, expectedProjection);
    } catch (error) {
      if (!isOSOrValueError(error)) throw error;
    }
    let sourceMatches = false;
    try {
      sourceMatches = fingerprintSource(source) === expectedSource;
    } catch (error) {
      if (!isOSOrValueError(error)) throw error;
    }
    if (!publishedMatches || !sourceMatches) throw new ValueError(`adoption ${publishedMatches ? 'source' : 'published materialization'} changed: ${relative}; run a fresh plan`);
    return publicBackup;
  }

  // Quarantine the receipt into the run's backups (kept as evidence).
  function archiveReceiptForUninstall(expectedFingerprint = null) {
    ensureManifestSafe();
    // A Host directory that was deleted by hand holds no receipt.
    if (!lstatOrNull(CODEX_ROOT)) return null;
    const root = openRelativeDirectory('', { create: false });
    const receiptName = path.basename(MANIFEST);
    if (!fdEntryExists(root, receiptName)) return null;
    backupRunDirectory();
    const backupRelative = `${BACKUP_DIR}/${session.BACKUP_RUN}/receipt.json`;
    if (lexists(path.join(CODEX_ROOT, ...backupRelative.split('/')))) throw new ValueError('uninstall receipt backup already exists; retry with a fresh transaction');
    if (expectedFingerprint !== null && fingerprintFdEntry(root, receiptName) !== expectedFingerprint) throw new ValueError('uninstall receipt changed before quarantine');
    journalCore.recordRename(session.TX, MANIFEST, path.join(CODEX_ROOT, ...backupRelative.split('/')));
    const publicBackup = `${DEST_REL}/${backupRelative}`;
    backupRecords.push({ path: publicBackup, original: `${DEST_REL}/.dhpk-installed.json`, reason: 'uninstall-receipt' });
    return publicBackup;
  }

  // Write the receipt as a recorded effect; the previous one is detached first.
  function saveReceipt(pluginVersion, fingerprint, entries, orphaned, counts, { legacyPending = false, state = null } = {}) {
    ensureManifestSafe();
    const receipt = receiptDocument(pluginVersion, fingerprint, entries, orphaned, counts, { legacyPending, state, transactionId: session.BACKUP_RUN, transactionFinal: true });
    const text = receiptText(receipt);
    const root = txDirectory('');
    if (fdEntryExists(root, path.basename(MANIFEST))) detachEntry(root, path.basename(MANIFEST));
    const relative = txRelative(MANIFEST);
    const digest = sha256(Buffer.from(text, 'utf8'));
    session.TX.effect('write-file', { path: relative, digest }, { kind: 'remove', args: { paths: [relative], mode: 'file', digest } }, () => {
      const descriptor = fs.openSync(MANIFEST, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
      try {
        fs.writeSync(descriptor, text);
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
    });
    return receipt;
  }

  // The single commit point, then the cleanup that follows it.
  function commitTransaction() {
    const cleanups = [];
    const native = [NATIVE_STAGE, NATIVE_TOMBSTONES].map((name) => path.join(CODEX_ROOT, name)).filter((target) => lexists(target)).map(txRelative);
    if (native.length) cleanups.push({ kind: 'remove', args: { paths: native, mode: 'tree' } });
    const projection = session.TX.journal.projection;
    if (isDict(projection) && Array.isArray(projection.cleanups)) cleanups.push(...projection.cleanups);
    session.TX.publish(cleanups);
    session.TX.finish();
    session.TX = null;
  }

  // Receipt publication plus commit; a failure before the commit rolls back.
  function saveReceiptAndCommit(pluginVersion, fingerprint, entries, orphaned, counts, options = {}) {
    try {
      const receipt = saveReceipt(pluginVersion, fingerprint, entries, orphaned, counts, options);
      commitTransaction();
      return receipt;
    } catch (error) {
      if (journalCore.isSimulatedCrash(error)) throw error;
      if (session.TX && !session.TX.committed) rollbackPending();
      throw error;
    }
  }

  function rollbackPending() {
    if (!session.TX || session.TX.committed) return [];
    const errors = [];
    try {
      session.TX.rollBack();
    } catch (error) {
      if (journalCore.isSimulatedCrash(error)) throw error;
      errors.push(errorText(error));
      markRollbackIncomplete(session.TX.journal, error);
    }
    session.TX = null;
    if (errors.length) printErr(`[install-codex-skills] ERROR: rollback incomplete: ${errors.join('; ')}`);
    return errors;
  }

  // Roll back the open transaction, report, then exit 2.
  function noteManagedContent(error) {
    if (typeof reportManagedContentFailure === 'function') reportManagedContentFailure(error);
  }

  function failOpenTransaction(error, message = null) {
    rollbackPending();
    printErr(`[install-codex-skills] ERROR: ${message ? message + ': ' : ''}${error instanceof Error ? errorText(error) : String(error)}`);
    noteManagedContent(error);
    exit(2, error?.code);
  }

  // ---------------------------------------------------------------------
  // Shared projection writes (in-process; recorded into the same journal)

  function sharedFailure(error, fallback) {
    const detail = error && error.message ? `FAIL [install-native-shared-skills]: ${error.message}` : '';
    const wrapped = new ValueError(detail || fallback);
    const code = error && error.projectionCode;
    if (code) {
      wrapped.projectionCode = code;
      wrapped.projectionDetails = { paths: Array.isArray(error.projectionDetails?.paths) ? error.projectionDetails.paths.slice() : [] };
    }
    return wrapped;
  }

  function installSharedProjection(selected = null) {
    const host = sharedProjectionHost();
    if (!host) throw new ValueError('shared projection install requires a cursor or codex Host');
    const ids = selected === null ? (session.SELECTION_EMITTED_IDS || []).slice() : selected.slice();
    if (ids.length === 0) throw new ValueError(`${SURFACE_LABEL} native-link install has an empty declared skill set`);
    const evidenceKey = consumerEvidenceEnvKey();
    try {
      sharedBindings.syncHostSkillBindings({
        sourceRoot: PLUGIN_ROOT,
        projectRoot: PROJECT_ROOT,
        host,
        selectedStableIds: ids,
        declaredSelection: true,
        update: UPDATE,
        consumerEvidencePath: (evidenceKey && env[evidenceKey]) || null,
        env,
        journal: session.TX,
      });
    } catch (error) {
      if (journalCore.isSimulatedCrash(error) || isExit(error)) throw error;
      throw sharedFailure(error, `${SURFACE_LABEL} shared projection install failed`);
    }
  }

  function maybeInstallSharedProjection(context, adopted = null) {
    if (UNINSTALL || !sharedProjectionAvailable()) return;
    if (relocatableProjectOverlapsSource()) {
      noteSharedProjectionSkip('install');
      return;
    }
    if (receiptOwnedNativeDeclaredDestsBlockSharedProjection(context)) return;
    const selected = selectedSharedProjectionIds(context, adopted);
    if (selected.length === 0) return;
    installSharedProjection(selected);
  }

  function unlinkNativeLinks() {
    const host = sharedProjectionHost();
    if (!host) return;
    ensureCodexRootSafe();
    for (const { relative: destRel, target: expectedTarget } of sharedBindings.ownedNativeBindingLinks({
      projectRoot: PROJECT_ROOT, host, destinationRoot: DEST_REL,
    })) {
      try {
        const destination = safeDestination(destRel);
        if (!isLink(destination) || fs.readlinkSync(destination) !== expectedTarget) continue;
        removeRelativePath(destRel);
      } catch (error) {
        if (!isOSOrValueError(error)) throw error;
      }
    }
  }

  function uninstallSharedProjection() {
    if (relocatableProjectOverlapsSource() && sharedProjectionAvailable()) {
      noteSharedProjectionSkip('uninstall');
      unlinkNativeLinks();
      return;
    }
    if (!sharedProjectionAvailable()) {
      unlinkNativeLinks();
      return;
    }
    const host = sharedProjectionHost();
    if (!host) return;
    let result;
    try {
      result = sharedBindings.unbindHostSkills({ sourceRoot: PLUGIN_ROOT, projectRoot: PROJECT_ROOT, host, journal: session.TX });
    } catch (error) {
      if (journalCore.isSimulatedCrash(error) || isExit(error)) throw error;
      throw sharedFailure(error, `${SURFACE_LABEL} shared projection uninstall failed`);
    }
    if (result && result.ok === false) {
      const detail = result.error && result.error.message ? result.error.message : (result.state || 'uninstall blocked');
      throw sharedFailure({
        message: detail,
        projectionCode: result.error?.code,
        projectionDetails: { paths: result.preservedPaths },
      }, 'uninstall blocked');
    }
  }

  // Remove adopted leftover native copies so Host Bindings can replace them.
  function handoverAdoptedLegacyNativeSkills(context, adopted, counts) {
    if (!pyTruthy(adopted)) return;
    for (const item of classifyLegacyNativeDeclaredSkills(context)) {
      if (item.handling !== 'keep-modified' || !Object.prototype.hasOwnProperty.call(adopted, item.path)) continue;
      const relative = item.path;
      const destination = targetFor(relative);
      if (safeDestinationFingerprint(destination) !== item.destination_fingerprint || item.source_fingerprint !== adopted[relative]) {
        throw new ValueError(`adoption preflight changed: ${relative}; run a fresh plan`);
      }
      const backup = backupDestination(relative, destination, 'adopt-legacy-native');
      if (backup) counts.backed_up += 1;
      removeRelativePath(relative, item.destination_fingerprint);
      if (isDict(session.RUN_ENTRIES.skills)) delete session.RUN_ENTRIES.skills[item.name];
      delete session.RUN_ORPHANED[relative];
      counts.adopted += 1;
      recordPath('adopted', relative);
      recordOwnership(relative, 'dhpk-managed');
    }
  }


  // ---------------------------------------------------------------------
  // Reconciliation (lines 5285-5781 of the Python)

  // The shared ledger, only when it is readable but its fingerprint algorithm
  // is not supported. Any other ledger takes the shared projection uninstall.
  function readUnmarkedLedger() {
    if (!sharedProjectionHost() || relocatableProjectOverlapsSource()) return null;
    if (!lstatOrNull(path.join(PROJECT_ROOT, '.agents'))?.isDirectory()) return null;
    const { valid, data } = readBoundedJson(path.join(PROJECT_ROOT, SHARED_LEDGER));
    return valid && isDict(data) && nativeReceiptFingerprintIssue(data) ? data : null;
  }

  // Archive the ledger with the last host receipt; every shared file stays.
  // Returns the surface that still uses the ledger (empty when it is archived)
  // and its receipt when the uninstall of that surface cannot release it.
  function releaseUnmarkedLedger(ledger) {
    const bindings = ledger.hostBindings || ledger.bindings;
    const other = sharedProjectionHost() === 'cursor' ? 'codex' : 'cursor';
    const receipt = `.${other}/${path.basename(MANIFEST)}`;
    if (isDict(bindings) && Object.hasOwn(bindings, other) && lexists(path.join(PROJECT_ROOT, receipt))) {
      const { valid, data } = readBoundedJson(path.join(PROJECT_ROOT, receipt));
      const releasable = valid && isDict(data) && Object.keys(data).length > 0 && nativeReceiptFingerprintIssue(data);
      return { nextSurface: other === 'codex' ? 'codex-sync' : 'cursor', blocking: releasable ? null : receipt };
    }
    journalCore.recordRename(session.TX, path.join(PROJECT_ROOT, SHARED_LEDGER), path.join(backupRunDirectory(), 'shared-receipt.json'));
    backupRecords.push({
      path: `${DEST_REL}/${BACKUP_DIR}/${session.BACKUP_RUN}/shared-receipt.json`, original: SHARED_LEDGER, reason: 'uninstall-receipt',
    });
    return {};
  }

  // Says what happened to an old shared receipt; null when there was none.
  function printLedgerRelease(release) {
    if (!release) return;
    if (release.blocking) {
      print(`[install-codex-skills] ${SHARED_LEDGER} is still used by ${release.nextSurface}; ${release.blocking} is not an old receipt, so ${release.nextSurface} uninstall cannot release it`);
      return;
    }
    if (release.nextSurface) {
      print(`[install-codex-skills] ${SHARED_LEDGER} is still used by ${release.nextSurface}; next run: dhpk-install ${release.nextSurface} uninstall --project-root ${planBoundary.shellWord(PROJECT_ROOT)}`);
      return;
    }
    const sharedDirs = ['.agents/skills', '.cursor/skills'].filter((dir) => lexists(path.join(PROJECT_ROOT, dir)));
    const dirsText = sharedDirs.length ? sharedDirs.join(' and ') : '.agents/skills';
    print(`[install-codex-skills] ${SHARED_LEDGER} archived to ${DEST_REL}/${BACKUP_DIR}/${session.BACKUP_RUN}/shared-receipt.json; move ${dirsText} outside the project before reinstalling (or restore shared-receipt.json to upgrade through 0.69.x)`);
  }

  // Without a Host receipt, a shared receipt from before 0.69 is released here.
  // One with an unsupported algorithm may be from a newer dhpk and is refused.
  function uninstallSharedState() {
    const ledger = lexists(MANIFEST) ? null : readUnmarkedLedger();
    if (ledger && nativeReceiptFingerprintIssue(ledger) === 'MISSING_FINGERPRINT_ALGORITHM') {
      return guarded(() => releaseUnmarkedLedger(ledger), 'uninstall failed');
    }
    if (sharedProjectionHost()) uninstallSharedProjection();
    return null;
  }

  // Uninstall over a receipt this installer cannot interpret: release every
  // entry, quarantine the receipt, touch no destination, exit 0.
  function releaseUnmarkedReceiptForUninstall(receipt) {
    const released = [];
    const managed = receipt.managed_entries;
    for (const [kind, values] of Object.entries(isDict(managed) ? managed : {})) {
      for (const [name, entry] of Object.entries(isDict(values) ? values : {})) {
        const fallback = `${kind}/${name}`;
        released.push(isDict(entry) ? (entry.destination || entry.source || fallback) : fallback);
      }
    }
    const orphanedRecords = receipt.orphaned_entries;
    if (isDict(orphanedRecords)) released.push(...Object.keys(orphanedRecords));
    let release = null;
    try {
      const root = openRelativeDirectory('', { create: false });
      const receiptFingerprint = fingerprintFdEntry(root, path.basename(MANIFEST));
      if (pyJsonDumps(pyJsonLoads(fs.readFileSync(MANIFEST, 'utf8')), { sortKeys: true }) !== pyJsonDumps(receipt, { sortKeys: true })) {
        throw new ValueError('uninstall receipt changed before transaction');
      }
      beginTransaction();
      const ledger = readUnmarkedLedger();
      if (ledger) release = releaseUnmarkedLedger(ledger);
      else if (sharedProjectionHost()) uninstallSharedProjection();
      archiveReceiptForUninstall(receiptFingerprint);
      commitTransaction();
    } catch (error) {
      if (!isOSOrValueError(error)) throw error;
      failOpenTransaction(error, 'uninstall failed');
    }
    for (const relative of pySorted(new Set(released))) print(`[install-codex-skills] released: ${relative} (removed from the receipt; its files stay in place)`);
    print('[install-codex-skills] receipt removed; the files of released entries stay in place');
    printLedgerRelease(release);
    exit(0);
  }

  // Adopt receipt-owned legacy skill destinations under their public names;
  // every unproven shape is kept as an orphan or conflict.
  function migrateLegacySkillNames(run) {
    const { entries, orphaned, counts, collisions, sources, skillMetadata: metadata } = run;
    const legacyToPublic = {};
    const ambiguous = new Set();
    for (const [publicName, skill] of Object.entries(metadata)) {
      for (const legacyName of skill.legacy_names || []) {
        if (legacyName === publicName) continue;
        const prior = legacyToPublic[legacyName];
        if (prior && prior !== publicName) ambiguous.add(legacyName);
        else legacyToPublic[legacyName] = publicName;
      }
    }
    const receiptMatches = (legacyName) => {
      const relative = `skills/${legacyName}`;
      return Object.entries(entries.skills).filter(([key, value]) => key === legacyName || (isDict(value) && (value.destination === relative || value.source === relative)));
    };
    const conflict = (key, old, relative, reason) => {
      const preserved = isDict(old) ? { ...old } : { destination: relative, source: relative };
      preserved.orphaned = true;
      entries.skills[key] = preserved;
      orphaned[relative] = { ...preserved, reason };
      if (!collisions.includes(relative)) collisions.push(relative);
      counts.skipped_collision += 1;
      counts.preserved += 1;
      counts.orphaned += 1;
      recordPath('collisions', relative);
      recordPath('orphaned', relative);
      recordOwnership(relative, 'unowned-collision');
      print(`[install-codex-skills] legacy conflict preserved: ${relative} (${reason})`);
    };
    for (const legacyName of pySorted(Object.keys(legacyToPublic))) {
      const publicName = legacyToPublic[legacyName];
      const relative = `skills/${legacyName}`;
      const matches = receiptMatches(legacyName);
      if (matches.length === 0) {
        let legacyDestination = null;
        try {
          legacyDestination = targetFor(relative);
        } catch (error) {
          if (!isValueError(error)) throw error;
        }
        if (legacyDestination !== null && lexists(legacyDestination)) {
          if (!collisions.includes(relative)) collisions.push(relative);
          counts.skipped_collision += 1;
          counts.preserved += 1;
          recordPath('collisions', relative);
          recordOwnership(relative, 'unowned-collision');
          print(`[install-codex-skills] legacy conflict preserved: ${relative} (destination is unowned or has no receipt ownership)`);
        }
        continue;
      }
      if (ambiguous.has(legacyName) || matches.length !== 1) {
        for (const [key, old] of matches) conflict(key, old, relative, 'ambiguous legacy inventory mapping');
        continue;
      }
      const [key, old] = matches[0];
      try {
        const oldDestination = receiptDestination('skills', key, old);
        const newRelative = `skills/${publicName}`;
        const newDestination = targetFor(newRelative);
        const source = Object.prototype.hasOwnProperty.call(sources.skills, publicName) ? sources.skills[publicName][0] : null;
        if (source === null || !lexists(source)) {
          conflict(key, old, relative, 'current public skill source is missing');
          continue;
        }
        if (!lexists(oldDestination)) {
          conflict(key, old, relative, 'legacy destination is missing');
          continue;
        }
        if (!isOwned(old, oldDestination)) {
          conflict(key, old, relative, 'legacy destination is edited, unowned, or retargeted');
          continue;
        }
        const currentEntry = entries.skills[publicName];
        if (lexists(newDestination)) {
          if (!(isDict(currentEntry) && isOwned(currentEntry, newDestination))) {
            conflict(key, old, relative, `current public destination already exists: ${newRelative}`);
            continue;
          }
          if (backupDestination(relative, oldDestination, 'legacy-migration')) counts.backed_up += 1;
          removeRelativePath(relative, recordedCopyFingerprint(old));
        } else {
          if (backupDestination(relative, oldDestination, 'legacy-migration')) counts.backed_up += 1;
          // Publish the new destination first; only then remove the legacy path.
          installAtomic(source, newDestination);
          removeRelativePath(relative, recordedCopyFingerprint(old));
        }
        if (key !== publicName) delete entries.skills[key];
        entries.skills[publicName] = makeEntry(source, newRelative, newDestination, metadata[publicName]);
        clearOrphaned(run, relative, newRelative);
        counts.migrated += 1;
        recordPath('migrated', relative);
        recordPath('migrated', newRelative);
        recordOwnership(newRelative, 'dhpk-managed');
      } catch (error) {
        if (!isValueError(error)) throw error;
        conflict(key, old, relative, errorText(error));
      }
    }
  }

  function clearOrphaned(run, ...relatives) {
    for (const relative of relatives) if (isStr(relative) && relative) delete run.orphaned[relative];
  }

  function entryRelative(kind, name, old) {
    const relative = isDict(old) ? (old.destination || old.source) : `${kind}/${name}`;
    return relative || `${kind}/${name}`;
  }

  // Protect a failure that the Python turned into fail_open_transaction.
  function guarded(action, message = null) {
    try {
      return action();
    } catch (error) {
      rethrowExit(error);
      if (journalCore.isSimulatedCrash(error)) throw error;
      if (message === null && !isValueError(error)) throw error;
      failOpenTransaction(error, message);
    }
    return undefined;
  }

  function uninstallRun(run) {
    const { entries, orphaned, counts, collisions, receipt, pluginVersion, fingerprint, legacyPending } = run;
    const release = guarded(() => {
      ensureCodexRootSafe();
      return uninstallSharedState();
    });
    if (!MANAGED_KINDS.some((kind) => Object.keys(entries[kind]).length) && Object.keys(orphaned).length === 0) {
      guarded(() => {
        archiveReceiptForUninstall();
        commitTransaction();
      }, 'uninstall receipt quarantine failed');
      printLedgerRelease(release);
      print('[install-codex-skills] no managed receipt entries to uninstall');
      exit(0);
    }
    const remaining = Object.fromEntries(MANAGED_KINDS.map((kind) => [kind, {}]));
    const managedRelatives = new Set();
    guarded(() => {
      for (const kind of MANAGED_KINDS) {
        for (const [name, old] of Object.entries(entries[kind])) {
          const relative = entryRelative(kind, name, old);
          managedRelatives.add(relative);
          let destination;
          let missing;
          try {
            destination = receiptDestination(kind, name, old);
            missing = receiptPathMissing(relative);
          } catch (error) {
            if (!isOSOrValueError(error)) throw error;
            remaining[kind][name] = isDict(old) ? { ...old, orphaned: true } : { destination: relative, orphaned: true };
            orphaned[relative] = { ...remaining[kind][name], reason: 'unsafe-receipt-path' };
            counts.orphaned += 1;
            print(`[install-codex-skills] orphaned preserved: ${relative} (${errorText(error)})`);
            continue;
          }
          if (missing) {
            clearOrphaned(run, relative);
            counts.retired += 1;
            recordPath('retired', relative);
            recordOwnership(relative, 'missing');
            continue;
          }
          if (isOwned(old, destination)) {
            if (backupDestination(relative, destination, 'uninstall')) counts.backed_up += 1;
            removeRelativePath(relative, recordedCopyFingerprint(old));
            clearOrphaned(run, relative);
            counts.pruned += 1;
            counts.retired += 1;
            recordPath('retired', relative);
            recordOwnership(relative, 'dhpk-managed');
          } else {
            remaining[kind][name] = { ...old, orphaned: true };
            orphaned[relative] = { ...old, reason: 'modified-before-uninstall' };
            counts.orphaned += 1;
            recordPath('orphaned', relative);
            recordOwnership(relative, 'orphaned');
          }
        }
      }
      for (const [relative, old] of Object.entries({ ...orphaned })) {
        if (managedRelatives.has(relative)) continue;
        if (!isDict(old) || (old.destination || old.source) !== relative || ![undefined, null, relative].includes(old.source)) continue;
        let missing;
        try {
          missing = receiptPathMissing(relative);
        } catch (error) {
          if (!isOSOrValueError(error)) throw error;
          print(`[install-codex-skills] orphaned preserved: ${relative} (${errorText(error)})`);
          continue;
        }
        if (missing) {
          clearOrphaned(run, relative);
          counts.retired += 1;
          recordPath('retired', relative);
          recordOwnership(relative, 'missing');
        }
      }
      if (Object.keys(orphaned).length === 0 && !Object.values(remaining).some((values) => Object.keys(values).length)) {
        archiveReceiptForUninstall();
        commitTransaction();
      } else {
        const verifiedRetiredResidue = receiptHasRetiredProfile(receipt) && isOrphanOnlyProjection(remaining, orphaned);
        saveReceiptAndCommit(pluginVersion, fingerprint, remaining, orphaned, counts, {
          legacyPending: verifiedRetiredResidue ? false : legacyPending,
          state: verifiedRetiredResidue ? 'partial' : null,
        });
      }
    }, 'uninstall failed; removed entries restored where possible');
    printLedgerRelease(release);
    printSummary(counts, collisions, pySorted(Object.keys(orphaned)));
    exit(0);
  }

  // `always`: the Python appended to collisions without a membership check.
  function orphanCollision(run, relative, entry, ownership, { preserved = true, message = null, always = false } = {}) {
    const { orphaned, counts, collisions } = run;
    orphaned[relative] = entry;
    counts.orphaned += 1;
    if (preserved) counts.preserved += 1;
    counts.skipped_collision += 1;
    if (always || !collisions.includes(relative)) collisions.push(relative);
    recordPath('collisions', relative);
    recordPath('orphaned', relative);
    recordOwnership(relative, ownership);
    if (message) print(message);
  }

  // Reconcile entries removed from the source (explicit --update only).
  function pruneRemovedSources(run) {
    const { entries, orphaned, counts, collisions, sources, skillRetirements } = run;
    for (const kind of MANAGED_KINDS) {
      if (ADOPT_PATHS.length && !skipNativeSkillKind(kind)) continue;
      for (const name of Object.keys(entries[kind])) {
        if (Object.prototype.hasOwnProperty.call(sources[kind], name)) continue;
        const old = entries[kind][name];
        const relative = entryRelative(kind, name, old);
        const retirement = retirementForEntry(skillRetirements, kind, name, old, relative);
        let destination;
        try {
          destination = receiptDestination(kind, name, old);
        } catch (error) {
          if (!isValueError(error)) throw error;
          entries[kind][name] = isDict(old) ? { ...old, orphaned: true } : { destination: relative, orphaned: true };
          const orphanedEntry = { ...entries[kind][name], reason: 'unsafe-receipt-path' };
          if (retirement) orphanedEntry.retirement = { ...retirement };
          orphanCollision(run, relative, orphanedEntry, 'unsafe-receipt-path', { message: `[install-codex-skills] orphaned preserved: ${relative} (${errorText(error)})` });
          continue;
        }
        if (!lexists(destination)) {
          if (retirement) {
            entries[kind][name] = { ...old, orphaned: true };
            const orphanedEntry = { ...old, reason: 'retired-destination-missing', retirement: { ...retirement } };
            orphanCollision(run, relative, orphanedEntry, 'missing');
          } else {
            delete entries[kind][name];
            clearOrphaned(run, relative);
          }
        } else if (isOwned(old, destination)) {
          if (backupDestination(relative, destination, 'retired-entry')) counts.backed_up += 1;
          removeRelativePath(relative, recordedCopyFingerprint(old));
          delete entries[kind][name];
          counts.pruned += 1;
          counts.retired += 1;
          recordPath('retired', relative);
          recordOwnership(relative, 'dhpk-managed');
        } else {
          entries[kind][name] = { ...old, orphaned: true };
          let keepModifiedLegacy = skipNativeSkillKind(kind) && declaredSkillPublicNames(run.inventory).includes(name);
          const orphanedEntry = { ...old, reason: keepModifiedLegacy ? 'keep-modified-legacy-native' : 'modified-removed-source' };
          if (retirement) {
            orphanedEntry.reason = 'retired-entry-modified-or-retargeted';
            orphanedEntry.retirement = { ...retirement };
            keepModifiedLegacy = false;
          }
          orphaned[relative] = orphanedEntry;
          counts.orphaned += 1;
          counts.preserved += 1;
          recordPath('orphaned', relative);
          if (keepModifiedLegacy) recordOwnership(relative, 'keep-modified');
          else {
            counts.skipped_collision += 1;
            if (!collisions.includes(relative)) collisions.push(relative);
            recordPath('collisions', relative);
            recordOwnership(relative, retirement ? 'retired-orphaned' : 'orphaned');
          }
        }
      }
    }
  }

  // Preserve retired destinations present on disk without a receipt entry:
  // the ledger is guidance, never a deletion authority.
  function preserveUnownedRetirements(run) {
    const { entries, skillRetirements } = run;
    const represented = new Set();
    for (const kind of MANAGED_KINDS) {
      for (const [name, old] of Object.entries(entries[kind])) {
        const relative = isDict(old) ? (old.destination || old.source) : '';
        const retirement = retirementForEntry(skillRetirements, kind, name, old, relative);
        if (retirement) represented.add(retirement.canonicalPath);
      }
    }
    for (const retirement of uniqueRetirementRows(skillRetirements)) {
      const relative = retirement.canonicalPath;
      if (!isStr(relative) || represented.has(relative)) continue;
      let destination;
      try {
        destination = targetFor(relative);
      } catch (error) {
        if (!isValueError(error)) throw error;
        const entry = { destination: relative, source: relative, reason: 'unsafe-retirement-path', retirement: { ...retirement }, orphaned: true };
        orphanCollision(run, relative, entry, 'unsafe-retirement-path', { always: true, message: `[install-codex-skills] orphaned preserved: ${relative} (${errorText(error)})` });
        continue;
      }
      if (!lexists(destination)) continue;
      const entry = {
        destination: relative,
        source: relative,
        reason: 'retired-destination-unowned',
        destination_fingerprint: safeDestinationFingerprint(destination),
        retirement: { ...retirement },
        orphaned: true,
      };
      orphanCollision(run, relative, entry, 'unowned-collision', { always: true });
    }
  }

  // The per-source install loop (lines 5596-5747 of the Python).
  function installSources(run) {
    const { entries, counts, collisions, sources, skillMetadata, plan, adoptPaths, legacyPending } = run;
    const metadataFor = (kind, name) => (kind === 'skills' ? skillMetadata[name] || null : null);
    for (const kind of MANAGED_KINDS) {
      for (const [name, [source, relative]] of Object.entries(sources[kind])) {
        if (kind === 'skills' && compatibilityProvesSkill(name)) continue;
        const destination = guarded(() => targetFor(relative));
        const old = Object.prototype.hasOwnProperty.call(entries[kind], name) ? entries[kind][name] : null;
        if (ADOPT_PATHS.length && !Object.prototype.hasOwnProperty.call(adoptPaths, relative)) {
          // An explicit adoption authorizes only the reported paths.
          if (!lexists(destination) || !isOwned(old, destination) || old.mode !== effectiveMaterializationMode(relative) || !exactSourceMatch(source, destination, relative, old)) {
            recordPath('deferred', relative);
            if (!collisions.includes(relative)) {
              collisions.push(relative);
              counts.skipped_collision += 1;
              counts.preserved += 1;
              recordPath('collisions', relative);
              recordOwnership(relative, 'deferred-adoption');
            }
          }
          continue;
        }
        if (lexists(destination)) {
          const owned = isOwned(old, destination);
          if (legacyPending && MIGRATE && matchesEffectiveMaterialization(relative, destination) && exactSourceMatch(source, destination, relative, old)) {
            entries[kind][name] = makeEntry(source, relative, destination, metadataFor(kind, name));
            counts.preserved += 1;
            clearOrphaned(run, relative);
            recordPath('migrated', relative);
            recordOwnership(relative, 'dhpk-managed');
            continue;
          }
          if (!owned) {
            if (Object.prototype.hasOwnProperty.call(adoptPaths, relative)) {
              const expected = (plan.collisions || []).find((item) => item.path === relative).destination_fingerprint;
              const expectedSource = adoptPaths[relative];
              if (safeDestinationFingerprint(destination) !== expected || fingerprintSource(source) !== expectedSource) {
                failOpenTransaction(`adoption preflight changed: ${relative}; run a fresh plan`);
              }
              counts.backed_up += 1;
              try {
                adoptMaterialized(source, destination, relative, expectedSource, expected);
              } catch (error) {
                rethrowExit(error);
                if (journalCore.isSimulatedCrash(error)) throw error;
                if (!isOSOrValueError(error)) throw error;
                failOpenTransaction(`adoption rolled back: ${errorText(error)}`);
              }
              entries[kind][name] = makeEntry(source, relative, destination, metadataFor(kind, name));
              clearOrphaned(run, relative);
              counts.adopted += 1;
              recordPath('adopted', relative);
              recordOwnership(relative, 'dhpk-managed');
              continue;
            }
            collisions.push(relative);
            counts.skipped_collision += 1;
            counts.preserved += 1;
            recordPath('collisions', relative);
            recordOwnership(relative, 'unowned-collision');
            continue;
          }
          if (pyTruthy(old.orphaned)) {
            collisions.push(relative);
            counts.skipped_collision += 1;
            counts.preserved += 1;
            recordPath('collisions', relative);
            recordOwnership(relative, 'orphaned');
            continue;
          }
          if (old.mode === effectiveMaterializationMode(relative) && exactSourceMatch(source, destination, relative, old)) {
            entries[kind][name] = makeEntry(source, relative, destination, metadataFor(kind, name));
            clearOrphaned(run, relative);
            recordOwnership(relative, 'dhpk-managed');
            continue;
          }
          if (backupDestination(relative, destination, 'updated-entry')) counts.backed_up += 1;
          else throw new OSError(`cannot create rollback backup for managed destination: ${relative}`);
          install(source, destination);
          entries[kind][name] = makeEntry(source, relative, destination, metadataFor(kind, name));
          clearOrphaned(run, relative);
          counts.updated += 1;
          recordPath('updated', relative);
          recordOwnership(relative, 'dhpk-managed');
        } else {
          install(source, destination);
          entries[kind][name] = makeEntry(source, relative, destination, metadataFor(kind, name));
          clearOrphaned(run, relative);
          counts.created += 1;
          recordPath('created', relative);
          recordOwnership(relative, 'dhpk-managed');
        }
      }
    }
  }

  function reconcile(run) {
    const { classification, receipt, pluginVersion, fingerprint, legacy, releasedEntries, orphaned, counts, collisions, adoptPaths } = run;
    if (classification.requires_structural_migration && !MIGRATE && UNINSTALL === false) {
      const skillIds = retainedSkillIds({
        requested: String(env.DHPK_SKILL_IDS || '').split(/\r?\n/).filter(Boolean),
        recorded: isDict(receipt) ? receipt.selectedStableIds : null,
        selected: session.SELECTION_EMITTED_IDS,
        sourceRoot: PLUGIN_ROOT,
        host: sharedProjectionHost(),
      });
      printErr('[install-codex-skills] state=stale_receipt: explicit migration is required before changing this projection');
      for (const reason of classification.reasons || []) printErr(`[install-codex-skills] stale evidence: ${reason}`);
      const command = reportStaleReceipt(skillIds, receipt);
      printErr(`[install-codex-skills] ACTION REQUIRED: ${command}`);
      exit(2, 'STALE_RECEIPT');
    }
    const priorReconciliation = isDict(receipt) ? receipt.reconciliation : {};
    const hasPendingConflicts = Object.keys(orphaned).length > 0 || Boolean(isDict(priorReconciliation) && pyTruthy(priorReconciliation.skipped_collision));
    if (!UPDATE && !MIGRATE && !UNINSTALL && !legacy && !releasedEntries.length && !hasPendingConflicts && receipt.plugin_version === pluginVersion && receipt.source_fingerprint === fingerprint) {
      try {
        maybeInstallSharedProjection(run.inventory, adoptPaths);
      } catch (error) {
        if (!isValueError(error)) throw error;
        printErr(`[install-codex-skills] ERROR: ${errorText(error)}`);
        noteManagedContent(error);
        exit(2);
      }
      print(`[install-codex-skills] already up-to-date for dhpk v${pluginVersion}`);
      exit(0);
    }
    try {
      beginTransaction();
    } catch (error) {
      if (!isOSOrValueError(error)) throw error;
      printErr(`[install-codex-skills] ERROR: cannot start transaction journal: ${errorText(error)}`);
      exit(2);
    }
    if (UNINSTALL) uninstallRun(run);
    try {
      ensureCodexRootSafe();
    } catch (error) {
      if (!isValueError(error)) throw error;
      rollbackPending();
      printErr(`[install-codex-skills] ERROR: ${errorText(error)}`);
      exit(2);
    }
    try {
      for (const kind of pySorted(new Set([...SOURCE_KINDS, 'skills', 'agents']))) txDirectory(kind);
    } catch (error) {
      if (!isOSOrValueError(error)) throw error;
      rollbackPending();
      printErr(`[install-codex-skills] ERROR: ${errorText(error)}`);
      exit(2);
    }
    // Public-name migration runs before the update prune: an old receipt key
    // stays protected when the inventory cannot prove ownership.
    if ((UPDATE || MIGRATE) && !ADOPT_PATHS.length) migrateLegacySkillNames(run);
    if (UPDATE) pruneRemovedSources(run);
    if (UPDATE && !ADOPT_PATHS.length) preserveUnownedRetirements(run);
    guarded(() => retireCompatibilityDuplicates(run));
    if (sharedProjectionAvailable() && !UNINSTALL) {
      guarded(() => {
        handoverAdoptedLegacyNativeSkills(run.inventory, adoptPaths, counts);
        maybeInstallSharedProjection(run.inventory, adoptPaths);
      });
    }
    try {
      installSources(run);
    } catch (error) {
      rethrowExit(error);
      if (journalCore.isSimulatedCrash(error)) throw error;
      // The Python's excepthook rolled the transaction back, then crashed.
      rollbackPending();
      throw error;
    }
    let { legacyPending } = run;
    if (legacyPending && MIGRATE && collisions.length === 0) legacyPending = false;
    const reconciliationState = legacyPending ? 'stale' : ((collisions.length || Object.keys(orphaned).length || evidencePaths.deferred.length) ? 'partial' : 'current');
    guarded(() => saveReceiptAndCommit(pluginVersion, fingerprint, run.entries, orphaned, counts, { legacyPending, state: reconciliationState }),
      'reconciliation receipt update failed; retired entries restored where possible');
    counts.collided = counts.skipped_collision || 0;
    counts.backed_up = counts.backed_up || 0;
    printSummary(counts, collisions, pySorted(Object.keys(orphaned)));
    print(`[install-codex-skills] synced dhpk v${pluginVersion} ${SRC_REL}/ → project-local ${DEST_REL}/ (mode=${session.MODE})`);
    if (UPDATE && collisions.length && !ADOPT_PATHS.length) {
      printErr('[install-codex-skills] ACTION REQUIRED: review collision evidence, then re-run with --update --adopt=<reported-relative-path>@<destination-fingerprint>@<source-fingerprint>');
      exit(1);
    }
  }

  return {
    removeRelativePath, backupDestination, rollbackPending, releaseUnmarkedReceiptForUninstall, reconcile,
  };
}

function createInstallerRemediation({
  DEST_REL, HOST, INSTALLER_SCRIPT, MANIFEST, PLUGIN_ROOT, PROJECT_ROOT, receiptRoot = PROJECT_ROOT,
  declaredProjectionHostKey, getMode, lexists, projectRelative, readManifestDocument, requestedMode, requestedSkillIds,
  setOutcomeBoundary, sharedProjectionHost, sharedProjectionRelocatable,
}) {
  const PROJECT_ARG = `--project-root ${planBoundary.shellWord(PROJECT_ROOT)}`;
  const RECOVER_COMMAND = `dhpk-install --recover ${PROJECT_ARG}`;
  const isCopy = (record) => isDict(record) && record.mode === 'copy';
  const manifestCopy = () => { try { return isCopy(readManifestDocument()); } catch { return false; } };
  const printedMode = (receipt) => {
    if (requestedMode === 'copy' || requestedMode === 'symlink') return requestedMode;
    const recordedCopy = receipt === undefined ? manifestCopy() : isCopy(receipt);
    return recordedCopy ? 'copy' : 'recorded';
  };
  const uninstallCommand = () => (HOST
    ? `dhpk-install ${HOST.declaredProjectionHostKey} uninstall ${PROJECT_ARG}`
    : `${INSTALLER_SCRIPT} --uninstall`);
  const recordedSelection = (projectRoot) => {
    const host = sharedProjectionHost();
    if (!host) return { skillIds: [], mode: null };
    return inspectProjectSyncReceipts({
      projectRoot,
      host,
      hostDir: DEST_REL,
      sourceRoot: PLUGIN_ROOT,
    });
  };
  const recordedSkillIds = () => recordedSelection(PROJECT_ROOT).skillIds;
  const installCommand = (mode) => (HOST
    ? projectSyncCommand({
      surface: HOST.declaredProjectionHostKey,
      action: 'install',
      projectRoot: PROJECT_ROOT,
      mode,
      skillIds: recordedSkillIds(),
    })
    : INSTALLER_SCRIPT);
  const transitionRemediation = (mode) => planBoundary.versionBoundaryRemediation({
    surface: declaredProjectionHostKey(),
    projectRoot: PROJECT_ROOT,
    mode,
    skillIds: recordedSkillIds(),
    uninstallCommand: uninstallCommand(),
  });
  const reportStaleReceipt = (skillIds, receipt) => {
    const mode = printedMode(receipt);
    const boundary = planBoundary.staleReceiptBoundary({
      surface: declaredProjectionHostKey(),
      projectRoot: PROJECT_ROOT,
      mode,
      affectedPath: lexists(MANIFEST) ? projectRelative(MANIFEST) : null,
      skillIds,
    });
    setOutcomeBoundary(boundary);
    return mode === 'symlink' ? boundary.remediation[0].command
      : installerUpdateCommand({ installerScript: INSTALLER_SCRIPT, mode, skillIds });
  };
  const reportManagedContentFailure = (error) => {
    const code = error?.projectionCode;
    const hasHostReceipt = lexists(path.join(receiptRoot, DEST_REL, '.dhpk-installed.json'));
    const missing = (code === 'LEGACY_UNBOUND'
      || (code === 'GENERATED_PATH_COLLISION' && hasHostReceipt))
      && !lexists(path.join(receiptRoot, '.agents/.dhpk-installed.json'));
    const recorded = missing && recordedSelection(receiptRoot);
    const boundary = planBoundary.managedContentBoundary(error, missing ? {
      surface: declaredProjectionHostKey(),
      projectRoot: receiptRoot,
      action: hasHostReceipt ? 'update' : 'install',
      directories: ['.agents/skills', '.cursor/skills'].filter((dir) => lexists(path.join(receiptRoot, dir))),
      mode: printedMode(recorded),
      skillIds: retainedSkillIds({
        requested: requestedSkillIds,
        selected: requestedSkillIds,
        recorded: recorded.skillIds,
        sourceRoot: PLUGIN_ROOT,
        host: sharedProjectionHost(),
      }),
    } : null);
    if (boundary) setOutcomeBoundary(boundary);
  };
  const retiredProfileRemediation = (receipt) => planBoundary.retiredProfileRemediation({
    uninstallCommand: uninstallCommand(),
    installCommand: installCommand(printedMode(receipt)),
  });
  const sharedProjectionBoundaryBlockers = () => (sharedProjectionRelocatable()
    ? sharedBindings.inspectSharedProjectionBlockers(PROJECT_ROOT, {
      surface: declaredProjectionHostKey(),
      recoverCommand: RECOVER_COMMAND,
      mode: getMode() === 'copy' || manifestCopy() ? 'copy' : 'recorded',
      skillIds: recordedSkillIds(),
    })
    : []);
  const codexNativeDuplicateRemediation = () => planBoundary.codexNativeDuplicateRemediation({
    projectRoot: PROJECT_ROOT,
  });
  return {
    RECOVER_COMMAND,
    isCopy,
    manifestCopy,
    transitionRemediation,
    reportStaleReceipt,
    reportManagedContentFailure,
    retiredProfileRemediation,
    sharedProjectionBoundaryBlockers,
    codexNativeDuplicateRemediation,
  };
}

module.exports = { createInstallerReconciliation, createInstallerRemediation };
