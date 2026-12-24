'use strict';

// The Shared Project Projection receipt of a project, as `dhpk-install status`
// sees it (#2513). The project controls the receipt: only known Host names are
// taken from it, never a path or a command.

const fs = require('node:fs');
const path = require('node:path');
const { readBoundedJson } = require('./bounded-filesystem');
const { projectIsSource } = require('./host-observation');
const { isObject } = require('./host-registry-state');

const HOST_BY_SURFACE = Object.freeze({ 'codex-native': 'codex', cursor: 'cursor', 'agy-plugin': 'agy' });
const KNOWN_HOSTS = Object.freeze(['agy', 'claude', 'codex', 'cursor']);

// A receipt that cannot be looked at is present: it is reported as unreadable.
function isAbsent(receiptPath) {
  try {
    fs.lstatSync(receiptPath);
    return false;
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR';
  }
}

// Null when there is nothing to report; `hosts` is null when the bindings are unreadable.
function readSharedProjection(projectRoot, sourceRoot) {
  if (projectIsSource(projectRoot, sourceRoot)) return null;
  const receiptPath = path.join(projectRoot, '.agents', '.dhpk-installed.json');
  if (isAbsent(receiptPath)) return null;
  const { data } = readBoundedJson(receiptPath);
  const bindings = isObject(data) ? [data.hostBindings, data.bindings].find(isObject) : undefined;
  return { receiptPath, hosts: bindings ? KNOWN_HOSTS.filter((host) => Object.hasOwn(bindings, host)) : null };
}

function projectionMessage({ receiptPath, hosts }, delivers) {
  if (!hosts) {
    const state = delivers
      ? 'the dhpk package of this Host is installed'
      : 'the installed dhpk package of this Host is disabled';
    return `The Host bindings of the shared projection receipt ${receiptPath} are unreadable, and ${state}.`;
  }
  const seen = delivers ? 'the dhpk package of this Host is installed too' : 'no active dhpk package is seen';
  return `The shared projection receipt ${receiptPath} delivers dhpk to this Host and ${seen} `
    + `(Host bindings: ${hosts.join(', ')}).`;
}

/**
 * The projection diagnostic of one native surface, as a list of at most one.
 * `delivers` is false for a package that is installed but disabled.
 */
function sharedProjectionDiagnostics(projection, surface, installed, delivers = installed) {
  if (!projection) return [];
  const { receiptPath, hosts } = projection;
  if (!hosts && !installed) return [];
  if (hosts && !hosts.includes(HOST_BY_SURFACE[surface])) return [];
  return [{
    surface,
    scope: 'project',
    code: delivers ? 'PROJECTION_BESIDE_NATIVE' : 'PROJECTION_PRESENT',
    severity: delivers ? 'drift' : 'notice',
    message: projectionMessage(projection, delivers),
    affectedPaths: [receiptPath],
    bindingsUnreadable: !hosts,
  }];
}

module.exports = { readSharedProjection, sharedProjectionDiagnostics };
