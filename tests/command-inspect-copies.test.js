'use strict';

const { test: directTest, run, assert, test: batchTest } = require('./_lib/tinytest');
const { batchTest: test } = require('./_lib/hookreplay');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { withRepos, bashHook, expectStatus, ALLOW, BLOCK, BLOCK_MODE, GUARD_AND_DISPATCH } = require('./_lib/hookbypass');

// --- copies ---

// Separate file by design: the owner suite
// tests/command-inspect.test.js is already past 1100 lines, over the 800-line
// ceiling. These cases run the hook entrypoints in block mode.
//
// Copy propagation in the command inspector (#1515). Text that states a risky
// git value stays risky through a copy into another variable, a loop variable,
// the positional parameters, or a case-folding attribute. A value that only
// exists at run time is out of scope (ADR 0037).

const C = 'git commit --no-verify -q -m x';
const U = 'GİT COMMIT --NO-VERIFY -Q -M X';

const BLOCKED = [
  // Class 1: copies. The ASCII form runs as is; the non-ASCII form folds to git.
  ['plain copy', `a='${C}'; b=$a; $b`],
  ['plain copy, non-ASCII', `a='${U}'; b=$a; \${b,,}`],
  ['quoted copy', `a='${C}'; b="$a"; $b`],
  ['quoted copy, non-ASCII', `a='${U}'; b="$a"; \${b,,}`],
  ['braced copy', `a='${C}'; b=\${a}; $b`],
  ['braced copy, non-ASCII', `a='${U}'; b=\${a}; \${b,,}`],
  ['copy chain assigned in reverse order', `f() { c=$b; $c; }; b=$a; a='${C}'; b=$a; f`],
  ['copy chain, non-ASCII', `a='${U}'; b=$a; c=$b; \${c,,}`],
  ['local copy', `f() { local b="$a"; $b; }; a='${C}'; f`],
  ['array copy', `a='${C}'; b=($a); "\${b[@]}"`],
  ['array copy, non-ASCII', `a='${U}'; b=("$a"); \${b[0],,}`],
  ['for loop variable', `a='${C}'; for b in "$a"; do $b; done`],
  ['for loop literal', `for b in '${C}'; do $b; done`],
  ['for loop variable, non-ASCII', `a='${U}'; for b in "$a"; do \${b,,}; done`],
  ['for loop literal, non-ASCII', `for b in '${U}'; do \${b,,}; done`],
  ['set -- expansion', `a='${C}'; set -- $a; "$@"`],
  ['set -- words', `set -- ${C}; "$@"`],
  ['set -- expansion, non-ASCII', `a='${U}'; set -- "$a"; \${1,,}`],
  ['set -- then copy', `a='${C}'; set -- "$a"; b=$1; $b`],
  ['for over the positional parameters', `a='${C}'; set -- "$a"; for b in "$@"; do $b; done`],
  ['for without a list', `a='${C}'; set -- "$a"; for b; do $b; done`],
  ['function argument', `f() { $1; }; f '${C}'`],
  ['function argument expansion', `a='${C}'; f() { $1; }; f "$a"`],
  ['function argument, non-ASCII', `f() { \${1,,}; }; f '${U}'`],
  ['second function argument', `f() { $2; }; f x '${C}'`],
  ['function argument after shift', `f() { shift; $1; }; f x '${C}'`],
  ['function argument copied', `f() { local b=$1; $b; }; f '${C}'`],
  ['function argument, bare git copy', 'f() { "$@"; }; g=git; f $g commit --no-verify -m x'],
  ['function argument to a shell', `f() { bash -c "$1"; }; f '${C}'`],
  ['copy to a shell', `a='${C}'; b=$a; bash -c "$b"`],
  // Adjacent quoted text must not hide a later assignment (blocked before #1515 too).
  ['assignment after a quoted filter', `jq '.a="b"' p.json > q.json && OPTS='-n' && git commit $OPTS -m x`],
  ['assignment after a quoted assignment', `echo "k='v'"; F="--no-verify"; git commit $F -m x`],
  ['assignment inside a quoted substitution', 'out="$(cd "$d" && F="--no-verify" && git commit $F -m x)"'],
  ['command after a quoted assignment', `f() { $g; }; echo "a='1'"; g="git commit --no-verify -m x"; f`],
  ['copy inside a longer text', `${'echo "$x"; '.repeat(40)}a='${C}'; b=$a; $b`],
  // Class 2: case-folding attributes.
  ['declare -l command', `declare -l g='GIT COMMIT --NO-VERIFY -M X'; $g`],
  ['declare -l command, non-ASCII', `declare -l g='${U}'; $g`],
  ['declare -l copy, non-ASCII', `a='${U}'; declare -l g=$a; $g`],
  ['typeset -l later value, non-ASCII', `typeset -l g; g='${U}'; $g`],
  ['local -x -l, non-ASCII', `f() { local -x -l g='${U}'; $g; }; f`],
  ['declare -l flag', `declare -l f='--NO-VERIFY'; git commit "$f" -m x`],
  ['declare -l flag, non-ASCII', `declare -l f='--NO-VERİFY'; git commit "$f" -m x`],
  ['declare -l later flag', `declare -l f; f='--NO-VERIFY'; git commit $f -m x`],
  ['declare -l short flag', "declare -l f='-N'; git commit $f -m x"],
  ['declare -u flag', "declare -u f='--no-verify'; git commit $f -m x"],
  ['declare -u flag, non-ASCII', "declare -u f='--no-verıfy'; git commit $f -m x"],
  ['declare -l flag copy', `x='--NO-VERIFY'; declare -l f=$x; git commit $f -m x`],
  // Class 3: case folding reached through an indirect form.
  ['printf -v', "printf -v l 'GIT COMMIT --NO-VERIFY -M X'; ${l,,}"],
  ['printf -v, non-ASCII', `printf -v l '${U}'; \${l,,}`],
  ['nameref', "l='GIT COMMIT --NO-VERIFY -M X'; declare -n r=l; ${r,,}"],
  ['nameref, non-ASCII', `l='${U}'; declare -n r=l; \${r,,}`],
  ['indirect', "l='GIT COMMIT --NO-VERIFY -M X'; p=l; ${!p,,}"],
  ['indirect, non-ASCII', `l='${U}'; p=l; \${!p,,}`],
  ['indirect copy', `l='${C}'; p=l; b=\${!p}; $b`],
  ['concatenated quoting', "l='GI'\"T COMMIT\"' --NO-VERIFY -M X'; ${l,,}"],
  ['concatenated quoting, non-ASCII', "l='G'\"İT COMMIT\"' --NO-VERIFY -M X'; ${l,,}"],
  ['command substitution copy', `a='${C}'; b=$(echo "$a"); $b`],
  ['quoted command substitution copy', `a='${C}'; b="$(printf %s "$a")"; $b`],
  ['backtick copy', `a='${C}'; b=\`echo $a\`; $b`],
  ['command substitution, non-ASCII', `l=$(echo '${U}'); \${l,,}`],
];

