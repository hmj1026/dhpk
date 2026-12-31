'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { batchTest } = require('./_lib/hookreplay');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { ROOT, runHook, runHook: runHookAt } = require('./_lib/hookharness');

// --- expand ---

// In-process seam for #1427: `expand_variants` resolves the brace lists,
// parameter expansions and visible assignments of one lexed command into the
// word lists the policy judges. Hook-boundary outcomes live in
// the path construction section below.

const LIB = path.join(ROOT, 'scripts/hooks/_lib');

const PROBE = String.raw`
import json, sys
from credential_shell import lex
from credential_expand import expand_variants

out = []
for command in json.load(sys.stdin):
    tokens = lex(command).tokens
    variants = expand_variants(tokens)
    if variants is None:
        out.append(None)
        continue
    out.append(sorted(' '.join(('<%s>' % t.value) + ('?' if t.unresolved else '') for t in v if not t.operator) for v in variants))
json.dump(out, sys.stdout)
`;

function expand(commands) {
  const result = spawnSync('python3', ['-B', '-c', PROBE], {
    input: JSON.stringify(commands), env: { ...process.env, PYTHONPATH: LIB }, encoding: 'utf8',
  });
  assert.strictEqual(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const rows = [
  // a plain command needs no resolution
  ['cat .env', null],
  // a name with no visible source stays as written, so existing verdicts do not change
  ['cat $UNSET_NAME', ['<cat> <$UNSET_NAME>']],
  ['echo "$HOME"', ['<echo> <$HOME>']],
  // brace lists and sequences
  ['cat .{e,}nv', ['<cat> <.env>', '<cat> <.nv>']],
  ['cat {a,b}{1,2}', ['<cat> <a1>', '<cat> <a2>', '<cat> <b1>', '<cat> <b2>']],
  ['cat f{1..3}', ['<cat> <f1>', '<cat> <f2>', '<cat> <f3>']],
  ['cat f{08..10}', ['<cat> <f08>', '<cat> <f09>', '<cat> <f10>']],
  ['cat {c..a}', ['<cat> <a>', '<cat> <b>', '<cat> <c>']],
  ['cat {a,{b,c}}', ['<cat> <a>', '<cat> <b>', '<cat> <c>']],
  ['cat {1..100}', ['<cat> <{1..100}>?']],
  // quoted or escaped braces are literal
  ["cat '{a,b}'", null],
  ['cat "{a,b}"', null],
  ['cat \\{a,b}', null],
  ['cat {.env}', null],
  // visible assignments
  ['f=.env; cat $f', ['<f=.env> <cat> <.env>']],
  ['f=a; f=b; cat $f', ['<f=a> <f=b> <cat> <a>', '<f=a> <f=b> <cat> <b>']],
  ['f=.e; g=nv; cat $f$g', ['<f=.e> <g=nv> <cat> <.env>']],
  ['f=a; f+=b; cat $f', ['<f=a> <f+=b> <cat> <a>', '<f=a> <f+=b> <cat> <ab>', '<f=a> <f+=b> <cat> <b>']],
  ['f=a; g=$f; cat $g', ['<f=a> <g=a> <cat> <a>']],
  ['for f in a b; do cat $f; done', ['<for> <f> <in> <a> <b> <do> <cat> <a> <done>', '<for> <f> <in> <a> <b> <do> <cat> <b> <done>']],
  // splitting only applies to an unquoted expansion
  ["f='a b'; cat $f", ['<f=a b> <cat> <a> <b>']],
  ["f='a b'; cat \"$f\"", ['<f=a b> <cat> <a b>']],
  // defaults and alternatives
  ['cat ${x:-.env}', ['<cat> <.env>']],
  ['cat "${x-a b}"', ['<cat> <a b>']],
  ['cat ${x:+.env}', ['<cat>', '<cat> <.env>']],
  ['cat ${x:-${y:-.env}}', ['<cat> <.env>']],
  ['y=.env; cat ${x:-$y}', ['<y=.env> <cat> <.env>']],
  ['f=a; cat ${f:-b}', ['<f=a> <cat> <a>', '<f=a> <cat> <b>']],
  // a visible value behind an operator that cannot be resolved is unresolved; no source stays as written
  ['f=.env; cat ${f#x}', ['<f=.env> <cat> <${f#x}>?']],
  ['cat ${f#x}', ['<cat> <${f#x}>']],
  ['f=.env; cat ${f:0:2}', ['<f=.env> <cat> <${f:0:2}>?']],
  // (#1468) a tilde follows a visible HOME, PWD or OLDPWD; `$_` has no visible source; IFS splits; brace words at the head stay one command
  ['HOME=.env; cat ~', ['<HOME=.env> <cat> <.env>']],
  ['cat ~', null],
  ['echo .env; cat $_', ['<echo> <.env> <cat> <$_>?']],
  ['IFS=,; x=a,.env; cat $x', ['<IFS=,> <x=a,.env> <cat> <a> <.env>']],
  ['{cat,.env}', ['<cat> <.env>']],
];

test('expand_variants resolves visible brace lists, assignments and parameter defaults (#1427)', () => {
  const results = expand(rows.map(([command]) => command));
  rows.forEach(([command, expected], index) => {
    assert.deepStrictEqual(results[index], expected, JSON.stringify(command));
  });
});

test('expand_variants marks a word with too many alternatives unresolved instead of expanding it (#1427)', () => {
  const [result] = expand(['cat {1..9}{1..9}{1..9}']);
  assert.deepStrictEqual(result, ['<cat> <{1..9}{1..9}{1..9}>?']);
});

// --- extract ---

test('broad grep extraction from a protected file is blocked', () => {
  const result = runHook('pre-bash-guard.sh', {
    payload: { tool_input: { command: "grep -o 'host=[^;]*' .env" } },
  });
  assert.strictEqual(result.status, 2);
});
const python = fs.realpathSync(spawnSync('which', ['python3'], { encoding: 'utf8' }).stdout.trim());
const helper = path.resolve(__dirname, '../scripts/hooks/credential-extract.py');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'credential-extract-')));
const fixture = path.join(root, '.env');
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

