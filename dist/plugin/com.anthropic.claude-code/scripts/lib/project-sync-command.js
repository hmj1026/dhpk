'use strict';

// Builds every printed install, update, and 0.69.x transition command for the
// codex-sync and cursor project-sync surfaces so mode and skill selection
// cannot be dropped silently.

const PROJECT_SYNC_SURFACES = Object.freeze(['codex-sync', 'cursor']);
const PROJECT_SYNC_ACTIONS = Object.freeze(['install', 'update']);
const TRANSITION_UPGRADE_SCRIPTS = Object.freeze({
  'codex-sync': 'install-codex-skills.sh',
  cursor: 'install-cursor-harness.sh',
});

// A POSIX-shell word for a path or option value in a remediation command.
function shellWord(value) {
  const text = String(value);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
}

function skillFlags(skillIds) {
  return skillIds.map((id) => ` --skill ${shellWord(id)}`).join('');
}

// Said next to a printed command that carries skillFlags.
function skillOmissionNote(skillIds) {
  return skillIds.length > 0 ? ' Omit a --skill value only to remove that skill.' : '';
}

function assertSelection({ mode, skillIds }, caller, modes) {
  if (!modes.includes(mode)) {
    throw new TypeError(`${caller} requires mode to be one of ${modes.join(', ')}`);
  }
  if (!Array.isArray(skillIds)) {
    throw new TypeError(`${caller} requires skillIds as an array`);
  }
}

function migrateHookArgs({ mode, skillIds }, caller) {
  assertSelection({ mode, skillIds }, caller, ['copy', 'recorded']);
  return `${mode === 'copy' ? '--copy ' : ''}--migrate --update --force${skillFlags(skillIds)}`;
}

function adoptCommand(installerScript, action) {
  return `${installerScript} --update ${action}`;
}

function codedError(message, code) {
  return Object.assign(new Error(message), { code });
}

/**
 * @param {{ surface?: string, action?: string, projectRoot?: string, mode?: string, skillIds?: string[], migrate?: boolean, yes?: boolean }} [options]
 */
function projectSyncCommand({ surface, action, projectRoot, mode, skillIds, migrate = false, yes = false } = {}) {
  assertSelection({ mode, skillIds }, 'projectSyncCommand', ['copy', 'symlink', 'recorded']);
  if (!PROJECT_SYNC_SURFACES.includes(surface)) {
    throw codedError('projectSyncCommand requires surface codex-sync or cursor', 'UNSUPPORTED_SURFACE');
  }
  if (!PROJECT_SYNC_ACTIONS.includes(action)) {
    throw codedError('projectSyncCommand requires action install or update', 'UNSUPPORTED_ACTION');
  }
  if (typeof projectRoot !== 'string' || projectRoot.length === 0) {
    throw codedError('projectSyncCommand requires a projectRoot', 'PROJECT_ROOT_REQUIRED');
  }
  const flags = [
    migrate === true ? ' --migrate' : '',
    mode === 'recorded' ? '' : ` --mode ${mode}`,
    skillFlags(skillIds),
    yes === true ? ' --yes' : '',
  ].join('');
  return `dhpk-install ${surface} ${action}${flags} --project-root ${shellWord(projectRoot)}`;
}

// v0.69.0's dhpk-install rejects --project-root. The transition command is the
// hook that release accepts, run in the project directory.
/**
 * @param {{ surface?: string, projectRoot?: string, mode?: string, skillIds?: string[] }} [options]
 */
function transitionUpgradeCommand({ surface, projectRoot, mode, skillIds } = {}) {
  if (!Object.hasOwn(TRANSITION_UPGRADE_SCRIPTS, surface)) {
    throw codedError('transition-upgrade remediation requires surface codex-sync or cursor', 'UNSUPPORTED_TRANSITION_SURFACE');
  }
  if (typeof projectRoot !== 'string' || projectRoot.length === 0) {
    throw codedError('transition-upgrade remediation requires a projectRoot', 'PROJECT_ROOT_REQUIRED');
  }
  const args = migrateHookArgs({ mode, skillIds }, 'transitionUpgradeCommand');
  return `(cd ${shellWord(projectRoot)} && ${TRANSITION_UPGRADE_SCRIPTS[surface]} ${args})`;
}

/**
 * @param {{ installerScript?: string, mode?: string, skillIds?: string[] }} [options]
 */
function installerUpdateCommand({ installerScript, mode, skillIds } = {}) {
  if (typeof installerScript !== 'string' || installerScript.length === 0) {
    throw codedError('installerUpdateCommand requires an installerScript', 'INSTALLER_SCRIPT_REQUIRED');
  }
  const args = migrateHookArgs({ mode, skillIds }, 'installerUpdateCommand');
  return `bash ${shellWord(installerScript)} ${args}`;
}

module.exports = {
  adoptCommand,
  TRANSITION_UPGRADE_SCRIPTS,
  projectSyncCommand,
  transitionUpgradeCommand,
  installerUpdateCommand,
  skillOmissionNote,
  shellWord,
};
