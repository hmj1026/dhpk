'use strict';

// Remediation contract for `dhpk-install status` (#1620). Every drift or
// blocked diagnostic, and the `cursor` `CACHE_DRIFT` notice, must leave its
// surface with at least one remediation
// entry that names a next step: a command that works today or a documentation
// section. Entries reuse the plan-boundary shape (kind, summary, command).
//
// Rules for the table below:
// - An entry says what the user can do, never why the state happened. Codes
//   whose cause is still under investigation point to the verification command
//   or the documentation section only.
// - `dhpk-install claude update` is NOT_IMPLEMENTED. The supported Claude
//   update is a host action (`/plugin marketplace update dhpk`, then
//   `/reload-plugins`), so the entry says dhpk cannot run it.
// - Cursor owns `~/.cursor/plugins/cache/dhpk/`. `CACHE_DRIFT` on `cursor`
//   says dhpk cannot refresh or remove that cache and names the
//   Plugins/Marketplace UI action. It is not the `VERSION_DRIFT` update route.
// - Status never offers a command that deletes user-owned content.
// - Cursor has no supported native route: a drifted local `dhpk` package gets
//   the guide section, never a command (#2542).

const planBoundary = require('./plan-boundary-envelope');
const {
  RETIRED_PACKAGES, nativeUpdateRemediation, packageRemediation,
} = require('./retired-install-routes');
const { ownedAgyRemovals, agyNativeSteps } = require('./agy-plugin-install');
const { CODEX_PLUGIN_LIST_COMMAND } = require('./host-observation');

const PLATFORM_DOC = 'docs/platform-installation.md';
const BASIC_OPS_DOC = 'docs/basic-operations.md';

// Documentation sections the entries point to. The dedicated test checks that
// each one exists, so a renamed heading cannot leave a dead pointer.
const DOC_SECTIONS = Object.freeze({
  nativeCursor: { file: PLATFORM_DOC, anchor: 'native-cursor' },
  status: { file: PLATFORM_DOC, anchor: 'dhpk-install-status' },
  map: { file: PLATFORM_DOC, anchor: 'dhpk-install-status-remediation' },
  duplicates: { file: PLATFORM_DOC, anchor: 'duplicate-discovery-diagnostics' },
  codexDuplicates: { file: PLATFORM_DOC, anchor: 'check-for-duplicate-codex-discovery' },
  boundary: { file: PLATFORM_DOC, anchor: 'plan-json-boundary-remediation' },
  matrix: { file: PLATFORM_DOC, anchor: 'cross-host-installation-matrix' },
  claudeBindings: { file: PLATFORM_DOC, anchor: 'claude-plugin-and-project-bindings' },
  assetReceipt: { file: PLATFORM_DOC, anchor: 'claude-project-asset-installer-and-standalone-asset-receipt' },
  agy: { file: PLATFORM_DOC, anchor: 'agy-install-path-contract' },
  troubleshooting: { file: BASIC_OPS_DOC, anchor: 'install-troubleshooting' },
  sharedSkillsRecovery: { file: PLATFORM_DOC, anchor: 'recover-receipt-owned-shared-skills' },
  grok: { file: PLATFORM_DOC, anchor: 'grok-build' },
});

// AGY target classifications that block status; shared with the AGY surface.
const AGY_BLOCKED_CLASSIFICATIONS = Object.freeze([
  'FOREIGN_CHECKOUT', 'INVALID_RECEIPT', 'MODIFIED_MANAGED', 'LEGACY_UNBOUND',
]);

// Codes status emits only as a warning or notice. They need no remediation entry.
const WARNING_ONLY_CODES = Object.freeze([
  'CODEX_PROBE_TIMEOUT', 'CLAUDE_SCOPE_UNATTRIBUTED',
  'CODEX_CLI_NOT_FOUND', 'CODEX_CLI_LISTED_NO_DHPK', 'CODEX_PROBE_NOT_RUN',
  'CANONICAL_CHECKOUT_OVERLAP', 'PROJECTION_PRESENT', 'GROK_UNAVAILABLE',
]);

const CLAUDE_HOST_UPDATE = 'In Claude Code run `/plugin marketplace update dhpk`, then `/reload-plugins`. '
  + 'If the drift stays, run `claude plugin update <plugin>@dhpk` for each plugin that the diagnostic names, then restart Claude Code.';

