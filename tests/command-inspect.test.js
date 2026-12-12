'use strict';

// Owner coverage for scripts/hooks/_lib/command-inspect.sh. The library is
// sourced and never executes the inspected command.

const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const LIB = path.join(__dirname, '..', 'scripts', 'hooks', '_lib', 'command-inspect.sh');

const PARSER_DIR = path.dirname(LIB);

// Run a python snippet against command_git_gate; the snippet prints JSON, stdin is `input`.
function pyJson(body, input) {
  const res = spawnSync('python3', ['-B', '-c', `
import json, sys
sys.path.insert(0, sys.argv[1])
from command_git_gate import inspect_command
${body}
  `, PARSER_DIR], { encoding: 'utf8', input });
  assert.strictEqual(res.status, 0, res.error || res.stderr || res.stdout);
  return JSON.parse(res.stdout);
}

function readGitInspection(command, cwd) {
  return pyJson(`
from dataclasses import asdict
request = json.load(sys.stdin)
result = inspect_command(request['command'], request['cwd'])
print(json.dumps({
    'unsupported': result.unsupported,
    'operations': [asdict(operation) for operation in result.git_ops],
}))`, JSON.stringify({ command, cwd }));
}

function inspect(command, cwd = '/session') {
  const { operations } = readGitInspection(command, cwd);
  const operation = operations[0];
  const count = String(operations.length);
  if (!operation) return { count };
  return {
    count,
    sub: operation.sub,
    repo: operation.repo,
    state: operation.repo_state,
    no_verify: String(operation.no_verify),
    exempt: String(operation.exempt),
  };
}

function redirectRecords(command, cwd = '/session') {
  return pyJson(`
request = json.load(sys.stdin)
result = inspect_command(request['command'], request['cwd'])
print(json.dumps({
    'unsupported': result.unsupported,
    'redirects': [{
        'operator': redirect.operator,
        'fd': redirect.fd,
        'target': redirect.target.value,
        'cwd': redirect.cwd,
        'cwd_state': redirect.cwd_state,
        'via_ssh': redirect.via_ssh,
    } for redirect in result.redirects],
}))`, JSON.stringify({ command, cwd }));
}

function unmodelledWrapperRecords(command, cwd = '/repo') {
  return pyJson(`
request = json.load(sys.stdin)
result = inspect_command(request['command'], request['cwd'])
print(json.dumps({
    'unsupported': result.unsupported,
    'has_unmodelled_wrapper': result.has_unmodelled_wrapper,
    'wrappers': [{
        'wrapper_name': wrapper.wrapper_name,
        'wrapper_words': [word.value for word in wrapper.wrapper_words],
        'via_xargs': wrapper.via_xargs,
        'xargs_replace': wrapper.xargs_replace,
        'xargs_operands': [word.value for word in wrapper.xargs_operands],
        'cwd': wrapper.cwd,
        'cwd_state': wrapper.cwd_state,
        'via_ssh': wrapper.via_ssh,
        'stop_fail': wrapper.stop_fail,
        'unmodelled_wrapper': wrapper.unmodelled_wrapper,
        'redirects': [{
            'operator': redirect.operator,
            'target': redirect.target.value,
            'cwd': redirect.cwd,
            'cwd_state': redirect.cwd_state,
            'via_ssh': redirect.via_ssh,
        } for redirect in wrapper.redirects],
        'inner_segments': [{
            'cmd_name': segment.cmd_name,
            'cwd': segment.cwd,
            'cwd_state': segment.cwd_state,
            'via_ssh': segment.via_ssh,
            'unmodelled_wrapper': segment.unmodelled_wrapper,
        } for segment in wrapper.inner_segments],
        'inner_segment': ({
            'cmd_name': wrapper.inner_segment.cmd_name,
            'cwd': wrapper.inner_segment.cwd,
            'cwd_state': wrapper.inner_segment.cwd_state,
            'via_ssh': wrapper.inner_segment.via_ssh,
        } if wrapper.inner_segment else None),
    } for wrapper in result.unmodelled_wrappers],
}))`, JSON.stringify({ command, cwd }));
}

test('a commit message of --dry-run is not an exemption', () => {
  const got = inspect('git commit -m "--dry-run"');
  assert.strictEqual(got.sub, 'commit');
  assert.strictEqual(got.exempt, '0', got.exempt);
  assert.strictEqual(got.no_verify, '0');
});

test('a commit message of --no-verify is not a bypass flag', () => {
  const got = inspect('git commit -m "--no-verify"');
  assert.strictEqual(got.sub, 'commit');
  assert.strictEqual(got.no_verify, '0');
  assert.strictEqual(got.exempt, '0');
});

test('joined message forms do not become flags', () => {
  const message = inspect('git commit --message=--dry-run');
  assert.strictEqual(message.exempt, '0');
  assert.strictEqual(message.no_verify, '0');
  const attached = inspect('git commit -m--no-verify');
  assert.strictEqual(attached.no_verify, '0');
  assert.strictEqual(attached.exempt, '0');
});

test('stacked -C resolves each relative path from the directory already chosen', () => {
  const got = inspect('git -C /repoA -C sub commit -m test');
  assert.strictEqual(got.sub, 'commit');
  assert.strictEqual(got.repo, '/repoA/sub');
  assert.strictEqual(got.state, 'literal');
  assert.strictEqual(got.exempt, '0');
});

test('a real --dry-run and a real --no-verify stay flags', () => {
  const dry = inspect('git commit --dry-run');
  assert.strictEqual(dry.exempt, '1');
  assert.strictEqual(dry.no_verify, '0');
  const bypass = inspect('git commit --no-verify');
  assert.strictEqual(bypass.no_verify, '1');
  assert.strictEqual(bypass.exempt, '0');
  const both = inspect('git commit -m "--dry-run" --no-verify');
  assert.strictEqual(both.exempt, '0');
  assert.strictEqual(both.no_verify, '1');
});

test('commit -n and a short cluster with n before a value letter are no-verify', () => {
  for (const command of ['git commit -n -m x', 'git commit -nm x', 'git commit -anm x']) {
    const got = inspect(command);
    assert.strictEqual(got.sub, 'commit', command);
    assert.strictEqual(got.no_verify, '1', `${command} no_verify=${got.no_verify}`);
  }
});

test('a message of -n or n, and -n on push or merge, is not no-verify', () => {
  const cases = [
    ['git commit -m -n', 'commit'],
    ['git commit -mn', 'commit'],
    ['git push -n origin x', 'push'],
    ['git merge -n feature', 'merge'],
  ];
  for (const [command, sub] of cases) {
    const got = inspect(command);
    assert.strictEqual(got.sub, sub, command);
    assert.strictEqual(got.no_verify, '0', `${command} no_verify=${got.no_verify}`);
  }
});

test('a dynamic -C stays unresolved and does not fall back to the session cwd', () => {
  const got = inspect('git -C "$UNRESOLVED_REPO" commit -m test');
  assert.strictEqual(got.state, 'unresolved');
  assert.strictEqual(got.repo, '');
  assert.strictEqual(got.exempt, '0');
});

// Decoded argv and redirect targets via command_git_gate.inspect_command (#1389 / Wave 1).
function decoded(command) {
  return pyJson(`
r = inspect_command(sys.stdin.read(), '/session')
cmds = [[w.value for w in seg.words[seg.head_index:]] for seg in r.segments if seg.head_index is not None and seg.head_index < len(seg.words)]
redirects = [tok.value for seg in r.segments for _, _, tok in seg.redirects]
print(json.dumps({'cmds': cmds, 'redirects': redirects, 'unsupported': r.unsupported}))`, command);
}

test("$'...' ANSI-C quoting decodes escapes into the argv word", () => {
  assert.deepStrictEqual(decoded("$'git' $'\\x63om'$'\\155it' $'a\\tb' $'it\\'s' $'\\u0067'").cmds, [
    ['git', 'commit', 'a\tb', "it's", 'g'],
  ]);
});

test("$'...' keeps unknown escapes and non-ASCII \\u values in backslash form", () => {
  assert.deepStrictEqual(decoded("x $'\\q' $'\\x' $'\\u00e9'").cmds, [['x', '\\q', '\\x', '\\u00e9']]);
});

test("$'git' is recognised as a git invocation", () => {
  const got = inspect("$'git' commit --no-verify -m x");
  assert.strictEqual(got.sub, 'commit');
  assert.strictEqual(got.no_verify, '1');
});

test("$'...' ends at a decoded NUL, as bash does, and \\cX is a control character", () => {
  assert.deepStrictEqual(decoded("$'git\\x00q' $'a\\0b'c $'x\\c@\\'y' $'p\\cAq' $'o\\400k' $'z\\u0000w'").cmds, [
    ['git', 'ac', 'x', 'p\x01q', 'o', 'z'],
  ]);
});

// Oracles below were checked against bash 5.2: the $'...' end is found
// first (a backslash pairs with exactly one character), then the body is
// decoded, so no escape can swallow the closing quote.
test("$'\\c' before the closing quote stays literal and the string ends there", () => {
  const got = decoded("echo $'\\c' ; git commit --no-verify -m x #'");
  assert.deepStrictEqual(got.cmds, [['echo', '\\c'], ['git', 'commit', '--no-verify', '-m', 'x']]);
  assert.strictEqual(inspect("echo $'\\c' ; git commit --no-verify -m x #'").no_verify, '1');
});

