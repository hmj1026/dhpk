#!/usr/bin/env node
'use strict';

// Fails when a module exports a name that no other production file names; a use
// inside the module does not count. Fails also when a shell script defines a
// function that no production file calls, its own file included. Tests do not
// count as users, because a test keeps dead code alive after its last caller is
// deleted.
// The test runner tests/run-all.js is a tool, so it counts.
// Known entries are in unused-exports-baseline.json, which only shrinks.
//
//   node scripts/ci/validate-unused-exports.js           check
//   node scripts/ci/validate-unused-exports.js --prune   drop fixed baseline entries
//
// Exception, on the export line and approved by a person:
//   name, // dhpk:unused-export-ok <reason> (approved by <person>, expires YYYY-MM-DD)
// or on the first line of the shell function, after "#".

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const BASELINE = 'scripts/ci/unused-exports-baseline.json';
const CODE_FILE = /\.(?:js|cjs|mjs|sh|py|ya?ml|json)$/;
const NOT_PRODUCTION = /^(?:tests\/(?!run-all\.js$)|(?:dist|docs|openspec|changelog\.d)\/|scripts\/ci\/unused-exports-baseline\.json$)/;
const EXPORTING_FILE = /^(?:scripts|benchmarks|skills)\/.*\.c?js$/;
const COMMENTS = /^[ \t]*\/\*[\s\S]*?\*\/|^[ \t]*\/\/.*$/gm;
const EXPORT_BLOCK = /module\.exports\s*=\s*\{([\s\S]*?)\};/;
const EXPORT_ASSIGNMENT = /^(?:module\.)?exports\.([\w$]+)\s*=\s*([\w$]+);(.*)$/gm;
const EXPORT_ENTRY = /^([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?$/;
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
const SHELL_FILE = /\.sh$/;
const SHELL_COMMENTS = /^[ \t]*#.*$/gm;
const SHELL_FUNCTION = /^[ \t]*(?:function[ \t]+)?([A-Za-z_]\w*)[ \t]*\(\)(.*)$/gm;
const EXCEPTION = /(?:\/\/|#) dhpk:unused-export-ok \S.* \(approved by [^,)]+, expires (\d{4}-\d{2}-\d{2})\)\s*$/;

function countNames(text) {
  const counts = new Map();
  for (const name of text.match(IDENTIFIER) || []) counts.set(name, (counts.get(name) || 0) + 1);
  return counts;
}

function hasException(line, today) {
  const date = EXCEPTION.exec(line)?.[1];
  return date !== undefined && !Number.isNaN(Date.parse(date)) && date >= today;
}

/** Export entries as { name, local, excepted }, and the source without the export list. */
function readExports(source, today) {
  const entries = [];
  const add = (text, line) => {
    const match = EXPORT_ENTRY.exec(text.trim());
    if (match) entries.push({ name: match[1], local: match[2] || match[1], excepted: hasException(line, today) });
  };
  const rest = source
    .replace(EXPORT_BLOCK, (_block, body) => {
      for (const line of body.split('\n')) {
        for (const text of line.replace(/\/\/.*$/, '').split(',')) add(text, line);
      }
      return '';
    })
    .replace(EXPORT_ASSIGNMENT, (line, name, local) => {
      add(`${name}: ${local}`, line);
      return '';
    });
  return { entries, rest };
}

/**
 * Shell functions that no production text names outside a definition.
 * @param {Map<string, string>} sources production file path to content @param {string} today
 */
function uncalledFunctions(sources, today) {
  const used = new Set();
  const defined = [];
  for (const [file, raw] of sources) {
    const isShell = SHELL_FILE.test(file);
    const source = raw.replace(isShell ? SHELL_COMMENTS : COMMENTS, '');
    const rest = !isShell ? source : source.replace(SHELL_FUNCTION, (line, name, body) => {
      if (!hasException(line, today)) defined.push({ file, name });
      return body;
    });
    for (const name of rest.match(IDENTIFIER) || []) used.add(name);
  }
  return defined.filter(({ name }) => !used.has(name));
}

/** @param {Map<string, string>} sources production file path to content */
function findUnusedExports(sources, today = new Date().toISOString().slice(0, 10)) {
  const users = new Map(); // name to the files that use it
  const candidates = [];
  for (const [file, raw] of sources) {
    const source = /\.[cm]?js$/.test(file) ? raw.replace(COMMENTS, '') : raw;
    const { entries, rest } = EXPORTING_FILE.test(file) ? readExports(source, today) : { entries: [], rest: source };
    const counts = countNames(rest);
    candidates.push(...entries.filter(({ excepted }) => !excepted).map(({ name }) => ({ file, name })));
    // One occurrence is the definition or the import of a name that is only passed on.
    const passedOn = new Set(entries.map(({ local }) => local).filter((local) => (counts.get(local) || 0) <= 1));
    for (const name of counts.keys()) {
      if (!passedOn.has(name)) users.set(name, (users.get(name) || new Set()).add(file));
    }
  }
  // A generated copy has the content of its source, so it is the same module.
  const usedElsewhere = ({ file, name }) => [...(users.get(name) || [])]
    .some((user) => sources.get(user) !== sources.get(file));
  const unused = candidates.filter((candidate) => !usedElsewhere(candidate));
  return [...new Set([...unused, ...uncalledFunctions(sources, today)].map(({ file, name }) => `${file} ${name}`))].sort();
}

function readSources(root) {
  const output = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  const files = output.split('\0').filter((file) => (
    (CODE_FILE.test(file) || file.startsWith('bin/')) && !NOT_PRODUCTION.test(file)
  ));
  const sources = new Map();
  for (const file of files) {
    const stat = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
    if (stat && stat.isFile()) sources.set(file, fs.readFileSync(path.join(root, file), 'utf8'));
  }
  return sources;
}

function compare(unused, baseline) {
  const known = new Set(baseline);
  const current = new Set(unused);
  return [
    ...unused.filter((entry) => !known.has(entry)).map((entry) => {
      const [file, name] = entry.split(' ');
      if (SHELL_FILE.test(file)) {
        return `${file}: shell function '${name}' has no production caller; call it from the script that needs it, or delete it with its tests`;
      }
      return `${file}: export '${name}' has no production user; if the module uses the name itself, remove it from the export list and keep the code; otherwise delete it with its tests, or test the behavior through the function that production code calls`;
    }),
    ...baseline.filter((entry) => !current.has(entry)).map((entry) => (
      `${BASELINE}: '${entry}' is fixed; run node scripts/ci/validate-unused-exports.js --prune`
    )),
  ];
}

function main(argv, root = path.resolve(__dirname, '..', '..')) {
  const baselinePath = path.join(root, BASELINE);
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const unused = findUnusedExports(readSources(root));
  if (!argv.includes('--prune')) return compare(unused, baseline);
  const kept = baseline.filter((entry) => unused.includes(entry));
  fs.writeFileSync(baselinePath, `${JSON.stringify(kept, null, 2)}\n`);
  return compare(unused, kept);
}

if (require.main === module) {
  const errors = main(process.argv.slice(2));
  for (const error of errors) console.error(`FAIL [validate-unused-exports]: ${error}`);
  if (errors.length) process.exitCode = 1;
  else console.log('PASS [validate-unused-exports]: no new export or shell function without a production user');
}

module.exports = { compare, findUnusedExports, main };
