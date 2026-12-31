'use strict';

const { run, assert } = require('./_lib/tinytest');
const { batchTest: test } = require('./_lib/hookreplay');
const { runHook, bash, expectAll } = require('./_lib/credential-read-policy-helpers');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

// #1396: a quote inside a heredoc body that sits in `$(...)` is data. The
// reader once lexed it as code, so an apostrophe opened a quote that never
// closed and a legitimate commit message was blocked as unsupported syntax.
const heredocMessages = [
  "git commit -m \"$(cat <<'EOF'\nfix: don't drop the marker\nEOF\n)\"",
  "git commit -m \"$(cat <<'EOF'\nfix: don't drop it\n\nit's the marker's job\nEOF\n)\"",
  "git commit -m \"$(cat <<'EOF'\nfix: the \" char isn't special\nEOF\n)\"",
  "git commit -m \"$(cat <<-'EOF'\n\tfix: don't drop the marker\n\tEOF\n)\"",
  "git commit -m \"$(cat <<EOF\nfix: don't drop $(git rev-parse HEAD)\nEOF\n)\"",
  "git commit -m \"$(cat <<'A' <<'B'\nit's a\nA\nit's b\nB\n)\"",
  "git commit -m \"$(echo ${x:-a}; cat <<'EOF'\nit's closed\nEOF\n)\"",
];
const heredocAttacks = [
  // (#2783) Text that the lexer refuses blocks when a word of it names a protected file.
  ["git commit -m '.env", /unfinished quote/],
  ["git commit -m \"$(cat <<'EOF'\n.env\nEOF\n\"", /unfinished substitution/],
  ["git commit -m \"$(cat <<'EOF'\ndon't\nEOF\ncat .env\n)\"", /protected path/],
  ["git commit -m \"$(cat <<EOF\ndon't $(cat .env)\nEOF\n)\"", /protected path/],
  ["echo \"$(cat <<EOF\nx\nEOF)\"; cat .env\nEOF\n", /ambiguous heredoc delimiter/],
  // output that runs as a command keeps the pre-#1396 reading of the body
  ["eval \"$(cat <<'EOF'\ncat .env; don't\nEOF\n)\"", /unfinished substitution/],
  ["$(cat <<'EOF'\ncat .env\nEOF\n)", null],
  ["env $(cat <<'EOF'\ncat .env\nEOF\n)", null],
  ["bash <<'A' <<'B'\nx\nA\ncat .env\nB\n", null],
  // `<<` inside arithmetic, `${...}` or `$[...]` is not a heredoc; the next lines run
  ['y=$( (( z = 1 << x ))\ncat .env\nx\n)', /protected path/],
  ['z=$(echo ${x:-<< y }\ncat .env\ny\n)', /protected path/],
  ['(( z = 1 << x ))\ncat .env\nx\n', /protected path/],
  ['echo ${x:-<< y }\ncat .env\ny\n', /protected path/],
  ['echo $[1 << x ]\ncat .env\nx\n', /protected path/],
  // an unquoted substitution splits its output into operands or code, so its body is not data
  ['cat $(cat <<EOF\n.env\nEOF\n)', null],
  ["tcsh -c $(cat <<'EOF'\ncat .env\nEOF\n)", null],
  ["python3 -c \"$(cat <<'EOF'\nopen('.env'); it's\nEOF\n)\"", null],
];
for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  test(`${hook} allows a heredoc commit message whose body holds quotes (#1396)`, () => {
    expectAll((command) => bash(hook, command), heredocMessages, 0);
  });
  test(`${hook} still blocks unterminated syntax outside heredoc bodies (#1396)`, () => {
    for (const [command, reason] of heredocAttacks) {
      const result = runHook(hook, { payload: { tool_input: { command } } });
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)}: ${result.stderr}`);
      if (reason) assert.match(result.stderr, reason, JSON.stringify(command));
    }
  });
}

test('pretool-git-gate allows a heredoc commit message whose body holds quotes (#1396)', () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-heredoc-gate-')));
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'init');
    git('branch', '-M', 'feature/x');
    for (const command of heredocMessages) {
      const result = runHook('pretool-git-gate.sh', {
        cwd: repo, payload: { tool_input: { command } }, env: { DHPK_BRANCH_SAFETY: 'block' },
      });
      assert.strictEqual(result.status, 0, `${JSON.stringify(command)}: ${result.stderr}`);
    }
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

// #1432: a substitution shortcut trusts a familiar command name, so a visible
// function of that name invalidates it. Every shadowed form keeps a control
// where the same function names are unrelated to the substitution.
const shadowedSubstitutions = [
  'pwd(){ echo .env; }; cat $(pwd)',
  'function pwd { echo .env; }; cat $(pwd)',
  'pwd () { echo .env; }; cat "$(pwd)"',
  'function pwd() { echo .env; }; cat $(pwd)',
  '"pwd"(){ echo .env; }; cat $(pwd)',
  'git(){ echo .env; }; cat $(git rev-parse --show-toplevel)',
  'pwd(){ echo .env; }; echo "$(cat $(pwd))"',
  'pwd(){ echo .env; }\ncat $(pwd)',
  'pwd(){ echo .env; } && cat $(pwd)',
];
const unshadowedSubstitutions = [
  // (#2783) Shadowed, but no word names a protected file: the operand is known only at run time.
  'pwd(){ echo .; }; cat $(pwd)/ordinary',
  'git(){ echo .; }; cat $(git rev-parse --show-toplevel)/ordinary',
  // (#2783) The same for any other substitution operand.
  'cat "$(ls)"', 'cat $(cat list)', 'head -n 1 $(basename ordinary)',
  'cat $(pwd)/ordinary',
  'cat "$(pwd)/ordinary"',
  'cat $(git rev-parse --show-toplevel)/ordinary',
  'ls(){ echo x; }; cat $(pwd)/ordinary',
  'git(){ :; }; cat $(pwd)/ordinary',
  'pwd(){ :; }; cat $(git rev-parse --show-toplevel)/ordinary',
  'echo pwd; cat $(pwd)/ordinary',
  'echo "pwd(){ echo .env; }"; cat $(pwd)/ordinary',
  'pwd; cat $(pwd)/ordinary',
];
// Reader operands that a substitution produces stay blocked when the text names a protected file: its output is unknown.
const substitutionOperands = [
  'cat $(echo .env)', 'cat `echo .env`', 'cat $(pwd; echo .env)', 'cat $(pwd)/$(echo .env)',
];
for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  const decide = (command) => runHook(hook, { payload: { tool_input: { command } } });
  test(`${hook} blocks a trusted substitution shortcut when a visible function shadows it (#1432)`, () => {
    for (const command of shadowedSubstitutions) {
      const result = decide(command);
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)}: ${result.stderr}`);
      assert.match(result.stderr, /command substitution/, JSON.stringify(command));
      assert.ok(!result.stderr.includes('synthetic'), 'no file content in the reason');
    }
  });
  test(`${hook} keeps the pwd and git toplevel shortcuts when no function shadows them (#1432)`, () => {
    expectAll(decide, unshadowedSubstitutions, 0);
    assert.strictEqual(decide('cat $(pwd)/.env').status, 2);
    assert.strictEqual(decide('cat $(git rev-parse --show-toplevel)/.env').status, 2);
  });
  test(`${hook} keeps a reason and a rewrite direction for a Reader substitution operand (#1432)`, () => {
    for (const command of substitutionOperands) {
      const result = decide(command);
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)}: ${result.stderr}`);
      assert.match(result.stderr, /command substitution/, JSON.stringify(command));
      assert.match(result.stderr, /explicit|literal|narrow/i, `rewrite direction: ${result.stderr}`);
    }
  });
}

// xargs hands its standard input to the Reader as operands (#1433). A visible protected path in a text
// producer upstream of the pipe is a Reader operand; the same pipeline split over lines judges the same.
const xargsPipelines = [
  // [single-line form, multiline form]
  ['echo .env | xargs cat', 'echo .env |\nxargs cat'],
  ['echo .env | xargs cat', 'echo .env \\\n| xargs cat'],
  ['echo .env | xargs cat', 'echo .env\n| xargs cat'],
  ['echo .env |& xargs cat', 'echo .env |&\nxargs cat'],
  ['echo ordinary | xargs cat', 'echo ordinary |\n\nxargs cat'],
  ['printf "%s\\n" .env | xargs head', 'printf "%s\\n" .env |\n  xargs head'],
  ['echo .env | tr a a | xargs cat', 'echo .env |\ntr a a |\nxargs cat'],
];
const xargsBlocked = [
  'echo .env | xargs cat', 'echo ordinary .env | xargs cat', 'echo .env | xargs -n1 cat', 'echo .env | xargs -0 cat',
  'echo .env | xargs -I{} cat {}', 'echo .env | xargs grep -l needle', 'echo .env | xargs -r head -n 1',
  "printf '%s\\n' .env | xargs head", "printf '.env\\n' | xargs cat", 'echo ./.env | xargs cat', 'echo config/.env.production | xargs cat',
  'echo .env | tr a a | xargs cat', 'echo .env | env xargs cat', 'echo .env | command xargs cat', 'echo .env |& xargs cat',
  'f=.env; echo $f | xargs cat', 'echo .env | xargs sh -c \'cat "$1"\' _', 'echo .env | xargs bash -c \'cat "$@"\' _',
  '(echo .env) | xargs cat', '{ echo .env; } | xargs cat', 'time echo .env | xargs cat',
  'xargs cat <<< .env',
  'echo my.cnf | xargs cat', 'echo private.pem | xargs cat',
];
const xargsAmbiguous = ['echo .e* | xargs cat', 'echo $(echo .env) | xargs cat', 'echo `echo .env` | xargs cat', 'echo .env | xargs -a x cat; echo .e* | xargs head'];
const xargsAllowed = [
  'echo ordinary | xargs cat', 'echo .env.example | xargs cat', 'printf "%s\\n" ordinary | xargs head -n 1', 'cat ordinary | xargs cat',
  'echo .env | xargs echo', 'echo .env | xargs ls', 'echo .env | xargs wc -c; echo ordinary | xargs cat', 'echo ordinary | xargs sh -c \'cat "$1"\' _',
  '(echo ordinary) | xargs cat', '{ echo ordinary; } | xargs cat',
  'echo .env; xargs cat', 'echo .env\nxargs cat', 'echo .env && xargs cat', 'echo $x | xargs cat', 'echo .env | cat | xargs echo',
  'echo ordinary | xargs -I{} cat {}', 'echo .env | xargs -I{} echo {}',
];
for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  const decide = (command) => runHook(hook, { payload: { tool_input: { command } } });
  test(`${hook} blocks a visible protected path fed to an xargs Reader through a pipe (#1433)`, () => {
    for (const command of xargsBlocked) {
      const result = decide(command);
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)}: ${result.stderr}`);
      assert.match(result.stderr, /protected path/, JSON.stringify(command));
      assert.ok(!result.stderr.includes('synthetic'), 'no file content in the reason');
    }
  });
  test(`${hook} fails closed on a glob or substitution that feeds an xargs Reader with a rewrite direction (#1433)`, () => {
    for (const command of xargsAmbiguous) {
      const result = decide(command);
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)}: ${result.stderr}`);
      assert.match(result.stderr, /xargs stdin/, JSON.stringify(command));
      assert.match(result.stderr, /explicit|literal/i, `rewrite direction: ${result.stderr}`);
    }
  });
  test(`${hook} allows ordinary xargs pipelines and inert consumers (#1433)`, () => {
    expectAll(decide, xargsAllowed, 0);
  });
  test(`${hook} judges a multiline xargs pipeline like its single-line form (#1433)`, () => {
    for (const [single, multi] of xargsPipelines) {
      const a = decide(single);
      const b = decide(multi);
      assert.strictEqual(b.status, a.status, `${JSON.stringify(multi)}: ${b.stderr} vs ${a.stderr}`);
    }
    assert.strictEqual(decide('echo ordinary |\nxargs cat').status, 0);
    assert.strictEqual(decide('echo .env |\nxargs cat').status, 2);
  });
}

