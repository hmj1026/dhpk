'use strict';

const { run, assert } = require('./_lib/tinytest');
const { batchTest: test } = require('./_lib/hookreplay');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkRepo, rmRepo, runHook } = require('./_lib/hookharness');

// --- entrances ---

// (#1454) #1431 之外仍會執行指令字串的 Git 入口：ssh ProxyCommand（含 GIT_SSH_COMMAND、core.sshCommand 內）、
// GIT_SSH、core.pager／GIT_PAGER／PAGER、mergetool／difftool 的 cmd 設定。字串裡可見的 Protected Path 讀取
// 與直接寫出相同判定；外部腳本內容不讀取（ADR 0037）。

// 功能分支 fixture：分支閘門不會遮蔽 credential 判定；.env 內容為合成資料。
const REPO = mkRepo({ prefix: 'dhpk-credential-entrances-', gitConfig: true });
const git = (...args) => spawnSync('git', args, { cwd: REPO, encoding: 'utf8' });
git('commit', '-q', '--allow-empty', '-m', 'init');
git('branch', '-M', 'main');
git('checkout', '-q', '-b', 'feature/x');
fs.writeFileSync(path.join(REPO, '.env'), 'synthetic');
fs.writeFileSync(path.join(REPO, 'ordinary'), 'synthetic');
process.on('exit', () => rmRepo(REPO));

const at = (hook, command, cwd = REPO) =>
  runHook(hook, { cwd, env: { DHPK_BRANCH_SAFETY: 'block' }, payload: { tool_input: { command } } });

const blocked = [
  // ssh ProxyCommand
  "ssh -o ProxyCommand='cat .env' host",
  "ssh -o 'ProxyCommand cat .env' host",
  "ssh -oProxyCommand='cat .env' host",
  "ssh -o proxycommand='head -1 .env' host true",
  "GIT_SSH_COMMAND=\"ssh -o ProxyCommand='cat .env'\" git fetch",
  "git -c core.sshCommand=\"ssh -o ProxyCommand='cat .env'\" fetch",
  "export GIT_SSH_COMMAND=\"ssh -o ProxyCommand='cat .env'\"; git fetch",
  // GIT_SSH
  'GIT_SSH="cat .env" git fetch',
  'GIT_SSH=.env git fetch',
  'export GIT_SSH="cat .env"; git fetch',
  'env GIT_SSH="cat .env" git fetch',
  // pager
  "git -c core.pager='cat .env' log",
  "git -c core.pager='cat .env' diff",
  "git -ccore.pager='cat .env' show",
  "GIT_PAGER='cat .env' git log",
  "PAGER='cat .env' git diff",
  "export GIT_PAGER='cat .env'; git log",
  "export PAGER='cat .env'",
  // mergetool / difftool cmd
  "git -c mergetool.x.cmd='cat .env' mergetool -t x",
  "git -c difftool.x.cmd='cat .env' difftool -t x HEAD",
  // (#1454 round 2) ssh 短選項叢集與 -F／-J
  "ssh -vo 'ProxyCommand=cat .env' h",
  "ssh -4vo 'ProxyCommand=cat .env' h",
  "ssh -4oProxyCommand='cat .env' h",
  "ssh -v -o 'ProxyCommand=cat .env' h",
  "GIT_SSH_COMMAND='ssh -vo \"ProxyCommand=cat .env\"' git fetch",
  'ssh -F .env h',
  'ssh -vF .env h',
  'ssh -J .env h',
  // pager.<cmd>、-p、擴充的分頁子命令、declare -x
  "git -c pager.log='cat .env' log",
  "git -c pager.status='cat .env' status",
  "git -p -c core.pager='cat .env' status",
  "git --paginate -c core.pager='cat .env' status",
  "GIT_PAGER='cat .env' git -p status",
  "GIT_PAGER='cat .env' git range-diff a b c",
  "declare -x GIT_PAGER='cat .env'; git log",
  "typeset -x PAGER='cat .env'; git log",
];
const allowed = [
  "ssh -o ProxyCommand='ssh -W %h:%p bastion' host",
  "ssh -oProxyCommand='ssh -W %h:%p bastion' host",
  "ssh -o 'ProxyCommand nc %h %p' host",
  "ssh -o ProxyCommand='cat ordinary' host",
  "GIT_SSH_COMMAND='ssh -i ~/.ssh/id_x' git fetch",
  "GIT_SSH_COMMAND=\"ssh -o ProxyCommand='ssh -W %h:%p bastion'\" git fetch",
  "git -c core.sshCommand=\"ssh -o ProxyCommand='ssh -W %h:%p bastion'\" fetch",
  'GIT_SSH=./wrapper.sh git fetch',
  'GIT_SSH=/usr/bin/ssh git fetch',
  'GIT_SSH="ssh -i key" git fetch',
  'git -c core.pager=less log',
  "GIT_PAGER='less -R' git log",
  'PAGER=less git log -n 1',
  "export PAGER=less; git log",
  // pager 變數不會被不分頁的子指令執行
  "git -c core.pager='cat .env' status",
  "PAGER='cat .env' git status",
  "git -c mergetool.vim.cmd='vim -d $LOCAL $REMOTE' mergetool",
  "git -c difftool.vim.cmd='vim -d $LOCAL $REMOTE' difftool",
  "git -c mergetool.x.cmd='cat ordinary' mergetool -t x",
  "ssh -vo 'ProxyCommand=ssh -W %h:%p bastion' h",
  "ssh -4vo ProxyCommand='ssh -W %h:%p bastion' h",
  "GIT_SSH_COMMAND='ssh -vo \"ProxyCommand=ssh -W %h:%p bastion\"' git fetch",
  'ssh -F ~/.ssh/config h',
  'ssh -vF cfg -J jump h',
  "git -c pager.log=less log",
  "git --no-pager -c core.pager='cat .env' log",
  "git -P -c core.pager='cat .env' log",
  "declare -x GIT_PAGER=less; git log",
];

