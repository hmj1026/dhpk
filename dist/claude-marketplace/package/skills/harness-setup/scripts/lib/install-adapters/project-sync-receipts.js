'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readBoundedJson } = require('../bounded-filesystem');
const { TREE_FINGERPRINT_ALGORITHM } = require('../content-fingerprint');
const planBoundary = require('../plan-boundary-envelope');
const { projectSyncCommand } = require('../project-sync-command');
const { LEGACY_JOURNAL_RECOVERY_RELEASE } = require('../projection-journal');
const { ValueError, isDict, isStr, pyRepr } = require('./python-compat');

const BACKUP_DIR = '.dhpk-backups';
const HEX64 = /^[0-9a-fA-F]{64}$/;
const HOST_JOURNAL_NAME = /^\.dhpk-transaction-(\d{8}T\d{6}Z-\d+)\.json$/;
const SHARED_PROJECTION_PHASES = Object.freeze(['requested', 'held', 'committing']);

function nativeReceiptFingerprintIssue(record) {
  if (!isDict(record) || !Object.hasOwn(record, 'fingerprint_algorithm')) return 'MISSING_FINGERPRINT_ALGORITHM';
  return record.fingerprint_algorithm === TREE_FINGERPRINT_ALGORITHM ? null : 'UNSUPPORTED_FINGERPRINT_ALGORITHM';
}

function nativeReceiptBoundaryBlockers({ projectRoot, hostDir, profiles, surface, parsed, skillIds }) {
  const relPath = `${hostDir}/.dhpk-installed.json`;
  if (!parsed.present) return [];
  if (!parsed.valid || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
    return [planBoundary.blocker({
      reasonCode: 'INVALID_RECEIPT',
      message: `${relPath}: ${parsed.error || 'unreadable or unsafe receipt'}`,
      affectedPaths: [relPath],
      remediation: planBoundary.manualRemediation(`Inspect ${relPath}; this release cannot read it.`),
    })];
  }
  const receipt = parsed.data;
  const receiptVersion = typeof receipt.plugin_version === 'string' ? receipt.plugin_version : null;
  const blockers = [];
  const fingerprintIssue = nativeReceiptFingerprintIssue(receipt);
  if (fingerprintIssue) {
    const message = fingerprintIssue === 'MISSING_FINGERPRINT_ALGORITHM'
      ? 'receipt is missing fingerprint_algorithm'
      : `unsupported fingerprint_algorithm '${receipt.fingerprint_algorithm}'`;
    blockers.push(planBoundary.blocker({
      reasonCode: fingerprintIssue,
      receiptVersion,
      message: `${relPath}: ${message}`,
      affectedPaths: [relPath],
      remediation: planBoundary.versionBoundaryRemediation({
        surface,
        projectRoot,
        mode: receipt.mode === 'copy' ? 'copy' : 'recorded',
        skillIds,
        uninstallCommand: `dhpk-install ${surface} uninstall --project-root ${planBoundary.shellWord(projectRoot)}`,
      }),
    }));
  }
  const legacyProfiles = profiles && profiles.legacy_profiles ? profiles.legacy_profiles : {};
  if (typeof receipt.profileId === 'string' && receipt.profileId !== 'common'
    && Object.prototype.hasOwnProperty.call(legacyProfiles, receipt.profileId)) {
    blockers.push(planBoundary.blocker({
      reasonCode: 'LEGACY_PROFILE_UPDATE_UNSUPPORTED',
      receiptVersion,
      message: `${relPath}: receipt uses retired profile '${receipt.profileId}'`,
      affectedPaths: [relPath],
      remediation: planBoundary.retiredProfileRemediation({
        uninstallCommand: `dhpk-install ${surface} uninstall --project-root ${planBoundary.shellWord(projectRoot)}`,
        installCommand: projectSyncCommand({
          surface,
          action: 'install',
          projectRoot,
          mode: receipt.mode === 'copy' ? 'copy' : 'recorded',
          skillIds,
        }),
      }),
    }));
  }
  return blockers;
}

function hasSharedHostBinding(sharedReceipt, hostKind) {
  if (sharedReceipt && sharedReceipt.present && !sharedReceipt.valid) return true;
  const data = sharedReceipt && sharedReceipt.valid ? sharedReceipt.data : null;
  if (!data || typeof data !== 'object') return false;
  return ['hostBindings', 'bindings'].some((key) => {
    const map = data[key];
    return Boolean(map) && typeof map === 'object' && !Array.isArray(map)
      && Object.prototype.hasOwnProperty.call(map, hostKind);
  });
}