const ALLOWED = [
  ['non-ASCII commit message', "msg='café'; git commit -q --allow-empty -m \"$msg\""],
  ['copied commit message', "msg='fix: drop git commit --no-verify docs'; body=$msg; git commit -q --allow-empty -m \"$body\""],
  ['case-converted commit message', "msg='ÉCLAIR'; low=${msg,,}; git commit -q --allow-empty -m \"$low\""],
  ['declare -l message', "declare -l msg='Fix Bug'; git commit -q --allow-empty -m \"$msg\""],
  ['declare -l harmless flag', "declare -l f='--MESSAGE=hi'; git commit -q --allow-empty $f"],
  ['function argument that names a git path', 'run() { "$@"; }; d=/tmp/x/git; run "$d/tool" x; run ls "$d" x'],
  ['declare -l name', "declare -l name='Report'; echo \"$name\"; git status"],
  ['copied tool path', 'bin=/bin/ls; tool=$bin; "$tool" .; git status'],
  ['tool path inside a git checkout', 'root=$(git rev-parse --show-toplevel); bin=$root/bin; "$bin/run" --help'],
  ['for over files', 'for f in a b; do echo "$f"; done; git status'],
  ['for over tool names', 'for t in git node; do command -v "$t"; done'],
  ['for over read-only git commands', "for c in 'git status' 'git log -1'; do $c; done"],
  ['read-only git copy', "a='git status --short'; b=$a; $b"],
  ['wrapper function', 'run() { echo "+ $*"; "$@"; }; run echo "then git commit it"; git status'],
  ['label argument with shift', 'check() { label=$1; shift; "$@" && echo "$label"; }; check \'git commit stays blocked\' true'],
  ['label arguments with shift 2', 'check() { want=$1; label=$2; shift 2; "$@"; echo "$want $label"; }; check 0 "git commit stays blocked" true'],
  ['risky text only printed', `a='${C}'; b=$a; echo "$b"`],
  ['risky argument only printed', `log() { echo "$1"; }; log '${C}'`],
  ['script under a repository root, loop', 'root="$(git rev-parse --show-toplevel)"; for f in "$root"/scripts/*.sh; do bash "$f"; done'],
  ['script under a repository root, copy', 'root="$(git rev-parse --show-toplevel)"; s="$root/scripts/x.sh"; bash "$s"'],
  ['loop over git output', 'files="$(git diff --name-only)"; for f in $files; do bash -n "$f"; done'],
  ['phrase argument of another function', 'say() { echo "$1"; }; sh_run() { bash -c "$1"; }; say "check git state"; sh_run "npm test"'],
  ['git phrase argument of another function', 'say() { echo "$1"; }; sh_run() { bash -c "$1"; }; say "git commit stays blocked"; sh_run "npm test"'],
  ['non-ASCII argument of another function', 'log() { echo "$1"; }; run() { bash "${1:-build.sh}"; }; log "開始"; run x.sh; git status'],
  ['non-ASCII default expansion', 'run() { bash "${1:-build.sh}"; }; run "建置.sh"; git status'],
  ['message option after shift', `run() { shift; "$@"; }; msg='git commit -m x'; run label gh pr create --title="$msg"`],
  ['long option with l and u', 'local --url x; git status; echo "$x"'],
  ['set -- without git', 'set -- ls -l; "$@"; git status'],
];