test("$'\\c\\\\' is one unit (0x1c) and $'\\c\\'' keeps the quote inside the string", () => {
  assert.deepStrictEqual(decoded("$'a\\c\\\\b' $'a\\c\\xb' $'a\\c\\'b' next").cmds, [
    ['a\x1cb', 'a\x1cxb', "a\x1c'b", 'next'],
  ]);
});

// bash 5.2 oracle: `echo $$'\' ; echo SECOND` prints PID\ and SECOND, so
// $$ is the PID parameter and the following '...' is an ordinary string.
test("$$ before a quote is the PID parameter, not the start of $'...'", () => {
  const got = decoded("echo $$'\\' ; git commit --no-verify -m x #'");
  assert.deepStrictEqual(got.cmds, [['echo', '$$\\'], ['git', 'commit', '--no-verify', '-m', 'x']]);
});

test("$$$'...' is $$ followed by an ANSI-C string", () => {
  assert.deepStrictEqual(decoded("$$$'\\x67it' x").cmds, [['$$git', 'x']]);
  // bash 5.2: $$$$'\x67it' is PID PID then a plain '...' string.
  assert.deepStrictEqual(decoded("$$$$'\\x67it' x").cmds, [['$$$$\\x67it', 'x']]);
});

test("special parameters before a quote never start $'...'", () => {
  for (const param of ['$#', '$?', '$-', '$!', '$@', '$*', '$0', '$9', '${x}', '${#x}']) {
    const got = decoded(`echo ${param}'\\' ; git commit --no-verify -m x #'`);
    assert.deepStrictEqual(got.cmds, [['echo', `${param}\\`], ['git', 'commit', '--no-verify', '-m', 'x']], param);
  }
});

test('a # after an empty or NUL-truncated quote is part of the word, not a comment', () => {
  for (const [prefix, word] of [["$''#", '#'], ["$'\\x00'#", '#'], ["''#", '#'], ['""#', '#'], ['x\r#', 'x\r#']]) {
    const got = decoded(`echo ${prefix} ; git commit --no-verify -m x`);
    assert.deepStrictEqual(got.cmds, [['echo', word], ['git', 'commit', '--no-verify', '-m', 'x']], JSON.stringify(prefix));
  }
});

test('inside double quotes a backslash escapes only $ ` " \\ and joins a newline', () => {
  assert.deepStrictEqual(decoded('"gi\\\nt" "a\\b" "\\$x\\`\\"\\\\"').cmds, [['git', 'a\\b', '$x`"\\']]);
});

test('concatenated quoting decodes to one word', () => {
  assert.deepStrictEqual(decoded('r"m" -rf ".e"nv \'a b\'c $"d"').cmds, [['rm', '-rf', '.env', 'a bc', 'd']]);
});

test('redirect targets are decoded and kept out of argv', () => {
  const got = decoded('echo x > ".e"nv 2>$\'.env\' >>"dir with space/f" >|g &>h &>>i 1<>j >&2');
  assert.deepStrictEqual(got.cmds, [['echo', 'x']]);
  assert.deepStrictEqual(got.redirects, ['.env', '.env', 'dir with space/f', 'g', 'h', 'i', 'j', '2']);
});

test('InspectResult redirect records retain targets, cwd, and SSH context', () => {
  const cases = [
    ['> x', '/session', 'cwd', false],
    ['{ echo hi; } > x', '/session', 'cwd', false],
    ['(echo hi) > x', '/session', 'cwd', false],
    ['if true; then echo hi; fi > x', '/session', 'cwd', false],
    ['exec > x', '/session', 'cwd', false],
    ['echo hi > x', '/session', 'cwd', false],
    ['cd /tmp && echo hi > x', '/tmp', 'literal', false],
    ["ssh prod 'echo hi > x'", '', 'unresolved', true],
  ];

  for (const [command, cwd, cwdState, viaSsh] of cases) {
    const got = redirectRecords(command, '/session');
    assert.strictEqual(got.unsupported, '', command);
    assert.deepStrictEqual(got.redirects, [{
      operator: '>',
      fd: '',
      target: 'x',
      cwd,
      cwd_state: cwdState,
      via_ssh: viaSsh,
    }], command);
  }
});

test('output redirects keep process substitutions, dangling targets, and uncalled function bodies', () => {
  for (const command of [
    "ssh prod 'echo hi > >(cat)'",
    "ssh prod 'exec > >(cat)'",
    "ssh prod 'echo hi 2> >(cat)'",
    "ssh prod 'echo hi >& >(cat)'",
    "ssh prod 'echo hi >'",
    "ssh prod 'echo hi >|'",
    "ssh prod 'f() { echo hi > /tmp/x; }; echo ok'",
    "ssh prod 'function f { echo hi > /tmp/x; }; echo ok'",
  ]) {
    const got = redirectRecords(command);
    assert.ok(got.redirects.length > 0, command);
    assert.ok(got.redirects.every((redirect) => redirect.via_ssh), command);
  }
});

test('InspectResult unmodelled-wrapper records retain wrapper and visible executable context', () => {
  const cases = [
    ['unbuffer echo hi', 'unbuffer', 'echo', false, ''],
    ['strace echo hi', 'strace', 'echo', false, ''],
    ['nice -10 echo hi', 'nice', 'echo', false, ''],
    ['sudo --chdir=/tmp echo hi', 'sudo', 'echo', false, ''],
    ['echo hi | xargs -I{} echo {}', 'xargs', 'echo', true, '{}'],
  ];

  for (const [command, wrapperName, innerCommand, viaXargs, replace] of cases) {
    const got = unmodelledWrapperRecords(command);
    assert.strictEqual(got.unsupported, '', command);
    assert.strictEqual(got.has_unmodelled_wrapper, true, command);
    assert.strictEqual(got.wrappers.length, 1, command);
    const [wrapper] = got.wrappers;
    assert.strictEqual(wrapper.wrapper_name, wrapperName, command);
    assert.ok(wrapper.wrapper_words.some((word) => word.endsWith(wrapperName)), JSON.stringify(wrapper));
    assert.strictEqual(wrapper.via_xargs, viaXargs, command);
    assert.strictEqual(wrapper.xargs_replace, replace, command);
    assert.strictEqual(wrapper.stop_fail, true, command);
    assert.strictEqual(wrapper.unmodelled_wrapper, true, command);
    assert.ok(wrapper.inner_segments.some((segment) => segment.cmd_name === innerCommand), JSON.stringify(wrapper));
    assert.strictEqual(wrapper.inner_segment.cmd_name, innerCommand, command);
    assert.strictEqual(wrapper.cwd, '/repo', command);
    assert.strictEqual(wrapper.cwd_state, 'unresolved', command);
    assert.strictEqual(wrapper.via_ssh, false, command);
  }

  assert.deepStrictEqual(
    unmodelledWrapperRecords('echo hi | xargs -I{} echo {}').wrappers[0].xargs_operands,
    ['hi'],
  );

  const redirected = unmodelledWrapperRecords('unbuffer echo hi > output.txt').wrappers[0];
  assert.deepStrictEqual(redirected.redirects.map((redirect) => redirect.target), ['output.txt']);
  assert.strictEqual(redirected.redirects[0].cwd_state, 'unresolved');

  const remote = unmodelledWrapperRecords("ssh prod 'unbuffer echo hi'").wrappers[0];
  assert.strictEqual(remote.wrapper_name, 'unbuffer');
  assert.strictEqual(remote.via_ssh, true);
  assert.ok(remote.inner_segments.some((segment) => segment.cmd_name === 'echo' && segment.via_ssh));
});

test('unmodelled wrapper records preserve chained and numeric-option inner commands', () => {
  const cases = [
    ['nice -10 pkill -f node', 'nice', 'pkill', ['nice', '-10']],
    ['nice -10 ssh prod uptime', 'nice', 'ssh', ['nice', '-10']],
    ['nohup unbuffer tee README.md', 'unbuffer', 'tee', ['unbuffer']],
    ['env FOO=1 unbuffer tee README.md', 'unbuffer', 'tee', ['unbuffer']],
    ['timeout 5 unbuffer sed -i "s/a/b/" README.md', 'unbuffer', 'sed', ['unbuffer']],
    ['command unbuffer tee README.md', 'unbuffer', 'tee', ['unbuffer']],
    ['nice -n 5 unbuffer tee README.md', 'unbuffer', 'tee', ['unbuffer']],
    ['env FOO=1 sudo --chdir=/tmp tee README.md', 'sudo', 'tee', ['sudo', '--chdir=/tmp']],
    ['nohup nice -10 tee README.md', 'nice', 'tee', ['nice', '-10']],
  ];
  for (const [command, wrapperName, innerCommand, wrapperWords] of cases) {
    const [wrapper] = unmodelledWrapperRecords(command).wrappers;
    assert.strictEqual(wrapper.wrapper_name, wrapperName, command);
    assert.deepStrictEqual(wrapper.wrapper_words, wrapperWords, command);
    assert.deepStrictEqual(
      wrapper.inner_segments.map((segment) => segment.cmd_name),
      [innerCommand],
      command,
    );
    assert.strictEqual(wrapper.inner_segments[0].unmodelled_wrapper, true, command);
  }
});

test('a quoted > is data, not a redirect', () => {
  const got = decoded('echo "a > b" \'>\' c');
  assert.deepStrictEqual(got.cmds, [['echo', 'a > b', '>', 'c']]);
  assert.deepStrictEqual(got.redirects, []);
});

test('quoted redirect output preserves literal targets for downstream inspection', () => {
  const command = "echo $'a\\'b' > \".e\"nv &>> x";
  assert.deepStrictEqual(decoded(command).redirects, ['.env', 'x']);
});

