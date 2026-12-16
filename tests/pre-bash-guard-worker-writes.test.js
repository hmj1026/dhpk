'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { ROOT, runHook: runHookRaw, mkRepo, rmRepo } = require('./_lib/hookharness');
const { runRoleHook } = require('./_lib/pre-bash-guard-helpers');

test('fast-worker and tdd-guide Bash writes to any worktree path are blocked by both guard entry points', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const repo = mkRepo({ prefix: 'dhpk-worker-write-' });
  try {
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.php\n');
    fs.writeFileSync(path.join(repo, 'tracked.php'), 'old\n');
    fs.writeFileSync(path.join(repo, 'untracked.php'), 'old\n');
    fs.writeFileSync(path.join(repo, 'ignored.php'), 'old\n');
    const added = spawnSync('git', ['add', '.gitignore', 'tracked.php'], { cwd: repo, encoding: 'utf8' });
    assert.strictEqual(added.status, 0, added.stderr);
    const ignored = spawnSync('git', ['check-ignore', '-q', 'ignored.php'], { cwd: repo });
    assert.strictEqual(ignored.status, 0, 'ignored.php fixture must be ignored');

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
          const result = runRoleHook(hook, repo, role, command);
          assert.strictEqual(result.status, 2, `${hook} ${role} ${label}: ${result.status} / ${result.stderr}`);
          assert.match(result.stderr, /Edit\/Write/);
          assert.match(result.stderr, /tracked, untracked, ignored, and newly created files/);
          assert.match(result.stderr, /scratch writes.*outside the worktree/i);
          assert.match(result.stderr, /coordinator.*generators.*formatters/i);
        }
      }
    }
  } finally {
    rmRepo(repo);
  }
});

test('role-scoped Bash write guard preserves reads, external scratch, and other role verdicts', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const repo = mkRepo({ prefix: 'dhpk-worker-write-allow-' });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-worker-scratch-'));
  const configuredScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-worker-configured-scratch-'));
  try {
    fs.writeFileSync(path.join(repo, 'source.php'), 'old\n');
    fs.writeFileSync(path.join(scratch, 'i.sed'), 's/a/b/\n');
    const scratchCommand = `printf new > ${path.join(scratch, 'result.txt')}`;
    const ddScratchCommand = `dd of=${path.join(scratch, 'dd-result.txt')}`;
    const configuredScratchCommand = 'printf new > "$DHPK_SCRATCH_DIR/result.txt"';
    for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
      for (const role of ['fast-worker', 'dhpk:tdd-guide']) {
        for (const [command, env] of [
          ['cat source.php', {}],
          [scratchCommand, {}],
          [ddScratchCommand, {}],
          [configuredScratchCommand, { DHPK_SCRATCH_DIR: configuredScratch }],
          ["perl -Mstrict -e 'print' source.php", {}],
          ["perl -Mwarnings -MFile::Find -Ilib -e 'print' source.php", {}],
          ["perl -e's/i/j/' source.php", {}],
          ["perl -E'say \"hi\"' source.php", {}],
          ["perl -pe's/i/j/' source.php", {}],
          ["perl -finit -d:Trace -Cio -V:osname -e 'print' source.php", {}],
          [`perl -i.edit script.pl ${path.join(scratch, 'perl-out.txt')}`, {}],
          [`perl -i -pe's/a/b/' ${path.join(scratch, 'perl-pe.txt')}`, {}],
          [`perl -pie's/a/b/' ${path.join(scratch, 'perl-pie.txt')}`, {}],
          ["sed -n -e 's/a/b/' -e's/i/j/' source.php", {}],
          ["sed -ne's/i/j/' source.php", {}],
          [`sed -f${path.join(scratch, 'i.sed')} source.php`, {}],
          [`sed -i '' 's/a/b/' ${path.join(scratch, 'sed-bsd-empty.txt')}`, {}],
          [`sed -i .bak 's/a/b/' ${path.join(scratch, 'sed-bsd-bak.txt')}`, {}],
          [`sed -i '' -e 's/a/b/' ${path.join(scratch, 'sed-bsd-expr.txt')}`, {}],
          [`touch -mt 202601010000 ${path.join(scratch, 'touched.txt')}`, {}],
          [`find ${scratch} -name foo -exec rm {} +`, {}],
          [`find ${scratch} -name foo -delete`, {}],
          [`find ${scratch} -name foo | xargs rm`, {}],
          [`cd ${scratch} && printf x > scratch.txt`, {}],
          ['ssh host "rm source.php"', {}],
          [`ssh host "printf x > ${path.join(repo, 'source.php')}"`, {}],
          [`unbuffer sed -i 's/a/b/' ${path.join(scratch, 'unbuf.txt')}`, {}],
          [`echo ${path.join(scratch, 'xargs-rm.txt')} | xargs rm`, {}],
          [`echo ${path.join(scratch, 'xargs-i.txt')} | xargs -I{} rm {}`, {}],
        ]) {
          const result = runRoleHook(hook, repo, role, command, env);
          assert.strictEqual(result.status, 0, `${hook} ${role} ${command}: ${result.stderr}`);
        }
        const credential = runRoleHook(hook, repo, role, 'cat .env');
        assert.strictEqual(credential.status, 2, `${hook} ${role} must keep credential guard verdicts`);
        assert.match(credential.stderr, /protected path|credential/i);
      }
      for (const agentType of [undefined, 'dhpk:code-reviewer']) {
        const payload = { cwd: repo, tool_input: { command: 'printf new > source.php' } };
        if (agentType !== undefined) payload.agent_type = agentType;
        const result = runHookRaw(hook, { cwd: repo, projectDir: repo, payload });
        assert.strictEqual(result.status, 0, `${hook} ${agentType || 'main session'}: ${result.stderr}`);
      }
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(configuredScratch, { recursive: true, force: true });
    rmRepo(repo);
  }
});

