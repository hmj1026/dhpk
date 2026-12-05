"""(#1682, ADR 0046) Exact command shapes the Bash guard may allow when its general analysis blocks them.

A shape matches only when the whole command text is one of three fixed forms. Two parsers must agree:
a strict word splitter over a small character set (it keeps the quoting the lexer drops) and the
credential lexer (`credential_shell.lex`). Any disagreement, lexer residue, expansion, substitution,
redirect, comment, extra token, or unexpected byte means no shape, and develop's analysis decides.

- GLOB_READ:      [cd ABS &&] READER FLAGS [PATTERN] OPERANDS [| TAIL]
- CD_LISTING:     cd ABS && git grep FLAGS PATTERN -- PATHSPEC...  |  cd ABS && git ls-files -- PATHSPEC...
- RUNNER_HEREDOC: RUNNER [-] <<'DELIM' NEWLINE body NEWLINE DELIM [NEWLINE]

A match is not an allow: `shape_allows` proves each GLOB_READ and CD_LISTING instance safe against the
filesystem and the credential policy. A RUNNER_HEREDOC body is interpreter code, so the gates judge only
the runner line.
"""

import os
import posixpath
import shlex
import stat
import time
from dataclasses import dataclass

import credential_policy
from credential_shell import lex

GLOB_READ = 'glob-read'
CD_LISTING = 'cd-listing'
RUNNER_HEREDOC = 'runner-heredoc'

# Word kinds of the strict splitter.
PLAIN = 'plain'
GLOB = 'glob'
QUOTED = 'quoted'
OP = 'op'

PLAIN_CHARS = frozenset('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-/+,%')
WILDCARDS = frozenset('*?')
# Inside a quoted pattern: printable ASCII without expansion, escape, or history characters.
QUOTED_FORBIDDEN = frozenset('$`\\!')
DELIM_CHARS = frozenset('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_')
OPERATORS = ('&&', '|')

READERS = ('cat', 'head', 'tail', 'wc', 'grep')
SWITCHES = {
    'cat': frozenset(('-n',)),
    'head': frozenset(),
    'tail': frozenset(),
    'wc': frozenset(('-l', '-w', '-c')),
    'grep': frozenset(('-n', '-i', '-l', '-c', '-H', '-h', '-F', '-E', '-w')),
}
COUNT_OPTIONS = {'head': ('-n', '-c'), 'tail': ('-n', '-c')}
TAILS = (('head', '-n', None), ('tail', '-n', None), ('wc', '-l'), ('sort',), ('uniq',))
GIT_GREP_SWITCHES = frozenset(('-n', '-i', '-l', '-c', '-w', '-F', '-E'))
RUNNERS = {'python3': True, 'python': True, 'node': False}  # value: a lone `-` is accepted

MATCH_CAP = 256
DEADLINE_SECONDS = 0.3
NAME_MAX = 255
MESSAGE_MATCH_CAP = 32


@dataclass(frozen=True)
class Shape:
    kind: str
    # directory the command runs in (the leading `cd` target, else the session cwd)
    cwd: str
    # GLOB_READ / CD_LISTING: the (value, kind) words after the leading `cd ABS &&`
    words: tuple = ()
    # RUNNER_HEREDOC: the runner line without the here-document, judged by the gates
    head: str = ''
    # RUNNER_HEREDOC: the interpreter code, checked like a `-c` code string
    body: str = ''


def match_shape(command, cwd):
    """Return the Shape the whole command text has, or None."""
    if not isinstance(command, str) or not command or '\x00' in command or '\r' in command:
        return None
    try:
        if '\n' in command:
            return _runner_heredoc(command, cwd)
        return _word_shape(command, cwd)
    except (ValueError, OSError):
        return None


def shape_allows(shape, patterns):
    """True only when the shape instance is proved safe; any doubt is False (develop then decides)."""
    try:
        if shape.kind == RUNNER_HEREDOC:
            return True
        if shape.kind == GLOB_READ:
            return _glob_read_allows(shape, patterns)
        if shape.kind == CD_LISTING:
            return _cd_listing_allows(shape, patterns)
    except (ValueError, OSError, RecursionError):
        return False
    return False


def _is_plain_entry(name):
    return name.isascii() and not any(c in '*?[]\\' for c in name)


