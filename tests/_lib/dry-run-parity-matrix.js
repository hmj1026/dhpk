'use strict';

// Dry-run/real-run parity matrix of one project sync surface, run in child
// process shards. Each surface has its own test file to stay under the CI limit.

const { test, assert } = require('./tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ROOT, setup, runLifecycle } = require('./dhpk-install-update-fixtures');
const { snapshotTree } = require('./install-codex-skills-fixtures');

const SURFACE_DIR = { 'codex-sync': '.codex', cursor: '.cursor' };
const SKILL_FOR = { 'codex-sync': 'merge-prep', cursor: 'harness-setup' };

function receiptPath(project, surface) {
  return path.join(project, SURFACE_DIR[surface], '.dhpk-installed.json');
}

function editReceipt(project, surface, change) {
  const file = receiptPath(project, surface);
  const current = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, `${JSON.stringify({ ...current, ...change }, null, 2)}\n`);
}

function firstManagedAgent(project, surface) {
  const agents = JSON.parse(fs.readFileSync(receiptPath(project, surface), 'utf8')).managed_entries.agents;
  return path.join(project, SURFACE_DIR[surface], agents[Object.keys(agents)[0]].destination);
}

function sharedSkillFile(project) {
  return path.join(project, '.agents', 'skills', 'change-verdict', 'SKILL.md');
}

const STATES = {
  absent: null,
  current: () => {},
  oldVersion: (project, surface) => editReceipt(project, surface, { plugin_version: '0.0.1' }),
  needsMigrate: (project, surface) => editReceipt(project, surface, { selectionFingerprint: 'changed' }),
  missingEntry: (project, surface) => fs.rmSync(firstManagedAgent(project, surface), { recursive: true, force: true }),
  editedEntry: (project, surface) => {
    const file = firstManagedAgent(project, surface);
    fs.rmSync(file, { recursive: true, force: true });
    fs.writeFileSync(file, 'local edit\n');
  },
  missingShared: (project) => fs.rmSync(sharedSkillFile(project), { recursive: true, force: true }),
  editedShared: (project) => fs.appendFileSync(sharedSkillFile(project), 'local edit\n'),
  missingLedger: (project) => fs.rmSync(path.join(project, '.agents', '.dhpk-installed.json'), { recursive: true, force: true }),
  invalidReceipt: (project, surface) => fs.writeFileSync(receiptPath(project, surface), '{'),
  missingReceipt: (project, surface) => fs.rmSync(receiptPath(project, surface), { recursive: true, force: true }),
  noAlgorithm: (project, surface) => editReceipt(project, surface, { fingerprint_algorithm: undefined }),
};

// States that only the read commands are checked against.
const READ_ONLY_STATES = {
  staleLock: (project, surface) => fs.writeFileSync(
    path.join(project, '.agents', '.dhpk-install.lock'),
    `{"pid":99999999,"host":"${SURFACE_DIR[surface].slice(1)}"}\n`,
  ),
  removedAgents: (project) => fs.rmSync(path.join(project, '.agents'), { recursive: true, force: true }),
};

// The verdict and exit status that `plan` owes for the outcome of `update --dry-run`.
function planForDryRun(dry) {
  if (dry.exitCode === 2) return ['BLOCKED', 2];
  return dry.reasonCodes.includes('RECONCILIATION_PENDING') ? ['CHANGES_PENDING', 1] : ['READY', 0];
}

// plan against update --dry-run, and status against update --migrate --dry-run,
// each with the options the fixture recorded.
function readCommandMismatches(env, surface, state) {
  const recorded = ['--skill', SKILL_FOR[surface]];
  const dry = runLifecycle(env, [surface, 'update', ...recorded, '--dry-run']);
  const migrate = runLifecycle(env, [surface, 'update', ...recorded, '--migrate', '--dry-run']);
  const plan = runLifecycle(env, [surface, 'plan', ...recorded]);
  const status = runLifecycle(env, [surface, 'status']);
  const found = [];
  const report = (text) => found.push(`${surface} | ${state} | ${text}`);
  const expected = planForDryRun(dry);
  if (plan.verdict !== expected[0] || plan.exitCode !== expected[1]) {
    report(`plan=${plan.verdict}/${plan.exitCode} dry=${expected.join('/')}`);
  }
  if (plan.verdict === 'BLOCKED' && plan.exitCode !== 2) report(`plan is BLOCKED with exit ${plan.exitCode}`);
  const blocked = status.summary.verdict === 'BLOCKED';
  if (blocked !== (migrate.exitCode === 2)) report(`status=${status.summary.verdict} migrate exit=${migrate.exitCode}`);
  if (dry.exitCode === 2 && plan.reasonCodes[0] !== dry.reasonCodes[0]) {
    report(`first code plan=${plan.reasonCodes[0]} dry=${dry.reasonCodes[0]}`);
  }
  if (migrate.exitCode === 2 && status.reasonCodes[0] !== migrate.reasonCodes[0]) {
    report(`first code status=${status.reasonCodes[0]} migrate=${migrate.reasonCodes[0]}`);
  }
  // A locally edited managed file is named the same way by all three.
  if (state === 'editedEntry') {
    const codes = [dry.reasonCodes[0], plan.reasonCodes[0], status.reasonCodes[0]];
    if (codes.some((code) => code !== 'UNOWNED_COLLISION')) report(`codes dry,plan,status=${codes}`);
  }
  // A code with no message of its own shows the installer error and the way out.
  if (state === 'staleLock') {
    for (const [name, result] of [['status', status], ['plan', plan]]) {
      const message = result.diagnostics.find((item) => item.code === result.reasonCodes[0])?.message;
      if (!/stale install lock/.test(message)) report(`${name} message=${message}`);
      const steps = result.remediation.map((entry) => entry.command || '');
      if (!steps.some((step) => step.startsWith('dhpk-install --recover --project-root '))) report(`${name} has no --recover step`);
      if (JSON.stringify(result).includes('dhpk dry-run-')) report(`${name} names the project copy`);
    }
  }
  return found;
}

