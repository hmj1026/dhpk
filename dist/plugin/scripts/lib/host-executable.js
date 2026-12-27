'use strict';

// The one lookup of a Host CLI on PATH for code that runs on a consumer's
// machine. A project can hold untrusted files, so a candidate never qualifies
// when its path, a link on the way to it, or its target is inside a project
// root (see `projectRoots`). Empty and relative PATH entries are never used. On
// Windows only PATHEXT names that start without a shell (.exe, .com) count. A
// started CLI can look up programs of its own (`env node`), so its PATH follows
// the same rule.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isInsideByFileIdentity } = require('./bounded-filesystem');

const HOST_CLI_NAMES = Object.freeze(['claude', 'codex', 'grok', 'agy']);
// Reason codes, strongest first: the lookup reports the strongest one it saw.
const REFUSALS = Object.freeze(['CLI_INSIDE_PROJECT', 'CLI_VERSION_MANAGER_SHIM', 'CLI_NOT_EXECUTABLE']);
// A shim of a version manager selects the program that it runs from files in
// the working directory, so it is never started. One program serves every tool
// under these names (Volta; mise, also as `mise-shim` or `mise-<version>`); on
// Windows they are compared without case and `.exe`.
const SHIM_PROGRAM = /^(?:volta-shim|mise(?:[-.].*)?)$/s;
// A script shim holds one of these lines after its `#!` line (asdf, mise, Volta
// in Git Bash). `asdf` is a whole word: the start of a path part.
const SHIM_SCRIPT_LINES = Object.freeze([
  /^# asdf-plugin: /, /^# mise generated shim$/, /^exec(?= ).*[ /"']asdf exec /, /^exec mise x -- /, /^volta run /,
]);
// How much of a script is read: this many lines after `#!`, within these bytes.
// The shell lookup (host-cli-path.sh) holds the same limits.
const SHIM_SCRIPT_LINE_COUNT = 64;
const SHIM_SCRIPT_BYTES = 16 * 1024;
// The copy of `mise-shim.exe` that mise makes for each tool on Windows.
const NATIVE_SHIM_MARKER = 'mise generated native shim v1';
const NATIVE_SHIM_BYTES = 8 * 1024 * 1024;
// The limit of the kernel for one path lookup.
const MAX_LINKS = 40;
const ROOT_OPTIONS = Object.freeze(['--project-root', '--workspace']);
// The launchers in bin/ hand the PATH of their caller to Node in this variable.
const CALLER_PATH = 'DHPK_CALLER_PATH';
// Set by normalizeProcessPath: the PATH of the caller, the one that replaced it,
// and the physical directories that the start named with one of ROOT_OPTIONS
// (null when one of them cannot be resolved).
/** @type {{ before: string, after: string, named: string[] | null } | null} */
let caller = null;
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

function programName(file, platform) {
  const name = (platform === 'win32' ? path.win32 : path).basename(file);
  return platform === 'win32' ? name.toLowerCase().replace(/\.(?:exe|com)$/, '') : name;
}

// The names on the way from a PATH spelling to its file: each link of the last
// name, and the physical file. A relative target is appended as written, so that
// the system resolves `..` behind a linked directory, as the shell lookup does.
function namesOnTheWay(candidate, physical, platform) {
  const names = [programName(physical, platform)];
  let current = candidate;
  for (let links = 0; links < MAX_LINKS; links += 1) {
    let target;
    try {
      target = fs.readlinkSync(current);
    } catch (_) {
      break;
    }
    current = path.isAbsolute(target) ? target : `${path.dirname(current)}${path.sep}${target}`;
    names.push(programName(current, platform));
  }
  return names;
}

function fileText(file, limit) {
  try {
    return fs.statSync(file).size <= limit ? fs.readFileSync(file, 'latin1') : '';
  } catch (_) {
    return '';
  }
}

