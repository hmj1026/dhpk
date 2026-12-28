'use strict';

// The one decision point for a retired install route (ADR-0045). A surface in
// the table keeps only the actions that report an existing install. The table is
// installer code: no option, environment value, source artifact or receipt
// turns it off. A row that prints commands needs a PASS record of the native
// route of its Host in manifests/native-route-evidence.json (the test reads
// that record). Cursor has no supported native route.

const path = require('node:path');
const { NATIVE_HOSTS, PACKAGE } = require('./native-hosts');
const planBoundary = require('./plan-boundary-envelope');

const REASON_CODE = 'RETIRED_ROUTE';
// The last release that can uninstall a project sync or a custom AGY install.
const LAST_UNINSTALL_RELEASE = '0.105.0';
// Where the installer code runs from; the native steps take its package.
const SOURCE_ROOT = path.join(__dirname, '..', '..');

function step(summary, command = null) {
  return Object.freeze({ summary, command });
}

function route(row) {
  return Object.freeze({ ...row, keptActions: Object.freeze(row.keptActions), steps: Object.freeze(row.steps) });
}

// The Hosts and the command texts are those of the native Host registry.
const { codex: CODEX, agy: AGY } = NATIVE_HOSTS;

// The commands of one step as one shell line.
const chain = (commands) => commands.join(' && ');

const CURSOR_UNSUPPORTED = Object.freeze({
  host: 'cursor',
  hostName: 'Cursor',
  keptActions: ['status'],
  steps: [step('This release has no supported native route for Cursor: the package for the '
    + 'Cursor app is retired. Use Grok Build, see docs/platform-installation.md#grok-build.')],
});

// `codex-sync` is no surface of dhpk-install: its row holds the native steps
// that status prints for a leftover receipt.
const ROUTES = Object.freeze({
  'codex-sync': route({
    host: CODEX.id,
    hostName: CODEX.name,
    subject: 'codex-sync project sync',
    keptActions: [],
    steps: [
      step('Add the dhpk marketplace.', CODEX.install[0]),
      step('Install the native plugin.', CODEX.install[1]),
      step('Start a new Codex session and run the skill $dhpk-setup.'),
    ],
    updateCommand: null,
  }),
  cursor: route({ ...CURSOR_UNSUPPORTED, subject: 'cursor project sync' }),
  'agy-plugin': route({
    host: AGY.id,
    hostName: AGY.name,
    subject: 'The custom agy-plugin installer',
    keptActions: ['status'],
    steps: [step('Install the native plugin.', chain(AGY.install))],
    updateSummary: 'Replace the native package.',
    updateCommand: chain(AGY.update),
  }),
  'agent-plugin': route({
    ...CURSOR_UNSUPPORTED,
    subject: 'The agent-plugin surface',
  }),
});

// The retired user-level Cursor packages: the severity of the finding and the
// surfaces that report the directory. The `dhpk` copy of the Cursor app is a
// notice, so its user gets no new failure (ADR-0059).
function retiredPackage(severity, surfaces) {
  return Object.freeze({ host: 'cursor', severity, surfaces: Object.freeze(surfaces) });
}

const RETIRED_PACKAGES = Object.freeze({
  dhpk: retiredPackage('notice', ['cursor']),
  'dhpk-agent': retiredPackage('drift', ['cursor', 'agent-plugin']),
  'dhpk-cursor': retiredPackage('drift', ['cursor', 'agent-plugin']),
});

function withSource(command) {
  return command && command.replace(PACKAGE, planBoundary.shellWord(path.join(SOURCE_ROOT, 'dist', 'plugin')));
}

function routeOf(surface) {
  return Object.hasOwn(ROUTES, surface) ? ROUTES[surface] : null;
}

function keptText(actions) {
  if (actions.length === 0) return 'No action remains for this surface.';
  return `Only ${actions.join(' and ')} remains for this surface.`;
}

// A row whose steps print no command has no supported native route.
const hasNativeRoute = (row) => row.steps.some((item) => item.command);

// The refusal of `action` on `surface`, or null when the action is allowed.
function retiredRoute(surface, action) {
  const row = routeOf(surface);
  if (!row || row.keptActions.includes(action)) return null;
  return {
    reasonCode: REASON_CODE,
    surface,
    host: row.host,
    hostName: row.hostName,
    nativeRoute: hasNativeRoute(row),
    message: `${row.subject} is retired (ADR-0045): ${hasNativeRoute(row)
      ? `${row.hostName} takes dhpk through its native route`
      : `this release has no supported native route for ${row.hostName}`}. `
      + keptText(row.keptActions),
    steps: row.steps.map((item) => step(item.summary, withSource(item.command))),
  };
}

// The one message for a command that no longer exists.
function removedCommandMessage() {
  return 'this command is removed (ADR-0045): a Host takes dhpk through its native route, '
    + 'and Cursor has no supported one '
    + `(${CODEX.name}: \`${CODEX.install[0]}\`, then \`${CODEX.install[1]}\`; `
    + 'all Hosts: docs/platform-installation.md). '
    + `To uninstall an old project sync, use dhpk ${LAST_UNINSTALL_RELEASE}, the last release that can.`;
}

// A custom AGY install at one root: this release offers no command for it.
function agyUninstallRemediation(targetRoot) {
  return planBoundary.remediation('manual-inspection',
    `Back up ${targetRoot} and move it away: this release cannot uninstall the custom AGY install there. `
    + `dhpk ${LAST_UNINSTALL_RELEASE} is the last release that can.`);
}

function nativeRemediation(surface) {
  const row = routeOf(surface);
  const kind = hasNativeRoute(row) ? 'native-route' : 'manual-inspection';
  return row.steps.map((item) => planBoundary.remediation(kind, item.summary, {
    command: withSource(item.command),
  }));
}

function nativeUpdateRemediation(surface) {
  const { updateSummary, updateCommand } = routeOf(surface);
  return planBoundary.remediation('native-route', updateSummary, { command: withSource(updateCommand) });
}

// Status offers no command that deletes a package directory.
function packageRemediation(directories) {
  return [
    planBoundary.remediation('manual-inspection',
      `Remove these retired Cursor packages by hand: ${directories.join(', ')}. `
      + 'See docs/platform-installation.md#cursor-local-package-upgrade.'),
    ...nativeRemediation('cursor'),
  ];
}

// The uninstall of a project sync, which this release does not have.
function lastUninstallRemediation(subject) {
  return planBoundary.remediation('manual-inspection',
    `${subject} dhpk ${LAST_UNINSTALL_RELEASE} is the last release that can: see docs/platform-installation.md#last-release-with-uninstall.`);
}

// The receipt that a project sync left behind: only its fixed path is named.
function leftoverReceiptRemediation(surface, receiptPath, { nativeActive = false } = {}) {
  return [
    lastUninstallRemediation(`A retired project sync left ${receiptPath}${nativeActive ? '; it and the native plugin must not be active together' : ''}. `
      + 'This release cannot uninstall it.'),
    ...(nativeActive ? [] : nativeRemediation(surface)),
  ];
}

module.exports = {
  REASON_CODE,
  LAST_UNINSTALL_RELEASE,
  ROUTES,
  RETIRED_PACKAGES,
  retiredRoute,
  removedCommandMessage,
  lastUninstallRemediation,
  leftoverReceiptRemediation,
  nativeRemediation,
  nativeUpdateRemediation,
  packageRemediation,
  agyUninstallRemediation,
};
