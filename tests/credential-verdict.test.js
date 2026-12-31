'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { ROOT } = require('./_lib/hookharness');

// --- verdict ---

// In-process seam for the #1243 decision model: Reader adapters produce Read
// Plans, and the policy returns one Credential Verdict. One Python process runs
// each table; hook-boundary behavior stays in
// credential-read-policy-readers-and-roots.test.js and
// credential-read-policy-shell-expansions.test.js.

function python(source) {
  const result = spawnSync('python3', ['-B', '-c', source], {
    env: { ...process.env, PYTHONPATH: path.join(ROOT, 'scripts/hooks/_lib') }, encoding: 'utf8',
  });
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
}

test('Reader adapters describe invocations as Read Plans without judging them', () => {
  python(String.raw`
from credential_options import ADAPTERS, READERS, ReadPlan, UnsupportedSyntax
from credential_shell import tokenize

def plan(reader, args):
    return ADAPTERS[reader].plan(tokenize(args))

def values(tokens):
    return tuple(t.value for t in tokens)

cases = [
    # reader, args, targets, auxiliary inputs, recursive, follow, exclusions, proof valid
    ('grep', '-r -f patterns.txt src', ('src',), ('patterns.txt',), True, False, (), True),
    ('grep', '-R needle .', ('.',), (), True, True, (), True),
    ('grep', '-r --exclude=.env needle .', ('.',), (), True, False, ('.env',), True),
    ('grep', '-r --include=*.js needle .', ('.',), (), True, False, (), False),
    ('rg', 'needle', (), (), True, False, (), True),
    ('rg', "--glob '!*.pem' needle .", ('.',), (), True, False, ('*.pem',), True),
    ('rg', '-g foo needle .', ('.',), (), True, False, (), False),
    ('rg', '--ignore-file list needle .', ('.',), ('list',), True, False, (), False),
    ('sed', '-f.env ordinary', ('ordinary',), ('.env',), False, False, (), True),
    ('head', '-15 ordinary', ('ordinary',), (), False, False, (), True),
    ('awk', "-F, '{print}' a b", ('a', 'b'), (), False, False, (), True),
    ('cat', '-n a -- -b', ('a', '-b'), (), False, False, (), True),
]
for reader, args, targets, aux, recursive, follow, exclusions, valid in cases:
    result = plan(reader, args)
    assert isinstance(result, ReadPlan), (reader, args, result)
    assert result.reader == reader
    assert values(result.targets) == targets, (args, result.targets)
    assert tuple(a.value for a in result.auxiliary_inputs) == aux, (args, result.auxiliary_inputs)
    assert (result.recursive, result.follow) == (recursive, follow), (args, result)
    assert result.exclusions == exclusions, (args, result.exclusions)
    assert result.exclusion_proof_valid is valid, (args, result)

for reader, args, option in [
    ('cat', '-Z ordinary', "'-Z'"), ('grep', '-Z needle ordinary', "'-Z'"),
    ('grep', '--mystery=.env needle ordinary', "'--mystery'"), ('grep', '--ex=.env needle ordinary', "'--ex'"),
    ('rg', '--pre tool needle ordinary', "'--pre'"), ('rg', '-L needle .', "'-L'"), ('sed', '-e', "'-e'"),
]:
    result = plan(reader, args)
    assert isinstance(result, UnsupportedSyntax), (reader, args, result)
    assert option in result.detail, (args, result.detail)
    assert '.env' not in result.detail, result.detail

assert set(ADAPTERS) == set(READERS) == {'cat', 'less', 'head', 'tail', 'sed', 'awk', 'grep', 'rg', 'base64', 'dd', 'tar', 'cp'}
assert ADAPTERS['rg'].exclusion_syntax == '--glob "!pattern"'
assert ADAPTERS['grep'].exclusion_syntax == '--exclude="pattern"'
assert all(ADAPTERS[r].exclusion_syntax is None for r in READERS if r not in ('rg', 'grep', 'tar'))
`);
});

