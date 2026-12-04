'use strict';

// Handling of credentials and per-run scratch data: private work roots, stale cleanup, signal cleanup,
// transcript redaction, and the guard against recording transcripts inside a git worktree.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const WORK_PREFIX = 'reachability-work-';
const SECRET_KEY = /TOKEN|KEY|SECRET|PASSWORD|AUTH/i;
const MIN_FILE_SECRET = 16;
const MIN_ENV_SECRET = 8;
const REDACTED = '[REDACTED]';

const liveDirs = new Set();

// A private (0700) work root under the OS temp dir; its name carries the owner pid so stale ones can be found.
function createWorkBase(tmpRoot = os.tmpdir()) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(tmpRoot), `${WORK_PREFIX}${process.pid}-`));
  fs.chmodSync(base, 0o700);
  liveDirs.add(base);
  return base;
}

function removeWorkBase(base) {
  fs.rmSync(base, { recursive: true, force: true });
  liveDirs.delete(base);
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

// Remove work roots left by runs that no longer exist. Returns the removed paths.
function cleanupStale(tmpRoot = os.tmpdir()) {
  const removed = [];
  for (const name of fs.readdirSync(tmpRoot)) {
    const match = name.startsWith(WORK_PREFIX) && /^(\d+)-/.exec(name.slice(WORK_PREFIX.length));
    if (!match || pidAlive(Number(match[1]))) continue;
    const full = path.join(tmpRoot, name);
    fs.rmSync(full, { recursive: true, force: true });
    removed.push(full);
  }
  return removed;
}

// On SIGINT/SIGTERM remove every live work dir (they hold credential copies), then re-raise so the
// default exit behaviour applies. Returns an unregister function.
function registerSignalCleanup() {
  const handlers = ['SIGINT', 'SIGTERM'].map((sig) => {
    const handler = () => {
      for (const dir of [...liveDirs]) removeWorkBase(dir);
      process.kill(process.pid, sig);
    };
    process.once(sig, handler);
    return [sig, handler];
  });
  return () => { for (const [sig, handler] of handlers) process.removeListener(sig, handler); };
}

function stringValues(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => stringValues(v, out));
  return out;
}

// Secret strings to scrub: token-like values from the credential files (JSON string values, or the whole
// text for non-JSON files) and the values of secret-looking variables in the coordinator environment.
function collectSecrets(processEnv, credentialFiles = []) {
  const found = new Set();
  for (const file of credentialFiles) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    let values;
    try { values = stringValues(JSON.parse(text)); } catch { values = [text.trim()]; }
    values.filter((v) => v.length >= MIN_FILE_SECRET).forEach((v) => found.add(v));
  }
  for (const [key, value] of Object.entries(processEnv)) {
    if (SECRET_KEY.test(key) && typeof value === 'string' && value.length >= MIN_ENV_SECRET) found.add(value);
  }
  // A secret also appears JSON-escaped inside a stream-json transcript.
  for (const s of [...found]) found.add(JSON.stringify(s).slice(1, -1));
  return [...found].sort((a, b) => b.length - a.length);
}

const redactText = (text, secrets) => secrets.reduce((acc, s) => acc.split(s).join(REDACTED), text);

function redactFile(file, secrets) {
  if (!secrets.length || !fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  const clean = redactText(text, secrets);
  if (clean !== text) fs.writeFileSync(file, clean);
}

function nearestExisting(dir) {
  let current = path.resolve(dir);
  while (!fs.existsSync(current)) current = path.dirname(current);
  return fs.realpathSync(current);
}

// Transcripts can hold sensitive tool output, so they must not land inside a git worktree.
function assertOutOutsideRepo(outDir, { allow = false } = {}) {
  if (allow) return;
  let top = null;
  try {
    top = execFileSync('git', ['-C', nearestExisting(outDir), 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch { return; }
  throw new Error(`--out ${outDir} is inside the git worktree ${top}; transcripts may contain sensitive tool output. Pick another directory or pass --allow-out-in-repo`);
}

module.exports = {
  WORK_PREFIX, REDACTED, createWorkBase, removeWorkBase, cleanupStale, registerSignalCleanup,
  collectSecrets, redactText, redactFile, assertOutOutsideRepo,
};
