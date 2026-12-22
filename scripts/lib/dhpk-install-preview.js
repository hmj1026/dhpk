'use strict';

// What a project-sync dry run reports: the outcome the same request would have.

const fs = require('node:fs');
const path = require('node:path');
const { projectOverlapsSource } = require('./host-observation');
const { lstatOrNull } = require('./bounded-filesystem');
const { inspectProjectSyncReceipts, retainedSkillIds } = require('./install-adapters/project-sync-receipts');
const planBoundary = require('./plan-boundary-envelope');
const { ownedNativeBindingLinks } = require('./shared-projection-bindings');

const LINK_HOSTS = Object.freeze(['codex', 'cursor']);

// Receipt-owned skill links of one Host that an install would recreate
// (missing) or refuse to touch (changed). Reads only.
function inspectOwnedBindingLinks({ projectRoot, host }) {
  const destinationRoot = `.${host}`;
  const result = { missing: [], changed: [] };
  for (const { relative, target } of ownedNativeBindingLinks({ projectRoot, host, destinationRoot })) {
    const linkPath = `${destinationRoot}/${relative}`;
    const absolute = path.join(projectRoot, linkPath);
    const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat) result.missing.push(linkPath);
    else if (!stat.isSymbolicLink() || fs.readlinkSync(absolute) !== target) result.changed.push(linkPath);
  }
  return result;
}

function stalePreviewBoundary(plan, { request, host, root, projectRoot }) {
  const recorded = inspectProjectSyncReceipts({ projectRoot, host, hostDir: `.${host}`, surface: request.surface, profiles: null, sourceRoot: root });
  return planBoundary.staleReceiptBoundary({
    surface: request.surface,
    projectRoot,
    copy: (request.mode === 'auto' ? recorded.mode : request.mode) === 'copy',
    affectedPath: `.${host}/.dhpk-installed.json`,
    skillIds: retainedSkillIds({
      requested: request.skillIds,
      recorded: plan.receipt_selected_stable_ids,
      selected: plan.emittedStableIds,
      sourceRoot: root,
      host,
    }),
  });
}

function changedLinksBoundary(paths) {
  const reasonCode = 'MANAGED_CONTENT_CHANGED';
  return planBoundary.blockedEnvelope([planBoundary.blocker({
    reasonCode,
    message: `receipt-owned Host binding was modified: ${paths.join(', ')}`,
    affectedPaths: paths,
    remediation: planBoundary.managedContentRemediation(reasonCode),
  })]);
}

// The plan stops at a Host receipt it cannot read or update, and at a Host file
// it does not own. An uninstall replaces that receipt and keeps those files.
const UNINSTALL_PASSES = new Set([
  'LEGACY_PROFILE_UPDATE_UNSUPPORTED', 'MISSING_FINGERPRINT_ALGORITHM', 'UNOWNED_COLLISION', 'UNSUPPORTED_FINGERPRINT_ALGORITHM',
]);

function uninstallPasses(outcome, host) {
  return outcome.verdict === 'BLOCKED' && outcome.blockers.length > 0 && outcome.blockers.every((item) => (
    UNINSTALL_PASSES.has(item.reasonCode) && item.affectedPaths.length > 0
    && item.affectedPaths.every((file) => file.startsWith(`.${host}/`))
  ));
}

// The installer plan does not report a lost shared ledger of an installed Host.
// It does block on a missing shared file that the ledger records.
function sharedLedgerMissing({ projectRoot, host }) {
  return Boolean(lstatOrNull(path.join(projectRoot, `.${host}`, '.dhpk-installed.json')))
    && !lstatOrNull(path.join(projectRoot, '.agents', '.dhpk-installed.json'));
}

// A dry run stops at the installer plan. Report what the same request would do:
// pending changes are not a blocker, and a boundary that stops the real run
// stops the preview too (#2382). The plan does not cover the skill links.
function previewOutcome(outcome, context) {
  const { request, host, root, projectRoot } = context;
  const { plan } = outcome;
  // An installer failure also exits 1, but it leaves no plan.
  const uninstall = request.action === 'uninstall';
  const passes = uninstall && uninstallPasses(outcome, host);
  if (!plan || (!passes && !['READY', 'CHANGES_PENDING'].includes(outcome.verdict))) return outcome;
  const blocked = (boundary) => ({
    ...outcome, ok: false, exitCode: 2, reasonCodes: [boundary.reasonCode], blockers: boundary.blockers, remediation: boundary.remediation,
  });
  if (plan.requires_structural_migration && !request.migrate && !uninstall) return blocked(stalePreviewBoundary(plan, context));
  // The installer leaves the links alone when the project is the source checkout.
  // Otherwise it refuses to run while a link of any Host is changed.
  const overlaps = projectOverlapsSource(projectRoot, root);
  const links = overlaps
    ? []
    : LINK_HOSTS.map((owner) => ({ owner, ...inspectOwnedBindingLinks({ projectRoot, host: owner }) }));
  const changed = links.flatMap((item) => item.changed);
  if (changed.length > 0) return blocked(changedLinksBoundary(changed));
  if (passes) return { ...outcome, ok: true, exitCode: 0, reasonCodes: ['RECONCILIATION_PENDING'], blockers: [], remediation: [] };
  if (uninstall) return { ...outcome, ok: true };
  const pending = outcome.verdict === 'CHANGES_PENDING'
    || links.some((item) => item.owner === host && item.missing.length > 0)
    || (!overlaps && sharedLedgerMissing({ projectRoot, host }));
  return { ...outcome, ok: true, reasonCodes: pending ? ['RECONCILIATION_PENDING'] : outcome.reasonCodes };
}

module.exports = { previewOutcome };