def validated_glob_paths(operand, cwd, patterns):
    """Return bounded literal paths for a block message, or None when proof is incomplete."""
    if not isinstance(operand, str) or not isinstance(cwd, str) or not os.path.isabs(cwd):
        return None
    if (not os.path.isdir(cwd) or operand.startswith('~') or
            not _relative_path(operand) or not any(c in WILDCARDS for c in operand)):
        return None
    if any(c in '[]\\' for c in operand):
        return None
    parts = operand.split('/')
    name_pattern = parts[-1]
    if any(c in WILDCARDS for part in parts[:-1] for c in part) or '**' in name_pattern or len(name_pattern) > NAME_MAX:
        return None
    try:
        root = os.path.realpath(cwd)
        deadline = time.monotonic() + DEADLINE_SECONDS
        found = _expand(operand, cwd, root, patterns, deadline, [MATCH_CAP])
    except (OSError, ValueError, RecursionError):
        return None
    if found is None or len(found) > MESSAGE_MATCH_CAP:
        return None
    if any(not path or not _is_plain_entry(posixpath.basename(path)) or not all(char.isprintable() for char in path)
           for path in found):
        return None
    return tuple(sorted(found))


# ---------------------------------------------------------------------------
# Strict splitter cross-checked against the credential lexer
# ---------------------------------------------------------------------------

def _classify(word):
    if word in OPERATORS:
        return word, OP
    if word[0] in '\'"':
        quote = word[0]
        inner = word[1:-1]
        if len(word) < 3 or word[-1] != quote or quote in inner:
            return None
        if any(c in QUOTED_FORBIDDEN or not ' ' <= c <= '~' for c in inner):
            return None
        return inner, QUOTED
    if all(c in PLAIN_CHARS for c in word):
        return word, PLAIN
    if all(c in PLAIN_CHARS or c in WILDCARDS for c in word):
        return word, GLOB
    return None


def _split(text):
    """(value, kind) words of a single-space-separated line, or None."""
    words = []
    for raw in text.split(' '):
        if not raw:
            return None
        word = _classify(raw)
        if word is None:
            return None
        words.append(word)
    return words


def _lexer_agrees(text, words):
    """The credential lexer must see exactly these words: same values, operators, and glob flags."""
    try:
        lexed = lex(text)
    except ValueError:
        return False
    if lexed.bodies or lexed.executed_bodies or len(lexed.tokens) != len(words):
        return False
    for token, (value, kind) in zip(lexed.tokens, words):
        if token.value != value or token.operator != (kind == OP) or token.glob != (kind == GLOB):
            return False
        if token.dynamic or token.substitution or token.bare or token.parts is not None:
            return False
        if token.unresolved or token.residue or token.descriptor:
            return False
    return True


def _word_shape(command, cwd):
    first = command.split(' ', 1)[0]
    if first != 'cd' and first not in READERS:
        return None
    words = _split(command)
    if not words or not _lexer_agrees(command, words):
        return None
    rest = words
    if words[0] == ('cd', PLAIN):
        if len(words) < 4 or words[2] != ('&&', OP) or words[1][1] != PLAIN:
            return None
        cwd = _cd_target(words[1][0])
        if cwd is None:
            return None
        rest = words[3:]
        if rest[0] == ('git', PLAIN):
            return Shape(CD_LISTING, cwd, tuple(rest)) if _parse_listing(rest) else None
    if _parse_glob_read(rest) is None:
        return None
    return Shape(GLOB_READ, cwd, tuple(rest))


def _cd_target(path):
    """A plain absolute existing searchable directory without `.`/`..`/empty segments, else None."""
    if not path.startswith('/') or path == '/':
        return None
    parts = path[1:].split('/')
    if any(part in ('', '.', '..') for part in parts):
        return None
    if not os.path.isdir(path) or not os.access(path, os.X_OK):
        return None
    return path


# ---------------------------------------------------------------------------
# Grammar
# ---------------------------------------------------------------------------

def _is_digits(text):
    return text.isdigit() and text.isascii()


def _digits(word):
    return word[1] == PLAIN and _is_digits(word[0])


def _parse_pattern(words, i):
    """A quoted pattern not starting with `-`, or `-e` plus one; returns (pattern, next index) or None."""
    if i < len(words) and words[i] == ('-e', PLAIN):
        i += 1
    if i >= len(words) or words[i][1] != QUOTED or words[i][0].startswith('-'):
        return None
    return words[i][0], i + 1


def _relative_path(value):
    """Plain relative path: no leading `/` or `-`, no empty, `.` or `..` segment."""
    if value.startswith(('/', '-')):
        return False
    return all(part not in ('', '.', '..') for part in value.split('/'))


