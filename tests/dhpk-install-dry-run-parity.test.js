'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const {
  ROOT, setup, runLifecycle, updateAll,
} = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const { PLUGIN_LIST_QUERY } = require('./_lib/dhpk-install-probe-stub');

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

function runMatrixShard(shardIndex, shardTotal) {
  const suites = [
    ['codex-sync', CODEX_ACTIONS],
    ['cursor', CURSOR_ACTIONS],
  ];
  const baseFixtures = {};
  const mismatches = [];
  let index = 0;
  let ran = 0;
  try {
    for (const [surface, actions] of suites) {
      for (const state of Object.keys(STATES)) {
        for (const [actionName, buildArgs] of Object.entries(actions)) {
          const mine = index % shardTotal === shardIndex;
          index += 1;
          if (!mine) continue;
          ran += 1;
          if (!baseFixtures[surface]) baseFixtures[surface] = createBaseFixture(surface);
          const env = setup(`p-${surface}-${state}-${actionName}`);
          const tmpDir = path.join(env.root, 'tmp');
          fs.mkdirSync(tmpDir, { recursive: true });
          try {
            if (STATES[state]) {
              fs.cpSync(baseFixtures[surface].project, env.project, {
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
    }
  } finally {
    for (const fixture of Object.values(baseFixtures)) {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
  assert.ok(ran > 0);
  assert.deepStrictEqual(mismatches, []);
}

function runChildShard(shardIndex, shardTotal) {
  const childTmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `dhpk-parity-s${shardIndex}-`));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename], {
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

if (process.env.DHPK_PARITY_SHARD) {
  const [shardIndex, shardTotal] = process.env.DHPK_PARITY_SHARD.split('/').map(Number);
  test(`parity shard ${shardIndex}/${shardTotal}`, () => runMatrixShard(shardIndex, shardTotal));
} else {
  test('dry-run matches the real run across states and actions without mutating state', async () => {
    const shards = Math.min(4, Math.max(2, os.availableParallelism ? os.availableParallelism() : 2));
    await Promise.all(Array.from({ length: shards }, (_, index) => runChildShard(index, shards)));
  });

  test('dry-run remediation quotes --project-root identically with and without spaces', () => {
    for (const dirName of ['plain-project', "space's project dir"]) {
      const env = setup('quote');
      env.project = path.join(env.root, dirName);
      fs.mkdirSync(path.join(env.project, '.git'), { recursive: true });
      try {
        const installed = runLifecycle(env, ['cursor', 'install', '--yes']);
        assert.strictEqual(installed.exitCode, 0, JSON.stringify(installed.diagnostics));
        editReceipt(env.project, 'cursor', { selectionFingerprint: 'changed' });

        const dry = runLifecycle(env, ['cursor', 'update', '--dry-run']);
        const real = runLifecycle(env, ['cursor', 'update', '--yes']);

        assert.strictEqual(dry.exitCode, 2, dirName);
        assert.strictEqual(real.exitCode, 2, dirName);
        assert.deepStrictEqual(dry.remediation, real.remediation, dirName);
        assert.deepStrictEqual(dry.reasonCodes, real.reasonCodes, dirName);
        assert.match(dry.installer.stdout[0] || '', /temporary copy.*unchanged/i, dirName);
        assert.ok(!JSON.stringify(dry).includes('dhpk dry-run-'), JSON.stringify(dry));
      } finally {
        fs.rmSync(env.root, { recursive: true, force: true });
      }
    }
  });

  test('dry-run in a project overlapping source checkout matches real run', () => {
    const env = setup('overlap');
    const source = path.join(env.root, 'source-checkout');
    for (const entry of ['.claude-plugin', 'agent-traps', 'agents', 'codex', 'cursor', 'docs', 'manifests', 'package.json', 'rules', 'scripts', 'skills']) {
      fs.cpSync(path.join(ROOT, entry), path.join(source, entry), { recursive: true, verbatimSymlinks: true });
    }
    env.project = path.join(source, 'nested-project');
    fs.mkdirSync(path.join(env.project, '.git'), { recursive: true });
    try {
      const before = snapshotTree(env.project);
      const dry = runLifecycle(env, ['codex-sync', 'install', '--source', source, '--dry-run']);
      assert.strictEqual(snapshotTree(env.project), before);
      const real = runLifecycle(env, ['codex-sync', 'install', '--source', source, '--yes']);

      assert.strictEqual(dry.exitCode, real.exitCode);
      assert.strictEqual(dry.exitCode, 0, JSON.stringify(dry.diagnostics));
      assert.strictEqual(fs.existsSync(path.join(env.project, '.agents', 'skills')), false);
      assert.ok(dry.installer.stdout.some((line) => /overlaps the canonical source checkout/.test(line)));
      assert.deepStrictEqual(dry.counts, real.counts);
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });

  test('dry-run probes Codex CLI in the real project root and hits update --all cache', () => {
    const env = setup('codex-cwd');
    const log = path.join(env.root, 'codex-cwd.log');
    fs.writeFileSync(path.join(env.binDir, 'codex'), [
      '#!/bin/sh',
      `printf '%s\\t%s\\t%s\\tlogged\\n' "$*" "$(pwd)" "\${DHPK_HARNESS_KIND:-}" >> "${log}"`,
      'if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then',
      '  printf \'{"installed":[]}\\n\'',
      '  exit 0',
      'fi',
      'if [ "$1" = "debug" ] && [ "$2" = "prompt-input" ]; then',
      '  printf \'%s\\n\' \'[{"type":"message","content":[{"type":"input_text","text":"<skills_instructions>\\n### Skill roots\\n### Available skills\\n</skills_instructions>"}]}]\'',
      '  exit 0',
      'fi',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
    env.path = `${env.binDir}:/usr/bin:/bin`;
    try {
      const single = runLifecycle(env, ['codex-sync', 'install', '--dry-run']);
      assert.strictEqual(single.exitCode, 0, JSON.stringify(single.diagnostics));
      const singleLines = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split('\t'));
      assert.strictEqual(singleLines.length, 1);
      assert.strictEqual(singleLines[0][0], PLUGIN_LIST_QUERY);
      assert.strictEqual(singleLines[0][1], env.project);

      fs.writeFileSync(log, '');
      assert.strictEqual(runLifecycle(env, ['codex-sync', 'install', '--yes']).exitCode, 0);
      fs.writeFileSync(log, '');

      const report = updateAll(env);
      assert.strictEqual(report.exitCode, 0, JSON.stringify(report.rows));
      const allLines = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split('\t'));
      const pluginListCalls = allLines.filter(([cmd]) => cmd === PLUGIN_LIST_QUERY);
      assert.strictEqual(pluginListCalls.length, 1, JSON.stringify(allLines));
      assert.strictEqual(pluginListCalls[0][1], env.project);
      assert.strictEqual(pluginListCalls[0][2], '');
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });

  test('project-sync-copy handles sockets, symlinks, unavailable tmpdir, and untrusted tmpdir', async () => {
    const { withProjectCopy } = require('../scripts/lib/project-sync-copy');
    const env = setup('copy-modes');
    try {
      assert.strictEqual(runLifecycle(env, ['codex-sync', 'install', '--yes']).exitCode, 0);
      const outsideTarget = path.join(env.root, 'outside.txt');
      fs.writeFileSync(outsideTarget, 'keep-me\n');
      const linkInCodex = path.join(env.project, '.codex', 'external-link');
      fs.symlinkSync(outsideTarget, linkInCodex);
      const socketPath = path.join(env.project, '.codex', 'test.sock');

      const server = net.createServer();
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolve);
      });
      try {
        assert.strictEqual(fs.lstatSync(socketPath).isSocket(), true);
        const insideResult = withProjectCopy(env.project, (copyRoot) => {
          const boxStat = fs.statSync(path.dirname(copyRoot));
          const copyStat = fs.statSync(copyRoot);
          assert.strictEqual(boxStat.mode & 0o777, 0o700);
          assert.strictEqual(copyStat.mode & 0o777, 0o700);
          assert.strictEqual(fs.existsSync(path.join(copyRoot, '.codex', 'test.sock')), false);
          assert.strictEqual(fs.lstatSync(path.join(copyRoot, '.codex', 'external-link')).isSymbolicLink(), true);
          assert.strictEqual(fs.readlinkSync(path.join(copyRoot, '.codex', 'external-link')), outsideTarget);
          return { ok: true };
        });
        assert.strictEqual(insideResult.changed, false);
        assert.strictEqual(fs.readFileSync(outsideTarget, 'utf8'), 'keep-me\n');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }

      const innerTmp = path.join(env.project, '.tmp');
      fs.mkdirSync(innerTmp, { recursive: true });
      const untrusted = withTempRoot(innerTmp, () => runLifecycle(env, ['codex-sync', 'update', '--dry-run']));
      assert.strictEqual(untrusted.exitCode, 2);
      assert.strictEqual(untrusted.verdict, 'BLOCKED');
      assert.ok(untrusted.reasonCodes[0], JSON.stringify(untrusted));
      assert.deepStrictEqual(fs.readdirSync(innerTmp), []);

      const missingTmp = path.join(env.root, 'no-such-tmp');
      const unavailable = withTempRoot(missingTmp, () => runLifecycle(env, ['codex-sync', 'update', '--dry-run']));
      assert.strictEqual(unavailable.exitCode, 2);
      assert.strictEqual(unavailable.verdict, 'BLOCKED');
      assert.strictEqual(unavailable.reasonCodes[0], untrusted.reasonCodes[0]);
      assert.match(unavailable.diagnostics[0].message, /no-such-tmp|ENOENT/i);
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });

  test('dry-run in a project with a 0555 directory matches real run and cleans TMPDIR', () => {
    const env = setup('readonly-dir');
    const tmpDir = path.join(env.root, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const ownDir = path.join(env.project, '.claude', 'skills', 'own');
    try {
      assert.strictEqual(runLifecycle(env, ['codex-sync', 'install', '--yes']).exitCode, 0);
      fs.mkdirSync(ownDir, { recursive: true });
      fs.writeFileSync(path.join(ownDir, 'SKILL.md'), '# own\n');
      fs.chmodSync(ownDir, 0o555);

      const dry = withTempRoot(tmpDir, () => runLifecycle(env, ['codex-sync', 'update', '--dry-run']));
      assert.deepStrictEqual(fs.readdirSync(tmpDir), []);
      const real = runLifecycle(env, ['codex-sync', 'update', '--yes']);
      assert.strictEqual(dry.exitCode, real.exitCode, JSON.stringify(dry));
      assert.strictEqual(dry.exitCode, 0, JSON.stringify(dry.diagnostics));
      assert.deepStrictEqual(dry.reasonCodes, real.reasonCodes);
    } finally {
      try { fs.chmodSync(ownDir, 0o755); } catch (_) { /* ignore */ }
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });

  test('copy error hides temporary path and unexpected installer errors are rethrown', () => {
    const env = setup('copy-error-rethrow');
    const tmpDir = path.join(env.root, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const ownDir = path.join(env.project, '.claude', 'skills', 'own');
    const secret = path.join(ownDir, 'secret');
    try {
      assert.strictEqual(runLifecycle(env, ['codex-sync', 'install', '--yes']).exitCode, 0);
      fs.mkdirSync(ownDir, { recursive: true });
      fs.writeFileSync(secret, 'hidden\n');
      fs.chmodSync(secret, 0o000);

      const copyBlocked = withTempRoot(tmpDir, () => runLifecycle(env, ['codex-sync', 'update', '--dry-run']));
      assert.strictEqual(copyBlocked.exitCode, 2);
      assert.strictEqual(copyBlocked.verdict, 'BLOCKED');
      assert.deepStrictEqual(copyBlocked.reasonCodes, ['DRY_RUN_COPY_FAILED']);
      assert.ok(!copyBlocked.diagnostics[0].message.includes('dhpk dry-run-'), copyBlocked.diagnostics[0].message);
      assert.deepStrictEqual(fs.readdirSync(tmpDir), []);

      fs.chmodSync(secret, 0o644);
      const { withProjectCopy } = require('../scripts/lib/project-sync-copy');
      assert.throws(
        () => withTempRoot(tmpDir, () => withProjectCopy(env.project, () => {
          fs.chmodSync(tmpDir, 0o555);
          return { ok: true };
        })),
        (err) => err && err.code === 'DRY_RUN_COPY_FAILED' && !err.message.includes('dhpk dry-run-'),
      );
      fs.chmodSync(tmpDir, 0o755);

      const { SimulatedCrash } = require('../scripts/lib/projection-journal');
      const installerHooks = {
        afterStep(step) {
          if (step === 2) throw new SimulatedCrash(step);
        },
        rethrow: () => true,
      };
      for (const args of [
        ['codex-sync', 'update', '--dry-run'],
        ['codex-sync', 'update', '--reset', '--dry-run'],
        ['codex-sync', 'update', '--yes'],
      ]) {
        assert.throws(() => runLifecycle(env, args, { installerHooks }), (err) => err instanceof SimulatedCrash, args.join(' '));
      }
    } finally {
      try { fs.chmodSync(tmpDir, 0o755); } catch (_) { /* ignore */ }
      try { fs.chmodSync(secret, 0o644); } catch (_) { /* ignore */ }
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });

  test('a project root that is not a physical directory is BLOCKED in the dry run as in the real run', () => {
    const env = setup('root-kind');
    const file = path.join(env.root, 'some-file');
    const link = path.join(env.root, 'link');
    const dangling = path.join(env.root, 'dangling');
    const missing = path.join(env.root, 'missing');
    fs.writeFileSync(file, 'keep\n');
    fs.symlinkSync(env.project, link);
    fs.symlinkSync(missing, dangling);
    const install = ['install'];
    const reset = ['update', '--reset'];
    const cases = [file, path.join(file, 'below'), missing, dangling, link].map((project) => [project, install]);
    try {
      for (const surface of ['codex-sync', 'cursor']) {
        assert.strictEqual(runLifecycle(env, [surface, 'install', '--mode', 'copy', '--yes']).exitCode, 0);
        for (const [project, action] of [...cases, [link, ['update']], [link, ['uninstall']], [link, reset]]) {
          const at = { ...env, project };
          const label = `${surface} ${action.join(' ')} ${path.relative(env.root, project)}`;
          const dry = runLifecycle(at, [surface, ...action, '--yes', '--dry-run']);
          const real = runLifecycle(at, [surface, ...action, '--yes']);
          assert.deepStrictEqual([dry.exitCode, dry.verdict], [2, 'BLOCKED'], `dry ${label}`);
          assert.deepStrictEqual([real.exitCode, real.verdict], [2, 'BLOCKED'], `real ${label}`);
        }
      }
      assert.strictEqual(fs.readFileSync(file, 'utf8'), 'keep\n');
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });

  test('legacy preview predictor is removed and unreferenced', () => {
    const legacy = `dhpk-install-${'preview'}`;
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'scripts', 'lib', `${legacy}.js`)), false);
    const git = spawnSync('git', ['grep', '-l', legacy], { cwd: ROOT, encoding: 'utf8' });
    assert.strictEqual(git.status, 1, `unexpected references:\n${git.stdout}`);
  });
}

run('dhpk-install-dry-run-parity');
