'use strict';

const { run, assert } = require('./_lib/tinytest');
const { batchTest: test } = require('./_lib/hookreplay');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { runHook: runHookAt, ROOT } = require('./_lib/hookharness');

// --- find ---

// (#1456) A find that selects files by name and hands them to a Reader (`-exec cat {}` or a piped xargs)
// reads every selected path. With a plain -name/-iname conjunction the guard judges the named files; (#1460)
// a find without a name filter, or with predicates the guard does not model (-o, !, -not, parentheses),
// is judged like grep -r: the find roots are scanned and blocked only when a protected path is found or the
// tree cannot be scanned.
// Hook-boundary outcomes use synthetic fixtures; unit rows cover the parser in `credential_find.py`.

const FIXTURE_CWD = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-credential-find-')));
fs.writeFileSync(path.join(FIXTURE_CWD, '.env'), 'synthetic');
fs.writeFileSync(path.join(FIXTURE_CWD, 'ordinary'), 'synthetic');
fs.writeFileSync(path.join(FIXTURE_CWD, 'app.js'), 'synthetic');
fs.writeFileSync(path.join(FIXTURE_CWD, 'notes.md'), 'synthetic');
process.on('exit', () => fs.rmSync(FIXTURE_CWD, { recursive: true, force: true }));
// (#1460) A tree without any protected file: an unfiltered find stays allowed here.
const CLEAN_CWD = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-credential-find-clean-')));
fs.writeFileSync(path.join(CLEAN_CWD, 'app.js'), 'synthetic');
fs.writeFileSync(path.join(CLEAN_CWD, 'notes.md'), 'synthetic');
process.on('exit', () => fs.rmSync(CLEAN_CWD, { recursive: true, force: true }));
// (#1462) A subdirectory without a protected file whose parent holds one: a wrapper that moves the directory up reaches it.
const SUB_CWD = path.join(FIXTURE_CWD, 'clean');
fs.mkdirSync(SUB_CWD);
fs.writeFileSync(path.join(SUB_CWD, 'sample.js'), 'synthetic');
const HOOKS = ['pre-bash-guard.sh', 'pre-bash-dispatch.sh'];
const decide = (hook, command, cwd = FIXTURE_CWD) => runHookAt(hook, { cwd, payload: { tool_input: { command } } });

const blocked = [
  'find . -name .env -exec cat {} \\;',
  'find . -name .env | xargs cat',
  'find . -iname .ENV -exec cat {} +',
  'find . -name .env -execdir head {} \\;',
  'find . -name .env -print0 | xargs -0 cat',
  'find . -name ".env*" -exec cat {} \\;',
  'find . -name "*.js" -name .env -exec cat {} \\;',
  'n=.env; find . -name "$n" -exec cat {} \\;',
  // (#1456 review) wrapped readers, compound words before find or xargs, and `+` that does not end the clause
  'find . -name .env -exec env cat {} \\;', 'find . -name .env -exec nice cat {} \\;', 'find . -name .env -exec timeout 5 cat {} \\;',
  'find . -name .env | xargs env cat', 'find . -name .env -print0 | xargs -0 -n1 timeout 5 cat',
  '{ find . -name .env -exec cat {} \\; ; }', 'if true; then find . -name .env -exec cat {} \\; ; fi',
  '! find . -name .env -exec cat {} \\;', 'find . -name .env | { xargs cat; }', 'f() { find . -name .env -exec cat {} \\; ; }; f',
  'find . -name .env -exec cat + {} \\;',
  // (#1460) no name filter, or predicates the guard does not model: the roots are scanned
  'find . -type f -exec cat {} +', 'find . -type f | xargs cat',
  "find . -name '*.js' -o -name .env -exec cat {} \\;", 'find . ! -name app.js -exec cat {} +',
  // (#1460) xargs interactive options still run the command on the selected words
  'find . -name .env | xargs -o cat', 'find . -name .env | xargs -p cat', 'find . -name .env | xargs -e cat',
  'find . -name .env | xargs -eEOF cat', 'find . -name .env | xargs --open-tty cat', 'echo .env | xargs -o cat',
  // (#1460 review) short-option clusters of known xargs flags
  'find . -name .env | xargs -or cat', 'find . -name .env | xargs -pt cat', 'find . -name .env | xargs -0o cat',
  'find . -name .env -print0 | xargs -0r cat',
];
const ambiguous = [
  'find . -name "$n" -exec cat {} \\;',
  'find . -name "$n" | xargs cat',
  'find . -name "$(date)" -exec cat {} \\;',
];
const allowed = [
  "find . -name '*.js' -exec cat {} \\;",
  "find . -name '*.md' | xargs cat",
  'echo find . -exec cat {} +',
  'find . -name .env',
  'find . -name .env -exec echo {} \\;',
  'find . -name .env | xargs echo',
  "find . -name '*.js' -exec env cat {} \\;", "find . -name '*.js' | xargs env cat", "{ find . -name '*.js' -exec cat {} \\; ; }",
  // (#1460)
  "find . -name '*.md' | xargs -o cat", "find . -name '*.md' | xargs -p cat", 'echo ordinary | xargs -o cat',
  'find . -name notes.md | xargs -or cat',
  'find . -type f', 'find . -type f -exec echo {} \\;',
];
const cleanAllowed = ['find . -type f -exec cat {} +', 'find . -type f | xargs cat'];
const NO_FILTER_HINT = 'narrow the find roots to directories without protected files, or use a plain -name filter (no -o, !, or parentheses) that does not match a protected file';

