'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { snapshot: snapshotTree } = require('./_lib/adapter-journal-sweep');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'install-native-shared-skills.js');
const FAIL = 'FAIL [install-native-shared-skills]: ';
const USAGE = 'usage: install-native-shared-skills.js recover --project-root <dir> [--json]';

const tmpDir = (prefix = 'dhpk-native-shared-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rm = (...dirs) => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
const invoke = (args, cwd = ROOT) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', timeout: 20000 });
const expectCli = (result, status = 0) => assert.strictEqual(result.status, status, `${result.stdout}\n${result.stderr}`);

// The `--hold` producer and its commit/abort resolvers are removed (dhpk
// 0.75.0, #1321): a transaction a 0.72/0.73 installer left held fails closed.
function heldProject(name) {
  const { loadLegacyFixture, restoreTree } = require('./_lib/legacy-journal-fixtures');
  const projectRoot = tmpDir('dhpk-install-native-held-');
  const recording = loadLegacyFixture(name);
  restoreTree(recording.held, projectRoot, { '@@PROJECT@@': projectRoot, '@@SOURCE@@': path.join(projectRoot, '.no-source') });
  return { projectRoot, recording };
}

test('CLI recover fails closed on a held transaction and names the last recovering release', () => {
  for (const name of ['held-v3-install', 'held-v3-install-killed']) {
    const held = heldProject(name);
    try {
      const before = snapshotTree(held.projectRoot, held.projectRoot);
      const result = invoke(['recover', '--project-root', held.projectRoot, '--json']);
      expectCli(result, 1);
      const report = JSON.parse(result.stdout);
      assert.strictEqual(report.ok, false);
      assert.strictEqual(report.code, 'UNSAFE_TRANSACTION');
      assert.match(report.message, /dhpk 0\.74\.x/);
      assert.match(report.message, /--recover/);
      assert.deepStrictEqual(snapshotTree(held.projectRoot, held.projectRoot), before);
    } finally {
      rm(held.projectRoot);
    }
  }
});

test('testCliRecover_projectWithoutJournal_reportsAbsentAndWritesNothing', () => {
  const projectRoot = tmpDir();
  try {
    const text = invoke(['recover', '--project-root', projectRoot]);
    expectCli(text);
    assert.strictEqual(text.stdout, 'install-native-shared-skills: recover: ABSENT\n');
    assert.strictEqual(text.stderr, '');
    const json = invoke(['recover', '--project-root', projectRoot, '--json']);
    expectCli(json);
    assert.strictEqual(json.stdout, '{"ok":true,"state":"ABSENT","code":null,"message":null}\n');
    assert.deepStrictEqual(fs.readdirSync(projectRoot), []);
  } finally {
    rm(projectRoot);
  }
});

test('testCliAction_retiredOrUnknown_failsWithUsageAndWritesNothing', () => {
  const projectRoot = tmpDir();
  const target = ['--project-root', projectRoot];
  const unknownAction = (word) => `unknown action: ${word}; ${USAGE}`;
  const cases = [
    ...['install', 'update', 'uninstall', 'classify', 'commit', 'abort', 'repair']
      .map((word) => [[word, ...target], unknownAction(word)]),
    ...['--source', '--host', '--selected-id', '--update', '--consumer-evidence', '--hold', '--transaction']
      .map((option) => [['recover', ...target, option, 'x'], `unknown argument: ${option}`]),
    [[], USAGE],
    [['--json'], USAGE],
    [target, USAGE],
    [['recover'], USAGE],
    [['recover', '--project-root'], USAGE],
    [['install', '--source', 'x'], unknownAction('install')],
    [['--source', 'x', 'install'], 'unknown argument: --source'],
  ];
  try {
    for (const [args, message] of cases) {
      const label = args.join(' ');
      const result = invoke(args, projectRoot);
      expectCli(result, 1);
      assert.strictEqual(result.stderr, `${FAIL}${message}\n`, label);
      assert.strictEqual(result.stdout, '', label);
      assert.deepStrictEqual(fs.readdirSync(projectRoot), [], label);
    }
  } finally {
    rm(projectRoot);
  }
});

run('native-shared-skill-install');
