#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { terminateProcessGroup } = require('../lib/terminate-process-group');

const DEFAULT_TIMEOUT_MS = 180000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const GIT_ENV_OVERRIDES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
];

const USAGE = [
  'usage:',
  '  node scripts/maintainer/test-value.js --base <ref> [--head <ref>] [--root <dir>]',
  '',
  'options:',
  '  --base <ref>   Base commit or ref (required)',
  '  --head <ref>   Head commit or ref (default: HEAD)',
  '  --root <dir>   Repository root (default: git top-level of current directory)',
  '  --help         Print this help message and exit 0',
  '',
  'output:',
  '  stdout lists one tab-separated line per added test case (or per test file',
  '  that timed out or could not load):',
  '    fails on base\\t<file>\\t<case>',
  '    passes on base\\t<file>\\t<case>',
  '    no information\\t<file>\\t<reason>',
  '  Prints nothing and exits 0 when no test files changed or no cases were added.',
  '  Reports only and never blocks (exits 0 on any test outcome; exits 1 on usage',
  '  or repository errors).',
  '',
].join('\n');

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function toPosix(relPath) {
  return relPath.split(path.sep).join('/').replace(/^\.\//, '');
}

function isRunnableTest(relPath) {
  return (
    relPath.startsWith('tests/') &&
    relPath.endsWith('.test.js') &&
    !relPath.startsWith('tests/_lib/') &&
    !relPath.startsWith('tests/fixtures/')
  );
}

function isSupportFile(relPath) {
  return relPath.startsWith('tests/_lib/') || relPath.startsWith('tests/fixtures/');
}

function parseArgs(argv) {
  const options = { base: null, head: null, root: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help') {
      options.help = true;
      return options;
    }
    if (arg === '--base' || arg === '--head' || arg === '--root') {
      requireValue(i + 1 < argv.length && typeof argv[i + 1] === 'string' && argv[i + 1] !== '', `INVALID_ARGUMENTS: missing value for ${arg}`);
      const key = arg.slice(2);
      requireValue(options[key] === null, `INVALID_ARGUMENTS: duplicate ${arg}`);
      options[key] = argv[i + 1];
      i += 1;
      continue;
    }
    throw new Error(`INVALID_ARGUMENTS: unknown option '${arg}'`);
  }
  requireValue(options.base !== null, 'INVALID_ARGUMENTS: --base <ref> is required');
  if (options.head === null) options.head = 'HEAD';
  return options;
}

function runGit(cwd, args, encoding = 'utf8') {
  return spawnSync('git', args, { cwd, encoding, maxBuffer: 64 * 1024 * 1024 });
}

function resolveRoot(rootArg) {
  if (rootArg !== null) {
    const resolved = path.resolve(rootArg);
    requireValue(fs.existsSync(resolved) && fs.statSync(resolved).isDirectory(), `INVALID_ROOT: '${rootArg}' is not a directory`);
    return fs.realpathSync(resolved);
  }
  const result = runGit(process.cwd(), ['rev-parse', '--show-toplevel']);
  requireValue(!result.error && result.status === 0, 'INVALID_ROOT: current directory is not inside a git repository');
  return fs.realpathSync(result.stdout.trim());
}

function resolveCommit(root, ref, label) {
  requireValue(typeof ref === 'string' && ref.trim() !== '', `INVALID_REF: empty ${label} ref`);
  const result = runGit(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  requireValue(!result.error && result.status === 0, `INVALID_REF: cannot resolve ${label} ref '${ref}'`);
  return result.stdout.trim();
}

function collectChangedTestScope(root, baseSha, headSha) {
  const mergeRes = runGit(root, ['merge-base', baseSha, headSha]);
  const diffBase = !mergeRes.error && mergeRes.status === 0 ? mergeRes.stdout.trim() : baseSha;
  const diffRes = runGit(root, ['diff', '--no-renames', '--name-status', '-z', diffBase, headSha]);
  requireValue(!diffRes.error && diffRes.status === 0, 'GIT_FAILED: git diff failed');

  const changedTests = new Set();
  const supportFiles = new Set();
  const tokens = diffRes.stdout.split('\0');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i];
    const relPath = toPosix(tokens[i + 1] || '');
    if (!relPath || status === 'D') continue;
    if (isRunnableTest(relPath)) changedTests.add(relPath);
    else if (isSupportFile(relPath)) supportFiles.add(relPath);
  }
  return {
    changedTests: [...changedTests].sort(),
    supportFiles: [...supportFiles].sort(),
  };
}