function invoke(args) {
  const result = spawnSync(python, ['-I', '-S', helper, ...args], { encoding: 'utf8' });
  assert.ok(!result.error, String(result.error));
  assert.doesNotMatch(result.stdout + result.stderr, /FAKE_SECRET/);
  return result;
}

function withInput(data, fields = 'host,dbname') {
  fs.writeFileSync(fixture, data);
  return invoke(['--file', fixture, '--fields', fields]);
}

test('valid DSN emits exactly the requested fields after validating optional values', () => {
  const dsn = 'mysql:charset=utf8mb4;host=db.example.test;port=3306;dbname=shop_1\n';
  for (const [fields, expected] of [
    ['host', '{"host":"db.example.test"}\n'],
    ['dbname', '{"dbname":"shop_1"}\n'],
    ['host,dbname', '{"host":"db.example.test","dbname":"shop_1"}\n'],
  ]) {
    const result = withInput(dsn, fields);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, expected);
    assert.strictEqual(result.stderr, '');
  }
});

test('ambiguous, untrusted or oversized input fails without content or partial output', () => {
  const invalid = [
    'mysql:host=db;dbname=shop;password=FAKE_SECRET_PASSWORD',
    'mysql:host=db;dbname=shop;host=FAKE_SECRET_HOST',
    'mysql:host=db;dbname=shop;port=65536',
    'mysql:host=db;dbname=shop;port=0',
    'mysql:host=db;dbname=shop;charset=utf-8',
    'mysql:host=db;dbname=shop;other=FAKE_SECRET_TOKEN',
    'mysql:host=db;dbname=shop;',
    'mysql:host=db;dbname=shop\nFAKE_SECRET_TOKEN',
    'mysql:host=db;dbname=${FAKE_SECRET_TOKEN}',
    'mysql:host=db;dbname=shop\\FAKE_SECRET_TOKEN',
    'mysql:host=db',
    'mysql:host=db;dbname=' + 'a'.repeat(1025),
    "<?php return 'mysql:host=db;dbname=shop'; // FAKE_SECRET_TOKEN",
    'mysql:host=db;dbname=shop\r\n',
  ];
  for (const data of invalid) {
    const result = withInput(data, 'host');
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.stdout, '');
    assert.strictEqual(result.stderr, 'Credential extraction rejected.\n');
  }
});