// The user-level Cursor packages that status reads at
// `~/.cursor/plugins/local/<name>`. `dhpk` is the current package, a copy of
// `dist/plugin`, and status compares its version; the others are retired.
const CURSOR_LOCAL_PACKAGES = Object.freeze([
  Object.freeze({ name: 'dhpk', manifest: Object.freeze(['.cursor-plugin', 'plugin.json']) }),
  Object.freeze({ name: 'dhpk-cursor', manifest: Object.freeze(['.cursor-plugin', 'plugin.json']) }),
  Object.freeze({ name: 'dhpk-agent', manifest: Object.freeze(['plugin.json']) }),
].map((item) => Object.freeze({ ...item, retired: Object.hasOwn(RETIRED_PACKAGES, item.name) })));

function docRef(section) {
  return `${section.file}#${section.anchor}`;
}

// The replacement of the local Cursor `dhpk` package.
function cursorPackageStep() {
  return pointToDoc('Replace the local `dhpk` package by hand; no release gate verifies its commands.', DOC_SECTIONS.nativeCursor);
}

function cursorPackageAction() {
  return cursorPackageStep().summary;
}

function inspect(summary, command = null) {
  return planBoundary.remediation('manual-inspection', summary, { command });
}

function seePath(diag) {
  const paths = [...new Set(diag.affectedPaths || [])];
  return paths.length > 0 ? paths.join(', ') : 'the reported location';
}

function statusCommand(surface, ctx) {
  return `dhpk-install ${surface} status --project-root ${planBoundary.shellWord(ctx.projectRoot)} --json`;
}

function verifyAgain(ctx) {
  return inspect('Re-run status for this surface to confirm the result.', statusCommand(ctx.surfaceName, ctx));
}

function pointToDoc(lead, section) {
  return inspect(`${lead} See ${docRef(section)}.`);
}

function inspectFile(section) {
  return (diag, ctx) => [
    pointToDoc(`Inspect ${seePath(diag)} and fix or restore it yourself; status never rewrites it.`, section),
    verifyAgain(ctx),
  ];
}

// A retired AGY install or retired Cursor packages (ADR-0045).
function retiredInstall(diag, ctx) {
  if (ctx.surfaceName === 'agy-plugin') return agyNativeSteps(diag.affectedPaths || []);
  return packageRemediation(diag.affectedPaths);
}

function docAndVerify(lead, section) {
  return (diag, ctx) => [pointToDoc(lead, section), verifyAgain(ctx)];
}

function hostCommand(command, lead, section) {
  return () => [inspect(`${lead} See ${docRef(section)}.`, command)];
}

function claudeHostUpdate(diag, ctx) {
  if (diag.driftKind === 'NEWER_THAN_SOURCE') {
    return [inspect('Update the dhpk source checkout to match the loaded version.'), verifyAgain(ctx)];
  }
  return [
    inspect(`dhpk cannot update Claude Code plugin state. ${CLAUDE_HOST_UPDATE} See ${docRef(DOC_SECTIONS.matrix)}.`),
    verifyAgain(ctx),
  ];
}

function cursorMarketplaceCacheDrift(diag, ctx) {
  return [
    inspect(
      'dhpk cannot refresh or remove Cursor\'s marketplace cache (`~/.cursor/plugins/cache/dhpk/`). '
      + 'Update or uninstall the `dhpk` marketplace plugin in Cursor\'s Plugins/Marketplace UI, then reload or restart Cursor. '
      + `See ${docRef(DOC_SECTIONS.matrix)}.`,
    ),
    verifyAgain(ctx),
  ];
}

function cacheDrift(diag, ctx) {
  if (ctx.surfaceName === 'cursor') return cursorMarketplaceCacheDrift(diag, ctx);
  return surfaceUpdateOrDoc(diag, ctx);
}

function versionDrift(diag, ctx) {
  if (ctx.surfaceName === 'cursor' && diag.packageName === 'dhpk') {
    return [cursorPackageStep(), verifyAgain(ctx)];
  }
  if (ctx.surfaceName === 'agy-plugin') return [nativeUpdateRemediation('agy-plugin'), verifyAgain(ctx)];
  if (ctx.surfaceName === 'grok' && ctx.surface.nextStep) return grokFinding(diag, ctx);
  return surfaceUpdateOrDoc(diag, ctx);
}

