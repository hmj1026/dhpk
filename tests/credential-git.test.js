'use strict';

// #1262: content-reading git subcommands are credential Readers, and a
// names-only git listing is their Absence Proof (ADR 0034). One Python process
// builds fixture repositories and checks each Verdict kind in-process.
const { test, run, assert } = require('./_lib/tinytest');
const { ROOT, runHook } = require('./_lib/hookharness');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function python(source) {
  const result = spawnSync('python3', ['-B', '-c', PRELUDE + source], {
    env: { ...process.env, PYTHONPATH: path.join(ROOT, 'scripts/hooks/_lib') }, encoding: 'utf8', timeout: 120000,
  });
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
}

const PRELUDE = String.raw`
import atexit, os, shutil, subprocess, tempfile
import credential_policy, credential_scan
from credential_policy import analyze
import credential_verdict as v

# The production budgets (300 ms for the git listing and for the worktree scan)
# are wall-clock bounds; a stalled CI runner can exceed them and turn an
# expected verdict into a time-limit refusal (#1285). Verdict assertions use a
# generous budget; the fail-closed timeout path has its own test.
# credential_policy imports its own copy of the listing budget, while
# scan_roots reads credential_scan's, so both names are raised.
PRODUCTION_SECONDS = (credential_policy.MAX_SECONDS, credential_scan.MAX_SECONDS)
credential_policy.MAX_SECONDS = 60.0
credential_scan.MAX_SECONDS = 60.0

def mk():
    path = tempfile.mkdtemp()
    atexit.register(shutil.rmtree, path, True)  # issue #1322: leave no temp dir behind
    return path

ENV = dict(os.environ, GIT_AUTHOR_NAME='t', GIT_AUTHOR_EMAIL='t@e', GIT_COMMITTER_NAME='t',
           GIT_COMMITTER_EMAIL='t@e', GIT_CONFIG_NOSYSTEM='1', HOME=mk())

def git(repo, *args, stdin=None):
    return subprocess.run(['git', *args], cwd=repo, env=ENV, input=stdin, capture_output=True, text=True, check=True).stdout.strip()

def write(repo, rel, text='synthetic\n'):
    full = os.path.join(repo, rel)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, 'w') as handle:
        handle.write(text)

def repo(base, name, files):
    root = os.path.join(base, name)
    os.makedirs(root)
    git(root, 'init', '-q', '-b', 'main')
    for rel in files:
        write(root, rel)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'init')
    return root

class NoEvidence(str):
    """(#2783) A kind that says only "not proved": the command passes, and it blocks with this kind when a word of
    the text names a protected file."""

AMBIGUOUS, UNSUPPORTED = NoEvidence(v.AMBIGUOUS_TARGET), NoEvidence(v.UNSUPPORTED)
UNLISTED, FAILED = NoEvidence(v.RECURSIVE_UNPROVEN), NoEvidence(v.INSPECTION_FAILURE)

def check(cases, cwd, patterns=()):
    failures = []
    pairs = []
    for command, kind in cases:
        if isinstance(kind, NoEvidence):
            pairs += [(command, v.ALLOW), ('ls .env; ' + command, str(kind))]
        else:
            pairs.append((command, kind))
    for command, kind in pairs:
        os.chdir(cwd)
        result = analyze(command, list(patterns), cwd)
        if result.kind != kind:
            failures.append('%s: %s (%s) expected %s' % (command, result.kind, result.message(), kind))
    assert not failures, '\n'.join(failures)

base = os.path.realpath(mk())
`;

