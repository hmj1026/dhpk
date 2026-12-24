'use strict';

// Reads the `config_file` of each `[agents.<name>]` table in a Codex
// `config.toml`. No TOML parser: a line that is not clearly a plain string
// value is skipped. The project controls the file and its paths, so role files
// are only tested for existence and never opened.

const fs = require('node:fs');
const path = require('node:path');

const BASIC = '"((?:[^"\\\\]|\\\\.)*)"';
const LITERAL = "'([^']*)'";
const ROLE_TABLE_RE = new RegExp(
  `^\\s*\\[\\s*agents\\s*\\.\\s*(?:([A-Za-z0-9_-]+)|${BASIC}|${LITERAL})\\s*\\]\\s*(?:#.*)?$`,
);
const CONFIG_FILE_RE = new RegExp(`^\\s*config_file\\s*=\\s*(?:${BASIC}|${LITERAL})\\s*(?:#.*)?$`);
// A closing quote is optional, so an unterminated string is scanned only once.
const TOKEN_RE = /"""|'''|"(?:\\.|[^"\\])*"?|'[^']*'?|#.*/g;

// The index after the closing delimiter, or -1. A basic string can escape a quote.
function closingEnd(line, delimiter, at) {
  if (delimiter === "'''") {
    const end = line.indexOf(delimiter, at);
    return end < 0 ? -1 : end + delimiter.length;
  }
  const parts = /\\.|"""/g;
  parts.lastIndex = at;
  for (let match = parts.exec(line); match; match = parts.exec(line)) {
    if (match[0] === delimiter) return parts.lastIndex;
  }
  return -1;
}

// The multiline string delimiter that is still open after `line`, or null.
// A loop, not recursion: the project controls how many delimiters a line has.
function openStringAfter(line, open) {
  const tokens = new RegExp(TOKEN_RE);
  let current = open;
  let at = 0;
  while (at < line.length) {
    if (current) {
      at = closingEnd(line, current, at);
      if (at < 0) return current;
      current = null;
      continue;
    }
    tokens.lastIndex = at;
    const match = tokens.exec(line);
    if (!match) return null;
    if (match[0] === '"""' || match[0] === "'''") current = match[0];
    at = tokens.lastIndex;
  }
  return current;
}

// TOML basic-string escapes are read as JSON escapes; any other one is skipped.
function stringValue(basic, literal) {
  if (basic === undefined) return literal;
  try {
    return JSON.parse(`"${basic}"`);
  } catch {
    return null;
  }
}

function parseRoleConfigFiles(text) {
  const roles = [];
  let role = null;
  let open = null;
  for (const line of text.split(/\r?\n/)) {
    const insideString = open !== null;
    open = openStringAfter(line, open);
    if (insideString) continue;
    if (/^\s*\[/.test(line)) {
      const table = ROLE_TABLE_RE.exec(line);
      role = table ? (table[1] ?? stringValue(table[2], table[3])) : null;
      continue;
    }
    const entry = role === null ? null : CONFIG_FILE_RE.exec(line);
    const configFile = entry ? stringValue(entry[1], entry[2]) : null;
    if (configFile !== null) roles.push({ name: role, configFile });
  }
  return roles;
}

function readConfigText(configPath, maxBytes) {
  try {
    // The repository controls this path: do not read a device, a FIFO or a huge file.
    const stat = fs.statSync(configPath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(configPath, 'utf8');
  } catch {
    return null;
  }
}

// Only a definite "not there" counts; a path that cannot be tested does not.
function isMissing(filePath) {
  try {
    fs.statSync(filePath);
    return false;
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR';
  }
}

/** Roles of `configPath` whose `config_file` does not exist. */
function findMissingRoleFiles(configPath, { maxBytes }) {
  const text = readConfigText(configPath, maxBytes);
  if (text === null) return [];
  return parseRoleConfigFiles(text)
    // A home-relative value is left alone rather than guessed at.
    .filter(({ configFile }) => !configFile.startsWith('~'))
    .map(({ name, configFile }) => ({ name, rolePath: path.resolve(path.dirname(configPath), configFile) }))
    .filter(({ rolePath }) => isMissing(rolePath));
}

module.exports = { findMissingRoleFiles };