// The `grok` report names the step of the copy that Grok Build loads.
function grokFinding(diag, ctx) {
  const step = ctx.surface.codeSteps?.[diag.code] || ctx.surface.nextStep;
  if (!step) return docAndVerify('Check what Grok Build loaded.', DOC_SECTIONS.grok)(diag, ctx);
  return [step, verifyAgain(ctx)];
}

function surfaceUpdateOrDoc(diag, ctx) {
  if (ctx.surfaceName === 'claude') return claudeHostUpdate(diag, ctx);
  if (ctx.surfaceName === 'agent-plugin') {
    return [pointToDoc('Use the client-owned update route for a managed package, or follow the linked-checkout rebuild step in the matrix.', DOC_SECTIONS.matrix), verifyAgain(ctx)];
  }
  return [
    pointToDoc('Check the installed and source versions, then use the update route for this surface in the "Update / remove" column.', DOC_SECTIONS.matrix),
    verifyAgain(ctx),
  ];
}

function agyTarget(diag, ctx) {
  // Other surfaces emit the same codes; only an AGY target has an installer.
  if (ctx.surfaceName !== 'agy-plugin') return docAndVerify('Inspect the reported target yourself.', DOC_SECTIONS.map)(diag, ctx);
  return [
    inspect(`Inspect ${seePath(diag)} yourself; status never adopts, overwrites or removes an AGY target. See ${docRef(DOC_SECTIONS.agy)}.`),
    ...ownedAgyRemovals(diag.affectedPaths || []),
  ];
}

function duplicateDiscovery(diag, ctx) {
  // The Claude duplicate path already attaches class-specific entries (#1608).
  if (ctx.surfaceName === 'claude' && ctx.surface.remediation.length > 0) return [];
  const host = ctx.surfaceName === 'claude' ? 'claude' : 'codex';
  const section = host === 'claude' ? DOC_SECTIONS.duplicates : DOC_SECTIONS.codexDuplicates;
  const command = ['node', `${ctx.root}/scripts/ci/check-duplicate-discovery.js`, '--project-root', ctx.projectRoot, '--host', host]
    .map(planBoundary.shellWord).join(' ');
  return [inspect(`List the duplicated skill entries and keep one activation path. See ${docRef(section)}.`, command)];
}

function claudeProbe(args) {
  return hostCommand(`claude plugin ${args}`,
    'Run this from the project directory to see the error the probe hit; `--offline` skips live probes.',
    DOC_SECTIONS.claudeBindings);
}

function codexProbe(diag, ctx) {
  const command = diag.message.startsWith('codex debug prompt-input') ? 'codex debug prompt-input' : CODEX_PLUGIN_LIST_COMMAND;
  return hostCommand(command,
    'Run this from the project directory to see the error the probe hit; `--offline` skips live probes.',
    DOC_SECTIONS.status)(diag, ctx);
}

function assetReceiptStale(diag, ctx) {
  const target = `${ctx.projectRoot}/.claude/dhpk`;
  const command = ['bash', `${ctx.root}/scripts/setup/install-assets.sh`, '--source', ctx.root, '--target', target, '--install', 'all', '--plan', '--json']
    .map(planBoundary.shellWord).join(' ');
  return [inspect(`Preview the asset plan, which lists modified and missing files, before you update. See ${docRef(DOC_SECTIONS.assetReceipt)}.`, command)];
}

function projectionBesideNative(diag, ctx) {
  if (diag.bindingsUnreadable) {
    return docAndVerify('Inspect the shared projection receipt and restore it before you remove the projection.', DOC_SECTIONS.sharedSkillsRecovery)(diag, ctx);
  }
  const command = ['node', `${ctx.root}/scripts/ci/gen-agents-skills.js`, '--project-root', ctx.projectRoot, '--uninstall']
    .map(planBoundary.shellWord).join(' ');
  return [
    inspect('Keep one delivery per Host. This removes the shared projection for every Host in the receipt.', command),
    verifyAgain(ctx),
  ];
}

