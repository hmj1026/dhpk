'use strict';

// Runs a fixed list of shell steps and composes a release-evidence-shaped
// stage object. Every step always runs (no fail-fast) so the stage records
// full evidence rather than stopping at the first failure. A failed step's
// complete output is kept as a `step-output` artifact; the failure reason
// carries only its tail plus the artifact path.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { VERDICTS } = require('./release-evidence');

// Without an explicit logDir the first failing step creates a dhpk-gate-*
// directory in TMPDIR. That is intentional evidence, not a leak: the path is
// cited in the failure reason ("[full output: <dir>/NN-step.log]") and in the
// `step-output` artifacts for the reader to open. Passing steps create nothing;
// callers who want a fixed place pass `logDir`.
function writeStepOutput(logDir, index, step, res) {
  const directory = logDir || fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-gate-'));
  fs.mkdirSync(directory, { recursive: true });
  const safeName = String(step.name).replace(/[^A-Za-z0-9._-]/g, '_');
  const file = path.join(directory, `${String(index).padStart(2, '0')}-${safeName}.log`);
  const body = [
    `$ ${step.cmd} ${(step.args || []).join(' ')}`.trim(),
    '--- stdout ---',
    res.stdout || '',
    '--- stderr ---',
    res.stderr || '',
  ].join('\n');
  fs.writeFileSync(file, body, { mode: 0o600 });
  return file;
}

function hasValidEvidence(evidence) {
  return Boolean(
    evidence
    && typeof evidence === 'object'
    && !Array.isArray(evidence)
    && Number.isSafeInteger(evidence.runId) && evidence.runId > 0
    && Number.isSafeInteger(evidence.attempt) && evidence.attempt >= 1
    && typeof evidence.tree === 'string' && /^[0-9a-f]{40}$/.test(evidence.tree)
    && typeof evidence.commit === 'string' && /^[0-9a-f]{40}$/.test(evidence.commit),
  );
}

function recordStepFailure(step, index, res, state) {
  const detail = (res.stderr || res.stdout || '').trim().split('\n').slice(-3).join(' | ');
  let reason = `${step.name}: exited ${res.status === null ? 127 : res.status}${detail ? ` (${detail})` : ''}`;
  // Spawn failures and maxBuffer overflows (ENOBUFS) surface only on res.error.
  if (res.error) reason += ` [spawn error: ${res.error.message}]`;
  if (res.stdout || res.stderr) {
    try {
      const file = writeStepOutput(state.failureLogDir, index, step, res);
      state.failureLogDir = path.dirname(file);
      state.artifacts.push({ kind: 'step-output', step: step.name, path: file });
      reason += ` [full output: ${file}]`;
    } catch (error) {
      // The verdict stays FAIL either way; say why the full output is missing.
      reason += ` [full output unavailable: ${error.message}]`;
    }
  }
  state.failureReasons.push(reason);
}

// `evidence` maps a step name to the accepted evidence that satisfies it; step data never carries it.
function runSteps(steps, { environment, cwd, env, logDir, evidence = {} } = {}) {
  const commands = [];
  const state = { failureReasons: [], artifacts: [], failureLogDir: logDir };

  steps.forEach((step, index) => {
    const cmd = `${step.cmd} ${(step.args || []).join(' ')}`.trim();
    const accepted = Object.hasOwn(evidence, step.name) ? evidence[step.name] : undefined;
    if (hasValidEvidence(accepted)) {
      commands.push({
        cmd,
        step: step.name,
        status: 'SATISFIED_BY_EVIDENCE',
        exitCode: null,
        evidence: { runId: accepted.runId, attempt: accepted.attempt, tree: accepted.tree, commit: accepted.commit },
      });
      return;
    }
    const stepEnv = step.env ? { ...(env || process.env), ...step.env } : env;
    const res = spawnSync(step.cmd, step.args || [], {
      cwd,
      env: stepEnv,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const exitCode = res.status === null ? 127 : res.status;
    commands.push({ cmd, exitCode });
    if (exitCode !== 0) recordStepFailure(step, index, res, state);
  });

  return {
    verdict: state.failureReasons.length === 0 ? VERDICTS.PASS : VERDICTS.FAIL,
    commands,
    environment: environment || 'local',
    artifacts: state.artifacts,
    failureReasons: state.failureReasons,
  };
}

module.exports = { runSteps, hasValidEvidence };
