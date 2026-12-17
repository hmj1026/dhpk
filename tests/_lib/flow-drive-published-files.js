'use strict';

// Independent published-file oracle for Flow Drive (`skills/flow-drive`).
//
// Intentional boundary: this module MUST NOT read `distribution.yaml`,
// `manifests/distribution-inventory.json`, or any generator/publisher output.
// Adding or removing a published Flow Drive file changes this one file so the
// delta is explicit in review and every stage test projects from the same list.

const FLOW_DRIVE_ORACLE_PATH = 'tests/_lib/flow-drive-published-files.js';

const FLOW_DRIVE_PUBLISHED_FILES = Object.freeze([
  'SKILL.md',
  'agents/openai.yaml',
  'distribution.yaml',
  'references/migration.md',
  'references/production-diagnosability.md',
  'references/spec-delivery.md',
  'scripts/plan-tickets.js',
]);

function normalizeFiles(files) {
  return [...new Set(files)].sort();
}

function directChildren(files, dirPrefix = '') {
  const names = new Set();
  for (const file of files) {
    if (dirPrefix === '') {
      names.add(file.split('/', 1)[0]);
      continue;
    }
    if (!file.startsWith(dirPrefix)) continue;
    names.add(file.slice(dirPrefix.length).split('/', 1)[0]);
  }
  return [...names].sort();
}

function flowDriveOracleMessage(stage) {
  return `Flow Drive ${stage} does not match ${FLOW_DRIVE_ORACLE_PATH}`;
}

function projectSourceTree(files = FLOW_DRIVE_PUBLISHED_FILES) {
  return normalizeFiles(files);
}

function projectPhysicalSkillTree(files = FLOW_DRIVE_PUBLISHED_FILES) {
  return normalizeFiles(files);
}

function projectBuiltPackage({ curatedChildren = [], files = FLOW_DRIVE_PUBLISHED_FILES } = {}) {
  const packageFiles = normalizeFiles(files).filter((file) => !file.startsWith('agents/'));
  const topLevelEntries = directChildren(packageFiles);
  if (curatedChildren.length > 0 && !topLevelEntries.includes('references')) {
    topLevelEntries.push('references');
    topLevelEntries.sort();
  }
  const referenceEntries = normalizeFiles([
    ...directChildren(packageFiles, 'references/'),
    ...curatedChildren,
  ]);
  return {
    files: packageFiles,
    topLevelEntries,
    referenceEntries,
  };
}

function projectCodexInstall(files = FLOW_DRIVE_PUBLISHED_FILES) {
  const installedFiles = normalizeFiles(files);
  return {
    files: installedFiles,
    topLevelEntries: directChildren(installedFiles),
    agentEntries: directChildren(installedFiles, 'agents/'),
    referenceEntries: directChildren(installedFiles, 'references/'),
  };
}

module.exports = {
  FLOW_DRIVE_ORACLE_PATH,
  FLOW_DRIVE_PUBLISHED_FILES,
  flowDriveOracleMessage,
  projectSourceTree,
  projectPhysicalSkillTree,
  projectBuiltPackage,
  projectCodexInstall,
};