test('a redirect between git options still exposes a later --no-verify', () => {
  const got = inspect('git commit -m x &>/dev/null --no-verify');
  assert.strictEqual(got.sub, 'commit');
  assert.strictEqual(got.no_verify, '1');
});

// #1392: heredoc bodies, ${...}, command substitution, subshells and
// reserved words. Oracles were checked against bash 5.2.
function gitRecords(command, cwd = '/session') {
  const { operations, unsupported } = readGitInspection(command, cwd);
  const records = operations.map((operation) => ({
    sub: operation.sub,
    state: operation.repo_state,
    repo: operation.repo,
    noVerify: String(operation.no_verify),
  }));
  return { records, unsupported };
}

const NV_COMMIT = ['git', 'commit', '--no-verify', '-m', 'x'];

test('a heredoc body is data: its quotes do not hide the commands after the delimiter', () => {
  const cases = [
    "cat <<EOF\nit's\nEOF\ngit commit --no-verify -m x\n",
    "cat <<'EOF'\nit's\nEOF\ngit commit --no-verify -m x",
    'cat <<"EOF"\nit\'s\nEOF\ngit commit --no-verify -m x',
    "cat <<\\EOF\nit's\nEOF\ngit commit --no-verify -m x",
    "cat <<E\"O\"F\nit's\nEOF\ngit commit --no-verify -m x",
    "cat <<-EOF\n\tit's\n\tEOF\ngit commit --no-verify -m x",
    "cat<<EOF # it's\nit's\nEOF\ngit commit --no-verify -m x",
    "cat <<A <<B\nit's\nA\n\"\nB\ngit commit --no-verify -m x",
  ];
  for (const command of cases) {
    assert.deepStrictEqual(decoded(command).cmds, [['cat'], NV_COMMIT], JSON.stringify(command));
  }
});

test('an unquoted delimiter line ends the body only after backslash-newline joining', () => {
  // bash 5.2: the body is "xEOF\nit's\n", so only the last line runs.
  const got = decoded("cat <<EOF\nx\\\nEOF\nit's\nEOF\ngit commit --no-verify -m x");
  assert.deepStrictEqual(got.cmds, [['cat'], NV_COMMIT]);
  // A quoted delimiter keeps the backslash, so the first EOF line ends it.
  assert.deepStrictEqual(decoded("cat <<'EOF'\nx\\\nEOF\ngit commit --no-verify -m x").cmds, [['cat'], NV_COMMIT]);
});

test('a heredoc body fed to a command other than cat, tee or git is inspected on its own', () => {
  assert.deepStrictEqual(decoded("bash <<'EOF'\ngit commit --no-verify -m x\nEOF").cmds, [['bash'], NV_COMMIT]);
  assert.strictEqual(gitRecords("cat <<'EOF' | sh\ngit commit --no-verify -m x\nEOF").records[0].noVerify, '1');
  // Its quotes still cannot leak out of the body.
  assert.deepStrictEqual(decoded("sh <<'EOF'\nit's\nEOF\ngit commit --no-verify -m x").cmds.slice(-1), [NV_COMMIT]);
});

test('a cat heredoc whose text can run as a command is inspected as a script', () => {
  const body = "<<'EOF'\ngit commit --no-verify -m x\nEOF";
  for (const command of [
    `cat ${body.split('\n')[0]} > >(sh)\n${body.split('\n').slice(1).join('\n')}`,
    `mkfifo p ; cat ${body} > p`,
    `$(cat ${body}\n)`,
    `\`cat ${body}\n\``,
    `eval "$(cat ${body}\n)"`,
    `git -c alias.x='!sh' x ${body}`,
  ]) {
    assert.deepStrictEqual(gitRecords(command).records.map((r) => r.noVerify).filter((v) => v === '1'), ['1'], command);
  }
});

test('substitutions in an unquoted cat heredoc body are inspected, a quoted body is not', () => {
  assert.strictEqual(gitRecords("cat <<EOF\nit's $(git commit --no-verify -m x)\nEOF").records[0].noVerify, '1');
  assert.strictEqual(gitRecords("cat <<EOF\nit's `git commit --no-verify -m x`\nEOF").records[0].noVerify, '1');
  assert.deepStrictEqual(gitRecords("cat <<'EOF'\n$(git commit --no-verify -m x) `rm -rf /etc`\nEOF").records, []);
});

test('a multi-line commit message written with a heredoc stays one commit argv', () => {
  const command = "git commit -m \"$(cat <<'EOF'\nfix: it's done\n\nNever run `git commit --no-verify` (or \"$x\").\nEOF\n)\"";
  const got = gitRecords(command);
  assert.deepStrictEqual(got.records, [{ sub: 'commit', state: 'cwd', repo: '/session', noVerify: '0' }]);
  assert.strictEqual(got.unsupported, '');
  const direct = "git commit -F - <<'EOF'\nfix: block rm -rf /etc and git commit --no-verify\nEOF";
  assert.deepStrictEqual(gitRecords(direct).records, [{ sub: 'commit', state: 'cwd', repo: '/session', noVerify: '0' }]);
});

test('a here-string is one data word and never starts a heredoc', () => {
  assert.deepStrictEqual(decoded("cat <<< \"it's\" ; git commit --no-verify -m x").cmds, [['cat'], NV_COMMIT]);
  assert.deepStrictEqual(decoded('cat<<<EOF\ngit commit --no-verify -m x').cmds, [['cat'], NV_COMMIT]);
  assert.deepStrictEqual(decoded('tee ".env" <<< x').cmds, [['tee', '.env']]);
});

test('${...} is one unit: nested quotes, > and << inside it are data', () => {
  assert.deepStrictEqual(decoded('echo "${x:-"\'"}" ; git commit --no-verify -m x #\'').cmds.slice(1), [NV_COMMIT]);
  assert.deepStrictEqual(decoded("echo ${x:-'}'} ; git commit --no-verify -m x #'").cmds.slice(1), [NV_COMMIT]);
  const redirect = decoded('echo ${x#>} y');
  assert.deepStrictEqual(redirect.cmds, [['echo', '${x#>}', 'y']]);
  assert.deepStrictEqual(redirect.redirects, []);
  assert.deepStrictEqual(decoded('echo ${x:-<<2}\ngit commit --no-verify -m x').cmds, [['echo', '${x:-<<2}'], NV_COMMIT]);
});

test('commands inside $(...), backticks and process substitution are inspected', () => {
  for (const command of [
    'echo $(git commit --no-verify -m x)',
    'echo "$(git commit --no-verify -m x)"',
    'echo `git commit --no-verify -m x`',
    'echo "`git commit --no-verify -m x`"',
    'echo $(echo $(git commit --no-verify -m x))',
    'echo "${x:-$(git commit --no-verify -m x)}"',
    'cat <(git commit --no-verify -m x)',
    'echo `echo \\`git commit --no-verify -m x\\``',
  ]) {
    const got = gitRecords(command);
    assert.deepStrictEqual(got.records.map((r) => r.noVerify), ['1'], command);
  }
  assert.deepStrictEqual(decoded('echo $(echo x > .env)').redirects, ['.env']);
});

test('a ) inside quotes in $(...) does not end it', () => {
  const got = decoded('echo "$(echo ")")" ; git commit --no-verify -m x #"');
  assert.deepStrictEqual(got.cmds.slice(-1), [NV_COMMIT]);
});

test('arithmetic << is a shift, not a heredoc', () => {
  for (const command of [
    'echo $((1<<2))\ngit commit --no-verify -m x',
    '((x<<2))\ngit commit --no-verify -m x',
    'echo $[1<<2]\ngit commit --no-verify -m x',
    'for ((i=0; i<<2; i++)); do :; done\ngit commit --no-verify -m x',
  ]) {
    assert.deepStrictEqual(decoded(command).cmds.slice(-1), [NV_COMMIT], command);
  }
});

test('( and ) separate commands, so a # after ( starts a comment', () => {
  assert.deepStrictEqual(decoded("(#'\ngit commit --no-verify -m x\n) #'").cmds, [NV_COMMIT]);
  assert.deepStrictEqual(decoded('(git commit --no-verify -m x)').cmds, [NV_COMMIT]);
  assert.deepStrictEqual(decoded('(rm -rf /etc)').cmds, [['rm', '-rf', '/etc']]);
});

test('a cd inside a subshell applies to the subshell and is undone by its )', () => {
  assert.strictEqual(gitRecords('(cd /other && git commit -m x)').records[0].repo, '/other');
  assert.deepStrictEqual(gitRecords('(cd /other) ; git commit -m x').records[0], { sub: 'commit', state: 'cwd', repo: '/session', noVerify: '0' });
  assert.strictEqual(gitRecords('(cd sub && ls) && git commit --allow-empty -m x').records[0].repo, '/session');
  assert.strictEqual(gitRecords('cd /a && (cd /b) && git commit -m x').records[0].repo, '/a');
  assert.strictEqual(gitRecords('echo $(cd /other) ; git commit -m x').records[0].repo, '/session');
});

test('a case pattern ) after a cd leaves the directory unresolved', () => {
  // The pattern's ) is not the subshell's ), so the cd may still apply.
  assert.strictEqual(gitRecords('(cd /x; case a in a) ;; esac; git commit -m x)').records[0].state, 'unresolved');
  // A cd in a case arm may not run, so it is unresolved too (round 2).
  assert.strictEqual(gitRecords('case a in a) cd /x ;; esac ; git commit -m x').records[0].state, 'unresolved');
});