for (const hook of HOOKS) {
  test(`${hook} blocks find -name selecting a Protected Path for a Reader (#1456)`, () => {
    for (const command of blocked) {
      const result = decide(hook, command);
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)}: ${result.stderr}`);
      assert.match(result.stderr, /\[bash-guard\] blocked:/, JSON.stringify(command));
      assert.ok(!result.stderr.includes('synthetic'), 'no file content in the reason');
    }
  });
  test(`${hook} fails closed on a dynamic find -name filter with a rewrite direction (#1456)`, () => {
    for (const command of ambiguous) {
      const result = decide(hook, command);
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)}: ${result.stderr}`);
      assert.match(result.stderr, /find -name/, JSON.stringify(command));
      assert.match(result.stderr, /explicit literal operand|find -name filter/, `rewrite direction: ${result.stderr}`);
    }
  });
  test(`${hook} gives a stable rewrite hint when an unfiltered find selects a Protected Path (#1460)`, () => {
    for (const command of ['find . -type f -exec cat {} +', 'find . -type f | xargs cat']) {
      const result = decide(hook, command);
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)}: ${result.stderr}`);
      assert.ok(result.stderr.includes(NO_FILTER_HINT), `hint: ${result.stderr}`);
    }
  });
  test(`${hook} allows an unfiltered find whose roots hold no Protected Path (#1460)`, () => {
    for (const command of cleanAllowed) {
      const result = decide(hook, command, CLEAN_CWD);
      assert.strictEqual(result.status, 0, `${JSON.stringify(command)}: ${result.stderr}`);
    }
  });
  test(`${hook} keeps allowing finds that name no Protected Path or hand nothing to a Reader (#1456)`, () => {
    for (const command of allowed) {
      const result = decide(hook, command);
      assert.strictEqual(result.status, 0, `${JSON.stringify(command)}: ${result.stderr}`);
    }
  });
}