test('role-scoped Bash write guard closes bypasses across redirects, wrappers, symlinks, find, xargs, and option parsing', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const repo = mkRepo({ prefix: 'dhpk-worker-write-bypasses-' });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-worker-bypass-scratch-'));
  try {
    fs.mkdirSync(path.join(repo, 'sub'));
    fs.writeFileSync(path.join(repo, 'tracked.php'), 'old\n');
    const linkIntoRepoSub = path.join(scratch, 'link-sub');
    fs.symlinkSync(path.join(repo, 'sub'), linkIntoRepoSub);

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
      ['mv out of worktree', `mv tracked.php ${path.join(scratch, 'moved.php')}`],
      ['mv -t out of worktree', `mv -t ${scratch} tracked.php`],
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
      ['cd with redirect', `cd ${scratch} > tracked.php`],
      ['single-operand ln', `ln -s ${path.join(scratch, 'foo')}`],
      ['trailing -S .bak on cp', `cp ${path.join(scratch, 'a')} ${path.join(repo, 'tracked.php')} -S .bak`],
      ['local unresolved cwd relative write', 'if true; then cd .; fi; printf x > tracked.php'],
      ['local unresolved cwd explicit absolute write', `if true; then cd ${scratch}; fi; printf x > ${path.join(repo, 'tracked.php')}`],
      ['symlink + .. traversal', `cd ${scratch} && printf x > ${linkIntoRepoSub}/../tracked.php`],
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
        const result = runRoleHook(hook, repo, 'dhpk:fast-worker', command);
        assert.strictEqual(result.status, 2, `${hook} ${label} (${command}): expected 2, got ${result.status} / ${result.stderr}`);
        assert.match(result.stderr, /Edit\/Write/, `${hook} ${label}: expected worker-write diagnostic, got: ${result.stderr}`);
      }
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    rmRepo(repo);
  }
});

test('packaged stacks command_gate.py imports command_worker_write cleanly under python3 -I -S -B', () => {
  const path = require('node:path');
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
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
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

test('every packaged command_worker_write.py ships its writer-roles.txt file', () => {
  const fs = require('node:fs');
  const path = require('node:path');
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

run('pre-bash-guard-worker-writes');
