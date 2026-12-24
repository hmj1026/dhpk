'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { normalizeConsumerEvidence } = require('../scripts/lib/release-evidence');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'release', 'consumer-gate.js');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');

function physicalTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function listRepositoryFiles() {
  const listed = spawnSync('git', ['-C', ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr || listed.error}`);
  return listed.stdout.split('\0').filter(Boolean);
}

// Copies a fixed file list rather than walking the live root: other test files
// running in parallel create and delete repo-root scratch dirs
// (`.agents-skills-*`), and a tree walk that lists one then lstat()s it after
// deletion fails with ENOENT (#1284). An entry that vanishes between listing
// and copying is such a scratch path, so it is skipped.
function copyRepositoryTree(destination, { listFiles = listRepositoryFiles } = {}) {
  for (const relative of listFiles()) {
    if (relative.startsWith('.dhpk-')) continue;
    const source = path.join(ROOT, relative);
    const target = path.join(destination, relative);
    let stat;
    try {
      stat = fs.lstatSync(source);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      if (stat.isSymbolicLink()) {
        fs.symlinkSync(fs.readlinkSync(source), target);
      } else {
        fs.copyFileSync(source, target);
        fs.chmodSync(target, stat.mode & 0o7777);
      }
    } catch (error) {
      if (error.code === 'ENOENT' && !fs.existsSync(source)) continue;
      throw error;
    }
  }
}

function makeRequirement({ id, reason, question, authorized }) {
  return {
    schema: 'dhpk.consumer-requirements.v1',
    selectedSurfaces: ['codex-sync'],
    checks: [{
      id,
      surface: 'codex-sync',
      host: 'codex',
      capability: 'named-role-security-reviewer',
      trigger: 'explicit-native',
      reason,
      question,
      evidenceKind: 'native',
      authorization: { authorized },
    }],
  };
}

function runRequirements(requirements, { root = ROOT, evidenceFile, env = {}, timeoutMs = 120000 } = {}) {
  const directory = physicalTempDir('dhpk-consumer-reuse-input-');
  const requirementsFile = path.join(directory, 'requirements.json');
  fs.writeFileSync(requirementsFile, JSON.stringify(requirements));
  const args = [CLI, '--version', VERSION, '--repo-root', root, '--requirements', requirementsFile];
  if (evidenceFile) args.push('--evidence', evidenceFile);
  try {
    return spawnSync(process.execPath, args, {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: timeoutMs,
      env: { ...process.env, ...env },
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('copyRepositoryTree copies a fixed file list and skips entries that vanished before copying', () => {
  const destination = physicalTempDir('dhpk-consumer-reuse-copy-');
  try {
    copyRepositoryTree(destination, {
      listFiles: () => ['package.json', 'scripts/hooks/install-codex-skills.sh', '.agents-skills-validate-gone/x', '.dhpk-local/state.json'],
    });
    assert.deepStrictEqual(fs.readdirSync(destination).sort(), ['package.json', 'scripts']);
    assert.strictEqual(fs.readFileSync(path.join(destination, 'package.json'), 'utf8'), fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const hook = path.join(destination, 'scripts', 'hooks', 'install-codex-skills.sh');
    assert.strictEqual(fs.statSync(hook).mode & 0o777, fs.statSync(path.join(ROOT, 'scripts', 'hooks', 'install-codex-skills.sh')).mode & 0o777, 'file modes must survive the copy');
  } finally {
    fs.rmSync(destination, { recursive: true, force: true });
  }
});

test('rejects a symlinked evidence file before parsing its target', () => {
  const directory = physicalTempDir('dhpk-consumer-reuse-symlink-');
  const target = path.join(directory, 'evidence-target.json');
  const link = path.join(directory, 'evidence.json');
  try {
    fs.writeFileSync(target, '{"not":"a consumer evidence envelope"}');
    fs.symlinkSync(target, link);
    const result = runRequirements(makeRequirement({
      id: 'symlink-evidence-input',
      reason: 'Reject non-physical evidence inputs.',
      question: 'Was evidence read from a physical file?',
      authorized: false,
    }), { evidenceFile: link, env: { PATH: NODE_BASH_ONLY_PATH }, timeoutMs: 5000 });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /evidence.*(?:regular|physical|read)/i);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('rejects FIFO evidence inputs promptly without blocking the gate', () => {
  const directory = physicalTempDir('dhpk-consumer-reuse-fifo-');
  const fifo = path.join(directory, 'evidence.json');
  try {
    const created = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
    assert.strictEqual(created.status, 0, created.stdout + created.stderr);
    const result = runRequirements(makeRequirement({
      id: 'fifo-evidence-input',
      reason: 'Reject non-regular evidence inputs.',
      question: 'Was evidence read from a bounded regular file?',
      authorized: false,
    }), { evidenceFile: fifo, env: { PATH: NODE_BASH_ONLY_PATH }, timeoutMs: 5000 });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /evidence.*(?:regular|physical|read)/i);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('rejects evidence JSON larger than the 4 MiB input bound before parsing', () => {
  const directory = physicalTempDir('dhpk-consumer-reuse-oversize-');
  const evidenceFile = path.join(directory, 'evidence.json');
  try {
    fs.writeFileSync(evidenceFile, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
    const result = runRequirements(makeRequirement({
      id: 'oversized-evidence-input',
      reason: 'Reject oversized evidence before parsing.',
      question: 'Is evidence input within the published size bound?',
      authorized: false,
    }), { evidenceFile, env: { PATH: NODE_BASH_ONLY_PATH }, timeoutMs: 5000 });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /evidence.*(?:4.?mib|size|large|bound)/i);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('does not echo malformed evidence contents in diagnostics', () => {
  const directory = physicalTempDir('dhpk-consumer-reuse-malformed-');
  const evidenceFile = path.join(directory, 'evidence.json');
  const secretMarker = 'password=FAKE';
  try {
    fs.writeFileSync(evidenceFile, secretMarker);
    const result = runRequirements(makeRequirement({
      id: 'malformed-evidence-input',
      reason: 'Reject malformed evidence without echoing its bytes.',
      question: 'Does the error omit evidence contents?',
      authorized: false,
    }), { evidenceFile, env: { PATH: NODE_BASH_ONLY_PATH }, timeoutMs: 5000 });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 2, result.stdout + result.stderr);
    assert.doesNotMatch(result.stderr, new RegExp(secretMarker));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

run('consumer-evidence-reuse-cli');
