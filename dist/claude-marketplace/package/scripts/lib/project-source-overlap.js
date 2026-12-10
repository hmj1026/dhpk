'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Resolves existing symlinked ancestors and keeps any missing suffix lexically.
function realpath(target) {
  const absolute = path.resolve(target);
  const missing = [];
  let current = absolute;
  while (true) {
    try {
      const resolved = fs.realpathSync(current);
      return missing.length ? path.join(resolved, ...missing.reverse()) : resolved;
    } catch (_) {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function isWithin(candidate, root) {
  if (typeof candidate !== 'string' || !candidate || typeof root !== 'string' || !root) return false;
  const resolved = realpath(candidate);
  const base = realpath(root);
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  return resolved === base || resolved.startsWith(prefix);
}

/**
 * Return true when projectRoot and sourceRoot overlap in either direction (equality included).
 * Never throws on non-existent or unresolvable paths.
 */
function projectOverlapsSource(projectRoot, sourceRoot) {
  if (typeof projectRoot !== 'string' || !projectRoot || typeof sourceRoot !== 'string' || !sourceRoot) {
    return false;
  }
  return isWithin(projectRoot, sourceRoot) || isWithin(sourceRoot, projectRoot);
}

module.exports = {
  isWithin,
  projectOverlapsSource,
  realpath,
};
