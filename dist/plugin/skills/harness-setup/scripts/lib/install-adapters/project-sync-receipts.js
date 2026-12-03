'use strict';

const path = require('node:path');
const { readBoundedJson } = require('../bounded-filesystem');
const { TREE_FINGERPRINT_ALGORITHM } = require('../content-fingerprint');
const planBoundary = require('../plan-boundary-envelope');
const { isDict } = require('./python-compat');

function nativeReceiptFingerprintIssue(record) {
  if (!isDict(record) || !Object.hasOwn(record, 'fingerprint_algorithm')) return 'MISSING_FINGERPRINT_ALGORITHM';
  return record.fingerprint_algorithm === TREE_FINGERPRINT_ALGORITHM ? null : 'UNSUPPORTED_FINGERPRINT_ALGORITHM';
}

function nativeReceiptBoundaryBlockers({ projectRoot, hostDir, profiles, surface, parsed }) {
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
        updateCommand: `dhpk-install ${surface} update --project-root ${planBoundary.shellWord(projectRoot)}`,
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
        installCommand: `dhpk-install ${surface} install --project-root ${planBoundary.shellWord(projectRoot)}`,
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

function inspectProjectSyncReceipts({ projectRoot, host, hostDir, surface, profiles }) {
  const receiptPath = path.join(projectRoot, hostDir, '.dhpk-installed.json');
  const sharedReceiptPath = path.join(projectRoot, '.agents', '.dhpk-installed.json');
  const nativeRead = readBoundedJson(receiptPath);
  const sharedRead = readBoundedJson(sharedReceiptPath);
  const native = nativeRead.valid ? nativeRead.data : null;
  const shared = sharedRead.valid ? sharedRead.data : null;
  const bindings = shared?.hostBindings || shared?.bindings;
  const binding = isDict(bindings) ? bindings[host] : null;
  const installedVersion = typeof native?.plugin_version === 'string'
    ? native.plugin_version : (typeof shared?.sourceVersion === 'string' ? shared.sourceVersion : null);
  return {
    hasInstallEvidence: nativeRead.present || hasSharedHostBinding(sharedRead, host),
    installedVersion,
    mode: native?.mode || null,
    skillIds: recordedSkillOverlays(native, binding, profiles),
    blockers: nativeReceiptBoundaryBlockers({ projectRoot, hostDir, profiles, surface, parsed: nativeRead }),
    receipt: nativeRead.present ? {
      path: receiptPath, valid: nativeRead.valid, profileId: native?.profileId || null,
    } : null,
    sharedProjectionReceipt: sharedRead.present ? {
      path: sharedReceiptPath, valid: sharedRead.valid, generatorVersion: shared?.generatorVersion || null,
    } : null,
  };
}

module.exports = { inspectProjectSyncReceipts, nativeReceiptFingerprintIssue };
