'use strict';

// The `--plan --json` envelope shared by the Codex and Cursor installer, the
// AGY installer and dhpk-install (#1584). A plan that stops at a fail-closed
// policy or version boundary (ADR-0031, ADR-0036) still answers on stdout:
// verdict BLOCKED, a stable reasonCode, the detected receipt or journal
// version, the affected paths and structured remediation. Remediation only
// names existing ways out (a transition release, --uninstall, --recover); it
// never offers to read a legacy fingerprint recipe.

const {
  TRANSITION_UPGRADE_SCRIPTS,
  projectSyncCommand,
  transitionUpgradeCommand,
  skillOmissionNote,
  shellWord,
} = require('./project-sync-command');

// Records without fingerprint_algorithm, or written by a superseded
// generator, are read only by this release line (content-fingerprint.js).
const FINGERPRINT_TRANSITION_VERSION = '0.69.x';
const PLAN_VERDICTS = Object.freeze(['READY', 'CHANGES_PENDING', 'BLOCKED']);
const REMEDIATION_FIELDS = Object.freeze(['kind', 'summary', 'command', 'transitionVersion', 'releasesEntries']);

function remediation(kind, summary, { command = null, transitionVersion = null, releasesEntries = false } = {}) {
  return { kind, summary, command, transitionVersion, releasesEntries };
}

function uniqueSorted(values) {
  return [...new Set((values || []).filter((value) => typeof value === 'string' && value))].sort();
}

function uniqueRemediation(entries) {
  const seen = new Set();
  const result = [];
  for (const entry of entries || []) {
    const key = JSON.stringify(REMEDIATION_FIELDS.map((field) => entry[field]));
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }
  return result;
}

function envelope(verdict, { reasonCode = null, receiptVersion = null, journalVersion = null, affectedPaths = [], remediation: entries = [] } = {}) {
  if (!PLAN_VERDICTS.includes(verdict)) throw new Error(`unsupported plan verdict: ${verdict}`);
  return {
    verdict,
    reasonCode,
    receiptVersion,
    journalVersion,
    affectedPaths: uniqueSorted(affectedPaths),
    remediation: uniqueRemediation(entries),
  };
}

// One fail-closed finding; `message` is the text the installer already prints.
function blocker({ reasonCode, message, receiptVersion = null, journalVersion = null, affectedPaths = [], remediation: entries = [] }) {
  return { reasonCode, message, receiptVersion, journalVersion, affectedPaths: uniqueSorted(affectedPaths), remediation: uniqueRemediation(entries) };
}

// The first finding names the reason; versions come from the first finding
// that detected one; paths and remediation are the union.
function blockedEnvelope(blockers) {
  if (!Array.isArray(blockers) || blockers.length === 0) throw new Error('a blocked envelope needs at least one blocker');
  const first = (field) => {
    const found = blockers.find((item) => item[field] !== null && item[field] !== undefined);
    return found ? found[field] : null;
  };
  return {
    ...envelope('BLOCKED', {
      reasonCode: blockers[0].reasonCode,
      receiptVersion: first('receiptVersion'),
      journalVersion: first('journalVersion'),
      affectedPaths: blockers.flatMap((item) => item.affectedPaths),
      remediation: blockers.flatMap((item) => item.remediation),
    }),
    blockers,
  };
}

// The current dhpk-install update that gets past STALE_RECEIPT. `--mode copy`
// is a fixed flag, never a receipt field. Without its `--skill` flags the
// command would remove an installed overlay (#2383).
/**
 * @param {{ surface?: string, projectRoot?: string, mode?: string, skillIds?: string[] }} [options]
 */
function staleReceiptCommand({ surface, projectRoot, mode, skillIds } = {}) {
  return projectSyncCommand({ surface, action: 'update', projectRoot, mode, skillIds, migrate: true });
}

function staleReceiptRemediation(options) {
  const command = staleReceiptCommand(options);
  return [remediation('update',
    `Re-run this update with --migrate before changing this projection.${skillOmissionNote(options.skillIds)}`,
    { command })];
}

/**
 * @param {{ surface?: string, projectRoot?: string, mode?: string, affectedPath?: string|null, skillIds?: string[] }} [options]
 */
function staleReceiptBoundary({ surface, projectRoot, mode, affectedPath = null, skillIds } = {}) {
  let entries;
  try {
    entries = staleReceiptRemediation({ surface, projectRoot, mode, skillIds });
  } catch (error) {
    if (error instanceof TypeError) throw error;
    entries = manualRemediation('Re-run this update with --migrate before changing this projection.');
  }
  return blockedEnvelope([blocker({
    reasonCode: 'STALE_RECEIPT',
    message: 'explicit migration is required before changing this projection',
    affectedPaths: affectedPath ? [affectedPath] : [],
    remediation: entries,
  })]);
}

// A receipt or journal this release cannot read (ADR-0031): upgrade through
// the transition release line, or --uninstall, which releases what it cannot
// prove into Released Entries without deleting a file. An unsupported surface
// omits the transition command instead of naming the wrong hook.
/**
 * @param {{ uninstallCommand?: string, installCommand?: string|null, surface?: string|null, projectRoot?: string|null, mode?: string, skillIds?: string[] }} [options]
 */