const REMEDIATION_BY_CODE = Object.freeze({
  PROJECTION_BESIDE_NATIVE: projectionBesideNative,
  CODEX_ROLE_FILE_MISSING: (diag, ctx) => docAndVerify(
    `In ${seePath(diag)}, remove each named \`[agents.<name>]\` table, or restore its role file; then start a new Codex session. dhpk never edits config.toml.`,
    DOC_SECTIONS.map,
  )(diag, ctx),
  INVALID_CLAUDE_REGISTRY: inspectFile(DOC_SECTIONS.status),
  INVALID_CLAUDE_SETTINGS: inspectFile(DOC_SECTIONS.status),
  INVALID_CODEX_PLUGIN_REGISTRY: inspectFile(DOC_SECTIONS.status),
  CLAUDE_TEXT_PROBE_FAILED: claudeProbe('list'),
  CLAUDE_JSON_PROBE_FAILED: claudeProbe('list --json'),
  CLAUDE_JSON_PROBE_UNPARSEABLE: claudeProbe('list --json'),
  CODEX_PROBE_FAILED: codexProbe,
  CODEX_PROBE_UNPARSEABLE: codexProbe,
  CODEX_MARKETPLACE_SNAPSHOT_INVALID: hostCommand('codex plugin marketplace upgrade dhpk',
    'Refresh the dhpk marketplace snapshot, then re-run status.', DOC_SECTIONS.status),
  VERSION_DRIFT: versionDrift,
  PLUGIN_DISABLED: grokFinding,
  PLUGIN_UNTRUSTED: grokFinding,
  AGENTS_MISSING: grokFinding,
  CACHE_DRIFT: cacheDrift,
  SOURCE_MISMATCH: docAndVerify('Compare the text, JSON and registry evidence in this report.', DOC_SECTIONS.status),
  ENABLED_STATE_MISMATCH: docAndVerify('Compare the text and JSON evidence in this report.', DOC_SECTIONS.status),
  DUPLICATE_DISCOVERY: duplicateDiscovery,
  BROKEN_LINK: inspectFile(DOC_SECTIONS.status),
  LEGACY_MIGRATED_LINK: inspectFile(DOC_SECTIONS.status),
  RETIRED_ROUTE: retiredInstall,
  INVALID_VERSION_PIN: inspectFile(DOC_SECTIONS.troubleshooting),
  VERSION_PIN_MISMATCH: inspectFile(DOC_SECTIONS.troubleshooting),
  INVALID_ASSET_RECEIPT: inspectFile(DOC_SECTIONS.assetReceipt),
  ASSET_RECEIPT_STALE: assetReceiptStale,
  AMBIGUOUS_TARGETS: agyTarget,
  ...Object.fromEntries(AGY_BLOCKED_CLASSIFICATIONS.map((code) => [code, agyTarget])),
});

function generatedFor(diag, ctx) {
  const build = REMEDIATION_BY_CODE[diag.code];
  if (build) return build(diag, ctx);
  // A boundary blocker carries its own entries; anything else gets the pointer.
  return [pointToDoc('Resolve the reported blocker or drift before the next run.', DOC_SECTIONS.map), verifyAgain(ctx)];
}

function needsRemediation(diag) {
  if (diag.severity === 'drift' || diag.severity === 'blocked') return true;
  // Only `cursor` reports this notice; its step is in the Cursor UI.
  return diag.severity === 'notice' && diag.code === 'CACHE_DRIFT';
}

/**
 * @param {object} report
 * @param {{ projectRoot: string, root: string }} options
 */
function completeSurfaceRemediation(report, { projectRoot, root }) {
  const ctx = { surface: report, surfaceName: report.surface, projectRoot, root };
  const generated = [];
  const diagnostics = (report.diagnostics || []).map((diag) => {
    if (!needsRemediation(diag) || (diag.remediation || []).length > 0) return diag;
    const entries = generatedFor(diag, ctx);
    generated.push(...entries);
    return { ...diag, remediation: entries };
  });
  return {
    ...report,
    diagnostics,
    remediation: planBoundary.uniqueRemediation([...(report.remediation || []), ...generated]),
  };
}

module.exports = {
  AGY_BLOCKED_CLASSIFICATIONS,
  CURSOR_LOCAL_PACKAGES,
  cursorPackageAction,
  DOC_SECTIONS,
  REMEDIATION_BY_CODE,
  WARNING_ONLY_CODES,
  completeSurfaceRemediation,
};
