#!/usr/bin/env node
'use strict';

// Check the committed Claude directory packages (Core, Stacks and Lite).  This
// is a package gate, not a consumer proof: the latter remains
// NOT_RUN/UNAVAILABLE unless a real client is explicitly invoked.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { assertCleanSourceCheckout } = require('../lib/platform-provenance');
const { readSourceVersion } = require('../lib/host-manifests');
const { readTree } = require('../lib/file-tree');
const { resolveStacksSharedHookPythonLibs } = require('./gen-claude-marketplace-package');
const { checkDirectoryPlugin, runClaudeValidate } = require('../lib/publication-conformance');
const { DIRECTORY_FILE_LIMIT, fileBudgetHeadroomWarning } = require('../lib/directory-plugin-conformance');
const { validateDirectoryPlugin } = require('./validate-directory-plugin');

const ROOT = path.join(__dirname, '..', '..');
const SURFACES = Object.freeze(['directory-plugin']);

function resolveSurfaceSelection(requested = null) {
  const values = requested === null || requested.length === 0 ? SURFACES : requested;
  const unique = [...new Set(values)];
  const unknown = unique.filter((surface) => !SURFACES.includes(surface));
  if (unknown.length > 0) return { ok: false, error: `unknown package surface '${unknown[0]}'` };
  return { ok: true, requested: unique, resolved: [...unique] };
}

function parseArgs(argv) {
  const selected = [];
  let root = ROOT;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--surface' || arg === '--surfaces') {
      const value = argv[++index];
      if (!value) return { ok: false, status: 2, error: `${arg} requires a value` };
      selected.push(...value.split(',').map((surface) => surface.trim()).filter(Boolean));
    } else if (arg.startsWith('--surface=') || arg.startsWith('--surfaces=')) {
      selected.push(...arg.slice(arg.indexOf('=') + 1).split(',').map((surface) => surface.trim()).filter(Boolean));
    } else if (arg === '--repo-root') {
      root = argv[++index];
      if (!root) return { ok: false, status: 2, error: '--repo-root requires a value' };
    } else if (arg.startsWith('--repo-root=')) {
      root = arg.slice('--repo-root='.length);
      if (!root) return { ok: false, status: 2, error: '--repo-root requires a value' };
    } else {
      return { ok: false, status: 2, error: `unknown argument '${arg}'` };
    }
  }
  const selection = resolveSurfaceSelection(selected.length > 0 ? selected : null);
  if (!selection.ok) return { ok: false, status: 2, error: selection.error };
  return { ok: true, root: path.resolve(root), explicit: selected.length > 0, ...selection };
}

// A committed package directory: path -> bytes for its regular files.
const readDirectoryTree = (dir) => readTree(dir, (relative, entry) => entry.isFile());

// Directory Plugin: read the committed Core, Stacks, and Lite Claude packages,
// run the conformance rules, then let the Claude CLI validate it with the
// directory profile.  The reported file count is the core package's.
const DIRECTORY_PACKAGES = Object.freeze([
  { label: 'Directory Plugin', name: 'package' },
  { label: 'dhpk-stacks', name: 'stacks-package' },
]);

const STACKS_COMMAND_GATE_PACKAGES = Object.freeze([
  path.join('dist', 'stacks'),
  path.join('dist', 'claude-marketplace', 'stacks-package'),
]);

function verifyStacksCommandGatePackages({ root }) {
  let helperModules;
  try {
    helperModules = resolveStacksSharedHookPythonLibs(root);
  } catch (error) {
    return [`Stacks command-gate source dependency closure failed: ${error.message}`];
  }

  const errors = [];
  for (const relativePackage of STACKS_COMMAND_GATE_PACKAGES) {
    const packageRoot = path.join(root, relativePackage);
    if (!fs.existsSync(packageRoot)) {
      errors.push(`Stacks command-gate package is missing: ${packageRoot}`);
      continue;
    }

    const libraryDirectory = path.join(packageRoot, 'scripts', 'hooks', '_lib');
    const entrypoint = path.join(libraryDirectory, 'command_gate.py');
    if (!fs.existsSync(entrypoint)) {
      errors.push(`${packageRoot}: missing command-gate Python entrypoint scripts/hooks/_lib/command_gate.py`);
      continue;
    }
    const missingModules = helperModules
      .filter((module) => !fs.existsSync(path.join(libraryDirectory, module)))
      .map((module) => `${packageRoot}: missing required command-gate Python helper module scripts/hooks/_lib/${module}`);
    if (missingModules.length > 0) {
      errors.push(...missingModules);
      continue;
    }

    const smoke = spawnSync('python3', [
      '-I', '-S', '-B', entrypoint,
      '--mode', 'has-commit', '--command-env', 'DHPK_GATE_CMD',
    ], {
      encoding: 'utf8',
      timeout: 10000,
      env: { PATH: process.env.PATH || '', DHPK_GATE_CMD: 'echo dhpk-stacks-package-smoke' },
    });
    if (smoke.error) {
      errors.push(`${packageRoot}: isolated command-gate smoke could not start: ${smoke.error.message}`);
    } else if (smoke.status !== 0) {
      const detail = (smoke.stderr || smoke.stdout || '').trim();
      errors.push(`${packageRoot}: isolated command-gate smoke exited with status ${smoke.status}${detail ? `: ${detail}` : ''}`);
    } else if (smoke.stderr.trim()) {
      errors.push(`${packageRoot}: isolated command-gate smoke wrote stderr: ${smoke.stderr.trim()}`);
    } else if (smoke.stdout !== '') {
      errors.push(`${packageRoot}: isolated command-gate smoke wrote unexpected stdout: ${smoke.stdout.trim()}`);
    }
  }
  return errors;
}

