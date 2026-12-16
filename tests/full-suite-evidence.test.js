'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { main } = require('../scripts/release/full-suite-evidence');

const CLI = path.join(__dirname, '..', 'scripts', 'release', 'full-suite-evidence.js');
const COMMIT = 'a'.repeat(40);
const URL = 'https://github.com/hmj1026/dhpk/actions/runs/700';
const ACCEPTED = { accepted: true, run: { id: 700, attempt: 2, url: URL }, pull: { number: 33, headSha: 'c'.repeat(40) }, tree: 'b'.repeat(40) };
const REJECTED = { accepted: false, reason: 'tree-not-recorded', detail: 'CI plan x records no tested tree' };

function withFiles(body) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-full-suite-evidence-'));
  try {
    return body({ output: path.join(directory, 'output'), summary: path.join(directory, 'summary') });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function runMain(args, result) {
  const seen = [];
  let stdout = '';
  const code = main(args, {
    evidence: (input) => { seen.push(input); return result; }, github: {}, root: '/checkout', out: { write: (text) => { stdout += text; } },
  });
  return { code, seen, stdout };
}

test('an accepted result exits 0, writes accepted=true and links the run attempt in the summary', () => withFiles(({ output, summary }) => {
  const { code, seen, stdout } = runMain(['--repo', 'hmj1026/dhpk', '--commit', COMMIT, '--github-output', output, '--summary', summary], ACCEPTED);
  assert.strictEqual(code, 0);
  assert.deepStrictEqual(seen.map(({ repo, commit, root }) => ({ repo, commit, root })), [{ repo: 'hmj1026/dhpk', commit: COMMIT, root: '/checkout' }]);
  assert.strictEqual(fs.readFileSync(output, 'utf8'), 'accepted=true\n');
  assert.ok(fs.readFileSync(summary, 'utf8').includes(`(${URL}/attempts/2)`));
  assert.match(stdout, /^accepted: /);
}));

test('a rejected result exits 1, names the reason, and writes no accepted output', () => withFiles(({ output, summary }) => {
  const { code, stdout } = runMain(['--repo', 'hmj1026/dhpk', '--commit', COMMIT, '--github-output', output, '--summary', summary], REJECTED);
  assert.strictEqual(code, 1);
  assert.match(stdout, /^rejected: tree-not-recorded: /);
  assert.ok(!fs.existsSync(output), 'no output may say accepted');
  assert.match(fs.readFileSync(summary, 'utf8'), /tree-not-recorded/);
}));

test('missing, malformed or unknown arguments exit 2 without asking GitHub', () => {
  const bad = [[], ['--repo', 'hmj1026/dhpk'], ['--repo', 'nope', '--commit', COMMIT], ['--repo', 'hmj1026/dhpk', '--commit', 'abc'],
    ['--repo', 'hmj1026/dhpk', '--commit', COMMIT, '--extra', 'x'], ['--repo', 'hmj1026/dhpk', '--commit', COMMIT, '--summary']];
  for (const args of bad) {
    const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 10000, env: { ...process.env, PATH: path.dirname(process.execPath) } });
    assert.strictEqual(result.status, 2, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /usage: node scripts\/release\/full-suite-evidence\.js/);
  }
});

run('full-suite-evidence');