// (#1462) A find or xargs behind wrappers (and their option values) is judged like a bare one.
// Each row keeps its matrix ID in the test name. Controls (benign rows) pass before and after the change.
const wrapperBlocked = [
  ['W1', 'busybox find . -exec cat {} +'],
  ['W2', 'busybox find . -name .env -exec cat {} \\;'],
  ['W3', 'nice -n 5 find . -name .env -exec cat {} \\;'],
  ['W4', 'timeout 5 find . -name .env -exec cat {} \\;'],
  ['W5', 'sudo -u root find . -name .env -exec cat {} \\;'],
  ['X1', 'echo .env | nice -n 5 xargs cat'],
  ['X2', 'echo .env | busybox xargs cat'],
  ['time-p', 'time -p find . -name .env -exec cat {} \\;'],
  ['sudo-D', "sudo -D /tmp find . -name '*.js' -exec cat {} \\;"],
  ['xargs-rn1', 'echo .env | xargs -rn1 cat'],
  ['bare-find', 'find . -name .env -exec cat {} \\;'],
];
const wrapperAllowed = [
  ['nice', "nice -n 5 find . -name '*.js' -exec cat {} \\;"],
  ['busybox', "busybox find . -name '*.js' -exec cat {} \\;"],
  ['timeout', "timeout 5 find . -name '*.js' -exec cat {} \\;"],
  ['sudo-u', "sudo -u root find . -name '*.js' -exec cat {} \\;"],
  ['env', "env find . -name '*.js' -exec cat {} \\;"],
  ['xargs-nice', 'echo ordinary | nice -n 5 xargs cat'],
  ['xargs-busybox', 'echo ordinary | busybox xargs cat'],
  ['xargs-rn1', 'echo ordinary | xargs -rn1 cat'],
];
for (const hook of HOOKS) {
  for (const [id, command] of wrapperBlocked) {
    test(`${hook} blocks wrapped find/xargs ${id} (#1462): ${command}`, () => {
      const result = decide(hook, command);
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)}: ${result.stderr}`);
      assert.match(result.stderr, /\[bash-guard\] blocked:/);
    });
  }
  for (const [id, command] of wrapperAllowed) {
    test(`${hook} allows benign wrapped find/xargs ${id} (#1462): ${command}`, () => {
      const result = decide(hook, command);
      assert.strictEqual(result.status, 0, `${JSON.stringify(command)}: ${result.stderr}`);
    });
  }
  test(`${hook} allows W1 in a tree without a protected file (#1462)`, () => {
    const result = decide(hook, 'busybox find . -exec cat {} +', CLEAN_CWD);
    assert.strictEqual(result.status, 0, result.stderr);
  });
}