test('extra, reordered, and widening arguments are rejected without echo', () => {
  fs.writeFileSync(fixture, 'mysql:host=db;dbname=shop');
  for (const args of [
    ['--file', fixture, '--fields', 'host', '--verbose'],
    ['--file', fixture, '--fields', 'host,password'],
    ['--file', fixture, '--fields', 'dbname,host'],
    ['--fields', 'host', '--file', fixture],
    ['--file', fixture, '--fields', 'FAKE_SECRET_TOKEN'],
    ['--help'],
  ]) {
    const result = invoke(args);
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.stdout, '');
    assert.strictEqual(result.stderr, 'Credential extraction rejected.\n');
  }
});

test('symlinks, directories, relative paths and missing files fail closed', () => {
  fs.writeFileSync(fixture, 'mysql:host=db;dbname=shop');
  const link = path.join(root, 'link');
  fs.symlinkSync(fixture, link);
  const dirlink = path.join(root, 'dirlink');
  fs.symlinkSync(root, dirlink);
  for (const target of [link, path.join(dirlink, '.env'), root, '.env', path.join(root, 'missing')]) {
    const result = invoke(['--file', target, '--fields', 'host']);
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.stdout, '');
    assert.strictEqual(result.stderr, 'Credential extraction rejected.\n');
  }
});

// --- scan ---

// Dedicated scanner seam exercises deterministic clock and filesystem errors;
// real hook integration belongs to credential-read-policy-readers-and-roots.test.js
// and credential-read-policy-exclusion-hints.test.js.

function pythonScan(source) {
  const result = spawnSync('python3', ['-c', source], {
    env: {...process.env, PYTHONPATH: path.join(ROOT, 'scripts/hooks/_lib')}, encoding: 'utf8',
  });
  assert.strictEqual(result.status, 0, result.stderr);
}

test('scanner fails closed when the clock expires or enumeration fails', () => {
  pythonScan(`
import tempfile
from credential_scan import scan_roots
with tempfile.TemporaryDirectory() as root:
    times = iter([0, 1])
    result = scan_roots([root], lambda path: set(), set(), False, clock=lambda: next(times))
    assert result[0] == 'time limit', result
    times = iter([0] + [0.300] * 100)
    result = scan_roots([root], lambda path: set(), set(), False, clock=lambda: next(times))
    assert result[0] is None, result
    def denied(path):
        raise PermissionError('private details')
    result = scan_roots([root], lambda path: set(), set(), False, scandir=denied)
    assert result[0] == 'unreadable or unsafe path', result
    assert 'private details' not in str(result), result
`);
});

test('scanner counts entries across all roots and stops after 20000', () => {
  pythonScan(`
import os, tempfile
from credential_scan import scan_roots
with tempfile.TemporaryDirectory() as root:
    for directory in ('a', 'b'):
        os.mkdir(os.path.join(root, directory))
    for i in range(20000):
        open(os.path.join(root, 'a' if i < 10000 else 'b', str(i)), 'w').close()
    roots = [os.path.join(root, 'a'), os.path.join(root, 'b')]
    args = (roots, lambda path: set(), set(), False)
    assert scan_roots(*args, clock=lambda: 0)[0] is None
    open(os.path.join(root, 'b', 'extra'), 'w').close()
    assert scan_roots(*args, clock=lambda: 0)[0] == 'entry limit'
`);
});

