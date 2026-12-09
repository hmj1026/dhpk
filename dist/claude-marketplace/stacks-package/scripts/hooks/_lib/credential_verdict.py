"""The credential guard's single decision type; every Verdict is built here."""

import posixpath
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
# For a Reader's read targets, where a search can replace the wildcard; input files keep LITERAL_TARGETS.
TRACKED_DIRECTORY_SEARCH = DIRECTORY_SEARCH + ' (tracked files only; untracked directories need the exclusion arguments)'
TARGET_SEARCH = '%s; %s.' % (LITERAL_TARGETS, DIRECTORY_SEARCH)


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

    def message(self, validated_glob_paths=()):
        if self.allowed:
            return ALLOW
        reason = REASONS[self.kind]
        detail = self.detail
        if self.kind == AMBIGUOUS_TARGET and self.glob_target and validated_glob_paths:
            paths = ', '.join(shlex.quote(path) for path in validated_glob_paths)
            detail = (detail + '; ' if detail else '') + 'validated literal paths: ' + paths
        if detail:
            reason += ': ' + detail
        return '%s; %s' % (reason, self.hint)


# A longer pasteable list is dropped in favour of the generic clause (#1812).
MAX_ARGUMENTS_CHARS = 1200
_SHELL_UNSAFE = frozenset('"$`\\!\'')


def exclusion_arguments(syntax, patterns):
    """Pasteable exclusion arguments in the Reader's `syntax`, or '' when none fit.

    The guard recognises an exclusion by the pattern's final path segment, so that
    is what each argument carries; this only words an existing requirement.
    """
    if not syntax or not patterns:
        return ''
    head, template = syntax.split('"', 1)
    template = template[:-1]
    names = []
    for pattern in patterns:
        name = posixpath.basename(posixpath.normpath(pattern))
        if name and name not in names:
            names.append(name)
    arguments = []
    for name in names:
        value = template.replace('pattern', name, 1)
        quoted = shlex.quote(value) if _SHELL_UNSAFE & set(name) else '"%s"' % value
        arguments.append(head + quoted)
    joined = ' '.join(arguments)
    return joined if len(joined) <= MAX_ARGUMENTS_CHARS else ''


def _exclusion_clause(syntax, arguments=''):
    clause = 'exclude every default and custom credential pattern'
    if not syntax:
        return clause
    clause = '%s with %s' % (clause, syntax)
    return '%s (pasteable: %s)' % (clause, arguments) if arguments else clause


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


def ambiguous(detail='', recovery=None, glob_target=None, glob_cwd=None):
    """`recovery` is Reader-specific advice that replaces the default hint."""
    return Verdict(AMBIGUOUS_TARGET, detail, recovery or LITERAL_TARGETS + '.', glob_target, glob_cwd)


def recursive_unproven(syntax, detail='', recovery=None, arguments=''):
    """`recovery` is Reader-specific advice that replaces the default hint."""
    return Verdict(RECURSIVE_UNPROVEN, detail, recovery or
                   '%s, or target explicit non-protected files.' % _exclusion_clause(syntax, arguments))


def inspection_failure(detail=''):
    return Verdict(INSPECTION_FAILURE, detail, DEFAULT_HINT)
