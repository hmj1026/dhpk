'use strict';

const path = require('node:path').posix;

const GLOB_META = /[*?[\]{}]/;
const DYNAMIC_PATH = /[$~\x60\0]/;

function resolveTarget(value, cwd) {
  if (typeof value !== 'string' || !value || DYNAMIC_PATH.test(value)) return null;
  if (path.isAbsolute(value)) return path.resolve(value);
  return typeof cwd === 'string' && path.isAbsolute(cwd) ? path.resolve(cwd, value) : null;
}

function inside(directory, target) {
  const relative = path.relative(directory, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('../'));
}

function matchesReadTarget(target, read) {
  if (read.pattern) return path.matchesGlob(target, read.pattern);
  return target === read.path
    || (GLOB_META.test(target) && path.matchesGlob(read.path, target))
    || (read.search && inside(read.path, target));
}

function paths(values, cwd, search = false) {
  return values
    .filter(value => typeof value === 'string' && value !== '-' && !GLOB_META.test(value))
    .map(value => resolveTarget(value, cwd))
    .filter(Boolean)
    .map(file => ({ path: file, search }));
}

// Parse a small literal Bash subset. Only && chains establish that each
// segment succeeded when the Bash result succeeds.
function shellSegments(command) {
  if (typeof command !== 'string') return [];
  const segments = [];
  let words = [];
  let end = 0;
  const tokens = /[ \t]+|&&|(?:'[^'\n]*'|"[^"\\\n]*(?:\\.[^"\\\n]*)*"|\\[^\n]|[^\s'"\\;&|<>()#])+/gy;
  for (const token of command.matchAll(tokens)) {
    end += token[0].length;
    const raw = token[0];
    if (/^[ \t]/.test(raw)) continue;
    if (raw === '&&') {
      if (words.length === 0) return [];
      segments.push(words);
      words = [];
      continue;
    }
    // Decode quote fragments after finding the word boundary. Double-quoted
    // backslashes before other characters are literal in Bash.
    const value = raw.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/g,
      (_, single, double, escaped) => single ?? double?.replace(/\\(["\\$\x60])/g, '$1') ?? escaped);
    words.push(value);
  }
  if (end !== command.length || words.length === 0) return [];
  return [...segments, words];
}

const SEARCH_FLAGS = {
  grep: /^[abEFGHhIilLnNoPqRrsUVvwxzZ]+$/,
  rg: /^[0abceFhHiIlLnopqsSuUvVwxz]+$/,
  'git grep': /^[ablEFGHhiIlnNoPqvwz]+$/,
};
const SEARCH_VALUE = {
  grep: /^[ABCDdm]$/,
  rg: /^[ABCMgjmrtT]$/,
  'git grep': /^[ABCm]$/,
};
const SEARCH_PATTERN = new Set(['e', 'regexp', 'f', 'file']);
const SEARCH_LONG_VALUE = new Set([
  'after-context', 'before-context', 'context', 'color', 'colors', 'directories', 'encoding', 'exclude',
  'exclude-dir', 'exclude-from', 'glob', 'ignore-file', 'iglob', 'include', 'max-columns', 'max-count',
  'max-depth', 'max-filesize', 'replace', 'sort', 'sortr', 'threads', 'type', 'type-not',
]);
const SEARCH_LONG_FLAG = new Set([
  'count', 'count-matches', 'files-with-matches', 'files-without-match', 'fixed-strings', 'hidden',
  'ignore-case', 'invert-match', 'json', 'line-number', 'no-filename', 'no-heading', 'no-ignore',
  'no-ignore-vcs', 'only-matching', 'quiet', 'recursive', 'smart-case', 'text', 'with-filename', 'word-regexp',
]);

function searchPaths(name, args, cwd) {
  const positional = [];
  let pattern = false;
  let recursive = name !== 'grep';
  let options = true;
  let ambiguousRef = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (options && arg === '--') {
      options = false;
      continue;
    }
    if (!options || !arg.startsWith('-') || arg === '-') {
      if (name === 'git grep' && !options && !pattern) return [];
      if (!pattern) pattern = true;
      else if (name !== 'git grep' || !options) positional.push(arg);
      else ambiguousRef = true;
      continue;
    }
    if (name === 'rg' && arg === '--files') {
      pattern = true;
      continue;
    }
    const long = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    const flag = long ? long[1] : arg[1];
    const inline = long ? long[2] : arg.slice(2) || undefined;
    if (SEARCH_PATTERN.has(flag) || (long ? SEARCH_LONG_VALUE.has(flag) : SEARCH_VALUE[name].test(flag))) {
      if (inline === undefined && args[++i] === undefined) return [];
      if (SEARCH_PATTERN.has(flag)) pattern = true;
      continue;
    }
    if (long ? inline !== undefined || !SEARCH_LONG_FLAG.has(flag) : !SEARCH_FLAGS[name].test(arg.slice(1))) return [];
    if (name === 'grep' && (long ? flag === 'recursive' : /[rR]/.test(arg.slice(1)))) recursive = true;
  }
  // Unseparated git grep operands can refer either to paths or to trees.
  if (ambiguousRef && options) return [];
  if (!pattern || (positional.length === 0 && !recursive)) return [];
  return paths(positional.length > 0 ? positional : ['.'], cwd, recursive);
}

const FILE_FLAGS = {
  cat: /^[benstuvAET]+$/,
  head: /^(?:[qvz]+|[cn]-?\d+|\d+)$/,
  tail: /^(?:[qvz]+|[cn][+-]?\d+|\d+)$/,
  nl: /^[bp]+$/,
  sed: /^[Enrsu]+$/,
};

function filePaths(name, args, cwd) {
  const operands = [];
  let options = true;
  let program = name !== 'sed';
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (options && arg === '--') {
      options = false;
    } else if (options && arg.startsWith('-') && arg !== '-') {
      if ((name === 'head' || name === 'tail') && ['-n', '-c', '--lines', '--bytes'].includes(arg)) {
        if (!/^[+-]?\d+$/.test(args[++i] ?? '')) return [];
      } else if (name === 'sed' && arg === '-e') {
        if (args[++i] === undefined) return [];
        program = true;
      } else if (!FILE_FLAGS[name].test(arg.slice(1))) {
        return [];
      }
    } else if (program) {
      operands.push(arg);
    } else {
      program = true;
    }
  }
  return paths(operands, cwd);
}

function shellReadTargets(command, cwd) {
  const targets = [];
  let directory = cwd;
  for (const words of shellSegments(command)) {
    const [commandName, ...args] = words;
    if (commandName === 'cd') {
      if (args.length !== 1 || !resolveTarget(args[0], directory) || GLOB_META.test(args[0])) return [];
      directory = resolveTarget(args[0], directory);
      continue;
    }
    let name = commandName;
    let operands = args;
    let workdir = directory;
    if (name === 'git') {
      if (args[0] === '-C') {
        workdir = resolveTarget(args[1], directory) ?? '';
        operands = args.slice(2);
      }
      name = 'git ' + operands[0];
      operands = operands.slice(1);
    }
    if (Object.hasOwn(FILE_FLAGS, name)) targets.push(...filePaths(name, operands, workdir));
    if (Object.hasOwn(SEARCH_FLAGS, name)) targets.push(...searchPaths(name, operands, workdir));
    if (name === 'find') {
      const args = /^-[HLP]$/.test(operands[0]) ? operands.slice(1) : operands;
      const end = args.findIndex(arg => /^[-!(]/.test(arg));
      const roots = end < 0 ? args : args.slice(0, end);
      targets.push(...paths(roots.length > 0 ? roots : ['.'], workdir, true));
    }
    if (name === 'git show') {
      const match = operands.length === 1 && /^[\w./^~@{}-]+:(.+)$/.exec(operands[0]);
      if (match) targets.push(...paths([match[1]], workdir));
    }
  }
  return targets;
}

function readTargets(call) {
  const { name, input, cwd } = call;
  if (name === 'Read') return paths([input.file_path ?? ''], cwd);
  if (name === 'Grep') return paths([input.path ?? '.'], cwd, true);
  if (name === 'Glob') {
    const base = resolveTarget(input.path ?? '.', cwd);
    const pattern = resolveTarget(input.pattern, base ?? '');
    if (!pattern) return [];
    if (!GLOB_META.test(pattern)) return paths([pattern], cwd);
    return [{ pattern }];
  }
  return name === 'Bash' ? shellReadTargets(input.command, cwd) : [];
}

module.exports = { resolveTarget, readTargets, matchesReadTarget };
