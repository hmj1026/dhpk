"""Reach of a git read: does any repository it can open hold a Protected Path (#2475)?

The reach of a command is the session directory and every literal absolute `cd`
target; order and connectors do not matter. A git read is clean when, in every
reach directory joined with its `-C` parts, no name in the index, in the HEAD
tree, or in the history of all refs and reflogs is protected. The index and the
HEAD tree are read each time; the history answer is cached as the tips that were
walked and are clean. Every doubt returns False, which keeps the listing verdict.
"""

import json
import os
import re
import stat
import sys
import time

if __name__ == '__main__':
    # The detached build runs with -I, which leaves the script directory off the path.
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from credential_expand import _expands_tilde
from credential_git import DIFF_FLAGS, _Error, _Limit, _git, _git_optional

VERSION = 1
# A build that failed is not started again before this time.
RETRY_SECONDS = 3600
BUILD_SECONDS = 120.0
# A lock older than every build belongs to a build that died.
LOCK_STALE_SECONDS = 300
# A history with a protected name is walked again after this time: a ref can be deleted.
DIRTY_SECONDS = 86400
# -m: names that exist only in a merge or stash commit are otherwise not listed.
WALK = ['log', '--all', '--reflog', '--stdin', '-m', '--root', '--no-renames', '--name-only', '--format=%x01%H %P',
        '-z', DIFF_FLAGS]
HEADER = re.compile(r'^\x01([0-9a-f]{40,64})((?: [0-9a-f]{40,64})*) ?$')
OBJECT_NAME = re.compile(r'^[0-9a-f]{40,64}$')


def add_target(reach, rest):
    """Add the target of a `cd` to the reach; `rest` holds the tokens after the word.

    None means unknown: the reach already was, the `cd` has another form than one
    literal absolute path, or the directory does not exist.
    """
    if reach is None:
        return None
    words, redirect = [], False
    for token in rest:
        if token.operator:
            if token.value in (';', '&&', '||', '|', '|&', '(', ')', ';;', '&', '&!'):
                break
            redirect = True
        elif redirect:
            redirect = False
        elif not token.descriptor:
            words.append(token)
    if len(words) != 1:
        return None
    word = words[0]
    if (word.dynamic or word.glob or word.substitution or word.unresolved or word.bare or word.parts is not None
            or not word.value.startswith('/')):
        return None
    # The shell resolves `..` in a `cd` target by text.
    target = os.path.normpath(word.value)
    return reach + (target,) if os.path.isdir(target) else None


def clean(reach, plan, patterns, seconds, memo):
    """True when no repository that the git Read Plan can open holds a protected name."""
    listing = plan.listing
    # A plan without a listing, such as `git blame`, has no `-C` parts to join.
    if reach is None or listing is None or os.environ.get('GIT_DIR') or os.environ.get('GIT_WORK_TREE'):
        return False
    # A command substitution as a target stays ambiguous; the plan keeps only its text.
    if any(token.dynamic and ('$(' in token.value or '`' in token.value) for token in plan.targets):
        return False
    deadline = time.monotonic() + seconds
    diff = bool(listing.steps) and listing.steps[0][0] == 'diff'
    result, repositories = True, False
    try:
        for directory in dict.fromkeys(reach):
            # Join without normpath: the kernel resolves `..` after a link as git does.
            workdir = os.path.join(directory, *listing.directories)
            if workdir not in memo:
                memo[workdir] = _repository(workdir, patterns, deadline)
            top, safe = memo[workdir]
            repositories = repositories or top is not None
            # Every member is judged, so one command starts the builds for all of them.
            result = result and safe and not (diff and _reads_filesystem(plan, directory, top))
    except (_Limit, _Error, OSError, ValueError):
        return False
    # With no repository in the reach, a git read fails or compares files; the listing verdict stays.
    return result and repositories