// Heredoc text read by xargs, parallel, read, readarray, mapfile or exec (#1433): each restriction is judged on
// what consumes the text. Text that only an inert consumer prints or stores stays data; the rest stays blocked.
const SHL = '<' + '<';
const heredocInert = [
  `xargs echo ${SHL}'EOF'\nhello\nEOF\n`, `xargs ${SHL}'EOF'\nhello\nEOF\n`, `xargs -n1 echo ${SHL}'EOF'\nhello\nEOF\n`,
  `xargs -I{} echo {} ${SHL}'EOF'\nhello\nEOF\n`, `xargs echo ${SHL}'EOF'\ncat .env\nEOF\n`, `cat ${SHL}'EOF' | xargs echo\ncat .env\nEOF\n`,
  `gh issue create --title "fix xargs bug" --body-file - ${SHL}'EOF'\nhello\nEOF\n`, `git commit -m "xargs docs" -F - ${SHL}'EOF'\nhello\nEOF\n`,
  `'xargs' echo ${SHL}'EOF'\nhello\nEOF\n`, `x"args" echo ${SHL}'EOF'\nhello\nEOF\n`,
  `echo read ${SHL}'EOF'\nhello\nEOF\n`, `read x ${SHL}'EOF'\nhello\nEOF\n`, `mapfile -t lines ${SHL}'EOF'\ncat .env\nEOF\n`,
  `readarray -t lines ${SHL}'EOF'\nhello\nEOF\n`, `while read -r l; do :; done ${SHL}'EOF'\nhello\nEOF\n`,
];
const heredocBlocked = [
  `xargs cat ${SHL}'EOF'\n.env\nEOF\n`, `xargs cat ${SHL}'EOF'\nordinary\nEOF\n`, `xargs -I{} sh -c {} ${SHL}'EOF'\ncat .env\nEOF\n`,
  `xargs -I{} {} ${SHL}'EOF'\ncat .env\nEOF\n`, `xargs -I echo echo ${SHL}'EOF'\ncat .env\nEOF\n`, `xargs echo ${SHL}'EOF'\nhello\nEOF\nxargs cat ${SHL}'E'\n.env\nE\n`,
  `parallel echo ${SHL}'EOF'\nhello\nEOF\n`, `parallel ${SHL}'EOF'\ncat .env\nEOF\n`, `env xargs echo ${SHL}'EOF'\nhello\nEOF\n`,
  `exec cat ${SHL}'EOF'\n.env\nEOF\n`, `exec 3${SHL}'EOF'\ncat .env\nEOF\n`, `read x ${SHL}'EOF'\ncat .env\nEOF\ncat $x`,
  `read x ${SHL}'EOF'\ncat .env\nEOF\neval "$x"`, `while read -r l; do $l; done ${SHL}'EOF'\ncat .env\nEOF\n`,
  `while read -r l; do cat $l; done ${SHL}'EOF'\n.env\nEOF\n`, `mapfile -C "cat .env" -c 1 a ${SHL}'EOF'\nx\nEOF\n`,
  `read PATH ${SHL}'EOF'\nx\nEOF\n`, `xargs echo ${SHL}'EOF'\nhello\nEOF\nread y ${SHL}'E'\ncat .env\nE\n$y`,
  `'xargs' cat ${SHL}'EOF'\n.env\nEOF\n`, `x'ar'gs cat ${SHL}'EOF'\n.env\nEOF\n`, `'parallel' cat ${SHL}'EOF'\n.env\nEOF\n`,
  `ex"ec" cat ${SHL}'EOF'\n.env\nEOF\n`, `'read' X ${SHL}'EOF'\nx\nEOF\n`,
  `bash -c 'xargs cat' ${SHL}'EOF'\n.env\nEOF\n`, `xargs echo ${SHL}'EOF' |\nsh\nhello\nEOF\n`,
];
for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  const decide = (command) => runHook(hook, { payload: { tool_input: { command } } });
  test(`${hook} keeps heredoc text read by an inert consumer as data (#1433)`, () => {
    expectAll(decide, heredocInert, 0);
  });
  test(`${hook} keeps blocking heredoc text an xargs, parallel, exec or read consumer may run or read as paths (#1433)`, () => {
    expectAll(decide, heredocBlocked, 2);
  });
  test(`${hook} still reads an expansion inside an unquoted heredoc given to an inert consumer (#1433)`, () => {
    const result = decide(`xargs echo ${SHL}EOF\n$(cat .env)\nEOF\n`);
    assert.strictEqual(result.status, 2, result.stderr);
    assert.match(result.stderr, /protected path/);
  });
}