// (#1462 review) env -S runs its string as the command; options that move the directory or root stay blocked.
const envSplitBlocked = [
  ['R-env-S-1', 'env -S find . -name .env -exec cat {} +'],
  ['R-env-S-2', 'env -S find . -exec cat {} +'],
  ['R-env-S-3', 'env --split-string find . -name .env -exec cat {} +'],
  ['R-env-S-4', 'echo .env | env -S xargs cat'],
  ['R-env-S-5', 'env -S find . -name .env | xargs cat'],
  ['R-env-S-6', "env -S 'find . -name .env -exec cat {} +'"],
  ['R-env-S-7', "echo .env | env --split-string 'xargs cat'"],
];
const relocBlocked = [
  ['R-reloc-1', 'env --c=.. find . -exec cat {} +'],
  ['R-reloc-2', 'env --chd=.. find . -exec cat {} +'],
  ['R-reloc-3', 'env --c=.. find . | xargs cat'],
  ['R-reloc-4', 'sudo --chroot=.. find . -exec cat {} +'],
  ['R-reloc-5', 'sudo -R.. find . -exec cat {} +'],
  ['R-reloc-6', 'sudo --chd=.. find . -exec cat {} +'],
  ['R-reloc-7', 'sudo --lo find . -exec cat {} +'],
  ['R-reloc-8', 'doas sudo --chroot=.. find . -exec cat {} +'],
  ['R-reloc-9', 'sudo -i find . -exec cat {} +'],
  ['R-reloc-10', 'env -C .. find . -exec cat {} +'],
];
const relocAllowed = [
  ['A-reloc-1', 'nice --adjustment 5 find . -exec cat {} +'],
  ['A-reloc-2', 'timeout -s KILL 5 find . -exec cat {} +'],
  ['A-reloc-3', 'timeout --signal KILL 5 find . -exec cat {} +'],
  ['A-reloc-4', 'timeout --foreground 5 find . -exec cat {} +'],
  ['A-reloc-5', 'sudo --user root find . -exec cat {} +'],
  ['A-reloc-6', 'sudo -n -E find . -exec cat {} +'],
  ['A-reloc-7', 'env -i find . -exec cat {} +'],
  ['A-reloc-8', 'env -u NAME FOO=1 find . -exec cat {} +'],
  ['A-reloc-9', 'stdbuf -oL find . -exec cat {} +'],
  ['A-reloc-10', 'ionice -c 3 find . -exec cat {} +'],
  ['A-reloc-11', 'time -p find . -exec cat {} +'],
  ['A-reloc-12', 'nohup find . -exec cat {} +'],
  ['A-reloc-13', 'doas -u root find . -exec cat {} +'],
];
for (const hook of HOOKS) {
  for (const [id, command] of envSplitBlocked) {
    test(`${hook} blocks ${id} (#1462): ${command}`, () => {
      const result = decide(hook, command);
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)}: ${result.stderr}`);
      assert.match(result.stderr, /\[bash-guard\] blocked:/);
    });
  }
  for (const [id, command] of relocBlocked) {
    test(`${hook} blocks ${id} from a clean subdirectory (#1462): ${command}`, () => {
      const result = decide(hook, command, SUB_CWD);
      assert.strictEqual(result.status, 2, `${JSON.stringify(command)}: ${result.stderr}`);
      assert.match(result.stderr, /\[bash-guard\] blocked:/);
    });
  }
  for (const [id, command] of relocAllowed) {
    test(`${hook} allows ${id} from a clean subdirectory (#1462): ${command}`, () => {
      const result = decide(hook, command, SUB_CWD);
      assert.strictEqual(result.status, 0, `${JSON.stringify(command)}: ${result.stderr}`);
    });
  }
}

