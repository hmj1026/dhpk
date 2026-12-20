'use strict';

// Names the JS installer modules a packaged harness-setup Skill ships.
//
// A packaged Skill copy has no scripts/lib/ beside it, yet the Codex and Cursor
// project installer is a JS program of some twenty modules. The Skill carries
// those modules as readable source files at the same scripts/lib/ paths (see
// scripts/lib/marketplace-skill-content.js), not as one generated bundle. This
// module finds them: the static require() closure of the installer entry, which
// may use only relative modules and node: built-ins so nothing is looked up on
// the disk it runs on. Every module stays under MAX_MODULE_BYTES.

const fs = require('node:fs');
const path = require('node:path');
const { builtinModules } = require('node:module');

const REPO_ROOT = path.join(__dirname, '..', '..');
const ENTRY = 'scripts/lib/install-adapters/codex-cli.js';
const MAX_MODULE_BYTES = 256 * 1024;

const MODULE_LIMITS_KIB = Object.freeze({
  'scripts/lib/host-observation.js': 45,
  'scripts/lib/install-adapters/codex.js': 160,
  'scripts/lib/shared-projection-bindings.js': 60,
});

// Installer-closure modules permitted to require child_process / node:child_process.
const ALLOWED_CHILD_PROCESS_IMPORTERS = Object.freeze([
  'scripts/lib/bounded-child-process.js',
  'scripts/lib/host-cli-probe.js',
  'scripts/lib/host-observation.js',
  'scripts/lib/install-adapters/codex.js',
  'scripts/lib/install-adapters/python-compat.js',
]);

const BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, '')));
const STATIC_REQUIRE = /\brequire\(\s*(['"])([^'"\n]+)\1\s*\)/g;
const ANY_REQUIRE = /\brequire\s*(?:\.\s*resolve\s*)?\(/g;
const DYNAMIC_IMPORT = /(?<![.\w$])import\s*\(/;

// Replaces comments and string/template bodies by spaces so the scans below
// look at code only. Regex literals are not special-cased: the closure holds
// none that confuse a `require(` scan, and a false hit fails loudly.
function codeOnly(source) {
  let out = '';
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') { out += ' '; index += 1; }
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(index, stop).replace(/[^\n]/g, ' ');
      index = stop;
    } else if (char === '\'' || char === '"') {
      let j = index + 1;
      while (j < source.length && source[j] !== char && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
      out += source[index] + ' '.repeat(Math.max(0, j - index - 1)) + (source[j] === char ? char : '');
      index = j + 1;
    } else if (char === '`') {
      let j = index + 1;
      while (j < source.length && source[j] !== '`') j += source[j] === '\\' ? 2 : 1;
      out += source.slice(index, j + 1).replace(/[^\n]/g, ' ');
      index = j + 1;
    } else {
      out += char;
      index += 1;
    }
  }
  return out;
}

function resolveRelative(fromId, spec, { hasFile, label, location }) {
  const base = path.posix.join(path.posix.dirname(fromId), spec);
  if (base !== '..' && !base.startsWith('../') && !path.posix.isAbsolute(base)) {
    const candidate = [base, `${base}.js`, `${base}.json`, `${base}/index.js`].find(hasFile);
    if (candidate) return candidate;
  }
  throw new Error(`${label}: ${fromId} requires ${spec}, which does not resolve inside the ${location}`);
}

// The module closure of all entries: id (repo-relative POSIX path) -> source and
// the specifier -> id map of its relative requires.
function collectCommonJsClosure(entries, sourceTree) {
  const { readSource, label, limitsKiB = {} } = sourceTree;
  const modules = new Map();
  const visit = (id) => {
    if (modules.has(id)) return;
    const source = readSource(id);
    const limit = limitsKiB[id];
    if (limit && Buffer.byteLength(source) >= limit * 1024) {
      throw new Error(`${label}: ${id} must be smaller than ${limit} KiB`);
    }
    const entryRecord = { id, source, deps: {} };
    modules.set(id, entryRecord);
    if (id.endsWith('.json')) return;
    const code = codeOnly(source);
    if (DYNAMIC_IMPORT.test(code)) throw new Error(`${label}: ${id} uses dynamic import()`);
    const literal = new Set();
    for (const match of source.matchAll(STATIC_REQUIRE)) {
      // Only matches that survive in the comment/string-stripped text are calls.
      const offset = match.index;
      if (!/\brequire/.test(code.slice(offset, offset + 8))) continue;
      literal.add(offset);
      const spec = match[2];
      if (spec.startsWith('.')) {
        const dependency = resolveRelative(id, spec, sourceTree);
        entryRecord.deps[spec] = dependency;
        visit(dependency);
      } else if (!BUILTINS.has(spec.replace(/^node:/, ''))) {
        throw new Error(`${label}: ${id} requires ${spec}; only relative modules and node: built-ins may be shipped`);
      }
    }
    if (sourceTree.allowNonLiteral?.has(id)) return;
    for (const match of code.matchAll(ANY_REQUIRE)) {
      if (!literal.has(match.index)) throw new Error(`${label}: ${id} has a require that is not a string literal (offset ${match.index})`);
    }
  };
  for (const entry of entries) visit(entry);
  return [...modules.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function collectClosure(root, entry) {
  return collectCommonJsClosure([entry], {
    label: 'installer modules',
    location: 'repository',
    limitsKiB: MODULE_LIMITS_KIB,
    hasFile(id) {
      const candidate = path.join(root, id);
      return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
    },
    readSource: (id) => fs.readFileSync(path.join(root, id), 'utf8'),
  });
}

function collectFileMapClosure(files, entries, { allowNonLiteral } = {}) {
  return collectCommonJsClosure(Array.isArray(entries) ? entries : [entries], {
    allowNonLiteral,
    label: 'package runtime',
    location: 'package',
    hasFile: (id) => files.has(id),
    readSource: (id) => files.get(id).content.toString('utf8'),
  }).map(({ id }) => id);
}

function importsChildProcess(source) {
  const code = codeOnly(source);
  for (const match of source.matchAll(STATIC_REQUIRE)) {
    const offset = match.index;
    if (!/\brequire/.test(code.slice(offset, offset + 8))) continue;
    if (match[2] === 'child_process' || match[2] === 'node:child_process') return true;
  }
  return false;
}

// Ids (repo-relative POSIX paths) of every module the installer entry loads.
function installerModuleIds({ root = REPO_ROOT, entry = ENTRY } = {}) {
  return collectClosure(root, entry).map((record) => record.id);
}

module.exports = {
  ENTRY,
  REPO_ROOT,
  MAX_MODULE_BYTES,
  ALLOWED_CHILD_PROCESS_IMPORTERS,
  collectClosure,
  collectFileMapClosure,
  installerModuleIds,
  importsChildProcess,
  codeOnly,
};
