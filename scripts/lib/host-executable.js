'use strict';

// The one lookup of a Host CLI on PATH for code that runs on a consumer's
// machine. A project can hold untrusted files, so a candidate never qualifies
// when its path, a link on the way to it, or its target is inside the project
// root. Empty and relative PATH entries are never used. On Windows only PATHEXT
// names that start without a shell (.exe, .com) count. A started CLI can look up
// programs of its own (`env node`), so its PATH follows the same rule.

const fs = require('node:fs');
const path = require('node:path');
const { isInsideByFileIdentity } = require('./bounded-filesystem');

const HOST_CLI_NAMES = Object.freeze(['claude', 'codex', 'grok', 'agy']);
// Reason codes, strongest first: the lookup reports the strongest one it saw.
const REFUSALS = Object.freeze(['CLI_INSIDE_PROJECT', 'CLI_NOT_EXECUTABLE']);
// The limit of the kernel for one path lookup.
const MAX_LINKS = 40;
const SEPARATORS = path.sep === '\\' ? /[\\/]+/ : /\/+/;
const WINDOWS_SEPARATORS = /[\\/]+/;

function windowsExecutableNames(binaryName, env) {
  const extensions = String(env.PATHEXT || '.COM;.EXE').split(';')
    .map((extension) => extension.trim().toLowerCase())
    .filter((extension) => extension === '.exe' || extension === '.com');
  return extensions.map((extension) => `${binaryName}${extension}`);
}

function isExecutableFile(candidate, platform) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

// An unreadable identity counts as inside the project.
function isInsideProject(physicalProject, physicalPath) {
  try {
    return isInsideByFileIdentity(physicalProject, physicalPath);
  } catch (_) {
    return true;
  }
}

// Null when the root cannot be resolved; then nothing can be judged outside it.
function physicalProjectRoot(projectRoot) {
  try {
    return fs.realpathSync(projectRoot);
  } catch (_) {
    return null;
  }
}

function searchPath(env) {
  return String(env.PATH || env.Path || '');
}

// Follows `start` one name at a time and resolves each link itself. Returns
// the physical path, or null when a link on the way or the result is inside
// the project. Throws when a name cannot be read.
function physicalPathOutsideProject(start, physicalProject, platform) {
  const separators = platform === 'win32' ? WINDOWS_SEPARATORS : SEPARATORS;
  const linkPaths = platform === 'win32' ? path.win32 : path;
  const base = path.parse(start).root;
  let current = base;
  let pending = start.slice(base.length).split(SEPARATORS);
  let links = 0;
  while (pending.length > 0) {
    const name = pending.shift();
    if (name === '' || name === '.') continue;
    if (name === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, name);
    if (!fs.lstatSync(next).isSymbolicLink()) {
      current = next;
      continue;
    }
    if (isInsideProject(physicalProject, current)) return null;
    links += 1;
    if (links > MAX_LINKS) throw Object.assign(new Error(`too many links: ${start}`), { code: 'ELOOP' });
    const target = fs.readlinkSync(next);
    const targetBase = linkPaths.parse(target).root;
    // A root of one separator (`\tools`) is on the drive of the link's directory.
    if (targetBase) current = targetBase.length === 1 ? path.parse(current).root : targetBase;
    pending = [...target.slice(targetBase.length).split(separators), ...pending];
  }
  return isInsideProject(physicalProject, current) ? null : current;
}

// `executable` is the physical file and `candidate` is its PATH spelling; both
// are null with a `reasonCode` when no entry qualifies. A later entry outside
// the project is used when an earlier one is refused.
function resolveHostExecutable(binaryName, { env = process.env, projectRoot = process.cwd(), platform = process.platform } = {}) {
  const refused = (reasonCode) => ({ executable: null, candidate: null, reasonCode });
  if (!HOST_CLI_NAMES.includes(binaryName)) return refused('CLI_NOT_FOUND');
  const physicalProject = physicalProjectRoot(projectRoot);
  if (physicalProject === null) return refused('CLI_NOT_FOUND');
  const seen = new Set();
  const names = platform === 'win32' ? windowsExecutableNames(binaryName, env) : [binaryName];
  for (const directory of searchPath(env).split(path.delimiter)) {
    for (const name of names) {
      if (!directory || !path.isAbsolute(directory)) {
        // Never used, but a CLI that a bare-name start would find relative to
        // the project root is "inside the project", not "not installed".
        if (isExecutableFile(path.resolve(physicalProject, directory || '.', name), platform)) seen.add('CLI_INSIDE_PROJECT');
        continue;
      }
      const candidate = path.join(directory, name);
      let physical;
      try {
        physical = physicalPathOutsideProject(candidate, physicalProject, platform);
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') seen.add('CLI_NOT_EXECUTABLE');
        continue;
      }
      if (physical === null) {
        if (fs.existsSync(candidate)) seen.add('CLI_INSIDE_PROJECT');
      } else if (!isExecutableFile(physical, platform)) {
        seen.add('CLI_NOT_EXECUTABLE');
      } else {
        return { executable: physical, candidate, reasonCode: null };
      }
    }
  }
  return refused(REFUSALS.find((reasonCode) => seen.has(reasonCode)) || 'CLI_NOT_FOUND');
}

function isEntryOutsideProject(directory, physicalProject, platform) {
  if (!path.isAbsolute(directory)) return false;
  try {
    return physicalPathOutsideProject(directory, physicalProject, platform) !== null;
  } catch (_) {
    return false;
  }
}

// A new environment for a started Host CLI: PATH keeps only the entries that
// are outside the project, as written and by their physical directory.
function environmentOutsideProject(env = process.env, { projectRoot = process.cwd(), platform = process.platform } = {}) {
  const physicalProject = physicalProjectRoot(projectRoot);
  const kept = physicalProject === null ? [] : searchPath(env).split(path.delimiter)
    .filter((directory) => isEntryOutsideProject(directory, physicalProject, platform));
  // An empty PATH means the working directory; the null device holds no program.
  const value = kept.join(path.delimiter) || (platform === 'win32' ? '\\\\.\\nul' : '/dev/null');
  /** @type {NodeJS.ProcessEnv} */
  const childEnv = { ...env, PATH: value };
  // Windows names are case-insensitive, so the other spelling must not differ.
  if (platform === 'win32' && childEnv.Path !== undefined) childEnv.Path = value;
  return childEnv;
}

module.exports = { environmentOutsideProject, resolveHostExecutable };
