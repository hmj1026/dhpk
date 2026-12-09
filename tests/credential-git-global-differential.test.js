'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { runHook, ROOT } = require('./_lib/hookharness');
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
    timeout: 3000,
  });
  assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function commandText(parts) {
  return `${parts.map(shellQuote).join(' ')} | head`;
}

function runGit(repo, command, env) {
  return spawnSync('bash', ['-o', 'pipefail', '-c', command], {
    cwd: repo,
    env,
    encoding: 'utf8',
    timeout: 3000,
  });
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
    GIT_CONFIG_GLOBAL: path.join(repo, 'empty.gitconfig'),
    GIT_AUTHOR_NAME: 'Synthetic Test',
    GIT_AUTHOR_EMAIL: 'synthetic@example.invalid',
    GIT_COMMITTER_NAME: 'Synthetic Test',
    GIT_COMMITTER_EMAIL: 'synthetic@example.invalid',
    GIT_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
  });

  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repo, env: gitEnv, encoding: 'utf8', timeout: 3000 });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  };

  try {
    fs.writeFileSync(path.join(repo, 'empty.gitconfig'), '');
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, '.env'), `${secret}\n`);
    fs.writeFileSync(path.join(repo, 'README.md'), 'ordinary fixture content\n');
    git('add', '--', '.');
    git('commit', '-q', '-m', 'synthetic initial state');
    fs.writeFileSync(path.join(repo, '.env'), 'synthetic replacement\n');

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
    assert.ok(globals.length > 0, 'credential_git.PLAIN_GLOBALS should contain options to exercise');

    let allowed = 0;
    let checked = 0;
    let expected = 0;
    // Each guard call costs about 0.4s, so the full matrix would exceed the 30s budget.
    // --literal-pathspecs changes pathspec semantics and gets every reader; the other
    // options only alter paging or locking, so each is sampled with one reader chosen
    // round-robin, which still covers every reader across the option list.
    for (const [index, global] of globals.entries()) {
      const sampled = global === '--literal-pathspecs' ? readers : [readers[index % readers.length]];
      expected += sampled.length * pathspecs.length;
      for (const reader of sampled) {
        for (const pathspec of pathspecs) {
          const label = `${global} ${reader.name} ${pathspec.name}`;
          const command = commandText(['git', global, ...reader.args, '--', ...pathspec.args]);
          const verdict = runHook('pre-bash-guard.sh', {
            cwd: repo,
            payload: { tool_input: { command } },
            deleteEnv: Object.keys(process.env).filter((key) => key.startsWith('GIT_')),
            timeout: 5000,
          });
          assert.ok(verdict.status === 0 || verdict.status === 2,
            `${label}: guard exited ${verdict.status}: ${verdict.stderr || verdict.error || ''}`);
          checked += 1;
          if (verdict.status !== 0) continue;

          allowed += 1;
          const actual = runGit(repo, command, gitEnv);
          // git grep exits 1 when nothing matches (for example a literal pathspec naming no file).
          assert.ok(actual.status === 0 || actual.status === 1,
            `${label}: git pipeline failed (${actual.status}): ${actual.stderr || actual.error || ''}`);
          assert.ok(!(actual.stdout + actual.stderr).includes(secret),
            `${label}: the real git pipeline exposed the synthetic .env secret`);
        }
      }
    }

    assert.strictEqual(checked, expected,
      'every no-argument PLAIN_GLOBALS entry must cover its sampled readers and each pathspec');
    assert.ok(globals.includes('--literal-pathspecs'), 'PLAIN_GLOBALS must still list --literal-pathspecs');
    assert.ok(allowed > 0, 'the matrix must exercise at least one guard-allowed git pipeline');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

run('credential-git-global-differential');
