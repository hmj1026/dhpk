'use strict';

const { run, assert } = require('./_lib/tinytest');
const { batchTest: test } = require('./_lib/hookreplay');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { ROOT, runHook: runHookRaw, mkRepo, rmRepo } = require('./_lib/hookharness');
const { runRoleHook } = require('./_lib/pre-bash-guard-helpers');

// Fixtures exist before the cases, so that the cases can run in the batch.
function sharedRepo(prefix) {
  const repo = mkRepo({ prefix });
  process.on('exit', () => rmRepo(repo));
  return repo;
}

const ALLOW_REPO = sharedRepo('dhpk-worker-write-allow-');
const ALLOW_SCRATCH = makeTempDir('dhpk-worker-scratch-');
const CONFIGURED_SCRATCH = makeTempDir('dhpk-worker-configured-scratch-');
fs.writeFileSync(path.join(ALLOW_REPO, 'source.php'), 'old\n');
fs.writeFileSync(path.join(ALLOW_SCRATCH, 'i.sed'), 's/a/b/\n');

test('role-scoped Bash write guard preserves reads, external scratch, and other role verdicts', () => {
  const scratchCommand = `printf new > ${path.join(ALLOW_SCRATCH, 'result.txt')}`;
  const ddScratchCommand = `dd of=${path.join(ALLOW_SCRATCH, 'dd-result.txt')}`;
  const configuredScratchCommand = 'printf new > "$DHPK_SCRATCH_DIR/result.txt"';
  for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
    for (const role of ['fast-worker', 'dhpk:tdd-guide']) {
      for (const [command, env] of [
        ['cat source.php', {}],
        [scratchCommand, {}],
        [ddScratchCommand, {}],
        [configuredScratchCommand, { DHPK_SCRATCH_DIR: CONFIGURED_SCRATCH }],
        ["perl -Mstrict -e 'print' source.php", {}],
        ["perl -Mwarnings -MFile::Find -Ilib -e 'print' source.php", {}],
        ["perl -e's/i/j/' source.php", {}],
        ["perl -E'say \"hi\"' source.php", {}],
        ["perl -pe's/i/j/' source.php", {}],
        ["perl -finit -d:Trace -Cio -V:osname -e 'print' source.php", {}],
        [`perl -i.edit script.pl ${path.join(ALLOW_SCRATCH, 'perl-out.txt')}`, {}],
        [`perl -i -pe's/a/b/' ${path.join(ALLOW_SCRATCH, 'perl-pe.txt')}`, {}],
        [`perl -pie's/a/b/' ${path.join(ALLOW_SCRATCH, 'perl-pie.txt')}`, {}],
        ["sed -n -e 's/a/b/' -e's/i/j/' source.php", {}],
        ["sed -ne's/i/j/' source.php", {}],
        [`sed -f${path.join(ALLOW_SCRATCH, 'i.sed')} source.php`, {}],
        [`sed -i '' 's/a/b/' ${path.join(ALLOW_SCRATCH, 'sed-bsd-empty.txt')}`, {}],
        [`sed -i .bak 's/a/b/' ${path.join(ALLOW_SCRATCH, 'sed-bsd-bak.txt')}`, {}],
        [`sed -i '' -e 's/a/b/' ${path.join(ALLOW_SCRATCH, 'sed-bsd-expr.txt')}`, {}],
        [`touch -mt 202601010000 ${path.join(ALLOW_SCRATCH, 'touched.txt')}`, {}],
        [`find ${ALLOW_SCRATCH} -name foo -exec rm {} +`, {}],
        [`find ${ALLOW_SCRATCH} -name foo -delete`, {}],
        [`find ${ALLOW_SCRATCH} -name foo | xargs rm`, {}],
        [`cd ${ALLOW_SCRATCH} && printf x > scratch.txt`, {}],
        ['ssh host "rm source.php"', {}],
        [`ssh host "printf x > ${path.join(ALLOW_REPO, 'source.php')}"`, {}],
        [`unbuffer sed -i 's/a/b/' ${path.join(ALLOW_SCRATCH, 'unbuf.txt')}`, {}],
        [`echo ${path.join(ALLOW_SCRATCH, 'xargs-rm.txt')} | xargs rm`, {}],
        [`echo ${path.join(ALLOW_SCRATCH, 'xargs-i.txt')} | xargs -I{} rm {}`, {}],
      ]) {
        const result = runRoleHook(hook, ALLOW_REPO, role, command, env);
        assert.strictEqual(result.status, 0, `${hook} ${role} ${command}: ${result.stderr}`);
      }
      const credential = runRoleHook(hook, ALLOW_REPO, role, 'cat .env');
      assert.strictEqual(credential.status, 2, `${hook} ${role} must keep credential guard verdicts`);
      assert.match(credential.stderr, /protected path|credential/i);
    }
    for (const agentType of [undefined, 'dhpk:code-reviewer']) {
      const payload = { cwd: ALLOW_REPO, tool_input: { command: 'printf new > source.php' } };
      if (agentType !== undefined) payload.agent_type = agentType;
      const result = runHookRaw(hook, { cwd: ALLOW_REPO, projectDir: ALLOW_REPO, payload });
      assert.strictEqual(result.status, 0, `${hook} ${agentType || 'main session'}: ${result.stderr}`);
    }
  }
});