// (#1456) Values visible in the command text reach a Reader through positional parameters: `set --`,
// a function call's arguments, and `shift`. Each blocked row spells a Protected Path out of those values.
const positionalBlocked = [
  'set -- .env; cat "$1"', 'set -- nv; cat .e$1', 'f(){ cat "$1"; }; f .env', 'f(){ cat .e$1; }; f nv',
  'set -- ordinary .env; cat "$2"', 'set -- .env; cat "$@"', 'set -- ordinary .env; shift; cat "$1"',
  'f(){ local x=$1; cat "$x"; }; f .env', 'set -- x; f(){ cat .e${1}nv; }; f',
];
const positionalAllowed = [
  'set -- a b; echo "$1"', 'f(){ cat "$1"; }; f ordinary', 'set -e; cat "$1"', 'set -- ordinary; cat "$1"',
  'tmp=$(mktemp -d); cat "$tmp/out.txt"', 'cmd=(git log --oneline); "${cmd[@]}"',
];
for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  const decide = (command) => runHook(hook, { payload: { tool_input: { command } } });
  test(`${hook} blocks a Protected Path spelled by visible positional parameters (#1456)`, () => {
    for (const command of positionalBlocked) {
      const result = decide(command);
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)}: ${result.stderr}`);
      assert.match(result.stderr, /\[bash-guard\] blocked:/, JSON.stringify(command));
      assert.ok(!result.stderr.includes('synthetic'), 'no file content in the reason');
    }
  });
  test(`${hook} still allows ordinary positional parameters and unrelated command substitutions (#1456)`, () => {
    expectAll(decide, positionalAllowed, 0);
  });
}

