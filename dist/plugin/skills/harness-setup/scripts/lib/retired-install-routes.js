'use strict';

// The one decision point for a retired install route (ADR-0045). A surface in
// the table keeps only the actions that remove or report an existing install.
// The table is installer code: no option, environment value, source artifact or
// receipt turns it off. A row needs a PASS record of the native route of its
// Host in manifests/native-route-evidence.json (the test reads that record).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const planBoundary = require('./plan-boundary-envelope');

const REASON_CODE = 'RETIRED_ROUTE';
// Where the installer code runs from; the native steps take its package.
const SOURCE_ROOT = path.join(__dirname, '..', '..');
const KEPT_ACTIONS = Object.freeze(['uninstall', 'status', 'recover']);

function step(summary, command = null) {
  return Object.freeze({ summary, command });
}

function route(row) {
  return Object.freeze({ keptActions: KEPT_ACTIONS, ...row, steps: Object.freeze(row.steps) });
}

// The command texts are the lines of the native sections of
// docs/platform-installation.md; `<source>` is the checkout root.
const CURSOR_NATIVE = Object.freeze({
  host: 'cursor',
  hostName: 'Cursor',
  steps: [
    step('Copy the native package, then reload Cursor.',
      'mkdir -p ~/.cursor/plugins/local && cp -R <source>/dist/plugin ~/.cursor/plugins/local/dhpk'),
  ],
  // `cp -R` onto an existing directory nests it, so an update removes it first.
  updateSummary: 'Replace the native package, then reload Cursor.',
  updateCommand: 'rm -rf ~/.cursor/plugins/local/dhpk && cp -R <source>/dist/plugin ~/.cursor/plugins/local/dhpk',
});

const ROUTES = Object.freeze({
  'codex-sync': route({
    host: 'codex',
    hostName: 'Codex',
    subject: 'codex-sync project sync',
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
    keptActions: Object.freeze(['uninstall', 'rollback', 'status']),
    steps: [step('Install the native plugin.', 'agy plugin install <source>/dist/plugin')],
    updateSummary: 'Replace the native package.',
    updateCommand: 'agy plugin uninstall dhpk && agy plugin install <source>/dist/plugin',
  }),
  'agent-plugin': route({
    ...CURSOR_NATIVE,
    subject: 'The agent-plugin surface',
    keptActions: Object.freeze(['status']),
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
  if (actions.length === 1) return `Only ${actions[0]} remains for this surface.`;
  return `Only ${actions.slice(0, -1).join(', ')} and ${actions.at(-1)} remain for this surface.`;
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

// The entry of the custom AGY installer command. A test of the unchanged
// installer replaces this function in its own process.
function retiredAgyInstaller(action) {
  return retiredRoute('agy-plugin', action);
}

function uninstallCommand(surface, projectRoot) {
  return `dhpk-install ${surface} uninstall --project-root ${planBoundary.shellWord(path.resolve(projectRoot))}`;
}

// The removal of a custom AGY install at one root.
function agyUninstallRemediation(targetRoot) {
  const script = path.join(SOURCE_ROOT, 'scripts', 'ci', 'install-agy-plugin.js');
  const command = ['node', script, 'uninstall', '--target', targetRoot].map(planBoundary.shellWord).join(' ');
  return planBoundary.remediation('uninstall', `Remove the files that the retired AGY installer owns at ${targetRoot}.`, { command });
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

// The uninstall of an existing project sync first, then the native steps: the
// update form where a native Cursor package is already there.
function retirementRemediation(surface, { projectRoot = null, installed = false, env = process.env } = {}) {
  const uninstall = installed && projectRoot
    ? [planBoundary.remediation('uninstall', 'Remove the retired project sync of this project.', {
      command: uninstallCommand(surface, projectRoot),
    })]
    : [];
  const native = routeOf(surface).host === 'cursor' && hasNativePackage(env)
    ? [nativeUpdateRemediation(surface)]
    : nativeRemediation(surface);
  return [...uninstall, ...native];
}

module.exports = {
  REASON_CODE,
  KEPT_ACTIONS,
  ROUTES,
  RETIRED_PACKAGES,
  retiredRoute,
  retiredAgyInstaller,
  retirementRemediation,
  nativeRemediation,
  nativeUpdateRemediation,
  packageRemediation,
  agyUninstallRemediation,
  uninstallCommand,
};