// --- path construction ---

// #1427 (spec #1422, REQ-5): a Protected Path read must not escape the guard by
// how the path word is spelled or built from visible text: ANSI-C and locale
// quoting, brace expansion, parameter defaults, split words, and variables set
// earlier in the same command. Public seam: the guard and the dispatcher read
// the host JSON payload; fixtures are synthetic and nothing is executed.

const FIXTURE_CWD = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-credential-construct-')));
fs.writeFileSync(path.join(FIXTURE_CWD, '.env'), 'synthetic');
fs.writeFileSync(path.join(FIXTURE_CWD, 'ordinary'), 'synthetic');
fs.mkdirSync(path.join(FIXTURE_CWD, 'config'));
fs.writeFileSync(path.join(FIXTURE_CWD, 'config', 'private.key'), 'synthetic');
process.on('exit', () => fs.rmSync(FIXTURE_CWD, { recursive: true, force: true }));
const HOOKS = ['pre-bash-guard.sh', 'pre-bash-dispatch.sh'];
const decide = (hook, command, env = {}) => runHookAt(hook, { cwd: FIXTURE_CWD, payload: { tool_input: { command } }, env });

// Each row reads a Protected Path once the word is built the way the shell would.
const blocked = [
  // ANSI-C quoting decodes escapes before the path is matched
  "cat $'.env'", "cat $'.e\\x6ev'", "cat $'\\056env'", "cat $'\\u002eenv'", "cat $'.e'nv", "cat $'.en\\166'",
  "cat $'\\x2eenv'", "cat $'.env\\0ignored'", "cat ordinary $'.env'", "cat $'.e\\nnv' $'.env'",
  // locale quoting is a plain double quote
  'cat $".env"', 'cat $".e"nv', 'cat ".e"$"nv"',
  // brace expansion yields several words
  'cat .{e,}nv', 'cat {.env,ordinary}', 'cat .env{,.bak}', 'cat ordinary .e{n,x}v', 'cat {a,.env}',
  // variables with a visible source in the same command
  'f=.env; cat $f', 'f=.env; cat "$f"', 'f=.env; cat ${f}', 'export f=.env; cat $f', 'f=.e; g=nv; cat $f$g',
  'f=.en; cat ${f}v', 'f=ordinary; f=.env; cat $f', 'f=.env && cat $f', 'f=.env\ncat $f',
  "f=$'.env'; cat $f", 'f=.e; f+=nv; cat $f', 'for f in ordinary .env; do cat $f; done',
  // parameter defaults and alternatives carry a visible path
  'cat ${x:-.env}', 'cat "${x:-.env}"', 'cat ${x-.env}', 'cat ${x:=.env}', 'cat ${x=.env}', 'cat ${x:+.env}',
  'f=ordinary; cat ${f:+.env}', 'cat ${x:-.e}nv', 'cat ${x:-${y:-.env}}', 'y=.env; cat ${x:-$y}',
  // an unquoted value splits into several words
  "f='ordinary .env'; cat $f", "f='.env ordinary'; cat $f",
  // a visible value that the guard cannot resolve is an ambiguous read target
  'f=.e*; cat $f', 'f=.env; cat ${f#x}', 'f=.env; cat ${f:0:4}', 'f=.env; cat ${f/x/y}',  // (#1456) command substitution of a visible echo, a nameref, a prompt or escape transform, and a split read
  'x=$(echo nv); cat .e$x', 'x=`echo nv`; cat .e$x', 'x=$(printf nv); cat .e$x',
  "declare -n r=l; l='cat .env'; $r", "l='cat .env'; ${l@P}", "l='cat .env'; ${l@E}",
  'IFS=: read -r a b <<< ".env:x"; cat $a', 'read -r a b <<< ".env x"; cat $b',
];