// The start of a regular file, or nothing.
function fileHead(file, limit) {
  let descriptor = null;
  try {
    if (!fs.statSync(file).isFile()) return '';
    descriptor = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(limit);
    let length = 0;
    let read = -1;
    while (read !== 0 && length < limit) {
      read = fs.readSync(descriptor, buffer, length, limit - length, null);
      length += read;
    }
    return buffer.toString('latin1', 0, length);
  } catch (_) {
    return '';
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
}

function isShimScript(file) {
  const [first, ...lines] = fileHead(file, SHIM_SCRIPT_BYTES).split('\n');
  return first.startsWith('#!') && lines.slice(0, SHIM_SCRIPT_LINE_COUNT)
    .some((line) => SHIM_SCRIPT_LINES.some((pattern) => pattern.test(line.replace(/\r$/, ''))));
}

// True for a shim of Volta, mise or asdf: a link to their one program, a script
// that they write, or, on Windows, the launcher that mise copies for each tool.
function isVersionManagerShim(candidate, physical, platform) {
  if (namesOnTheWay(candidate, physical, platform).some((name) => SHIM_PROGRAM.test(name))) return true;
  if (isShimScript(physical)) return true;
  return platform === 'win32' && fileText(physical, NATIVE_SHIM_BYTES).includes(NATIVE_SHIM_MARKER);
}

// What a caller tells the user when the lookup refused a shim.
function shimRefusalText(binaryName) {
  return `${binaryName} on PATH is a shim of a version manager (Volta, mise or asdf), so it was not run; `
    + `put the directory of the real ${binaryName} on PATH before the shims`;
}

// An unreadable identity counts as inside the project.
function isInsideProject(roots, physicalPath) {
  return roots.some((root) => {
    try {
      return isInsideByFileIdentity(root, physicalPath);
    } catch (_) {
      return true;
    }
  });
}

// A `.git` that cannot be read counts as present.
function holdsGitEntry(directory) {
  try {
    fs.lstatSync(path.join(directory, '.git'));
    return true;
  } catch (error) {
    return error.code !== 'ENOENT' && error.code !== 'ENOTDIR';
  }
}

function isHomeOrAbove(directory, home) {
  if (path.dirname(directory) === directory) return true;
  try {
    return isInsideByFileIdentity(directory, home);
  } catch (_) {
    return false;
  }
}

// The outermost directory with `.git` at or above `start` and below `home`, so
// that a submodule or a nested repository does not hide the one around it.
function outermostRepository(start, home) {
  let outermost = null;
  for (let current = start; ; current = path.dirname(current)) {
    if (holdsGitEntry(current) && !isHomeOrAbove(current, home)) outermost = current;
    if (path.dirname(current) === current) return outermost;
  }
}

function homeOf(env, platform) {
  return (platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
}

// `env` can name another home than this process has, such as `--home <dir>`. The
// nearest directory at or above both stands for them, or a repository around the
// home of `env` would count as above home and be no project.
function sharedHome(env, platform) {
  const lookupHome = homeOf(env, platform);
  let shared = path.resolve(homeOf(process.env, platform));
  while (!isHomeOrAbove(shared, lookupHome)) shared = path.dirname(shared);
  return shared;
}

// The project that a physical directory is in: the outermost repository around
// it, or the directory itself. Null for the home directory and above it.
function directoryProject(directory, home) {
  return outermostRepository(directory, home) || (isHomeOrAbove(directory, home) ? null : directory);
}

// A root counts as named unless this process is known to have named none: an
// entry script recorded the start, the root is the working directory, which is
// the default of every command, and no option of the start names it.
function wasNamed(root, here) {
  return caller === null || caller.named === null || root !== here || caller.named.includes(root);
}

// The projects of the working directory: of the physical directory, and the
// repository around the directory as PWD spells it, which a link of that
// spelling can leave. `.` and `..` are read as text, as the shell scripts do.
function workingDirectoryProjects(here, env, home) {
  return [directoryProject(here, home), outermostRepository(path.resolve(spelledWorkingDirectory(here, env)), home)];
}

// The directories that count as the project: the root, the repository around
// it, and the working directory with the repository around that. Only a root
// that was named may be the home directory or above it, so that a dotfiles
// repository there, or a start from there, does not refuse the programs of the
// user. `start` is the root when it counts, for the relative PATH entries, and
// null when it does not. The result is null when a directory cannot be
// resolved; then nothing can be judged outside them.
function projectRoots(projectRoot, env, platform) {
  let root;
  let here;
  try {
    root = fs.realpathSync(projectRoot);
    here = fs.realpathSync(process.cwd());
  } catch (_) {
    return null;
  }
  const home = sharedHome(env, platform);
  const start = isHomeOrAbove(root, home) && !wasNamed(root, here) ? null : root;
  const roots = [start, directoryProject(root, home), ...workingDirectoryProjects(here, env, home)];
  return { start, roots: [...new Set(roots.filter(Boolean))] };
}

// The directories that a start names with one of ROOT_OPTIONS before a lone "--".
function namedRoots(argv) {
  const named = [];
  for (let index = 0; index < argv.length && argv[index] !== '--'; index += 1) {
    const [option, ...value] = argv[index].split('=');
    if (!ROOT_OPTIONS.includes(option)) continue;
    if (value.length > 0) named.push(value.join('='));
    else if (index + 1 < argv.length) named.push(argv[index += 1]);
  }
  return named;
}

// The working directory as the shell spells it, when PWD still names it.
function spelledWorkingDirectory(here, env) {
  try {
    if (env.PWD && path.isAbsolute(env.PWD) && fs.realpathSync(env.PWD) === here) return env.PWD;
  } catch (_) {
    // A stale PWD names nothing.
  }
  return here;
}

// The projects of a whole process: of the working directory, also as PWD spells
// it, of each named directory (none for one that does not exist), and the
// repository around each named path as written, which a link of the path can
// leave.
// `named` holds the physical named directories, or null when one has none.
function processRoots(argv, env, platform) {
  const home = homeOf(env, platform);
  let here;
  try {
    here = fs.realpathSync(process.cwd());
  } catch (_) {
    return { roots: null, named: null };
  }
  const directories = [];
  const written = workingDirectoryProjects(here, env, home);
  let named = [];
  for (const name of namedRoots(argv)) {
    written.push(outermostRepository(path.resolve(spelledWorkingDirectory(here, env), name), home));
    try {
      const physical = fs.realpathSync(name);
      directories.push(physical);
      if (named !== null) named.push(physical);
    } catch (_) {
      // No physical directory to leave out, and no proof of what was named.
      named = null;
    }
  }
  const roots = [...new Set([...directories.map((directory) => directoryProject(directory, home)), ...written].filter(Boolean))];
  return { roots, named };
}

// `\tools` is absolute on Windows, but on whichever drive is current.
function isAbsoluteEntry(directory, platform) {
  if (!path.isAbsolute(directory)) return false;
  if (platform !== 'win32') return true;
  const { root } = path.win32.parse(directory);
  // A POSIX host that stands in for Windows spells its own paths with `/`.
  return root.length !== 1 || (root === '/' && path.sep === '/');
}

function searchPath(env) {
  return String(env.PATH || env.Path || '');
}

// Follows `start` one name at a time and resolves each link itself. Returns
// the physical path, or null when a link on the way or the result is inside
// the project. Throws when a name cannot be read.
function physicalPathOutsideProject(start, roots, platform) {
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
    if (isInsideProject(roots, current)) return null;
    links += 1;
    if (links > MAX_LINKS) throw Object.assign(new Error(`too many links: ${start}`), { code: 'ELOOP' });
    const target = fs.readlinkSync(next);
    const targetBase = linkPaths.parse(target).root;
    // A root of one separator (`\tools`) is on the drive of the link's directory.
    if (targetBase) current = targetBase.length === 1 ? path.parse(current).root : targetBase;
    pending = [...target.slice(targetBase.length).split(separators), ...pending];
  }
  return isInsideProject(roots, current) ? null : current;
}

// `executable` is the physical file and `candidate` is its PATH spelling; both
// are null with a `reasonCode` when no entry qualifies. A later entry outside
// the project is used when an earlier one is refused.
function resolveHostExecutable(binaryName, { env = process.env, projectRoot = process.cwd(), platform = process.platform } = {}) {
  const refused = (reasonCode) => ({ executable: null, candidate: null, reasonCode });
  if (!HOST_CLI_NAMES.includes(binaryName)) return refused('CLI_NOT_FOUND');
  const project = projectRoots(projectRoot, env, platform);
  if (project === null) return refused('CLI_NOT_FOUND');
  const names = platform === 'win32' ? windowsExecutableNames(binaryName, env) : [binaryName];
  const current = searchPath(env);
  const found = lookUp(names, current, project, platform);
  if (found.executable) return { executable: found.executable, candidate: found.candidate, reasonCode: null };
  // The entry script took the project out of PATH; the reason still comes from
  // what the caller had. Nothing is started from that PATH.
  const { seen } = caller !== null && current === caller.after ? lookUp(names, caller.before, project, platform) : found;
  return refused(REFUSALS.find((reasonCode) => seen.has(reasonCode)) || 'CLI_NOT_FOUND');
}

// The first entry of `searched` that qualifies, or what refused the others.
function lookUp(names, searched, { start, roots }, platform) {
  const seen = new Set();
  for (const directory of searched.split(path.delimiter)) {
    for (const name of names) {
      if (!directory || !path.isAbsolute(directory)) {
        // Never used, but a CLI that a bare-name start would find relative to
        // the project root is "inside the project", not "not installed". A root
        // that does not count is no project, so the entry says nothing.
        if (start !== null && isExecutableFile(path.resolve(start, directory || '.', name), platform)) {
          seen.add('CLI_INSIDE_PROJECT');
        }
        continue;
      }
      if (!isAbsoluteEntry(directory, platform)) continue;
      const candidate = path.join(directory, name);
      let physical;
      try {
        physical = physicalPathOutsideProject(candidate, roots, platform);
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') seen.add('CLI_NOT_EXECUTABLE');
        continue;
      }
      if (physical === null) {
        if (fs.existsSync(candidate)) seen.add('CLI_INSIDE_PROJECT');
      } else if (!isExecutableFile(physical, platform)) {
        seen.add('CLI_NOT_EXECUTABLE');
      } else if (isVersionManagerShim(candidate, physical, platform)) {
        seen.add('CLI_VERSION_MANAGER_SHIM');
      } else {
        return { executable: physical, candidate, seen };
      }
    }
  }
  return { executable: null, candidate: null, seen };
}

function isEntryOutsideProject(directory, roots, platform) {
  if (!isAbsoluteEntry(directory, platform)) return false;
  try {
    return physicalPathOutsideProject(directory, roots, platform) !== null;
  } catch (_) {
    return false;
  }
}

// The entries of `searched` that are outside the project, as written and by
// their physical directory.
function pathOutside(searched, roots, platform) {
  const kept = roots === null ? [] : searched.split(path.delimiter)
    .filter((directory) => isEntryOutsideProject(directory, roots, platform));
  // An empty PATH means the working directory; the null device holds no program.
  return kept.join(path.delimiter) || (platform === 'win32' ? '\\\\.\\nul' : '/dev/null');
}

// For the first statement of an entry script: replaces the PATH of this process
// with one outside its projects, so that every later start inherits it.
function normalizeProcessPath({ argv = process.argv.slice(2), platform = process.platform } = {}) {
  if (caller !== null) return;
  const handed = process.env[CALLER_PATH];
  delete process.env[CALLER_PATH];
  const current = searchPath(process.env);
  const { roots, named } = processRoots(argv, process.env, platform);
  const after = pathOutside(current, roots, platform);
  process.env.PATH = after;
  caller = { before: handed === undefined ? current : handed, after, named };
}

// A new environment for a started Host CLI: PATH keeps only the entries that
// are outside the project.
function environmentOutsideProject(env = process.env, { projectRoot = process.cwd(), platform = process.platform } = {}) {
  const project = projectRoots(projectRoot, env, platform);
  const value = pathOutside(searchPath(env), project && project.roots, platform);
  /** @type {NodeJS.ProcessEnv} */
  const childEnv = { ...env, PATH: value };
  // Windows names are case-insensitive, so the other spelling must not differ.
  if (platform === 'win32' && childEnv.Path !== undefined) childEnv.Path = value;
  return childEnv;
}

module.exports = {
  environmentOutsideProject, normalizeProcessPath, outermostRepository, resolveHostExecutable, shimRefusalText,
};
