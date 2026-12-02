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

// Parse a small literal Bash subset for measurement. Segments are split on
// &&, ||, ;, | and newlines outside quotes. A segment with syntax outside the
// subset (redirects, groups, background, substitutions) is flagged `bad`: it
// contributes no targets but never discards the other segments. Each segment
// records the `joiner` that precedes it.
const HEREDOC = /(?<!<)<<(?!<)(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_]\w*))/;

function stripHeredocs(command) {
  const lines = command.split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = HEREDOC.exec(lines[i]);
    if (!match) {
      kept.push(lines[i]);
      continue;
    }
    kept.push(lines[i].replace(HEREDOC, ''));
    const delimiter = match[2] ?? match[3] ?? match[4];
    while (i + 1 < lines.length) {
      i += 1;
      // Only `<<-` lets the terminator be tab-indented.
      const line = lines[i].replace(/\r$/, '');
      if ((match[1] ? line.replace(/^\t+/, '') : line) === delimiter) break;
    }
  }
  return kept.join('\n');
}

function shellSegments(command) {
  if (typeof command !== 'string') return [];
  const segments = [];
  let words = [];
  let bad = false;
  let joiner = null;
  const flush = next => {
    const empty = words.length === 0 && !bad;
    if (!empty) segments.push({ words, bad, joiner });
    // A newline after `&&` or `||` continues that list.
    if (!(next === '\n' && empty && joiner !== null)) joiner = next;
    words = [];
    bad = false;
  };
  // A backslash-newline is a line continuation.
  const source = stripHeredocs(command).replace(/\\\r?\n/g, '');
  const tokens = /[ \t\r]+|&&|\|\||[;|\n]|(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\[^\n]|[^\s'"\\;&|<>()])+/y;
  let position = 0;
  while (position < source.length) {
    // `#` starts a comment only at the start of a word; a stray character marks the segment bad.
    if (source[position] === '#') {
      const newline = source.indexOf('\n', position);
      position = newline < 0 ? source.length : newline;
      continue;
    }
    tokens.lastIndex = position;
    const token = tokens.exec(source);
    if (!token) {
      bad = true;
      position += 1;
      continue;
    }
    position += token[0].length;
    const raw = token[0];
    if (/^[ \t\r]/.test(raw)) continue;
    if (raw === '&&' || raw === '||' || raw === ';' || raw === '|' || raw === '\n') flush(raw);
    else words.push(raw);
  }
  flush(null);
  return segments;
}

const VARIABLE = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;

// Decode quote fragments; expand known variables outside single quotes.
// Inside double quotes `\$`, `\\`, `\"` and `\`` yield the literal character and
// are never expanded; other backslashes are literal in Bash.
function decodeWord(raw, variables) {
  const expand = text => text.replace(VARIABLE, (whole, braced, plain) => variables.get(braced ?? plain) ?? whole);
  const expandDouble = text => text.replace(/\\(["\\$\x60])|\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g,
    (whole, escaped, braced, plain) => escaped ?? variables.get(braced ?? plain) ?? whole);
  return raw.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)|([^'"\\]+)/gs,
    (_, single, double, escaped, bare) => single
      ?? (double === undefined ? undefined : expandDouble(double))
      ?? escaped ?? expand(bare));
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

const VARIABLE_BUILTINS = new Set(['export', 'read', 'unset', 'declare', 'local', 'typeset', 'readonly']);

function shellReadTargets(command, cwd) {
  const targets = [];
  const variables = new Map();
  // `directory` is undefined once a cd cannot be resolved; absolute targets still count.
  let directory = cwd;
  for (const segment of shellSegments(command)) {
    const words = segment.words.map(word => decodeWord(word, variables));
    const [commandName, ...args] = words;
    // Credit only segments that must have run for the whole command to succeed:
    // those after `&&`, in a pipeline, or first. Segments after `||` are not
    // credited. `;` sequences credit every segment, which over-credits when an
    // earlier segment fails; this is measurement code, so that is accepted.
    const credited = segment.joiner !== '||';
    if (commandName === 'cd' || commandName === 'pushd' || commandName === 'popd' || (segment.bad && words.includes('cd'))) {
      const known = commandName === 'cd' && !segment.bad && credited && args.length === 1
        && !args[0].startsWith('-') && !GLOB_META.test(args[0]);
      directory = known ? resolveTarget(args[0], directory) ?? undefined : undefined;
      continue;
    }
    // Anything that can rebind a variable, however unparseable, forgets it.
    if (segment.bad || VARIABLE_BUILTINS.has(commandName)) {
      const names = VARIABLE_BUILTINS.has(commandName)
        ? args.filter(arg => !arg.startsWith('-')).map(arg => arg.split('=')[0])
        : [/^([A-Za-z_]\w*)=/.exec(commandName ?? '')?.[1]];
      for (const name of names) variables.delete(name);
      continue;
    }
    const assignment = words.length === 1 ? /^([A-Za-z_]\w*)=(.*)$/s.exec(words[0]) : null;
    if (assignment) {
      if (!credited || /[$\x60]/.test(assignment[2])) variables.delete(assignment[1]);
      else variables.set(assignment[1], assignment[2]);
      continue;
    }
    if (!credited) continue;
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
    if (name === 'git diff' || name === 'git log' || name === 'git show') {
      const separator = operands.indexOf('--');
      if (separator >= 0) targets.push(...paths(operands.slice(separator + 1), workdir, true));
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
