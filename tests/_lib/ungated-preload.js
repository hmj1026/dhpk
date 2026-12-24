'use strict';

// Test builders only. ADR-0045 retired the project sync writes and the custom
// AGY installer, but uninstall, status and recovery still act on the installs
// those writes made. A process that loads this module builds such an install
// with the unchanged installer: the entry points get no refusal from
// project-sync or from the AGY installer command.

const Module = require('node:module');

const load = Module._load;
Module._load = function loadUngated(request, ...rest) {
  const exported = load.call(this, request, ...rest);
  if (/(^|\/)project-sync(\.js)?$/.test(request) && exported.retiredProjectSync) {
    exported.retiredProjectSync = () => null;
  }
  if (/(^|\/)retired-install-routes(\.js)?$/.test(request) && exported.retiredAgyInstaller) {
    exported.retiredAgyInstaller = () => null;
  }
  return exported;
};

const PRELOAD = `--require ${JSON.stringify(__filename)}`;

// The environment of a child process that builds an install.
function ungatedEnv(env = process.env) {
  return { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, PRELOAD].filter(Boolean).join(' ') };
}

module.exports = { ungatedEnv };