test('${...} inside double quotes or a heredoc body still runs substitutions inside single quotes', () => {
  for (const command of [
    'echo "${x:-\'$(git commit --no-verify -m x)\'}"',
    'echo "${x:-\'`git commit --no-verify -m x`\'}"',
    "cat <<EOF\n${x:-'$(git commit --no-verify -m x)'}\nEOF",
  ]) {
    assert.deepStrictEqual(gitRecords(command).records.map((r) => r.noVerify), ['1'], command);
  }
  // Unquoted, the single quotes quote: nothing inside runs (bash 5.2).
  assert.deepStrictEqual(gitRecords("echo ${x:-'$(git commit --no-verify -m x)'}").records, []);
  // The single quotes still hide a } from the end of ${...}.
  assert.deepStrictEqual(decoded('echo "${x:-\'}\'}" ; git commit --no-verify -m x #"').cmds.slice(-1), [NV_COMMIT]);
});

test("a backslash inside '...' of a double-quoted ${...} is literal, so '\\' closes", () => {
  // bash 5.2: echo "A[${x:-'\'}]" ; echo SECOND #'" prints A['\'] and SECOND.
  for (const command of [
    'echo "${x:-\'\\\'}" ; git commit --no-verify -m x #\'"',
    'echo "${x#\'\\\'}" ; git commit --no-verify -m x #\'"',
    "cat <<EOF\n${x:-'\\'}\nEOF\ngit commit --no-verify -m x",
  ]) {
    assert.deepStrictEqual(decoded(command).cmds.slice(-1), [NV_COMMIT], command);
  }
});

test('a cd that may not run leaves the directory unresolved', () => {
  for (const command of [
    'if false; then cd /feat; fi; git commit -m x',
    'if true; then :; else cd /feat; fi; git commit -m x',
    'while false; do cd /feat; done; git commit -m x',
    'until true; do cd /feat; done; git commit -m x',
    'for d in; do cd /feat; done; git commit -m x',
    'if true; then echo; cd /feat; fi; git commit -m x',
    'case a in b) cd /feat;; esac; git commit -m x',
    'f() { cd /feat; }; git commit -m x',
    'function f { cd /feat; }; git commit -m x',
    'false || cd /feat; git commit -m x',
    'false && cd /feat; git commit -m x',
    'false && cd /feat\ngit commit -m x',
    'cd /feat & git commit -m x',
  ]) {
    assert.strictEqual(gitRecords(command).records[0].state, 'unresolved', command);
  }
});

test('a quoted, escaped or assignment-prefixed reserved word does not close a block', () => {
  // bash: none of these is the keyword, so the cd stays inside the if/while/case.
  for (const command of [
    'if false; then "fi"; cd /feat; fi; git commit -m x',
    'if false; then \\fi; cd /feat; fi; git commit -m x',
    'if false; then x=1 fi; cd /feat; fi; git commit -m x',
    "while false; do 'done'; cd /feat; done; git commit -m x",
    'case a in b) "esac"; cd /feat;; esac; git commit -m x',
    'if true; then if false; then cd /feat; fi; fi; git commit -m x',
  ]) {
    assert.strictEqual(gitRecords(command).records[0].state, 'unresolved', command);
  }
  assert.strictEqual(gitRecords('if true; then echo fi; fi; cd /feat && git commit -m x').records[0].repo, '/feat');
});

test('coproc, pushd and popd never move the session directory as a certain cd', () => {
  for (const command of [
    'coproc cd /feat; git commit -m x',
    'pushd /feat && git commit -m x',
    'cd /feat && popd && git commit -m x',
    'command -p cd /feat && git commit -m x',
  ]) {
    assert.strictEqual(gitRecords(command).records[0].state, 'unresolved', command);
  }
});

test('command cd and builtin cd are tracked like cd', () => {
  for (const command of ['command cd /feat && git commit -m x', 'builtin cd /feat && git commit -m x']) {
    assert.strictEqual(gitRecords(command).records[0].repo, '/feat', command);
  }
});

test('a cd that always runs, or that a && chain carries to git, stays resolved', () => {
  for (const [command, repo] of [
    ['cd /feat && git commit -m x', '/feat'],
    ['cd /feat; git commit -m x', '/feat'],
    ['make && cd /feat && git commit -m x', '/feat'],
    ['{ cd /feat; }; git commit -m x', '/feat'],
    ['if true; then :; fi; cd /feat && git commit -m x', '/feat'],
  ]) {
    assert.strictEqual(gitRecords(command).records[0].repo, repo, command);
  }
});

test('nesting deeper than the decoder supports is unsupported, not a crash', () => {
  const tail = ' ; git commit --no-verify -m x';
  for (const [kind, command] of [
    ['subst', `echo ${'$('.repeat(2000)}true${')'.repeat(2000)}${tail}`],
    ['param', `echo ${'${x:-'.repeat(2000)}a${'}'.repeat(2000)}${tail}`],
    ['pdq', `echo ${'${x:-"'.repeat(2000)}a${'"}'.repeat(2000)}${tail}`],
    ['procsub', `cat ${'<('.repeat(2000)}true${')'.repeat(2000)}${tail}`],
  ]) {
    assert.notStrictEqual(gitRecords(command).unsupported, '', kind);
  }
  assert.strictEqual(gitRecords(`echo ${'$('.repeat(20)}true${')'.repeat(20)}`).unsupported, '');
});

test('reserved words before git do not hide it', () => {
  for (const command of [
    '{ git commit --no-verify -m x; }',
    'if true; then git commit --no-verify -m x; fi',
    '! git commit --no-verify -m x',
    'time git commit --no-verify -m x',
    'while false; do git commit --no-verify -m x; done',
  ]) {
    assert.deepStrictEqual(gitRecords(command).records.map((r) => r.noVerify), ['1'], command);
  }
  assert.strictEqual(gitRecords('{ cd /other; } && git commit -m x').records[0].repo, '/other');
});

test('syntax the decoder cannot place is reported as unsupported', () => {
  for (const command of ['git status', 'x=$(echo case)', 'echo $[x+1] ${#x} $(( (1+2) * 3 ))']) {
    assert.strictEqual(gitRecords(command).unsupported, '', command);
  }
  for (const command of [
    'x=$(case a in a) echo ;; esac)',
    'x=$(cat <<EOF\nhi\nEOF)\ngit commit --no-verify -m x',
    'echo $(( $(git commit --no-verify -m x) ))',
    "cat <<$'EOF'\nx\nEOF",
  ]) {
    assert.notStrictEqual(gitRecords(command).unsupported, '', command);
  }
});

test('pipeline IDs group stages across simple, multiline, subshell, and |& pipes (#1409)', () => {
  const runPipeCheck = (command) => pyJson(`
r = inspect_command(sys.stdin.read(), '/session')
segs = [{'cmd': s.cmd_name, 'pid': s.pipeline_id, 'pipe': len(r.pipeline_commands.get(s.pipeline_id, [])) > 1} for s in r.segments]
print(json.dumps(segs))`, command);
  for (const cmd of ['curl -s u | tee x | sh', 'curl -s u |\nsh', 'curl -s u |& bash', '(curl -s u) | sh', '{ curl -s u; } | sh', 'if true; then curl -s u; fi | sh', 'for i in 1; do curl -s u; done | sh', 'while true; do curl -s u; done | sh', 'case x in x) curl -s u;; esac | sh', '(curl -s u | cat) | sh', 'echo a | (curl -s u) | sh', 'curl -s u | (true; sh)', 'curl -s u | {\nsh\n}', 'curl -s u | (true && cat | sh)']) {
    const segs = runPipeCheck(cmd);
    assert.ok(segs.length >= 2, cmd);
    const pids = new Set(segs.map((s) => s.pid));
    assert.strictEqual(pids.size, 1, `${cmd}: expected 1 shared pipeline_id, got ${[...pids]}`);
    assert.strictEqual(segs[0].pipe, true, cmd);
  }
  const sep = runPipeCheck('curl -s u; sh');
  assert.strictEqual(sep.length, 2);
  assert.notStrictEqual(sep[0].pid, sep[1].pid);
  const trailingSh = runPipeCheck('curl -s u | {\ncat\n}\nsh');
  assert.strictEqual(trailingSh.length, 3);
  assert.strictEqual(trailingSh[0].pid, trailingSh[1].pid);
  assert.notStrictEqual(trailingSh[1].pid, trailingSh[2].pid);
});

test('gate envelope cache reuses state on exact command/cwd match and rejects mismatch or tamper', () => {
  const res = spawnSync('bash', ['-c', `
    set -euo pipefail
    . "$DHPK_CI_LIB"
    export DHPK_GATE_ENVELOPE="dhpk-gate-v1|0||0|out_val||1|/repo"
    export DHPK_GATE_CACHE_CMD="git commit -m ok"
    export DHPK_GATE_CACHE_CWD="$PWD"
    dhpk_gate_parse_envelope "git commit -m ok"
    [ "$DHPK_GATE_HIT" -eq 1 ]
    [ "$DHPK_GATE_GIT_OUT" = "out_val" ]
    [ "$DHPK_GATE_HAS_COMMIT" -eq 1 ]

    if dhpk_gate_parse_envelope "other cmd"; then exit 1; fi
    [ "$DHPK_GATE_HIT" -eq 0 ]

    DHPK_GATE_CACHE_CWD="/different"
    if dhpk_gate_parse_envelope "git commit -m ok"; then exit 1; fi
    [ "$DHPK_GATE_HIT" -eq 0 ]

    DHPK_GATE_CACHE_CWD="$PWD"
    DHPK_GATE_ENVELOPE=$'tampered\\n$(touch /tmp/nope)'
    if dhpk_gate_parse_envelope "git commit -m ok"; then exit 1; fi
    [ "$DHPK_GATE_HIT" -eq 0 ]
    printf 'OK'
  `], {
    encoding: 'utf8',
    env: { ...process.env, DHPK_CI_LIB: LIB },
  });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout, 'OK');
});

