'use strict';

// What a project-sync dry run reports: the outcome the same request would have.

const fs = require('node:fs');
const path = require('node:path');
const { projectOverlapsSource } = require('./host-observation');
const { retainedSkillIds } = require('./install-adapters/project-sync-receipts');
const planBoundary = require('./plan-boundary-envelope');
const { ownedNativeBindingLinks } = require('./shared-projection-bindings');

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
  return planBoundary.staleReceiptBoundary({
    surface: request.surface,
    projectRoot,
    copy: request.mode === 'copy',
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

// A dry run stops at the installer plan. Report what the same request would do:
// pending changes are not a blocker, and a boundary that stops the real run
// stops the preview too (#2382). The plan does not cover the skill links.
function previewOutcome(outcome, context) {
  const { request, host, root, projectRoot } = context;
  const { plan } = outcome;
  // An installer failure also exits 1, but it leaves no plan.
  if (!plan || !['READY', 'CHANGES_PENDING'].includes(outcome.verdict)) return outcome;
  if (request.action === 'uninstall') return { ...outcome, ok: true };
  const blocked = (boundary) => ({
    ...outcome, ok: false, exitCode: 2, reasonCodes: [boundary.reasonCode], blockers: boundary.blockers, remediation: boundary.remediation,
  });
  if (plan.requires_structural_migration && !request.migrate) return blocked(stalePreviewBoundary(plan, context));
  // The installer leaves the links alone when the project is the source checkout.
  const links = projectOverlapsSource(projectRoot, root)
    ? { missing: [], changed: [] }
    : inspectOwnedBindingLinks({ projectRoot, host });
  if (links.changed.length > 0) return blocked(changedLinksBoundary(links.changed));
  const pending = outcome.verdict === 'CHANGES_PENDING' || links.missing.length > 0;
  return { ...outcome, ok: true, reasonCodes: pending ? ['RECONCILIATION_PENDING'] : outcome.reasonCodes };
}

module.exports = { previewOutcome };
