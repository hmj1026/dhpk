'use strict';

// On-demand package prebuild for tests/run-all.js, split out to keep the
// runner under the 800-line ceiling. Every function expects an env that the
// runner has already stripped of inherited Git overrides (GIT_DIR, ...).

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const COMMIT_SHA = /^[a-f0-9]{40}$/i;
const ON_DEMAND_MARKER = /^\/\/ dhpk:requires-on-demand-packages(?:\s*:\s*([^\n]+))?$/m;
const HEADER_READ_BYTES = 4096;
const DIRTY_PATH_LIMIT = 50;

function loadProvenanceLib(root) {
  for (const candidate of [
    path.join(root, 'scripts', 'lib', 'platform-provenance.js'),
    path.join(__dirname, '..', '..', 'scripts', 'lib', 'platform-provenance.js'),
  ]) {
    if (!fs.existsSync(candidate)) continue;
    try {
      return require(candidate);
    } catch (_) {
      // Fixture copied only part of scripts/lib; fall back to the next candidate.
    }
  }
  return null;
}

function parsePorcelainV1Z(raw) {
  if (!raw) return [];
  const tokens = String(raw).split('\0');
  const paths = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (xy.includes('R') || xy.includes('C')) {
      const originalPath = tokens[index + 1];
      index += 1;
      if (originalPath && filePath) paths.push(`${originalPath} -> ${filePath}`);
      else if (filePath) paths.push(filePath);
    } else if (filePath) {
      paths.push(filePath);
    }
  }
  return [...new Set(paths)].sort();
}

function inspectCheckoutCleanliness(root, cleanEnv) {
  const probe = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, env: cleanEnv, encoding: 'utf8' });
  if (probe.status !== 0 || probe.stdout.trim() !== 'true') {
    return { clean: true, dirtyPaths: [] };
  }
  const status = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    cwd: root,
    env: cleanEnv,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (status.status !== 0) {
    return { clean: false, dirtyPaths: [] };
  }
  const dirtyPaths = parsePorcelainV1Z(status.stdout);
  return { clean: dirtyPaths.length === 0, dirtyPaths };
}

// The machine-readable line the delivery gate binds a local test log to (#1826):
// "HEAD: <sha>" on a clean tree, "HEAD: <sha> (dirty)" otherwise, or null when
// the git head cannot be read. Uses the same cleanliness check as the prebuild.
function readHeadLine(root, cleanEnv) {
  const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, env: cleanEnv, encoding: 'utf8' });
  const sha = head.status === 0 ? head.stdout.trim() : '';
  if (!COMMIT_SHA.test(sha)) return null;
  const { clean } = inspectCheckoutCleanliness(root, cleanEnv);
  return `HEAD: ${sha.toLowerCase()}${clean ? '' : ' (dirty)'}`;
}

function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function matchesHead(root, receipt, cleanEnv) {
  const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, env: cleanEnv, encoding: 'utf8' });
  if (head.status !== 0 || !head.stdout.trim()) return true;
  const commit = receipt.generatedFromCommit || receipt.sourceCommit;
  if (typeof commit !== 'string' || !COMMIT_SHA.test(commit)) return false;
  return commit.toLowerCase() === head.stdout.trim().toLowerCase();
}