const BYPASS_REPO = sharedRepo('dhpk-worker-write-bypasses-');
const BYPASS_SCRATCH = makeTempDir('dhpk-worker-bypass-scratch-');
fs.mkdirSync(path.join(BYPASS_REPO, 'sub'));
fs.writeFileSync(path.join(BYPASS_REPO, 'tracked.php'), 'old\n');
const linkIntoRepoSub = path.join(BYPASS_SCRATCH, 'link-sub');
fs.symlinkSync(path.join(BYPASS_REPO, 'sub'), linkIntoRepoSub);

test('role-scoped Bash write guard closes bypasses across redirects, wrappers, symlinks, find, xargs, and option parsing', () => {
  const bypassCommands = [
    ['perl -i.edit with -e', "perl -i.edit -e 's/old/new/' tracked.php"],
    ['perl -i.edit script operand', 'perl -i.edit script.pl tracked.php'],
    ['perl -i -pe attached script', "perl -i -pe's/old/new/' tracked.php"],
    ['perl -pi -e attached script', "perl -pi -e's/old/new/' tracked.php"],
    ['perl -pie attached script', "perl -pie's/old/new/' tracked.php"],
    ['sed -i -e attached expression', "sed -i -e's/old/new/' tracked.php"],
    ['BSD sed -i empty suffix', "sed -i '' 's/old/new/' tracked.php"],
    ['BSD sed -i .bak suffix', "sed -i .bak 's/old/new/' tracked.php"],
    ['BSD sed -i empty suffix with -e', "sed -i '' -e's/old/new/' tracked.php"],
    ['touch clustered -mt', 'touch -mt 202601010000 tracked.php'],
    ['find . -delete', 'find . -name tracked.php -delete'],
    ['find implicit root -delete', 'find -name tracked.php -delete'],
    ['find . -exec rm', 'find . -name tracked.php -exec rm {} +'],
    ['mv out of worktree', `mv tracked.php ${path.join(BYPASS_SCRATCH, 'moved.php')}`],
    ['mv -t out of worktree', `mv -t ${BYPASS_SCRATCH} tracked.php`],
    ['cp with an attached -t directory', `cp -t${path.join(BYPASS_REPO, 'sub')} ${path.join(BYPASS_SCRATCH, 'a')}`],
    ['chmod -x', 'chmod -x tracked.php'],
    ['chmod -w', 'chmod -w tracked.php'],
    ['chmod -R -x', 'chmod -R -x tracked.php'],
    ['read-write redirect <>', 'printf hi 1<> tracked.php'],
    ['bare redirect', '> tracked.php'],
    ['brace compound redirect', '{ echo hi; } > tracked.php'],
    ['subshell compound redirect', '( echo hi ) > tracked.php'],
    ['if compound redirect', 'if true; then echo hi; fi > tracked.php'],
    ['exec redirect', 'exec > tracked.php'],
    ['exec fd redirect', 'exec 3> tracked.php'],
    ['cd with redirect', `cd ${BYPASS_SCRATCH} > tracked.php`],
    ['single-operand ln', `ln -s ${path.join(BYPASS_SCRATCH, 'foo')}`],
    ['trailing -S .bak on cp', `cp ${path.join(BYPASS_SCRATCH, 'a')} ${path.join(BYPASS_REPO, 'tracked.php')} -S .bak`],
    ['local unresolved cwd relative write', 'if true; then cd .; fi; printf x > tracked.php'],
    ['local unresolved cwd explicit absolute write', `if true; then cd ${BYPASS_SCRATCH}; fi; printf x > ${path.join(BYPASS_REPO, 'tracked.php')}`],
    ['symlink + .. traversal', `cd ${BYPASS_SCRATCH} && printf x > ${linkIntoRepoSub}/../tracked.php`],
    ['echo | xargs rm', 'echo tracked.php | xargs rm'],
    ['printf | xargs touch', "printf '%s\\n' tracked.php | xargs touch"],
    ['echo | xargs truncate', 'echo tracked.php | xargs truncate -s 0'],
    ['echo | xargs -I{} rm {}', 'echo tracked.php | xargs -I{} rm {}'],
    ['echo | xargs -I{} sed -i', "echo tracked.php | xargs -I{} sed -i 's/old/new/' {}"],
    ['xargs -I{} tee', 'printf hi | xargs -I{} tee tracked.php'],
    ['unbuffer sed -i', "unbuffer sed -i 's/old/new/' tracked.php"],
    ['unbuffer rm', 'unbuffer rm tracked.php'],
    ['unbuffer -p tee', 'unbuffer -p tee tracked.php'],
    ['unbuffer sh -c redirect', "unbuffer sh -c 'printf x > tracked.php'"],
    ['find . | xargs rm', 'find . -name tracked.php | xargs rm'],
  ];

  for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
    for (const [label, command] of bypassCommands) {
      const result = runRoleHook(hook, BYPASS_REPO, 'dhpk:fast-worker', command);
      assert.strictEqual(result.status, 2, `${hook} ${label} (${command}): expected 2, got ${result.status} / ${result.stderr}`);
      assert.match(result.stderr, /Edit\/Write/, `${hook} ${label}: expected worker-write diagnostic, got: ${result.stderr}`);
    }
  }
});