test('clean repository: git reads pass, non-reads untouched, objects typed', () => {
  python(String.raw`
clean = repo(base, 'clean', ['src/a.js', 'README.md'])
write(clean, 'src/a.js', 'changed\n'); git(clean, 'commit', '-qam', 'second')
write(clean, 'src/a.js', 'worktree\n'); write(clean, 'README.md', 'staged\n'); git(clean, 'add', 'README.md')
blob = git(clean, 'rev-parse', 'HEAD:src/a.js'); tree = git(clean, 'rev-parse', 'HEAD:src')
check([
    ('git diff', v.ALLOW), ('git diff --cached', v.ALLOW), ('git show HEAD', v.ALLOW),
    ('git show', v.ALLOW), ('git log -p -3', v.ALLOW), ('git log -p', v.ALLOW), ('git grep -n x', v.ALLOW),
    ('git grep -n x HEAD', v.ALLOW), ('git grep --cached -n x', v.ALLOW), ('git diff HEAD~1 HEAD -- src', v.ALLOW),
    ('git diff --stat', v.ALLOW), ('git diff --name-only HEAD~1', v.ALLOW), ('git log --name-only', v.ALLOW),
    ('git log --oneline -5', v.ALLOW), ('git log -S password --oneline', v.ALLOW), ('git show --stat HEAD', v.ALLOW),
    ('git show -s HEAD', v.ALLOW), ('git status', v.ALLOW), ('git add .', v.ALLOW), ('git commit -m x', v.ALLOW),
    ('git stash show --stat', v.ALLOW), ('git stash show', FAILED),
    ('GIT_PAGER=cat git log --oneline', v.ALLOW),
    # git can run a later command; a reader after a non-read git subcommand is still judged.
    ('git bisect run cat .env', v.PROTECTED), ('git submodule foreach cat .env', v.PROTECTED),
    ("git submodule foreach 'cat .env'", v.PROTECTED),
    ('git rebase --exec cat .env', v.PROTECTED), ('git -C . bisect run grep -n x .env', v.PROTECTED), ('git --no-pager diff', v.ALLOW),
    ('git -C src grep -n x', v.ALLOW), ('git show HEAD:src', v.ALLOW), ('git show HEAD:src/a.js', v.ALLOW),
    ('git show HEAD:./src/a.js', v.ALLOW), ('git show :README.md', v.ALLOW),
    ('git cat-file -p ' + tree, v.ALLOW), ('git cat-file -p HEAD', v.ALLOW), ('git cat-file -t ' + blob, v.ALLOW),
    ('git cat-file -p ' + blob, AMBIGUOUS), ('git show ' + blob, AMBIGUOUS),
    ('git cat-file blob ' + blob, AMBIGUOUS),('git cat-file -p HEAD:src/a.js', v.ALLOW),
    ('git blame src/a.js', v.ALLOW), ('git blame -L 1,1 HEAD -- src/a.js', v.ALLOW),
    ('git log -L 1,1:src/a.js', v.ALLOW), ('git diff --no-index src/a.js README.md', v.ALLOW),
    ('git grep --no-index -n x src', v.ALLOW), ('git grep --untracked -n x', v.ALLOW),
    # #1262 repro rows: blocked even in a clean repository.
    ('git show HEAD:.env', v.PROTECTED), ('git cat-file -p HEAD:.env', v.PROTECTED),
    ('git log -p -- .env', v.PROTECTED), ('git diff HEAD~1 -- .env', v.PROTECTED),
    ('git grep -n x -- .env', v.PROTECTED), ('git blame .env', v.PROTECTED), ('git log -L1,2:.env', v.PROTECTED),
    ('git diff --no-index .env README.md', v.PROTECTED), ('git show HEAD:./.env', v.PROTECTED),
    # The listing resolves a wildcard and pathspec magic (#2783).
    ('git grep -n x -- "*.env"', v.ALLOW), ("git grep -n x -- ':(glob)*.env'", v.ALLOW),
    ('git grep -n x -- "$X"', AMBIGUOUS), ('git show "$REV":src/a.js', AMBIGUOUS),
    ("git grep -n x -- ':!src'", v.ALLOW),
    # Relocation, unknown options, and git failures prove nothing.
    ('git --git-dir=/elsewhere/.git show HEAD', UNSUPPORTED), ('GIT_DIR=/elsewhere git diff', UNSUPPORTED),
    ('git -c diff.external=x diff', UNSUPPORTED), ('git --work-tree=/x diff', UNSUPPORTED),
    ('git -c alias.s=show s HEAD:.env', v.UNSUPPORTED), ('git -c Alias.x=show x', UNSUPPORTED),
    ('git -c user.name=x commit -m y', v.ALLOW),
    ('GIT_INDEX_FILE=/tmp/i git diff', UNSUPPORTED), ('git diff --frobnicate', UNSUPPORTED),
    ('git grep --recurse-submodules -n x', UNSUPPORTED), ('git show nosuchrev', FAILED),
    ('git -C nowhere diff', FAILED),
    # Unknown working directory: literal judgment only, no listing.
    ('cd src && git show HEAD:src/a.js', v.ALLOW), ('cd src && git show HEAD:.env', v.PROTECTED),
    ('cd src && git diff', UNLISTED), ('git -C "$D" diff', UNLISTED),
    ('echo git show HEAD:.env', v.PROTECTED), ('ssh host git diff', UNLISTED),
    # An absolute -C names the directory also after a cd, but not on a remote host (#2783).
    ('cd src && git -C %s diff; ls .env' % clean, v.ALLOW), ('ssh host git -C %s diff' % clean, UNLISTED),
], clean)
outside = os.path.join(base, 'not-a-repo'); os.makedirs(outside)
write(outside, 'a'); write(outside, 'b'); write(outside, '.env')
check([('git diff', FAILED), ('git status', v.ALLOW), ('git diff --no-index a b', v.ALLOW),
       ('git diff --no-index missing b', v.RECURSIVE_UNPROVEN), ('git diff --no-index . b', v.RECURSIVE_UNPROVEN),
       ('git grep --no-index -n x', v.RECURSIVE_UNPROVEN)], outside)
`);
});

test('an unknown working directory names the cd cause instead of the pathspec', () => {
  python(String.raw`
root = repo(mk(), 'hint', ['src/a.js', '.env'])
for command in ('cd %s; git grep -n x -- src' % root, 'cd src && git diff', 'git -C "$D" diff', 'timeout 5 git diff'):
    assert analyze(command, [], root).allowed, command
    # The hint stays for a command that also names a protected file (#2783).
    result = analyze('ls .env; ' + command, [], root)
    assert result.kind == v.RECURSIVE_UNPROVEN, (command, result.kind)
    assert 'git -C <literal-path>' in result.hint and 'without cd' in result.hint and 'wrapper' in result.hint, (command, result.message())
    assert 'narrow the git pathspec' not in result.hint, (command, result.message())
# The advised form passes.
assert analyze('git -C %s grep -n x -- src' % root, [], root).allowed
# A listing that really names a Protected Path keeps the pathspec advice.
listed = analyze('git grep -n x', [], root)
assert listed.kind == v.RECURSIVE_UNPROVEN and 'narrow the git pathspec' in listed.hint, listed.message()
`);
});

