#!/usr/bin/env node
'use strict';

// Compare static ESLint legacy-global keys with ambient declarations without
// loading or evaluating either consumer-owned file.
const fs = require('node:fs');
const path = require('node:path');

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const AMBIENT_DECLARATION = /^[ \t]*declare[ \t]+(?:var|let|const|function|class)[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)(?=$|[^A-Za-z0-9_$])/gm;

function usage() {
  return 'usage: legacy-globals.js --eslint <file> --ambient <file>';
}

function unavailable(diagnostic) {
  return { status: 'UNAVAILABLE', diagnostic };
}

function parseArgs(argv) {
  const files = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') return { help: true };
    if (argument !== '--eslint' && argument !== '--ambient') {
      throw new Error(usage() + '\nunknown argument: ' + argument);
    }
    if (Object.prototype.hasOwnProperty.call(files, argument)) {
      throw new Error('duplicate argument: ' + argument);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(argument + ' requires a file');
    }
    files[argument] = value;
    index += 1;
  }
  for (const argument of ['--eslint', '--ambient']) {
    if (!Object.prototype.hasOwnProperty.call(files, argument)) {
      throw new Error('missing required argument ' + argument);
    }
  }
  return { help: false, eslint: files['--eslint'], ambient: files['--ambient'] };
}

function readRegularFile(argument, filePath) {
  const resolvedPath = path.resolve(process.cwd(), filePath);
  let stat;
  try {
    stat = fs.lstatSync(resolvedPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { diagnostic: argument + ' file does not exist: ' + filePath };
    }
    return { diagnostic: argument + ' file is unavailable: ' + error.message };
  }
  if (stat.isSymbolicLink()) {
    return { diagnostic: argument + ' file must not be a symlink: ' + filePath };
  }
  if (!stat.isFile()) {
    return { diagnostic: argument + ' path is not a regular file: ' + filePath };
  }
  try {
    return { contents: fs.readFileSync(resolvedPath, 'utf8') };
  } catch (error) {
    return { diagnostic: argument + ' file could not be read: ' + error.message };
  }
}

function isIdentifierStart(character) {
  return /[A-Za-z_$]/.test(character);
}

function isIdentifierPart(character) {
  return /[A-Za-z0-9_$]/.test(character);
}

function regexCanStartAfter(token) {
  if (!token) return true;
  if (token.kind === 'identifier') {
    return ['return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof',
      'in', 'of', 'yield', 'await', 'else', 'do'].includes(token.value);
  }
  if (token.kind === 'string' || token.kind === 'template' || token.kind === 'number') {
    return false;
  }
  return ['(', '[', '{', ':', ',', ';', '=', '!', '?', '&', '|', '+', '-', '*',
    '%', '^', '~', '<', '>', '=>'].includes(token.value);
}

function skipQuoted(source, start, quote) {
  let index = start + 1;
  while (index < source.length) {
    const character = source[index];
    if (character === '\\') {
      index += 2;
      continue;
    }
    if (character === quote) {
      return { end: index + 1, raw: source.slice(start + 1, index) };
    }
    if (character === '\n' || character === '\r') {
      return { error: 'unterminated string literal' };
    }
    index += 1;
  }
  return { error: 'unterminated string literal' };
}

function skipTemplate(source, start) {
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === '\\') {
      index += 2;
      continue;
    }
    if (source.charCodeAt(index) === 96) return { end: index + 1 };
    index += 1;
  }
  return { error: 'unterminated template literal' };
}

function skipRegularExpression(source, start) {
  let index = start + 1;
  let inCharacterClass = false;
  while (index < source.length) {
    const character = source[index];
    if (character === '\\') {
      index += 2;
      continue;
    }
    if (character === '\n' || character === '\r') return null;
    if (character === '[') inCharacterClass = true;
    else if (character === ']') inCharacterClass = false;
    else if (character === '/' && !inCharacterClass) {
      index += 1;
      while (index < source.length && isIdentifierPart(source[index])) index += 1;
      return { end: index };
    }
    index += 1;
  }
  return null;
}