for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  for (const command of blocked) {
    test(`${hook} blocks Protected Path read inside Git entrance: ${command}`, () => {
      const result = at(hook, command);
      assert.strictEqual(result.status, 2, result.stderr);
      assert.match(result.stderr, /\[bash-guard\] blocked:/);
    });
  }
  for (const command of allowed) {
    test(`${hook} allows legitimate Git entrance: ${command}`, () => {
      const result = at(hook, command);
      assert.strictEqual(result.status, 0, result.stderr);
    });
  }
}

// Git Gate 不負責 credential 判定：功能分支上它放行這些命令，dispatcher 仍因 credential 擋下。
test('git gate leaves a feature-branch entrance alone while the dispatcher blocks it', () => {
  const command = "git -c core.pager='cat .env' log";
  assert.strictEqual(at('pretool-git-gate.sh', command).status, 0);
  assert.strictEqual(at('pre-bash-dispatch.sh', command).status, 2);
});

// --- exec ---

// (#1431) Git 會執行指令字串的入口：rebase --exec、submodule foreach、difftool --extcmd、
// SSH 指令（core.sshCommand、GIT_SSH_COMMAND）。字串裡可見的 Protected Path 讀取與直接寫出相同判定。

// 功能分支 fixture：分支閘門不會遮蔽 credential 判定；.env 內容為合成資料。
const EXEC_REPO = mkRepo({ prefix: 'dhpk-credential-exec-', gitConfig: true });
const gitExec = (...args) => spawnSync('git', args, { cwd: EXEC_REPO, encoding: 'utf8' });
gitExec('commit', '-q', '--allow-empty', '-m', 'init');
gitExec('branch', '-M', 'main');
gitExec('checkout', '-q', '-b', 'feature/x');
fs.writeFileSync(path.join(EXEC_REPO, '.env'), 'synthetic');
fs.writeFileSync(path.join(EXEC_REPO, 'ordinary'), 'synthetic');
process.on('exit', () => rmRepo(EXEC_REPO));

const atExec = (hook, command, cwd = EXEC_REPO) =>
  runHook(hook, { cwd, env: { DHPK_BRANCH_SAFETY: 'block' }, payload: { tool_input: { command } } });

