'use strict';

const path = require('node:path');
const { readBoundedJson } = require('../bounded-filesystem');
const { TREE_FINGERPRINT_ALGORITHM } = require('../content-fingerprint');
const planBoundary = require('../plan-boundary-envelope');
const { projectSyncCommand } = require('../project-sync-command');
const { isDict } = require('./python-compat');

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
        copy: receipt.mode === 'copy',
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
          copy: receipt.mode === 'copy',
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
  if (!Array.isArray(recorded) || recorded.length === 0 || typeof sourceRoot !== 'string' || !sourceRoot) return [];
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

function resolveCommonProfiles(profiles, sourceRoot, surface) {
  if (profiles) return profiles;
  if (!sourceRoot) return null;
  const installProfiles = readBoundedJson(path.join(sourceRoot, 'manifests', 'install-profiles.json')).data;
  if (installProfiles) return installProfiles;
  const sets = readBoundedJson(path.join(sourceRoot, 'manifests', 'profile-projection-sets.json')).data;
  const commonIds = sets?.profiles?.common?.[surface];
  return Array.isArray(commonIds) ? { profiles: { common: { skillIds: commonIds } } } : null;
}

function inspectProjectSyncReceipts({ projectRoot, host, hostDir, surface, profiles = null, sourceRoot = null }) {
  const receiptPath = path.join(projectRoot, hostDir, '.dhpk-installed.json');
  const sharedReceiptPath = path.join(projectRoot, '.agents', '.dhpk-installed.json');
  const nativeRead = readBoundedJson(receiptPath);
  const sharedRead = readBoundedJson(sharedReceiptPath);
  const native = nativeRead.valid ? nativeRead.data : null;
  const shared = sharedRead.valid ? sharedRead.data : null;
  const bindings = shared?.hostBindings || shared?.bindings;
  const binding = isDict(bindings) ? bindings[host] : null;
  const resolvedProfiles = resolveCommonProfiles(profiles, sourceRoot, surface);
  const skillIds = recordedSkillOverlays(native, binding, resolvedProfiles);
  const blockerSkillIds = sourceRoot ? installableOverlays({ recorded: skillIds, sourceRoot, host }).sort() : [];
  const installedVersion = typeof native?.plugin_version === 'string'
    ? native.plugin_version : (typeof shared?.sourceVersion === 'string' ? shared.sourceVersion : null);
  return {
    hasInstallEvidence: nativeRead.present || hasSharedHostBinding(sharedRead, host),
    installedVersion,
    mode: native?.mode || null,
    skillIds,
    blockers: nativeReceiptBoundaryBlockers({
      projectRoot, hostDir, profiles: resolvedProfiles, surface, parsed: nativeRead, skillIds: blockerSkillIds,
    }),
    receipt: nativeRead.present ? {
      path: receiptPath, valid: nativeRead.valid, profileId: native?.profileId || null,
    } : null,
    sharedProjectionReceipt: sharedRead.present ? {
      path: sharedReceiptPath, valid: sharedRead.valid, generatorVersion: shared?.generatorVersion || null,
    } : null,
  };
}

module.exports = { inspectProjectSyncReceipts, installableOverlays, nativeReceiptFingerprintIssue, retainedSkillIds };