const allowed = [
  "cat $'ordinary'", 'cat $"ordinary"', "cat $'.env.example'", "cat $'ord\\x69nary'", "cat $'a\\0.env'",
  "echo $'.env'", "printf '%s\\n' $'.env'", 'echo $".env"',
  'cat {ordinary,ordinary}', 'cat ord{i,i}nary', 'echo .{e,}nv', 'cat ".{e,}nv"', "cat '.{e,}nv'", 'cat .env.{example,sample}',
  'f=ordinary; cat $f', 'f=ordinary; cat "$f"', 'f=.env; echo $f', 'f=.env; echo "$f"', "f=.env; cat '$f'",
  'f=.env.example; cat $f', "f='.env ordinary'; cat \"$f\"", 'f=.env; f=ordinary; echo x; cat ordinary',
  'cat ${x:-ordinary}', 'cat "${x:-ordinary}"', 'cat ${x:+ordinary}', 'cat $UNSET_PATH_NAME', 'cat "$file"', 'cat "${file}"',
  'for f in ordinary; do cat $f; done', 'g=.env; cat ordinary', 'echo ${x:-.env}', 'f=.env; echo ${f#x}',
  "grep -e needle ordinary", 'grep $pattern ordinary', 'p=.env; grep $p ordinary',  'x=$(echo ordinary); cat "$x"', 'tmp=$(mktemp -d); cat "$tmp/out.txt"', "declare -n r=l; l='ls'; $r", "l='ls -l'; ${l@P}",
];

for (const hook of HOOKS) {
  batchTest(`${hook} blocks a Protected Path read built by quoting, braces or visible variables (#1427)`, () => {
    for (const command of blocked) {
      const result = decide(hook, command);
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)} should block: ${result.stderr}`);
      assert.match(result.stderr, /\[bash-guard\] blocked:/, JSON.stringify(command));
    }
  });
  batchTest(`${hook} still allows ordinary files, templates and pure-data mentions of the same forms (#1427)`, () => {
    for (const command of allowed) {
      const result = decide(hook, command);
      assert.strictEqual(result.status, 0, `${JSON.stringify(command)} should allow: ${result.stderr}`);
    }
  });
  batchTest(`${hook} applies custom Protected Path rules to constructed words (#1427)`, () => {
    const env = { CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS: '["config/private.key"]' };
    for (const command of ["cat $'config/private.key'", 'cat config/{private,x}.key', 'k=config/private.key; cat $k', 'cat ${x:-config/private.key}']) {
      assert.strictEqual(decide(hook, command, env).status, 2, JSON.stringify(command));
    }
    for (const command of ["cat $'config/other.key'", 'cat config/{a,b}.key', 'k=ordinary; cat $k', 'cat ${x:-ordinary}']) {
      assert.strictEqual(decide(hook, command, env).status, 0, JSON.stringify(command));
    }
  });
  batchTest(`${hook} explains an unresolved visible value with a stable reason and a rewrite direction (#1427)`, () => {
    const result = decide(hook, 'f=.env; cat ${f:0:4}');
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, /ambiguous read target/);
    assert.match(result.stderr, /explicit literal path/);
    assert.ok(!result.stderr.includes('synthetic'), 'the reason must not echo file content');
  });
}