def _reads_filesystem(plan, directory, top):
    """True when `git diff` may compare paths as with --no-index: outside a repository, or a path outside it."""
    # The listing step holds the operands as written; a target is joined with `-C` and normalized, which can
    # remove a `~`. Braces are already split into one plan for each alternative.
    words = [word for word in plan.listing.steps[0][2:] if not word.startswith('-')]
    # The shell replaces `~` and, in zsh, a leading `=`; git gets another path than this text.
    if any(word.startswith('=') or _expands_tilde(word) for word in words):
        return True
    if top is None:
        return bool(words)
    dynamic = {token.value for token in plan.targets if token.dynamic}
    base = os.path.join(directory, *plan.listing.directories)
    for word in words:
        if word in dynamic:
            if len(plan.targets) > 1:
                return True
            continue
        path = os.path.join(base, word)
        for resolved in (os.path.normpath(path), os.path.realpath(path)):
            if resolved != top and not resolved.startswith(os.path.join(top, '')):
                return True
    return False


def _outside_repositories(workdir):
    current = os.path.realpath(workdir)
    while True:
        for marker in ('.git', 'HEAD'):
            try:
                os.lstat(os.path.join(current, marker))
                return False
            except (FileNotFoundError, NotADirectoryError):
                pass
        parent = os.path.dirname(current)
        if parent == current:
            return True
        current = parent


def _names(output):
    return (name for name in output.decode('utf-8', 'surrogateescape').split('\0') if name)