test('redirect operands are not git operands: they neither block a safe read nor narrow a listing', () => {
  python(String.raw`
root = repo(base, 'redirects', ['src/a.js', 'README.md', '.env'])
check([
    # A safe read stays allowed with any redirect form.
    ('git show HEAD:README.md > out', v.ALLOW), ('git show HEAD:README.md >> out', v.ALLOW),
    ('git show HEAD:README.md 2>/dev/null', v.ALLOW), ('git show HEAD:README.md >/dev/null 2>&1', v.ALLOW),
    ('git show HEAD:README.md &> out', v.ALLOW), ('git show > out HEAD:README.md', v.ALLOW),
    ('git show HEAD:README.md > "$OUT"', v.ALLOW), ('git show HEAD:README.md < README.md', v.ALLOW),
    ('git grep -n x -- src 2>/dev/null', v.ALLOW), ('git grep -n x -- src > out', v.ALLOW),
    ('git diff HEAD -- src > out', v.ALLOW), ('git cat-file -p HEAD:README.md > out', v.ALLOW),
    ('> out git grep -n x -- src', v.ALLOW),
    # The redirect operand is not a pathspec: the whole tree is still listed.
    ('git grep -n x > src', v.RECURSIVE_UNPROVEN), ('git grep -n x > README.md', v.RECURSIVE_UNPROVEN),
    ('git grep -n x >> README.md', v.RECURSIVE_UNPROVEN), ('git grep -n x < README.md', v.RECURSIVE_UNPROVEN),
    ('git grep -n x <<< README.md', v.RECURSIVE_UNPROVEN), ('git grep -n x -- > src', v.RECURSIVE_UNPROVEN),
    ('git grep -n x 2>src', v.RECURSIVE_UNPROVEN), ('git grep -n x <<EOF\nsrc\nEOF', v.RECURSIVE_UNPROVEN),
    ('git log -p > README.md', v.RECURSIVE_UNPROVEN), ('git log -p -- > README.md', v.RECURSIVE_UNPROVEN),
    ('git diff HEAD~0 -- > README.md', v.ALLOW), ('git show HEAD > README.md', v.RECURSIVE_UNPROVEN),
    ('git -C src grep -n x -- .. > ../README.md', v.RECURSIVE_UNPROVEN),
    # Words after a redirect operand are still operands; a quoted or spaced digit is a word.
    ('git show HEAD:README.md > out HEAD:.env', v.PROTECTED), ('git show > out HEAD:.env', v.PROTECTED),
    ('git show HEAD:README.md 2>out HEAD:.env', v.PROTECTED), ('git show HEAD:.env > out', v.PROTECTED),
    ('git show HEAD:README.md 2 > out', FAILED), ('git show "2">out', FAILED),
    (r'git show \2>out', FAILED),
    ("X='out HEAD:.env'; git show HEAD:README.md > $X", v.PROTECTED),
    # The redirect operand itself keeps the protection other Readers give it.
    ('git show HEAD:README.md > .env', v.PROTECTED), ('git show HEAD:README.md < .env', v.PROTECTED),
    ('X=.env; git show HEAD:README.md > $X', v.PROTECTED),
    ('git show HEAD:README.md > *.txt', AMBIGUOUS),
    ('git show HEAD:README.md > "$DIR"/.env', v.PROTECTED),
    ('git show HEAD:README.md > out; cat .env', v.PROTECTED),
    ('git cat-file --batch < README.md', UNSUPPORTED), ('git log -p --stdin < README.md', UNSUPPORTED),
    ('git grep -n -f - < README.md', v.RECURSIVE_UNPROVEN),
], root)
`);
});

test('redirect operands are not operands of other Readers either', () => {
  python(String.raw`
root = repo(base, 'reader-redirects', ['src/a.js', 'README.md', '.env'])
check([
    ('rg x src 2>/dev/null', v.ALLOW), ('rg x src > out', v.ALLOW), ('grep -rn x src > out 2>&1', v.ALLOW),
    ('cat README.md 2>/dev/null', v.ALLOW), ('cat README.md > "$OUT"', v.ALLOW), ('cat < README.md > out', v.ALLOW),
    ('rg x < README.md', v.ALLOW),
    ('rg x > README.md', v.RECURSIVE_UNPROVEN), ('rg x > src', v.RECURSIVE_UNPROVEN),
    ('rg x 2>src', v.RECURSIVE_UNPROVEN), ('grep -rn x > README.md', v.RECURSIVE_UNPROVEN),
    ('cat README.md > .env', v.PROTECTED), ('cat README.md 2> .env', v.PROTECTED), ('cat > out .env', v.PROTECTED),
    ('cat < .env > out', v.PROTECTED), ('cat README.md 2>out .env', v.PROTECTED),
    ('cat README.md > *.txt', AMBIGUOUS), ('cat README.md > "$DIR"/.env', v.PROTECTED),
], root)
`);
});

