'use strict';

const { run, assert } = require('./_lib/tinytest');
const { batchTest: test } = require('./_lib/hookreplay');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkRepo, rmRepo } = require('./_lib/hookharness');
const { runRoleHook } = require('./_lib/pre-bash-guard-helpers');

// Fixtures exist before the cases, so that the cases can run in the batch.
function sharedRepo(prefix) {
  const repo = mkRepo({ prefix });
  process.on('exit', () => rmRepo(repo));
  return repo;
}

const WRITE_REPO = sharedRepo('dhpk-worker-write-');
fs.writeFileSync(path.join(WRITE_REPO, '.gitignore'), 'ignored.php\n');
fs.writeFileSync(path.join(WRITE_REPO, 'tracked.php'), 'old\n');
fs.writeFileSync(path.join(WRITE_REPO, 'untracked.php'), 'old\n');
fs.writeFileSync(path.join(WRITE_REPO, 'ignored.php'), 'old\n');
const added = spawnSync('git', ['add', '.gitignore', 'tracked.php'], { cwd: WRITE_REPO, encoding: 'utf8' });
assert.strictEqual(added.status, 0, added.stderr);
const ignored = spawnSync('git', ['check-ignore', '-q', 'ignored.php'], { cwd: WRITE_REPO });
assert.strictEqual(ignored.status, 0, 'ignored.php fixture must be ignored');

test('fast-worker and tdd-guide Bash writes to any worktree path are blocked by both guard entry points', () => {
  const commands = [
    ['tracked in-place edit', "sed -i 's/old/new/' tracked.php"],
    ['untracked in-place edit', "perl -i -pe 's/old/new/' untracked.php"],
    ['untracked Perl in-place input', 'perl -i script.pl untracked.php'],
    ['ignored heredoc redirect', "cat <<'EOF' > ignored.php\nnew\nEOF"],
    ['new output redirect', 'printf new > new.php'],
    ['forced output redirect', 'printf new >| forced.php'],
    ['new append redirect', 'printf new >> appended.php'],
    ['ignored tee target', 'printf new | tee ignored.php'],
    ['tracked deletion', 'rm tracked.php'],
    ['untracked unlink', 'unlink untracked.php'],
    ['untracked copy destination', 'cp /tmp/source.php untracked.php'],
    ['ignored move destination', 'mv /tmp/source.php ignored.php'],
    ['tracked truncate target', 'truncate -s 0 tracked.php'],
    ['new touch target', 'touch new.php'],
    ['tracked timestamp target', 'touch -m tracked.php'],
    ['new directory target', 'mkdir new-dir'],
    ['new fifo target', 'mkfifo new.pipe'],
    ['new device target', 'mknod new-node p'],
    ['tracked mode target', 'chmod +x tracked.php'],
    ['tracked dd output target', 'dd of=tracked.php'],
  ];
  const roles = ['fast-worker', 'dhpk:fast-worker', 'tdd-guide', 'dhpk:tdd-guide'];
  for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
    for (const role of roles) {
      for (const [label, command] of commands) {
        const result = runRoleHook(hook, WRITE_REPO, role, command);
        assert.strictEqual(result.status, 2, `${hook} ${role} ${label}: ${result.status} / ${result.stderr}`);
        assert.match(result.stderr, /Edit\/Write/);
        assert.match(result.stderr, /tracked, untracked, ignored, and newly created files/);
        assert.match(result.stderr, /scratch writes.*outside the worktree/i);
        assert.match(result.stderr, /coordinator.*generators.*formatters/i);
      }
    }
  }
});

const ROLES_REPO = sharedRepo('dhpk-worker-roles-');

test('all remaining native writer roles in writer-roles.txt are blocked on Bash worktree writes', () => {
  const baseRoles = [
    'quick-worker',
    'docs-writer',
    'doc-updater',
    'refactor-cleaner',
    'e2e-runner',
    'harness-reviser',
    'build-resolver',
  ];
  const roles = [...baseRoles, ...baseRoles.map((r) => `dhpk:${r}`)];
  for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
    for (const role of roles) {
      const result = runRoleHook(hook, ROLES_REPO, role, 'echo updated > tracked.php');
      assert.strictEqual(result.status, 2, `${hook} ${role}: ${result.status} / ${result.stderr}`);
      assert.match(result.stderr, /Edit\/Write/);
    }
  }
});

run('pre-bash-guard-worker-writes-blocked');
