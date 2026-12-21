#!/usr/bin/env node
'use strict';

// Shared Markdown lint entrypoint for local `npm run validate` and hosted CI.
// Consumes the exact CLI version pinned in tools/markdown-lint/package.json,
// the rule settings in .markdownlint.json, and the glob contract in
// .markdownlint-cli2.jsonc so local and hosted validation cannot drift.
//
// Usage:
//   node scripts/ci/validate-markdown.js [--root <dir>] [--tooling-root <dir>] [glob ...]

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const TOOLING_PACKAGE_PATH = path.join('tools', 'markdown-lint', 'package.json');
const RULES_CONFIG_PATH = '.markdownlint.json';
const GLOBS_CONFIG_PATH = '.markdownlint-cli2.jsonc';
const INSTALL_COMMAND = 'npm ci --workspace=tools/typecheck --workspace=tools/markdown-lint --ignore-scripts';
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const HELP = `usage: node scripts/ci/validate-markdown.js [--root <dir>] [--tooling-root <dir>] [glob ...]

Run the pinned markdownlint-cli2 check using .markdownlint.json and .markdownlint-cli2.jsonc.

Options:
  --root <dir>          Repository or fixture root to lint (default: repo root)
  --tooling-root <dir>  Root containing tools/markdown-lint/package.json and node_modules (default: repo root)
  --help                Print this help and exit 0`;