def _parse_flags(words, name):
    """Leading flags of a reader; returns (flags, next index) or None."""
    i = 1
    flags = []
    while i < len(words) and words[i][1] == PLAIN and words[i][0].startswith('-'):
        value = words[i][0]
        if value in SWITCHES[name]:
            flags.append(value)
            i += 1
            continue
        option = value[:2]
        if option not in COUNT_OPTIONS.get(name, ()):
            break
        if len(value) > 2:
            if not _is_digits(value[2:]):
                return None
            flags.append(value)
            i += 1
            continue
        if i + 1 >= len(words) or not _digits(words[i + 1]):
            return None
        flags += [value, words[i + 1][0]]
        i += 2
    return flags, i


def _operands_ok(operands):
    """At least one glob; plain relative paths; one directory level with wildcards only in the last segment."""
    if not operands or not any(kind == GLOB for _, kind in operands):
        return False
    if any(not _relative_path(value) for value, _ in operands):
        return False
    return not any(kind == GLOB and ('**' in value or any(c in WILDCARDS for c in value.rpartition('/')[0]))
                   for value, kind in operands)


def _tail_words_ok(words, i):
    """No tail, or `| FORM` from the fixed tail list; returns the tail tuple or None."""
    if i >= len(words):
        return ()
    if words[i] != ('|', OP):
        return None
    tail = tuple(value for value, _ in words[i + 1:])
    if not all(kind == PLAIN for _, kind in words[i + 1:]) or not _tail_ok(tail):
        return None
    return tail


def _parse_glob_read(words):
    """Return (reader, flags, pattern, operands, tail) or None."""
    reader = words[0]
    if reader[1] != PLAIN or reader[0] not in READERS:
        return None
    name = reader[0]
    parsed_flags = _parse_flags(words, name)
    if parsed_flags is None:
        return None
    flags, i = parsed_flags
    pattern = None
    if name == 'grep':
        parsed = _parse_pattern(words, i)
        if parsed is None:
            return None
        pattern, i = parsed
    operands = []
    while i < len(words) and words[i][1] in (PLAIN, GLOB):
        operands.append(words[i])
        i += 1
    if not _operands_ok(operands):
        return None
    tail = _tail_words_ok(words, i)
    if tail is None:
        return None
    return name, flags, pattern, operands, tail


def _tail_ok(tail):
    for form in TAILS:
        if len(form) != len(tail):
            continue
        if all(expected is None and _is_digits(part) or part == expected
               for expected, part in zip(form, tail)):
            return True
    return False


def _parse_listing(words):
    """`git grep FLAGS PATTERN -- PATHSPEC...` or `git ls-files -- PATHSPEC...`; returns pathspecs or None."""
    if len(words) < 4 or words[1][1] != PLAIN:
        return None
    sub = words[1][0]
    i = 2
    if sub == 'grep':
        while i < len(words) and words[i][1] == PLAIN and words[i][0] in GIT_GREP_SWITCHES:
            i += 1
        parsed = _parse_pattern(words, i)
        if parsed is None:
            return None
        i = parsed[1]
    elif sub != 'ls-files':
        return None
    if i >= len(words) or words[i] != ('--', PLAIN):
        return None
    paths = words[i + 1:]
    if not paths or any(kind != PLAIN or not _relative_path(value) for value, kind in paths):
        return None
    return [value for value, _ in paths]


def _runner_heredoc(command, cwd):
    text = command[:-1] if command.endswith('\n') else command
    head, _, rest = text.partition('\n')
    words = head.split(' ')
    runner = words[0]
    if runner not in RUNNERS:
        return None
    if len(words) == 3 and words[1] == '-' and RUNNERS[runner]:
        redirect = words[2]
    elif len(words) == 2:
        redirect = words[1]
    else:
        return None
    if len(redirect) < 5 or not redirect.startswith('<<') or redirect[2] not in '\'"' or redirect[-1] != redirect[2]:
        return None
    delim = redirect[3:-1]
    if not delim or any(c not in DELIM_CHARS for c in delim):
        return None
    lines = rest.split('\n')
    if lines[-1] != delim or any(line.strip() == delim for line in lines[:-1]):
        return None
    try:
        lexed = lex(command)
    except ValueError:
        return None
    expected = [(w, False) for w in words[:-1]] + [('<<', True), (delim, False)]
    seen = [(t.value, t.operator) for t in lexed.tokens]
    if lexed.bodies or lexed.executed_bodies or seen[:len(expected)] != expected:
        return None
    if any(item != (';', True) for item in seen[len(expected):]):
        return None
    return Shape(RUNNER_HEREDOC, cwd, (), ' '.join(words[:-1]), '\n'.join(lines[:-1]))