function readHeadTreeModes(root, headSha, relPaths) {
  const modes = new Map();
  if (relPaths.length === 0) return modes;
  const res = runGit(root, ['ls-tree', '-z', headSha, '--', ...relPaths]);
  requireValue(!res.error && res.status === 0, 'GIT_FAILED: git ls-tree failed');
  for (const entry of res.stdout.split('\0')) {
    if (!entry) continue;
    const match = /^(\d{6})\s+\S+\s+\S+\t(.+)$/.exec(entry);
    if (match) modes.set(toPosix(match[2]), match[1]);
  }
  return modes;
}

function copyHeadFiles(root, headSha, worktreeDir, relPaths) {
  const modes = readHeadTreeModes(root, headSha, relPaths);
  for (const relPath of relPaths) {
    const blobRes = runGit(root, ['cat-file', 'blob', `${headSha}:${relPath}`], null);
    requireValue(!blobRes.error && blobRes.status === 0, `GIT_FAILED: cannot read ${relPath} at ${headSha}`);
    const dest = path.join(worktreeDir, relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.rmSync(dest, { force: true });
    if (modes.get(relPath) === '120000') {
      fs.symlinkSync(blobRes.stdout.toString('utf8'), dest);
      continue;
    }
    fs.writeFileSync(dest, blobRes.stdout);
    if (modes.get(relPath) === '100755') {
      fs.chmodSync(dest, 0o755);
    }
  }
}

function buildChildEnv(childTmpDir) {
  const env = { ...process.env, TMPDIR: childTmpDir };
  for (const key of GIT_ENV_OVERRIDES) delete env[key];
  delete env.DHPK_TEST_TMP_ROOT;
  return env;
}

function parseTinytestOutput({ stdout, stderr, timedOut, signal, outputExceeded }) {
  if (timedOut) return { ok: false, timedOut: true, cases: [] };
  if (outputExceeded || signal !== null) return { ok: false, timedOut: false, cases: [] };
  const stdoutLines = String(stdout || '').split(/\r?\n/);
  const stderrLines = String(stderr || '').split(/\r?\n/);
  const hasSummary = stdoutLines.some((line) => /^.+: (\d+)\/(\d+) passed$/.test(line));
  if (!hasSummary) return { ok: false, timedOut: false, cases: [] };

  const cases = [];
  for (const line of stdoutLines) {
    const match = /^  ok   - (.+)$/.exec(line);
    if (match) cases.push({ name: match[1], passed: true });
  }
  for (const line of stderrLines) {
    const match = /^  FAIL - (.+)$/.exec(line);
    if (match) cases.push({ name: match[1], passed: false });
  }
  return { ok: true, timedOut: false, cases };
}

function killPidGroup(pid) {
  if (!pid) return;
  terminateProcessGroup(pid, 'SIGTERM');
  terminateProcessGroup(pid, 'SIGKILL');
}

function killChildProcess(child, detached) {
  if (detached && child.pid) {
    killPidGroup(child.pid);
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Ignore already-exited child.
  }
}

function runTinytestFile(worktreeDir, relPath, tmpParent, timeoutMs, state) {
  const childTmpDir = fs.mkdtempSync(path.join(tmpParent, 'run-'));
  const detached = process.platform !== 'win32';
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(worktreeDir, relPath)], {
      cwd: worktreeDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildChildEnv(childTmpDir),
      detached,
    });
    state.childPid = child.pid || null;
    const out = [];
    const err = [];
    let totalBytes = 0;
    let timedOut = false;
    let outputExceeded = false;
    let settled = false;
    const timer = setTimeout(() => { timedOut = true; killChildProcess(child, detached); }, timeoutMs);
    const onChunk = (target) => (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_OUTPUT_BYTES) { outputExceeded = true; killChildProcess(child, detached); return; }
      target.push(chunk);
    };
    child.stdout.on('data', onChunk(out));
    child.stderr.on('data', onChunk(err));
    const finish = (_code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      state.childPid = null;
      fs.rmSync(childTmpDir, { recursive: true, force: true });
      resolve(parseTinytestOutput({
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        signal,
        outputExceeded,
      }));
    };
    child.once('error', () => finish(1, null));
    child.once('close', finish);
  });
}