test('a redirect never hides the directory a recursive Reader searches', () => {
  python(String.raw`
root = repo(base, 'narrowing', ['src/a.js', 'README.md', '.env'])
check([
    # grep -r ignores stdin, and rg ignores stdin when it is not a regular file.
    *[(reader + ' KEY ' + redirect, v.RECURSIVE_UNPROVEN)
      for reader in ('grep -rn', 'rg -n', 'rg -n --hidden')
      for redirect in ('</dev/null', '</dev/null 2>/dev/null', '< /dev/null > out', '</dev/null 2>&1', '0</dev/null', '3<README.md')],
    ('grep -rn KEY <README.md 2>/dev/null', v.RECURSIVE_UNPROVEN),
    ('rg KEY < README.md 2>/dev/null', v.ALLOW), ('grep -rn KEY src </dev/null 2>/dev/null', v.ALLOW),
    ('cat < README.md 2>/dev/null', v.ALLOW), ('grep KEY < README.md 2>/dev/null', v.ALLOW),
    # zsh reads >! as >| and takes the next word as the output file; bash keeps that word as an operand.
    # Only a recursive read on disk is evidence (#2783).
    *[(reader + ' ' + op + ' README.md', kind)
      for reader, kind in (('rg KEY', v.AMBIGUOUS_TARGET), ('grep -rn KEY', v.AMBIGUOUS_TARGET),
                           ('git log -p', AMBIGUOUS), ('git grep KEY', AMBIGUOUS)) for op in ('>!', '>>!', '&>!')],
    ('cat README.md >! out', v.ALLOW), ('cat README.md >! .env', v.PROTECTED),
    # The suffix of an unquoted substitution target is lexed as a separate word.
    ('grep -rn KEY > $(date +%F)src', v.AMBIGUOUS_TARGET), ('git log -p > $(date +%F)README.md', AMBIGUOUS),
    ('git show HEAD:README.md > "$(mktemp)"', v.ALLOW), ('cat README.md > $(mktemp)', v.ALLOW),
    # Only a digit that touches the operator is a descriptor.
    ("head -n ''2>o .env", v.PROTECTED), ('head -n ""2>o .env', v.PROTECTED),
    ('head -n 2\\\n>o .env', v.PROTECTED), ("head -n ''\\\n2>o .env", v.PROTECTED),
    ('git show HEAD:README.md;2>o git show HEAD:README.md', v.ALLOW),
    # A continuation line may start with a descriptor.
    ('git show HEAD:README.md \\\n2>/dev/null', v.ALLOW), ('grep -rn KEY src \\\n2>/dev/null', v.ALLOW),
    ('git show HEAD:README.md \\\n\\\n2>/dev/null', v.ALLOW), ('git grep KEY -- \\\n2>/dev/null', v.RECURSIVE_UNPROVEN),
    ('git log -p -- \\\n2>/dev/null', v.RECURSIVE_UNPROVEN), ('head -n 1\\\n2>o .env', v.PROTECTED),
    # The last stdin redirect wins in bash; a split input target leaves a word behind.
    ('rg KEY <README.md </dev/null 2>/dev/null', v.RECURSIVE_UNPROVEN),
    ('git grep KEY < $(echo x)src', AMBIGUOUS), ('git grep KEY -- src < README.md', v.ALLOW),
], root)
`);
});

test('tracked custom protected file: listings name it, narrowed reads pass', () => {
  python(String.raw`
prot = repo(base, 'prot', ['src/a.js', 'protected/config/db.php', '.env'])
env_blob = git(prot, 'rev-parse', 'HEAD:.env')
git(prot, 'tag', 'blobtag', env_blob)
# Review regressions: each of these printed a Protected Path's content while allowed.
check([
    ('sudo -u git cat .env', v.PROTECTED), ('echo git cat .env', v.PROTECTED),
    ('git --attr-source HEAD show HEAD:.env', v.PROTECTED), ('git --frobnicate show HEAD', UNSUPPORTED),
    # A blob named only by its object name or a tag, and a subtree of a revision, are no evidence (#2783).
    ('git show --stat ' + env_blob, AMBIGUOUS), ('git show -s ' + env_blob, AMBIGUOUS),
    ('git show blobtag', AMBIGUOUS), ('git show --stat blobtag', AMBIGUOUS),
    ('git grep password HEAD:protected/config', AMBIGUOUS), ('git diff -C HEAD~1', UNSUPPORTED),
    ('git log -p --find-copies-harder', UNSUPPORTED), ('git stash show', FAILED),
    ('git show --stat HEAD', v.ALLOW), ('git show -s', v.ALLOW),
], prot, ['config/db.php'])
git(prot, 'tag', '-d', 'blobtag'); git(prot, 'rm', '-q', '.env'); git(prot, 'commit', '-qm', 'drop env')
write(prot, 'protected/config/db.php', 'changed\n'); git(prot, 'commit', '-qam', 'touch db')
touching = git(prot, 'rev-parse', 'HEAD')
write(prot, 'src/a.js', 'changed\n'); git(prot, 'commit', '-qam', 'touch src')
policy = ['config/db.php']
check([
    ('git grep -n password', v.RECURSIVE_UNPROVEN), ('git grep -n x HEAD', v.RECURSIVE_UNPROVEN),
    ('git grep -n x -- src', v.ALLOW), ('git grep -n x HEAD -- src', v.ALLOW),
    ('git show ' + touching, v.RECURSIVE_UNPROVEN), ('git show HEAD', v.ALLOW),
    ('git log -p', v.RECURSIVE_UNPROVEN), ('git log -p -- src', v.ALLOW), ('git log -p -1', v.ALLOW),
    ('git diff', v.ALLOW), ('git show HEAD:protected/config/db.php', v.PROTECTED),
    ('git -C protected show HEAD:./config/db.php', v.PROTECTED), ('git show HEAD:protected', v.ALLOW),
], prot, policy)
write(prot, 'protected/config/db.php', 'worktree\n')
check([('git diff', v.RECURSIVE_UNPROVEN), ('git diff -- src', v.ALLOW), ('git diff --stat', v.ALLOW)], prot, policy)
os.chdir(prot)
result = analyze('git grep -n password', policy, prot)
assert 'config/db.php' in result.detail, result.detail
for unwanted in ('--glob', '--exclude'):
    assert unwanted not in result.hint, result.hint
assert 'pathspec' in result.hint and '-n' in result.hint, result.hint
blob = git(prot, 'rev-parse', 'HEAD:src/a.js')
assert '<rev>:<path>' in analyze('ls .env; git cat-file -p ' + blob, policy, prot).hint
`);
});