# ---------------------------------------------------------------------------
# Safety proofs
# ---------------------------------------------------------------------------

def wildcard_match(pattern, name):
    """Case-insensitive `*`/`?` match in O(len(pattern) * len(name)): two pointers, last-star backtrack."""
    p_text, n_text = pattern.lower(), name.lower()
    p = n = 0
    star = -1
    mark = 0
    while n < len(n_text):
        if p < len(p_text) and p_text[p] == '*':
            star = p
            mark = n
            p += 1
        elif p < len(p_text) and (p_text[p] == '?' or p_text[p] == n_text[n]):
            p += 1
            n += 1
        elif star != -1:
            p = star + 1
            mark += 1
            n = mark
        else:
            return False
    while p < len(p_text) and p_text[p] == '*':
        p += 1
    return p == len(p_text)


def _protected(path, patterns, cwd):
    """Protected by the policy as written or with path and patterns lower-cased."""
    if credential_policy.protected(path, patterns, cwd):
        return True
    return credential_policy.protected(path.lower(), [p.lower() for p in patterns], cwd)


def _inside(real, root):
    return real == root or real.startswith(root.rstrip('/') + '/')


def _file_ok(rel, cwd, root, patterns):
    """A regular non-symlink file inside the root, not named like an option, protected under no name."""
    logical = posixpath.join(cwd, rel)
    if posixpath.basename(rel).startswith('-'):
        return False
    if not stat.S_ISREG(os.lstat(logical).st_mode):
        return False
    real = os.path.realpath(logical)
    if not _inside(real, root):
        return False
    return not any(_protected(p, patterns, cwd) for p in (rel, logical, real))


def _expand(operand, cwd, root, patterns, deadline, budget):
    """Every entry the shell could match (a superset); None when any of them is unsafe or none exists."""
    parts = operand.split('/')
    name_pattern = parts[-1]
    if any(c in WILDCARDS for part in parts[:-1] for c in part) or '**' in name_pattern or len(name_pattern) > NAME_MAX:
        return None
    directory = cwd
    for part in parts[:-1]:
        directory = posixpath.join(directory, part)
        if not stat.S_ISDIR(os.lstat(directory).st_mode):
            return None
    prefix = '/'.join(parts[:-1])
    found = []
    with os.scandir(directory) as entries:
        for entry in entries:
            if time.monotonic() > deadline:
                return None
            # A non-ASCII name may match under byte or locale rules the matcher does not model: check it too.
            # A name carrying a glob metacharacter is always a candidate, whatever the matcher says.
            plain = _is_plain_entry(entry.name)
            if plain and not wildcard_match(name_pattern, entry.name):
                continue
            budget[0] -= 1
            if budget[0] < 0:
                return None
            rel = posixpath.join(prefix, entry.name) if prefix else entry.name
            if not _file_ok(rel, cwd, root, patterns):
                return None
            found.append(rel)
    return found or None


def _glob_read_allows(shape, patterns):
    name, flags, pattern, operands, tail = _parse_glob_read(list(shape.words))
    cwd = shape.cwd
    root = os.path.realpath(cwd)
    deadline = time.monotonic() + DEADLINE_SECONDS
    budget = [MATCH_CAP]
    targets = []
    for value, kind in operands:
        if time.monotonic() > deadline:
            return False
        if kind == GLOB:
            found = _expand(value, cwd, root, patterns, deadline, budget)
            if found is None:
                return False
            targets += found
            continue
        logical = posixpath.join(cwd, value)
        real = os.path.realpath(logical)
        if any(_protected(p, patterns, cwd) for p in (value, logical, real)):
            return False
        targets.append(value)
    # The expanded literal command must also pass develop's own judgement.
    words = [name] + flags + ([pattern] if pattern is not None else []) + targets
    text = ' '.join(shlex.quote(w) for w in words)
    if tail:
        text += ' | ' + ' '.join(tail)
    return credential_policy.analyze(text, patterns, cwd).allowed


def _cd_listing_allows(shape, patterns):
    words = [value for value, _ in shape.words]
    paths = _parse_listing(list(shape.words))
    cwd = shape.cwd
    for rel in paths:
        logical = posixpath.join(cwd, rel)
        if any(_protected(p, patterns, cwd) for p in (rel, logical, os.path.realpath(logical))):
            return False
    # Hand the equivalent `git -C ABS ...` command to develop's listing judge (ADR 0032 / 0034).
    rewritten = ['git', '-C', cwd] + words[1:]
    return credential_policy.analyze(' '.join(shlex.quote(w) for w in rewritten), patterns, cwd).allowed