const CODEX_ACTIONS = {
  install: (surface) => [surface, 'install'],
  'install+skill': (surface) => [surface, 'install', '--skill', SKILL_FOR[surface]],
  update: (surface) => [surface, 'update'],
  'update+migrate': (surface) => [surface, 'update', '--migrate'],
  'update+copy': (surface) => [surface, 'update', '--mode', 'copy'],
  uninstall: (surface) => [surface, 'uninstall'],
  reset: (surface) => [surface, 'update', '--reset'],
};

const CURSOR_ACTIONS = {
  'update+migrate': CODEX_ACTIONS['update+migrate'],
  uninstall: CODEX_ACTIONS.uninstall,
  reset: CODEX_ACTIONS.reset,
};

const ACTIONS = { 'codex-sync': CODEX_ACTIONS, cursor: CURSOR_ACTIONS };

function createBaseFixture(surface) {
  const env = setup(`base-${surface}`);
  const result = runLifecycle(env, [surface, 'install', '--yes', '--skill', SKILL_FOR[surface]]);
  assert.strictEqual(result.exitCode, 0, JSON.stringify(result.diagnostics));
  return env;
}

function projectDigest(project, treeSnapshot = snapshotTree(project)) {
  const tree = String(treeSnapshot)
    .split('\n')
    .filter((line) => !/\.dhpk-installed\.json|\.dhpk-projection-rollback/.test(line))
    .join('\n');
  const receipts = [...Object.keys(SURFACE_DIR).map((surface) => {
    try {
      const { installed_at, transaction_id, reconciliation, ...rest } = JSON.parse(
        fs.readFileSync(receiptPath(project, surface), 'utf8'),
      );
      return JSON.stringify(rest);
    } catch (error) {
      return error.code || 'invalid';
    }
  }), (() => {
    try {
      const { rollback, receiptFingerprint, ...rest } = JSON.parse(
        fs.readFileSync(path.join(project, '.agents', '.dhpk-installed.json'), 'utf8'),
      );
      return JSON.stringify(rest);
    } catch (error) {
      return error.code || 'invalid';
    }
  })()].join('|');
  return `${tree}\n${receipts}`;
}

function summarize(result) {
  const row = Array.isArray(result.rows) ? result.rows[0] : null;
  if (row) {
    return {
      exit: result.exitCode,
      blocked: row.result === 'BLOCKED',
      code: row.reasonCode || null,
      predicted: row.result === 'PLANNED',
      raw: row.result,
    };
  }
  const codes = result.reasonCodes || [];
  return {
    exit: result.exitCode,
    blocked: result.exitCode !== 0 || result.verdict === 'BLOCKED',
    code: codes[0] || null,
    predicted: codes.includes('RECONCILIATION_PENDING'),
    raw: `${result.verdict} ${codes.join(',')}`,
  };
}

function withTempRoot(tmpDir, fn) {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = tmpDir;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
}