function tokenize(source) {
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (character === '/' && source[index + 1] === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1;
      continue;
    }
    if (character === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      if (end === -1) return { error: 'unterminated block comment' };
      index = end + 2;
      continue;
    }
    if (character === '\'' || character === '"') {
      const quoted = skipQuoted(source, index, character);
      if (quoted.error) return { error: quoted.error };
      tokens.push({ kind: 'string', value: quoted.raw });
      index = quoted.end;
      continue;
    }
    if (source.charCodeAt(index) === 96) {
      const template = skipTemplate(source, index);
      if (template.error) return { error: template.error };
      tokens.push({ kind: 'template', value: 'template' });
      index = template.end;
      continue;
    }
    if (character === '/' && regexCanStartAfter(tokens[tokens.length - 1])) {
      const expression = skipRegularExpression(source, index);
      if (expression) {
        tokens.push({ kind: 'opaque', value: 'regular-expression' });
        index = expression.end;
        continue;
      }
    }
    if (isIdentifierStart(character)) {
      let end = index + 1;
      while (end < source.length && isIdentifierPart(source[end])) end += 1;
      tokens.push({ kind: 'identifier', value: source.slice(index, end) });
      index = end;
      continue;
    }
    if (/[0-9]/.test(character)) {
      let end = index + 1;
      while (end < source.length && /[A-Za-z0-9_.]/.test(source[end])) end += 1;
      tokens.push({ kind: 'number', value: source.slice(index, end) });
      index = end;
      continue;
    }
    if (source.slice(index, index + 3) === '...') {
      tokens.push({ kind: 'punctuator', value: '...' });
      index += 3;
      continue;
    }
    if (source.slice(index, index + 2) === '=>') {
      tokens.push({ kind: 'punctuator', value: '=>' });
      index += 2;
      continue;
    }
    tokens.push({ kind: 'punctuator', value: character });
    index += 1;
  }
  return { tokens };
}

function findObjectEnd(tokens, start) {
  const stack = [];
  const matching = { '{': '}', '[': ']', '(': ')' };
  for (let index = start; index < tokens.length; index += 1) {
    const value = tokens[index].value;
    if (Object.prototype.hasOwnProperty.call(matching, value)) {
      stack.push(matching[value]);
      continue;
    }
    if (value === '}' || value === ']' || value === ')') {
      if (stack.pop() !== value) return -1;
      if (stack.length === 0) return index;
    }
  }
  return -1;
}

function objectProperties(tokens, start, end) {
  const properties = [];
  let segment = [];
  const stack = [];
  const matching = { '{': '}', '[': ']', '(': ')' };
  for (let index = start + 1; index < end; index += 1) {
    const value = tokens[index].value;
    if (stack.length === 0 && value === ',') {
      properties.push(segment);
      segment = [];
      continue;
    }
    segment.push(tokens[index]);
    if (Object.prototype.hasOwnProperty.call(matching, value)) stack.push(matching[value]);
    else if (value === '}' || value === ']' || value === ')') {
      if (stack.pop() !== value) return { error: 'malformed object literal' };
    }
  }
  if (segment.length > 0) properties.push(segment);
  const names = new Set();
  for (const property of properties) {
    if (property.length === 0 || property[0].value === '...') continue;
    if (property[0].value === '[') {
      return { error: 'computed keys in the LegacyGlobals object are unsupported' };
    }
    let key = property[0];
    if ((key.value === 'get' || key.value === 'set')
      && property[1]
      && (property[1].kind === 'identifier' || property[1].kind === 'string')
      && property[2]
      && property[2].value === '(') {
      key = property[1];
    }
    let name = key.kind === 'identifier' ? key.value : '';
    if (key.kind === 'string') {
      name = decodeStringKey(key.value);
      if (name === null) return { error: 'quoted LegacyGlobals keys use an unsupported escape' };
    }
    if (IDENTIFIER.test(name)) names.add(name);
  }
  return { names: Array.from(names).sort(compareNames) };
}

