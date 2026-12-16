#!/usr/bin/env node
'use strict';

// SOURCE release gate: composes fragment validation, version/changelog
// parity, standard repository tests, and OpenSpec validation into one
// release-evidence stage. Prints the stage as JSON on stdout; exit code
// mirrors the verdict (0 = PASS, 1 = FAIL).
//
// Usage: node scripts/release/source-gate.js --version X.Y.Z [--repo-root <path>] [--force-local-suite]
//        node scripts/release/source-gate.js --only <step-name> [--repo-root <path>]
//
// `--force-local-suite` skips Full-Suite Evidence lookup and always runs
// `repository-tests` locally. `--only` runs one step under the same gate
// policy (`npm run test:gate` runs repository-tests); it needs no --version.
// The stage records the step toolchain (python3/node/bash resolved from the
// gate PATH) as evidence.

const path = require('path');
const { spawnSync } = require('child_process');
const { runSteps } = require('../lib/gate-runner');
const { readFileBounded } = require('../lib/bounded-filesystem');
const { describeToolchain } = require('../lib/toolchain-identity');
const { releaseEvidence, ghAdapter, gitEnvironment } = require('../lib/ci-evidence');
const { VERDICTS } = require('../lib/release-evidence');

const DEFAULT_ROOT = path.join(__dirname, '..', '..');
const REPOSITORY = 'hmj1026/dhpk';
const SUITE_STEP = 'repository-tests';
const TEST_JOBS = '4';
const SHA_RE = /^[0-9a-f]{40}$/;
const oneLine = (value) => String(value).replace(/[^\x20-\x7e]/g, '?').slice(0, 300);

function parseArgs(argv) {
  const args = { root: DEFAULT_ROOT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version') args.version = argv[++i];
    else if (arg === '--repo-root') args.root = argv[++i];
    else if (arg === '--only') {
      args.only = argv[++i];
      if (!args.only || args.only.startsWith('--')) {
        console.error("source-gate: '--only' needs a step name");
        args.invalid = true;
        break;
      }
    }
    else if (arg === '--force-local-suite') args.forceLocalSuite = true;
    // Test-only override: run an arbitrary step list instead of the real
    // (heavy) release checks, so the CLI is testable without shelling
    // tests/run-all.js / openspec validate on every test run.
    else if (arg === '--steps-file') args.stepsFile = argv[++i];
    else {
      console.error(`source-gate: unknown argument '${arg}'`);
      args.invalid = true;
      break;
    }
  }
  return args;
}

function defaultSteps(root, version, releaseTargetBranch) {
  const releaseParity = {
    name: 'release-parity',
    cmd: 'node',
    args: [path.join(root, 'scripts/release/prepare-release.js'), 'check', '--version', version, '--repo-root', root],
  };
  if (releaseTargetBranch) releaseParity.env = { DHPK_RELEASE_TARGET_BRANCH: releaseTargetBranch };
  return [
    { name: 'changelog-fragments', cmd: 'node', args: [path.join(root, 'scripts/ci/validate-changelog-fragments.js'), '--repo-root', root] },
    releaseParity,
    {
      name: 'repository-tests',
      cmd: path.join(root, 'scripts/ci/run-bounded-node-test.sh'),
      args: ['node', path.join(root, 'tests/run-all.js')],
      env: {
        DHPK_TEST_JOBS: TEST_JOBS,
        DHPK_TEST_PROGRESS: '1',
        TIMEOUT_SECONDS: process.env.TIMEOUT_SECONDS || '1200s',
      },
    },
    { name: 'openspec-validate', cmd: 'openspec', args: ['validate', '--changes', '--strict', '--no-interactive'] },
  ];
}

function sourceGatePolicy() {
  const env = { ...process.env };
  const releaseTargetBranch = env.DHPK_RELEASE_TARGET_BRANCH;
  delete env.DHPK_RELEASE_TARGET_BRANCH;
  if (process.env.CI) return { environment: 'ci', env, releaseTargetBranch };
  if (process.platform === 'darwin') {
    env.DHPK_BOUNDED_REQUIRE_CGROUP = '0';
    env.DHPK_BOUNDED_ALLOW_FALLBACK = '1';
    return { environment: 'local-portable', env, releaseTargetBranch };
  }
  return { environment: 'local', env, releaseTargetBranch };
}

function selectSteps(steps, only) {
  if (!only) return steps;
  const selected = steps.filter((step) => step.name === only);
  if (selected.length === 0) {
    console.error(`source-gate: unknown step '${only}' (known: ${steps.map((step) => step.name).join(', ')})`);
    return null;
  }
  return selected;
}

function gitOut(root, args) {
  const res = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: gitEnvironment(),
  });
  return { ok: !res.error && res.status === 0, stdout: res.stdout || '' };
}