function isOnDemandPackageFresh(root, surface, packageDir, cleanEnv) {
  const inventoryPath = path.join(root, 'manifests', 'distribution-inventory.json');
  const manifestPath = path.join(root, '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(inventoryPath) || !fs.existsSync(manifestPath)) return true;
  const provenanceLib = loadProvenanceLib(root);
  if (!provenanceLib || typeof provenanceLib.packageInventoryDigest !== 'function') return true;
  const receiptPath = path.join(packageDir, 'provenance.json');
  if (!fs.existsSync(receiptPath)) return false;
  const inventory = readJsonOrNull(inventoryPath);
  const manifest = readJsonOrNull(manifestPath);
  const receipt = readJsonOrNull(receiptPath);
  if (!inventory || !manifest || !receipt) return false;
  if (receipt.sourceVersion !== manifest.version) return false;
  if (receipt.inventoryDigest !== provenanceLib.packageInventoryDigest(surface, inventory)) return false;
  return matchesHead(root, receipt, cleanEnv);
}

function warnSkippedPrebuild(surface, exists, warn) {
  const condition = exists ? 'stale' : 'missing';
  warn(`[run-all] skipping on-demand ${surface} prebuild: package is ${condition} and the checkout has uncommitted changes; dependent suites will be marked NOT RUN in the summary. Commit or stash, then rerun.`);
}

// Host packages built on demand (ADR 0040) are not committed, yet package and
// consumer-gate suites read them from dist/on-demand. A fresh checkout (a CI
// shard, a new worktree) has none, and an older local checkout may hold stale
// packages from a previous commit, version, or inventory, so build missing or
// stale surfaces before the full suite on a clean checkout. Trees without the
// on-demand library (copied fixtures) are skipped; dirty git checkouts are
// skipped with a warning because `distribution build` fails closed on
// uncommitted changes, and the returned status lets the runner mark dependent
// suites NOT RUN in its final summary rather than failing them.
function ensureOnDemandPackages(root, cleanEnv, { warn = console.warn } = {}) {
  const libFile = path.join(root, 'scripts', 'lib', 'on-demand-packages.js');
  const launcher = path.join(root, 'bin', 'dhpk');
  if (!fs.existsSync(libFile) || !fs.existsSync(launcher)) {
    return { dirty: false, dirtyPaths: [], skippedSurfaces: [] };
  }
  const { ON_DEMAND_SURFACES, onDemandPackageDir } = require(libFile);
  let cleanliness = null;
  const skippedSurfaces = [];
  for (const surface of ON_DEMAND_SURFACES) {
    const packageDir = onDemandPackageDir(root, surface);
    const exists = fs.existsSync(packageDir);
    if (exists && isOnDemandPackageFresh(root, surface, packageDir, cleanEnv)) continue;
    if (cleanliness === null) cleanliness = inspectCheckoutCleanliness(root, cleanEnv);
    if (!cleanliness.clean) {
      warnSkippedPrebuild(surface, exists, warn);
      skippedSurfaces.push({ surface, condition: exists ? 'stale' : 'missing' });
      continue;
    }
    const built = spawnSync('bash', [launcher, 'distribution', 'build', surface, '--json'], { cwd: root, env: cleanEnv, encoding: 'utf8' });
    if (built.status !== 0) {
      throw new Error(`on-demand ${surface} build failed before the test run: ${String(built.stderr || built.stdout).trim()}`);
    }
  }
  return {
    dirty: Boolean(cleanliness && !cleanliness.clean),
    dirtyPaths: cleanliness ? cleanliness.dirtyPaths : [],
    skippedSurfaces,
  };
}

function readHeader(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(HEADER_READ_BYTES);
    const bytesRead = fs.readSync(fd, buffer, 0, HEADER_READ_BYTES, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } catch (_) {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function requiredOnDemandSurfaces(filePath) {
  const match = ON_DEMAND_MARKER.exec(readHeader(filePath));
  if (!match) return null;
  if (!match[1] || !match[1].trim()) return 'ALL';
  const surfaces = match[1].split(',').map((entry) => entry.trim()).filter(Boolean);
  return surfaces.length > 0 ? surfaces : 'ALL';
}

function partitionOnDemandDependentFiles(files, skippedSurfaces) {
  if (!Array.isArray(skippedSurfaces) || skippedSurfaces.length === 0) {
    return { runnable: files.slice(), skipped: [] };
  }
  const skippedSet = new Set(skippedSurfaces.map((entry) => (
    typeof entry === 'string' ? entry : entry.surface
  )));
  const runnable = [];
  const skipped = [];
  for (const file of files) {
    const required = requiredOnDemandSurfaces(file);
    const blocked = required === 'ALL'
      || (Array.isArray(required) && required.some((surface) => skippedSet.has(surface)));
    if (blocked) skipped.push(file);
    else runnable.push(file);
  }
  return { runnable, skipped };
}

function formatDirtyTreeSkipSummary(skippedFiles, prebuild, {
  relativeFile = (file) => path.basename(file),
  dirtyPathLimit = DIRTY_PATH_LIMIT,
} = {}) {
  if (!Array.isArray(skippedFiles) || skippedFiles.length === 0) return '';
  const skippedSurfaces = (prebuild && Array.isArray(prebuild.skippedSurfaces) ? prebuild.skippedSurfaces : [])
    .map((entry) => (typeof entry === 'string' ? entry : `${entry.surface}: ${entry.condition}`));
  const dirtyPaths = prebuild && Array.isArray(prebuild.dirtyPaths) ? prebuild.dirtyPaths : [];
  const surfaceDetail = skippedSurfaces.length > 0 ? ` (${skippedSurfaces.join(', ')})` : '';
  const lines = [
    `NOT RUN (precondition: dirty working tree): ${skippedFiles.length} test file(s) skipped because on-demand package prebuild was skipped${surfaceDetail}:`,
    ...skippedFiles.map((file) => `  - ${relativeFile(file)}`),
  ];
  if (dirtyPaths.length > 0) {
    const shown = dirtyPaths.slice(0, dirtyPathLimit);
    const remainder = dirtyPaths.length - shown.length;
    lines.push(`Dirty paths (${dirtyPaths.length}):`);
    for (const dirtyPath of shown) lines.push(`  - ${dirtyPath}`);
    if (remainder > 0) lines.push(`  - (+${remainder} more)`);
  }
  lines.push('Commit or stash uncommitted changes, then rerun to cover the NOT RUN suites.');
  return lines.join('\n');
}

module.exports = {
  ON_DEMAND_MARKER,
  DIRTY_PATH_LIMIT,
  parsePorcelainV1Z,
  inspectCheckoutCleanliness,
  readHeadLine,
  ensureOnDemandPackages,
  requiredOnDemandSurfaces,
  partitionOnDemandDependentFiles,
  formatDirtyTreeSkipSummary,
};
