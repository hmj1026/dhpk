'use strict';

// Script basenames whose dhpk-stage-ids stages are documented in each skill's
// references/manual-procedure.md. tests/manual-procedure-drift.test.js derives its
// skill and script list from this table.

const MANUAL_PROCEDURE_COVERED_SCRIPT_BASENAMES = Object.freeze({
  'flow-guide': Object.freeze(['action-runner.js', 'pre-route.sh', 'usage-card.js']),
  'opsx-apply-resume': Object.freeze([
    'detect-phase.sh', 'extract-compact.sh', 'write-handoff.sh', 'set-handoff-state.sh', 'post-obs.sh',
  ]),
  'git-smart-commit': Object.freeze(['collect-changes.js']),
  'harness-setup': Object.freeze(['install-assets.sh', 'install-codex-project.sh']),
  precommit: Object.freeze(['precommit-runner.js']),
  'release-creator': Object.freeze(['release-runner.sh']),
  'change-verdict': Object.freeze(['risk-analyze.js']),
  'lesson-learn': Object.freeze(['extract.js']),
  'openspec-artifact-guard': Object.freeze(['check-openspec-artifacts.js']),
});

function coveredBasenamesForSkill(skillName) {
  const list = MANUAL_PROCEDURE_COVERED_SCRIPT_BASENAMES[skillName];
  return list ? new Set(list) : null;
}

module.exports = {
  MANUAL_PROCEDURE_COVERED_SCRIPT_BASENAMES,
  coveredBasenamesForSkill,
};
