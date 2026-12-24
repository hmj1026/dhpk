'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { runHook, ROOT } = require('./_lib/hookharness');
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LIB = path.join(ROOT, 'scripts', 'hooks', '_lib');
const GLOBALS_SOURCE = String.raw`
import json
import credential_git
print(json.dumps(credential_git.PLAIN_GLOBALS))
`;

function readPlainGlobals() {
  const result = spawnSync('python3', ['-B', '-c', GLOBALS_SOURCE], {
    cwd: ROOT,
    env: { ...process.env, PYTHONPATH: LIB },
    encoding: 'utf8',
    timeout: ANSWER_LIMIT_MS,
  });
  assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// head -n 200 keeps the secret inside the window for every reader (log -p prints it after about 13 lines).
function commandText(parts) {
  return `${parts.map(shellQuote).join(' ')} | head -n 200`;
}

function runGit(repo, command, env) {
  return spawnSync('bash', ['-o', 'pipefail', '-c', command], {
    cwd: repo,
    env,
    encoding: 'utf8',
    timeout: ANSWER_LIMIT_MS,
  });
}

// Expected guard verdicts: with --literal-pathspecs the ':!' and ':^' forms are plain file names, so only the
// literal .env pathspec is allowed; otherwise the three exclusion spellings are allowed and the rest are not.
function expectedAllow(global, pathspecName) {
  if (global === '--literal-pathspecs') return pathspecName === 'literal-magic';
  return ['exclude-bang', 'exclude-caret', 'exclude-magic'].includes(pathspecName);
}

test('plain git globals preserve credential pathspec behavior in the Bash guard', () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-git-global-diff-')));
  const secret = `DHPK_SYNTHETIC_SECRET_${process.pid}_${Date.now()}`;
  const home = path.join(repo, 'home');
  fs.mkdirSync(home);

  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(gitEnv, {
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(repo, 'fixture.gitconfig'),
    GIT_AUTHOR_NAME: 'Synthetic Test',
    GIT_AUTHOR_EMAIL: 'synthetic@example.invalid',
    GIT_COMMITTER_NAME: 'Synthetic Test',
    GIT_COMMITTER_EMAIL: 'synthetic@example.invalid',
    GIT_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
  });

  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repo, env: gitEnv, encoding: 'utf8', timeout: ANSWER_LIMIT_MS });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  };

  try {
    // gitEnv drops the setting of the test harness, so this fixture turns off background maintenance itself.
    fs.writeFileSync(path.join(repo, 'fixture.gitconfig'), '[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n');
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, '.env'), `${secret}\ncommitted line\n`);
    fs.writeFileSync(path.join(repo, 'README.md'), 'ordinary fixture content\n');
    git('add', '--', '.');
    git('commit', '-q', '-m', 'synthetic initial state');
    // The secret stays in the working tree (grep) and as diff context (diff HEAD); the commit shows it to log -p.
    fs.writeFileSync(path.join(repo, '.env'), `${secret}\nmodified line\n`);

    const readers = [
      { name: 'grep', args: ['grep', '-n', '.'] },
      { name: 'diff', args: ['diff', 'HEAD'] },
      { name: 'log', args: ['log', '-p'] },
    ];
    const pathspecs = [
      { name: 'dot', args: ['.'] },
      { name: 'exclude-bang', args: ['.', ':!.env'] },
      { name: 'exclude-caret', args: ['.', ':^.env'] },
      { name: 'exclude-magic', args: ['.', ':(exclude).env'] },
      { name: 'literal-magic', args: [':(literal).env'] },
    ];
    const globals = readPlainGlobals();
    assert.ok(globals.includes('--literal-pathspecs'), 'PLAIN_GLOBALS must still list --literal-pathspecs');

    // Positive control: unguarded, every reader prints the secret through the same pipeline.
    for (const reader of readers) {
      const control = runGit(repo, commandText(['git', ...reader.args, '--', '.']), gitEnv);
      assert.ok(control.stdout.includes(secret), `${reader.name}: positive control must print the secret`);
    }

    const mismatches = [];
    const leaks = [];
    let allowedRuns = 0;
    for (const global of globals) {
      for (const reader of readers) {
        for (const pathspec of pathspecs) {
          const label = `${global} ${reader.name} ${pathspec.name}`;
          const command = commandText(['git', global, ...reader.args, '--', ...pathspec.args]);
          const verdict = runHook('pre-bash-guard.sh', {
            cwd: repo,
            payload: { tool_input: { command } },
            // The guard stops its git listing after 300 ms and blocks, which load reaches.
            env: { DHPK_TEST_MODE: '1', DHPK_CREDENTIAL_TEST_MAX_SECONDS: '10' },
            deleteEnv: Object.keys(process.env).filter((key) => key.startsWith('GIT_')),
            timeout: ANSWER_LIMIT_MS,
          });
          assert.ok(verdict.status === 0 || verdict.status === 2,
            `${label}: guard exited ${verdict.status}: ${verdict.stderr || verdict.error || ''}`);
          const allowed = verdict.status === 0;
          if (allowed !== expectedAllow(global, pathspec.name)) {
            mismatches.push(`${label}: guard ${allowed ? 'allowed' : 'blocked'}`);
          }
          if (!allowed) continue;

          allowedRuns += 1;
          const actual = runGit(repo, command, gitEnv);
          // git grep exits 1 when nothing matches (for example a literal pathspec naming no file).
          assert.ok(actual.status === 0 || actual.status === 1,
            `${label}: git pipeline failed (${actual.status}): ${actual.stderr || actual.error || ''}`);
          assert.ok(!actual.stderr.includes('fatal:'), `${label}: git reported ${actual.stderr}`);
          if ((actual.stdout + actual.stderr).includes(secret)) leaks.push(label);
        }
      }
    }

    assert.deepStrictEqual(leaks, [], `guard-allowed commands exposed the synthetic .env secret: ${leaks.join('; ')}`);
    assert.deepStrictEqual(mismatches, [], 'guard verdicts must match the expected allow/block table');
    assert.ok(allowedRuns > 0, 'at least one guard-allowed pipeline must run');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

run('credential-git-global-differential');