// (#1456 review) Modelling limits keep the earlier verdict: a read whose input the text does not show,
// a nameref with unrecorded targets, and a split substitution value stay ambiguous instead of resolving to a partial literal.
const limitBlocked = [
  "read a <<< '.e\\nv'; cat \"./$a\"",
  'declare -n a=b; declare -n b=c; declare -n c=d; declare -n d=e; declare -n e=z; z=.env; cat "$a"',
  'declare -n r; r=a; a=.env; cat "$r"',
];
const limitAllowed = [
  // (#2783) The value is known only at run time and no word names a protected file.
  'read x <<< ordinary < list.txt; cat "./$x"', 'read -u 3 x <<< ordinary; cat "./$x"',
  Array.from({ length: 100 }, (_, i) => `declare -n r=a${i}`).join('; ') + '; cat "$r"',
  'x=$(echo .en)v; cat $x', 'x=`echo .en`v; cat $x',
  'read a <<< ordinary; cat "./$a"', 'read -r a <<< ordinary; cat "./$a"', 'x=$(echo ordinary); cat "$x"', 'declare -n r=a; a=ordinary; cat "$r"',
];
for (const hook of HOOKS) {
  batchTest(`${hook} keeps a Protected Path read blocked when a value is modelled partially (#1456)`, () => {
    for (const command of limitBlocked) {
      const result = decide(hook, command);
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)} should block: ${result.stderr}`);
      assert.match(result.stderr, /\[bash-guard\] blocked:/, JSON.stringify(command));
    }
  });
  batchTest(`${hook} still allows fully modelled ordinary values (#1456)`, () => {
    for (const command of limitAllowed) {
      const result = decide(hook, command);
      assert.strictEqual(result.status, 0, `${JSON.stringify(command)} should allow: ${result.stderr}`);
    }
  });
}

// --- base64 dd ---

// #1428: base64 and dd are Readers with their own input grammar (spec #1422, REQ-6, REQ-9).
// Every block has a legitimate-use allow beside it, every allow a dangerous counterpart.

const BASE64_DD_FIXTURE_CWD = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-credential-b64dd-')));
for (const name of ['.env', '.env.example', 'ordinary']) fs.writeFileSync(path.join(BASE64_DD_FIXTURE_CWD, name), 'synthetic');
process.on('exit', () => fs.rmSync(BASE64_DD_FIXTURE_CWD, { recursive: true, force: true }));
const runHookBase64Dd = (hook, command) => runHookAt(hook, { cwd: BASE64_DD_FIXTURE_CWD, payload: { tool_input: { command } } });

// Protected Path sources named through each command's own input syntax.
const protectedSource = [
  'base64 .env', 'base64 -d .env', 'base64 --decode .env', 'base64 -w 0 .env', 'base64 -w0 .env',
  'base64 --wrap=0 .env', 'base64 -- .env', 'base64 ordinary .env', 'base64 ./x/../.env', 'base64 credentials.json',
  'base64 -i .env', 'base64 -D -i .env -o out', 'base64 --input .env', 'base64 .env | tr -d "\\n"',
  '/usr/bin/base64 .env', 'env base64 .env',
  'dd if=.env', 'dd if=.env of=/dev/null', 'dd bs=1 if=.env', 'dd of=out if=.env bs=1M count=1',
  'dd if=./x/../.env', 'dd if=credentials.json', 'dd conv=ucase if=.env', 'dd iflag=fullblock if=.env status=none',
  'dd if=ordinary if=.env', 'dd if=.env | wc -c', 'sudo dd if=.env',
];
// Legitimate uses: ordinary and template inputs, options with their normal meaning.
const ordinarySource = [
  'base64 ordinary', 'base64 -d ordinary', 'base64 --decode ordinary', 'base64 -w 0 ordinary', 'base64 -w0 ordinary',
  'base64 --wrap=76 ordinary', 'base64 -- ordinary', 'base64 .env.example', 'base64 -i ordinary', 'base64 -i ordinary -o out',
  'base64 --input ordinary --output out', 'base64 -', 'base64', 'echo hi | base64', 'echo aGk= | base64 -d',
  // An option value is a number or output name, never a file the command reads.
  'base64 -w .env ordinary', 'base64 -o .env ordinary',
  'dd if=ordinary', 'dd if=ordinary of=out bs=1M count=1', 'dd if=.env.example', 'dd if=/dev/zero of=out bs=1 count=1',
  'dd if=ordinary skip=1 status=none', 'dd of=out', 'echo hi | dd of=out', 'dd --version', 'dd --help',
  // `of=` is not a source and only `if=` is: other operands are not filenames.
  'dd if=ordinary of=.env', 'dd if=ordinary bs=.env',
];
// Visible risk the grammar cannot resolve fails closed.
const ambiguous = [
  'base64 *.pem', 'base64 $(echo .env)', 'base64 -i "$(echo .env)"',
  'dd if=.e*', 'dd if=$(echo .env)', 'dd if=`echo .env`',
];
const unsupported = [
  'base64 --bogus ordinary', 'base64 -Z ordinary', 'base64 -w',
  'dd foo=bar if=ordinary', 'dd ordinary', 'dd if', 'dd --bogus if=ordinary', 'dd if=ordinary --version',
];