test('listings run no configured external program and stop at the entry cap', () => {
  python(String.raw`
drv = repo(base, 'drv', ['a.txt'])
marker = os.path.join(base, 'marker')
script = os.path.join(base, 'driver.sh')
with open(script, 'w') as handle:
    handle.write('#!/bin/sh\ntouch %s\ncat "$1"\n' % marker)
os.chmod(script, 0o755)
write(drv, '.gitattributes', '*.txt diff=mark\n')
git(drv, 'config', 'diff.mark.textconv', script)
git(drv, 'config', 'diff.external', script)
git(drv, 'config', 'core.fsmonitor', script)
git(drv, 'config', 'core.pager', script)
git(drv, 'add', '-A'); git(drv, 'commit', '-qm', 'attrs')
write(drv, 'a.txt', 'changed\n')
if os.path.exists(marker):
    os.unlink(marker)
check([('git diff', v.ALLOW), ('git show HEAD', v.ALLOW), ('git log -p -2', v.ALLOW), ('git grep -n x', v.ALLOW)], drv)
assert not os.path.exists(marker), 'guard ran a configured external program'

big = os.path.join(base, 'big'); os.makedirs(big); git(big, 'init', '-q', '-b', 'main')
oid = git(big, 'hash-object', '-w', '--stdin', stdin='x\n')
git(big, 'update-index', '--index-info', stdin=''.join('100644 %s\tf/%05d\n' % (oid, i) for i in range(20001)))
git(big, 'commit', '-q', '-m', 'many')
os.chdir(big)
assert analyze('git log -p', [], big).allowed, 'a listing that cannot complete is no evidence (#2783)'
result = analyze('git log -p; ls .env', [], big)
assert result.kind == v.RECURSIVE_UNPROVEN and 'entry limit' in result.detail, result
assert '-n' in result.hint, result.hint
assert analyze('git log -p -- f/00001', [], big).kind == v.ALLOW
`);
});

test('security review regressions: each case printed protected content or ran repository code', () => {
  python(String.raw`
sec = repo(base, 'sec', ['src/a.js', '.env', 'keep.txt', 'sub/b.txt'])
env_oid = git(sec, 'rev-parse', 'HEAD:.env'); other_oid = git(sec, 'rev-parse', 'HEAD:keep.txt')
git(sec, 'tag', '-a', 'blobtag', env_oid, '-m', 'x')
git(sec, 'mv', '.env', 'moved.txt'); write(sec, 'moved.txt', 'synthetic\nmore\n'); git(sec, 'commit', '-qm', 'rename')
write(sec, 'keep.txt', 'stashed\n'); write(sec, '.env.local', 'x\n'); git(sec, 'add', '.env.local')
git(sec, 'stash', '-q')
other = repo(base, 'other', ['ordinary'])
write(other, '.env', 'untracked\n')
clean_dir = os.path.join(base, 'plain'); os.makedirs(clean_dir)
check([
    ('git -C %s grep --no-index SECRET' % other, v.RECURSIVE_UNPROVEN),
    ('git -C %s grep --untracked SECRET' % other, v.RECURSIVE_UNPROVEN),
], clean_dir)
check([
    ('git show --diff-filter=R HEAD', v.RECURSIVE_UNPROVEN), ('git log -p --diff-filter=R', v.RECURSIVE_UNPROVEN),
    ('git blame keep.txt HEAD', v.ALLOW), ('git blame .env HEAD~1', v.PROTECTED),
    ('git cat-file blob blobtag', AMBIGUOUS),('git cat-file -p blobtag', v.ALLOW),
    ('git diff %s %s' % (env_oid, other_oid), AMBIGUOUS), ('git diff keep.txt', v.ALLOW),
    ('git diff HEAD~1 HEAD -- src', v.ALLOW), ('git log -p src/a.js', v.ALLOW),
    ('git diff --submodule=diff', UNSUPPORTED),
    ('export GIT_DIR=%s/.git GIT_WORK_TREE=%s; git diff' % (other, other), UNSUPPORTED),
    ('GIT_DIR=%s/.git; export GIT_DIR; git diff' % other, UNSUPPORTED),
    ('git diff-tree -p HEAD', v.RECURSIVE_UNPROVEN), ('git diff-index -p HEAD~1', v.RECURSIVE_UNPROVEN),
    ('git reflog -p', v.RECURSIVE_UNPROVEN), ('git stash list -p', v.RECURSIVE_UNPROVEN),
    ('git stash show -p', v.RECURSIVE_UNPROVEN), ('git stash show -p -- --output=/tmp/x', v.RECURSIVE_UNPROVEN),
    ('git diff-tree HEAD', v.ALLOW), ('git reflog', v.ALLOW), ('git stash list', v.ALLOW),
    ('git diff-tree -p HEAD -- src', v.ALLOW), ('git diff-files', v.ALLOW),
    ('git show HEAD~1..HEAD -- src', v.ALLOW), ('git show HEAD~1..HEAD', v.RECURSIVE_UNPROVEN),
], sec)
# An annotated tag's header must not swallow the first listed name (.env sorts first).
tagged = repo(base, 'tagged', ['.env', 'ordinary.js', 'sub/a.js'])
git(tagged, 'tag', '-a', 'tc', '-m', 'x', 'HEAD')
check([('git show tc', v.RECURSIVE_UNPROVEN), ('git show HEAD', v.RECURSIVE_UNPROVEN),
       ('git show tc -- sub', v.ALLOW), ('git log -p tc', v.RECURSIVE_UNPROVEN)], tagged)
git(sec, 'config', 'diff.submodule', 'diff')
check([('git diff', UNSUPPORTED), ('git show HEAD', v.RECURSIVE_UNPROVEN)], sec)
git(sec, 'config', '--unset', 'diff.submodule')
# diff.relative makes the real command print sub-relative names; the listing must not.
git(sec, 'config', 'diff.relative', 'true'); write(sec, 'sub/b.txt', 'changed\n')
check([('git diff', v.RECURSIVE_UNPROVEN), ('git diff-files -p', v.RECURSIVE_UNPROVEN)], os.path.join(sec, 'sub'), ['sub/b.txt'])
git(sec, 'config', '--unset', 'diff.relative'); git(sec, 'checkout', '-q', '--', 'sub/b.txt')
# Repository clean filters and index hooks must not run inside the guard.
marker_filter, marker_hook = os.path.join(base, 'F'), os.path.join(base, 'H')
write(sec, '.gitattributes', '* filter=m\n')
git(sec, 'config', 'filter.m.clean', 'touch %s; cat' % marker_filter)
# .git/info/attributes and core.attributesFile are not covered by --attr-source.
with open(os.path.join(sec, '.git', 'info', 'attributes'), 'w') as handle:
    handle.write('* filter=i\n')
git(sec, 'config', 'filter.i.clean', 'touch %s; cat' % marker_filter)
git(sec, 'config', 'filter.i.process', 'touch %s; cat' % marker_filter)
global_attributes = os.path.join(base, 'global-attributes')
with open(global_attributes, 'w') as handle:
    handle.write('* filter=g\n')
git(sec, 'config', 'core.attributesFile', global_attributes)
git(sec, 'config', 'filter.g.clean', 'touch %s; cat' % marker_filter)
hook = os.path.join(sec, '.git', 'hooks', 'post-index-change')
os.makedirs(os.path.dirname(hook), exist_ok=True)
with open(hook, 'w') as handle:
    handle.write('#!/bin/sh\ntouch %s\n' % marker_hook)
os.chmod(hook, 0o755)
write(sec, 'src/a.js', 'dirty\n'); os.utime(os.path.join(sec, 'keep.txt'), (1, 1))
for marker in (marker_filter, marker_hook):
    if os.path.exists(marker):
        os.unlink(marker)
# HEAD renames .env, so an unscoped git show HEAD is rightly blocked; scope it to src.
check([('git diff', v.ALLOW), ('git diff --cached', v.ALLOW), ('git show HEAD -- src', v.ALLOW),
       ('git show HEAD', v.RECURSIVE_UNPROVEN)], sec)
assert not os.path.exists(marker_filter), 'guard ran a clean filter'
assert not os.path.exists(marker_hook), 'guard ran a repository hook'

# log.showSignature runs gpg.program for a signed commit; a submodule's own clean filter runs in a child git.
signed = repo(base, 'signed', ['src/a.js'])
marker_gpg = os.path.join(base, 'G')
gpg = os.path.join(base, 'gpg.sh')
with open(gpg, 'w') as handle:
    handle.write('#!/bin/sh\ntouch %s\nexit 1\n' % marker_gpg)
os.chmod(gpg, 0o755)
body = git(signed, 'cat-file', 'commit', 'HEAD').split('\n\n', 1)
fake = body[0] + '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n -----END PGP SIGNATURE-----\n\n' + body[1] + '\n'
oid = git(signed, 'hash-object', '-t', 'commit', '-w', '--stdin', stdin=fake)
git(signed, 'update-ref', 'HEAD', oid)
git(signed, 'config', 'gpg.program', gpg); git(signed, 'config', 'log.showSignature', 'true')
check([('git log -p -1', v.ALLOW), ('git show HEAD', v.ALLOW)], signed)
assert not os.path.exists(marker_gpg), 'guard ran gpg.program'

inner = repo(base, 'inner', ['f'])
outer = repo(base, 'outer', ['top.txt'])
git(outer, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'vendor')
git(outer, 'commit', '-qm', 'sub')
sub_git = git(os.path.join(outer, 'vendor'), 'rev-parse', '--absolute-git-dir')
marker_sub = os.path.join(base, 'S')
git(os.path.join(outer, 'vendor'), 'config', 'filter.s.clean', 'touch %s; cat' % marker_sub)
os.makedirs(os.path.join(sub_git, 'info'), exist_ok=True)
with open(os.path.join(sub_git, 'info', 'attributes'), 'w') as handle:
    handle.write('* filter=s\n')
os.utime(os.path.join(outer, 'vendor', 'f'), (1, 1))
if os.path.exists(marker_sub):
    os.unlink(marker_sub)
check([('git diff', v.ALLOW), ('git diff --ignore-submodules=none', v.ALLOW)], outer)
assert not os.path.exists(marker_sub), 'guard ran a submodule clean filter'
`);
});

