'use strict';

// Handling of credentials and per-run scratch data: private work roots, stale cleanup, signal cleanup,
// transcript redaction, and the guard against recording transcripts inside a git worktree.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const WORK_PREFIX = 'reachability-work-';
// Environment variables whose values are scrubbed: credential-looking names only (TOKEN, SECRET, PASSWORD, API_KEY ...
// as whole name parts), never KEYBOARD or AUTHOR style names, and never socket paths or email addresses.
const SECRET_KEY = /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)($|_)/i;
const NOT_SECRET_KEY = /_(SOCK|EMAIL)$/i;
// Credential-file JSON values are scrubbed only under keys that look like secrets (so display names and emails stay readable).
const SECRET_JSON_KEY = /token|secret|key|password|credential/i;
const MIN_FILE_SECRET = 16;
const MIN_ENV_SECRET = 8;
const REDACTED = '[REDACTED]';

const liveDirs = new Set();
const liveProcs = new Set();

// Child processes (bwrap, slirp4netns) that the signal cleanup kills. Returns an untrack function.
function trackProcess(child) {
  liveProcs.add(child);
  return () => liveProcs.delete(child);
}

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

// On SIGINT/SIGTERM/SIGHUP kill the tracked sandbox processes, remove every live work dir (they hold credential copies
// and unredacted output), then re-raise so the default exit behaviour applies. SIGKILL cannot be caught: it leaves the
// copies until the next run's stale cleanup. Returns an unregister function.
function registerSignalCleanup() {
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((sig) => {
    const handler = () => {
      for (const child of [...liveProcs]) { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
      for (const dir of [...liveDirs]) removeWorkBase(dir);
      process.kill(process.pid, sig);
    };
    process.once(sig, handler);
    return [sig, handler];
  });
  return () => { for (const [sig, handler] of handlers) process.removeListener(sig, handler); };
}

// String values of a parsed credential file that sit under a secret-looking key (an ancestor key counts too).
function secretStrings(value, underSecret = false, out = []) {
  if (typeof value === 'string') {
    if (underSecret) out.push(value);
  } else if (Array.isArray(value)) {
    value.forEach((v) => secretStrings(v, underSecret, out));
  } else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) secretStrings(v, underSecret || SECRET_JSON_KEY.test(key), out);
  }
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
    try { values = secretStrings(JSON.parse(text)); } catch { values = [text.trim()]; }
    values.filter((v) => v.length >= MIN_FILE_SECRET).forEach((v) => found.add(v));
  }
  for (const [key, value] of Object.entries(processEnv)) {
    if (SECRET_KEY.test(key) && !NOT_SECRET_KEY.test(key) && typeof value === 'string' && value.length >= MIN_ENV_SECRET) found.add(value);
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

const refusal = (outDir, why) => new Error(`--out ${outDir} ${why}; transcripts may contain sensitive tool output. Pick another directory or pass --allow-out-in-repo`);

// Transcripts can hold sensitive tool output, so they must not land inside a git worktree. Fails closed: when git is
// missing or errors for any reason other than "not a git repository" the answer is unknown, so the path is refused
// (unless allowed). A path inside a .git directory is always refused.
function assertOutOutsideRepo(outDir, { allow = false, exec = execFileSync } = {}) {
  const resolved = path.resolve(outDir);
  if (resolved.split(path.sep).includes('.git')) throw new Error(`--out ${outDir} is inside a .git directory; pick another directory`);
  if (allow) return;
  let top;
  try {
    top = exec('git', ['-C', nearestExisting(outDir), 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' } }).trim();
  } catch (err) {
    if (/not a git repository/i.test(String(err.stderr || ''))) return;
    if (err.code === 'ENOENT') throw refusal(outDir, 'cannot be checked: git is not installed');
    throw refusal(outDir, `cannot be checked (git rev-parse failed: ${String(err.stderr || err.message).trim().split('\n')[0]})`);
  }
  throw refusal(outDir, `is inside the git worktree ${top}`);
}

module.exports = {
  WORK_PREFIX, REDACTED, createWorkBase, removeWorkBase, cleanupStale, registerSignalCleanup,
  collectSecrets, redactText, redactFile, assertOutOutsideRepo, trackProcess,
};
