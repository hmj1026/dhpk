#!/usr/bin/env node
'use strict';

// Filesystem adapter for the instruction-only Directory Plugin gate. Package
// rules live in publication-conformance so built and extracted trees share one
// implementation while this CLI keeps its result and diagnostic contracts.

const fs = require('node:fs');
const path = require('node:path');
const { checkDirectoryPluginReport } = require('../lib/publication-conformance');

const ROOT = path.join(__dirname, '..', '..');
const DEFAULT_DIR = path.join(ROOT, 'dist', 'claude-directory', 'package');

function readPackageFiles(packageDir) {
  const files = new Map();
  const symlinkErrors = [];
  const walk = (dir, rel = '') => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) symlinkErrors.push({ file: nextRel, rule: 'no-symlinks', message: 'Directory Plugin must not contain symlinks' });
      else if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.isFile()) files.set(nextRel, fs.readFileSync(full));
      else symlinkErrors.push({ file: nextRel, rule: 'allowed-file-type', message: 'Directory Plugin contains non-regular filesystem entry' });
    }
  };
  walk(packageDir);
  return { files, symlinkErrors };
}

function countByRule(warnings) {
  const counts = new Map();
  for (const warning of warnings) counts.set(warning.rule, (counts.get(warning.rule) || 0) + 1);
  return [...counts].map(([rule, count]) => `${rule}: ${count}`).join(', ');
}

function validateDirectoryPlugin(packageDir = DEFAULT_DIR, { root = ROOT, version, fullPluginDir } = {}) {
  const resolvedDir = path.resolve(packageDir);
  const resolvedFullDir = path.resolve(fullPluginDir || path.join(root, 'dist', 'claude-marketplace', 'package'));
  const expectedVersion = version !== undefined
    ? version
    : (() => {
      const pkgPath = path.join(root, 'package.json');
      return fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version : null;
    })();
  if (!fs.existsSync(resolvedDir)) {
    return {
      ok: false,
      errors: [{ file: path.relative(root, resolvedDir) || resolvedDir, rule: 'package-exists', message: `Directory Plugin directory does not exist: ${resolvedDir}` }],
      warnings: [],
      fileCount: 0,
    };
  }
  const { files, symlinkErrors } = readPackageFiles(resolvedDir);
  return checkDirectoryPluginReport(files, {
    version: expectedVersion,
    symlinkErrors,
    fullPluginHasFile: fs.existsSync(resolvedFullDir)
      ? (relative) => fs.existsSync(path.join(resolvedFullDir, relative))
      : undefined,
  });
}

function parseCliArgs(argv) {
  let dir = DEFAULT_DIR;
  let version;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dir') dir = argv[++index];
    else if (arg.startsWith('--dir=')) dir = arg.slice('--dir='.length);
    else if (arg === '--version') version = argv[++index];
    else if (arg.startsWith('--version=')) version = arg.slice('--version='.length);
    else if (arg === '--help' || arg === '-h') return { help: true };
    else return { error: `unknown argument '${arg}'` };
  }
  return { dir, version };
}

function main(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv);
  if (args.help) {
    console.log('usage: node scripts/ci/validate-directory-plugin.js [--dir <path>] [--version <semver>]');
    return 0;
  }
  if (args.error) {
    console.error(`FAIL [validate-directory-plugin]: ${args.error}`);
    return 2;
  }
  const result = validateDirectoryPlugin(args.dir, { version: args.version });
  for (const warning of result.warnings) console.warn(`WARN [validate-directory-plugin] ${warning.file} (${warning.rule}): ${warning.message}`);
  for (const error of result.errors) console.error(`FAIL [validate-directory-plugin] ${error.file} (${error.rule}): ${error.message}`);
  if (!result.ok) {
    console.error(`FAIL [validate-directory-plugin]: ${result.errors.length} error(s), ${result.warnings.length} warning(s)`);
    return 1;
  }
  console.log(`PASS [validate-directory-plugin]: ${result.fileCount}/${result.fileLimit} files verified, 0 errors, ${result.warnings.length} warning(s)${result.warnings.length ? ` (${countByRule(result.warnings)})` : ''}`);
  return 0;
}

if (require.main === module) process.exit(main());

module.exports = { DEFAULT_DIR, validateDirectoryPlugin, main };