test('verdicts do not depend on runner speed: a stalled git listing still allows a clean read', () => {
  // #1285: a loaded CI runner once stalled the names-only listing past the
  // production budget, turning an expected ALLOW into recursive_unproven.
  python(String.raw`
import credential_git, time
real_git = credential_git._git
def stalled(*args, **kwargs):
    time.sleep(0.35)
    return real_git(*args, **kwargs)
credential_git._git = stalled
# --untracked and --no-index also walk the worktree through scan_roots, which
# has its own budget; stall that walk too.
real_scan = credential_policy.scan_roots
def stalled_scan(*args, **kwargs):
    def slow_scandir(path):
        time.sleep(0.35)
        return os.scandir(path)
    return real_scan(*args, scandir=slow_scandir, **kwargs)
credential_policy.scan_roots = stalled_scan
slow = repo(base, 'slow', ['src/a.js', 'README.md'])
check([('git grep --untracked -n x', v.ALLOW), ('git grep --no-index -n x src', v.ALLOW), ('git diff', v.ALLOW)], slow)
`);
});

test('a listing past the production budget is no evidence, a scan past it is (#2783)', () => {
  python(String.raw`
assert PRODUCTION_SECONDS == (0.300, 0.300), 'the production budgets must stay 300 ms: %r' % (PRODUCTION_SECONDS,)
tight = repo(base, 'tight', ['src/a.js'])
os.chdir(tight)
# Listing budget exhausted: git grep (tracked) is judged by the listing alone.
credential_policy.MAX_SECONDS = 0.0005
assert analyze('git grep -n x', [], tight).allowed
result = analyze('git grep -n x; ls .env', [], tight)
assert result.kind == v.RECURSIVE_UNPROVEN and 'time limit' in result.message(), (result.kind, result.message())
# Scan budget exhausted: --no-index walks the worktree after a passing listing.
credential_policy.MAX_SECONDS = 60.0
credential_scan.MAX_SECONDS = 0.0
result = analyze('git grep --no-index -n x src', [], tight)
assert result.kind == v.RECURSIVE_UNPROVEN and 'time limit' in result.message(), (result.kind, result.message())
`);
});

