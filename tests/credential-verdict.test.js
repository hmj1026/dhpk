'use strict';

// In-process seam for the #1243 decision model: Reader adapters produce Read
// Plans, and the policy returns one Credential Verdict. One Python process runs
// each table; hook-boundary behavior stays in
// credential-read-policy-readers-and-roots.test.js and
// credential-read-policy-shell-expansions.test.js.
const { test, run, assert } = require('./_lib/tinytest');
const { ROOT } = require('./_lib/hookharness');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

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
        ('cat < *.txt', clean, v.AMBIGUOUS_TARGET),
        ('cat < .env', clean, v.PROTECTED),
        ('grep -f .env needle ordinary', clean, v.PROTECTED),
        ('grep -f "$X" needle ordinary', clean, v.AMBIGUOUS_TARGET),
        ('grep -f *.txt needle ordinary', clean, v.AMBIGUOUS_TARGET),
        ('grep -f missing needle ordinary', clean, v.UNSUPPORTED),
        ('rg --ignore-file "$VAR" foo ordinary', clean, v.AMBIGUOUS_TARGET),
        ('ssh example cat "$FILE"', clean, v.AMBIGUOUS_TARGET),
        ('ssh example cat .env', clean, v.PROTECTED),
        ('ssh example "rg foo ."', clean, v.RECURSIVE_UNPROVEN),
        ('grep -Z needle ordinary', clean, v.UNSUPPORTED),
        ('cat ordinary; grep -Z x ordinary; cat .env', clean, v.UNSUPPORTED),
        ('echo "$(cat *.pem)"', clean, v.AMBIGUOUS_TARGET),
        ('rg foo .', clean, v.ALLOW),
        ('rg foo .', dirty, v.RECURSIVE_UNPROVEN),
        ('env rg foo .', clean, v.RECURSIVE_UNPROVEN),
        ("rg --glob '!*' foo .", dirty, v.ALLOW),
        ("cat <<'EOF' |\ncat .env\nEOF\nbash\n", clean, v.UNSUPPORTED),
        ('echo "$(cat .env"', clean, v.UNSUPPORTED),
        ("cat 'unterminated", clean, v.UNSUPPORTED),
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
        ('rg -Z needle .', '--glob', '--exclude'), ('grep -Z needle .', '--exclude', '--glob'),
    ]:
        hint = analyze(command, [], root).hint
        assert present in hint and absent not in hint, (command, hint)
        assert 'custom' in hint and 'if available' not in hint, (command, hint)
    hint = analyze('cat -Z ordinary', [], root).hint
    assert '--glob' not in hint and '--exclude' not in hint and 'if available' not in hint, hint
    # Only a Reader's own target gets the search alternative; redirect and pattern-file inputs do not.
    assert 'git grep -n PATTERN -- <directory>' in analyze('cat *.yml', [], root).hint
    for command in ('cat < *.txt', 'grep -f "$X" needle ordinary'):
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
    heredoc_unfinished = "cat > notes.md <<'EOF'\n$(unfinished\nEOF\nnode x.js"
    res_unfinished = analyze(heredoc_unfinished, [], root)
    assert res_unfinished.kind == v.UNSUPPORTED, res_unfinished
    assert res_unfinished.detail == 'shell syntax: unfinished substitution', res_unfinished
    assert res_unfinished.message() == (
        'unsupported reader syntax: shell syntax: unfinished substitution; '
        'rewrite with supported options and explicit non-protected files. ' + EXPECTED_SENTENCE
    ), res_unfinished.message()
    assert 'unfinished' not in res_unfinished.hint, res_unfinished.hint

    # Invalid/unreadable here-documents still block with the added sentence.
    for invalid_cmd in (
        "cat <<'EOF' |\ncat .env\nEOF\nbash\n",
        "cat <<'EOF-1'\nhello\nEOF-1",
        "cat <<EOF\nunterminated",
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
        'cat <<< word "$(unfinished"',
        'echo "<<" "$(unfinished"',
        '(( 1 << 2 )); echo "$(unfinished"',
    ):
        msg = analyze(non_heredoc_cmd, [], root).message()
        assert EXPECTED_SENTENCE not in msg, (non_heredoc_cmd, msg)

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

run('credential-verdict');
