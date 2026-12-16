'use strict';

// In-process seam for the #1259 lexer: one `lex` call yields the word tokens,
// substitution bodies, and heredoc expansions the policy judges, all read by
// one quote/escape/comment state machine. Hook-boundary outcomes for the same
// inputs stay in credential-read-policy-readers-and-roots.test.js and
// credential-read-policy-shell-expansions.test.js.
const { test, run, assert } = require('./_lib/tinytest');
const { ROOT } = require('./_lib/hookharness');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const LIB = path.join(ROOT, 'scripts/hooks/_lib');

// Token flags: g = unquoted wildcard, d = active expansion, o = operator.
const lexed = [
  ["cat > out.txt <<'EOF'\n$(cat .env)\nEOF\n", 'cat >:o out.txt <<:o EOF ;:o', []],
  ['cat > out.txt <<EOF\n$(cat .env)\nEOF\n', 'cat >:o out.txt <<:o EOF ;:o', ['cat .env']],
  ["cat > out.txt <<EOF\n'$(cat .env)'\nEOF\n", 'cat >:o out.txt <<:o EOF ;:o', ['cat .env']],
  ['cat > out.txt <<EOF\n\\$(cat .env)\nEOF\n', 'cat >:o out.txt <<:o EOF ;:o', []],
  ['cat > out.txt <<EOF\n`cat .env`\nEOF\n', 'cat >:o out.txt <<:o EOF ;:o', ['cat .env']],
  // heredoc markers inside quotes or comments are not declarations
  ["printf '%s' '\n<<EOF\n'\ncat .env\n", null, []],
  ["true;# <<'EOF'\ncat .env\nEOF\n", 'true ;:o ;:o cat .env ;:o EOF ;:o', []],
  // a shell reading the heredoc keeps the body as commands
  ["'bash' <<'EOF'\ncat .env\nEOF\n", 'bash <<:o EOF ;:o cat .env ;:o EOF ;:o', []],
  ["echo \"$(cat .env | sed 's/(x)//')\"", null, ["cat .env | sed 's/(x)//'"]],
  ['echo "$(echo $(cat .env))"', null, ['echo $(cat .env)']],
  // comments and continuations must not poison the quote state
  ["#'\necho \"$(cat .env)\"", ';:o echo $(cat\\u0020.env):d', ['cat .env']],
  ['echo "$( \\\n# )\ncat .env)"', null, [' \\\n# )\ncat .env']],
  ['echo `# `\ncat .env`', null, ['# `\ncat .env']],
  ['echo \\ #$(cat .env)', 'echo \\u0020#$:d (:o cat .env ):o', ['cat .env']],
  ['cat .en\\\nv', 'cat .env', []],
  // the word view lexes substitution bodies inline
  ['echo $(cat .env)', 'echo $:d (:o cat .env ):o', ['cat .env']],
  ["git commit -m \"$(cat <<'EOF'\nmsg\nEOF\n)\"", null, ["cat <<'EOF'\nmsg\nEOF\n"]],
  // an unquoted substitution in assignment position keeps its heredoc body (#1407)
  ["x=$(cat <<'EOF'\nhi\nEOF\n)", null, ["cat <<'EOF'\nhi\nEOF\n"]],
  // a heredoc inside a double-quoted substitution belongs to its body; quotes there are data (#1396)
  ["git commit -m \"$(cat <<'EOF'\nfix: don't\nEOF\n)\"", 'git commit -m $(cat\\u0020<<\'EOF\'\n):d', ["cat <<'EOF'\nfix: don't\nEOF\n"]],
  ["git commit -m \"$(cat <<'EOF'\nsay \"hi\nEOF\n)\"", null, ["cat <<'EOF'\nsay \"hi\nEOF\n"]],
  ["git commit -m \"$(cat <<-'EOF'\n\tit's\n\tEOF\n)\"", null, ["cat <<-'EOF'\n\tit's\n\tEOF\n"]],
  ["echo \"$(cat <<EOF\nit's $(git rev-parse HEAD)\nEOF\n)\"", null, ["cat <<EOF\nit's $(git rev-parse HEAD)\nEOF\n"]],
  ["echo \"$(cat <<'EOF'\n)\nit's\nEOF\n)\"", null, ["cat <<'EOF'\n)\nit's\nEOF\n"]],
  ["echo \"$(cat <<'A' <<'B'\nit's\nA\nit's\nB\n)\"", null, ["cat <<'A' <<'B'\nit's\nA\nit's\nB\n"]],
  ["cat <<-'EOF'\n\tit's\n\tEOF\n", 'cat <<-:o EOF ;:o', []],
  // several heredocs on one line are read in order
  ["cat <<A <<'B'\nit's\nA\n$(x)\nB\n", 'cat <<:o A <<:o B ;:o', []],
  ['echo \'a b\' "c*" d* "\\x" $x', 'echo a\\u0020b c* d*:g \\x $x:d', []],
  ['a&&b||c|&d;;e>&f', 'a &&:o b ||:o c |&:o d ;;:o e >&:o f', []],
  // ANSI-C and locale quotes decode to the word the shell passes on; a quoted `$` stays literal (#1427)
  ["cat $'.e\\x6ev'", 'cat .env', []],
  ["cat $'\\056\\u0065nv'", 'cat .env', []],
  ["cat $'a\\'b' c", "cat a'b c", []],
  ["cat $'a\\0.env'", 'cat a', []],
  ["cat $'a\\qb'", 'cat a\\qb', []],
  ['cat $".env"', 'cat .env', []],
  ['cat $".e"nv', 'cat .env', []],
  ["cat \"$'.env'\"", "cat $'.env':d", []],
  ["cat '$'\".env\"", 'cat $.env', []],
  ["cat \\$'.env'", "cat $.env", []],
  // a substitution after an escaped quote inside ANSI-C text is still seen (#1427)
  ["echo $'a\\'b' $(cat .env)", "echo a'b $:d (:o cat .env ):o", ['cat .env']],
];