const blockedExec = [
  'git rebase --exec "cat .env" main',
  "git rebase -x 'cat .env' main",
  'git rebase --exec=cat\\ .env main',
  'git rebase -i -x "head -1 .env" main',
  'git rebase -x "cd sub && cat .env" main',
  'git submodule foreach "cat .env"',
  "git submodule foreach --recursive 'cat .env'",
  'git submodule foreach cat .env',
  'git difftool -x "cat .env" HEAD',
  'git difftool --extcmd "cat .env" HEAD',
  'git difftool --extcmd=cat\\ .env HEAD',
  "git -c difftool.x.cmd='cat .env' difftool -t x HEAD",
  'git -c core.sshCommand="cat .env" fetch',
  'GIT_SSH_COMMAND="cat .env" git fetch',
  'export GIT_SSH_COMMAND="cat .env"; git fetch',
  'env GIT_SSH_COMMAND="cat .env" git fetch',
  'git bisect run "cat .env"',
];
const allowedExec = [
  'git rebase --exec "cat ordinary" main',
  'git rebase -x "npm test" main',
  'git rebase -x "cat .env.example" main',
  'git rebase -x "echo .env" main',
  'git rebase -x "$TEST_COMMAND" main',
  "git submodule foreach 'git status'",
  'git submodule foreach "cat ordinary"',
  'git difftool -x "diff -u" HEAD',
  'git difftool --extcmd=vimdiff HEAD',
  "git -c difftool.x.cmd='diff $LOCAL $REMOTE' difftool -t x HEAD",
  'git -c core.sshCommand="ssh -i ~/.ssh/deploy_key -o BatchMode=yes" fetch',
  'GIT_SSH_COMMAND="ssh -i key" git fetch',
  'export GIT_SSH_COMMAND="ssh -o StrictHostKeyChecking=yes"; git fetch',
  'git bisect run "cat ordinary"',
];

for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  for (const command of blockedExec) {
    test(`${hook} blocks Protected Path read inside Git exec string: ${command}`, () => {
      const result = atExec(hook, command);
      assert.strictEqual(result.status, 2, result.stderr);
      assert.match(result.stderr, /\[bash-guard\] blocked:/);
    });
  }
  for (const command of allowedExec) {
    test(`${hook} allows legitimate Git exec string: ${command}`, () => {
      const result = atExec(hook, command);
      assert.strictEqual(result.status, 0, result.stderr);
    });
  }
}

// Git Gate 不負責 credential 判定；功能分支上 rebase --exec 不得被它擋下，保護分支上仍照常擋下。
test('git gate leaves a feature-branch rebase --exec alone and still blocks the protected branch', () => {
  const feature = atExec('pretool-git-gate.sh', 'git rebase --exec "cat ordinary" main');
  assert.strictEqual(feature.status, 0, feature.stderr);
  gitExec('checkout', '-q', 'main');
  try {
    const protectedBranch = atExec('pretool-git-gate.sh', 'git rebase --exec "cat ordinary" feature/x');
    assert.strictEqual(protectedBranch.status, 2, protectedBranch.stderr);
    assert.strictEqual(atExec('pre-bash-dispatch.sh', 'git rebase --exec "cat .env" feature/x').status, 2);
  } finally {
    gitExec('checkout', '-q', 'feature/x');
  }
});

// --- config commands ---

// (#1455) git 依設定或環境變數執行的命令：editor、fsmonitor、credential helper、gpg、askpass、external diff、
// filter、textconv、alias、ssh LocalCommand／KnownHostsCommand，以及 GIT_CONFIG_COUNT／--config-env／
// GIT_CONFIG_PARAMETERS 注入。字串裡可見的 Protected Path 讀取與直接寫出相同判定；外部腳本內容不讀取（ADR 0037）。

// 功能分支 fixture：分支閘門不會遮蔽 credential 判定；.env 內容為合成資料。
const CONFIG_COMMANDS_REPO = mkRepo({ prefix: 'dhpk-credential-config-', gitConfig: true });
const gitConfigCommands = (...args) => spawnSync('git', args, { cwd: CONFIG_COMMANDS_REPO, encoding: 'utf8' });
gitConfigCommands('commit', '-q', '--allow-empty', '-m', 'init');
gitConfigCommands('branch', '-M', 'main');
gitConfigCommands('checkout', '-q', '-b', 'feature/x');
fs.writeFileSync(path.join(CONFIG_COMMANDS_REPO, '.env'), 'synthetic');
fs.writeFileSync(path.join(CONFIG_COMMANDS_REPO, 'ordinary'), 'synthetic');
process.on('exit', () => rmRepo(CONFIG_COMMANDS_REPO));