function verifyDirectoryPlugin({ root }) {
  const errors = [];
  let coreCount = 0;
  for (const { label, name } of DIRECTORY_PACKAGES) {
    const directory = path.join(root, 'dist', 'claude-marketplace', name);
    if (!fs.existsSync(directory)) {
      errors.push(`${label} is missing: ${directory}`);
      continue;
    }
    const files = readDirectoryTree(directory);
    if (name === 'package') coreCount = files.size;
    const found = [...checkDirectoryPlugin(files, { version: readSourceVersion(root) }), ...runClaudeValidate(directory)];
    errors.push(...found.map((error) => (label === 'Directory Plugin' ? error : `${label}: ${error}`)));
  }
  errors.push(...verifyStacksCommandGatePackages({ root }));
  const directoryPluginDir = path.join(root, 'dist', 'claude-directory', 'package');
  if (!fs.existsSync(directoryPluginDir)) {
    errors.push(`dhpk-lite is missing: ${directoryPluginDir}`);
  } else {
    const gate = validateDirectoryPlugin(directoryPluginDir, { root, version: readSourceVersion(root) });
    for (const err of gate.errors) errors.push(`dhpk-lite: ${err.file} (${err.rule}): ${err.message}`);
    for (const error of runClaudeValidate(directoryPluginDir)) errors.push(`dhpk-lite: ${error}`);
  }
  return publicPluginResult(errors, coreCount, coreFileBudgetWarnings(coreCount));
}

// Warnings for the core package file budget; they never affect the verdict.
function coreFileBudgetWarnings(fileCount) {
  const warning = fileBudgetHeadroomWarning(fileCount);
  return warning ? [warning] : [];
}

function publicPluginResult(errors, fileCount = 0, warnings = []) {
  return {
    structural: errors.length === 0 ? 'PASS' : 'FAIL',
    conformance: errors.length === 0 ? 'PASS' : 'FAIL',
    fileCount,
    fileLimit: DIRECTORY_FILE_LIMIT,
    warnings,
    selectedSkillIds: [],
    errors,
  };
}

function cleanCheckoutReport(root) {
  try {
    assertCleanSourceCheckout(root);
    return null;
  } catch (error) {
    return { verdict: 'FAIL', surfaces: {}, errors: [error.message] };
  }
}

// Directory Plugin is the only surface, so every accepted selection checks it.
function verificationReport(parsed) {
  try {
    const directory = verifyDirectoryPlugin({ root: parsed.root });
    return {
      verdict: directory.errors.length === 0 ? 'PASS' : 'FAIL',
      surfaces: { 'directory-plugin': directory },
      ...(parsed.explicit ? { selection: { requested: parsed.requested, resolved: parsed.resolved } } : {}),
      errors: [...directory.errors],
    };
  } catch (error) {
    return { verdict: 'FAIL', surfaces: {}, errors: [error.message] };
  }
}

function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    console.error(`verify-platform-packages: ${parsed.error}`);
    process.exit(parsed.status);
  }
  const report = cleanCheckoutReport(parsed.root) || verificationReport(parsed);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.verdict === 'PASS' ? 0 : 1);
}

if (require.main === module) main();

module.exports = {
  parseArgs,
  resolveSurfaceSelection,
  cleanCheckoutReport,
  verifyDirectoryPlugin,
  coreFileBudgetWarnings,
  verifyStacksCommandGatePackages,
};