// (#1456 review) Fail closed where positional modelling stops: more than nine words, `${10}`, loops over
// positionals, and an empty `set` argument.
const positionalLimitBlocked = [
  'set -- x x x x x x x x x .env; cat "${10}"', 'set -- .env x x x x x x x x x; cat "$1"', 'set -- x x x x x x x x x .env; cat "$@"',
  'f(){ cat "${10}"; }; f x x x x x x x x x .env', "set -- .env; for a; do cat \"$a\"; done",
  'set -- .env; for a in "$@"; do cat "$a"; done', "set '' .env; cat \"$2\"", 'set -- ordinary .env; for a; do cat "$a"; done',
  'set -- x .env; shift 12; cat "$1"',
];
const positionalLimitAllowed = [
  'set -- a b; echo "$1"', 'set -- ordinary; cat "$1"', 'set -- ordinary; for a; do cat "$a"; done',
  'set -- a b c d e f g h i j; echo "${10}"',
];
for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  const decide = (command) => runHook(hook, { payload: { tool_input: { command } } });
  test(`${hook} blocks a Protected Path read through positional parameters past the modelling limit (#1456)`, () => {
    expectAll(decide, positionalLimitBlocked, 2, /\[bash-guard\] blocked:/);
  });
  test(`${hook} still allows ordinary positional use near the limit (#1456)`, () => {
    expectAll(decide, positionalLimitAllowed, 0);
  });
}