function runMatrixShard(surface, shardIndex, shardTotal) {
  let baseFixture = null;
  const mismatches = [];
  let index = 0;
  let ran = 0;
  try {
    for (const state of Object.keys(STATES)) {
      for (const [actionName, buildArgs] of Object.entries(ACTIONS[surface])) {
        const mine = index % shardTotal === shardIndex;
        index += 1;
        if (!mine) continue;
        ran += 1;
        if (!baseFixture) baseFixture = createBaseFixture(surface);
        const env = setup(`p-${surface}-${state}-${actionName}`);
        const tmpDir = path.join(env.root, 'tmp');
        fs.mkdirSync(tmpDir, { recursive: true });
        try {
          if (STATES[state]) {
            fs.cpSync(baseFixture.project, env.project, {
              recursive: true, verbatimSymlinks: true, preserveTimestamps: true,
            });
            STATES[state](env.project, surface);
          }
          const beforeProject = snapshotTree(env.project);
          const beforeHome = snapshotTree(env.home);
          const beforeXdg = snapshotTree(env.xdgState);
          const beforeCompare = projectDigest(env.project, beforeProject);

          const dry = withTempRoot(tmpDir, () => runLifecycle(env, [...buildArgs(surface), '--dry-run']));
          const leftoverTmp = fs.readdirSync(tmpDir);
          const projectMutated = snapshotTree(env.project) !== beforeProject;
          const homeMutated = snapshotTree(env.home) !== beforeHome;
          const xdgMutated = snapshotTree(env.xdgState) !== beforeXdg;

          const real = runLifecycle(env, [...buildArgs(surface), '--yes']);
          const actualChanged = projectDigest(env.project) !== beforeCompare;
          const d = summarize(dry);
          const r = summarize(real);

          if (leftoverTmp.length > 0) mismatches.push(`${surface} | ${state} | ${actionName}: leftover tmp=${leftoverTmp.join(',')}`);
          if (projectMutated) mismatches.push(`${surface} | ${state} | ${actionName}: dry-run mutated project`);
          if (homeMutated) mismatches.push(`${surface} | ${state} | ${actionName}: dry-run mutated home`);
          if (xdgMutated) mismatches.push(`${surface} | ${state} | ${actionName}: dry-run mutated xdgState`);
          if (d.exit !== r.exit || d.blocked !== r.blocked || (r.blocked && d.code !== r.code)) {
            mismatches.push(`${surface} | ${state} | ${actionName}: verdict dry=${d.exit}/${d.raw}/${d.code} real=${r.exit}/${r.raw}/${r.code}`);
          } else if (!r.blocked && d.predicted !== actualChanged) {
            mismatches.push(`${surface} | ${state} | ${actionName}: predicted=${d.predicted} actualChanged=${actualChanged} (dry=${d.raw}; real=${r.raw})`);
          }
        } finally {
          fs.rmSync(env.root, { recursive: true, force: true });
        }
      }
    }
  } finally {
    if (baseFixture) fs.rmSync(baseFixture.root, { recursive: true, force: true });
  }
  assert.ok(ran > 0);
  assert.deepStrictEqual(mismatches, []);
}

function runReadCommandStates(surface, shardIndex, shardTotal) {
  const states = Object.entries({ ...STATES, ...READ_ONLY_STATES })
    .filter((_, index) => index % shardTotal === shardIndex);
  const baseFixture = createBaseFixture(surface);
  const mismatches = [];
  try {
    for (const [state, change] of states) {
      const env = setup(`r-${surface}-${state}`);
      try {
        if (change) {
          fs.cpSync(baseFixture.project, env.project, {
            recursive: true, verbatimSymlinks: true, preserveTimestamps: true,
          });
          change(env.project, surface);
        }
        mismatches.push(...readCommandMismatches(env, surface, state));
      } finally {
        fs.rmSync(env.root, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(baseFixture.root, { recursive: true, force: true });
  }
  assert.deepStrictEqual(mismatches, []);
}

function runChildShard(entryFile, shardIndex, shardTotal) {
  const childTmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `dhpk-parity-s${shardIndex}-`));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entryFile], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: childTmp, DHPK_PARITY_SHARD: `${shardIndex}/${shardTotal}` },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      fs.rmSync(childTmp, { recursive: true, force: true });
      reject(error);
    });
    child.on('close', (code) => {
      fs.rmSync(childTmp, { recursive: true, force: true });
      if (code === 0) resolve();
      else reject(new Error(`shard ${shardIndex}/${shardTotal} exited ${code}\n${stdout}\n${stderr}`));
    });
  });
}

// `entryFile` is the calling test file: each child process runs it again, so a
// child runs a shard of that file only. Returns false in a child, where the
// caller must register no other test.
function registerSharded(name, entryFile, runShard) {
  if (process.env.DHPK_PARITY_SHARD) {
    const [shardIndex, shardTotal] = process.env.DHPK_PARITY_SHARD.split('/').map(Number);
    test(`parity shard ${shardIndex}/${shardTotal}`, () => runShard(shardIndex, shardTotal));
    return false;
  }
  test(name, async () => {
    const shards = Math.min(4, Math.max(2, os.availableParallelism ? os.availableParallelism() : 2));
    await Promise.all(Array.from({ length: shards }, (_, index) => runChildShard(entryFile, index, shards)));
  });
  return true;
}

// The dry run against the real run, over states and actions of one surface.
function registerParityMatrix(surface, entryFile) {
  return registerSharded(
    'dry-run matches the real run across states and actions without mutating state',
    entryFile,
    (shardIndex, shardTotal) => runMatrixShard(surface, shardIndex, shardTotal),
  );
}

// `status` and `plan` against the dry run, over every state of one surface.
function registerReadCommandParity(surface, entryFile) {
  return registerSharded(
    'status and plan agree with update --dry-run',
    entryFile,
    (shardIndex, shardTotal) => runReadCommandStates(surface, shardIndex, shardTotal),
  );
}

module.exports = { editReceipt, withTempRoot, registerParityMatrix, registerReadCommandParity };
