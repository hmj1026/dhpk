'use strict';

// #2475: a git read is allowed without a listing when no repository that the
// command can reach holds a protected name in its index or history. One Python
// process builds the fixtures and judges every case; each case is one test.
const { test, run, assert } = require('./_lib/tinytest');
const { ROOT } = require('./_lib/hookharness');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const PRELUDE = String.raw`
import atexit, glob, json, os, shutil, stat, subprocess, tempfile, traceback
import credential_policy, credential_scan
from credential_policy import analyze
import credential_verdict as v

credential_policy.MAX_SECONDS = 60.0
credential_scan.MAX_SECONDS = 60.0

def mk():
    path = os.path.realpath(tempfile.mkdtemp())
    atexit.register(shutil.rmtree, path, True)
    return path

base = mk()
XDG = mk()
os.environ['XDG_CACHE_HOME'] = XDG
CACHE = os.path.join(XDG, 'dhpk', 'credential-reach')
ENV = dict(os.environ, GIT_AUTHOR_NAME='t', GIT_AUTHOR_EMAIL='t@e', GIT_COMMITTER_NAME='t',
           GIT_COMMITTER_EMAIL='t@e', GIT_CONFIG_NOSYSTEM='1', HOME=mk())
RESULTS = {}

def case(name):
    def record(body):
        try:
            body()
            RESULTS[name] = None
        except Exception:
            RESULTS[name] = traceback.format_exc(limit=-3)
        finally:
            os.environ['XDG_CACHE_HOME'] = XDG
            settle()
    return record

def git(repo, *args):
    return subprocess.run(['git', *args], cwd=repo, env=ENV, capture_output=True, text=True, check=True).stdout.strip()

def write(repo, rel, text='synthetic\n'):
    full = os.path.join(repo, rel)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, 'w') as handle:
        handle.write(text)

def commit(repo, rel):
    write(repo, rel)
    git(repo, 'add', '-f', rel)
    git(repo, 'commit', '-q', '-m', 'add')

def drop(repo, rel):
    git(repo, 'rm', '-q', rel)
    git(repo, 'commit', '-q', '-m', 'drop')

def repo():
    root = os.path.join(mk(), 'repo')
    os.makedirs(root)
    git(root, 'init', '-q', '-b', 'main')
    write(root, 'docs/a.md')
    write(root, 'src/a.js')
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'init')
    return root

BUILDS = []

class Popen(subprocess.Popen):
    # Keeps each detached build, so that a case can wait for it to exit.
    def __init__(self, args, *rest, **options):
        super().__init__(args, *rest, **options)
        if any(str(word).endswith('credential_reach.py') for word in args):
            BUILDS.append(self)

subprocess.Popen = Popen

def settle():
    for build in BUILDS:
        build.wait(timeout=30)

def judge(command, cwd, patterns=()):
    os.chdir(cwd)
    return analyze(command, list(patterns), cwd)

def warm(root, patterns=()):
    # The listing blocks this form, so the guard asks the reach and starts a build.
    judge('cd %s && git log -p' % root, root, patterns)
    settle()

def base_kind(command, cwd):
    # A cache directory that cannot be made gives the verdict without the reach rule.
    os.environ['XDG_CACHE_HOME'] = '/dev/null'
    try:
        return judge(command, cwd).kind
    finally:
        os.environ['XDG_CACHE_HOME'] = XDG

def shapes(root):
    return (
        "cd %s && git status --short; git grep -n word -- 'docs/a*'; git log -p -1" % root,
        'cd %s 2>/dev/null; echo a; git -C %s log -p -3; true' % (root, root),
        "git -C %s grep -n word -- 'docs/*'" % root,
        'echo start && cd %s && git diff HEAD | head -5' % root,
    )

def allowed(commands, cwd, patterns=()):
    failures = ['%s: %s' % (c, r.message()) for c, r in ((c, judge(c, cwd, patterns)) for c in commands) if not r.allowed]
    assert not failures, '\n'.join(failures)

def blocked(commands, cwd):
    # The first round starts any build; the second one judges with its answer.
    for _ in range(2):
        failures = [c for c in commands if judge(c, cwd).allowed]
        assert not failures, 'allowed: ' + '\n'.join(failures)
        settle()

session = repo()
warm(session)
`;