test('policy returns one Verdict kind per command', () => {
  python(String.raw`
import os, tempfile
from credential_policy import analyze
import credential_verdict as v

KINDS = {v.ALLOW, v.PROTECTED, v.UNSUPPORTED, v.AMBIGUOUS_TARGET, v.RECURSIVE_UNPROVEN, v.INSPECTION_FAILURE}
with tempfile.TemporaryDirectory() as base:
    base = os.path.realpath(base)
    clean, dirty = os.path.join(base, 'clean'), os.path.join(base, 'dirty')
    for root in (clean, dirty):
        os.mkdir(root)
        open(os.path.join(root, 'ordinary'), 'w').close()
    open(os.path.join(dirty, '.env'), 'w').close()
    cases = [
        ('cat ordinary', clean, v.ALLOW),
        ('cat .env', clean, v.PROTECTED),
        ('cat *.pem', clean, v.AMBIGUOUS_TARGET),
        ('cat < *.txt', clean, v.ALLOW),
        ('cat < .env', clean, v.PROTECTED),
        ('grep -f .env needle ordinary', clean, v.PROTECTED),
        ('grep -f "$X" needle ordinary', clean, v.ALLOW),
        ('grep -f *.txt needle ordinary', clean, v.ALLOW),
        ('grep -f missing needle ordinary', clean, v.ALLOW),
        ('rg --ignore-file "$VAR" foo ordinary', clean, v.ALLOW),
        ('ssh example cat "$FILE"', clean, v.ALLOW),
        ('ssh example cat .env', clean, v.PROTECTED),
        ('ssh example "rg foo ."', clean, v.RECURSIVE_UNPROVEN),
        ('grep -Z needle ordinary', clean, v.ALLOW),
        ('cat ordinary; grep -Z x ordinary; cat .env', clean, v.PROTECTED),
        ('echo "$(cat *.pem)"', clean, v.AMBIGUOUS_TARGET),
        ('rg foo .', clean, v.ALLOW),
        ('rg foo .', dirty, v.RECURSIVE_UNPROVEN),
        ('env rg foo .', clean, v.RECURSIVE_UNPROVEN),
        ("rg --glob '!*' foo .", dirty, v.ALLOW),
        ("cat <<'EOF' |\ncat .env\nEOF\nbash\n", clean, v.UNSUPPORTED),
        ('echo "$(cat .env"', clean, v.UNSUPPORTED),
        ("cat 'unterminated", clean, v.ALLOW),
    ]
    for command, cwd, kind in cases:
        os.chdir(cwd)
        result = analyze(command, [], cwd)
        assert isinstance(result, v.Verdict), (command, result)
        assert result.kind in KINDS
        assert result.kind == kind, (command, result)
        assert result.allowed is (kind == v.ALLOW), (command, result)
    os.chdir(dirty)
    scanned = analyze('rg foo .', [], dirty)
    assert "'.env'" in scanned.detail, scanned
    assert scanned.message().startswith('recursive read without credential exclusions: '), scanned.message()
    heredoc = analyze("cat <<'EOF' |\ncat .env\nEOF\nbash\n", [], clean)
    assert heredoc.detail == 'shell syntax: ambiguous heredoc pipeline', heredoc
`);
});