// (#1468) env split-string clusters, wrapper value clusters, text producers behind wrappers and xargs option clusters.
// Each block lists commands judged from one cwd; blocked rows exit 2 with a blocked reason, allowed rows exit 0.
const envSplit1468Blocked = [
  'env --split-string=cat .env', 'env --split-str=cat .env', "env --split-str='cat .env'", "env --s='cat .env'",
  'env -Scat .env', "env -iS 'cat .env'", "env -vS 'cat .env'", 'env -iScat .env', "env -iS 'cat\\_.env'",
  "echo .env | env -iS 'xargs cat'", 'env -S "$X" .env',
  "find . -name .env | env -uFOOa -S 'xargs cat'", "find . -name .env | env -iuFOO -S 'xargs cat'", "env -uFOOa -S 'cat .env'",
];
// (#2783) A split string known only at run time is no evidence.
const envSplit1468Allowed = ['env -S "$X"', 'env -iS "cat $X"',"env -S 'cat ordinary'", "env -iS 'cat ordinary'", 'env --split-string=cat ordinary', 'env ls -S', `X='cat ordinary'; env -S "$X"`, "env -uFOOa -S 'cat ordinary'"];
const wrapperValue1468Blocked = [
  'sudo -nu root find . -name .env -exec cat {} \\;', 'sudo -Eu root find . -name .env -exec cat {} \\;', "sudo -nu root bash -c 'cat .env'",
  'stdbuf --output L find . -name .env -exec cat {} \\;', "stdbuf --output L bash -c 'cat .env'",
  'ionice --class 3 find . -name .env -exec cat {} \\;', 'exec -a x find . -name .env -exec cat {} \\;',
  'doas -a x find . -name .env -exec cat {} \\;', 'nsenter -t 1 find . -name .env -exec cat {} \\;',
  'unshare -r find . -name .env -exec cat {} \\;', 'find . -name .env | sudo -nu root xargs cat',
  'find . -name .env | stdbuf --output L xargs cat', 'find . -name .env | ionice --class 3 xargs cat',
];
const wrapperValue1468SubBlocked = ['sudo -nu root -D .. find . -exec cat {} +', 'nsenter -t 1 find . -exec cat {} +', 'unshare -w .. find . -exec cat {} +'];
const wrapperValue1468SubAllowed = [
  'sudo -nu root find . -exec cat {} +', 'sudo -Eu root find . -exec cat {} +', 'stdbuf --output L find . -exec cat {} +', 'ionice --class 3 find . -exec cat {} +',
];
const producer1468Blocked = [
  'nice echo .env | xargs cat', 'env echo .env | xargs cat', 'command echo .env | xargs cat',
  "sudo -u root printf '%s\\n' .env | xargs cat", 'env -C .. echo .env | xargs cat',
];
const producer1468Allowed = ['nice echo ordinary | xargs cat', 'env -C .. echo ordinary | xargs cat'];
const xargsCluster1468Blocked = [
  'find . -name .env | xargs -rn1 cat', 'find . -name .env -print0 | xargs -0n1 cat', 'find . -name .env | xargs --max-args 1 cat',
  'echo .env | xargs -rn1 cat', 'echo .env | xargs -rn 1 cat', "xargs -rn1 cat <<'EOF'\n.env\nEOF",
  "xargs -on1 echo <<'EOF'\nordinary\nEOF", "xargs -pn1 echo <<'EOF'\nordinary\nEOF",
  'echo .env | xargs -rI{} cat {}', "printf '%s\\n' * | xargs -rn1 cat", "xargs -rn1 sh -c 'cat .env'",
];
const xargsCluster1468Allowed = [
  "xargs -rn1 echo <<'EOF'\nordinary\nEOF", "xargs -0n1 echo <<'EOF'\nordinary\nEOF",
  'echo ordinary | xargs -rn1 cat', "find . -name '*.js' | xargs -rn1 cat", "find . -name '*.js' | xargs --max-args 1 cat",
];
const rows1468 = [
  ['blocked', 'env split', FIXTURE_CWD, envSplit1468Blocked], ['allowed', 'env split', FIXTURE_CWD, envSplit1468Allowed],
  ['blocked', 'wrapper value cluster', FIXTURE_CWD, wrapperValue1468Blocked],
  ['blocked', 'wrapper value cluster from a subdirectory', SUB_CWD, wrapperValue1468SubBlocked],
  ['allowed', 'wrapper value cluster from a subdirectory', SUB_CWD, wrapperValue1468SubAllowed],
  ['blocked', 'wrapped text producer', FIXTURE_CWD, producer1468Blocked], ['allowed', 'wrapped text producer', FIXTURE_CWD, producer1468Allowed],
  ['blocked', 'xargs option cluster', FIXTURE_CWD, xargsCluster1468Blocked], ['allowed', 'xargs option cluster', FIXTURE_CWD, xargsCluster1468Allowed],
];
for (const hook of HOOKS) {
  for (const [kind, label, cwd, commands] of rows1468) {
    test(`${hook} ${kind === 'blocked' ? 'blocks' : 'allows'} ${label} (#1468)`, () => {
      for (const command of commands) {
        const result = decide(hook, command, cwd);
        assert.strictEqual(result.status, kind === 'blocked' ? 2 : 0, `${JSON.stringify(command)}: ${result.stderr}`);
        if (kind === 'blocked') assert.match(result.stderr, /\[bash-guard\] blocked:/, JSON.stringify(command));
      }
    });
  }
  test(`${hook} reports an ambiguous env split string for a dynamic source (#1468)`, () => {
    const result = decide(hook, 'env -S "$X" .env');
    assert.strictEqual(result.status, 2, result.stderr);
    assert.match(result.stderr, /ambiguous read target: env split string/);
  });
}