test('packaged stacks command_gate.py imports command_worker_write cleanly under python3 -I -S -B', () => {
  const { spawnSync } = require('node:child_process');
  for (const rel of [
    'dist/stacks/scripts/hooks/_lib/command_gate.py',
    'dist/claude-marketplace/stacks-package/scripts/hooks/_lib/command_gate.py',
  ]) {
    const gate = path.join(ROOT, rel);
    const res = spawnSync('python3', ['-I', '-S', '-B', gate, '--mode', 'guard'], {
      input: JSON.stringify({ tool_input: { command: 'echo ok' } }),
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.strictEqual(res.status, 0, `${rel}: status=${res.status} stderr=${res.stderr}`);
  }
});

test('the Bash gate still imports and runs when writer-roles.txt is missing', () => {
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-missing-writer-roles-'));
  const hooksDir = path.join(root, 'scripts', 'hooks');
  const repo = mkRepo({ prefix: 'dhpk-missing-writer-roles-repo-' });
  try {
    fs.cpSync(path.join(ROOT, 'scripts', 'hooks'), hooksDir, { recursive: true });
    fs.rmSync(path.join(hooksDir, '_lib', 'writer-roles.txt'));

    const importResult = spawnSync('python3', [
      '-I', '-S', '-B', '-c',
      'import sys; sys.path.insert(0, sys.argv[1]); import command_worker_write',
      path.join(hooksDir, '_lib'),
    ], { encoding: 'utf8' });
    assert.strictEqual(importResult.status, 0, importResult.stderr);

    const result = runHookRaw(path.join(hooksDir, 'pre-bash-guard.sh'), {
      payload: { agent_type: 'fast-worker', cwd: repo, tool_input: { command: 'echo allowed' } },
      cwd: repo,
      projectDir: repo,
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stderr, '');
  } finally {
    rmRepo(repo);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the Bash guard ignores CRLF, padding, blank and comment lines in writer-roles.txt', () => {
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-normalized-writer-roles-'));
  const hooksDir = path.join(root, 'scripts', 'hooks');
  const repo = mkRepo({ prefix: 'dhpk-normalized-writer-roles-repo-' });
  try {
    fs.cpSync(path.join(ROOT, 'scripts', 'hooks'), hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, '_lib', 'writer-roles.txt'),
      'fast-worker\r\n\r\n  zz-writer  \r\n#comment-role\r\n');

    for (const [role, isWriter] of [
      ['fast-worker', true],
      ['zz-writer', true],
      ['#comment-role', false],
      ['outside-role', false],
    ]) {
      const result = runHookRaw(path.join(hooksDir, 'pre-bash-guard.sh'), {
        payload: { agent_type: role, cwd: repo, tool_input: { command: 'printf x > tracked.txt' } },
        cwd: repo,
        projectDir: repo,
      });
      assert.strictEqual(result.status, isWriter ? 2 : 0, `${role}: ${result.stderr}`);
      if (isWriter) assert.match(result.stderr, /Edit\/Write/);
      else assert.strictEqual(result.stderr, '');
    }
  } finally {
    rmRepo(repo);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('every packaged command_worker_write.py ships its writer-roles.txt file', () => {
  const packagedReaders = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(fullPath);
      else if (entry.isFile() && entry.name === 'command_worker_write.py') packagedReaders.push(fullPath);
    }
  }

  visit(path.join(ROOT, 'dist'));
  assert.ok(packagedReaders.length > 0, 'expected at least one packaged command_worker_write.py');
  for (const reader of packagedReaders) {
    assert.ok(
      fs.existsSync(path.join(path.dirname(reader), 'writer-roles.txt')),
      `${path.relative(ROOT, reader)} is missing writer-roles.txt`
    );
  }
});

// --- blocked ---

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

run('pre-bash-guard-worker-writes');