test('the test-only budget override cannot lower or loosen the production budget (#1290)', () => {
  python(String.raw`
budget = credential_scan.budget_seconds
KEY = 'DHPK_CREDENTIAL_TEST_MAX_SECONDS'
assert PRODUCTION_SECONDS == (0.300, 0.300)
credential_scan.MAX_SECONDS = PRODUCTION_SECONDS[1]  # the prelude raised it for verdict tests
assert budget({}) == 0.300
assert budget({KEY: '5'}) == 0.300, 'override without DHPK_TEST_MODE'
assert budget({'DHPK_TEST_MODE': '0', KEY: '5'}) == 0.300
assert budget({'DHPK_TEST_MODE': 'true', KEY: '5'}) == 0.300
assert budget({'DHPK_TEST_MODE': '1'}) == 0.300, 'mode without value'
assert budget({'DHPK_TEST_MODE': '1', KEY: '5'}) == 5.0
assert budget({'DHPK_TEST_MODE': '1', KEY: '0.01'}) == 0.300, 'never lowers below 300 ms'
assert budget({'DHPK_TEST_MODE': '1', KEY: '-3'}) == 0.300
assert budget({'DHPK_TEST_MODE': '1', KEY: '0.3'}) == 0.300
assert budget({'DHPK_TEST_MODE': '1', KEY: '999'}) == 10.0, 'clamped to 10 s'
for bad in ('nan', 'inf', '-inf', 'abc', '', ' ', '1e999x'):
    assert budget({'DHPK_TEST_MODE': '1', KEY: bad}) == 0.300, bad
# The same helper backs both consumers: the policy module's default stays 300 ms.
assert budget({'DHPK_TEST_MODE': '1', KEY: 'nan'}, default=PRODUCTION_SECONDS[0]) == 0.300
`);
});

test('recovery hints guide parameterized git args, GIT_* relocation, and unsupported diff options (#1572)', () => {
  python(String.raw`
repo_dir = repo(base, 'hints-1572', ['src/a.js', '.env'])
write(repo_dir, 'src/a.js', 'v2\n')
git(repo_dir, 'commit', '-qam', 'v2')
os.chdir(repo_dir)

# Parameterized git arguments suggest literal targets or visible in-command assignment.
# (#2783) A verdict without evidence keeps its hint for a command that also names a protected file.
def named(command):
    assert analyze(command, [], repo_dir).allowed, command
    return analyze('ls .env; ' + command, [], repo_dir)

for command in ('git diff $c^ $c', 'git show "$REV":src/a.js'):
    res = named(command)
    assert res.kind == v.AMBIGUOUS_TARGET, (command, res)
    assert 'explicit literal targets' in res.hint and 'assign the variable visibly earlier' in res.hint, (command, res.hint)
assert analyze('c=HEAD; git diff $c^ $c', [], repo_dir).allowed

# Relocating GIT_* variables and global flags stay unsupported with git -C / worktree add --detach advice.
for command in (
    'GIT_INDEX_FILE=/tmp/idx git diff',
    'GIT_INDEX_FILE=/tmp/idx git read-tree HEAD && git diff --cached',
    'GIT_DIR=/elsewhere git diff',
    'git --git-dir=/elsewhere/.git show HEAD',
):
    res = named(command)
    assert res.kind == v.UNSUPPORTED, (command, res)
    assert 'GIT_*' in res.hint and 'git -C <literal-path>' in res.hint and 'git worktree add --detach' in res.hint, (command, res.hint)

# Unsupported git diff options give a concrete recovery hint.
for command in ('git diff --frobnicate', 'git diff -C HEAD~1'):
    res = named(command)
    assert res.kind == v.UNSUPPORTED, (command, res)
    assert 'supported options' in res.hint and 'explicit non-protected paths' in res.hint, (command, res.hint)
`);
});

test('non-content git diff --pathspec-from-file checks auxiliary input while content mode stays unsupported (#1572)', () => {
  python(String.raw`
repo_dir = repo(base, 'pathspec-file-1572', ['src/a.js', 'README.md', '.env'])
write(repo_dir, 'src/a.js', 'v2\n')
git(repo_dir, 'commit', '-qam', 'v2')
write(repo_dir, 'safe.list', 'src/a.js\n')
write(repo_dir, 'src/sub.list', 'a.js\n')
os.symlink(os.path.join(repo_dir, '.env'), os.path.join(repo_dir, 'alias.list'))
os.chdir(repo_dir)

check([
    ('git diff --stat HEAD~1 HEAD --pathspec-from-file=safe.list', v.ALLOW),
    ('git diff --name-only HEAD~1 HEAD --pathspec-from-file safe.list --pathspec-file-nul', v.ALLOW),
    ('git diff --numstat HEAD~1 HEAD --pathspec-from-file=-', v.ALLOW),
    ('git -C src diff --stat HEAD~1 HEAD --pathspec-from-file=sub.list', v.ALLOW),
    ('LIST=safe.list; git diff --stat HEAD~1 HEAD --pathspec-from-file=$LIST', v.ALLOW),
    ('git diff --stat HEAD~1 HEAD --pathspec-from-file=.env', v.PROTECTED),
    ('git diff --stat HEAD~1 HEAD --pathspec-from-file=alias.list', v.PROTECTED),
    ('git diff --stat HEAD~1 HEAD --pathspec-from-file=$LIST', AMBIGUOUS),
    ('git diff --stat HEAD~1 HEAD --pathspec-from-file $LIST', AMBIGUOUS),
    ('git diff --stat HEAD~1 HEAD --pathspec-from-file=missing.list', UNSUPPORTED),
    ('git diff HEAD~1 HEAD --pathspec-from-file=safe.list', UNSUPPORTED),
    ('git diff -p --stat HEAD~1 HEAD --pathspec-from-file=safe.list', UNSUPPORTED),
    ('git diff HEAD~1 HEAD --pathspec-from-file=-', UNSUPPORTED),
    ('git diff HEAD~1 HEAD --pathspec-file-nul', UNSUPPORTED),
], repo_dir)
`);
});

