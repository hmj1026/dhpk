'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { zipOf } = require('./_lib/zip-of');
const { FULL_SHARD_COUNT } = require('../scripts/lib/ci-plan');
const { checkPretagEvidence } = require('../scripts/release/source-gate');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'release', 'source-gate.js');
const REPO = 'hmj1026/dhpk';

function writeExecutable(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

function mkEvidenceTables({ commit, tree, rejectReason }) {
  const prHead = 'c'.repeat(40);
  const synthetic = 'd'.repeat(40);
  const planTree = rejectReason === 'tree-mismatch' ? 'a'.repeat(40) : tree;
  const planMode = rejectReason === 'plan-not-full' ? 'light' : 'full';
  const page = (endpoint) => `${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=1`;
  const artifacts = [
    { id: 6000, name: 'dhpk-ci-plan-700-2', expired: false },
    ...Array.from({ length: FULL_SHARD_COUNT }, (_, i) => ({
      id: 6001 + i, name: `dhpk-test-timing-700-2-shard-${i}`, expired: false,
    })),
  ];
  const jsonTable = {
    [page(`repos/${REPO}/commits/${commit}/pulls`)]: rejectReason === 'no-release-pr' ? [] : [{
      number: 33, merged_at: '2026-12-16T01:45:49Z',
      base: { ref: 'main' },
      head: { ref: 'develop', sha: prHead, repo: { full_name: REPO } },
      merge_commit_sha: commit,
    }],
    [page(`repos/${REPO}/actions/runs?head_sha=${prHead}`)]: {
      total_count: 1,
      workflow_runs: [{
        id: 700, name: 'CI', head_sha: prHead, status: 'completed', conclusion: 'success',
        run_attempt: 2, path: '.github/workflows/ci.yml', event: 'pull_request',
        head_branch: 'develop', repository: { full_name: REPO },
        head_repository: { full_name: REPO }, html_url: `https://github.com/${REPO}/actions/runs/700`,
      }],
    },
    [page(`repos/${REPO}/actions/runs/700/artifacts`)]: { total_count: artifacts.length, artifacts },
  };
  const bytesTable = {
    [`repos/${REPO}/actions/artifacts/6000/zip`]: zipOf({
      'ci-plan.json': JSON.stringify({
        mode: planMode,
        identities: { headSha: prHead, checkoutSha: synthetic, checkoutTree: planTree, baseRef: 'main' },
      }),
    }).toString('base64'),
  };
  for (let i = 0; i < FULL_SHARD_COUNT; i += 1) {
    const timing = {
      file: `t${i}.test.js`, duration_ms: 10, status: 'PASS',
      assertions: { status: 'OBSERVED', total: 1, passed: 1, failed: 0, skipped: 0 },
    };
    bytesTable[`repos/${REPO}/actions/artifacts/${6001 + i}/zip`] = zipOf({
      'dhpk-test-timing.json': JSON.stringify({
        schema: 'dhpk.test-timing.v1',
        source_commit: synthetic,
        source_tree: tree,
        ci: { run_id: '700', run_attempt: '2', head_sha: prHead },
        runner: { command: 'node tests/run-all.js', jobs: 4, mode: 'parallel', shard_index: i, shard_count: FULL_SHARD_COUNT },
        duration_ms: 10,
        totals: { files: 1, failed: 0 },
        suites: {
          smoke: { status: 'OBSERVED', files: 0, assertions: { total: 0, passed: 0, failed: 0, skipped: 0 } },
          full_suite: { status: 'OBSERVED', files: 1, assertions: { total: 1, passed: 1, failed: 0, skipped: 0 } },
        },
        files: [timing],
        jobs: [{ worker_index: 0, duration_ms: 10, status: 'PASS', files: [timing] }],
      }),
    }).toString('base64');
  }
  return { jsonTable, bytesTable };
}

function writeGhStub({ bin, ghLog, ghExitCode, jsonTable, bytesTable }) {
  writeExecutable(path.join(bin, 'gh'), `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify({
  args: process.argv.slice(2),
  hasGhRepo: Object.hasOwn(process.env, 'GH_REPO'),
  hasGhHost: Object.hasOwn(process.env, 'GH_HOST'),
}) + '\\n');
if (${ghExitCode} !== 0) { process.stderr.write('not logged in\\n'); process.exit(${ghExitCode}); }
const endpoint = process.argv[3];
const jsonTable = ${JSON.stringify(jsonTable)};
const bytesTable = ${JSON.stringify(bytesTable)};
if (Object.hasOwn(jsonTable, endpoint)) { process.stdout.write(JSON.stringify(jsonTable[endpoint])); process.exit(0); }
if (Object.hasOwn(bytesTable, endpoint)) { process.stdout.write(Buffer.from(bytesTable[endpoint], 'base64')); process.exit(0); }
process.stderr.write('not found: ' + endpoint + '\\n');
process.exit(1);
`);
}

function mkEvidenceGateFixture({ rejectReason = null, ghExitCode = 0, withGh = true } = {}) {
  const base = fs.realpathSync(makeTempDir('dhpk-source-gate-evidence-'));
  const root = path.join(base, 'repo');
  const probe = path.join(base, 'suite-ran.txt');
  const ghLog = path.join(base, 'gh-calls.jsonl');
  const bin = path.join(base, 'bin');

  fs.mkdirSync(path.join(root, 'scripts', 'ci'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts', 'release'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'ci', 'validate-changelog-fragments.js'), '');
  fs.writeFileSync(path.join(root, 'scripts', 'release', 'prepare-release.js'), '');
  writeExecutable(
    path.join(root, 'scripts', 'ci', 'run-bounded-node-test.sh'),
    `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(probe)}, 'ran');\n`,
  );
  writeExecutable(path.join(bin, 'openspec'), '#!/bin/sh\nexit 0\n');
  for (let i = 0; i < FULL_SHARD_COUNT; i += 1) {
    fs.writeFileSync(path.join(root, 'tests', `t${i}.test.js`), '// fixture\n');
  }
  const git = (...args) => {
    const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  git('add', 'scripts', 'tests');
  git('commit', '--no-verify', '-qm', 'release');
  const commit = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  if (withGh) writeGhStub({ bin, ghLog, ghExitCode, ...mkEvidenceTables({ commit, tree, rejectReason }) });

  const env = { ...process.env, PATH: [bin, process.env.PATH || ''].filter(Boolean).join(path.delimiter) };
  delete env.CI;
  delete env.DHPK_RELEASE_TARGET_BRANCH;
  return { base, root, probe, ghLog, bin, commit, tree, env, git };
}

test('source-gate accepts Full-Suite Evidence on a clean checkout and skips local repository-tests', () => {
  const fx = mkEvidenceGateFixture();
  try {
    const res = spawnSync(process.execPath, [CLI, '--version', '1.0.0', '--repo-root', fx.root], {
      encoding: 'utf8', env: fx.env,
    });
    assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.ok(!fs.existsSync(fx.probe), 'local repository-tests must not run when evidence is accepted');
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'PASS');
    assert.strictEqual(stage.commands.length, 4);
    assert.strictEqual(stage.commands[0].exitCode, 0);
    assert.strictEqual(stage.commands[1].exitCode, 0);
    assert.strictEqual(stage.commands[2].status, 'SATISFIED_BY_EVIDENCE');
    assert.strictEqual(stage.commands[2].exitCode, null);
    assert.deepStrictEqual(stage.commands[2].evidence, { runId: 700, attempt: 2, tree: fx.tree, commit: fx.commit });
    assert.strictEqual(stage.commands[2].step, 'repository-tests');
    assert.strictEqual(stage.commands[3].exitCode, 0);
  } finally {
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
});

test('source-gate prints the rejection reason and falls back to local repository-tests', () => {
  const fx = mkEvidenceGateFixture({ rejectReason: 'tree-mismatch' });
  try {
    const res = spawnSync(process.execPath, [CLI, '--version', '1.0.0', '--repo-root', fx.root], {
      encoding: 'utf8', env: fx.env,
    });
    assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, /tree-mismatch/);
    assert.strictEqual(fs.readFileSync(fx.probe, 'utf8'), 'ran');
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.verdict, 'PASS');
    assert.strictEqual(stage.commands[2].exitCode, 0);
  } finally {
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
});

test('source-gate falls back to local repository-tests when gh is missing, fails, or checker throws', () => {
  const noGh = mkEvidenceGateFixture({ withGh: false });
  try {
    const gitDir = path.dirname(spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim());
    const env = { ...noGh.env, PATH: [noGh.bin, path.dirname(process.execPath), gitDir].join(path.delimiter) };
    const res = spawnSync(process.execPath, [CLI, '--version', '1.0.0', '--repo-root', noGh.root], {
      encoding: 'utf8', env,
    });
    assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, /github-unavailable/);
    assert.strictEqual(fs.readFileSync(noGh.probe, 'utf8'), 'ran');
  } finally {
    fs.rmSync(noGh.base, { recursive: true, force: true });
  }

  const failedGh = mkEvidenceGateFixture({ ghExitCode: 1 });
  try {
    const res = spawnSync(process.execPath, [CLI, '--version', '1.0.0', '--repo-root', failedGh.root], {
      encoding: 'utf8', env: failedGh.env,
    });
    assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, /github-unavailable/);
    assert.strictEqual(fs.readFileSync(failedGh.probe, 'utf8'), 'ran');
  } finally {
    fs.rmSync(failedGh.base, { recursive: true, force: true });
  }

  const throwingFx = mkEvidenceGateFixture();
  try {
    const outcome = checkPretagEvidence({
      root: throwingFx.root,
      evidence: () => { throw new Error('unexpected checker crash'); },
    });
    assert.strictEqual(outcome.accepted, false);
    assert.strictEqual(outcome.reason, 'checker-error');
    assert.match(outcome.detail, /unexpected checker crash/);
  } finally {
    fs.rmSync(throwingFx.base, { recursive: true, force: true });
  }
});

test('source-gate --force-local-suite and --only repository-tests never ask the checker', () => {
  const fx = mkEvidenceGateFixture();
  try {
    const forced = spawnSync(process.execPath, [CLI, '--version', '1.0.0', '--repo-root', fx.root, '--force-local-suite'], {
      encoding: 'utf8', env: fx.env,
    });
    assert.strictEqual(forced.status, 0, forced.stderr);
    assert.strictEqual(fs.readFileSync(fx.probe, 'utf8'), 'ran');
    assert.ok(!fs.existsSync(fx.ghLog), '--force-local-suite must never call gh');

    fs.rmSync(fx.probe);
    const only = spawnSync(process.execPath, [CLI, '--only', 'repository-tests', '--repo-root', fx.root], {
      encoding: 'utf8', env: fx.env,
    });
    assert.strictEqual(only.status, 0, only.stderr);
    assert.strictEqual(fs.readFileSync(fx.probe, 'utf8'), 'ran');
    assert.ok(!fs.existsSync(fx.ghLog), '--only repository-tests must never call gh');

    const usage = spawnSync(process.execPath, [CLI], { encoding: 'utf8' });
    assert.strictEqual(usage.status, 2);
    assert.match(usage.stderr, /--force-local-suite/);
  } finally {
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
});

test('dirty checkout does not accept evidence', () => {
  const fx = mkEvidenceGateFixture();
  try {
    fs.writeFileSync(path.join(fx.root, 'untracked.txt'), 'dirty\n');
    const dirtyRes = spawnSync(process.execPath, [CLI, '--version', '1.0.0', '--repo-root', fx.root], {
      encoding: 'utf8', env: fx.env,
    });
    assert.strictEqual(dirtyRes.status, 0, dirtyRes.stderr);
    assert.match(dirtyRes.stderr, /checkout-dirty/);
    assert.ok(!fs.existsSync(fx.ghLog), 'dirty checkout must reject before calling gh');
    assert.strictEqual(fs.readFileSync(fx.probe, 'utf8'), 'ran');
  } finally {
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
});

function runStepsFile(fx, steps, env = fx.env) {
  const stepsFile = path.join(fx.base, 'steps.json');
  fs.writeFileSync(stepsFile, JSON.stringify(steps));
  const res = spawnSync(process.execPath, [CLI, '--steps-file', stepsFile, '--repo-root', fx.root], {
    encoding: 'utf8', env,
  });
  return { res, stage: res.stdout ? JSON.parse(res.stdout) : null };
}

const suiteStep = (fx) => ({ name: 'repository-tests', cmd: path.join(fx.root, 'scripts', 'ci', 'run-bounded-node-test.sh'), args: [] });

test('a step that changes the checkout after evidence was accepted turns the stage into FAIL', () => {
  const mutations = {
    commit: { cmd: 'git', args: ['commit', '--no-verify', '--allow-empty', '-qm', 'later'], reason: /checkout-mismatch.*HEAD/ },
    untracked: {
      cmd: process.execPath,
      args: ['-e', "require('node:fs').writeFileSync('late.txt', 'x')"],
      reason: /checkout-dirty/,
    },
  };
  for (const [name, mutation] of Object.entries(mutations)) {
    const fx = mkEvidenceGateFixture();
    try {
      const { res, stage } = runStepsFile(fx, [suiteStep(fx), { name: `mutate-${name}`, cmd: mutation.cmd, args: mutation.args }]);
      assert.ok(!fs.existsSync(fx.probe), 'evidence must have been accepted');
      assert.strictEqual(res.status, 1, `${name}: ${res.stdout}\n${res.stderr}`);
      assert.strictEqual(stage.verdict, 'FAIL');
      assert.strictEqual(stage.commands[0].status, 'SATISFIED_BY_EVIDENCE');
      assert.match(stage.failureReasons.join('\n'), mutation.reason);
    } finally {
      fs.rmSync(fx.base, { recursive: true, force: true });
    }
  }
});

test('evidence carried by step data never satisfies repository-tests', () => {
  const fx = mkEvidenceGateFixture({ ghExitCode: 1 });
  try {
    const forged = {
      name: 'repository-tests', cmd: 'false', args: [],
      evidence: { runId: 700, attempt: 2, tree: fx.tree, commit: fx.commit },
    };
    const { res, stage } = runStepsFile(fx, [forged]);
    assert.strictEqual(res.status, 1, `${res.stdout}\n${res.stderr}`);
    assert.strictEqual(stage.verdict, 'FAIL');
    assert.strictEqual(stage.commands[0].exitCode, 1);
  } finally {
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
});

test('every gh call pins the github.com host', () => {
  const fx = mkEvidenceGateFixture();
  try {
    const res = spawnSync(process.execPath, [CLI, '--version', '1.0.0', '--repo-root', fx.root], {
      encoding: 'utf8', env: fx.env,
    });
    assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const calls = fs.readFileSync(fx.ghLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(calls.length > 0);
    for (const call of calls) {
      const at = call.args.indexOf('--hostname');
      assert.ok(at > 0 && call.args[at + 1] === 'github.com', `no pinned host in: ${call.args.join(' ')}`);
    }
  } finally {
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
});

test('GIT_DIR and GIT_WORK_TREE pointing at a clean repository do not hide a dirty checkout', () => {
  const fx = mkEvidenceGateFixture();
  const other = path.join(fx.base, 'other');
  try {
    fs.mkdirSync(other);
    const otherGit = (...args) => {
      const r = spawnSync('git', ['-C', other, ...args], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
    };
    otherGit('init', '-q');
    otherGit('-c', 'user.email=t@example.invalid', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '--allow-empty', '-qm', 'clean');
    fs.writeFileSync(path.join(fx.root, 'untracked.txt'), 'dirty\n');
    const env = { ...fx.env, GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other };
    const res = spawnSync(process.execPath, [CLI, '--version', '1.0.0', '--repo-root', fx.root], {
      encoding: 'utf8', env,
    });
    assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, /checkout-dirty/);
    assert.ok(!fs.existsSync(fx.ghLog), 'a dirty root must reject before calling gh');
  } finally {
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
});

test('GH_REPO and GH_HOST do not redirect the checker or leak into the gh child process', () => {
  const fx = mkEvidenceGateFixture();
  try {
    const env = { ...fx.env, GH_REPO: 'attacker/evil', GH_HOST: 'evil.example.invalid' };
    const res = spawnSync(process.execPath, [CLI, '--version', '1.0.0', '--repo-root', fx.root], {
      encoding: 'utf8', env,
    });
    assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.ok(!fs.existsSync(fx.probe));
    const calls = fs.readFileSync(fx.ghLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(calls.length > 0);
    for (const call of calls) {
      assert.strictEqual(call.hasGhRepo, false, 'gh must not inherit GH_REPO');
      assert.strictEqual(call.hasGhHost, false, 'gh must not inherit GH_HOST');
      assert.ok(!call.args.join(' ').includes('attacker/evil'), `unexpected repo in args: ${call.args.join(' ')}`);
      assert.ok(call.args[1].startsWith(`repos/${REPO}/`), `expected fixed repo endpoint, got ${call.args[1]}`);
    }
  } finally {
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
});

test('a local file or environment variable cannot satisfy repository-tests', () => {
  const fx = mkEvidenceGateFixture({ ghExitCode: 1 });
  try {
    fs.writeFileSync(path.join(fx.root, 'ci-plan.json'), JSON.stringify({ mode: 'full' }));
    fs.writeFileSync(path.join(fx.root, 'full-suite-evidence.json'), JSON.stringify({ accepted: true, runId: 700 }));
    fx.git('add', 'ci-plan.json', 'full-suite-evidence.json');
    fx.git('commit', '--no-verify', '-qm', 'add fake evidence');
    const env = {
      ...fx.env,
      DHPK_FULL_SUITE_EVIDENCE: 'accepted',
      FULL_SUITE_EVIDENCE: 'true',
      CI_EVIDENCE_ACCEPTED: '1',
    };
    const res = spawnSync(process.execPath, [CLI, '--version', '1.0.0', '--repo-root', fx.root], {
      encoding: 'utf8', env,
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(fs.readFileSync(fx.probe, 'utf8'), 'ran');
    const stage = JSON.parse(res.stdout);
    assert.strictEqual(stage.commands[2].exitCode, 0);
  } finally {
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
});

run('pretag-suite-evidence');