test('a verdict blocks only on evidence of a protected file (#2783)', () => {
  python(String.raw`
import os, subprocess, tempfile
from credential_policy import analyze
import credential_policy, credential_scan
import credential_verdict as v

credential_policy.MAX_SECONDS = credential_scan.MAX_SECONDS = 60.0
tick = chr(96)
with tempfile.TemporaryDirectory() as root:
    root = os.path.realpath(root)
    for name in ('ordinary', '.env', 'src/a.js', 'certs/site.crt', 'certs/site.pem'):
        os.makedirs(os.path.dirname(os.path.join(root, name)), exist_ok=True)
        open(os.path.join(root, name), 'w').close()
    git = ['git', '-c', 'user.name=t', '-c', 'user.email=t@e']
    for args in (['init', '-q'], ['add', '-A'], ['commit', '-qm', 'init']):
        subprocess.run([*git, *args], cwd=root, check=True)
    os.chdir(root)
    blob = subprocess.run(['git', 'rev-parse', 'HEAD:ordinary'], cwd=root, check=True, capture_output=True, text=True).stdout.strip()
    allowed = [
        # An ambiguous target.
        "sh -c 'c=$(printf x | grep -o x | head -1); echo $c'",
        'cat "$f"', 'cat $(ls)', 'cat src/*.zz', 'cat src/*.js "$f"', 'cat < "$d"/*.txt', 'grep -f "$X" needle ordinary', 'source $(ls)/x',
        'ssh example cat "$FILE"', 'cat ordinary > "$d"/*.txt', 'cat "$f"; ls .env.example', 'cd src && cat *.js', 'env -S "$X"',
        # An unsupported option or syntax.
        'grep -Z needle ordinary', 'grep -f missing needle ordinary', 'dd ordinary', 'git diff --frobnicate', 'git -c a.b=c log -p', "cat 'unterminated",
        'echo "$(true"',
        # A git listing that cannot run or complete.
        'cd src && git diff', 'git -C "$D" diff', 'env git log -p', 'git show nosuchrev', 'git show ' + blob, 'git grep -n x "$rev" -- src',
        "git grep -n x -- 'src/*.js'", "git log -p -- ':(glob)src/**'",
    ]
    blocked = [
        # A protected file that a glob or a listing finds.
        ('cat certs/*', v.AMBIGUOUS_TARGET), ('cat ' + root + '/certs/s*', v.AMBIGUOUS_TARGET), ('cat < certs/*', v.AMBIGUOUS_TARGET),
        ('cat */site.p*', v.AMBIGUOUS_TARGET), ('env cat certs/*', v.AMBIGUOUS_TARGET), ('BASH_ENV=certs/* bash x.sh', v.AMBIGUOUS_TARGET),
        ('grep -f certs/* needle ordinary', v.AMBIGUOUS_TARGET), ('echo certs/* | xargs cat', v.AMBIGUOUS_TARGET),
        ('git grep -n x', v.RECURSIVE_UNPROVEN), ("git grep -n x -- 'certs/*'", v.RECURSIVE_UNPROVEN),
        ("git log -p -- ':(glob)certs/**'", v.RECURSIVE_UNPROVEN), ('git show ' + blob + ' HEAD', v.RECURSIVE_UNPROVEN),
        # A recursive read on disk without proof.
        ('grep -rn x "$D"', v.RECURSIVE_UNPROVEN), ('grep -rn x $(ls)', v.AMBIGUOUS_TARGET), ('grep -rn x "$D"/src', v.RECURSIVE_UNPROVEN), ('rg x "$D"/src', v.RECURSIVE_UNPROVEN),
        ('tar cf out "$D"/src', v.RECURSIVE_UNPROVEN), ('cp -r "$D"/src out', v.RECURSIVE_UNPROVEN), ('cp -r $(ls) out', v.AMBIGUOUS_TARGET),
        ('cd src && grep -rn x .', v.RECURSIVE_UNPROVEN), ('env rg x src', v.RECURSIVE_UNPROVEN),
        ('grep -rn --mystery x src', v.UNSUPPORTED), ('rg --mystery x src', v.UNSUPPORTED), ('tar --mystery cf o src', v.UNSUPPORTED),
        ('cp -a --mystery src out', v.UNSUPPORTED), ('git grep --no-index --mystery x src', v.UNSUPPORTED),
        ('find "$D" -name "*.js" -exec cat {} +', v.RECURSIVE_UNPROVEN), ('find . -name "$n" | xargs cat', v.AMBIGUOUS_TARGET),
        # The analysis goes on after a verdict without evidence.
        ('cat "$f"; cat .env', v.PROTECTED), ('cat "$f" .env', v.PROTECTED), ('grep -f "$f" .env', v.PROTECTED), ('cat "$f" certs/*', v.AMBIGUOUS_TARGET),
        ('cat $(ls); cat .env', v.PROTECTED), ("sh -c 'cat \"$f\"'; cat .env", v.PROTECTED), ("sh -c 'cat \"$f\"; cat .env'", v.PROTECTED),
        ('echo "$(cat "$f")"; rg x .', v.RECURSIVE_UNPROVEN), ('git show "$r"; git grep -n x', v.RECURSIVE_UNPROVEN),
        ('git --frobnicate log; cat .env', v.PROTECTED), ('cat "$f" > .env', v.PROTECTED), ('ssh -F "$f" host cat .env', v.PROTECTED),
        ('for f in ordinary "$x" .env; do cat "$f"; done', v.PROTECTED),
        # A word of the text names a protected file.
        ('cat $(ls); ls .env', v.AMBIGUOUS_TARGET), ('git -C "$D" diff; ls config/.env.local', v.RECURSIVE_UNPROVEN),
        ("sh -c 'cat $(ls); ls \".env\"'", v.AMBIGUOUS_TARGET),('cat *.pem', v.AMBIGUOUS_TARGET), ('cat $x.env', v.AMBIGUOUS_TARGET),
        ('grep -Z needle ordinary; ls secret.conf', v.UNSUPPORTED),
        # A word that names a protected file but for the wildcards at its ends, in an unknown directory.
        ('cd src && grep -n KEY ../.env*', v.AMBIGUOUS_TARGET), ('cat "$d"/.env*', v.AMBIGUOUS_TARGET), ('cd "$d" && head -n 20 .env?', v.AMBIGUOUS_TARGET),
        ('cd src && cat *.env', v.AMBIGUOUS_TARGET), ('cd src && cat secret.conf*', v.AMBIGUOUS_TARGET),
        # Text that the lexer refuses.
        ('echo "$(cat .env"', v.UNSUPPORTED), ('echo "$(rg x"', v.UNSUPPORTED), ('echo "$(grep -rn x src"', v.UNSUPPORTED),
        ('echo "$(tar cf o src"', v.UNSUPPORTED), ('echo ' + tick + 'cp -r a b', v.UNSUPPORTED), ('echo "$(find . | xargs cat"', v.UNSUPPORTED),
    ]
    failures = []
    for command, kind in [(command, v.ALLOW) for command in allowed] + blocked:
        result = analyze(command, ['secret.conf'], root)
        if result.kind != kind:
            failures.append('%s: %s, expected %s' % (command, result.message(), kind))
    assert not failures, '\n'.join(failures)
    # The listing stops at its time limit: no evidence, and a recursive read on disk stays blocked.
    credential_policy.MAX_SECONDS = credential_scan.MAX_SECONDS = 0.0
    assert analyze('git grep -n x', [], root).allowed
    assert analyze('grep -rn x src', [], root).kind == v.RECURSIVE_UNPROVEN
`);
});

