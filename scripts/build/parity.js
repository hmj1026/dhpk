#!/usr/bin/env node
'use strict';

// Parity report between what the old packages carried and what the portable core
// build (dist/plugin, dist/stacks) carries (spec: portable-core-package).
//
//   npm run build:parity
//
// Compares skill ids, agent names, hook event->script bindings, and stack
// membership. Exit 1 when anything the old packages carried is missing from the
// new ones; additions are reported and allowed. Takes the committed old packages
// through git ls-files; --old-package, --public-plugin, --old-stacks,
// --new-plugin and --new-stacks substitute a directory for fixtures.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { KNOWN_GAPS } = require('./cursor-extension');

const ROOT = path.join(__dirname, '..', '..');
const CLAUDE_EXTENSION = 'com.anthropic.claude-code/';

const DEFAULT_SOURCES = Object.freeze({
  oldPackage: { tracked: 'dist/claude-marketplace/package' },
  publicPlugin: { tracked: 'plugins/dhpk' },
  oldStacks: { tracked: 'dist/claude-marketplace/stacks-package' },
  newPlugin: { directory: 'dist/plugin' },
  newStacks: { directory: 'dist/stacks' },
});
const OPTION_KEYS = Object.freeze({
  '--old-package': 'oldPackage',
  '--public-plugin': 'publicPlugin',
  '--old-stacks': 'oldStacks',
  '--new-plugin': 'newPlugin',
  '--new-stacks': 'newStacks',
});

// Map<relPath, Buffer> of the regular files below a directory.
function readDirectory(directory) {
  const files = new Map();
  const walk = (current, relative) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        // Hooks cache Python bytecode in the package (ADR 0047); it is not content.
        if (entry.name !== '__pycache__') walk(path.join(current, entry.name), child);
      } else if (entry.isFile() && !/\.py[co]$/.test(entry.name)) files.set(child, fs.readFileSync(path.join(current, entry.name)));
    }
  };
  walk(directory, '');
  return files;
}

// Map<relPath, Buffer> of the committed files below prefix, read from the work tree.
function readTracked(root, prefix) {
  const listing = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', prefix], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const files = new Map();
  for (const tracked of listing.split('\0').filter(Boolean)) {
    const absolute = path.join(root, tracked);
    if (fs.existsSync(absolute)) files.set(tracked.slice(prefix.length + 1), fs.readFileSync(absolute));
  }
  return files;
}

const sorted = (values) => [...new Set(values)].sort();

function skillIds(files) {
  return sorted([...files.keys()].filter((relative) => /^skills\/[^/]+\/SKILL\.md$/.test(relative)).map((relative) => relative.split('/')[1]));
}

function agentFileNames(files, directory) {
  return sorted([...files.keys()]
    .filter((relative) => relative.startsWith(directory) && relative.slice(directory.length).split('/').length === 1)
    .map((relative) => relative.slice(directory.length))
    .filter((name) => name.endsWith('.md') && name !== 'INDEX.md')
    .map((name) => name.slice(0, -3)));
}

function moduleNames(files) {
  return sorted([...files.keys()].filter((relative) => relative.startsWith('modules/') && relative.split('/').length > 2).map((relative) => relative.split('/')[1]));
}

function readJson(files, relative) {
  const content = files.get(relative);
  if (!content) return null;
  try { return JSON.parse(content.toString('utf8')); } catch { return null; }
}

function manifestAgents(files) {
  const manifest = readJson(files, '.claude-plugin/plugin.json');
  const declared = manifest && Array.isArray(manifest.agents) ? manifest.agents : [];
  return sorted(declared.map((entry) => path.posix.basename(String(entry)).replace(/\.md$/, '')));
}

// "<event> <matcher> <command> <args...>" with the extension directory prefix removed.
function hookBindings(files, relative) {
  const document = readJson(files, relative);
  const bindings = [];
  for (const [event, groups] of Object.entries((document && document.hooks) || {})) {
    for (const group of groups) {
      for (const hook of group.hooks || []) {
        const line = [event, group.matcher || '', hook.command || '', ...(hook.args || [])].join(' ');
        bindings.push(line.split(CLAUDE_EXTENSION).join(''));
      }
    }
  }
  return sorted(bindings);
}