for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  batchTest(`${hook} blocks base64 and dd reading a Protected Path (#1428)`, () => {
    for (const command of protectedSource) {
      const result = runHookBase64Dd(hook, command);
      assert.strictEqual(result.status, 2, `${command}: ${result.stderr}`);
      assert.match(result.stderr, /protected path/, command);
      assert.doesNotMatch(result.stderr, /synthetic/, command);
    }
  });
  batchTest(`${hook} allows base64 and dd on ordinary, template and non-source operands (#1428)`, () => {
    for (const command of ordinarySource) {
      const result = runHookBase64Dd(hook, command);
      assert.strictEqual(result.status, 0, `${command}: ${result.stderr}`);
    }
  });
  batchTest(`${hook} blocks unresolvable base64 and dd sources with a literal-path rewrite (#1428)`, () => {
    for (const command of ambiguous) {
      const result = runHookBase64Dd(hook, command);
      assert.strictEqual(result.status, 2, `${command}: ${result.stderr}`);
      assert.match(result.stderr, /^\[bash-guard\] blocked: ambiguous read target: /, command);
      assert.match(result.stderr, /explicit literal path/, command);
      assert.doesNotMatch(result.stderr, /git grep/, command);
    }
  });
  batchTest(`${hook} fails closed on base64 and dd syntax it does not model (#1428)`, () => {
    for (const command of unsupported) {
      // (#2783) Unknown syntax is no evidence; it blocks when a word of the text names a protected file.
      const plain = runHookBase64Dd(hook, command);
      assert.strictEqual(plain.status, 0, `${command}: ${plain.stderr}`);
      const result = runHookBase64Dd(hook, `${command}; ls .env`);
      assert.strictEqual(result.status, 2, `${command}: ${result.stderr}`);
      assert.match(result.stderr, /unsupported reader syntax/, command);
    }
  });
}

// --- decision snapshot ---

// The #1243 refactor must not change any allow/block outcome. The snapshot was
// recorded from the pre-refactor guard over every command the credential tests
// send, replayed against fixed clean and dirty fixture trees.

const snapshot = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'credential-decision-snapshot.json'), 'utf8'));

test('credential guard reaches the recorded allow/block outcome for every snapshot case', () => {
  const cases = snapshot.cases.map(({ command, patterns, tree }) => ({ command, patterns, tree }));
  const result = spawnSync('python3', ['-B', path.join(__dirname, '_lib', 'credential_decision_replay.py')], {
    input: JSON.stringify({ cases }),
    env: { ...process.env, PYTHONPATH: path.join(ROOT, 'scripts/hooks/_lib') },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.strictEqual(result.status, 0, result.stderr);
  const outcomes = JSON.parse(result.stdout);
  assert.strictEqual(outcomes.length, snapshot.cases.length);
  const drift = snapshot.cases
    .map((entry, index) => ({ ...entry, actual: outcomes[index] }))
    .filter((entry) => entry.actual !== entry.blocked)
    .map((entry) => `${entry.tree} ${entry.patterns || '[]'} ${JSON.stringify(entry.command)}: expected ${entry.blocked ? 'block' : 'allow'}`);
  assert.deepStrictEqual(drift, []);
  assert.ok(snapshot.cases.some((entry) => entry.blocked) && snapshot.cases.some((entry) => !entry.blocked));
});

run('credential-tokens');