test('Verdict messages keep reason strings and name only the Reader\'s syntax', () => {
  python(String.raw`
import os, tempfile
from credential_policy import analyze
import credential_verdict as v

assert v.REASONS == {
    v.PROTECTED: 'protected path', v.UNSUPPORTED: 'unsupported reader syntax',
    v.AMBIGUOUS_TARGET: 'ambiguous read target',
    v.RECURSIVE_UNPROVEN: 'recursive read without credential exclusions',
    v.INSPECTION_FAILURE: 'credential inspection failure',
}
assert v.protected().message() == 'protected path; use controlled extraction or provide non-secret information.'
with tempfile.TemporaryDirectory() as root:
    open(os.path.join(root, '.env'), 'w').close()
    os.chdir(root)
    for command, present, absent in [
        ('rg needle .', '--glob', '--exclude'), ('grep -r needle .', '--exclude', '--glob'),
        ('rg -Z needle .', '--glob', '--exclude'), ('grep -rZ needle .', '--exclude', '--glob'),
    ]:
        hint = analyze(command, [], root).hint
        assert present in hint and absent not in hint, (command, hint)
        assert 'custom' in hint and 'if available' not in hint, (command, hint)
    # A verdict without evidence blocks here because the text also names .env (#2783).
    hint = analyze('cat -Z ordinary; ls .env', [], root).hint
    assert hint and '--glob' not in hint and '--exclude' not in hint and 'if available' not in hint, hint
    # Only a Reader's own target gets the search alternative; redirect and pattern-file inputs do not.
    assert 'git grep -n PATTERN -- <directory>' in analyze('cat *.yml; ls .env', [], root).hint
    for command in ('cat < *.txt; ls .env', 'grep -f "$X" needle ordinary; ls .env'):
        hint = analyze(command, [], root).hint
        assert 'explicit literal path' in hint and 'git grep' not in hint, (command, hint)
# #1260: hints name only shell forms; no Verdict assumes an agent tool exists.
for built in (v.protected(), v.unsupported(None), v.unsupported('--exclude="pattern"'), v.unsupported(None, 'reloc', 'use git -C <literal-path>.'),
              v.ambiguous(), v.recursive_unproven(None), v.recursive_unproven('--glob "!pattern"'), v.inspection_failure()):
    assert 'Grep' not in built.hint and 'Read ' not in built.hint and 'if available' not in built.hint, built
assert 'None' not in v.recursive_unproven(None).hint
`);
});