for (const hook of GUARD_AND_DISPATCH) {
  for (const [label, command] of BLOCKED) {
    test(`${hook} blocks ${label}`, () => {
      withRepos(({ protectedRepo }) => {
        expectStatus(bashHook(hook, command, { cwd: protectedRepo, env: BLOCK_MODE }), BLOCK, command);
      });
    });
  }
  for (const [label, command] of ALLOWED) {
    test(`${hook} allows ${label}`, () => {
      withRepos(({ featureRepo }) => {
        // A hook without an answer must fail the case, so the status must be ALLOW, not only "not BLOCK".
        expectStatus(bashHook(hook, command, { cwd: featureRepo, env: BLOCK_MODE }), ALLOW, command);
      });
    });
  }
}

// This case measures the hook, so it must not read its result from the batch.
directTest('a value with many substitutions is read in bounded time', () => {
  withRepos(({ featureRepo }) => {
    const value = `$(git a) ${'some text '.repeat(40)}`;
    const started = Date.now();
    bashHook('pre-bash-guard.sh', `v="${value}$(printf " x")"; w=$v; echo "$w"`, { cwd: featureRepo, env: BLOCK_MODE });
    assert.ok(Date.now() - started < 15000, 'the copy scan must not grow the value');
  });
});

// --- case fold ---

// Separate file by design: the owner suite
// tests/command-inspect.test.js is already past 1100 lines, over the 800-line
// ceiling, and these cases put fake `tr` executables first on PATH (PATH shims
// in private temp directories), an environment the owner suite does not use.
//
// Case folding in the command inspector (#1491 security review). The fold is
// pure bash: no `tr`, so a BSD tr that aborts on an illegal byte, a failing or
// missing tr, or a fork failure can never turn a risky value into "" and allow.
// A value with a non-ASCII byte is never trusted to fold the ASCII way: a UTF-8
// bash folds U+0130 to ASCII i in ${l,,}.

const LIB = path.join(__dirname, '..', 'scripts', 'hooks', '_lib', 'command-inspect.sh');

// A tr that behaves like BSD tr in a UTF-8 locale on an illegal byte, and one
// that always fails. Each lives in a private directory placed first on PATH.
const BSD_LIKE_TR = [
  '#!/usr/bin/env python3',
  'import sys',
  'data = sys.stdin.buffer.read()',
  'try:',
  '    sys.stdout.write(data.decode("utf-8").lower())',
  'except UnicodeDecodeError as e:',
  '    sys.stdout.write(data[:e.start].decode("utf-8").lower())',
  '    sys.stderr.write("tr: Illegal byte sequence\\n")',
  '    sys.exit(1)',
  '',
].join('\n');
const FAILING_TR = '#!/bin/sh\nexit 1\n';

function shimDir(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-tr-shim-'));
  fs.writeFileSync(path.join(dir, 'tr'), body, { mode: 0o755 });
  return dir;
}

const NO_TR = [null, 'BSD-like tr', 'failing tr'];
const SHIMS = { 'BSD-like tr': BSD_LIKE_TR, 'failing tr': FAILING_TR };