for (const hook of HOOKS) {
  test(`${hook} names the recursive scan in the W1 reason and the protected path in the X1 reason (#1462)`, () => {
    const w1 = decide(hook, 'busybox find . -exec cat {} +');
    assert.strictEqual(w1.status, 2, w1.stderr);
    assert.match(w1.stderr, /blocked: recursive read without credential exclusions: patterns '\.env'; paths /);
    assert.ok(!w1.stderr.includes('synthetic'), 'no file content in the reason');
    const x1 = decide(hook, 'echo .env | nice -n 5 xargs cat');
    assert.strictEqual(x1.status, 2, x1.stderr);
    assert.match(x1.stderr, /blocked: protected path; use controlled extraction/);
  });
}

// Unit seam: the parser reports roots, name filters, exec clauses and unmodelled predicates.
const LIB = path.join(ROOT, 'scripts/hooks/_lib');
const PROBE = String.raw`
import json, sys
from credential_shell import lex
from credential_find import find_spec

out = []
for command in json.load(sys.stdin):
    words = [t for t in lex(command).tokens if not t.operator]
    spec = find_spec(words, 0)
    out.append(None if spec is None else {
        'roots': [t.value for t in spec.roots],
        'filters': [[w.value, folded] for w, folded in spec.filters],
        'clauses': [[t.value for t in c] for c in spec.clauses],
        'follow': spec.follow,
        'unmodelled': spec.unmodelled,
    })
json.dump(out, sys.stdout)
`;
function parse(commands) {
  const result = spawnSync('python3', ['-B', '-c', PROBE], {
    input: JSON.stringify(commands), env: { ...process.env, PYTHONPATH: LIB }, encoding: 'utf8',
  });
  assert.strictEqual(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('find_spec reads roots, name filters, exec clauses and follow options (#1456)', () => {
  const [plain, multi, follow, notFind] = parse([
    'find . -name .env -exec cat {} ;',
    'find a b -iname X -type f -name Y -execdir head {} +',
    'find -L src -follow -name z',
    'cat find',
  ]);
  assert.deepStrictEqual(plain, { roots: ['.'], filters: [['.env', false]], clauses: [['cat', '{}']], follow: false, unmodelled: false });
  assert.deepStrictEqual(multi, {
    roots: ['a', 'b'], filters: [['X', true], ['Y', false]], clauses: [['head', '{}']], follow: false, unmodelled: false,
  });
  assert.deepStrictEqual(follow, { roots: ['src'], filters: [['z', false]], clauses: [], follow: true, unmodelled: false });
  assert.strictEqual(notFind, null);
});

test('find_spec ends an exec clause at + only when it follows {} (#1456)', () => {
  const [plus, literal] = parse(['find . -name .env -exec cat {} +', 'find . -name .env -exec cat + {} ;']);
  assert.deepStrictEqual(plus.clauses, [['cat', '{}']]);
  assert.deepStrictEqual(literal.clauses, [['cat', '+', '{}']]);
});

test('find_spec marks predicates it does not model (#1456)', () => {
  const rows = parse([
    'find . -name a -o -name b', 'find . ! -name a', 'find . -not -name a', 'find . -name a -printf x',
  ]);
  for (const row of rows) assert.strictEqual(row.unmodelled, true, JSON.stringify(row));
});

// --- tar cp ---

// #1429: tar and cp are Readers with their own source grammar (spec #1422, REQ-6, REQ-9).
// Source versus destination roles come from each command's own options; no generic argv parser.
// Every block has a legitimate-use allow beside it, every allow a dangerous counterpart.

const TAR_CP_FIXTURE_CWD = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-credential-tarcp-')));
for (const name of ['.env', '.env.example', 'ordinary', 'ordinary2']) fs.writeFileSync(path.join(TAR_CP_FIXTURE_CWD, name), 'synthetic');
process.on('exit', () => fs.rmSync(TAR_CP_FIXTURE_CWD, { recursive: true, force: true }));
const runHook = (hook, command) => runHookAt(hook, { cwd: TAR_CP_FIXTURE_CWD, payload: { tool_input: { command } } });

// tar: sources in create/append/update, the archive in extract/list/diff.
const protectedTar = [
  'tar cf out.tar .env', 'tar -cf out.tar .env', 'tar czf - .env', 'tar --create --file=out.tar .env',
  'tar -cvf out.tar ordinary .env', 'tar cf out.tar -- .env', 'tar -rf out.tar .env', 'tar uf out.tar .env',
  'tar -C . -cf out.tar .env', 'tar -C sub -cf out.tar credentials.json', 'tar cf out.tar ./x/../.env',
  'tar -cf out.tar -C sub credentials.json', 'tar cf - .env | gzip',
  'tar xf .env', 'tar -xf .env', 'tar tf .env', 'tar -tvf .env', 'tar --extract --file .env', 'tar -xzf .env -C out',
  'tar --list --file=.env', 'tar -xf credentials.json', 'tar -df .env', 'tar -d -f ordinary .env',
  'tar -xf ordinary -T .env', 'tar -xf ordinary --exclude-from=.env', 'tar cf out.tar --exclude-from .env ordinary',
  'tar Af ordinary .env',
  'sudo tar cf out .env', 'env tar cf out .env', 'FOO=1 tar cf out .env', '/bin/tar cf out .env',
];
const ordinaryTar = [
  'tar cf out.tar ordinary', 'tar czf out.tgz ordinary .env.example', 'tar -cvf out.tar ordinary ordinary2',
  'tar xf ordinary', 'tar -tf ordinary', 'tar tvf ordinary', 'tar --list --file=ordinary', 'tar -xzf ordinary --strip-components=1',
  'tar -xf ordinary --transform s/a/b/', 'tar xf -', 'echo hi | tar xf -', 'tar cf - ordinary | tar xf - -C out',
  'tar --version', 'tar --help', 'tar -cf out.tar',
  // `.env` as extract member name, extract directory or output archive is not a read of that file.
  'tar xf ordinary .env', 'tar -xf ordinary -C .env', 'tar cf .env ordinary', 'tar -cf .env ordinary',
  'tar -tf ordinary .env', 'tar cf out.tar --no-recursion ordinary',
  'tar cf out.tar --exclude=.env ordinary',
  'cd out && tar xf ordinary',
  'sudo tar xf ordinary', 'FOO=1 tar tf ordinary',
  // Words that merely name the program are not an invocation.
  'which tar', 'apt install tar gzip', 'ls tar cp', 'man tar', 'echo tar cf x .env',
];
// cp: every operand but the last (or all of them with -t) is a source; the last is the destination.
const protectedCp = [
  'cp .env out', 'cp .env /tmp/o', 'cp -a .env out', 'cp -p .env out', 'cp -f ordinary .env out',
  'cp -t out .env', 'cp --target-directory=out .env', 'cp --target-directory out .env', 'cp -T .env out', 'cp -- .env out',
  'cp ./x/../.env out', 'cp -v -- ./.env out', 'cp credentials.json out', 'cp -l .env out', 'cp --parents .env out',
  'cp -S .bak .env out', 'cp --backup=numbered .env out', 'cp -t out -- .env', 'cp -tout .env', 'cp ordinary .env out',
  'cp .env.example .env out', 'cp -u -- ordinary credentials.json out',
  'sudo cp .env out', 'env cp .env out', 'FOO=1 cp .env out', '/bin/cp .env out', 'cp .env out | cat',
];
const ordinaryCp = [
  'cp ordinary out', 'cp .env.example out', 'cp ordinary ordinary2 out', 'cp -a ordinary out', 'cp -p ordinary out',
  'cp -r ordinary out', 'cp -R ordinary out', 'cp -rf ordinary out', 'cp -- ordinary out', 'cp --version', 'cp --help', 'cp',
  'cp -S .env ordinary out', 'cp -t out -S .env ordinary', 'cp --backup=numbered ordinary out', 'cp -v ordinary out',
  // `.env` as destination is not a read; no write policy is added here.
  'cp ordinary .env', 'cp -f ordinary .env', 'cp -t .env ordinary', 'cp --target-directory=.env ordinary',
  'cp ordinary "$(mktemp -d)"', 'FOO=1 cp ordinary out', 'sudo cp ordinary out',
  'cp -T ordinary .env', 'cp ordinary ordinary2 .env', 'cp -- ordinary .env',
];
// Directory sources are scanned like any other recursive read.
const recursive = [
  'tar cf out.tar .', 'tar czf out.tgz .', 'tar -C . -cf out.tar .', 'tar cf out.tar --exclude=ordinary .', 'cp -r . out', 'cp -R . out', 'cp -a . out',
  'cp -t out -r .', 'tar -df ordinary .', 'tar cf out.tar --exclude-from=ordinary .',
];
const allDefaultsExcluded = ['.env', '.env.*', 'my.cnf', 'debian.cnf', '*.pem', 'id_rsa*', 'credentials*']
  .map((p) => `--exclude='${p}'`).join(' ');
const excludedRecursive = [`tar cf out.tar ${allDefaultsExcluded} .`, 'tar cf out.tar --exclude=.env .', 'tar cf out.tar --no-recursion .', 'cp . out'];
// Visible risk the grammar cannot resolve fails closed.
const ambiguousTarCp = [
  'tar cf out.tar *.pem', 'tar cf out.tar $(echo .env)', 'tar xf *.pem', 'tar xf $(echo .env)',
  'cp *.pem out', 'cp $(echo .env) out', 'cp -t out *.pem', 'cp `echo .env` out',
];
const unsupported = [
  'cp -r --bogus ordinary out', 'cp -Qa ordinary out', 'cp --bogus .env out',
  'tar --bogus ordinary', 'tar -Z ordinary', 'tar cf', 'tar ordinary', 'tar cxf out ordinary',
  'tar cf out -T list ordinary', 'tar cf out --files-from list', 'tar -I cat -cf out ordinary', 'tar cf out --to-command=cat ordinary',
  'tar cf out --checkpoint-action=exec=cat ordinary',
];

for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
  const expectBlock = (list, pattern, extra) => {
    for (const command of list) {
      const result = runHook(hook, command);
      assert.strictEqual(result.status, 2, `${command}: ${result.stderr}`);
      assert.match(result.stderr, pattern, command);
      assert.doesNotMatch(result.stderr, /synthetic/, command);
      if (extra) extra(result, command);
    }
  };
  const expectAllow = (list) => {
    for (const command of list) {
      const result = runHook(hook, command);
      assert.strictEqual(result.status, 0, `${command}: ${result.stderr}`);
    }
  };
  test(`${hook} blocks tar reading a Protected Path as archive or source (#1429)`, () => expectBlock(protectedTar, /protected path/));
  test(`${hook} allows tar on ordinary inputs and Protected Path names that are not read (#1429)`, () => expectAllow(ordinaryTar));
  test(`${hook} blocks cp reading a Protected Path as a source (#1429)`, () => expectBlock(protectedCp, /protected path/));
  test(`${hook} allows cp on ordinary sources and a Protected Path destination (#1429)`, () => expectAllow(ordinaryCp));
  test(`${hook} scans directory sources of tar and cp (#1429)`, () => {
    expectBlock(recursive, /recursive read without credential exclusions/);
    expectAllow(excludedRecursive);
  });
  test(`${hook} blocks unresolvable tar and cp sources with a literal-path rewrite (#1429)`, () => {
    expectBlock(ambiguousTarCp, /^\[bash-guard\] blocked: ambiguous read target: /, (result, command) => {
      assert.match(result.stderr, /explicit literal path/, command);
      assert.doesNotMatch(result.stderr, /git grep/, command);
    });
  });
  test(`${hook} fails closed on tar and recursive cp syntax it does not model (#1429)`, () => {
    expectBlock(unsupported, /unsupported reader syntax/);
    // (#2783) A cp that does not recurse and names no protected file has no evidence.
    expectAllow(['cp --bogus ordinary out', 'cp -Q ordinary out', 'cp -t', 'cp --target-directory']);
  });
}

run('credential-find');
