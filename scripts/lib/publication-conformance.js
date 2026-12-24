'use strict';

// Publication conformance rules for a built Published Package.  Pure: takes the
// package as a Map of relative path to Buffer so the same rules run on a
// compiled tree, an extracted ZIP, or a directory read.  Later tickets add rules.

const { checkDirectoryPluginReport, DIRECTORY_FILE_LIMIT, FILE_BUDGET_REMEDY } = require('./directory-plugin-conformance');
const { RUNTIME_EXCEPTIONS } = require('./directory-plugin-runtime');

const CLAUDE_VALIDATE_TIMEOUT_MS = 120000;

// Parsed JSON of a package file, or null when it is absent or invalid (the
// invalid case adds an error, prefixed with `label` when one is given).
function readJsonFile(files, file, errors, label = '') {
  if (!files.has(file)) return null;
  try {
    return JSON.parse(files.get(file).toString('utf8'));
  } catch {
    errors.push(`${label ? `${label} ` : ''}${file} is not valid JSON`);
    return null;
  }
}

const DIRECTORY_MANIFEST = '.claude-plugin/plugin.json';
const DIRECTORY_MIN_README_WORDS = 40;
const DIRECTORY_FORBIDDEN_PREFIXES = Object.freeze(['docs/', '.github/', 'scripts/ci/', 'scripts/release/']);
// Claude holds a package over 512 files, or with a non-image file over 256 KiB, for manual review.
const DIRECTORY_MAX_FILE_BYTES = 256 * 1024;
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp)$/i;
const DIRECTORY_URL_FIELDS = Object.freeze(['homepage', 'repository']);

function sizeErrors(files) {
  const errors = [];
  if (files.size > DIRECTORY_FILE_LIMIT) {
    errors.push(`Directory Plugin has ${files.size} files; Claude holds packages over ${DIRECTORY_FILE_LIMIT} files for review; ${FILE_BUDGET_REMEDY}`);
  }
  for (const [file, bytes] of files) {
    if (!IMAGE_FILE.test(file) && bytes.length > DIRECTORY_MAX_FILE_BYTES) {
      errors.push(`Directory Plugin non-image file ${file} is ${bytes.length} bytes; Claude holds files over 256 KiB for review`);
    }
  }
  return errors;
}

const isHttpsUrl = (value) => typeof value === 'string' && /^https:\/\/\S+$/.test(value);
const wordCount = (buffer) => buffer.toString('utf8').split(/\s+/).filter(Boolean).length;

function checkDirectoryManifest(manifest, files, version) {
  const errors = [];
  if (manifest.version !== version) {
    errors.push(`${DIRECTORY_MANIFEST} version ${manifest.version} must equal package.json version ${version}`);
  }
  for (const field of DIRECTORY_URL_FIELDS) {
    if (!isHttpsUrl(manifest[field])) errors.push(`${DIRECTORY_MANIFEST} must set ${field} to an https URL`);
  }
  if (!Object.hasOwn(manifest, 'icon')) return errors;
  if (typeof manifest.icon !== 'string' || manifest.icon === '') {
    return [...errors, `${DIRECTORY_MANIFEST} icon must be a package path`];
  }
  const iconPath = manifest.icon.replace(/^\.\//, '');
  if (!files.has(iconPath)) errors.push(`${DIRECTORY_MANIFEST} icon ${manifest.icon} is not in the package`);
  return errors;
}

// Directory Plugin: Claude package. Runtime files only, README and LICENSE
// present, manifest carries repository and URL fields, and the package
// stays within Claude's file-count and file-size review thresholds.
function checkDirectoryPlugin(files, { version } = {}) {
  if (!(files instanceof Map)) return ['Directory Plugin files must be a Map of path to Buffer'];
  const errors = sizeErrors(files);

  for (const file of files.keys()) {
    if (RUNTIME_EXCEPTIONS.some((prefix) => file.startsWith(prefix))) continue;
    if (DIRECTORY_FORBIDDEN_PREFIXES.some((prefix) => file.startsWith(prefix))) {
      errors.push(`Directory Plugin must not contain non-runtime file: ${file}`);
    }
  }

  if (!files.has('LICENSE')) errors.push('Directory Plugin is missing LICENSE');
  if (!files.has('README.md')) {
    errors.push('Directory Plugin is missing README.md');
  } else if (wordCount(files.get('README.md')) < DIRECTORY_MIN_README_WORDS) {
    errors.push(`Directory Plugin README.md must have at least ${DIRECTORY_MIN_README_WORDS} words`);
  }

  if (!files.has(DIRECTORY_MANIFEST)) {
    errors.push(`Directory Plugin is missing ${DIRECTORY_MANIFEST}`);
    return errors;
  }
  const manifest = readJsonFile(files, DIRECTORY_MANIFEST, errors);
  if (!manifest || typeof manifest !== 'object') return errors;
  return [...errors, ...checkDirectoryManifest(manifest, files, version)];
}

function defaultValidateRunner(directory) {
  const { runHostCliProbe } = require('./host-cli-probe');
  const child = runHostCliProbe('claude', ['plugin', 'validate', '--strict', '--profile', 'directory', '--json', directory], {
    timeoutMs: CLAUDE_VALIDATE_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (child.timedOut && child.exitCode === null) return { error: `timed out after ${child.durationMs} ms` };
  if (child.error) return { error: child.error.message };
  return { status: child.exitCode, output: `${child.stdout}${child.stderr}` };
}

function isMissingIconAdvisory(output) {
  const report = JSON.parse(output);
  const { manifest, contents, directory } = report ?? {};
  if (report?.success !== false || report.strict !== true
    || !Array.isArray(manifest?.errors) || manifest.errors.length !== 0
    || !Array.isArray(manifest.warnings) || manifest.warnings.length !== 0
    || !Array.isArray(contents) || contents.length !== 0
    || directory?.profile !== 'directory' || directory.incomplete !== false
    || !Array.isArray(directory.undecided) || directory.undecided.length !== 0
    || !Array.isArray(directory.findings) || directory.findings.length !== 1) return false;
  const [finding] = directory.findings;
  return finding?.code === 'ICON_MISSING' && finding.severity === 'warning'
    && finding.blocking === false && finding.hold === false
    && finding.file === DIRECTORY_MANIFEST && finding.field === 'icon';
}

// `claude plugin validate --strict --profile directory` on a built package
// directory.  `run` is injectable for tests; it returns { status, output }.
function runClaudeValidate(directory, run = defaultValidateRunner) {
  const result = run(directory);
  if (result.error) return [`claude plugin validate could not run: ${result.error}`];
  if (result.status !== 0) {
    if (result.status === 1) {
      try {
        if (isMissingIconAdvisory(result.output)) return [];
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    return [`claude plugin validate --strict --profile directory failed (exit ${result.status}): ${result.output.trim().slice(-800)}`];
  }
  return [];
}

module.exports = { checkDirectoryPlugin, checkDirectoryPluginReport, runClaudeValidate };
