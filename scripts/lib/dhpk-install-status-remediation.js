'use strict';

// Remediation contract for `dhpk-install status` (#1620). Every drift or
// blocked diagnostic must leave its surface with at least one remediation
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

const path = require('node:path');
const planBoundary = require('./plan-boundary-envelope');
const { retiredRoute, nativeUpdateRemediation } = require('./retired-install-routes');
const { projectSyncCommand, skillOmissionNote } = require('./project-sync-command');
const { CODEX_PLUGIN_LIST_COMMAND } = require('./host-observation');

const PLATFORM_DOC = 'docs/platform-installation.md';
const BASIC_OPS_DOC = 'docs/basic-operations.md';

// Documentation sections the entries point to. The dedicated test checks that
// each one exists, so a renamed heading cannot leave a dead pointer.
const DOC_SECTIONS = Object.freeze({
  cursorUpgrade: { file: PLATFORM_DOC, anchor: 'cursor-local-package-upgrade' },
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
});

// AGY target classifications that block status; shared with the AGY surface.
const AGY_BLOCKED_CLASSIFICATIONS = Object.freeze([
  'FOREIGN_CHECKOUT', 'INVALID_RECEIPT', 'MODIFIED_MANAGED', 'UNOWNED_TARGET', 'UNSAFE_TARGET', 'LEGACY_UNBOUND',
]);

// Codes status emits only as a warning or notice. They need no remediation entry.
const WARNING_ONLY_CODES = Object.freeze([
  'CODEX_PROBE_TIMEOUT', 'CLAUDE_SCOPE_UNATTRIBUTED',
  'CODEX_CLI_NOT_FOUND', 'CODEX_CLI_LISTED_NO_DHPK', 'CODEX_PROBE_NOT_RUN',
  'CANONICAL_CHECKOUT_OVERLAP',
  'LEFTOVER_ENTRIES',
]);

const CLAUDE_HOST_UPDATE = 'In Claude Code run `/plugin marketplace update dhpk`, then `/reload-plugins`.';

// CACHE_DRIFT owner per status surface. `host-ui` means the host owns the
// cache and only its UI can refresh it. `update-route` uses the surface's
// VERSION_DRIFT route. A name missing from this table behaves as `update-route`.
const CACHE_OWNER_BY_SURFACE = Object.freeze({
  claude: 'update-route',
  'codex-sync': 'update-route',
  'codex-native': 'update-route',
  'agent-plugin': 'update-route',
  cursor: 'host-ui',
  'agy-plugin': 'update-route',
});

// The user-level Cursor packages that status compares with the source version.
// Each lives at `~/.cursor/plugins/local/<name>`.
// `dhpk` is the native package, a copy of `dist/plugin`; nothing builds it.
const CURSOR_LOCAL_PACKAGES = Object.freeze([
  Object.freeze({ name: 'dhpk', manifest: Object.freeze(['.cursor-plugin', 'plugin.json']), buildSurface: null }),
  Object.freeze({ name: 'dhpk-cursor', manifest: Object.freeze(['.cursor-plugin', 'plugin.json']), buildSurface: 'cursor-plugin' }),
  Object.freeze({ name: 'dhpk-agent', manifest: Object.freeze(['plugin.json']), buildSurface: 'agent-plugin' }),
]);

function docRef(section) {
  return `${section.file}#${section.anchor}`;
}

function cursorPackageAction(packageName) {
  const { name, buildSurface } = CURSOR_LOCAL_PACKAGES.find((item) => item.name === packageName);
  if (!buildSurface) {
    const { summary, command } = nativeUpdateRemediation('cursor');
    return `${summary} \`${command}\`. See ${docRef(DOC_SECTIONS.nativeCursor)}.`;
  }
  return`dhpk does not replace the user-level package \`${name}\`. `
    + `Build it with \`bin/dhpk distribution build ${buildSurface}\` or download the release archive, `
    + `replace the \`~/.cursor/plugins/local/${name}\` directory, then reload Cursor. `
    + `See ${docRef(DOC_SECTIONS.cursorUpgrade)}.`;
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

// The purge is a reset of `cursor`, so a retired `cursor` route names none.
function cursorCachePurgeNote(projectRoot) {
  if (retiredRoute('cursor', 'update')) return '';
  const root = projectRoot ? planBoundary.shellWord(path.resolve(projectRoot)) : '<dir>';
  return `To remove stale dhpk copies, run \`dhpk-install cursor update --reset --purge --yes --project-root ${root}\`. `;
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

// Repo-relative AGY installer commands. Status names `plan` first so the
// operator can review a receipt-owned legacy install before `migrate`.
function agyRepoCommand(action) {
  return `node scripts/ci/install-agy-plugin.js ${action}`;
}

function agyLegacyMigrate(diag, ctx) {
  return [
    inspect(
      `Preview the receipt-owned legacy AGY install with plan first. See ${docRef(DOC_SECTIONS.agy)}.`,
      agyRepoCommand('plan'),
    ),
    planBoundary.remediation(
      'update',
      `Migrate the receipt-owned legacy AGY install to the canonical path. See ${docRef(DOC_SECTIONS.agy)}.`,
      { command: agyRepoCommand('migrate') },
    ),
    verifyAgain(ctx),
  ];
}

function legacyMigratedLink(diag, ctx) {
  if (ctx.surfaceName === 'agy-plugin') return agyLegacyMigrate(diag, ctx);
  return inspectFile(DOC_SECTIONS.status)(diag, ctx);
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
      + cursorCachePurgeNote(ctx.projectRoot)
      + `See ${docRef(DOC_SECTIONS.matrix)}.`,
    ),
    verifyAgain(ctx),
  ];
}