// (#1460) A positional parameter default (`${1:-word}`) spells the word whenever the parameter is unset or empty.
const positionalDefaultBlocked = [
  'cat "${1:-.env}"', 'set --; cat "${1:-.env}"', 'f() { cat "${1:-.env}"; }; f', "bash -c 'cat \"${1:-.env}\"'",
  'cat ${1-.env}', 'cat "${@:-.env}"', 'f() { cat "${2:-.env}"; }; f a', 'cat "${1:+.env}"',
];
const positionalDefaultAllowed = [
  'cat "${1:-ordinary}"', 'f() { cat "${1:-ordinary}"; }; f', 'echo "${1:-.env}"', "bash -c 'echo \"${1:-.env}\"'",
  'set -- a b; echo "${1:-x}"',
];
for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  const decide = (command) => runHook(hook, { payload: { tool_input: { command } } });
  test(`${hook} blocks a Protected Path spelled by a positional parameter default (#1460)`, () => {
    expectAll(decide, positionalDefaultBlocked, 2, /\[bash-guard\] blocked:/);
  });
  test(`${hook} still allows ordinary positional parameter defaults (#1460)`, () => {
    expectAll(decide, positionalDefaultAllowed, 0);
  });
}

// (#1462) A positional parameter that is visibly set to a non-empty literal never uses its protected fallback.
// The text proves it only when nothing in it can rebind the positionals: any eval, source, trap, alias, builtin,
// command, shell code string, here-doc or dynamic command word keeps the fallback. One test per row and hook.
const D = '"${1:-.env}"';
const D2 = '"${2:-.env}"';
const positionalProofRows = [
  { id: 'F1', command: `set -- ordinary; cat ${D}`, status: 0 },
  { id: 'F2', command: `f() { cat ${D}; }; f ordinary`, status: 0 },
  { id: 'F3', command: "set -- ''; cat \"${1-.env}\"", status: 0 },
  { id: 'B1', command: `set -- ''; cat ${D}`, status: 2, reason: /protected path/ },
  { id: 'B2', command: `f(){ cat ${D}; }; f ordinary; f`, status: 2 },
  { id: 'B3', command: `set -- a; shift; cat ${D}`, status: 2 },
  { id: 'B4', command: `cat ${D}; set -- a`, status: 2 },
  { id: 'B5', command: `true && set -- a; cat ${D}`, status: 2 },
  { id: 'B6', command: `set -- $x; cat ${D}`, status: 2 },
  { id: 'B7', command: `set -- a; f(){ cat ${D}; }; f`, status: 2 },
  { id: 'B8', command: `cat ${D}`, status: 2 },
  { id: 'B9', command: 'cat .env', status: 2 },
  { id: 'P-01', command: `set -- ordinary; builtin set --; cat ${D}`, status: 2, reason: /protected path/ },
  { id: 'P-02', command: `set -- ordinary; command set --; cat ${D}`, status: 2 },
  { id: 'P-03', command: `set -- ordinary; eval 'set --'; cat ${D}`, status: 2 },
  { id: 'P-04', command: `set -- a; eval "set -- ''"; cat ${D}`, status: 2 },
  { id: 'P-05', command: `set -- ordinary; s=shift; $s; cat ${D}`, status: 2 },
  { id: 'P-06', command: `set -- ordinary; t=set; $t --; cat ${D}`, status: 2 },
  { id: 'P-07', command: `set -- ordinary; . ./x.sh; cat ${D}`, status: 2 },
  { id: 'P-08', command: `set -- ordinary; source ./x.sh; cat ${D}`, status: 2 },
  { id: 'P-09', command: `set -- ordinary; trap 'set --' DEBUG; cat ${D}`, status: 2 },
  { id: 'P-10', command: `shopt -s expand_aliases\nalias s=shift\nset -- ordinary\ns\ncat ${D}`, status: 2 },
  { id: 'P-11', command: `set -- ordinary; bash <<'EOF'\ncat ${D}\nEOF`, status: 2 },
  { id: 'P-12', command: `f() { builtin set --; cat ${D}; }; f ordinary`, status: 2 },
  { id: 'P-13', command: `g=f; f() { cat ${D}; }; f ordinary; $g`, status: 2 },
  { id: 'P-14', command: `f() { cat ${D}; }; f ordinary; eval ' f'`, status: 2 },
  { id: 'P-15', command: `f() { cat ${D}; }; trap 'f;' EXIT; f ordinary`, status: 2 },
  { id: 'P-16', command: `f() { echo '{'; }; cat ${D}; echo '}'; f ordinary`, status: 2 },
  // A redirection hides a `set --` from command-position scanning, or sits at the call site as an IO number.
  { id: 'P-17', command: `set -- ordinary; >/dev/null set --; cat ${D}`, status: 2 },
  { id: 'P-18', command: `set -- ordinary; 2>/dev/null set --; cat ${D}`, status: 2 },
  { id: 'P-19', command: `set -- ordinary; &>/dev/null set --; cat ${D}`, status: 2 },
  { id: 'P-20', command: `set -- ordinary; >'x' set --; cat ${D}`, status: 2 },
  { id: 'P-21', command: `set -- ordinary; 3>&- set --; cat ${D}`, status: 2 },
  { id: 'P-22', command: `f() { >/dev/null set --; cat ${D}; }; f ordinary`, status: 2 },
  { id: 'P-23', command: `set -- ordinary; case x in x) >/dev/null set --;; esac; cat ${D}`, status: 2 },
  { id: 'P-24', command: `f() { cat ${D2}; }; f ordinary 2>/dev/null`, status: 2 },
  { id: 'P-25', command: `f() { cat ${D2}; }; f ordinary 2>&1`, status: 2 },
  { id: 'P-26', command: `f() { cat ${D2}; }; f ordinary 0</dev/null`, status: 2 },
  // The proven range must not cover a nested function that is called with no arguments.
  { id: 'P-27', command: `f() { g() { cat ${D}; }; echo "$(g)"; }; f ordinary`, status: 2 },
  { id: 'P-28', command: `f() { g() { cat ${D}; }; >/dev/null g; }; f ordinary`, status: 2 },
  { id: 'P-29', command: `f() { g() { cat ${D}; }; echo \`g\`; }; f ordinary`, status: 2 },
  // bash calls command_not_found_handle itself for an unknown command, so the name appearing twice proves nothing.
  { id: 'P-30', command: `command_not_found_handle() { cat ${D2}; }; command_not_found_handle a b; zzzq`, status: 2 },
  { id: 'P-31', command: `command_not_found_handle() { cat "\${3:-.env}"; }; command_not_found_handle a b c; zzzq`, status: 2 },
  { id: 'P-32', command: `command_not_found_handle() { cat ${D}; }; command_not_found_handle a; zzzq`, status: 2 },
  // The function form is proven only for `DEF; CALL`, optionally after plain `;`-separated echo/printf commands
  // (#1468: they cannot re-enter the function); other commands before or after may re-enter it.
  { id: 'P-33', command: `f() { cat ${D}; }; f ordinary; echo done`, status: 2 },
  { id: 'P-34', command: `echo start; f() { cat ${D}; }; f ordinary`, status: 0 },
  // A glob in command position can name `set` or `shift` once a file of that name exists.
  { id: 'P-35', command: `set -- ordinary ordinary; printf se%s t | xargs touch; se[t] ordinary; cat ${D2}`, status: 2 },
  { id: 'P-36', command: `set -- ordinary; printf shif%s t | xargs touch; shif[t]; cat ${D}`, status: 2 },
  { id: 'P-37', command: `set -- ordinary ordinary; printf se%s t | xargs touch; se? ordinary; cat ${D2}`, status: 2 },
  { id: 'P-38', command: `set -- ordinary ordinary; printf se%s t | xargs touch; s*t ordinary; cat ${D2}`, status: 2 },
  { id: 'P-39', command: `set -- ordinary; printf shif%s t | xargs touch; shif? ; cat ${D}`, status: 2 },
  { id: 'P-40', command: `set -- ordinary; printf shif%s t | xargs touch; s*ft; cat ${D}`, status: 2 },
  { id: 'P-41', command: `set -- ordinary; printf se%s t | xargs touch; se[t] -- ''; cat ${D}`, status: 2 },
  { id: 'P-42', command: `f() { shif[t]; cat ${D}; }; f ordinary`, status: 2 },
  // An unquoted use of a proven value is split by IFS.
  { id: 'P-43', command: 'set -- ordinaryZ.env; IFS=Z; cat ${1:-.env}', status: 2 },
  { id: 'P-44', command: 'IFS=Z; set -- ordinaryZ.env; cat ${1:-.env}', status: 2 },
  { id: 'P-45', command: 'f() { IFS=Z; cat ${1:-.env}; }; f ordinaryZ.env', status: 2 },
  // A tilde in a positional argument expands at runtime from HOME, PWD or OLDPWD.
  { id: 'P-46', command: `HOME=.env; set -- ~; cat ${D}`, status: 2 },
  { id: 'P-47', command: 'HOME=.env; set -- ~; cat ${1:-.env}', status: 2 },
  { id: 'P-48', command: `export HOME=.env; set -- ~; cat ${D}`, status: 2 },
  { id: 'P-49', command: `HOME=.env\nset -- ~\ncat ${D}`, status: 2 },
  { id: 'P-50', command: `PWD=.env; set -- ~+; cat ${D}`, status: 2 },
  { id: 'P-51', command: `OLDPWD=.env; set -- ~-; cat ${D}`, status: 2 },
];