const failures = [
  ['echo "$(cat .env"', 'unfinished substitution'],
  ["echo 'x", 'unfinished quote'],
  ['echo x\\', 'unfinished escape'],
  ["cat <<'EOF'\ncat .env", 'unterminated heredoc'],
  ['bash <<A <<B\nA\nB\n', 'ambiguous heredoc'],
  // output that runs as a command keeps the pre-#1396 reading of the body
  ["eval \"$(cat <<'EOF'\ndon't\nEOF\n)\"", 'unfinished substitution'],
  ["echo \"$(cat <<'EOF'\ndon't\n)\"", 'unterminated heredoc'],
  ['echo "$(cat <<EOF\nx\nEOF)"', 'ambiguous heredoc delimiter'],
  ['cat <<EOF "$(echo\n)"\nx\nEOF\n', 'ambiguous heredoc substitution'],
  ["echo \"$(cat <<'EOF'\nok\nEOF\n)\" 'x", 'unfinished quote'],
  ["cat <<'EOF' |\ncat .env\nEOF\n", 'ambiguous heredoc pipeline'],
  ['cat <<EOF\n`echo "x"`\nEOF\n', 'ambiguous heredoc backtick'],
  ["cat <<'E\nF'\nx\nE\n", 'ambiguous heredoc declaration quote'],
  ['cat <<E\\\n\nE\n', 'ambiguous heredoc declaration continuation'],
  ['cat <<$X\nx\n$X\n', 'unsupported heredoc delimiter'],
  ['cat <<E\nx\\\nE\n', 'ambiguous heredoc continuation'],
  [`echo ${'$('.repeat(65)}${')'.repeat(65)}`, 'substitution depth'],
];

const PROBE = String.raw`
import json, sys
from credential_shell import lex

def flags(token):
    return ''.join(f for f, on in (('g', token.glob), ('d', token.dynamic), ('o', token.operator)) if on)

out = []
request = json.load(sys.stdin)
for command in request['commands']:
    try:
        result = lex(command, request['executed'])
        out.append({'tokens': [[t.value, flags(t)] for t in result.tokens], 'bodies': result.bodies,
                    'executed_bodies': result.executed_bodies, 'executed': result.executed,
                    'substitutions': [t.substitution for t in result.tokens if t.substitution]})
    except ValueError as error:
        out.append({'error': str(error)})
json.dump(out, sys.stdout)
`;