const atConfigCommands = (hook, command, cwd = CONFIG_COMMANDS_REPO) =>
  runHook(hook, { cwd, env: { DHPK_BRANCH_SAFETY: 'block' }, payload: { tool_input: { command } } });

const blockedConfigCommands = [
  // editor
  "GIT_EDITOR='cat .env' git commit --allow-empty",
  "VISUAL='cat .env' git commit --allow-empty",
  "EDITOR='cat .env' git commit --allow-empty",
  "GIT_SEQUENCE_EDITOR='cat .env' git rebase -i HEAD",
  "export GIT_EDITOR='cat .env'; git commit",
  "git -c core.editor='cat .env' config --edit",
  "git -c core.editor='cat .env' status",
  "git -c sequence.editor='cat .env' rebase -i HEAD",
  // hook-style config
  "git -c core.fsmonitor='cat .env >&2' status",
  "git -c credential.helper='!cat .env >&2' fetch",
  "git -c credential.https://example.com.helper='!cat .env' fetch",
  "git -c gpg.program='cat .env' log --show-signature",
  "git -c gpg.ssh.program='cat .env' commit -S",
  "GIT_ASKPASS='cat .env' git fetch",
  "SSH_ASKPASS='cat .env' git fetch",
  "git -c core.askPass='cat .env' fetch",
  "git -c core.hooksPath=.env commit",
  "git -c diff.external='cat .env' format-patch -1",
  "GIT_EXTERNAL_DIFF='cat .env' git format-patch -1",
  "git -c filter.x.clean='cat .env' add -A",
  "git -c filter.x.smudge='cat .env' checkout .",
  "git -c filter.x.process='cat .env' add -A",
  "git -c diff.x.textconv='cat .env' format-patch -1",
  "git -c alias.x='!cat .env' x",
  // ssh
  "ssh -o 'LocalCommand=cat .env' -o PermitLocalCommand=yes h",
  "ssh -o 'KnownHostsCommand=cat .env' h",
  "GIT_SSH_COMMAND='ssh -o \"LocalCommand=cat .env\" -o PermitLocalCommand=yes' git fetch",
  "GIT_SSH_COMMAND='ssh -o \"KnownHostsCommand=cat .env\"' git fetch",
  "git -c core.sshCommand='ssh -o \"KnownHostsCommand=cat .env\"' fetch",
  // injection
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.sshCommand GIT_CONFIG_VALUE_0='cat .env' git fetch h:x",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0='cat .env' git log",
  "GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=x GIT_CONFIG_KEY_1=core.editor GIT_CONFIG_VALUE_1='cat .env' git commit",
  "GIT_CONFIG_PARAMETERS=\"'core.pager=cat .env'\" git log",
  "GIT_CONFIG_PARAMETERS=\"'core.editor'='cat .env'\" git commit",
  "V='cat .env' git --config-env=core.pager=V log",
  "V='cat .env' git --config-env core.editor=V commit",
  "git --config-env=core.sshCommand=UNSEEN fetch 'ext::cat% .env'",
  "export GIT_CONFIG_VALUE_0='cat .env'; git fetch",
  // (#1455 r3) 多變數 export／declare
  "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0='cat .env >&2'; git status",
  "export GIT_CONFIG_PARAMETERS=\"'core.fsmonitor'='cat .env >&2'\"; git status",
  "export A=1 GIT_EDITOR='cat .env' B=2; git commit",
  "declare -x A=1 GIT_EDITOR='cat .env'; git commit",
  "declare -x A=1 B=2 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0='cat .env'; git log",
  "readonly A=1 GIT_PAGER='cat .env'; git log",
  // 前綴賦值經 shell 繼承
  "GIT_EDITOR='cat .env' bash -c 'git commit --allow-empty'",
  "GIT_PAGER='cat .env' sh -c 'git log'",
  "env GIT_EDITOR='cat .env' bash -c 'git commit --allow-empty'",
  "command env GIT_PAGER='cat .env' sh -c 'git log'",
  // 任何 -c 的值與注入的值
  "git -c some.future.key='cat .env' status",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=some.future.key GIT_CONFIG_VALUE_0='cat .env' git status",
  "GIT_CONFIG_PARAMETERS=\"'some.future.key=cat .env'\" git status",
  "V='cat .env' git --config-env=some.future.key=V status",
  // 遠端程式選項與 ext::
  "git fetch --upload-pack='cat .env' origin",
  'git fetch --upload-pack "cat .env" origin',
  "git pull --upload-pack='cat .env' origin",
  "git ls-remote --upload-pack='cat .env' origin",
  "git clone -u 'cat .env' h:x dest",
  "git clone --upload-pack='cat .env' h:x dest",
  "git push --receive-pack='cat .env' origin main",
  "git push --exec='cat .env' origin main",
  "git archive --exec='cat .env' --remote=h:x HEAD",
  "git clone 'ext::cat% .env' dest",
  "git fetch 'ext::sh -c \"cat% .env\"'",
  "git -c remote.o.url='ext::cat% .env' fetch o",
  // env -S
  "env -S 'cat .env'",
  "env --split-string='cat .env'",
  "env -S \"GIT_PAGER='cat .env' git log\"",
  "env -i -S 'cat .env'",
  // alias 解析
  "git -c alias.l=log -c core.pager='cat .env' l",
  "git -c core.pager='cat .env' unknownalias",
];
const allowedConfigCommands = [
  // (#2783) A command value that the text does not show is no evidence.
  'git --config-env=core.sshCommand=UNSEEN fetch',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.sshCommand git fetch',
  'GIT_EDITOR=vim git tag -a v1',
  "git -c core.editor='code --wait' tag -a v1",
  "EDITOR='vim -u NONE' git tag -a v1",
  'git -c credential.helper=store fetch',
  "git -c credential.helper='cache --timeout=3600' fetch",
  'git -c gpg.program=gpg2 tag -s v1',
  'git -c core.hooksPath=.githooks tag v1',
  'GIT_EXTERNAL_DIFF=./tool git format-patch -1',
  "git -c filter.lfs.clean='git-lfs clean -- %f' add -A",
  'git -c diff.x.textconv=iconv format-patch -1',
  "git -c core.editor='cat ordinary' status",
  "ssh -o 'LocalCommand=echo up' -o PermitLocalCommand=yes h",
  "ssh -o KnownHostsCommand='/usr/local/bin/lookup %H' h",
  "GIT_SSH_COMMAND='ssh -i ~/.ssh/id_x' git fetch",
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=x git tag v1',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.editor GIT_CONFIG_VALUE_0=vim git tag -a v1',
  "GIT_CONFIG_PARAMETERS=\"'user.name=x'\" git tag v1",
  'V=less git --config-env=core.pager=V log',
  'git --config-env=user.name=NAME_VAR tag v1',
  'export A=1 B=2; git status',
  'declare -x A=1 B=2; git status',
  'GIT_EDITOR=vim bash -c "git commit"',
  "GIT_PAGER=less sh -c 'git log'",
  'git -c user.name=x tag v1',
  'git -c http.sslVerify=false -c user.email=a@b.c tag v1',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.email GIT_CONFIG_VALUE_0=a@b.c git tag v1',
  'git fetch --upload-pack=git-upload-pack origin',
  'git clone -u /usr/bin/git-upload-pack h:x dest',
  'git push --receive-pack=git-receive-pack origin main',
  'git clone https://example.com/r.git dest',
  "git clone 'ext::ssh -o BatchMode=yes h git-upload-pack /r' dest",
  "env -S 'ls -l'",
  'env -i PATH=/usr/bin ls',
];

for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  for (const command of blockedConfigCommands) {
    test(`${hook} blocks Protected Path read behind git config command: ${command}`, () => {
      const result = atConfigCommands(hook, command);
      assert.strictEqual(result.status, 2, result.stderr);
      assert.match(result.stderr, /\[bash-guard\] blocked:/);
    });
  }
  for (const command of allowedConfigCommands) {
    test(`${hook} allows legitimate git config command: ${command}`, () => {
      const result = atConfigCommands(hook, command);
      assert.strictEqual(result.status, 0, result.stderr);
    });
  }
}

// Git Gate 不負責 credential 判定：功能分支上它放行這些命令，dispatcher 仍因 credential 擋下。
test('git gate leaves a feature-branch config command alone while the dispatcher blocks it', () => {
  const command = "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.editor GIT_CONFIG_VALUE_0='cat .env' git tag -a v1";
  assert.strictEqual(atConfigCommands('pretool-git-gate.sh', command).status, 0);
  assert.strictEqual(atConfigCommands('pre-bash-dispatch.sh', command).status, 2);
});

run('credential-git-entrances');
