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
// Where the installer code runs from; the native Cursor step copies its package.
const SOURCE_ROOT = path.join(__dirname, '..', '..');
const KEPT_ACTIONS = Object.freeze(['uninstall', 'status', 'recover']);

function step(summary, command = null) {
  return Object.freeze({ summary, command });
}

// The command texts are the lines of the native sections of
// docs/platform-installation.md; `<source>` is the checkout root.
const ROUTES = Object.freeze({
  'codex-sync': Object.freeze({
    host: 'codex',
    hostName: 'Codex',
    steps: Object.freeze([
      step('Add the dhpk marketplace.', 'codex plugin marketplace add hmj1026/dhpk'),
      step('Install the native plugin.', 'codex plugin add dhpk@dhpk'),
      step('Start a new Codex session and run the skill $dhpk-setup.'),
    ]),
    updateCommand: null,
  }),
  cursor: Object.freeze({
    host: 'cursor',
    hostName: 'Cursor',
    steps: Object.freeze([
      step('Copy the native package, then reload Cursor.',
        'mkdir -p ~/.cursor/plugins/local && cp -R <source>/dist/plugin ~/.cursor/plugins/local/dhpk'),
    ]),
    // `cp -R` onto an existing directory nests it, so an update removes it first.
    updateCommand: 'rm -rf ~/.cursor/plugins/local/dhpk && cp -R <source>/dist/plugin ~/.cursor/plugins/local/dhpk',
  }),
});

function withSource(command) {
  return command && command.replace('<source>/dist/plugin', planBoundary.shellWord(path.join(SOURCE_ROOT, 'dist', 'plugin')));
}

function routeOf(surface) {
  return Object.hasOwn(ROUTES, surface) ? ROUTES[surface] : null;
}

// The refusal of `action` on `surface`, or null when the action is allowed.
function retiredRoute(surface, action) {
  const route = routeOf(surface);
  if (!route || KEPT_ACTIONS.includes(action)) return null;
  return {
    reasonCode: REASON_CODE,
    surface,
    host: route.host,
    hostName: route.hostName,
    message: `${surface} project sync is retired (ADR-0045): ${route.hostName} takes dhpk through its native route. `
      + 'Only uninstall, status and recover remain for this surface.',
    steps: route.steps.map((item) => step(item.summary, withSource(item.command))),
  };
}

function uninstallCommand(surface, projectRoot) {
  return `dhpk-install ${surface} uninstall --project-root ${planBoundary.shellWord(path.resolve(projectRoot))}`;
}

function nativeRemediation(surface) {
  return routeOf(surface).steps.map((item) => planBoundary.remediation('native-route', item.summary, {
    command: withSource(item.command),
  }));
}

function nativeUpdateRemediation(surface) {
  const command = withSource(routeOf(surface).updateCommand);
  return planBoundary.remediation('native-route', 'Replace the native package, then reload Cursor.', { command });
}

// Whether the native package is at its place under the home that status uses.
function hasNativePackage(env) {
  const home = path.resolve(env.HOME || os.homedir());
  return fs.existsSync(path.join(home, '.cursor', 'plugins', 'local', 'dhpk'));
}

// The uninstall of an existing project sync first, then the native steps: the
// update form where a native package is already there.
function retirementRemediation(surface, { projectRoot = null, installed = false, env = process.env } = {}) {
  const uninstall = installed && projectRoot
    ? [planBoundary.remediation('uninstall', 'Remove the retired project sync of this project.', {
      command: uninstallCommand(surface, projectRoot),
    })]
    : [];
  const native = routeOf(surface).updateCommand && hasNativePackage(env)
    ? [nativeUpdateRemediation(surface)]
    : nativeRemediation(surface);
  return [...uninstall, ...native];
}

module.exports = {
  REASON_CODE,
  KEPT_ACTIONS,
  ROUTES,
  retiredRoute,
  retirementRemediation,
  nativeUpdateRemediation,
  uninstallCommand,
};
