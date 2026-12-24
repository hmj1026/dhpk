'use strict';

// The static require() closure of a packaged runtime: the entries may use only
// relative modules and node: built-ins, so nothing is looked up on the disk it
// runs on.

const path = require('node:path');
const { builtinModules } = require('node:module');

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

function resolveRelative(fromId, spec, hasFile) {
  const base = path.posix.join(path.posix.dirname(fromId), spec);
  if (base !== '..' && !base.startsWith('../') && !path.posix.isAbsolute(base)) {
    const candidate = [base, `${base}.js`, `${base}.json`, `${base}/index.js`].find(hasFile);
    if (candidate) return candidate;
  }
  throw new Error(`package runtime: ${fromId} requires ${spec}, which does not resolve inside the package`);
}

// Ids (repo-relative POSIX paths) of every module the entries load, in path order.
function collectFileMapClosure(files, entries, { allowNonLiteral } = {}) {
  const modules = new Set();
  const visit = (id) => {
    if (modules.has(id)) return;
    const source = files.get(id).content.toString('utf8');
    modules.add(id);
    if (id.endsWith('.json')) return;
    const code = codeOnly(source);
    if (DYNAMIC_IMPORT.test(code)) throw new Error(`package runtime: ${id} uses dynamic import()`);
    const literal = new Set();
    for (const match of source.matchAll(STATIC_REQUIRE)) {
      // Only matches that survive in the comment/string-stripped text are calls.
      const offset = match.index;
      if (!/\brequire/.test(code.slice(offset, offset + 8))) continue;
      literal.add(offset);
      const spec = match[2];
      if (spec.startsWith('.')) {
        visit(resolveRelative(id, spec, (candidate) => files.has(candidate)));
      } else if (!BUILTINS.has(spec.replace(/^node:/, ''))) {
        throw new Error(`package runtime: ${id} requires ${spec}; only relative modules and node: built-ins may be shipped`);
      }
    }
    if (allowNonLiteral?.has(id)) return;
    for (const match of code.matchAll(ANY_REQUIRE)) {
      if (!literal.has(match.index)) throw new Error(`package runtime: ${id} has a require that is not a string literal (offset ${match.index})`);
    }
  };
  for (const entry of Array.isArray(entries) ? entries : [entries]) visit(entry);
  return [...modules].sort();
}

module.exports = {
  collectFileMapClosure,
  codeOnly,
};