// A clean checkout whose HEAD is `expected` (any HEAD when `expected` is omitted): { ok, head } or
// { ok: false, reason, detail }.
function checkCheckout(root, expected) {
  const status = gitOut(root, ['status', '--porcelain=v1', '--untracked-files=all']);
  if (!status.ok) {
    return { ok: false, reason: 'checkout-unverified', detail: 'cannot verify git worktree status' };
  }
  if (status.stdout.length > 0) {
    return { ok: false, reason: 'checkout-dirty', detail: 'checkout has uncommitted or untracked changes' };
  }
  const headRes = gitOut(root, ['rev-parse', '--verify', 'HEAD']);
  const head = headRes.ok ? headRes.stdout.trim() : '';
  if (!SHA_RE.test(head)) {
    return { ok: false, reason: 'checkout-unverified', detail: 'cannot resolve checkout HEAD commit' };
  }
  if (expected !== undefined && head !== expected) {
    return { ok: false, reason: 'checkout-mismatch', detail: `checkout HEAD ${head} is not ${expected}` };
  }
  return { ok: true, head };
}

function checkPretagEvidence({ root, evidence = releaseEvidence, github } = {}) {
  const checkout = checkCheckout(root);
  if (!checkout.ok) return { accepted: false, reason: checkout.reason, detail: checkout.detail };
  try {
    const result = evidence({ repo: REPOSITORY, commit: checkout.head, root, github: github || ghAdapter() });
    if (!result || typeof result !== 'object') {
      return { accepted: false, reason: 'checker-error', detail: 'checker returned no result' };
    }
    return { ...result, commit: checkout.head };
  } catch (error) {
    return { accepted: false, reason: 'checker-error', detail: error && error.message ? error.message : String(error) };
  }
}

// The accepted Full-Suite Evidence by step name, or an empty object when the suite must run locally.
function acceptedEvidence(steps, root, { forceLocalSuite, only } = {}) {
  if (forceLocalSuite || only || !steps.some((step) => step.name === SUITE_STEP)) return {};
  const result = checkPretagEvidence({ root });
  if (result.accepted && result.run && Number.isSafeInteger(result.run.id) && Number.isSafeInteger(result.run.attempt) && SHA_RE.test(result.tree || '')) {
    const { id, attempt } = result.run;
    console.error(`source-gate: Full-Suite Evidence accepted (run ${oneLine(id)}, attempt ${oneLine(attempt)}, tree ${oneLine(result.tree)})`);
    return { [SUITE_STEP]: { runId: id, attempt, tree: result.tree, commit: result.commit } };
  }
  const reason = result.accepted ? 'checker-error' : result.reason;
  const detail = result.accepted ? 'checker returned incomplete evidence' : result.detail;
  console.error(`source-gate: Full-Suite Evidence rejected (${oneLine(reason)}): ${oneLine(detail)}`);
  return {};
}

// Evidence is bound to the checkout it was accepted for: a step that changed it voids the stage.
function enforceSameCheckout(stage, root, evidence) {
  const record = evidence[SUITE_STEP];
  if (!record) return stage;
  const checkout = checkCheckout(root, record.commit);
  if (checkout.ok) return stage;
  const reason = `source-gate: the checkout changed while the gate ran (${checkout.reason}): ${checkout.detail}`;
  return { ...stage, verdict: VERDICTS.FAIL, failureReasons: [...stage.failureReasons, reason] };
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.invalid || (!args.stepsFile && !args.version && !args.only)) {
    if (!args.invalid) console.error('usage: source-gate.js --version X.Y.Z [--repo-root <path>] [--force-local-suite] | --only <step-name>');
    return 2;
  }
  const policy = sourceGatePolicy();
  const allSteps = args.stepsFile
    ? JSON.parse(readFileBounded(args.stepsFile).toString('utf8'))
    : defaultSteps(args.root, args.version || '0.0.0', policy.releaseTargetBranch);
  const steps = selectSteps(allSteps, args.only);
  if (!steps) return 2;
  if (!args.version && !args.stepsFile && steps.some((step) => step.name === 'release-parity')) {
    console.error("source-gate: step 'release-parity' needs --version X.Y.Z");
    return 2;
  }
  const evidence = acceptedEvidence(steps, args.root, args);
  const stage = enforceSameCheckout(runSteps(steps, { ...policy, cwd: args.root, evidence }), args.root, evidence);
  if (args.only) stage.only = args.only;
  stage.toolchain = describeToolchain(policy.env, undefined, { cwd: args.root });
  console.log(JSON.stringify(stage, null, 2));
  return stage.verdict === 'PASS' ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { checkPretagEvidence, main };