function parseArgs(argv) {
  const args = { root: ROOT, toolingRoot: ROOT, globs: [], help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--root') {
      const value = argv[++index];
      if (!value) throw new Error('--root requires a directory path');
      args.root = path.resolve(value);
    } else if (arg === '--tooling-root') {
      const value = argv[++index];
      if (!value) throw new Error('--tooling-root requires a directory path');
      args.toolingRoot = path.resolve(value);
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown argument '${arg}'`);
    } else {
      args.globs.push(arg);
    }
  }
  return args;
}

function readJsonFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`missing ${label}: ${filePath}`);
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`invalid JSON in ${label} (${filePath}): ${error.message}`);
  }
}

function readPinnedVersion(toolingRoot = ROOT) {
  const pkgPath = path.join(toolingRoot, TOOLING_PACKAGE_PATH);
  const pkg = readJsonFile(pkgPath, TOOLING_PACKAGE_PATH);
  const version = pkg && pkg.devDependencies && pkg.devDependencies['markdownlint-cli2'];
  if (typeof version !== 'string' || !EXACT_VERSION_RE.test(version)) {
    throw new Error(`${TOOLING_PACKAGE_PATH} must pin an exact devDependencies['markdownlint-cli2'] version; found '${version || ''}'`);
  }
  return version;
}

function readGlobsConfig(root = ROOT) {
  const configPath = path.join(root, GLOBS_CONFIG_PATH);
  const config = readJsonFile(configPath, GLOBS_CONFIG_PATH);
  if (!config || !Array.isArray(config.globs) || config.globs.length === 0
    || !config.globs.every((entry) => typeof entry === 'string' && entry.trim().length > 0)) {
    throw new Error(`${GLOBS_CONFIG_PATH} must declare a non-empty globs array`);
  }
  return config;
}

function resolveMarkdownlintBin(toolingRoot = ROOT) {
  const packageDir = path.join(toolingRoot, 'node_modules', 'markdownlint-cli2');
  const pkgPath = path.join(packageDir, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  const pkg = readJsonFile(pkgPath, 'node_modules/markdownlint-cli2/package.json');
  const binRel = typeof pkg.bin === 'string'
    ? pkg.bin
    : pkg.bin && pkg.bin['markdownlint-cli2'];
  if (typeof binRel !== 'string' || binRel.trim().length === 0) {
    throw new Error('node_modules/markdownlint-cli2/package.json is missing bin.markdownlint-cli2');
  }
  const binPath = path.resolve(packageDir, binRel);
  if (!fs.existsSync(binPath)) return null;
  return {
    packageDir,
    version: typeof pkg.version === 'string' ? pkg.version : '',
    binPath,
  };
}

function checkMarkdownlintInstallation(toolingRoot = ROOT, expectedVersion = readPinnedVersion(toolingRoot)) {
  const installed = resolveMarkdownlintBin(toolingRoot);
  if (!installed) {
    return {
      status: 'FAIL',
      errors: [`markdownlint-cli2 ${expectedVersion} is not installed under node_modules/. Run: ${INSTALL_COMMAND}`],
      version: null,
      expectedVersion,
      installed: null,
    };
  }

  if (installed.version !== expectedVersion) {
    return {
      status: 'FAIL',
      errors: [
        `installed markdownlint-cli2 version is '${installed.version || 'unknown'}'; expected ${expectedVersion} (from ${TOOLING_PACKAGE_PATH}). Run: ${INSTALL_COMMAND}`,
      ],
      version: installed.version,
      expectedVersion,
      installed,
    };
  }

  return {
    status: 'PASS',
    errors: [],
    version: installed.version,
    expectedVersion,
    installed,
  };
}

function summarizeRun(stdout) {
  const linting = String(stdout || '').match(/^Linting:\s*(.+)$/m);
  const summary = String(stdout || '').match(/^Summary:\s*(.+)$/m);
  if (linting && summary) return `${linting[1].trim()}, ${summary[1].trim()}`;
  if (linting) return linting[1].trim();
  return '0 issues';
}

function main({ root = ROOT, toolingRoot = ROOT, globs = [] } = {}) {
  const rulesPath = path.join(root, RULES_CONFIG_PATH);
  if (!fs.existsSync(rulesPath)) {
    return {
      status: 'FAIL',
      errors: [`missing ${RULES_CONFIG_PATH} under ${root}`],
      version: null,
      expectedVersion: null,
      exitCode: 1,
      stdout: '',
      stderr: '',
    };
  }

  let expectedVersion;
  try {
    expectedVersion = readPinnedVersion(toolingRoot);
    if (globs.length === 0) readGlobsConfig(root);
  } catch (error) {
    return {
      status: 'FAIL',
      errors: [error.message],
      version: null,
      expectedVersion: expectedVersion || null,
      exitCode: 1,
      stdout: '',
      stderr: '',
    };
  }

  let installation;
  try {
    installation = checkMarkdownlintInstallation(toolingRoot, expectedVersion);
  } catch (error) {
    return {
      status: 'FAIL',
      errors: [error.message],
      version: null,
      expectedVersion,
      exitCode: 1,
      stdout: '',
      stderr: '',
    };
  }

  if (installation.status !== 'PASS') {
    return {
      status: 'FAIL',
      errors: installation.errors,
      version: installation.version,
      expectedVersion,
      exitCode: 1,
      stdout: '',
      stderr: '',
    };
  }

  const { installed } = installation;

  const result = spawnSync(process.execPath, [installed.binPath, ...globs], {
    cwd: root,
    encoding: 'utf8',
  });
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  if (result.error) {
    return {
      status: 'FAIL',
      errors: [`failed to invoke markdownlint-cli2: ${result.error.message}`],
      version: installed.version,
      expectedVersion,
      exitCode: 1,
      stdout,
      stderr,
    };
  }

  if (result.status !== 0) {
    const details = `${stderr}${stdout}`.trim() || `markdownlint-cli2 exited ${result.status}`;
    return {
      status: 'FAIL',
      errors: [details],
      version: installed.version,
      expectedVersion,
      exitCode: result.status ?? 1,
      stdout,
      stderr,
    };
  }

  return {
    status: 'PASS',
    errors: [],
    version: installed.version,
    expectedVersion,
    exitCode: 0,
    stdout,
    stderr,
    summary: summarizeRun(stdout),
  };
}

if (require.main === module) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log(HELP);
    } else {
      const result = main(args);
      if (result.status === 'PASS') {
        console.log(`PASS [markdown]: markdownlint-cli2 ${result.version} (${result.summary})`);
      } else {
        for (const error of result.errors) console.error(`validate-markdown: ${error}`);
        process.exitCode = result.exitCode || 1;
      }
    }
  } catch (error) {
    console.error(`validate-markdown: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  main,
  readPinnedVersion,
  checkMarkdownlintInstallation,
  readGlobsConfig,
  resolveMarkdownlintBin,
  TOOLING_PACKAGE_PATH,
  RULES_CONFIG_PATH,
  GLOBS_CONFIG_PATH,
  INSTALL_COMMAND,
};