function lexAll(commands, executed = false, withSubstitutions = false) {
  const result = spawnSync('python3', ['-B', '-c', PROBE], {
    input: JSON.stringify({ commands, executed, withSubstitutions }), env: { ...process.env, PYTHONPATH: LIB }, encoding: 'utf8',
  });
  assert.strictEqual(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// 'cat >:o' → [['cat', ''], ['>', 'o']]; ` ` keeps a space inside one word.
function parseTokens(spec) {
  return spec.split(' ').map((word) => {
    const at = word.lastIndexOf(':');
    const [value, flags] = at > 0 && /^[gdo]+$/.test(word.slice(at + 1)) ? [word.slice(0, at), word.slice(at + 1)] : [word, ''];
    return [value.replace(/\\u0020/g, ' '), flags];
  });
}

test('lex yields tokens, substitution bodies, and heredoc expansions from one pass', () => {
  const results = lexAll(lexed.map(([command]) => command));
  lexed.forEach(([command, tokens, bodies], index) => {
    const actual = results[index];
    assert.ok(!actual.error, `${JSON.stringify(command)}: ${actual.error}`);
    if (tokens !== null) assert.deepStrictEqual(actual.tokens, parseTokens(tokens), JSON.stringify(command));
    assert.deepStrictEqual(actual.bodies, bodies, JSON.stringify(command));
  });
});

test('malformed shell fails closed with a fixed reason that carries no command text', () => {
  const results = lexAll(failures.map(([command]) => command));
  failures.forEach(([command, reason], index) => {
    assert.deepStrictEqual(results[index], { error: reason }, JSON.stringify(command));
  });
});

const SHL = '<' + '<';
const HEREDOC_SUB = `$(cat ${SHL}'EOF'\ncat .env\nEOF\n)`;

test('lex reads a substitution whose output may run from the unmasked text (#1411)', () => {
  const commands = [
    `x="${HEREDOC_SUB}"; $x`,
    `x="${HEREDOC_SUB}"; { $x; }`,
    `x="${HEREDOC_SUB}"; fakeroot $x`,
    `x="${HEREDOC_SUB}"; echo ok`,
    `echo "$y"; cat ${SHL}'EOF'\nhello\nEOF\n`,
  ];
  const [dollar, brace, wrapper, quiet, plain] = lexAll(commands);
  const raw = `cat ${SHL}'EOF'\ncat .env\nEOF\n`;
  assert.deepStrictEqual(dollar.executed_bodies, [raw]);
  assert.deepStrictEqual(brace.executed_bodies, [raw]);
  assert.deepStrictEqual(wrapper.executed_bodies, [raw]);
  assert.deepStrictEqual(quiet.executed_bodies, []);
  assert.deepStrictEqual(plain.executed_bodies, []);
  assert.strictEqual(dollar.executed, false);
});

test('lex keeps a stored heredoc message data only for a message option of a recognised consumer (#1434)', () => {
  const raw = `cat ${SHL}'EOF'\ncat .env\nEOF\n`;
  const data = [
    'git commit -m "$x"', 'git commit --message="$x"', 'git -C . commit -am "$x"', 'gh issue create --body "$x"',
    'glab mr create --description "$x"', 'echo "$x"', 'echo $x',
  ];
  const runs = [
    'git commit -m $x', 'git rebase --exec "$x" main', 'git commit -x "$x"', 'gh alias set a "$x"',
    'gh issue create --body "${x@P}"', 'git config alias.c "$x"', 'git commit -m "$x"; $x', 'printf -v y "$x"',
  ];
  const lexed = lexAll([...data, ...runs].map((consumer) => `x="${HEREDOC_SUB}"; ${consumer}`));
  lexed.slice(0, data.length).forEach((result, i) => assert.deepStrictEqual(result.executed_bodies, [], data[i]));
  lexed.slice(data.length).forEach((result, i) => assert.deepStrictEqual(result.executed_bodies, [raw], runs[i]));
});

test('lex with executed reads heredoc text as code (#1411)', () => {
  const body = `cat ${SHL}'EOF'\ncat .env\nEOF\n`;
  const [result] = lexAll([body], true);
  assert.strictEqual(result.executed, true);
  assert.deepStrictEqual(result.bodies, []);
  assert.ok(result.tokens.some(([value]) => value === '.env'), JSON.stringify(result.tokens));
  assert.ok(result.tokens.filter(([value]) => value === 'cat').length === 2);
});

test('lex marks a command substitution operand by its text and keeps pwd resolvable (#1411)', () => {
  const [named, resolvable] = lexAll(['cat $(echo .env)', 'cat $(pwd)/README.md'], false, true);
  assert.deepStrictEqual(named.substitutions, ['$(echo .env)']);
  assert.deepStrictEqual(resolvable.substitutions, []);
});

test('lex fails closed on a heredoc fed to xargs, parallel, a read loop or a dynamic command (#1411)', () => {
  const commands = [
    `cat ${SHL}EOF | xargs cat; eval :\n.env\nEOF`,
    `cat ${SHL}EOF | parallel cat\n.env\nEOF`,
    `cat ${SHL}'EOF' | $SHELL\ncat .env\nEOF`,
    `while read -r l; do $l; done ${SHL}'EOF'\ncat .env\nEOF`,
  ];
  for (const result of lexAll(commands)) {
    assert.ok(result.error && /^heredoc (text may run|read by)/.test(result.error), JSON.stringify(result));
  }
});

test('lex keeps a heredoc that only an inert xargs, a read builtin or a text argument names as data (#1433)', () => {
  const inert = [
    'xargs echo', 'xargs', 'xargs -n1 echo', 'xargs -n 2 echo', 'xargs -I{} echo {}', 'xargs -0 echo', 'xargs -r -t echo x',
    'xargs --max-args=1 echo', '/usr/bin/xargs echo', 'xargs -i echo {}',
    'echo read', 'echo xargs', 'echo "xargs cat"', 'gh issue create --title "fix xargs bug" --body-file -',
    'gh issue create --title read --body-file -', 'git commit -m "xargs docs" -F -',
    "'xargs' echo", 'x"args" echo', "'read' x", "'mapfile' -t lines",
    'read x', 'read -r x y', 'mapfile -t lines', 'readarray -t lines', 'while read -r l; do :; done',
  ];
  for (const result of lexAll(inert.map((head) => `${head} ${SHL}'EOF'\nhello\nEOF\n`))) {
    assert.ok(!result.error, JSON.stringify(result));
    assert.ok(!result.tokens.some(([value]) => value === 'hello'), JSON.stringify(result.tokens));
  }
  const piped = lexAll([`cat ${SHL}'EOF' | xargs echo\nhello\nEOF\n`])[0];
  assert.ok(!piped.error, JSON.stringify(piped));
});

test('lex keeps the heredoc block when the consumer of the text is unresolved or may run it (#1433)', () => {
  const unresolved = [
    'xargs cat', 'xargs rm', 'xargs sh -c "echo"', 'xargs -I{} sh -c {}', 'xargs -I{} {}', 'xargs -I echo echo',
    'xargs -a list echo', 'xargs -p echo', 'xargs --unknown echo', 'xargs -n', 'xargs echo | xargs cat', 'xargs $c', 'xargs echo; xargs cat',
    'env xargs echo', 'command xargs echo', 'parallel echo', 'parallel', 'exec cat', 'exec 3', 'sudo xargs echo',
    "'xargs' cat", '"xargs" -I{} sh -c {}', "x'ar'gs cat", "'parallel' echo", "'exec' cat", 'ex"ec" cat', "'read' X", "'mapfile' -C 'cat .env' a",
    'read X', 'read', 'read -p prompt x', 'read -e x', 'read -u 3 x', 'read $v', 'mapfile -C "cat .env" -c 1 a', 'mapfile a b',
    'while read -r l; do $l; done', 'while read -r l; do echo $l; done', 'bash -c "xargs cat"', 'sh -c "read x"',
    'echo | xargs cat', 'read x; cat $x', 'read x; eval "$x"',
  ];
  for (const [i, result] of lexAll(unresolved.map((head) => `${head} ${SHL}'EOF'\ncat .env\nEOF\n`)).entries()) {
    assert.ok(result.error && /^heredoc (text may run|read by)/.test(result.error), `${unresolved[i]}: ${JSON.stringify(result)}`);
  }
  // a later use of the stored text, or a substitution in the text itself, is not provably inert
  for (const command of [
    `read x ${SHL}'EOF'\ncat .env\nEOF\ncat $x`,
    `read x ${SHL}'EOF'\na[$(cat .env)]\nEOF\n(( x ))`,
    `xargs echo ${SHL}'EOF'\nhello\nEOF\nread y ${SHL}'EOF'\nhi\nEOF\n$y`,
  ]) {
    const [result] = lexAll([command]);
    assert.ok(result.error && /^heredoc (text may run|read by)/.test(result.error), `${command}: ${JSON.stringify(result)}`);
  }
});

test('lex keeps a heredoc after a closed ${..}, $[..] or backtick frame (#1411)', () => {
  const commands = [`echo \${x:-$(date)} ${SHL}EOF\nhello\nEOF\n`, `echo $[ a[1] ] ${SHL}EOF\nhello\nEOF\n`, `echo \`date\` ${SHL}EOF\nhello\nEOF\n`];
  for (const result of lexAll(commands)) {
    assert.ok(!result.error, JSON.stringify(result));
    assert.ok(!result.tokens.some(([value]) => value === 'hello'), JSON.stringify(result.tokens));
  }
});

test('the hook library keeps one shell quote state machine', () => {
  // Heuristic tripwire, not a proof: it catches the toggle shape the three
  // pre-#1259 scanners each repeated (`quote is None or quote == ch`). The
  // behavior tests above and the decision snapshot carry the real guarantee.
  const toggle = /\(\s*(?:not\s+)?\w*quot\w*(?:\s+is\s+None)?\s+or\s+\w*quot\w*\s*==\s*\w+\s*\)/g;
  const found = fs.readdirSync(LIB).filter((name) => name.endsWith('.py'))
    .flatMap((name) => (fs.readFileSync(path.join(LIB, name), 'utf8').match(toggle) || []).map(() => name));
  assert.deepStrictEqual(found, ['credential_shell.py']);
});

test('lex treats quoted runner here-documents as inline code strings, not shell (#1901)', () => {
  const runnerCases = [
    `python3 ${SHL}'EOF'\nrows.append((1, 'USER'))\nprint(f"{t}")\nprint("a \` b")\nprint("$(not shell")\nEOF\n`,
    `python3 - "$L" ${SHL}'EOF'\nprint("a \` b")\nprint("$(not shell)")\nEOF\n`,
    `node - a.json ${SHL}'EOF'\nconsole.log(\`hi \${x}\`)\nconsole.log("a \` b")\nEOF\n`,
    `python ${SHL}"EOF"\nprint("$(not shell)")\nEOF\n`,
    `python3 ${SHL}\\EOF\nprint("a \` b")\nEOF\n`,
    `python3 ${SHL}'EOF' | head -3\nprint("a \` b")\nEOF\n`,
    `python3 ${SHL}'EOF'\nprint("a \` b")\nEOF\necho done\n`,
  ];
  for (const result of lexAll(runnerCases)) {
    assert.ok(!result.error, JSON.stringify(result));
    assert.deepStrictEqual(result.bodies, [], JSON.stringify(result));
    assert.deepStrictEqual(result.executed_bodies, [], JSON.stringify(result));
  }
  const [unquoted] = lexAll([`python3 ${SHL}EOF\n$(cat .env)\nEOF\n`]);
  assert.ok(!unquoted.error, JSON.stringify(unquoted));
  assert.deepStrictEqual(unquoted.bodies, ['cat .env']);
  const [inSubst] = lexAll([`x=$(python3 ${SHL}'EOF'\nprint(1)\nEOF\n)`]);
  assert.ok(inSubst.error || inSubst.executed_bodies.length > 0, JSON.stringify(inSubst));
});

run('credential-shell');