test('recursive_unproven hints tailor advice for local git repos vs remote ssh (#1572)', () => {
  python(String.raw`
import os, subprocess, tempfile
from credential_policy import analyze
import credential_verdict as v

with tempfile.TemporaryDirectory() as root:
    root = os.path.realpath(root)
    open(os.path.join(root, '.env'), 'w').close()
    open(os.path.join(root, 'ordinary'), 'w').close()
    subprocess.run(['git', 'init', '-q'], cwd=root, check=True)
    subprocess.run(['git', 'config', 'user.email', 't@e'], cwd=root, check=True)
    subprocess.run(['git', 'config', 'user.name', 't'], cwd=root, check=True)
    subprocess.run(['git', 'add', '.'], cwd=root, check=True)
    subprocess.run(['git', 'commit', '-qm', 'init'], cwd=root, check=True)
    os.chdir(root)

    for command, syntax in [('rg needle .', '--glob'), ('grep -r needle .', '--exclude')]:
        res = analyze(command, [], root)
        assert res.kind == v.RECURSIVE_UNPROVEN, (command, res)
        assert syntax in res.hint and 'git grep -n PATTERN -- <directory>' in res.hint, (command, res.hint)
        # (#1812) git grep covers tracked files only; the pasteable exclusion arguments are the route for untracked trees.
        assert 'tracked files only' in res.hint and '(pasteable: ' in res.hint and {'--glob': '--glob "!.env"', '--exclude': '--exclude=".env"'}[syntax] in res.hint, (command, res.hint)

    git_res = analyze('git grep -n needle', [], root)
    assert git_res.kind == v.RECURSIVE_UNPROVEN
    assert 'git grep -n PATTERN -- <directory>' in git_res.hint, git_res.hint

    for command, syntax in [('ssh host "rg needle ."', '--glob'), ('ssh host "grep -r needle ."', '--exclude')]:
        res = analyze(command, [], root)
        assert res.kind == v.RECURSIVE_UNPROVEN, (command, res)
        assert syntax in res.hint and 'explicit non-protected files' in res.hint, (command, res.hint)
        assert 'git grep' not in res.hint, (command, res.hint)

    # (#1812) The pasteable list is bounded; an oversized list falls back to the generic clause.
    assert v.exclusion_arguments('--glob "!pattern"', ['a%d' % i for i in range(30)]) != ''
    long_list = v.exclusion_arguments('--glob "!pattern"', ['custom%04d' % i for i in range(400)])
    assert long_list == '', len(long_list)
    assert '(pasteable' not in v.recursive_unproven('--glob "!pattern"', '', None, long_list).hint
    assert v.exclusion_arguments(None, ['.env']) == ''
    # (#1812) Wildcard-only, control-character, empty, or dot-only normalized segments have no safe expression.
    for bad in ['secrets/**', 'dir/*', 'x/??', 'bad\x07name', '/', '//', '.', './', '..', '../', 'a/..', 'a/../', '/a/..']:
        assert v.exclusion_arguments('--glob "!pattern"', ['.env', bad]) == '', bad
        assert v.inexpressible_patterns('--glob "!pattern"', ['.env', bad]) == [bad], bad
    assert v.exclusion_arguments('--glob "!pattern"', ['.ssh/']) == '--glob "!.ssh"'
    assert v.exclusion_arguments('--glob "!pattern"', ['a/.']) == '--glob "!a"'
    assert v.exclusion_arguments('--glob "!pattern"', ['a/./']) == '--glob "!a"'
    assert v.final_segment('.ssh/') == '.ssh' and v.final_segment('a/b//') == 'b'
    assert v.final_segment('a/.') == 'a' and v.final_segment('a/./') == 'a'
    for empty_seg in ['/', '//', '.', './', '..', '../', 'a/..', 'a/../', '/a/..']:
        assert v.final_segment(empty_seg) == '', (empty_seg, v.final_segment(empty_seg))
    # (#1812) Coverage check matches normalize_path and never lets dot/empty exclusions cover a pattern.
    defaults_glob = ' '.join('--glob "!%s"' % p for p in ['.env', '.env.*', 'my.cnf', 'debian.cnf', '*.pem', 'id_rsa*', 'credentials*'])
    open(os.path.join(root, 'a'), 'w').close()
    for pat in ['a/.', 'a/./']:
        assert analyze('rg %s --glob "!." foo .' % defaults_glob, [pat], root).kind == v.RECURSIVE_UNPROVEN, pat
        assert analyze('rg %s --glob "!a" foo .' % defaults_glob, [pat], root).kind == v.ALLOW, pat
    for pat in ['a/..', 'a/../', './', '..', '/', '//']:
        for bad_ex in ['--glob "!."', '--glob "!.."', '--glob "!"']:
            assert analyze('env rg %s %s foo sub' % (defaults_glob, bad_ex), [pat], root).kind == v.RECURSIVE_UNPROVEN, (pat, bad_ex)
    omitted = v.recursive_unproven('--glob "!pattern"', '', None, '', ['secrets/**']).hint
    assert 'cannot be expressed as an exclusion argument' in omitted and "'secrets/**'" in omitted, omitted
    assert 'need an exclusion for every' in v.tracked_directory_search(False)
    assert 'need the exclusion arguments' in v.tracked_directory_search(True)

    cp_remote = analyze('ssh host "cp -r dir out"', [], root)
    assert cp_remote.kind == v.RECURSIVE_UNPROVEN
    assert 'exclude every default and custom credential pattern' in cp_remote.hint
    assert 'explicit non-protected files' in cp_remote.hint
`);
});