async function evaluateChangedTests({ root, worktreeDir, childTmpRoot, headSha, changedTests, supportFiles, timeoutMs, state }) {
  const baseCases = new Map();
  const baseLoadFailed = new Set();
  for (const testFile of changedTests) {
    if (!fs.existsSync(path.join(worktreeDir, testFile))) {
      baseCases.set(testFile, new Set());
      continue;
    }
    const baseRun = await runTinytestFile(worktreeDir, testFile, childTmpRoot, timeoutMs, state);
    if (baseRun.ok) baseCases.set(testFile, new Set(baseRun.cases.map((c) => c.name)));
    else baseLoadFailed.add(testFile);
  }

  copyHeadFiles(root, headSha, worktreeDir, [...supportFiles, ...changedTests]);

  const entries = [];
  for (const testFile of changedTests) {
    if (baseLoadFailed.has(testFile)) {
      entries.push({ status: 'no information', file: testFile, reason: 'base version could not load' });
      continue;
    }
    const headRun = await runTinytestFile(worktreeDir, testFile, childTmpRoot, timeoutMs, state);
    if (!headRun.ok) {
      entries.push({
        status: 'no information',
        file: testFile,
        reason: headRun.timedOut ? 'timed out' : 'file could not load',
      });
      continue;
    }
    const known = baseCases.get(testFile);
    for (const c of headRun.cases) {
      if (known.has(c.name)) continue;
      entries.push({ status: c.passed ? 'passes on base' : 'fails on base', file: testFile, caseName: c.name });
    }
  }
  return entries;
}

function createCleanup(root, worktreeDir, tmpRoot, state) {
  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    killPidGroup(state.childPid);
    state.childPid = null;
    runGit(root, ['worktree', 'remove', '--force', worktreeDir]);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  };
}

async function analyzeTestValue({ root, baseRef, headRef = 'HEAD', timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const baseSha = resolveCommit(root, baseRef, 'base');
  const headSha = resolveCommit(root, headRef, 'head');
  const { changedTests, supportFiles } = collectChangedTestScope(root, baseSha, headSha);
  if (changedTests.length === 0) return { baseSha, headSha, entries: [] };

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-test-value-'));
  const worktreeDir = path.join(tmpRoot, 'base');
  const childTmpRoot = path.join(tmpRoot, 'tmp');
  fs.mkdirSync(childTmpRoot);
  const state = { childPid: null };
  const cleanup = createCleanup(root, worktreeDir, tmpRoot, state);
  const removeSignalHandlers = () => {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  };
  const onSignal = (signal) => {
    removeSignalHandlers();
    cleanup();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const wtRes = runGit(root, ['worktree', 'add', '--detach', worktreeDir, baseSha]);
    requireValue(!wtRes.error && wtRes.status === 0, `GIT_FAILED: git worktree add failed: ${wtRes.stderr.trim()}`);
    const entries = await evaluateChangedTests({
      root, worktreeDir, childTmpRoot, headSha, changedTests, supportFiles, timeoutMs, state,
    });
    return { baseSha, headSha, entries };
  } finally {
    removeSignalHandlers();
    cleanup();
  }
}

function formatEntries(entries) {
  return entries
    .map((entry) => `${entry.status}\t${entry.file}\t${entry.caseName ?? entry.reason}`)
    .join('\n');
}

async function main(argv = process.argv.slice(2)) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const root = resolveRoot(options.root);
    const { entries } = await analyzeTestValue({ root, baseRef: options.base, headRef: options.head });
    const output = formatEntries(entries);
    if (output) process.stdout.write(`${output}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`BLOCKED: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}

module.exports = { analyzeTestValue };