// Allowed with a warm cache in a clean repository.
const CLEAN = [
  ['a command with several segments', String.raw`
    root = repo(); warm(root); allowed([shapes(root)[0], shapes(root)[3]], session)`],
  ['git -C with an absolute path after a cd', String.raw`
    root = repo(); warm(root); other = mk()
    allowed([shapes(root)[1], 'cd %s; git -C %s/src log -p' % (other, root)], session)`],
  ['a pathspec with a glob', String.raw`
    root = repo(); warm(root); warm(session)
    allowed([shapes(root)[2], "git log -p -- 'src/*.js'", "git grep -n x -- '*.md'", 'git show HEAD -- "docs/*"'], session)`],
  ['two cd targets and a directory outside any repository', String.raw`
    root = repo(); warm(root)
    allowed(['cd %s && git log -p; cd %s; git show' % (root, mk())], session)`],
];

// A protected name anywhere that the command reaches keeps the block.
const dirty = (make) => String.raw`
    root = repo()
    ${make}
    blocked(shapes(root), session)`;
const DIRTY = [
  ['.env in the index', dirty("commit(root, '.env')")],
  ['.env staged with add -f', dirty("write(root, '.gitignore', '.env\\n'); write(root, '.env'); git(root, 'add', '-f', '.env')")],
  ['.env only in an old commit', dirty("commit(root, '.env'); drop(root, '.env')")],
  ['.env only in a merge commit', dirty(`git(root, 'checkout', '-qb', 'side'); commit(root, 'side'); git(root, 'checkout', '-q', 'main')
    commit(root, 'other'); git(root, 'merge', '-q', '--no-commit', 'side'); write(root, '.env'); git(root, 'add', '.env')
    git(root, 'commit', '-qm', 'merge'); drop(root, '.env')`)],
  ['.env only in a stash', dirty("write(root, '.env'); git(root, 'add', '.env'); git(root, 'stash', '-q')")],
  ['.env only in the reflog', dirty("commit(root, '.env'); git(root, 'reset', '-q', '--hard', 'HEAD~1')")],
  ['.env only in a linked worktree', String.raw`
    main = repo(); tree = os.path.join(mk(), 'linked'); git(main, 'worktree', 'add', '-q', '-b', 'linked', tree)
    write(tree, '.env'); git(tree, 'add', '-f', '.env'); warm(main)
    blocked(shapes(tree), session)`],
];

// Each command keeps the verdict of the base, in a clean repository with a warm cache.
const kept = (commands) => String.raw`
    root = repo(); warm(root); outside = mk(); write(outside, 'a/.env'); write(outside, 'b/x')
    a, b = os.path.join(outside, 'a'), os.path.join(outside, 'b')
    read = "git grep -n x -- 'docs/*'"
    for command in [${commands}]:
        expected, got = base_kind(command, root), judge(command, root).kind
        assert got == expected and got != v.ALLOW, (command, expected, got)`;