function decodeStringKey(raw) {
  let decoded = '';
  for (let index = 0; index < raw.length; index += 1) {
    if (raw[index] !== '\\') {
      decoded += raw[index];
      continue;
    }
    index += 1;
    if (index >= raw.length) return null;
    const escape = raw[index];
    const simple = {
      "'": "'",
      '"': '"',
      '\\': '\\',
      '/': '/',
      b: '\b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
      v: '\v',
      '0': '\0',
    };
    if (Object.prototype.hasOwnProperty.call(simple, escape)) {
      decoded += simple[escape];
      continue;
    }
    if (escape === '\n') continue;
    if (escape === '\r') {
      if (raw[index + 1] === '\n') index += 1;
      continue;
    }
    if (escape === 'x') {
      const value = raw.slice(index + 1, index + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(value)) return null;
      decoded += String.fromCharCode(parseInt(value, 16));
      index += 2;
      continue;
    }
    if (escape === 'u') {
      if (raw[index + 1] === '{') {
        const close = raw.indexOf('}', index + 2);
        if (close === -1) return null;
        const value = raw.slice(index + 2, close);
        if (!/^[0-9A-Fa-f]{1,6}$/.test(value)) return null;
        const codePoint = parseInt(value, 16);
        if (codePoint > 0x10ffff) return null;
        decoded += String.fromCodePoint(codePoint);
        index = close;
        continue;
      }
      const value = raw.slice(index + 1, index + 5);
      if (!/^[0-9A-Fa-f]{4}$/.test(value)) return null;
      decoded += String.fromCharCode(parseInt(value, 16));
      index += 4;
      continue;
    }
    return null;
  }
  return decoded;
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function eslintNames(contents) {
  const scanned = tokenize(contents);
  if (scanned.error) return { error: 'could not scan ESLint file: ' + scanned.error };
  const tokens = scanned.tokens;
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].kind !== 'identifier' || tokens[index].value !== 'const') continue;
    const previous = tokens[index - 1];
    if (previous && (previous.value === '.' || previous.value === '?.')) continue;
    const name = tokens[index + 1];
    if (!name || name.kind !== 'identifier' || !name.value.endsWith('LegacyGlobals')) continue;
    if (!tokens[index + 2] || tokens[index + 2].value !== '=') {
      return { error: 'constant ' + name.value + ' is not assigned an object literal' };
    }
    const opening = index + 3;
    if (!tokens[opening] || tokens[opening].value !== '{') {
      return { error: 'constant ' + name.value + ' must be assigned an object literal' };
    }
    const closing = findObjectEnd(tokens, opening);
    if (closing === -1) return { error: 'constant ' + name.value + ' has an unterminated object literal' };
    return objectProperties(tokens, opening, closing);
  }
  return { error: 'ESLint file has no *LegacyGlobals constant' };
}

function ambientNames(contents) {
  const names = new Set();
  AMBIENT_DECLARATION.lastIndex = 0;
  let match;
  while ((match = AMBIENT_DECLARATION.exec(contents)) !== null) names.add(match[1]);
  return Array.from(names).sort(compareNames);
}

function compareNamesInLists(eslint, ambient) {
  const ambientSet = new Set(ambient);
  const eslintSet = new Set(eslint);
  return {
    eslint_only: eslint.filter((name) => !ambientSet.has(name)),
    ambient_only: ambient.filter((name) => !eslintSet.has(name)),
  };
}

function compareFiles(eslintContents, ambientContents) {
  const eslint = eslintNames(eslintContents);
  if (eslint.error) return unavailable(eslint.error);
  const ambient = ambientNames(ambientContents);
  const differences = compareNamesInLists(eslint.names, ambient);
  const status = differences.eslint_only.length === 0 && differences.ambient_only.length === 0
    ? 'PASS'
    : 'DRIFT';
  return {
    status,
    eslint_only: differences.eslint_only,
    ambient_only: differences.ambient_only,
    counts: {
      eslint: eslint.names.length,
      ambient: ambient.length,
      eslint_only: differences.eslint_only.length,
      ambient_only: differences.ambient_only.length,
    },
  };
}

function printReport(report) {
  process.stdout.write(JSON.stringify(report) + '\n');
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    printReport(unavailable(error.message));
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write(usage() + '\n');
    return;
  }

  const eslintFile = readRegularFile('--eslint', args.eslint);
  if (eslintFile.diagnostic) {
    printReport(unavailable(eslintFile.diagnostic));
    process.exitCode = 2;
    return;
  }
  const ambientFile = readRegularFile('--ambient', args.ambient);
  if (ambientFile.diagnostic) {
    printReport(unavailable(ambientFile.diagnostic));
    process.exitCode = 2;
    return;
  }
  const report = compareFiles(eslintFile.contents, ambientFile.contents);
  printReport(report);
  process.exitCode = report.status === 'PASS' ? 0 : report.status === 'DRIFT' ? 1 : 2;
}

main();
