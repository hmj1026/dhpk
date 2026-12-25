'use strict';

// Helpers shared by the two suites of scripts/maintainer/verification-run.js.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { test, assert } = require('./tinytest');
const { ANSWER_LIMIT_MS } = require('./run-until-killed');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'scripts', 'maintainer', 'verification-run.js');
const RECORD_DIR = path.join('docs', 'evidence', 'verification-runs');

// Launching a child needs Linux process identity (/proc start time + boot_id);
// other platforms fail closed by design (#1257), so those cases are skipped there.
const CHILD_SKIP = process.platform === 'linux' ? null
  : `needs Linux process identity to launch a child (platform ${process.platform}; #1257)`;
const skipped = [];
function childTest(name, fn) {
  if (CHILD_SKIP) skipped.push(name);
  else test(name, fn);
}

// tinytest has no skip state; list skipped cases with their reason so a local run shows what CI covers.
function reportSkipped(suite) {
  for (const name of skipped) console.log(`  SKIP - ${name}: ${CHILD_SKIP}`);
  if (skipped.length) console.log(`${suite}: ${skipped.length} skipped`);
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-verification-run-'));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), `${RECORD_DIR}/\n`);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'fixture');

  const child = path.join(tmp, 'fixture-child.js');
  fs.writeFileSync(child, `
'use strict';
const fs = require('node:fs');
const [counter, delay, exitCode, capture, ...received] = process.argv.slice(2);
fs.appendFileSync(counter, 'run\\n');
if (capture) fs.writeFileSync(capture, JSON.stringify(received));
console.log('fixture stdout');
console.error('fixture stderr');
setTimeout(() => process.exit(Number(exitCode)), Number(delay));
`);
  return { tmp, repo, child, counter: path.join(tmp, 'counter'), capture: path.join(tmp, 'args.json') };
}

function cleanup(fixture) {
  fs.rmSync(fixture.tmp, { recursive: true, force: true });
}

function commandArgs(fixture, { delay = 120, exitCode = 0, capture = '', extra = [] } = {}) {
  return [process.execPath, fixture.child, fixture.counter, String(delay), String(exitCode), capture, ...extra];
}

function runStart(fixture, {
  task = 'task-a', attempt = 'attempt-a', key = 'phpunit-fast', args = commandArgs(fixture),
  retry = false, env = {}, expectSuccess = true, nodeArgs = [],
} = {}) {
  const cliArgs = [CLI, 'start', '--root', fixture.repo, '--task', task, '--attempt', attempt, '--key', key];
  if (retry) cliArgs.push('--retry');
  cliArgs.push('--', ...args);
  const result = spawnSync(process.execPath, [...nodeArgs, ...cliArgs], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: ANSWER_LIMIT_MS,
    env: { ...process.env, ...env },
  });
  if (expectSuccess) assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  const lines = (result.stdout || '').trim().split('\n').filter(Boolean);
  let response;
  try { response = JSON.parse(lines[lines.length - 1]); } catch (_) { response = null; }
  return { ...result, response };
}

function findRecordPath(fixture) {
  const root = path.join(fixture.repo, RECORD_DIR);
  if (!fs.existsSync(root)) return null;
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const location = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(location);
      else if (entry.isFile() && entry.name === 'record.json') return location;
    }
  }
  return null;
}

function readRecord(result) {
  assert.ok(result.response && result.response.recordPath, result.stdout);
  return JSON.parse(fs.readFileSync(result.response.recordPath, 'utf8'));
}

function runStartAsync(fixture, options = {}) {
  const cliArgs = [CLI, 'start', '--root', fixture.repo, '--task', options.task || 'task-a',
    '--attempt', options.attempt || 'attempt-a', '--key', options.key || 'phpunit-fast'];
  cliArgs.push('--', ...(options.args || commandArgs(fixture)));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...(options.nodeArgs || []), ...cliArgs], {
      cwd: ROOT, env: { ...process.env, ...(options.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
    const timer = setTimeout(() => { child.kill(); reject(new Error('verification-run CLI timed out')); }, ANSWER_LIMIT_MS);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const lines = stdout.trim().split('\n').filter(Boolean);
      let response;
      try { response = JSON.parse(lines[lines.length - 1]); } catch (_) { response = null; }
      resolve({ code, stdout, stderr, response });
    });
  });
}

module.exports = {
  ROOT,
  CLI,
  RECORD_DIR,
  childTest,
  reportSkipped,
  git,
  makeFixture,
  cleanup,
  commandArgs,
  runStart,
  runStartAsync,
  findRecordPath,
  readRecord,
};