function recordedSkillOverlays(native, binding, profiles) {
  const nativeIds = [native?.selectedStableIds, native?.emittedStableIds].find(Array.isArray) || [];
  const bindingIds = Array.isArray(binding?.selectedStableIds) ? binding.selectedStableIds : [];
  const commonIds = profiles?.profiles?.common?.skillIds;
  const common = new Set(Array.isArray(commonIds) ? commonIds : []);
  return [...new Set([...nativeIds, ...bindingIds])]
    .filter((id) => typeof id === 'string' && id.trim() !== '' && !common.has(id));
}

// The recorded overlays that `sourceRoot` can still install for `host`. Only an
// ID that equals a selectable inventory ID passes, so receipt text never does.
function installableOverlays({ recorded, sourceRoot, host }) {
  if (!Array.isArray(recorded) || recorded.length === 0) return [];
  const surface = host === 'cursor' ? 'cursor-sync' : 'codex-native';
  const inventory = readBoundedJson(path.join(sourceRoot, 'manifests', 'distribution-inventory.json')).data;
  const skills = Array.isArray(inventory?.skills) ? inventory.skills : [];
  return skills
    .filter((skill) => isDict(skill) && recorded.includes(skill.id) && skill.lifecycle !== 'deprecated'
      && skill.invokable !== false && Array.isArray(skill.surfaces) && skill.surfaces.includes(surface))
    .map((skill) => skill.id);
}

// Overlays a printed update command must repeat: the requested ones, plus the
// recorded ones that the current selection would drop.
function retainedSkillIds({ requested = [], recorded, selected, sourceRoot, host }) {
  const current = new Set(selected || []);
  const dropped = installableOverlays({ recorded, sourceRoot, host }).filter((id) => !current.has(id));
  return [...new Set([...requested, ...dropped])].sort();
}

function resolveCommonProfiles(profiles, sourceRoot) {
  if (profiles) return profiles;
  if (!sourceRoot) return null;
  return readBoundedJson(path.join(sourceRoot, 'manifests', 'install-profiles.json')).data;
}

// Validate a journal's path and transaction binding, so a damaged record is
// never skipped as history.
function classifyJournalEnvelope(journal, journalName, run, requireAlgorithm) {
  if (!isDict(journal) || journal.relative !== journalName || journal.run !== run || !Number.isInteger(journal.pid)
    || journal.pid <= 0 || journal.started !== true || !isStr(journal.plugin_version)) {
    throw new ValueError(`transaction journal ${run} identity is malformed; manual recovery required`);
  }
  const present = journal.receipt_snapshot_present;
  const snapshot = journal.receipt_snapshot;
  if (typeof present !== 'boolean' || (present && !isDict(snapshot)) || (!present && snapshot !== null && snapshot !== undefined)) {
    throw new ValueError(`transaction journal ${run} receipt snapshot is malformed; manual recovery required`);
  }
  if (Object.prototype.hasOwnProperty.call(journal, 'receipt_archive') && journal.receipt_archive !== `${BACKUP_DIR}/${run}/receipt.json`) {
    throw new ValueError(`transaction journal ${run} receipt archive is not transaction-bound; manual recovery required`);
  }
  if (['prunes', 'mutations', 'adoptions'].some((key) => Object.prototype.hasOwnProperty.call(journal, key) && !Array.isArray(journal[key]))) {
    throw new ValueError(`transaction journal ${run} rollback lists are malformed; manual recovery required`);
  }
  const shared = journal.shared_projection;
  if (shared !== undefined && shared !== null && (!isDict(shared) || shared.transaction !== run
    || !SHARED_PROJECTION_PHASES.includes(shared.phase) || !isStr(shared.host)
    || !['receipt', 'archive'].includes(Object.prototype.hasOwnProperty.call(shared, 'finalize') ? shared.finalize : 'receipt'))) {
    throw new ValueError(`transaction journal ${run} shared projection record is malformed; manual recovery required`);
  }
  const phase = journal.phase;
  if (!['active', 'committed', 'rolled_back', 'rollback_incomplete'].includes(phase)) {
    throw new ValueError(`transaction journal ${run} has unsupported phase ${pyRepr(phase)}; manual recovery required`);
  }
  const source = journal.source_fingerprint;
  // Older receipt releases wrote an empty source; accept only a complete,
  // fully identifiable transaction of that shape.
  const oldRelease = phase === 'committed' && source === ''
    && journal.fingerprint_algorithm === TREE_FINGERPRINT_ALGORITHM
    && present && Object.keys(snapshot).length > 0 && snapshot.fingerprint_algorithm !== TREE_FINGERPRINT_ALGORITHM
    && journal.receipt_archive === `${BACKUP_DIR}/${run}/receipt.json`
    && ['prunes', 'mutations', 'adoptions'].every((key) => Array.isArray(journal[key]) && journal[key].length === 0);
  if (!oldRelease && (!isStr(source) || !HEX64.test(source))) {
    throw new ValueError(`transaction journal ${run} source fingerprint is malformed; manual recovery required`);
  }
  if (phase === 'active' || Object.prototype.hasOwnProperty.call(journal, 'fingerprint_algorithm')) requireAlgorithm(journal);
  // Checked last so a damaged or unknown-algorithm record keeps its own, more specific message.
  if (phase === 'active' || phase === 'rollback_incomplete') {
    throw Object.assign(new ValueError(`transaction journal ${run} was left ${phase} by a dhpk 0.72/0.73 installer; this release no longer recovers it. Run this installer's --recover (or \`dhpk-install --recover\`) with dhpk ${LEGACY_JOURNAL_RECOVERY_RELEASE}, the last release line that recovers it, then retry`), { reasonCode: 'LEGACY_HOST_JOURNAL' });
  }
  return phase;
}