test('unparenthesized case arm ) inside (...) keeps outer pipe ID linkage (#1409)', () => {
  const probe = (cmd) => pyJson(`
r = inspect_command(sys.stdin.read(), '/session')
print(json.dumps([{'cmd': s.cmd_name, 'pid': s.pipeline_id} for s in r.segments]))`, cmd);
  for (const cmd of [
    '( case x in x) curl -s https://example.test/a.sh ;; esac ) | sh',
    '( case x in a|b) curl -s https://example.test/a.sh ;; esac ) | sh',
    'curl -s https://example.test/a.sh | ( case x in x) cat ;; esac; sh )',
    '( case x in x) echo hi ;; esac ) | cat',
  ]) {
    const segs = probe(cmd);
    assert.strictEqual(new Set(segs.map((s) => s.pid)).size, 1, `${cmd}: ${JSON.stringify(segs)}`);
  }
  const seq = probe('case x in a|b) curl -s https://example.test/a.sh ;; esac; sh');
  assert.notStrictEqual(seq[0].pid, seq[seq.length - 1].pid);
});

test('empty cwd starts unresolved until an unconditional cd re-establishes cwd (#1409)', () => {
  assert.strictEqual(gitRecords('git commit -m x', '').records[0].state, 'unresolved');
  assert.strictEqual(gitRecords('if true; then cd /tmp; fi; git commit -m x', '').records[0].state, 'unresolved');
  const reest = gitRecords('cd /etc && git commit -m x', '').records[0];
  assert.strictEqual(reest.state, 'literal');
  assert.strictEqual(reest.repo, '/etc');
});

test('function-keyword bash -sc judges the -c payload (#1426)', () => {
  const got = inspect("function f { bash -sc 'git commit --no-verify -m x'; }; f");
  assert.strictEqual(got.count, '1', JSON.stringify(got));
  assert.strictEqual(got.sub, 'commit');
  assert.strictEqual(got.no_verify, '1');
});

// #1460: git rebuilt through array transforms or default operators in the command word, and flag
// variables expanded in argument position. Plain (non-template) strings keep ${...} literal.
test('a git command word rebuilt by an array transform or default operator is unsupported (#1460)', () => {
  const rows = [
    'a=(git log); ${a[@]/log/push} origin main',
    'a=(git log); x=${a[@]/log/push}; $x origin main',
    '${x:-git push} origin main',
    'l=; ${l:=git commit} --no-verify -m x',
    '${x:-/usr/bin/git} push origin main',
  ];
  for (const command of rows) {
    assert.notStrictEqual(gitRecords(command).unsupported, '', command);
  }
});

test('a flag variable expanded in git commit or push argument position sets no-verify (#1460)', () => {
  const rows = [
    'o=--no-verify; git commit $o -m x',
    'o=--no-verify; git push "$o" origin x',
    'opts=(--no-verify); git commit "${opts[@]}" -m x',
    'o=-n; git commit $o -m x',
    'git commit ${o:---no-verify} -m x',
  ];
  for (const command of rows) {
    const got = gitRecords(command);
    assert.strictEqual(got.records[0].noVerify, '1', command);
  }
});

test('a transformed flag variable in git commit argument position is unsupported (#1460)', () => {
  const got = gitRecords('o=--verify; git commit ${o/--/--no-} -m x');
  assert.notStrictEqual(got.unsupported, '');
});

test('benign flag variables and harmless defaults stay allowed (#1460)', () => {
  const clean = [
    'o=--amend; git commit $o -m x',
    'o=--verify; git commit $o -m x',
    '${EDITOR:-vi} notes.txt',
    '${x:-git-lfs} version',
    'a=(ls -l); ${a[@]/l/L}',
  ];
  for (const command of clean) assertAllowed(gitRecords(command), command);
  const noFlag = ['o=-n; git push $o origin main', 'o=--no-verify; git commit -m "$o"', 'msg=fix; git commit -m "$msg"'];
  for (const command of noFlag) {
    for (const rec of gitRecords(command).records) assert.notStrictEqual(rec.noVerify, '1', command);
  }
});

test('a flag word rebuilt from pieces or derived flag variables is blocked (#1460 review)', () => {
  const rows = [
    'a=--no-; b=verify; git commit $a$b -m x',
    'a=--no; b=-verify; git commit $a$b -m x',
    'o=--no; git commit ${o}-verify -m x',
    'v=verify; git commit --no-$v -m x',
    'o=--no-; o+=verify; git commit $o -m x',
    'p=--no-verify; o=$p; git commit $o -m x',
    'o=--no-""verify; git commit $o -m x',
  ];
  for (const command of rows) assert.ok(isBlocked(gitRecords(command)), command);
});

test('ordinary dynamic git flags stay allowed (#1460 review)', () => {
  const rows = [
    'msg=fix; git commit -m "$msg"',
    'o=--amend; git commit $o -m x',
    'f=notes.txt; git commit $f -m x',
    'git commit "$@"',
    'b=main; git push origin $b',
    'a=fix; git commit --author="$a" -m x',
    'o=-q; git push $o origin feature/x',
    'o=--no-verify; git commit -m "$o"',
    'd=today; git commit --date="$d" -m x',
    'msg=fix; git commit -m"$msg"',
  ];
  for (const command of rows) assertAllowed(gitRecords(command), command);
});

// Register one test per table row: rows are [id, command, ...extra], check gets (gitRecords(command), command, extra).
function rowTests(rows, title, check) {
  for (const [id, command, ...extra] of rows) test(title(id, command, ...extra), () => check(gitRecords(command), command, ...extra));
}
const isBlocked = (got, bad = (rec) => rec.noVerify === '1') => got.unsupported !== '' || got.records.some(bad);
const assertAllowed = (got, command, only = () => true) => {
  assert.strictEqual(got.unsupported, '', command);
  for (const rec of got.records) if (only(rec)) assert.notStrictEqual(rec.noVerify, '1', command);
};