function versionBoundaryRemediation({ uninstallCommand, installCommand = null, surface = null, projectRoot = null, mode, skillIds } = {}) {
  const command = Object.hasOwn(TRANSITION_UPGRADE_SCRIPTS, surface)
    ? transitionUpgradeCommand({ surface, projectRoot, mode, skillIds })
    : null;
  const note = command ? skillOmissionNote(skillIds) : '';
  return [
    remediation('transition-upgrade',
      `Run one install or update with dhpk ${FINGERPRINT_TRANSITION_VERSION}; it rewrites the record with tree-merkle-v1, which this release reads.${note}`,
      { command, transitionVersion: FINGERPRINT_TRANSITION_VERSION }),
    remediation('uninstall-and-reinstall',
      `Or run --uninstall with this release. The files of Released Entries stay in place. Then install again${installCommand ? ` (${installCommand})` : ''}.`,
      { command: uninstallCommand, releasesEntries: true }),
  ];
}

// A journal only an older release line recovers (ADR-0036).
function transitionRecoverRemediation({ transitionVersion, recoverCommand }) {
  return [remediation('transition-recover',
    `Run --recover with dhpk ${transitionVersion}, the last release line that recovers this journal, then retry with this release.`,
    { command: recoverCommand, transitionVersion })];
}

function recoverRemediation({ recoverCommand }) {
  return [remediation('recover',
    'Run --recover with this release to finish or roll back the interrupted transaction, then re-run the plan.',
    { command: recoverCommand })];
}

function retiredProfileRemediation({ uninstallCommand, installCommand }) {
  return [
    remediation('uninstall-and-reinstall',
      'Run --uninstall: unchanged receipt-owned entries are removed and local edits stay in place; then install again without --profile.',
      { command: uninstallCommand }),
    remediation('reinstall', 'Install the common collection after the uninstall.', { command: installCommand }),
  ];
}

function manualRemediation(summary) {
  return [remediation('manual-inspection', summary)];
}

function managedContentRemediation(code) {
  const summary = code === 'MANAGED_CONTENT_CHANGED'
    ? 'Preserve the modified receipt-owned file and restore a physical copy whose SHA-256 matches the current receipt fingerprint. --repair and --rollback do not replace drifted current-receipt content. See docs/platform-installation.md#recover-receipt-owned-shared-skills.'
    : 'Restore a physical copy of each missing receipt-owned file whose SHA-256 matches the current receipt fingerprint. --repair and --rollback do not restore missing current-receipt content. See docs/platform-installation.md#recover-receipt-owned-shared-skills.';
  return manualRemediation(summary);
}

function projectionRemediation(code, paths, missingLedger) {
  if (missingLedger) {
    const { surface, projectRoot, mode, skillIds, directories, action } = missingLedger;
    const isInstall = action === 'install';
    const command = projectSyncCommand({
      surface, projectRoot, action: isInstall ? 'install' : 'update', migrate: !isInstall, yes: true, skillIds, mode,
    });
    return [remediation(isInstall ? 'reinstall' : 'update', `Move ${directories.join(' and ')} outside the project, then ${isInstall ? 'reinstall' : 'rebuild the shared ledger'}`, { command })];
  }
  if (code === 'MANAGED_CONTENT_MISSING' || code === 'MANAGED_CONTENT_CHANGED') return managedContentRemediation(code);
  const target = paths.length ? paths.join(', ') : 'the shared projection';
  return manualRemediation(`Inspect ${target}, preserve local changes and resolve the reported conflict before retrying.`);
}

function managedContentBoundary(error, missingLedger = null) {
  if (!error?.projectionCode) return null;
  const code = missingLedger ? 'SHARED_LEDGER_MISSING' : error.projectionCode;
  const paths = Array.isArray(error.projectionDetails?.paths) ? error.projectionDetails.paths : [];
  return blockedEnvelope([blocker({
    reasonCode: code,
    message: error instanceof Error ? error.message : String(error),
    affectedPaths: paths,
    remediation: projectionRemediation(code, paths, missingLedger),
  })]);
}

// Preview-only three-step remediation when native Codex plugin dhpk@dhpk is
// enabled alongside a project-local codex-sync install (#1868).
/**
 * @param {{ projectRoot: string, mode?: string, skillIds?: string[] }} options
 */
function codexNativeDuplicateRemediation({ projectRoot, mode, skillIds }) {
  if (!projectRoot) throw new Error('projectRoot is required for codexNativeDuplicateRemediation');
  const command = projectSyncCommand({
    surface: 'codex-sync',
    action: 'update',
    projectRoot,
    mode,
    skillIds,
    migrate: true,
    yes: true,
  });
  return [
    remediation('manual-inspection',
      'Remove the enabled native Codex plugin dhpk@dhpk; do not delete the whole .codex/ directory.',
      { command: 'codex plugin remove dhpk@dhpk' }),
    remediation('manual-inspection',
      'Start a new Codex session so the host drops the removed native plugin from active session state. See docs/platform-installation.md#check-for-duplicate-codex-discovery.'),
    remediation('update',
      `Re-run project-local codex-sync migration for this project.${skillOmissionNote(skillIds)}`,
      { command }),
  ];
}

module.exports = {
  FINGERPRINT_TRANSITION_VERSION,
  PLAN_VERDICTS,
  remediation,
  uniqueRemediation,
  envelope,
  blocker,
  blockedEnvelope,
  versionBoundaryRemediation,
  staleReceiptCommand,
  staleReceiptBoundary,
  transitionRecoverRemediation,
  recoverRemediation,
  retiredProfileRemediation,
  manualRemediation,
  managedContentRemediation,
  managedContentBoundary,
  codexNativeDuplicateRemediation,
  shellWord,
};
