'use strict';

// The one decision point for a retired install route (ADR-0045). A surface in
// the table keeps only the actions that report an existing install. The table is
// installer code: no option, environment value, source artifact or receipt
// turns it off. A row needs a PASS record of the native route of its Host in
// manifests/native-route-evidence.json (the test reads that record).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

// The command texts are the lines of the native sections of
// docs/platform-installation.md; `<source>` is the checkout root.
const CURSOR_NATIVE = Object.freeze({
  host: 'cursor',
  hostName: 'Cursor',
  keptActions: ['status'],
  steps: [
    step('Copy the native package, then reload Cursor.',
      'mkdir -p ~/.cursor/plugins/local && cp -R <source>/dist/plugin ~/.cursor/plugins/local/dhpk'),
  ],
  // `cp -R` onto an existing directory nests it, so an update removes it first.
  updateSummary: 'Replace the native package, then reload Cursor.',
  updateCommand: 'rm -rf ~/.cursor/plugins/local/dhpk && cp -R <source>/dist/plugin ~/.cursor/plugins/local/dhpk',
});

// `codex-sync` is no surface of dhpk-install: its row holds the native steps
// that status prints for a leftover receipt.
const ROUTES = Object.freeze({
  'codex-sync': route({
    host: 'codex',
    hostName: 'Codex',
    subject: 'codex-sync project sync',
    keptActions: [],
    steps: [
      step('Add the dhpk marketplace.', 'codex plugin marketplace add hmj1026/dhpk'),
      step('Install the native plugin.', 'codex plugin add dhpk@dhpk'),
      step('Start a new Codex session and run the skill $dhpk-setup.'),
    ],
    updateCommand: null,
  }),
  cursor: route({ ...CURSOR_NATIVE, subject: 'cursor project sync' }),
  'agy-plugin': route({
    host: 'agy',
    hostName: 'Antigravity CLI',
    subject: 'The custom agy-plugin installer',
    keptActions: ['status'],
    steps: [step('Install the native plugin.', 'agy plugin install <source>/dist/plugin')],
    updateSummary: 'Replace the native package.',
    updateCommand: 'agy plugin uninstall dhpk && agy plugin install <source>/dist/plugin',
  }),
  'agent-plugin': route({
    ...CURSOR_NATIVE,
    subject: 'The agent-plugin surface',
  }),
});

// User-level Cursor packages that the native `dhpk` package replaces.
const RETIRED_PACKAGES = Object.freeze({
  'dhpk-agent': Object.freeze({ host: 'cursor' }),
  'dhpk-cursor': Object.freeze({ host: 'cursor' }),
});

function withSource(command) {
  return command && command.replace('<source>/dist/plugin', planBoundary.shellWord(path.join(SOURCE_ROOT, 'dist', 'plugin')));
}

function routeOf(surface) {
  return Object.hasOwn(ROUTES, surface) ? ROUTES[surface] : null;
}

function keptText(actions) {
  if (actions.length === 0) return 'No action remains for this surface.';
  return `Only ${actions.join(' and ')} remains for this surface.`;
}

// The refusal of `action` on `surface`, or null when the action is allowed.
function retiredRoute(surface, action) {
  const row = routeOf(surface);
  if (!row || row.keptActions.includes(action)) return null;
  return {
    reasonCode: REASON_CODE,
    surface,
    host: row.host,
    hostName: row.hostName,
    message: `${row.subject} is retired (ADR-0045): ${row.hostName} takes dhpk through its native route. `
      + keptText(row.keptActions),
    steps: row.steps.map((item) => step(item.summary, withSource(item.command))),
  };
}

// The one message for a command that no longer exists.
function removedCommandMessage() {
  return 'this command is removed (ADR-0045): a Host takes dhpk through its native route '
    + '(Codex: `codex plugin marketplace add hmj1026/dhpk`, then `codex plugin add dhpk@dhpk`; '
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
  return routeOf(surface).steps.map((item) => planBoundary.remediation('native-route', item.summary, {
    command: withSource(item.command),
  }));
}

function nativeUpdateRemediation(surface) {
  const { updateSummary, updateCommand } = routeOf(surface);
  return planBoundary.remediation('native-route', updateSummary, { command: withSource(updateCommand) });
}

// Status offers no command that deletes a package directory.
function packageRemediation(directories, env) {
  return [
    planBoundary.remediation('manual-inspection',
      `Remove these retired Cursor packages by hand: ${directories.join(', ')}. `
      + 'See docs/platform-installation.md#cursor-local-package-upgrade.'),
    ...retirementRemediation('cursor', { env }),
  ];
}

// Whether the native package is at its place under the home that status uses.
function hasNativePackage(env) {
  const home = path.resolve(env.HOME || os.homedir());
  return fs.existsSync(path.join(home, '.cursor', 'plugins', 'local', 'dhpk'));
}

// The native steps: the update form where a native Cursor package is already there.
function retirementRemediation(surface, { env = process.env } = {}) {
  return routeOf(surface).host === 'cursor' && hasNativePackage(env)
    ? [nativeUpdateRemediation(surface)]
    : nativeRemediation(surface);
}

// The uninstall of a project sync, which this release does not have.
function lastUninstallRemediation(subject) {
  return planBoundary.remediation('manual-inspection',
    `${subject} dhpk ${LAST_UNINSTALL_RELEASE} is the last release that can: see docs/platform-installation.md#last-release-with-uninstall.`);
}

// The receipt that a project sync left behind: only its fixed path is named.
function leftoverReceiptRemediation(surface, receiptPath, { env = process.env, nativeActive = false } = {}) {
  return [
    lastUninstallRemediation(`A retired project sync left ${receiptPath}${nativeActive ? '; it and the native plugin must not be active together' : ''}. `
      + 'This release cannot uninstall it.'),
    ...(nativeActive ? [] : retirementRemediation(surface, { env })),
  ];
}

module.exports = {
  REASON_CODE,
  LAST_UNINSTALL_RELEASE,
  ROUTES,
  RETIRED_PACKAGES,
  retiredRoute,
  removedCommandMessage,
  retirementRemediation,
  lastUninstallRemediation,
  leftoverReceiptRemediation,
  nativeRemediation,
  nativeUpdateRemediation,
  packageRemediation,
  agyUninstallRemediation,
};
