'use strict';

// Hooks run `python3 -B` on scripts/hooks/_lib/command_gate.py, so Python never
// writes bytecode, and `__pycache__/` is gitignored. In a fresh checkout every
// hook call therefore recompiles ~11k lines of _lib/*.py (about 140 ms instead
// of 48 ms per call). Precompiling once per test run removes that cost.
// checked-hash pycs are validated against the source hash, so an edited module
// is recompiled instead of served stale. Failure never fails the run.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function warn(reason) {
  process.stderr.write(`WARNING: hook bytecode precompile failed: ${reason}\n`);
  return { status: 'failed' };
}

function ensureHookBytecode(root, env) {
  const lib = path.join(root, 'scripts', 'hooks', '_lib');
  if (!fs.existsSync(lib)) return { status: 'skipped' };
  try {
    const result = spawnSync(
      'python3',
      ['-m', 'compileall', '-q', '--invalidation-mode', 'checked-hash', lib],
      { env, encoding: 'utf8', timeout: 60000 },
    );
    if (result.error) return warn(result.error.message);
    if (result.status !== 0) {
      const detail = String(result.stderr || result.stdout || '').trim().split('\n')[0];
      return warn(`exit ${result.status}${detail ? `: ${detail}` : ''}`);
    }
    return { status: 'compiled' };
  } catch (error) {
    return warn(error && error.message ? error.message : String(error));
  }
}

module.exports = { ensureHookBytecode };