const KEPT = [
  ['an unknown reach', kept(`'cd src && git log -p', 'cd %s/missing && git log -p' % outside, 'cd && git log -p',
        'cd - ; git log -p', 'cd "$D" && git log -p', 'cd %s %s; git log -p' % (root, root),
        'pushd %s; %s' % (root, read), 'eval true; ' + read, 'source ./x; ' + read, '. ./x; ' + read,
        '"$RUN" x; ' + read, 'if true; then pushd /; ' + read + '; fi', 'export GIT_DIR=/x; ' + read,
        'git -C %s/missing log -p' % root`)],
  ['--no-index', kept(`"git grep --no-index -n x -- 'docs/*'", 'git diff --no-index %s %s' % (a, b)`)],
  ['--untracked', kept(`"git grep --untracked -n x -- 'docs/*'"`)],
  ['a wrapper', kept(`'cd %s; env git log -p' % root, 'cd %s; timeout 5 git log -p' % root`)],
  ['a remote command', kept(`'ssh host git -C %s log -p' % root`)],
  ['a dynamic -C', kept(`'git -C "$D" log -p'`)],
  ['git diff operands outside the repository', kept(`'git diff %s %s' % (a, b), 'cd %s; git diff %s %s' % (root, a, b),
        'git diff "$X" "$Y"'`)],
  ['git diff operands that the shell expands', String.raw`
    root = repo(); warm(root); home = mk(); write(home, 'other/.env'); write(home, 'other/x'); write(home, 'clean/x')
    previous = os.environ.get('HOME'); os.environ['HOME'] = home
    try:
        for command in ('git diff ~/other ~/clean', 'git diff ~/other/x ~/other/.en*', 'git -C %s/src diff ~/.. x' % root,
                        'git diff =ls =cat'):
            expected, got = base_kind(command, root), judge(command, root).kind
            assert got == expected and got != v.ALLOW, (command, expected, got)
    finally:
        os.environ['HOME'] = previous or ''`],
  ['a command substitution as a target',kept(`'git log -p -- "$(cat list)"'`)],
  ['a literal protected operand', kept(`'git log -p -- .env', 'cd %s; git show HEAD:.env' % root`)],
  ['a reach with no repository', String.raw`
    outside = mk(); write(outside, 'a/.env'); write(outside, 'b/x')
    blocked(['git diff %s/a %s/b' % (outside, outside), 'git diff', "git grep -n x -- 'a*'"], outside)`],
  ['diff.submodule=diff', String.raw`
    root = repo(); warm(root); git(root, 'config', 'diff.submodule', 'diff')
    assert judge('git log -p', root).kind == v.UNSUPPORTED`],
];

// Cache states. `read` is blocked on a cold cache and allowed after the build.
const cache = (body) => String.raw`
    root = repo(); read = 'cd %s; git log -p' % root
    before = set(glob.glob(os.path.join(CACHE, '*.json')))
    def cold_then_warm(patterns=()):
        first = judge(read, root, patterns)
        assert first.kind == v.RECURSIVE_UNPROVEN, first.message()
        settle()
        allowed([read], root, patterns)
    def own_files():
        return sorted(set(glob.glob(os.path.join(CACHE, '*.json'))) - before)
    def rewrite(text):
        [own] = own_files()
        with open(own, 'w') as handle:
            handle.write(text)
    ${body}`;