function blockedOnMain(command, shim) {
  const dir = shim ? shimDir(SHIMS[shim]) : null;
  try {
    withRepos(({ protectedRepo }) => {
      const env = dir ? { ...BLOCK_MODE, PATH: `${dir}${path.delimiter}${process.env.PATH}` } : BLOCK_MODE;
      const res = bashHook('pre-bash-guard.sh', command, { cwd: protectedRepo, env });
      expectStatus(res, BLOCK, `${shim || 'no shim'}: ${command}`);
    });
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Commands whose block depends on lowering at one site (the site that names it).
// Making only that site skip the fold (identity) lets the command through.
const PER_SITE = [
  ['git_value_risky value fold', "l='GIT COMMIT --NO-VERIFY -M X'; $l"],
  ['scan early git check', "l='GIT status'; x=${l/status/commit}; $x -m x"],
  ['assignment value fold (indirect expansion)', "r=l; l='GIT COMMIT -M X'; ${!r}"],
  ['printf -v build fold', "printf -v l 'GIT COMMIT --NO-VERIFY -M X'; ${l,,}"],
  ['alias value fold', "shopt -s expand_aliases\nalias x='if true; then l=GIT; fi; if true; then ${l,,} commit --no-verify -q -m x; fi'\nx"],
  ['core.hooksPath key fold', 'git -c CORE.HOOKSPATH=x push origin x'],
];

const ALWAYS_BLOCKED = [
  ['alias value with an illegal byte', "shopt -s expand_aliases; alias x=$'\\xff\\nif true; then git commit --no-verify -q -m x; fi'; x"],
  ['hooksPath override', 'git -c core.hooksPath=/dev/null commit -m x'],
  ['upper-case hooksPath key', 'git -c CORE.HOOKSPATH=x push origin x'],
  ['upper-case value folded by ${l,,}', "l='GIT COMMIT --NO-VERIFY -M X'; ${l,,}"],
  ['U+0130 folded to ASCII i by ${l,,}', "l='GİT COMMIT --NO-VERIFY -Q -M X'; ${l,,}"],
  ['U+0130 folded by ${l^^}', "l='GİT COMMIT --NO-VERIFY -Q -M X'; ${l^^}"],
  ['ANSI-C escaped U+0130 folded by ${l,,}', "l=$'G\\xc4\\xb0T COMMIT --NO-VERIFY -Q -M X'; ${l,,}"],
];

for (const shim of NO_TR) {
  for (const [label, command] of ALWAYS_BLOCKED) {
    batchTest(`blocks ${label} (${shim || 'system tr'})`, () => blockedOnMain(command, shim));
  }
}

for (const [label, command] of PER_SITE) {
  batchTest(`blocks the ${label} case`, () => blockedOnMain(command, null));
}

batchTest('a non-ASCII value that is never case-converted stays allowed', () => {
  withRepos(({ featureRepo }) => {
    // A hook without an answer must fail the case, so the status must be ALLOW, not only "not BLOCK".
    const res = bashHook('pre-bash-guard.sh', "msg='café'; git commit -q --allow-empty -m \"$msg\"", { cwd: featureRepo, env: BLOCK_MODE });
    expectStatus(res, ALLOW, 'non-ASCII value');
  });
});

function foldCasePython(text, enc = 'latin1') {
  const res = spawnSync('python3', ['-B', '-c', `
import sys
sys.path.insert(0, sys.argv[1])
from command_git_gate import fold_case
enc = sys.argv[2]
sys.stdout.buffer.write(fold_case(sys.stdin.buffer.read().decode(enc)).encode(enc))
  `, path.dirname(LIB), enc], {
    encoding: 'buffer',
    input: Buffer.from(text, enc),
    env: { ...process.env, LANG: 'C' },
  });
  assert.strictEqual(res.status, 0, String(res.stderr));
  return res.stdout;
}

batchTest('fold_case folds ASCII upper case independent of locale', () => {
  assert.strictEqual(foldCasePython('GIT Commit --NO-VERIFY Z9_').toString('latin1'), 'git commit --no-verify z9_');
});

batchTest('fold_case folds Turkish dotted capital İ and keeps Latin-1 ÿ unchanged', () => {
  assert.strictEqual(foldCasePython('A\u00ffB', 'latin1').toString('latin1'), 'a\u00ffb');
  assert.strictEqual(foldCasePython('G\u0130T', 'utf8').toString('utf8'), 'git');
});

run('command-inspect-copies');