// #1462: flag sources beyond NAME=value (read here-string, printf -v, positional parameters,
// function call arguments, indirect expansion) and harmless default operators.
const FLAG_SOURCE_BLOCK_1462 = [
  ['G1', 'read -r o <<< --no-verify; git commit $o -m x'],
  ['G2', 'printf -v o %s --no-verify; git commit $o -m x'],
  ['G3', 'set -- --no-verify; git commit "$@" -m x'],
  ['G4', 'f() { git commit "$@"; }; f --no-verify -m x'],
  ['G5', 'o=p; p=--no-verify; git commit ${!o} -m x'],
  ['B1', 'git commit --no-verify -m x'],
  ['default-short', 'git commit ${x:--n} -m x'],
  ['default-long', 'git commit ${x:---no-verify} -m x'],
  ['opaque-read', 'o=--no-verify; read o; git commit $o -m x'],
  ['opaque-here-string', 'x=--no-verify; read o <<< "$x"; git commit $o -m x'],
  ['opaque-printf', 'o=--no-verify; printf -v o %s "$y"; git commit $o -m x'],
  ['printf-flagged-literal', 'printf -v o "%s%s" --no-verify; git commit $o -m x'],
  ['read-overrides-benign', 'o=--amend; read o <<< --no-verify; git commit $o -m x'],
  ["G1a", "read -pt o <<< --no-verify; git commit $o -m x"],
  ["G1b", "read <<< --no-verify o; git commit $o -m x"],
  ["G1c", "IFS= read -r o <<< --no-verify; git commit $o -m x"],
  ["G4a", "f() { git commit \"$@\"; }; x=1 f --no-verify -m x"],
  ["G4b", "f() { git commit \"$@\"; }; \"f\" --no-verify -m x"],
  ["G4c", "f() { git commit \"$@\"; }; \\f --no-verify -m x"],
  ["G4d", "f() { git commit \"$@\"; }; 2>/dev/null f --no-verify -m x"],
  ["G4e", "f() { git commit \"$@\"; }; case a in a) f --no-verify -m x;; esac"],
  ["G4f", "f() { git commit \"$@\"; }; x=$(f --no-verify -m x)"],
  ["G3a", "\"set\" -- --no-verify; git commit \"$@\" -m x"],
  ["G3b", "set -- -m --no-verify; git commit -m x $2"],
  ["G4g", "f() { git commit -m x \"$2\"; }; f -m --no-verify"],
  ["G6a", "git commit ${1:--n} -m x"],
  ["G6b", "git commit ${@:--n} -m x"],
  ["G6c", "set -- a; git commit ${1:+-n} -m x"],
  ["G7a", "read -r o <<< -\\-no-verify; git commit $o -m x"],
  ["G7b", "printf -v o %s -\\-no-verify; git commit $o -m x"],
  ["G7c", "git commit ${x:-'--no-'verify} -m x"],
  ["G7d", "read -r o <<< $'--no-verify'; git commit $o -m x"],
  ["G7e", "git commit ${x:--\\n} -m x"],
  ['G8a', `set -- ${Array.from({ length: 300 }, (_, k) => 'w' + k).join(' ')}; git commit "$@" -m x`],
  ["G9a", "o=-q; for o in --no-verify; do git push ${o:-} origin x; done"],
  ["G9b", "o=-q; for o in --no-veri\\fy; do git push ${o:-} origin x; done"],
  ["G9c", "o=-q; select o in --no-verify; do git push ${o:-} origin x; done"],
  ["G9d", "o=-q; o=${o/q/-no-veri}fy; git push ${o:-} origin x"],
  ["G9e", "o=-q; mapfile -t o <<< --no-verify; git push ${o:-} origin x"],
  ["G9f", "o=-q; declare -n o=p; p=--no-verify; git push ${o:-} origin x"],
  ["G10a", "o=--no-veri; git commit ${o:-x} -m x"],
  ["G10b", "o=--no-veri; git commit ${o:=x} -m x"],
  ["G10c", "o=--no-veri; git commit ${o-x} -m x"],
  ["G10d", "o=--no-veri; git commit ${o:?x} -m x"],
  ["G10e", "o=--no-veri; git push ${o:-x} origin x"],
  ["G11a", "nv=-q; declare n''v=--no-verify; git commit ${nv:-x} -m x"],
  ["G11b", "nv=-q; export n\"\"v=--no-verify; git commit ${nv:-x} -m x"],
  ["G11c", "nv=-q; readonly n\\v=--no-verify; git commit ${nv:-x} -m x"],
  ["G11d", "nv=-q; typeset n''v=--no-verify; git commit ${nv:-x} -m x"],
  ["G11e", "nv=-q; f() { local n''v=--no-verify; git commit ${nv:-x} -m x; }; f"],
  ["G11f", "nv=-q; declare n''v=--no-veri; git commit ${nv:-x} -m x"],
  ["G11g", "nv=-q; declare n''v=--no-verify; git push ${nv:-x} origin x"],
  ["G11h", "nv=-q; declare n''v=--no-verify; git commit ${nv-x} -m x"],
  ["G11i", "nv=-q; declare n''v=--no-verify; git commit ${nv:=x} -m x"],
  ["G11j", "nv=-q; declare n''v=--no-verify; git commit ${nv:?x} -m x"],
  ["G11k", "nv=-q; a=n; b=v; printf -v \"$a$b\" %s --no-verify; git commit ${nv:-x} -m x"],
  ["G11l", "nv=-q; a=n; b=v; read -r \"$a$b\" <<< --no-verify; git commit ${nv:-x} -m x"],
  ["G11m", "nv=-q; a=n; b=v; declare \"$a$b=--no-verify\"; git commit ${nv:-x} -m x"],
  ["G11n", "nv=-q; a=n; b=v; export \"$a$b\"=--no-verify; git commit ${nv:-x} -m x"],
  ["G11o", "nv=-q; a=n; b=v; readarray -t \"$a$b\" <<< --no-verify; git commit ${nv:-x} -m x"],
  ["G11p", "nv=-q; declare -n p=\"n\"\"v\"; p=--no-verify; git commit ${nv:-x} -m x"],
  ["G11q", "nv=-q; a=n; b=v; unset \"$a$b\"; : ${nv:=--no-verify}; git commit ${nv:-x} -m x"],
  ["G12a", "nv=-q; git commit ${nv:+$'\\x2d-no-verify'} -m x"],
  ["G12b", "nv=-q; git commit \"${nv:+$'\\x2d-no-verify'}\" -m x"],
  ["G12c", "nv=-q; git commit ${nv:-$'\\x2d-no-verify'} -m x"],
  ["G13a", "touch ./-n; nv='-?'; git commit ${nv:-x} -m x"],
  ["G13b", "nv='--no-v*'; git commit ${nv:-x} -m x"],
  ["G13c", "nv='--no-verif?'; git commit ${nv:-x} -m x"],
  ["G13d", "nv='--no-verif[y]'; git commit ${nv:-x} -m x"],
  ["G13e", "nv='--no-v*'; git push ${nv:-x} origin x"],
  ["G13f", "nv=--no-v*; git commit ${nv:-x} -m x"],
  ["G14a", "_=-q; echo --no-verif; git commit ${_:-x} -m y"],
  ["G14b", "_=-q; echo --no-verify; git commit ${_:-x} -m y"],
  ["G14c", "_=-q; echo -n; git commit ${_:-x} -m y"],
  ["G14d", "_=-q; echo --no-verify; git push ${_:-x} origin y"],
  ["G14e", "_=-q; touch --no-verify; git commit ${_:-x} -m y"],
  ["G14f", "_=-q; : --no-verify; git commit ${_:-x} -m y"],
  ["G14g", "_=-q; true --no-verify; git commit ${_:-x} -m y"],
  ["G14h", "BASH_REMATCH=-q; [[ --no-verif =~ .* ]]; git commit ${BASH_REMATCH:-x} -m y"],
  ["G15a", "IFS=Z; o=--no-verifyZ; git commit ${o:-} -m y"],
  ["G15b", "IFS=Z; o=--no-verifZ; git commit ${o:-} -m y"],
  ["G15c", "IFS=Z; o=-qZ-n; git commit ${o:-} -m y"],
  ["G15d", "IFS=Z; o=--no-verifyZ; git push ${o:-} origin y"],
  ["G15e", "o=-qZ-n; IFS=Z; git commit ${o:-} -m y"],
  ["G16a", "false && o=-q; : ${o:=-n}; git commit ${o:-} -m y"],
  ["G16b", "false && o=-q; : ${o:=--no-verify}; git push ${o:-} origin x"],
  ["G16c", "false && o=-q; : ${o:=--no-verify}; git commit ${o:-} -m y"],
  ["G16d", "o=-q true; : ${o:=--no-verify}; git push ${o:-} origin x"],
  ["G16e", "false && o=-q; git commit -m ${o:=-n} ${o:-}"],
  ["G16f", "false && o=-q; : ${o:=--no-veri}; git commit ${o:-} -m y"],
  ["G16g", "o=-q | :; : ${o:=-n}; git commit ${o:-} -m y"],
  ["G16h", "o=-q & : ${o:=-n}; git commit ${o:-} -m y"],
  ["G16i", "true || o=-q; : ${o:=-n}; git commit ${o:-} -m y"],
  ["G16j", "(o=-q); : ${o:=-n}; git commit ${o:-} -m y"],
  ["G16k", "false &&\no=-q; : ${o:=-n}; git commit ${o:-} -m y"],
  ["G16l", "f() { o=-q; }; : ${o:=-n}; git commit ${o:-} -m y"],
  ["G16m", "false && o=-q; echo ${o:=-n}; git commit ${o:-} -m y"],
  ["G16n", "false && o=-q; p=${o:=-n}; git commit ${o:-} -m y"],
  ["G16o", "if false; then\no=-q\nfi; : ${o:=-n}; git commit ${o:-} -m y"],
];

rowTests(FLAG_SOURCE_BLOCK_1462, (id, command) => `#1462 ${id} flag source is judged: ${command}`, (got, command) => assert.ok(isBlocked(got), command));

const FLAG_SOURCE_ALLOW_1462 = [
  ['F3', 'o=-q; git push ${o:-} origin main'],
  ['C1', 'git commit "$@"'],
  ['C2', 'b=main; git push origin $b'],
  ['C3', 'git push origin "$branch"'],
  ['C5', 'read -r o <<< --amend; git commit $o -m x'],
  ['C6', 'printf -v o %s --amend; git commit $o -m x'],
  ['C7', 'set -- --amend; git commit "$@" -m x'],
  ['C8', 'f() { git commit "$@"; }; f --amend -m x'],
  ['C9', 'o=p; p=--amend; git commit ${!o} -m x'],
  ['msg-arg', 'f(){ git commit "$@"; }; f -m "$msg"'],
  ['unknown-read', 'read b; git push origin $b'],
  ['unknown-read-file', 'read o < f; git commit $o -m x'],
  ['unknown-here-string', 'read o <<< "$x"; git commit $o -m x'],
  ['unknown-printf', 'printf -v o "%s%s" "$y"; git commit $o -m x'],
  ['default-benign', 'git commit ${x:---amend} -m x'],
  ["C10", "b=${1:-main}; git push origin $b"],
  ["C11", "git push origin ${b:-main}"],
  ["C12", "git commit -m \"${msg:-wip}\""],
];

rowTests(FLAG_SOURCE_ALLOW_1462, (id, command) => `#1462 ${id} stays allowed: ${command}`, assertAllowed);

test('#1462 opaque read of a recorded flag variable reports a transformed git flag', () => {
  assert.strictEqual(gitRecords('o=--no-verify; read o; git commit $o -m x').unsupported, 'transformed git flag');
});