test('entrypoint maps every payload and policy failure to exit 2 without a traceback', () => {
  const entry = path.join(ROOT, 'scripts/hooks/_lib/command_gate.py');
  // Far past Python's recursion limit, yet under Linux's 128 KiB single-env-string limit.
  const nested = '['.repeat(20000) + ']'.repeat(20000);
  for (const [input, env, detail] of [
    [`{"tool_input":{"command":${nested}}}`, {}, 'payload'],
    ['not json', {}, 'payload'],
    ['{"tool_input":{"command":4}}', {}, 'payload'],
    ['{"tool_input":{"command":"cat ordinary"}}', { CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS: nested }, 'policy'],
    ['{"tool_input":{"command":"cat ordinary"}}', { CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS: '[4]' }, 'policy'],
    ['{"tool_input":{"command":""}}', { DHPK_CREDENTIAL_CONFIG_ERROR: '1' }, 'policy'],
  ]) {
    const result = spawnSync('python3', ['-B', entry], { input, env: { ...process.env, ...env }, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 2, `${detail}: ${result.stderr.slice(0, 300)}`);
    assert.strictEqual(result.stderr, `[bash-guard] blocked: credential inspection failure: ${detail}; use controlled extraction or provide non-secret information.\n`);
  }
  const allowed = spawnSync('python3', ['-B', entry], { input: '{"tool_input":{"command":"cat ordinary"}}', encoding: 'utf8' });
  assert.strictEqual(allowed.status, 0, allowed.stderr);
  assert.strictEqual(allowed.stderr, '');
});

test('here-document unsupported-syntax verdicts append separation hint (#2422)', () => {
  const hintSentence = 'if this text is here-document data, write the file in a separate command from the one that runs python, node or a shell.';
  python(String.raw`
import os, tempfile
from credential_policy import analyze
import credential_verdict as v

EXPECTED_SENTENCE = 'if this text is here-document data, write the file in a separate command from the one that runs python, node or a shell.'
assert v.HEREDOC_DATA_HINT == EXPECTED_SENTENCE

with tempfile.TemporaryDirectory() as root:
    os.chdir(root)

    # Reproduction: backtick tar option list inside quoted heredoc followed by node x.js.
    tar_msg = analyze('tar -xzf', [], root).message()
    assert tar_msg == (
        "unsupported reader syntax: tar option '-f' needs a value; "
        'rewrite with supported options and explicit non-protected files; '
        'for a recursive search, exclude every default and custom credential pattern with --exclude="pattern".'
    ), tar_msg

    heredoc_tar = "cat > notes.md <<'EOF'\n" + chr(96) + "tar -xzf" + chr(96) + "\nEOF\nnode x.js"
    res_tar = analyze(heredoc_tar, [], root)
    assert res_tar.kind == v.UNSUPPORTED, res_tar
    assert res_tar.detail == "tar option '-f' needs a value", res_tar
    assert res_tar.message() == tar_msg + ' ' + EXPECTED_SENTENCE, res_tar.message()
    assert 'notes.md' not in res_tar.hint and 'EOF' not in res_tar.hint, res_tar.hint

    # Unfinished $( inside quoted heredoc followed by python3/node.
    heredoc_unfinished = "cat > notes.md <<'EOF'\n$(unfinished .env\nEOF\nnode x.js"
    res_unfinished = analyze(heredoc_unfinished, [], root)
    assert res_unfinished.kind == v.UNSUPPORTED, res_unfinished
    assert res_unfinished.detail == 'shell syntax: unfinished substitution', res_unfinished
    assert res_unfinished.message() == (
        'unsupported reader syntax: shell syntax: unfinished substitution; '
        'rewrite with supported options and explicit non-protected files. ' + EXPECTED_SENTENCE
    ), res_unfinished.message()
    assert 'unfinished' not in res_unfinished.hint, res_unfinished.hint

    # Invalid/unreadable here-documents that name a protected file still block with the added sentence (#2783).
    assert analyze("cat <<EOF\nunterminated", [], root).allowed
    for invalid_cmd in (
        "cat <<'EOF' |\ncat .env\nEOF\nbash\n",
        "cat <<'EOF-1'\nhello .env\nEOF-1",
        "cat <<EOF\nunterminated .env",
    ):
        res_invalid = analyze(invalid_cmd, [], root)
        assert res_invalid.kind == v.UNSUPPORTED, (invalid_cmd, res_invalid)
        assert res_invalid.message().endswith(' ' + EXPECTED_SENTENCE), (invalid_cmd, res_invalid.message())
        assert 'hello' not in res_invalid.hint and 'unterminated' not in res_invalid.hint, res_invalid.hint

    # Nested substitution holding a heredoc gets the sentence once, never duplicated.
    nested_heredoc = "echo \"$(cat <<'EOF'\n" + chr(96) + "tar -xzf" + chr(96) + "\nEOF\n)\"\nnode x.js"
    res_nested = analyze(nested_heredoc, [], root)
    assert res_nested.kind == v.UNSUPPORTED, res_nested
    assert res_nested.hint.count(EXPECTED_SENTENCE) == 1, res_nested.hint

    # Commands without a here-document keep their exact previous messages.
    assert analyze('node -e "$(tar -xzf)"', [], root).message() == tar_msg
    no_heredoc_unfinished = 'echo "$(cat .env"'
    res_no_heredoc = analyze(no_heredoc_unfinished, [], root)
    assert res_no_heredoc.message() == (
        'unsupported reader syntax: shell syntax: unfinished substitution; '
        'rewrite with supported options and explicit non-protected files.'
    ), res_no_heredoc.message()
    for non_heredoc_cmd in (
        'cat <<< word "$(unfinished .env"',
        'echo "<<" "$(unfinished .env"',
        '(( 1 << 2 )); echo "$(unfinished .env"',
    ):
        msg = analyze(non_heredoc_cmd, [], root).message()
        assert msg.startswith(v.REASONS[v.UNSUPPORTED]) and EXPECTED_SENTENCE not in msg, (non_heredoc_cmd, msg)

    # Protected-path and non-unsupported verdicts never get the sentence.
    prot_cmd = "cat > notes.md <<'EOF'\n" + chr(96) + "cat .env" + chr(96) + "\nEOF\nnode x.js"
    res_prot = analyze(prot_cmd, [], root)
    assert res_prot.kind == v.PROTECTED, res_prot
    assert res_prot.message() == v.protected().message(), res_prot.message()
    assert EXPECTED_SENTENCE not in res_prot.message()

    ambig_cmd = "cat > notes.md <<'EOF'\n" + chr(96) + "cat *.pem" + chr(96) + "\nEOF\nnode x.js"
    res_ambig = analyze(ambig_cmd, [], root)
    assert res_ambig.kind == v.AMBIGUOUS_TARGET, res_ambig
    assert EXPECTED_SENTENCE not in res_ambig.message()
`);

  const entry = path.join(ROOT, 'scripts/hooks/_lib/command_gate.py');
  const heredocCmd = "cat > notes.md <<'EOF'\n`tar -xzf`\nEOF\nnode x.js";
  const blocked = spawnSync('python3', ['-B', entry], {
    input: JSON.stringify({ tool_input: { command: heredocCmd } }),
    encoding: 'utf8',
  });
  assert.strictEqual(blocked.status, 2, blocked.stderr);
  assert.ok(blocked.stderr.startsWith("[bash-guard] blocked: unsupported reader syntax: tar option '-f' needs a value; "), blocked.stderr);
  assert.ok(blocked.stderr.endsWith(` ${hintSentence}\n`), blocked.stderr);
});

// --- shell ---

// In-process seam for the #1259 lexer: one `lex` call yields the word tokens,
// substitution bodies, and heredoc expansions the policy judges, all read by
// one quote/escape/comment state machine. Hook-boundary outcomes for the same
// inputs stay in credential-read-policy-readers-and-roots.test.js and
// credential-read-policy-shell-expansions.test.js.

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

run('credential-verdict');
