'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const REPO = path.resolve(__dirname, '../..');
const LAUNCHER_OK = [
  '#!/usr/bin/env bash',
  'root="$(cd "$(dirname "$0")/.." && pwd)"',
  'case "$3" in agent-plugin) n=dhpk-agent;; cursor-plugin) n=dhpk-cursor;; agy-plugin) n=dhpk-agy;; esac',
  'mkdir -p "$root/dist/on-demand/$n"',
  'printf \'{"surface":"%s"}\\n\' "$3" > "$root/dist/on-demand/$n/built.json"',
  '',
].join('\n');

function cleanGitEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_COMMON_DIR',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_PREFIX',
    'DHPK_TEST_TIMING_CHILD',
    'DHPK_TEST_TIMING_FILE',
    'DHPK_TEST_SHARD_INDEX',
    'DHPK_TEST_SHARD_COUNT',
    'DHPK_TEST_TMP_ROOT',
  ]) {
    if (!Object.prototype.hasOwnProperty.call(extra, key)) delete env[key];
  }
  return env;
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, env: cleanGitEnv(), encoding: 'utf8' });
}

function initGitRepo(root) {
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'dirty-precondition@example.invalid']);
  git(root, ['config', 'user.name', 'Dirty Precondition Test']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'initial']);
}

function withTmp(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function createRunAllFixture(root, testFiles) {
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests', '_lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'bin', 'dhpk'), LAUNCHER_OK, { mode: 0o755 });
  for (const name of ['on-demand-packages.js', 'bounded-child-process.js', 'terminate-process-group.js', 'assertion-evidence.js', 'test-run-lock.js', 'test-schedule.js']) {
    fs.copyFileSync(path.join(REPO, 'scripts', 'lib', name), path.join(root, 'scripts', 'lib', name));
  }
  fs.copyFileSync(path.join(REPO, 'tests', 'run-all.js'), path.join(root, 'tests', 'run-all.js'));
  fs.copyFileSync(path.join(REPO, 'tests', '_lib', 'on-demand-prebuild.js'), path.join(root, 'tests', '_lib', 'on-demand-prebuild.js'));
  fs.writeFileSync(path.join(root, '.gitignore'), '/dist/on-demand/\n/timing.json\n/dependent-ran.flag\n');
  for (const [name, content] of Object.entries(testFiles)) {
    fs.writeFileSync(path.join(root, 'tests', name), content);
  }
  initGitRepo(root);
}

function runAll(root, args, jobs = 1, timingFile) {
  const parent = path.dirname(path.resolve(root));
  const ceilings = new Set([parent]);
  if (fs.existsSync(parent)) ceilings.add(fs.realpathSync(parent));
  return spawnSync(process.execPath, [path.join(root, 'tests', 'run-all.js'), ...args], {
    cwd: root,
    env: cleanGitEnv({
      DHPK_TEST_JOBS: String(jobs),
      ...(timingFile ? { DHPK_TEST_TIMING_FILE: timingFile } : {}),
      GIT_CEILING_DIRECTORIES: [...ceilings].join(path.delimiter),
    }),
    encoding: 'utf8',
    timeout: 30000,
  });
}

module.exports = { cleanGitEnv, git, initGitRepo, withTmp, createRunAllFixture, runAll };