test('git grep count and list flags (-c, -l) judge through git adapter and both entry scripts (#1902)', () => {
  python(String.raw`
repo_dir = repo(base, 'grep-flags-1902', ['src/a.js', 'README.md', '.env'])
write(repo_dir, 'untracked.txt', 'PAT\n')
os.chdir(repo_dir)
abs_file = os.path.join(repo_dir, 'untracked.txt')
abs_env = os.path.join(repo_dir, '.env')

check([
    ('git grep -c PAT -- src/a.js', v.ALLOW),
    ('git grep -l PAT -- src/a.js', v.ALLOW),
    ('git grep --count PAT -- src/a.js', v.ALLOW),
    ('git grep --files-with-matches PAT -- src/a.js', v.ALLOW),
    ('git grep --no-index --name-only PAT -- untracked.txt', v.ALLOW),
    ('git grep -L PAT -- src/a.js', v.ALLOW),
    ('git grep --no-index --files-without-match PAT -- untracked.txt', v.ALLOW),
    ('git grep -q PAT -- src/a.js', v.ALLOW),
    ('git grep --no-index --quiet PAT -- untracked.txt', v.ALLOW),
    ('git grep --no-index -c PAT -- untracked.txt', v.ALLOW),
    ("git grep --no-index -l -E 'a|b' -- untracked.txt", v.ALLOW),
    ('git -C %s grep -n --no-index -c PAT -- untracked.txt' % repo_dir, v.ALLOW),
    ('git grep -c PAT --no-index -- %s' % abs_file, v.ALLOW),
    ('git grep --untracked -c PAT -- src/a.js', v.ALLOW),
    ('git grep -c PAT -- .env', v.PROTECTED),
    ('git grep -l PAT -- .env', v.PROTECTED),
    ('git grep -q PAT -- .env', v.PROTECTED),
    ('git grep --no-index -c PAT -- .env', v.PROTECTED),
    ("git grep --no-index -l -E 'a|b' -- .env", v.PROTECTED),
    ('git -C %s grep -n --no-index -c PAT -- .env' % repo_dir, v.PROTECTED),
    ('git grep -c PAT --no-index -- %s' % abs_env, v.PROTECTED),
    ('git grep --no-index -c PAT', v.RECURSIVE_UNPROVEN),
    ('git grep --untracked -c PAT', v.RECURSIVE_UNPROVEN),
    ('git bisect run cat .env', v.PROTECTED),
    ("git submodule foreach 'cat .env'", v.PROTECTED),
    # Option A regression rows pinning develop behavior for non---no-index/--untracked git grep
    ('cd src && git grep -c PAT -- a.js', v.ALLOW),
    ("git grep -l PAT -- '*.js'", v.ALLOW),
    ('for r in main HEAD; do git grep -l PAT $r -- src; done', v.ALLOW),
], repo_dir)

unsupported = analyze('git grep --no-index -c --bogus PAT -- untracked.txt', [], repo_dir)
assert unsupported.kind == v.UNSUPPORTED, unsupported
assert 'git grep option' in unsupported.message(), unsupported.message()
`);

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-1902-')));
  try {
    fs.writeFileSync(path.join(dir, 'ordinary.txt'), 'PAT\n');
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1\n');
    const gitInit = (args) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
    };
    gitInit(['init', '-q', '-b', 'main']);
    gitInit(['config', 'user.email', 't@e']);
    gitInit(['config', 'user.name', 't']);
    gitInit(['add', 'ordinary.txt', '.env']);
    gitInit(['commit', '-q', '-m', 'init']);
    fs.writeFileSync(path.join(dir, 'untracked.txt'), 'PAT\n');

    const absFile = path.join(dir, 'untracked.txt');
    const absEnv = path.join(dir, '.env');
    for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
      for (const command of [
        'git grep --no-index -c PAT -- untracked.txt',
        "git grep --no-index -l -E 'a|b' -- untracked.txt",
        `git -C ${dir} grep -n --no-index -c PAT -- untracked.txt`,
        `git grep -c PAT --no-index -- ${absFile}`,
        'git grep -c PAT -- ordinary.txt',
        'git grep -l PAT -- ordinary.txt',
      ]) {
        const res = runHook(hook, { cwd: dir, payload: { tool_input: { command } } });
        assert.strictEqual(res.status, 0, `${hook}: ${command}: ${res.stderr}`);
      }
      for (const command of [
        'git grep --no-index -c PAT -- .env',
        "git grep --no-index -l -E 'a|b' -- .env",
        `git -C ${dir} grep -n --no-index -c PAT -- .env`,
        `git grep -c PAT --no-index -- ${absEnv}`,
        'git grep --no-index -c PAT',
        'git grep -c PAT -- .env',
        'git bisect run cat .env',
        "git submodule foreach 'cat .env'",
      ]) {
        const res = runHook(hook, { cwd: dir, payload: { tool_input: { command } } });
        assert.strictEqual(res.status, 2, `${hook}: ${command}: ${res.stderr}`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

run('credential-git');