function cacheDrift(diag, ctx) {
  if (CACHE_OWNER_BY_SURFACE[ctx.surfaceName] === 'host-ui') {
    return cursorMarketplaceCacheDrift(diag, ctx);
  }
  return surfaceUpdateOrDoc(diag, ctx);
}

function versionDrift(diag, ctx) {
  if (ctx.surfaceName === 'cursor' && diag.packageName === 'dhpk') {
    return [nativeUpdateRemediation('cursor'), verifyAgain(ctx)];
  }
  if (ctx.surfaceName === 'cursor' && diag.scope === 'user' && diag.packageName) {
    return [inspect(cursorPackageAction(diag.packageName)), verifyAgain(ctx)];
  }
  return surfaceUpdateOrDoc(diag, ctx);
}

function surfaceUpdateOrDoc(diag, ctx) {
  if (ctx.surfaceName === 'claude') return claudeHostUpdate(diag, ctx);
  if (ctx.surfaceName === 'agy-plugin') {
    if (diag.code === 'VERSION_DRIFT' && ctx.surface?.scopes?.user?.onDemandPackage) return agyStaleSurface(diag, ctx);
    return [
      planBoundary.remediation('update',
        `Preview the built AGY package, then run its direct installer update route. See ${docRef(DOC_SECTIONS.agy)}.`,
        { command: agyCommand('plan', ctx) }),
      verifyAgain(ctx),
    ];
  }
  if (ctx.surfaceName === 'agent-plugin') {
    return [pointToDoc('Use the client-owned update route for a managed package, or follow the linked-checkout rebuild step in the matrix.', DOC_SECTIONS.matrix), verifyAgain(ctx)];
  }
  return [
    pointToDoc('Check the installed and source versions, then use the update route for this surface in the "Update / remove" column.', DOC_SECTIONS.matrix),
    verifyAgain(ctx),
  ];
}

function staleSurface(diag, ctx) {
  const syncHosts = ['codex-sync', 'cursor'];
  if (syncHosts.includes(ctx.surfaceName)) {
    const migrate = ctx.plan?.requires_structural_migration === true;
    const command = projectSyncCommand({
      surface: ctx.surfaceName,
      action: 'update',
      projectRoot: ctx.projectRoot,
      mode: ctx.surface?.scopes?.project?.mode === 'copy' ? 'copy' : 'recorded',
      skillIds: ctx.skillIds,
      migrate,
    });
    return [planBoundary.remediation('update',
      `Apply the project update for this host; preview it first with \`plan\`. Status never writes.${skillOmissionNote(ctx.skillIds)}`,
      { command })];
  }
  if (ctx.surfaceName === 'agy-plugin') {
    return agyStaleSurface(diag, ctx);
  }
  return surfaceUpdateOrDoc(diag, ctx);
}

function agyStaleSurface(diag, ctx) {
  const packageState = ctx.surface?.scopes?.user?.onDemandPackage?.state;
  const update = planBoundary.remediation('update',
    `Update the receipt-owned AGY package from the on-demand package. See ${docRef(DOC_SECTIONS.agy)}.`,
    { command: agyCommand('update', ctx) });
  if (packageState === 'CURRENT') return [update];

  const reason = packageState === 'STALE'
    ? 'The on-demand AGY package version differs from the source version.'
    : (packageState === 'ABSENT'
      ? 'The on-demand AGY package is missing.'
      : 'The on-demand AGY package version is unavailable. Inspect the package directory and move it away first if the build refuses to replace it.');
  return [
    planBoundary.remediation('build',
      `${reason} Build the AGY package before updating it. See ${docRef(DOC_SECTIONS.agy)}.`,
      { command: `${planBoundary.shellWord(path.resolve(ctx.root, 'bin/dhpk'))} distribution build agy-plugin --json` }),
    update,
  ];
}