def _repository(workdir, patterns, deadline):
    """`(toplevel, clean)` of one reach directory; the toplevel is None outside every repository."""
    if not os.path.isdir(workdir):
        raise _Error()
    if _outside_repositories(workdir):
        return None, True
    # A bare repository has no toplevel; git fails and the listing verdict stays.
    head = _git(workdir, ['rev-parse', '--show-toplevel', '--git-common-dir', '--is-shallow-repository'], deadline)
    top, common, shallow = head.decode('utf-8', 'surrogateescape').strip('\n').split('\n')
    # A walk ends at a shallow boundary, so a recorded tip would not mean that everything behind it was walked.
    if shallow != 'false':
        return top, False
    common = os.path.realpath(os.path.join(workdir, common))
    # diff.submodule=diff prints files that no name of this repository shows.
    setting = _git_optional(workdir, ['config', '--get', 'diff.submodule'], deadline, overrides=False)
    if setting and setting.strip() == b'diff':
        return top, False
    names = set(_names(_git(top, ['ls-files', '-z', '--full-name'], deadline)))
    if _git_optional(top, ['rev-parse', '-q', '--verify', 'HEAD^{tree}'], deadline):
        names.update(_names(_git(top, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', 'HEAD'], deadline)))
    if _protects(names, patterns, top):
        return top, False
    return top, _history_clean(top, common, patterns, deadline)


def _protects(names, patterns, top):
    import credential_policy as policy
    # A pattern with a slash needs the whole path; a basename pattern needs each basename once.
    if any('/' in pattern for pattern in patterns):
        return any(policy.protected(os.path.join(top, name), patterns, top) for name in names)
    basenames = {name.rsplit('/', 1)[-1] for name in names}
    return any(policy.protected(name, patterns, top) for name in basenames)


def _cache_directory():
    root = os.environ.get('XDG_CACHE_HOME', '')
    if not os.path.isabs(root):
        root = os.path.expanduser('~/.cache')
    return os.path.join(root, 'dhpk', 'credential-reach')


def _cache_path(top, common, patterns):
    import hashlib
    import credential_policy as policy
    # A pattern with a slash can match the directory of one linked worktree and not of another.
    scope = top if any('/' in pattern for pattern in patterns) else ''
    key = json.dumps([common, scope, policy.DEFAULTS, sorted(policy.TEMPLATES), sorted(set(patterns))])
    return os.path.join(_cache_directory(), hashlib.sha256(key.encode('ascii')).hexdigest() + '.json')


def _trusted(info):
    return info.st_uid == os.getuid() and not info.st_mode & 0o022


def _load(path):
    """The cache record and its age, or None when there is no usable file."""
    try:
        directory = os.lstat(os.path.dirname(path))
        if not stat.S_ISDIR(directory.st_mode) or not _trusted(directory):
            return None
        with open(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or not _trusted(info):
                return None
            record = json.loads(source.read())
        if record['version'] != VERSION:
            return None
        tips = record.get('tips', [])
        if not record.get('dirty') and not all(OBJECT_NAME.match(tip) for tip in tips):
            return None
        return record, time.time() - info.st_mtime
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
        return None


def _save(path, record):
    import tempfile
    handle, temporary = tempfile.mkstemp(dir=os.path.dirname(path), suffix='.tmp')
    try:
        with open(handle, 'w') as target:
            json.dump(dict(record, version=VERSION), target)
        os.replace(temporary, path)
    finally:
        if os.path.lexists(temporary):
            os.unlink(temporary)


def _walk(top, path, tips, patterns, deadline):
    """Walk the history behind `tips`, record the answer, and return True when it is clean."""
    output = _git(top, WALK, deadline, stdin=''.join('^%s\n' % tip for tip in tips).encode('ascii'))
    commits, parents, names = [], set(), set()
    for item in _names(output):
        header = HEADER.match(item)
        if header:
            commits.append(header.group(1))
            parents.update(header.group(2).split())
        else:
            names.add(item.lstrip('\n'))
    if _protects(names, patterns, top):
        _save(path, {'dirty': True})
        return False
    if commits:
        heads = set(commits) - parents
        _save(path, {'tips': sorted(heads.union(tips) - parents)})
    elif not os.path.exists(path):
        _save(path, {'tips': list(tips)})
    return True


def _history_clean(top, common, patterns, deadline):
    path = _cache_path(top, common, patterns)
    loaded = _load(path)
    if loaded:
        record, age = loaded
        if record.get('dirty'):
            if age > DIRTY_SECONDS:
                _start_build(top, path, patterns)
            return False
        try:
            return _walk(top, path, record.get('tips', []), patterns, deadline)
        except _Error:
            # A tip is gone: the record cannot be used again.
            os.unlink(path)
        except _Limit:
            pass
    _start_build(top, path, patterns)
    return False


def _lock(path):
    lock = path + '.lock'
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    try:
        if time.time() - os.lstat(lock).st_mtime > LOCK_STALE_SECONDS:
            os.unlink(lock)
    except FileNotFoundError:
        pass
    os.close(os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
    return lock


def _start_build(top, path, patterns):
    """Start one detached build; a failure to start is not an error of the command."""
    # Without os.getuid no cache file is trusted, so a build would be of no use.
    if not hasattr(os, 'getuid'):
        return
    try:
        if time.time() - os.lstat(path + '.failed').st_mtime < RETRY_SECONDS:
            return
    except OSError:
        pass
    try:
        lock = _lock(path)
    except OSError:
        return
    import subprocess
    try:
        # No handle of the hook goes to the child, and -B keeps the plugin directory free of .pyc files.
        subprocess.Popen([sys.executable, '-I', '-S', '-B', os.path.abspath(__file__), top, path, json.dumps(patterns)],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         cwd='/', start_new_session=True)
    except (OSError, ValueError):
        os.unlink(lock)


def _rebuild(top, path, patterns):
    deadline = time.monotonic() + BUILD_SECONDS
    loaded = _load(path)
    if loaded and not loaded[0].get('dirty'):
        try:
            _walk(top, path, loaded[0].get('tips', []), patterns, deadline)
            return
        except _Error:
            pass
    # An unusable record must not stay, also when it says clean for an old state.
    if os.path.lexists(path):
        os.unlink(path)
    _walk(top, path, [], patterns, deadline)


def build(top, path, patterns):
    failed = path + '.failed'
    try:
        try:
            _rebuild(top, path, patterns)
        except Exception:
            os.close(os.open(failed, os.O_WRONLY | os.O_CREAT, 0o600))
            os.utime(failed)
            raise
        if os.path.lexists(failed):
            os.unlink(failed)
    finally:
        os.unlink(path + '.lock')


if __name__ == '__main__':
    build(sys.argv[1], sys.argv[2], json.loads(sys.argv[3]))