const CACHE_CASES = [
  ['a cold cache, then a private file', cache(`cold_then_warm()
    [own] = own_files()
    assert stat.S_IMODE(os.stat(own).st_mode) == 0o600 and stat.S_IMODE(os.stat(CACHE).st_mode) == 0o700`)],
  ['a broken cache file', cache(`cold_then_warm()
    for text in ('not json', '[]', json.dumps({'version': 0, 'tips': []}), json.dumps({'version': 1, 'tips': ['--all']})):
        rewrite(text)
        cold_then_warm()`)],
  ['a cache file that others can write', cache(`cold_then_warm()
    [own] = own_files(); os.chmod(own, 0o666)
    cold_then_warm()
    assert stat.S_IMODE(os.stat(own).st_mode) == 0o600`)],
  ['a cache that cannot be written', cache(`write(root, 'blocker')
    os.environ['XDG_CACHE_HOME'] = os.path.join(root, 'blocker')
    for _ in range(2):
        assert judge(read, root).kind == v.RECURSIVE_UNPROVEN`)],
  ['a tip that is gone', cache(`cold_then_warm()
    rewrite(json.dumps({'version': 1, 'tips': ['0' * 40]}))
    cold_then_warm()`)],
  ['another pattern set', cache(`cold_then_warm()
    cold_then_warm(['*.secret'])
    assert len(own_files()) == 2`)],
  ['a new commit after the build', cache(`cold_then_warm()
    commit(root, 'docs/new.md')
    allowed([read], root)
    commit(root, '.env'); drop(root, '.env')
    blocked([read], root)`)],
  ['a shallow history, then unshallowed', String.raw`
    origin = repo(); commit(origin, '.env'); drop(origin, '.env'); root = os.path.join(mk(), 'clone')
    git(origin, 'clone', '-q', '--depth', '1', 'file://' + origin, root)
    warm(root)
    assert not judge('cd %s && git log -p' % root, root).allowed
    git(root, 'fetch', '-q', '--unshallow')
    blocked(['cd %s && git log -p' % root], root)`],
  ['a record of a complete repository, which a shallow one does not extend', cache(`origin = root
    root = os.path.join(mk(), 'clone'); git(origin, 'clone', '-q', 'file://' + origin, root)
    read = 'cd %s; git log -p' % root
    cold_then_warm()
    [own] = own_files()
    with open(own) as handle:
        record = handle.read()
    commit(origin, '.env'); drop(origin, '.env')
    git(root, 'fetch', '-q', '--depth', '1', 'origin', 'main'); git(root, 'reset', '-q', '--hard', 'FETCH_HEAD')
    started = len(BUILDS)
    assert judge(read, root).kind == v.RECURSIVE_UNPROVEN
    assert len(BUILDS) == started
    with open(own) as handle:
        assert handle.read() == record
    git(root, 'fetch', '-q', '--unshallow')
    blocked([read], root)`)],
  ['a build that fails, which is not started again at once', String.raw`
    origin = repo(); git(origin, 'config', 'uploadpack.allowFilter', 'true'); commit(origin, 'docs/b.md')
    root = os.path.join(mk(), 'partial')
    git(origin, 'clone', '-q', '--filter=tree:0', 'file://' + origin, root)
    read = 'cd %s && git log -p' % root
    started = len(BUILDS)
    for _ in range(3):
        assert judge(read, root).kind == v.RECURSIVE_UNPROVEN
        settle()
    assert len(BUILDS) == started + 1, len(BUILDS) - started
    for marker in glob.glob(os.path.join(CACHE, '*.failed')):
        os.utime(marker, (0, 0))
    assert judge(read, root).kind == v.RECURSIVE_UNPROVEN
    assert len(BUILDS) == started + 2`],
  ['a lock, which stops a second build until it is stale',cache(`cold_then_warm()
    [own] = own_files(); os.unlink(own)
    with open(own + '.lock', 'w'):
        pass
    started = len(BUILDS)
    assert judge(read, root).kind == v.RECURSIVE_UNPROVEN
    assert len(BUILDS) == started
    os.utime(own + '.lock', (0, 0))
    cold_then_warm()`)],
];

const GROUPS = [['clean repository allows', CLEAN], ['stays blocked with', DIRTY],
  ['keeps the base verdict for', KEPT], ['cache', CACHE_CASES]];
const CASES = GROUPS.flatMap(([group, cases]) => cases.map(([name, body]) => [`${group}: ${name}`, body]));

const script = PRELUDE
  + CASES.map(([name, body], index) => `\n@case(${JSON.stringify(name)})\ndef case_${index}():${body}\n`).join('')
  + '\nprint(json.dumps(RESULTS))\n';
const python = spawnSync('python3', ['-B', '-c', script], {
  env: { ...process.env, PYTHONPATH: path.join(ROOT, 'scripts/hooks/_lib') }, encoding: 'utf8', timeout: 120000,
});
const results = python.status === 0 ? JSON.parse(python.stdout.trim().split('\n').pop()) : null;

for (const [name] of CASES) {
  test(name, () => {
    assert.ok(results, `${python.error || ''}${python.stderr}`);
    assert.strictEqual(results[name], null, results[name]);
  });
}

run('credential-git-reach');