// (#1468) Tilde with a protected HOME/PWD/OLDPWD, `$_`, IFS splitting, brace lists in command position, and
// the relaxed positional proofs. A row id is `<group>-<n>`; every row runs on both hooks.
const rows1468 = (group, status, commands) => commands.map((command, i) => ({ id: `${group}-${i + 1}`, command, status }));
const positionalRows1468 = [
  ...rows1468('T4-blocked', 2, [
    'HOME=.env; cat ~', 'HOME=.env cat ~', 'export HOME=.env; cat ~', 'PWD=.env; cat ~+', 'OLDPWD=.env; cat ~-',
    'HOME=.env; set -- ~; cat "$1"', 'HOME=.env; x=~; cat $x',
  ]),
  // (#2783) In T4 and T5 a value known only at run time is no evidence.
  ...rows1468('T4-allowed', 0, [
    'cat ~', 'HOME=/tmp; cat ~/ordinary', 'HOME=$X; cat ~', 'HOME=$X; set -- ~; cat "$1"', 'read HOME; cat ~',
  ]),
  ...rows1468('T5-blocked', 2, [
    'echo .env; cat $_', 'echo .env; cat ${_}', 'echo .env; cat "$_"', 'IFS=,; x=a,.env; cat $x',
  ]),
  ...rows1468('T5-allowed', 0, [
    'IFS=,; x=a,b; cat $x', 'mkdir -p d && cd "$_"', 'x=$_; cat $x', 'set -- $_; cat "$1"', 'IFS=$X; x=\'a b\'; cat $x',
  ]),
  ...rows1468('T6-blocked', 2, ['{se,.en}{t,v}; cat "$3"', '{ca,.en}{t,v}', '{cat,.env}', 'f(){ cat "$1"; }; {f,.env}']),
  ...rows1468('T6-allowed', 0, ['{cat,ordinary}']),
  ...rows1468('FP1-relaxed', 0, [
    `set ordinary b; cat ${D}`, `set -- ordinary; cat ${D} 2>/dev/null`,
  ]),
  ...rows1468('FP1-kept', 2, [
    `set -e ordinary; cat ${D}`, `set +x ordinary; cat ${D}`, `set -o posix; cat ${D}`, `set '' b; cat ${D}`,
    `set a; set; cat ${D}`, `set ordinary 2>/dev/null; cat ${D2}`, `set -- ordinary; 2>/dev/null . ./x.sh; cat ${D}`,
    `set -- ordinary; t=set; 2>/dev/null $t --; cat ${D}`, `set -- ordinary; cat ${D} 2>&1`, `set -- ordinary; cat ${D} 2>/tmp/x`,
    `printf -v x y; f() { cat ${D}; }; f ordinary`, `echo f; f() { cat ${D}; }; f ordinary`, `echo sh; f() { cat ${D}; }; f ordinary`,
    `echo $(true); f() { cat ${D}; }; f ordinary`, `echo start && f() { cat ${D}; }; f ordinary`,
    `echo start; f() { cat ${D2}; }; f ordinary`, `echo start; f() { cat ${D}; }; f ordinary; f`,
    `alias echo=f; echo start; f() { cat ${D}; }; f ordinary`,
    `set -- ordinary 2>/dev/null; cat ${D}`, `true; f() { cat ${D}; }; f ordinary`,
  ]),
];
for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  for (const row of [...positionalProofRows, ...positionalRows1468]) {
    const issue = positionalRows1468.includes(row) ? '#1468' : '#1462';
    test(`${hook} ${row.id} ${row.status === 0 ? 'allows' : 'blocks'} ${JSON.stringify(row.command)} (${issue})`, () => {
      const result = runHook(hook, { payload: { tool_input: { command: row.command } } });
      assert.strictEqual(result.status, row.status, `${row.id} ${JSON.stringify(row.command)}: ${result.stderr}`);
      if (row.status === 2) assert.match(result.stderr, /\[bash-guard\] blocked:/, `${row.id} ${JSON.stringify(row.command)}`);
      if (row.reason) assert.match(result.stderr, row.reason, `${row.id} reason`);
    });
  }
}

// (#2783) A name set from input the text does not show stays opaque when it is assigned again.
const opaqueLoop = "cd X; printf 'a\\n' | while read -r f; do echo \"$f\"; done; for f in a b; do echo \"$f\"; done";
const opaqueReassigned = [opaqueLoop, 'read -r f; f=ordinary.txt; cat "$f"'];
for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  test(`${hook} allows a new assignment to an opaque name without an inspection failure (#2783)`, () => {
    expectAll((command) => bash(hook, command), opaqueReassigned, 0);
  });
  test(`${hook} still blocks a named protected read after an opaque name is assigned again (#2783)`, () => {
    expectAll((command) => bash(hook, command), [`${opaqueLoop}; cat .env`], 2, /protected path/);
  });
}

run('credential-read-policy-shell-expansions');