function category(name, before, after) {
  const had = new Set(before);
  const has = new Set(after);
  return {
    name,
    empty: before.length === 0,
    missing: sorted(before.filter((item) => !has.has(item))),
    added: sorted(after.filter((item) => !had.has(item))),
  };
}

function compareParity({ oldPackage, publicPlugin, oldStacks, newPlugin, newStacks }) {
  const categories = [
    category('skills (claude package)', skillIds(oldPackage), skillIds(newPlugin)),
    category('skills (public plugin)', skillIds(publicPlugin), skillIds(newPlugin)),
    category('agents', agentFileNames(oldPackage, 'agents/'), agentFileNames(newPlugin, `${CLAUDE_EXTENSION}agents/`)),
    category('hooks', hookBindings(oldPackage, 'hooks/hooks.json'), hookBindings(newPlugin, `${CLAUDE_EXTENSION}hooks.json`)),
    category('stack skills', skillIds(oldStacks), skillIds(newStacks)),
    category('stack modules', moduleNames(oldStacks), moduleNames(newStacks)),
    category('stack agents', manifestAgents(oldStacks), manifestAgents(newStacks)),
    category('stack hooks', hookBindings(oldStacks, 'hooks/hooks.json'), hookBindings(newStacks, 'hooks/hooks.json')),
  ];
  // An empty "before" set means the old package was unreadable or missing, which
  // would make every comparison pass vacuously.
  const unreadable = categories.filter((entry) => entry.empty).map((entry) => entry.name);
  const ok = unreadable.length === 0 && categories.every((entry) => entry.missing.length === 0);
  return { ok, categories, unreadable, knownGaps: [...KNOWN_GAPS] };
}

function formatReport(result) {
  const lines = [];
  for (const entry of result.categories) {
    lines.push(`${entry.name}: ${entry.missing.length} missing, ${entry.added.length} added`);
    if (entry.empty) lines.push('  unreadable: the old package carried nothing here (missing or unreadable), so parity cannot be shown');
    for (const item of entry.missing) lines.push(`  missing: ${item}`);
    for (const item of entry.added) lines.push(`  added: ${item}`);
  }
  lines.push(`cursor known gaps (${result.knownGaps.length}):`);
  for (const gap of result.knownGaps) lines.push(`  ${gap}`);
  if (result.unreadable.length > 0) lines.push(`FAIL [parity]: no old content was read for: ${result.unreadable.join(', ')}`);
  else lines.push(result.ok ? 'PASS [parity]: nothing the old packages carried is missing' : 'FAIL [parity]: the new packages miss content the old ones carried');
  return lines.join('\n');
}

function parseArguments(argv) {
  const sources = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = OPTION_KEYS[argv[index]];
    if (!key || argv[index + 1] === undefined) return { error: `unknown or incomplete argument '${argv[index]}'` };
    sources[key] = { directory: path.resolve(argv[index + 1]) };
  }
  return { sources };
}

function loadSource(source) {
  return source.tracked ? readTracked(ROOT, source.tracked) : readDirectory(path.resolve(ROOT, source.directory));
}

function main(argv = process.argv.slice(2), io = console) {
  const parsed = parseArguments(argv);
  if (parsed.error) {
    io.error(`FAIL [parity]: ${parsed.error}\nusage: node scripts/build/parity.js [${Object.keys(OPTION_KEYS).join(' DIR] [')} DIR]`);
    return 2;
  }
  try {
    const inputs = {};
    for (const [key, fallback] of Object.entries(DEFAULT_SOURCES)) inputs[key] = loadSource(parsed.sources[key] || fallback);
    const result = compareParity(inputs);
    io.log(formatReport(result));
    return result.ok ? 0 : 1;
  } catch (error) {
    io.error(`FAIL [parity]: ${error.message}`);
    return 1;
  }
}

if (require.main === module) process.exit(main());

module.exports = { compareParity, formatReport, main, readDirectory, readTracked };