function agyCommand(action, ctx) {
  const script = `${ctx.root}/scripts/ci/install-agy-plugin.js`;
  const source = `${ctx.root}/dist/on-demand/dhpk-agy`;
  return ['node', script, action, '--source', source, '--json'].map(planBoundary.shellWord).join(' ');
}

function agyTarget(diag, ctx) {
  return [
    inspect(`Inspect ${seePath(diag)} yourself; status never adopts, overwrites or removes an AGY target. Read-only plan shows the evidence. See ${docRef(DOC_SECTIONS.agy)}.`,
      agyCommand('plan', ctx)),
  ];
}

function duplicateDiscovery(diag, ctx) {
  // The Claude duplicate path already attaches class-specific entries (#1608).
  if (ctx.surfaceName === 'claude' && ctx.surface.remediation.length > 0) return [];
  if (ctx.surfaceName === 'codex-native' || diag.surface === 'codex-native') {
    return planBoundary.codexNativeDuplicateRemediation({ projectRoot: ctx.projectRoot });
  }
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
  const command = ctx.surfaceName === 'codex-native' ? CODEX_PLUGIN_LIST_COMMAND : 'codex debug prompt-input';
  return hostCommand(command,
    'Run this from the project directory to see the error the probe hit; `--offline` skips live probes.',
    DOC_SECTIONS.status)(diag, ctx);
}

function unknownReceiptProfile(diag, ctx) {
  return [
    inspect(`Inspect ${seePath(diag)}. Compare receipt_profile_id with profileId in the read-only plan. Restore a known good receipt before updating.`,
      `dhpk-install ${ctx.surfaceName} plan --project-root ${planBoundary.shellWord(ctx.projectRoot)} --offline --json`),
    verifyAgain(ctx),
  ];
}

function collision(diag, ctx) {
  return [inspect(
    `Preview the plan: it lists adoption guidance for each collision. Status never overwrites. See ${docRef(DOC_SECTIONS.status)}.`,
    `dhpk-install ${ctx.surfaceName} plan --project-root ${planBoundary.shellWord(ctx.projectRoot)} --json`)];
}

function assetReceiptStale(diag, ctx) {
  const target = `${ctx.projectRoot}/.claude/dhpk`;
  const command = ['bash', `${ctx.root}/scripts/setup/install-assets.sh`, '--source', ctx.root, '--target', target, '--install', 'all', '--plan', '--json']
    .map(planBoundary.shellWord).join(' ');
  return [inspect(`Preview the asset plan, which lists modified and missing files, before you update. See ${docRef(DOC_SECTIONS.assetReceipt)}.`, command)];
}

const REMEDIATION_BY_CODE = Object.freeze({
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
  CACHE_DRIFT: cacheDrift,
  SOURCE_MISMATCH: docAndVerify('Compare the text, JSON and registry evidence in this report.', DOC_SECTIONS.status),
  ENABLED_STATE_MISMATCH: docAndVerify('Compare the text and JSON evidence in this report.', DOC_SECTIONS.status),
  UNMET_SKILL_DEPENDENCY: docAndVerify('Review the excluded dependency details in this report.', DOC_SECTIONS.status),
  SURFACE_STALE: staleSurface,
  UNKNOWN_RECEIPT_PROFILE: unknownReceiptProfile,
  COLLISION: collision,
  DUPLICATE_DISCOVERY: duplicateDiscovery,
  BROKEN_LINK: inspectFile(DOC_SECTIONS.status),
  LEGACY_MIGRATED_LINK: legacyMigratedLink,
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
  return diag.severity === 'drift' || diag.severity === 'blocked';
}

/**
 * @param {object} report
 * @param {{ projectRoot: string, root: string, plan?: object|null, skillIds?: string[] }} options
 */
function completeSurfaceRemediation(report, { projectRoot, root, plan = null, skillIds }) {
  const ctx = { surface: report, surfaceName: report.surface, projectRoot, root, plan, skillIds };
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
  CACHE_OWNER_BY_SURFACE,
  cursorCachePurgeNote,
  CURSOR_LOCAL_PACKAGES,
  cursorPackageAction,
  DOC_SECTIONS,
  REMEDIATION_BY_CODE,
  WARNING_ONLY_CODES,
  completeSurfaceRemediation,
  docRef,
  surfaceUpdateOrDoc,
};