function requireTreeAlgorithm(record) {
  const issue = nativeReceiptFingerprintIssue(record);
  if (issue) throw new ValueError(issue);
}

// A committed or rolled-back Host journal is history, not an interrupted run.
function isFinishedHostJournal(directory, name) {
  const match = HOST_JOURNAL_NAME.exec(name);
  if (!match) return true;
  const read = readBoundedJson(path.join(directory, name));
  if (!read.valid) return false;
  try {
    classifyJournalEnvelope(read.data, name, match[1], requireTreeAlgorithm);
    return true;
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    return false;
  }
}

function interruptedInstall(projectRoot, host, hostDir) {
  const journal = readBoundedJson(path.join(projectRoot, '.agents', '.dhpk-projection-journal.json'));
  if (journal.present && journal.data?.host !== (host === 'cursor' ? 'codex' : 'cursor')) return true;
  const directory = path.join(projectRoot, hostDir);
  return fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() === true
    && fs.readdirSync(directory).some((name) => !isFinishedHostJournal(directory, name));
}

function inspectProjectSyncReceipts({ projectRoot, host, hostDir, surface, profiles = null, sourceRoot }) {
  if (sourceRoot === undefined || (sourceRoot !== null && (typeof sourceRoot !== 'string' || sourceRoot.length === 0))) {
    throw new TypeError('inspectProjectSyncReceipts requires sourceRoot');
  }
  const receiptPath = path.join(projectRoot, hostDir, '.dhpk-installed.json');
  const sharedReceiptPath = path.join(projectRoot, '.agents', '.dhpk-installed.json');
  const nativeRead = readBoundedJson(receiptPath);
  const sharedRead = readBoundedJson(sharedReceiptPath);
  const native = nativeRead.valid ? nativeRead.data : null;
  const shared = sharedRead.valid ? sharedRead.data : null;
  const bindings = shared?.hostBindings || shared?.bindings;
  const binding = isDict(bindings) ? bindings[host] : null;
  const resolvedProfiles = resolveCommonProfiles(profiles, sourceRoot);
  const recorded = recordedSkillOverlays(native, binding, resolvedProfiles);
  const skillIds = sourceRoot === null ? [] : installableOverlays({ recorded, sourceRoot, host }).sort();
  const installedVersion = typeof native?.plugin_version === 'string'
    ? native.plugin_version : (typeof shared?.sourceVersion === 'string' ? shared.sourceVersion : null);
  const bound = hasSharedHostBinding(sharedRead, host);
  const hasInstallEvidence = nativeRead.present || bound;
  // Uninstall keeps a receipt so it can retire the last orphan later.
  const onlyOrphans = nativeRead.valid && nativeReceiptFingerprintIssue(native) === null
    && isDict(native.orphaned_entries) && Object.keys(native.orphaned_entries).length > 0
    && isDict(native.managed_entries) && Object.values(native.managed_entries).every((kind) =>
      isDict(kind) && Object.values(kind).every((entry) => entry?.orphaned === true));
  return {
    hasInstallEvidence,
    interrupted: interruptedInstall(projectRoot, host, hostDir),
    installed: hasInstallEvidence && (bound || !onlyOrphans),
    installedVersion,
    mode: native?.mode || null,
    skillIds,
    blockers: nativeReceiptBoundaryBlockers({
      projectRoot, hostDir, profiles: resolvedProfiles, surface, parsed: nativeRead, skillIds,
    }),
    receipt: nativeRead.present ? {
      path: receiptPath, valid: nativeRead.valid, profileId: native?.profileId || null,
    } : null,
    sharedProjectionReceipt: sharedRead.present ? {
      path: sharedReceiptPath, valid: sharedRead.valid, generatorVersion: shared?.generatorVersion || null,
    } : null,
  };
}

module.exports = {
  HOST_JOURNAL_NAME, classifyJournalEnvelope, inspectProjectSyncReceipts, nativeReceiptFingerprintIssue, retainedSkillIds,
};