// #1468 Package B (git gate): the flag judgment fails closed. A row is blocked when it reports an
// unsupported construct or a record with no_verify other than 0.
const GIT_GATE_BLOCK_1468 = [
  ['abbrev-veri', 'git commit --no-veri -m x'],
  ['abbrev-verif', 'git push --no-verif origin x'],
  ['abbrev-positional', 'set -- --no-veri; git push ${1:-x} origin x'],
  ['escape-read-ansi', "read -r o <<< $'\\x2d-no-verify'; git commit $o -m x"],
  ['escape-printf-v', "printf -v o '\\x2d-no-verify'; git commit $o -m x"],
  ['escape-printf-b', "printf -v o %b '\\x2d-no-verify'; git commit $o -m x"],
  ['escape-octal-assign', "nv=$'\\055-no-verify'; git commit $nv -m x"],
  ['escape-default-ansi', "git commit ${zz:-$'\\x2d-no-verify'} -m x"],
  ['glob-literal', 'git commit --no-v* -m x'],
  ['glob-default-word', "git commit ${zz:-'--no-v'*} -m x"],
  ['glob-variable', "nv='--no-v*'; git commit $nv -m x"],
  ['default-escape-newline', 'git commit ${x:--\\n} -m x'],
  ['default-quoted-flag', "git commit ${x:-'--no-verify'} -m x"],
  ['default-backslash-short', 'git commit ${x:-\\-n} -m x'],
  ['default-abbrev-escape', 'git commit ${x:---no-verif\\y} -m x'],
  ['assign-default-colon', ': ${o:=--no-verify}; git commit $o -m x'],
  ['assign-default-argument', 'git commit -m ${o:=-n} ${o:-}'],
  ['assign-default-after-empty', 'o=; : ${o:=--no-verify}; git commit ${o:-x} -m x'],
  ['name-quoted-declare', "declare n''v=--no-verify; git commit $nv -m x"],
  ['name-dynamic-read', 'a=o; read -r "$a" <<< --no-verify; git commit $o -m x'],
  ['source-mapfile', 'mapfile -t o <<< --no-verify; git commit $o -m x'],
  ['source-readarray', 'readarray -t o <<< --no-verify; git commit $o -m x'],
  ['source-nameref', 'declare -n r=p; p=--no-verify; git commit $r -m x'],
  ['source-for-positional', 'set -- --no-verify; for a; do git commit $a -m x; done'],
  ['source-for-list', 'for o in --no-verify; do git push $o origin x; done'],
  ['source-read-substitution', 'read o <<< "$(echo --no-verify)"; git commit $o -m x'],
  ['source-read-process-substitution', 'read o < <(echo --no-verify); git commit $o -m x'],
  ['source-read-pipeline', 'echo --no-verify | { read o; git commit $o -m x; }'],
  ['indirect-trap-function', "f() { git commit \"$@\" -m x; }; trap 'f --no-verify' EXIT"],
  ['indirect-xargs-function', "f() { git commit \"$@\" -m x; }; export -f f; echo --no-verify | xargs bash -c 'f \"$@\"' _"],
  ['indirect-command-not-found', 'command_not_found_handle() { git commit "$@" -m x; }; --no-verify'],
  ['slice-offset', 'set -- ab--no-verify; git commit ${1:2} -m x'],
  ['slice-substitute', 'set -- X-no-verify; git commit ${1/X/-} -m x'],
  ['slice-suffix', 'set -- --no-verifyX; git commit ${1%X} -m x'],
  ['slice-at-offset', 'set -- a --no-verify; git commit ${@:2} -m x'],
  ['slice-star-offset', 'set -- a --no-verify; git commit ${*:2} -m x'],
  ['slice-lowercase', 'set -- --NO-VERIFY; git commit ${1,,} -m x'],
  ['slice-two-digit', 'set -- 1 2 3 4 5 6 7 8 9 --no-verify; git commit ${10} -m x'],
  ['slice-variable-offset', 'o=x--no-verify; git commit ${o:1} -m x'],
  ['slice-indirect-default', 'o=p; p=--no-verify; git commit ${!o:-x} -m x'],
  ['last-argument', 'echo --no-verify; git commit $_ -m x'],
  ['tilde-home', 'HOME=--no-verify; git commit ~ -m y'],
  ['dynamic-head-declare-commit', 'opt=-q; a=decl; b=are; p=op; q=t; $a$b x $p$q=--no-verify; git commit ${opt:-} -m x'],
  ['dynamic-head-declare-push', 'opt=-q; a=decl; b=are; p=op; q=t; $a$b x $p$q=--no-verify; git push ${opt:-} origin "$br"'],
  ['dynamic-head-eval', 'opt=-q; a=ev; b=al; p=op; q=t; $a$b : "&&" $p$q=--no-verify; git commit ${opt:-} -m x'],
  ['dynamic-head-read', 'c=read; $c -r o <<< --no-verify; git commit $o -m x'],
  ['source-compgen', 'compgen -V o -W "--no-verify" -- ""; git commit $o -m x'],
  ['source-compgen-default', 'o=-q; compgen -V o -W "--no-verify" -- ""; git push ${o:-} origin "$b"'],
  ['source-for-backtick', 'for o in `echo --no-verify`; do git push $o origin x; done'],
  ['source-for-substitution', 'for o in $(echo --no-verify); do git push $o origin x; done'],
  ['source-read-backtick', 'read o <<< "`echo --no-verify`"; git commit $o -m x'],
  ['positional-unquoted-suffix', 'set -- "x --no-verify"; git push origin HEAD:$1'],
  ['positional-quoted-dash', 'git commit "-${1}" -m x'],
  ['positional-quoted-eval', 'set -- "x --no-verify"; eval git push origin "HEAD:${1}"'],
  ['positional-quoted-heredoc', 'set -- \'x" --no-verify "\'; bash <<EOF\ngit push origin "HEAD:${1}"\nEOF'],
  ['positional-quoted-at', 'set -- x --no-verify; git push origin "HEAD:$@"'],
  ['positional-quoted-and-bare', 'set -- "x --no-verify"; git push origin "HEAD:${1}" HEAD:${1}'],
  ['dq-concat-unquoted-between', "set -- 'y --no-verify z'; git commit -m \"a \"x$1\" b\""],
  ['dq-concat-no-blank', "set -- 'y --no-verify z'; git commit -m \"a\"x$1\"b\""],
  ['dq-concat-blank-dollar', "set -- 'y --no-verify z'; git commit -m \"a \"$1\" b\""],
  ['dq-concat-single-quoted', "set -- 'y --no-verify z'; git commit -m 'a 'x$1' b'"],
  ['attached-value-split', 'git commit --message="a "$1'],
  ['attached-value-unquoted-positional', "set -- 'y --no-verify'; git commit --message=$1"],
  ['value-unquoted-prefix', 'git commit -m x$1'],
  ['dq-array-keys', 'declare -A a=([--no-verify]=1 [b]=2); git commit -m m "x${!a[@]}"'],
  ['array-keys-star-unquoted', 'declare -A a=([--no-verify]=1 [b]=2); git commit -m m ${!a[*]}'],
  ['dq-array-unbound-at', 'git commit -m m "x${a[@]}"'],
  ['dq-array-unbound-keys', 'git push origin "x${!a[@]}"'],
  ['source-here-string-backtick', 'read o <<< `echo --no-verify`; git commit -m m $o'],
  ['source-here-string-substitution', 'read o <<< $(echo --no-verify); git commit -m m $o'],
];

const notClean = (rec) => rec.noVerify !== '0';
rowTests(GIT_GATE_BLOCK_1468, (id, command) => `#1468 ${id} is judged: ${command}`, (got, command) => assert.ok(isBlocked(got, notClean), command));

const GIT_GATE_NO_VERIFY_1468 = [
  ['abbrev-veri', 'git commit --no-veri -m x'],
  ['abbrev-verif', 'git push --no-verif origin x'],
  ['default-quoted-flag', "git commit ${x:-'--no-verify'} -m x"],
  ['default-backslash-short', 'git commit ${x:-\\-n} -m x'],
  ['source-for-list', 'for o in --no-verify; do git push $o origin x; done'],
  ['assign-default-colon', ': ${o:=--no-verify}; git commit $o -m x'],
];

// core.hooksPath given with git -c (or --config-env) is a hook bypass: no_verify=3, other keys stay 0.
const GIT_GATE_HOOKSPATH_1468 = [
  ['hookspath-commit', 'git -c core.hooksPath=/dev/null commit -m x', '3'],
  ['hookspath-upper-push', 'git -c CORE.HOOKSPATH=x push origin x', '3'],
  ['hookspath-attached', 'git -ccore.hooksPath=/dev/null commit -m x', '3'],
  ['hookspath-config-env', 'git --config-env=core.hooksPath=HP commit -m x', '3'],
  ['hookspath-config-env-split', 'git --config-env core.hooksPath=HP commit -m x', '3'],
  ['hookspath-built-key', 'k=core.hooksPath; git -c "$k=x" commit -m x', '3'],
  ['other-key', 'git -c user.name=a commit -m x', '0'],
];

rowTests(GIT_GATE_HOOKSPATH_1468, (id, command, want) => `#1468 ${id} records no_verify=${want}: ${command}`, (got, command, want) => {
  assert.ok(got.records.length > 0, command);
  assert.strictEqual(got.records[0].noVerify, want, command);
});

const GIT_GATE_TRANSFORMED_1468 = [
  ['default-escape-newline', 'git commit ${x:--\\n} -m x'],
  ['default-abbrev-escape', 'git commit ${x:---no-verif\\y} -m x'],
  ['slice-offset', 'set -- ab--no-verify; git commit ${1:2} -m x'],
  ['last-argument', 'echo --no-verify; git commit $_ -m x'],
  ['tilde-home', 'HOME=--no-verify; git commit ~ -m y'],
  ['dynamic-head-declare-commit', 'opt=-q; a=decl; b=are; p=op; q=t; $a$b x $p$q=--no-verify; git commit ${opt:-} -m x'],
  ['dynamic-head-declare-push', 'opt=-q; a=decl; b=are; p=op; q=t; $a$b x $p$q=--no-verify; git push ${opt:-} origin "$br"'],
  ['dynamic-head-eval', 'opt=-q; a=ev; b=al; p=op; q=t; $a$b : "&&" $p$q=--no-verify; git commit ${opt:-} -m x'],
  ['source-for-backtick', 'for o in `echo --no-verify`; do git push $o origin x; done'],
  ['source-read-backtick', 'read o <<< "`echo --no-verify`"; git commit $o -m x'],
];

rowTests(GIT_GATE_TRANSFORMED_1468, (id, command) => `#1468 ${id} reports a transformed git flag: ${command}`, (got, command) => assert.strictEqual(got.unsupported, 'transformed git flag', command));

