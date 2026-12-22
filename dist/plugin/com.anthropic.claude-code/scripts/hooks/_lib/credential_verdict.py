"""The credential guard's single decision type; every Verdict is built here."""

import functools
import posixpath
import re
import shlex
from dataclasses import dataclass

ALLOW = 'allow'
PROTECTED = 'protected'
UNSUPPORTED = 'unsupported'
AMBIGUOUS_TARGET = 'ambiguous_target'
RECURSIVE_UNPROVEN = 'recursive_unproven'
INSPECTION_FAILURE = 'inspection_failure'

# Agents and docs already rely on the first three strings; keep them exact.
REASONS = {
    PROTECTED: 'protected path',
    UNSUPPORTED: 'unsupported reader syntax',
    AMBIGUOUS_TARGET: 'ambiguous read target',
    RECURSIVE_UNPROVEN: 'recursive read without credential exclusions',
    INSPECTION_FAILURE: 'credential inspection failure',
}

DEFAULT_HINT = 'use controlled extraction or provide non-secret information.'
# Hints name only shell forms; an agent tool such as Grep or Read may not exist in the session (#1260).
LITERAL_TARGETS = 'name each target as an explicit literal path without wildcards or shell expansions'
DIRECTORY_SEARCH = 'to search a directory in a git repository, use git grep -n PATTERN -- <directory>'
# (#1456) A command word the guard cannot resolve after a case, prompt, pattern or substring operator.
TRANSFORMED_COMMAND = 'command word %s built from a visible value the guard cannot resolve'
TRANSFORMED_COMMAND_RECOVERY = 'write the command name literally, or assign the whole command line to a variable without transforming it.'
OPAQUE_EXPANSION = 'write the file name as one literal word, or assign the variable earlier in the same command so its value is visible.'
TARGET_SEARCH = '%s; %s.' % (LITERAL_TARGETS, DIRECTORY_SEARCH)
HEREDOC_DATA_HINT = 'if this text is here-document data, write the file in a separate command from the one that runs python, node or a shell.'
HEREDOC_OPERATOR = re.compile(r"(?<!<)<<-?[ \t]*[\\'\"]?[A-Za-z_]")


@dataclass(frozen=True)
class Verdict:
    kind: str
    detail: str = ''
    hint: str = ''
    glob_target: str = None
    glob_cwd: str = None

    @property
    def allowed(self):
        return self.kind == ALLOW

    def message(self):
        if self.allowed:
            return ALLOW
        reason = REASONS[self.kind]
        if self.detail:
            reason += ': ' + self.detail
        return '%s; %s' % (reason, self.hint)


# A longer pasteable list is dropped in favour of the generic clause (#1812).
MAX_ARGUMENTS_CHARS = 1200
_SHELL_UNSAFE = frozenset('"$`\\!\'')


@functools.lru_cache(maxsize=8192)
def normalize_path(path):
    """Canonical slash-collapsed POSIX path shared by the matcher and exclusion coverage check."""
    return posixpath.normpath(re.sub('/+', '/', path))


def final_segment(pattern):
    """The normalized final path segment the guard's coverage check compares an exclusion against, or '' when none."""
    name = posixpath.basename(normalize_path(pattern))
    return '' if name in ('', '.', '..') else name


def _expressible(name):
    """A name an exclusion can carry: non-empty, not a dot segment, not wildcard-only, no control characters."""
    return bool(name) and name not in ('.', '..') and not set(name) <= set('*?') and name.isprintable()


def inexpressible_patterns(syntax, patterns):
    """Patterns whose final segment cannot be written as a safe exclusion argument."""
    if not syntax:
        return []
    return [p for p in patterns if not _expressible(final_segment(p))]


def exclusion_arguments(syntax, patterns):
    """Pasteable exclusion arguments in the Reader's `syntax`, or '' when none fit.

    The guard recognises an exclusion by the pattern's final path segment, so that
    is what each argument carries; this only words an existing requirement. The
    whole list is omitted when any pattern has no safe expression, because a
    partial list would not satisfy the guard.
    """
    if not syntax or not patterns or inexpressible_patterns(syntax, patterns):
        return ''
    head, template = syntax.split('"', 1)
    template = template[:-1]
    names = []
    for pattern in patterns:
        name = final_segment(pattern)
        if name and name not in names:
            names.append(name)
    arguments = []
    for name in names:
        value = template.replace('pattern', name, 1)
        quoted = shlex.quote(value) if _SHELL_UNSAFE & set(name) else '"%s"' % value
        arguments.append(head + quoted)
    joined = ' '.join(arguments)
    return joined if len(joined) <= MAX_ARGUMENTS_CHARS else ''


def tracked_directory_search(arguments_shown=True):
    needed = 'the exclusion arguments' if arguments_shown else 'an exclusion for every default and custom credential pattern'
    return DIRECTORY_SEARCH + ' (tracked files only; untracked directories need %s)' % needed


def _exclusion_clause(syntax, arguments='', inexpressible=()):
    clause = 'exclude every default and custom credential pattern'
    if not syntax:
        return clause
    clause = '%s with %s' % (clause, syntax)
    if arguments:
        return '%s (pasteable: %s)' % (clause, arguments)
    if inexpressible:
        names = ', '.join(ascii(p) for p in inexpressible)
        return '%s (pattern %s cannot be expressed as an exclusion argument; target explicit non-protected files instead)' % (clause, names)
    return clause


def allow():
    return Verdict(ALLOW)


def protected(detail=''):
    return Verdict(PROTECTED, detail, DEFAULT_HINT)


def unsupported(syntax, detail='', recovery=None):
    """`syntax` is the Reader's exclusion syntax, or None when it cannot recurse."""
    if recovery is not None:
        return Verdict(UNSUPPORTED, detail, recovery)
    parts = ['rewrite with supported options and explicit non-protected files']
    if syntax:
        parts.append('for a recursive search, ' + _exclusion_clause(syntax))
    return Verdict(UNSUPPORTED, detail, '; '.join(parts) + '.')


def with_heredoc_hint(found, command):
    """Append the here-document separation hint to an unsupported-syntax verdict."""
    if found.kind != UNSUPPORTED or HEREDOC_DATA_HINT in found.hint or not HEREDOC_OPERATOR.search(command):
        return found
    hint = '%s %s' % (found.hint, HEREDOC_DATA_HINT) if found.hint else HEREDOC_DATA_HINT
    return Verdict(found.kind, found.detail, hint, found.glob_target, found.glob_cwd)


def ambiguous(detail='', recovery=None, glob_target=None, glob_cwd=None):
    """`recovery` is Reader-specific advice that replaces the default hint."""
    return Verdict(AMBIGUOUS_TARGET, detail, recovery or LITERAL_TARGETS + '.', glob_target, glob_cwd)


def recursive_unproven(syntax, detail='', recovery=None, arguments='', inexpressible=()):
    """`recovery` is Reader-specific advice that replaces the default hint."""
    return Verdict(RECURSIVE_UNPROVEN, detail, recovery or
                   '%s, or target explicit non-protected files.' % _exclusion_clause(syntax, arguments, inexpressible))


def inspection_failure(detail=''):
    return Verdict(INSPECTION_FAILURE, detail, DEFAULT_HINT)