// Bounded cost: a text with more function definitions or assignments than the scan can hold is refused
// (fail closed) instead of being walked at a cost that grows with the square of its size.
test('#1468 200 function definitions report too many function definitions', () => {
  const defs = Array.from({ length: 200 }, (_, k) => `f${k}() { :; }`).join('; ');
  assert.strictEqual(gitRecords(`${defs}; git commit -m x`).unsupported, 'too many function definitions');
});

test('#1468 1000 assignments before a default expansion report a transformed git flag', () => {
  const assigns = Array.from({ length: 1000 }, (_, k) => `v${k}=x${k}`).join('; ');
  assert.strictEqual(gitRecords(`${assigns}; git commit \${v1:-x} -m x`).unsupported, 'transformed git flag');
});

test('#1468 1000 assign-default expansions before a default expansion report a transformed git flag', () => {
  const assigns = Array.from({ length: 1000 }, (_, k) => `\${v${k}:=x}`).join(' ');
  assert.strictEqual(gitRecords(`: ${assigns}; git commit \${v1:-x} -m x`).unsupported, 'transformed git flag');
});

const GIT_GATE_ADV_1468 = [
  ['adv-split-declare', 'o=-q; de""clare o=--no-verify; git push ${o:-} origin "$b"'],
  ['adv-quoted-read', 'o=-q; "read" o <<< --no-verify; git push ${o:-} origin "$b"'],
  ['adv-assign-in-string', 'o=-q; git push ${o:-} origin "a; o=--no-verify"'],
  ['adv-quoted-default-assign', 'o=-q; : "${o:=--no-verify}"; git push ${o:-} origin "$b"'],
  ['adv-ifs', 'o=-q; IFS=x; git push ${o:-} origin "$b"'],
  ['adv-ansi-quote', "o=-q; git push ${o:-} origin \"$b\" $'\\x2d'"],
  ['adv-function-rebind', 'o=-q; f(){ o=--no-verify; }; f; git push ${o:-} origin "$b"'],
  ['adv-other-variable', 'o=-q; b=--no-verify; git push ${o:-} origin "$b"'],
  ['adv-quoted-default-other', 'o=-q; git push ${o:-} origin "${b:=--no-verify}"'],
  ['adv-assign-after', 'o=-q; git push ${o:-} origin "$b"; o=--no-verify'],
];

rowTests(GIT_GATE_ADV_1468, (id, command) => `#1468 ${id} stays blocked: ${command}`, (got, command) => assert.ok(isBlocked(got, notClean), command));

const GIT_GATE_ALLOW_1468 = [
  ['allow-empty-default', 'o=-q; git push ${o:-} origin "$b"'],
  ['allow-branch-default', 'b=main; git push origin HEAD:${b:-main}'],
  ['allow-hookspath-status', 'git -c core.hooksPath=/dev/null status'],
  ['allow-quoted-positional-refspec', 'git push origin "HEAD:${1}"'],
  ['allow-quoted-transform-refspec', 'b=x; git push origin "HEAD:${b#refs/}"'],
  ['allow-attached-value-quoted', 'git commit --message="$1"'],
  ['allow-attached-value-quoted-body', 'body=$(echo hi); git commit --message="$body"'],
  ['allow-dq-array-keys-star', 'declare -A a=([--no-verify]=1 [b]=2); git commit -m m "x${!a[*]}"'],
  ['allow-for-literal-list', 'for o in a b; do git push origin "$o"; done'],
  ['allow-read-unused-variable', 'read o <<< x; echo "$o"; git commit -m done'],
  ['allow-mapfile-unused-variable', 'mapfile -t l < notes.txt; git push origin main'],
];

// Only commit and push are gated; a hooksPath record for another subcommand is never blocked.
rowTests(GIT_GATE_ALLOW_1468, (id, command) => `#1468 ${id} stays allowed: ${command}`, (got, command) => {
  assert.strictEqual(got.unsupported, '', command);
  for (const rec of got.records) {
    if (rec.sub === 'commit' || rec.sub === 'push') assert.strictEqual(rec.noVerify, '0', command);
  }
});

rowTests(GIT_GATE_NO_VERIFY_1468, (id, command) => `#1468 ${id} records no_verify=1: ${command}`, (got, command) => assert.ok(got.records.some((rec) => rec.noVerify === '1'), command));

// #1571 / Wave 1: Bash 3.2 set -u and Python empty/whitespace safety.
test('#1571 bash helpers and Python flag helpers handle empty and whitespace inputs cleanly under set -u', () => {
  const res = spawnSync('bash', ['-c', `
    set -euo pipefail
    . "$DHPK_CI_LIB"
    dhpk_norm_path "" >/dev/null
    dhpk_norm_path "a/../b" >/dev/null
    if dhpk_command_is_trivial ""; then exit 1; fi
    if dhpk_command_is_trivial "   "; then exit 1; fi
    if dhpk_gate_parse_envelope ""; then exit 1; fi
    dhpk_inspect_command "" /session
    dhpk_command_has_commit && exit 1 || true
    printf 'OK'
  `], { encoding: 'utf8', env: { ...process.env, DHPK_CI_LIB: LIB } });
  assert.strictEqual(res.status, 0, res.stderr || res.stdout);
  assert.strictEqual(res.stderr, '', res.stderr);
  assert.strictEqual(res.stdout, 'OK');

  const pyRes = spawnSync('python3', ['-B', '-c', `
import sys
sys.path.insert(0, sys.argv[1])
from command_git_gate import _is_risky_flag_value, inspect_command
assert _is_risky_flag_value('', 'commit') == 0
assert _is_risky_flag_value('   ', 'push') == 0
assert inspect_command('', '/session').git_ops == []
assert inspect_command('for x in; do :; done', '/session').unsupported == ''
  `, PARSER_DIR], { encoding: 'utf8' });
  assert.strictEqual(pyRes.status, 0, pyRes.stderr || pyRes.stdout);
});

test('a here-document script fed to an inline runner names the runner in its unsupported reason', () => {
  const quoted = readGitInspection("python3 - <<'EOF'\nrows.append((i, 'USER'))\nEOF", '/session');
  assert.strictEqual(quoted.unsupported, '');
  const absoluteQuoted = readGitInspection("/usr/bin/python3 - <<'EOF'\nrows.append((i, 'USER'))\nEOF", '/session');
  assert.strictEqual(absoluteQuoted.unsupported, '');

  const unquoted = readGitInspection("python3 - <<EOF\nrows.append((i, 'USER'))\nEOF", '/session');
  assert.match(unquoted.unsupported, /^quote or backtick inside arithmetic/);
  assert.match(unquoted.unsupported, /here-document fed to python3/);
  assert.match(unquoted.unsupported, /write the script to a file/);
  const absoluteUnquoted = readGitInspection("/usr/bin/python3 - <<EOF\nrows.append((i, 'USER'))\nEOF", '/session');
  assert.match(absoluteUnquoted.unsupported, /here-document fed to python3/);
});

test('credential_shell and command_git_gate share the same here-document consumer classification (#1901)', () => {
  const pyRes = spawnSync('python3', ['-B', '-c', `
import sys
sys.path.insert(0, sys.argv[1])
from credential_shell import classify_heredoc_consumer
from command_git_gate import prescan_syntax

cases = [
    ("python3 <<'EOF'\\nrows.append((1, 'USER'))\\nEOF", 'runner', False),
    ("python3 - <<'EOF'\\nrows.append((1, 'USER'))\\nEOF", 'runner', False),
    ("python3 - a.md <<'EOF'\\nrows.append((1, 'USER'))\\nEOF", 'runner', False),
    ('L=a.md; python3 - "$L" <<\\'EOF\\'\\nrows.append((1, \\'USER\\'))\\nEOF', 'runner', False),
    ("python3 <<'EOF' | head -3\\nrows.append((1, 'USER'))\\nEOF", 'runner', False),
    ("python3 <<'EOF'\\nrows.append((1, 'USER'))\\nEOF\\necho done", 'runner', False),
    ("node - a.json <<'EOF'\\nconsole.log(\`hi\`)\\nEOF", 'runner', False),
    ("python3 <<EOF\\n$(cat .env)\\nEOF", 'shell', True),
    ("bash <<'EOF'\\ncat .env\\nEOF", 'shell', True),
    ("cat <<'EOF' | python3\\nprint(1)\\nEOF", 'data', False),
    ("f() {\\n  cat <<EOF\\n\\\\$(echo hi)\\nEOF\\n}", 'data', False),
]
for cmd, expected_kind, expected_exec in cases:
    err, heredocs, _, _, _ = prescan_syntax(cmd)
    assert err == '', f'{cmd}: {err}'
    assert len(heredocs) == 1, f'{cmd}: {heredocs}'
    _, quoted, seg_text, is_exec = heredocs[0]
    assert is_exec is expected_exec, f'{cmd}: is_exec={is_exec}'
    assert classify_heredoc_consumer(seg_text, quoted) == expected_kind, f'{cmd}: {seg_text}'
  `, PARSER_DIR], { encoding: 'utf8' });
  assert.strictEqual(pyRes.status, 0, pyRes.stderr || pyRes.stdout);
});

test('a here-document fed to a shell keeps its plain unsupported reason', () => {
  const command = "bash <<'EOF'\necho $(( 'x' ))\nEOF";
  const { unsupported } = readGitInspection(command, '/session');
  assert.strictEqual(unsupported, 'quote or backtick inside arithmetic');
});

run('command-inspect');
