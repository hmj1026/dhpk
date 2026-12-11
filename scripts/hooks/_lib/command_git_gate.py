"""Unified command walker, git inspector, branch-safety gate, and commit-root extractor."""

from collections import ChainMap
from dataclasses import dataclass, field
import fnmatch
import json
import os
import posixpath
import re
import shlex
import subprocess
import sys

from credential_code import (
    COMMAND_LONG_OPTIONS,
    DATA_PRODUCERS,
    DIRECTORY_SAFE_OPTIONS,
    FLOCK_VALUE_OPTIONS,
    GETOPT_VALUE_LETTERS,
    LONG_VALUE_OPTIONS,
    RELOCATING_WRAPPERS,
    SHELLS,
    STARTUP_WORDS,
    WRAPPERS,
    cluster_takes_next,
    command_code,
    expand_aliases,
    option_keeps_directory,
)
from credential_find import find_spec
from credential_git import RELOCATING_VARIABLES
from credential_shell import ASSIGNMENT, EXEC_WRAPPERS, Token, lex, xargs_command

DEFAULT_PROTECTED_BRANCHES = ('main', 'master', 'develop', 'release/*', 'hotfix/*')
GATED_GIT_VERBS = frozenset(('commit', 'merge', 'rebase', 'cherry-pick', 'reset', 'push'))
PROCESS_TERMINATION_COMMANDS = frozenset(('kill', 'pkill', 'killall'))
_RELOC_ASSIGN_RE = re.compile(
    r'^(?:GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|'
    r'GIT_CONFIG|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_COMMON_DIR)\+?='
)
NO_VERIFY_VERBS = frozenset(('commit', 'push', 'merge'))
BRANCH_SAFETY_MODES = frozenset(('warn', 'block', 'off'))
INLINE_RUNNERS = frozenset(('python', 'python3', 'python2', 'node', 'nodejs', 'perl', 'ruby', 'php', 'osascript'))
SPLIT_SEPARATORS = frozenset((';', '&&', '||', '|', '|&', '(', ')', ';;', '&', '&!', '\n'))
PIPE_SEPARATORS = frozenset(('|', '|&'))
REDIRECT_OPS = frozenset(('<', '<>', '>', '>>', '>|', '>&', '&>', '&>>', '<<', '<<-', '<<<'))
OUTPUT_REDIRECT_OPS = frozenset(('>', '>>', '>|', '>&', '&>', '&>>', '<>'))
PREFIX_KEYWORDS = frozenset(('!', '{', 'time', 'if', 'then', 'elif', 'else', 'do', 'while', 'until'))
FUNCTION_KEYWORDS = frozenset(('function',))
READONLY_GIT_FLAGS = frozenset(('--dry-run', '--short', '--porcelain'))

MAX_PRESCAN_DEPTH = 400
MAX_FUNCTIONS = 64
MAX_CODE_DEPTH = 64
MAX_SEGMENTS = 500
MAX_ASSIGNMENTS = 256
MAX_TEXT_LEN = 262144

EXTRA_EXEC_WRAPPERS = frozenset((
    'chrt', 'taskset', 'numactl', 'fakeroot', 'systemd-run', 'xvfb-run',
    'dbus-run-session', 'firejail', 'unbuffer', 'eatmydata', 'faketime', 'prlimit',
    'pkexec', 'valgrind', 'gdb', 'rlwrap', 'torsocks', 'entr', 'chronic', 'ts',
    'sem', 'bwrap', 'proot', 'setarch', 'cgexec', 'strace', 'ltrace', 'parallel',
))
# Exclude control/builtin commands (`eval`, `trap`, `source`, `.`) so walk_text inspects them natively.
ALL_WRAPPERS = (frozenset(WRAPPERS) | (EXEC_WRAPPERS - frozenset(('eval', 'trap', 'source', '.')))) | EXTRA_EXEC_WRAPPERS | frozenset(('script', 'sg', 'watch', 'flock'))

_ENV_WRAPPER_TAKES_VAL = frozenset(('u', 'C'))
_CHROOT_TAKES_VAL = frozenset(('--userspec', '--groups'))

GIT_GLOBALS_NO_ARG = frozenset((
    '--paginate', '-p', '-P', '--no-pager', '--no-replace-objects', '--bare',
    '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
    '--no-optional-locks', '--no-advice', '--version', '--help', '-h',
))
GIT_GLOBALS_WITH_ARG = frozenset((
    '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix',
    '--exec-path', '--config-env', '--attr-source', '--list-cmds',
))
GIT_MESSAGE_FLAGS = frozenset(('-m', '--message'))
GIT_COMMIT_VALUE_FLAGS = frozenset((
    '-m', '--message', '-F', '--file', '-c', '--reedit-message', '-C', '--reuse-message',
    '--fixup', '--squash', '--author', '--date', '--cleanup', '--untracked-files', '-u',
    '--template', '-t', '-S', '--gpg-sign', '--trailer', '--pathspec-from-file',
))
# Options of a plain commit: each changes only the message, metadata, output, or hook execution.
# None selects paths or another index, so the commit records the default index as it is.
PLAIN_COMMIT_FLAGS = frozenset((
    '-q', '--quiet', '-v', '--verbose', '-s', '--signoff', '--no-signoff',
    '-n', '--no-verify', '--no-edit', '--amend', '--allow-empty',
    '--allow-empty-message', '--reset-author', '-S', '--gpg-sign', '--no-gpg-sign',
))
PLAIN_COMMIT_VALUE_FLAGS = frozenset((
    '-m', '--message', '-F', '--file', '--author', '--date', '--cleanup', '--trailer',
))
PLAIN_COMMIT_VALUE_PREFIXES = (
    '--message=', '--file=', '--author=', '--date=', '--cleanup=', '--trailer=', '--gpg-sign=',
)
HOOK_SKIP_ASSIGN_RE = re.compile(r'^(HUSKY|LEFTHOOK|OVERCOMMIT_DISABLE)=(.*)$')
CORE_HOOKSPATH_RE = re.compile(r'^core\.hookspath=(.*)$', re.IGNORECASE)
TRANSFORM_PARAM_RE = re.compile(r'\$\{[^}]*(?:[@#%:^,~]|//|/)')
IDENTIFIER_WORD_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')
VAR_REF_RE = re.compile(r'\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?')
GIT_SUB_RE = re.compile(r'^(commit|merge|rebase|cherry-pick|reset|push)$')


@dataclass
class GitInvocation:
    sub: str
    repo: str
    repo_state: str  # 'cwd' | 'literal' | 'unresolved'
    no_verify: int = 0
    exempt: int = 0
    commit_messages: tuple = ()
    has_message_file: bool = False


@dataclass
class SegmentInfo:
    tokens: list
    words: list
    raw_words: list
    redirects: list
    head_index: int
    cmd_name: str
    cwd: str
    cwd_state: str
    pipeline_id: int
    in_pipeline: bool
    has_quoted_wrapper: bool = False
    via_xargs: bool = False
    via_ssh: bool = False
    find_roots: tuple = ()
    xargs_operands: tuple = ()
    xargs_replace: str = ''
    is_shell_script: bool = False
    stream_index: int = 0
    stdin_group_start: int = -1
    reads_inner_pipe: bool = False
    function_reads_stdin: bool = False
    tee_to_procsub: bool = False
    unmodelled_wrapper: bool = False


@dataclass(frozen=True)
class RedirectRecord:
    operator: str
    fd: str
    target: Token
    cwd: str
    cwd_state: str
    via_ssh: bool

    @property
    def writes_output(self):
        return self.operator in OUTPUT_REDIRECT_OPS


@dataclass(frozen=True)
class UnmodelledWrapperRecord:
    wrapper_name: str
    wrapper_words: tuple
    via_xargs: bool
    xargs_replace: str
    xargs_operands: tuple
    cwd: str
    cwd_state: str
    via_ssh: bool
    redirects: tuple
    inner_segments: tuple
    stop_fail: bool
    unmodelled_wrapper: bool

    @property
    def inner_segment(self):
        return self.inner_segments[0] if self.inner_segments else None


@dataclass
class InspectResult:
    segments: list = field(default_factory=list)
    redirects: list = field(default_factory=list)
    unmodelled_wrappers: list = field(default_factory=list)
    git_ops: list = field(default_factory=list)
    unsupported: str = ''
    dynamic_no_verify: bool = False
    pipeline_commands: dict = field(default_factory=dict)
    executable_texts: list = field(default_factory=list)
    session_cwd: str = ''

    @property
    def has_unmodelled_wrapper(self):
        return bool(self.unmodelled_wrappers)


SSH_VALUE_OPTIONS = frozenset('BbcDEeFIiJLlmOopQRSWw')
SSH_FLAG_OPTIONS = frozenset('46AaCfgKkMNnqstTVvXxY')


def parse_ssh_options(words):
    """Parse OpenSSH short options before the destination host.

    Returns (options, target_index, error) where:
      - options is a list of (opt_char, opt_value_or_None, opt_token, val_token_or_None)
      - target_index is the index in `words` of the destination operand (or len(words) if missing)
      - error is '' on success or a short reason string on unrecognized/malformed options.
    """
    options = []
    index = 0
    while index < len(words):
        tok = words[index]
        value = tok.value
        if value == '--':
            index += 1
            break
        if not value.startswith('-') or value == '-':
            break
        if value.startswith('--'):
            return options, index, 'unrecognized SSH option'
        if tok.dynamic or tok.unresolved or tok.substitution:
            return options, index, 'SSH option is unresolved'
        cluster = value[1:]
        cursor = 0
        while cursor < len(cluster):
            option = cluster[cursor]
            if option in SSH_VALUE_OPTIONS:
                if cursor + 1 < len(cluster):
                    option_value = cluster[cursor + 1:]
                    val_tok = tok
                else:
                    if index + 1 >= len(words):
                        return options, index, 'SSH option has no value'
                    index += 1
                    val_tok = words[index]
                    option_value = val_tok.value
                options.append((option, option_value, tok, val_tok))
                break
            if option not in SSH_FLAG_OPTIONS:
                return options, index, 'unrecognized SSH option'
            options.append((option, None, tok, None))
            cursor += 1
        index += 1
    return options, index, ''


def norm_path(path, base=None):
    """Normalize POSIX path lexically like dhpk_norm_path without requiring existence."""
    if not path:
        return base or ''
    if path == '~':
        path = os.environ.get('HOME', '~')
    elif path.startswith('~/'):
        path = os.environ.get('HOME', '~') + path[1:]
    joined = path if path.startswith('/') else posixpath.join(base or '/', path)
    return posixpath.normpath(joined)


def _resolve_assigned_absolute_directory(tok, var_values, env_flags, namerefs, prefix=''):
    """Resolve only a whole parameter backed by one untainted absolute assignment."""
    if tok is None or tok.operator or tok.substitution or tok.glob or getattr(tok, '_ansi_sq', False):
        return None
    parts = getattr(tok, 'parts', None)
    if not parts:
        return None
    if prefix:
        if not tok.value.startswith(prefix) or len(parts) != len(prefix) + 1:
            return None
        if any(not isinstance(part, tuple) or part[0] != char for part, char in zip(parts[:-1], prefix)):
            return None
        expansion = parts[-1]
    else:
        if len(parts) != 1:
            return None
        expansion = parts[0]
    if isinstance(expansion, tuple):
        return None
    name = getattr(expansion, 'name', '') or ''
    text = getattr(expansion, 'text', '') or ''
    if (
        not IDENTIFIER_WORD_RE.fullmatch(name)
        or getattr(expansion, 'op', '')
        or getattr(expansion, 'arg', '')
        or text not in ('$' + name, '${' + name + '}')
    ):
        return None
    flags = env_flags or {}
    if (
        name in namerefs
        or name in flags.get('rebound_vars', set())
        or name in flags.get('opaque_vars', set())
        or name in flags.get('tainted_vars', set())
    ):
        return None
    values = (var_values or {}).get(name, ())
    if len(values) != 1:
        return None
    value = values[0]
    if not isinstance(value, str) or not posixpath.isabs(value):
        return None
    if any(char in value for char in '$`~*?[]{}'):
        return None
    return value


DATA_HEREDOC_SUBS = frozenset(('create', 'edit', 'comment'))
DATA_HEREDOC_CMDS = frozenset(('cat', 'tee'))


def _segment_before(text, pos):
    """Best-effort text of current pipeline segment up to `pos` for heredoc classification."""
    start = pos
    while start > 0 and text[start - 1] not in '\n;|&;()':
        start -= 1
    return text[start:pos].strip()


def _line_before(text, pos):
    nl = text.rfind('\n', 0, pos)
    return text[nl + 1:pos].strip()


def _line_after_heredocs_has_shell_pipe(text, pos):
    """True when the pipeline/line containing heredoc at `pos` feeds a shell, fifo, process subst, or alias."""
    nl = text.find('\n', pos)
    tail = text[pos:] if nl < 0 else text[pos:nl]
    if re.search(r'\|\s*(?:env\s+|command\s+)?(?:sh|bash|zsh|dash|ksh|ash|mksh|fish|eval)\b', tail):
        return True
    if re.search(r'>\s*>\(|\bmkfifo\b', tail):
        return True
    return False


_SHELL_HEADER_RE = re.compile(
    r'(?:^|[\s;|&(`])(?:sh|bash|dash|zsh|ksh|ash|mksh|fish|busybox|rbash|yash|posh|eval|source)(?=$|[\s;|&)])'
)


def _header_runs_as_shell(seg_text, line_ctx):
    """True when lex() will not mask this heredoc because a shell sits on the header line."""
    return _SHELL_HEADER_RE.search(f' {seg_text} {line_ctx} ') is not None


def _name_runner_heredoc(result, before_reason, seg_text):
    """Name the inline runner when its here-document script produced the unsupported reason.

    The guard reads such a body as shell text, so a reason like an arithmetic
    quote points at the script, not at the command the author wrote.
    """
    if before_reason or not result.unsupported:
        return
    parts = seg_text.split()
    runner = posixpath.basename(parts[0]) if parts else ''
    if runner not in INLINE_RUNNERS:
        return
    result.unsupported = (
        f'{result.unsupported} in a here-document fed to {runner}; the guard reads that '
        'body as shell text, so write the script to a file and run the file'
    )


def _is_data_heredoc_consumer(seg_text, piped_tail, in_subst=False, line_ctx=''):
    """True ONLY when heredoc feeds a passive data sink and NOT command substitution, eval, fifo, or alias."""
    if piped_tail:
        return False
    if re.search(r'\bmkfifo\b|\balias\.[^=\s]*=|>\s*>\(', line_ctx):
        return False
    if in_subst:
        # Data arguments (`git commit -m`, `gh pr|issue create`, `var="$(cat ...)"`) hold text, unless `eval`/`sh` consumes it.
        if re.search(r'\beval\b|\|\s*(?:sh|bash|zsh|dash)\b', line_ctx):
            return False
        if re.search(r'\b(?:git\b[^\n;]*\bcommit\b[^\n;]*(?:-m|--message)|gh\b[^\n;]*\b(?:issue|pr|release)\b|glab\b[^\n;]*\b(?:issue|mr|release)\b|[A-Za-z_][A-Za-z0-9_]*=)', line_ctx):
            return True
        return False
    parts = seg_text.split()
    if not parts:
        return False
    cmd = posixpath.basename(parts[0])
    if cmd in DATA_HEREDOC_CMDS:
        return True
    if cmd in ('gh', 'glab') and len(parts) >= 3 and parts[1] in ('issue', 'pr', 'release') and parts[2] in DATA_HEREDOC_SUBS:
        return True
    if cmd == 'git' and 'commit' in parts:
        return True
    return False


def _subst_printed_values(body, var_values):
    """Values an `echo` or `printf %s` substitution prints from text already known."""
    body = body.strip()
    patterns = (
        (r'echo\s+"\$([A-Za-z_][A-Za-z0-9_]*)"', 'var'),
        (r'echo\s+\$([A-Za-z_][A-Za-z0-9_]*)', 'var'),
        (r'printf\s+%s\s+"\$([A-Za-z_][A-Za-z0-9_]*)"', 'var'),
        (r"echo\s+'([^']*)'", 'lit'),
        (r'echo\s+"([^"$]*)"', 'lit'),
    )
    for pattern, kind in patterns:
        found = re.fullmatch(pattern, body)
        if not found:
            continue
        if kind == 'lit':
            return [found.group(1)]
        vals = var_values.get(found.group(1))
        return list(vals) if vals else None
    return None


def _apply_printed_copies(tokens, substs, var_values):
    """A substitution that only prints a known word is a copy, not an unknown command."""
    qi = 0
    for tok in tokens:
        if tok.operator or not tok.substitution:
            continue
        if qi >= len(substs):
            break
        body = substs[qi]
        qi += 1
        if not ASSIGNMENT.match(tok.value):
            continue
        printed = _subst_printed_values(body, var_values)
        if not printed:
            continue
        aname = tok.value.partition('=')[0].rstrip('+').split('[', 1)[0]
        lst = var_values.setdefault(aname, [])
        for value in printed:
            if value and value not in lst:
                lst.append(value)


def _command_payload(body_tokens):
    """Text an echo or printf prints, or ('', True) when that text is not visible."""
    words = [tok for tok in body_tokens if not tok.operator]
    if not words:
        return '', True
    head = posixpath.basename(words[0].value)
    if head == 'echo':
        payload = words[1:]
    elif head == 'printf':
        payload = words[2:] if len(words) > 2 else []
    else:
        return '', True
    if any(tok.dynamic or tok.substitution or '$' in tok.value or '`' in tok.value for tok in payload):
        return '', True
    return ' '.join(tok.value for tok in payload), False


def _take_procsub(tokens, index):
    """Body of `<(...)` whose `<` is tokens[index], and the index after it."""
    if (
        index + 1 >= len(tokens)
        or not tokens[index].operator or tokens[index].value != '<'
        or not tokens[index + 1].operator or tokens[index + 1].value != '('
    ):
        return None
    depth = 1
    body = []
    j = index + 2
    while j < len(tokens) and depth:
        tok = tokens[j]
        if tok.operator and tok.value == '(':
            depth += 1
        elif tok.operator and tok.value == ')':
            depth -= 1
            if depth == 0:
                return body, j + 1
        if depth:
            body.append(tok)
        j += 1
    return None


def _stdin_startup_payload(tokens):
    """Visible text fed to a startup file that reads stdin."""
    for index, tok in enumerate(tokens):
        if not (tok.operator and tok.value == '<'):
            continue
        if index + 1 < len(tokens) and tokens[index + 1].operator and tokens[index + 1].value == '<':
            found = _take_procsub(tokens, index + 1)
            if found:
                return _command_payload(found[0])
    for index, tok in enumerate(tokens):
        if tok.operator and tok.value == '|':
            before = [item for item in tokens[:index] if not item.operator]
            if before and posixpath.basename(before[0].value) in ('echo', 'printf'):
                return _command_payload(before)
    return None


def _startup_feeds(tokens):
    """Scripts named by BASH_ENV, ENV, --rcfile, or --init-file when the command carries their text."""
    feeds = []
    for index, tok in enumerate(tokens):
        if tok.operator:
            continue
        proc_at = None
        stdin = False
        if tok.value.startswith(('BASH_ENV=', 'ENV=')):
            assigned = tok.value.split('=', 1)[1]
            if assigned == '':
                proc_at = index + 1
            elif assigned == '/dev/stdin':
                stdin = True
        elif tok.value in ('--rcfile', '--init-file') and index + 1 < len(tokens):
            nxt = tokens[index + 1]
            if not nxt.operator and nxt.value == '/dev/stdin':
                stdin = True
            else:
                proc_at = index + 1
        if proc_at is not None:
            found = _take_procsub(tokens, proc_at)
            if found:
                feeds.append(_command_payload(found[0]))
        if stdin:
            payload = _stdin_startup_payload(tokens)
            # A here-doc or here-string is already walked as the shell script.
            # An unseen stdin source stays fail-closed.
            if payload is not None:
                feeds.append(payload)
    return feeds


def _alias_value_risky(value):
    """True when an alias value's first word is git, eval, a shell, or a wrapper."""
    parts = value.strip().split()
    if not parts:
        return False
    base = posixpath.basename(parts[0].strip('\'"'))
    return base in ('git', 'eval', 'source', '.', 'trap', 'let', 'exec', 'xargs', 'find', 'ssh') or base in SHELLS or base in WRAPPERS


def _unescape_backtick_body(body):
    """Bash keeps a backslash in `` `...` `` only when it escapes `\\`, `$`, or `` ` ``."""
    out = []
    i = 0
    n = len(body)
    while i < n:
        if body[i] == '\\' and i + 1 < n and body[i + 1] in '\\`$':
            out.append(body[i + 1])
            i += 2
            continue
        out.append(body[i])
        i += 1
    return ''.join(out)


def prescan_syntax(text):
    """Linear O(N) syntax & depth guard + heredoc/substitution collector.

    Returns (unsupported_reason, collected_heredocs, collected_substs, top_seps).
    """
    if len(text) > MAX_TEXT_LEN:
        return 'command exceeds size limit', [], [], 0, []
    n = len(text)
    i = 0
    quote = ''
    stack = []  # entries: (kind, saved_quote, start_idx)
    pending_heredocs = []
    heredocs = []
    masked_ranges = []
    substs = []
    top_seps = 0

    def note_subst(body, body_start, body_end):
        """Record an outermost substitution and hide its body from the outer lex.

        Nested bodies are walked when their parent body is. Masking the outermost
        body keeps `$(...)` from also being tokenized inline.
        """
        if any(frame[0] in ('subst', 'bt') for frame in stack):
            return
        if body_end > body_start:
            masked_ranges.append((body_start, body_end))
        if body.strip():
            substs.append(body)

    def consume_heredocs(pos):
        nonlocal pending_heredocs
        k = pos
        for delim, quoted, strip_tabs, in_subst, seg_text, piped_tail, line_ctx in pending_heredocs:
            bstart = k
            closed = False
            logical = ''
            while k < n:
                nl = text.find('\n', k)
                line = text[k:] if nl < 0 else text[k:nl]
                next_k = n if nl < 0 else nl + 1
                chk = line.lstrip('\t') if strip_tabs else line
                if not quoted and chk.endswith('\\') and (len(chk) - len(chk.rstrip('\\'))) % 2 == 1 and nl >= 0:
                    logical += chk[:-1]
                    k = next_k
                    continue
                logical += chk
                if logical == delim:
                    body = text[bstart:k]
                    is_exec = not _is_data_heredoc_consumer(seg_text, piped_tail, in_subst, line_ctx)
                    heredocs.append((body, quoted, seg_text, is_exec))
                    # A shell header makes lex() keep the body (`_NoHeredocs`). Mask the
                    # closing delimiter line too, or that line becomes its own command.
                    mask_end = next_k if _header_runs_as_shell(seg_text, line_ctx) else k
                    if not in_subst and mask_end > bstart:
                        masked_ranges.append((bstart, mask_end))
                    k = next_k
                    closed = True
                    break
                if in_subst and logical.startswith(delim + ')'):
                    return -1, 'heredoc delimiter followed by ) inside a command substitution'
                logical = ''
                k = next_k
            if not closed and in_subst:
                return -1, 'heredoc left open inside a command substitution'
            if not closed:
                heredocs.append((text[bstart:k], quoted, seg_text, True))
        pending_heredocs = []
        return k, ''

    while i < n:
        ch = text[i]
        if ch == '\n' and pending_heredocs:
            nxt, err = consume_heredocs(i + 1)
            if err:
                return err, heredocs, substs, top_seps, masked_ranges
            i = nxt
            continue

        top_kind = stack[-1][0] if stack else ''

        if quote == "'":
            if ch == "'":
                quote = ''
            i += 1
            continue
        if quote == 'ansi':
            if ch == '\\':
                i += 2
                continue
            if ch == "'":
                quote = ''
            i += 1
            continue
        if quote == '"':
            if ch == '\\':
                i += 2
                continue
            if ch == '"':
                quote = ''
                i += 1
                continue
            if ch == '`':
                end = text.find('`', i + 1)
                if end < 0:
                    return 'unterminated backtick', heredocs, substs, top_seps, masked_ranges
                if top_kind in ('arith', 'brack'):
                    return 'quote or backtick inside arithmetic', heredocs, substs, top_seps, masked_ranges
                note_subst(text[i + 1:end], i + 1, end)
                i = end + 1
                continue
            if ch == '$':
                nx = text[i + 1] if i + 1 < n else ''
                if nx == '$':
                    i += 2
                    continue
                if nx == '(':
                    if len(stack) >= MAX_PRESCAN_DEPTH:
                        return 'nesting too deep', heredocs, substs, top_seps, masked_ranges
                    if i + 2 < n and text[i + 2] == '(':
                        stack.append(('arith', '"', i))
                        quote = ''
                        i += 3
                        continue
                    stack.append(('subst', '"', i))
                    quote = ''
                    i += 2
                    continue
                if nx == '{':
                    if len(stack) >= MAX_PRESCAN_DEPTH:
                        return 'nesting too deep', heredocs, substs, top_seps, masked_ranges
                    stack.append(('brace', '"', i))
                    quote = ''
                    i += 2
                    continue
            i += 1
            continue

        # Inside arithmetic (( )) / $(( )) or $[ ]
        if top_kind in ('arith', 'brack'):
            if ch in ("'", '"', '`'):
                return ('quote or backtick inside $[...]' if top_kind == 'brack' else 'quote or backtick inside arithmetic'), heredocs, substs, top_seps, masked_ranges
            if ch == '$' and i + 1 < n and text[i + 1] == '(':
                return ('command substitution inside $[...]' if top_kind == 'brack' else 'command substitution inside arithmetic'), heredocs, substs, top_seps, masked_ranges
            if top_kind == 'brack' and ch == ']':
                _, quote, _ = stack.pop()
                i += 1
                continue
            if top_kind == 'arith' and ch == ')':
                _, quote, _ = stack.pop()
                if i + 1 < n and text[i + 1] == ')':
                    i += 2
                else:
                    i += 1
                continue
            if ch == '\\':
                i += 2
                continue
            if top_kind == 'arith' and ch == '(':
                if len(stack) >= MAX_PRESCAN_DEPTH:
                    return 'nesting too deep', heredocs, substs, top_seps, masked_ranges
                stack.append(('paren', '', i))
            i += 1
            continue

        # Unquoted context (including inside subst/brace/paren)
        if not stack and ch in ';|&':
            prev_c = text[i - 1] if i > 0 else ''
            next_c = text[i + 1] if i + 1 < n else ''
            if ch == '&' and (next_c == '>' or prev_c in '><'):
                pass
            else:
                top_seps += 1
        if ch == '\\':
            i += 2
            continue
        if ch == '`':
            # Scan the body so a heredoc inside `` `...` `` is inside a substitution.
            # `\`` is an escaped backtick (the unquoted `\\` arm already skipped it).
            if stack and stack[-1][0] == 'bt':
                _, _, start_pos = stack.pop()
                note_subst(_unescape_backtick_body(text[start_pos + 1:i]), start_pos + 1, i)
                i += 1
                continue
            if len(stack) >= MAX_PRESCAN_DEPTH:
                return 'nesting too deep', heredocs, substs, top_seps, masked_ranges
            stack.append(('bt', '', i))
            i += 1
            continue
        if ch == "'":
            # Inside `"${...}"`, single quotes are literal chars, NOT single-quote delimiters
            if top_kind == 'brace' and stack[-1][1] == '"':
                i += 1
                continue
            quote = "'"
            i += 1
            continue
        if ch == '"':
            if top_kind == 'brace' and stack[-1][1] == '"':
                quote = '"'
                i += 1
                continue
            quote = '"'
            i += 1
            continue
        if ch == '#':
            if i == 0 or text[i - 1] in ' \t\n;|&;()':
                nl = text.find('\n', i)
                if nl < 0:
                    break
                i = nl
                continue
        if ch == '$':
            nx = text[i + 1] if i + 1 < n else ''
            if nx == '$':
                i += 2
                continue
            if nx == "'":
                quote = 'ansi'
                i += 2
                continue
            if nx == '(':
                if len(stack) >= MAX_PRESCAN_DEPTH:
                    return 'nesting too deep', heredocs, substs, top_seps, masked_ranges
                if i + 2 < n and text[i + 2] == '(':
                    stack.append(('arith', '', i))
                    i += 3
                    continue
                stack.append(('subst', '', i))
                i += 2
                continue
            if nx == '{':
                if len(stack) >= MAX_PRESCAN_DEPTH:
                    return 'nesting too deep', heredocs, substs, top_seps, masked_ranges
                stack.append(('brace', '', i))
                i += 2
                continue
            if nx == '[':
                if len(stack) >= MAX_PRESCAN_DEPTH:
                    return 'nesting too deep', heredocs, substs, top_seps, masked_ranges
                stack.append(('brack', '', i))
                i += 2
                continue
        if ch == '(':
            if len(stack) >= MAX_PRESCAN_DEPTH:
                return 'nesting too deep', heredocs, substs, top_seps, masked_ranges
            if i + 1 < n and text[i + 1] == '(':
                stack.append(('arith', '', i))
                i += 2
                continue
            stack.append(('paren', '', i))
            i += 1
            continue
        if ch == ')':
            if stack and stack[-1][0] in ('paren', 'subst', 'arith'):
                k_kind, quote, start_pos = stack.pop()
                if k_kind == 'subst':
                    sub_body = text[start_pos + 2:i]
                    if re.search(r'(?:^|[;\n|&(\s])case\s+\S+\s+in(?:\s|$)', sub_body):
                        return 'case statement inside a command substitution', heredocs, substs, top_seps, masked_ranges
                    note_subst(sub_body, start_pos + 2, i)
            i += 1
            continue
        if ch == '}' and stack and stack[-1][0] == 'brace':
            # Nested quotes inside `${...}` are data. `"${x:-"'"}"` is one word.
            _, quote, _start_pos = stack.pop()
            i += 1
            continue
        if ch == '<':
            # bash does not read `<<` inside `${...}`, `$((...))`, or `$[...]`.
            if top_kind in ('brace', 'arith', 'brack'):
                i += 1
                continue
            if text[i:i + 3] == '<<<':
                i += 3
                continue
            if i + 1 < n and text[i + 1] == '<':
                seg_text = _segment_before(text, i)
                strip_tabs = False
                k = i + 2
                if k < n and text[k] == '-':
                    strip_tabs = True
                    k += 1
                while k < n and text[k] in ' \t':
                    k += 1
                if k >= n or text[k] in '\n;|&;()<>':
                    return 'heredoc without a delimiter', heredocs, substs, top_seps, masked_ranges
                raw_delim = ''
                quoted_delim = False
                while k < n and text[k] not in ' \t\n;|&;()<>':
                    c = text[k]
                    if c in ('$', '`'):
                        return 'expansion in a heredoc delimiter', heredocs, substs, top_seps, masked_ranges
                    if c == '\\':
                        if k + 1 < n and text[k + 1] == '\n':
                            return 'line continuation in a heredoc delimiter', heredocs, substs, top_seps, masked_ranges
                        quoted_delim = True
                        if k + 1 < n:
                            raw_delim += text[k + 1]
                            k += 2
                            continue
                    if c in ("'", '"'):
                        quoted_delim = True
                        qc = c
                        k += 1
                        while k < n and text[k] != qc:
                            if qc == '"' and text[k] in ('$', '`'):
                                return 'expansion in a heredoc delimiter', heredocs, substs, top_seps, masked_ranges
                            if text[k] == '\\' and qc == '"' and k + 1 < n:
                                raw_delim += text[k + 1]
                                k += 2
                                continue
                            raw_delim += text[k]
                            k += 1
                        k += 1
                        continue
                    raw_delim += c
                    k += 1
                piped_tail = _line_after_heredocs_has_shell_pipe(text, k)
                nl_end = text.find('\n', k)
                line_ctx = _line_before(text, k) + (text[k:] if nl_end < 0 else text[k:nl_end])
                pending_heredocs.append((raw_delim, quoted_delim, strip_tabs, any(s[0] in ('subst', 'bt') for s in stack), seg_text, piped_tail, line_ctx))
                i = k
                continue
        i += 1

    if stack and stack[-1][0] == 'bt':
        return 'unterminated backtick', heredocs, substs, top_seps, masked_ranges
    if stack and stack[-1][0] == 'arith':
        return 'unterminated arithmetic', heredocs, substs, top_seps, masked_ranges
    if stack and stack[-1][0] == 'brack':
        return 'unterminated $[...]', heredocs, substs, top_seps, masked_ranges
    if quote in ("'", '"', 'ansi'):
        return 'unterminated quote', heredocs, substs, top_seps, masked_ranges
    if stack:
        return 'unterminated substitution', heredocs, substs, top_seps, masked_ranges
    return '', heredocs, substs, top_seps, masked_ranges


def _mask_spans(src_text, spans):
    if not spans:
        return src_text
    out = []
    pos = 0
    for s, e in sorted(spans):
        if s >= pos:
            out.append(src_text[pos:s])
            pos = e
    out.append(src_text[pos:])
    return ''.join(out)


def _prepare_text_for_lex(src_text):
    """Protect even `$$` before `'` and `\\r#` so `lex()` never mis-parses `$'` or comments."""
    out = re.sub(r'(?<!\$)(\$\$)+(?=\')', lambda m: 'DHPK_DOLLARS_' * (len(m.group(0)) // 2), src_text)
    out = out.replace('\r#', '\rDHPK_HASH_')
    return out


def _restore_lex_sentinels(tokens):
    for tok in tokens:
        if tok.value and ('DHPK_DOLLARS_' in tok.value or 'DHPK_HASH_' in tok.value):
            tok.value = tok.value.replace('DHPK_DOLLARS_', '$$').replace('DHPK_HASH_', '#')
    return tokens


def _scan_raw_word_flags(src_text):
    """Linear outer scan collecting (is_quoted_or_escaped, is_ansi_sq, is_assign_text) per outer word."""
    n = len(src_text)
    i = 0
    flags = []
    # Skip heredoc bodies simply by tracking line-by-line isn't needed for single-word checks when lex skips them cleanly.
    while i < n:
        ch = src_text[i]
        if ch in ' \t\r\n':
            i += 1
            continue
        if ch in ';&|<>()':
            if src_text[i:i + 3] == '<<<':
                i += 3
            elif src_text[i:i + 2] in ('&&', '||', '<<', '>>', '<>', '>&', '<&', ';;', '|&', '&>', '>|'):
                i += 2
            else:
                i += 1
            continue
        if ch == '#' and (i == 0 or src_text[i - 1] in ' \t\n;|&;()'):
            nl = src_text.find('\n', i)
            i = n if nl < 0 else nl + 1
            continue
        # Read one word
        w_start = i
        quoted = False
        ansi_sq = False
        depth = 0
        q = ''
        while i < n:
            c = src_text[i]
            if q == "'":
                if c == "'":
                    q = ''
                i += 1
                continue
            if q == 'ansi':
                if c == '\\':
                    i += 2
                    continue
                if c == "'":
                    q = ''
                i += 1
                continue
            if q == '"':
                if c == '\\':
                    i += 2
                    continue
                if c == '"':
                    q = ''
                i += 1
                continue
            if depth > 0:
                if c == '\\':
                    i += 2
                    continue
                if c in ('(', '{'):
                    depth += 1
                elif c in (')', '}'):
                    depth -= 1
                i += 1
                continue
            if c in ' \t\r\n;&|<>()':
                break
            if c == '\\':
                quoted = True
                i += 2
                continue
            if c == "'":
                quoted = True
                q = "'"
                i += 1
                continue
            if c == '"':
                quoted = True
                q = '"'
                i += 1
                continue
            if c == '$':
                nx = src_text[i + 1] if i + 1 < n else ''
                if nx == '$':
                    i += 2
                    continue
                if nx == "'":
                    quoted = True
                    ansi_sq = True
                    q = 'ansi'
                    i += 2
                    continue
                if nx in ('(', '{'):
                    depth += 1
                    i += 2
                    continue
            i += 1
        flags.append((src_text[w_start:i], quoted, ansi_sq))
    return flags


def _normalize_operators(tokens):
    """Merge multi-token compound operators (`>|`, `&>`, `&>>`, `>&`, `<&`, `<<<`) and `;` after `|`."""
    out = []
    i = 0
    n = len(tokens)
    while i < n:
        tok = tokens[i]
        if tok.operator and tok.value == '>' and i + 1 < n and tokens[i + 1].operator:
            if tokens[i + 1].value == '|':
                out.append(Token('>|', operator=True))
                i += 2
                continue
            if tokens[i + 1].value == '&':
                out.append(Token('>&', operator=True))
                i += 2
                continue
        if tok.operator and tok.value == '<' and i + 1 < n and tokens[i + 1].operator:
            if tokens[i + 1].value == '&':
                out.append(Token('<&', operator=True))
                i += 2
                continue
            if tokens[i + 1].value == '<<':
                out.append(Token('<<<', operator=True))
                i += 2
                continue
        if tok.operator and tok.value == '&' and i + 1 < n and tokens[i + 1].operator:
            if tokens[i + 1].value in ('>', '>>'):
                out.append(Token('&' + tokens[i + 1].value, operator=True))
                i += 2
                continue
        if tok.operator and tok.value == '<<' and i + 1 < n and tokens[i + 1].operator and tokens[i + 1].value == '<':
            out.append(Token('<<<', operator=True))
            i += 2
            continue
        if tok.operator and tok.value in PIPE_SEPARATORS:
            out.append(tok)
            i += 1
            while i < n and tokens[i].operator and tokens[i].value == ';':
                i += 1
            continue
        out.append(tok)
        i += 1
    return out


def _split_segments(tokens):
    """Split token stream on control separators while retaining redirect operators & tokens."""
    normed = _normalize_operators(tokens)
    segments = []
    cur = []
    for tok in normed:
        if tok.operator and tok.value in SPLIT_SEPARATORS:
            if cur or tok.value in ('(', ')', '|', '|&'):
                segments.append((cur, tok.value))
            cur = []
        else:
            cur.append(tok)
    if cur or not segments:
        segments.append((cur, ''))
    return segments


def _extract_words_and_redirects(tokens):
    """Return (command_words, raw_words, redirects) excluding redirect fd/targets from words."""
    words = []
    redirects = []
    skip_next = 0
    for idx, tok in enumerate(tokens):
        if skip_next:
            skip_next -= 1
            continue
        if tok.operator:
            if tok.value in REDIRECT_OPS:
                fd = ''
                if idx > 0 and tokens[idx - 1].descriptor:
                    fd = tokens[idx - 1].value
                # Process substitutions are lexed as operators (`>`, `(`, `)`)
                # rather than one word. Preserve the whole target so output
                # redirects cannot disappear from the inspection contract.
                if (idx + 2 < len(tokens) and tokens[idx + 1].operator
                        and tokens[idx + 1].value in ('>', '<')
                        and tokens[idx + 2].operator and tokens[idx + 2].value == '('):
                    depth = 1
                    end = idx + 3
                    while end < len(tokens) and depth:
                        if tokens[end].operator and tokens[end].value == '(':
                            depth += 1
                        elif tokens[end].operator and tokens[end].value == ')':
                            depth -= 1
                        end += 1
                    if depth == 0:
                        target = Token(''.join(t.value for t in tokens[idx + 1:end]))
                        redirects.append((tok.value, fd, target))
                        skip_next = end - idx - 1
                    else:
                        redirects.append((tok.value, fd, Token('')))
                elif idx + 1 < len(tokens) and not tokens[idx + 1].operator:
                    redirects.append((tok.value, fd, tokens[idx + 1]))
                    skip_next = 1
                elif (idx + 1 < len(tokens) and tokens[idx + 1].operator
                      and tokens[idx + 1].value in ('>', '<')):
                    redirects.append((tok.value, fd, Token('')))
                    skip_next = 1
                else:
                    # A dangling output redirect is syntactically invalid in
                    # Bash, so retain it as a fail-closed redirect record.
                    redirects.append((tok.value, fd, Token('')))
            elif idx + 2 < len(tokens) and tok.value == '<<' and tokens[idx + 1].operator and tokens[idx + 1].value == '<':
                redirects.append(('<<<', '', tokens[idx + 2]))
                # Skip both `<` and operand
                skip_next = True
            continue
        if tok.descriptor:
            continue
        words.append(tok)
    return words, redirects


def _unwrap_segment_head(words, start_cwd, start_state, var_values=None, env_flags=None, namerefs=None):
    """Unwrap prefix assignments, keywords, and wrappers cleanly.

    Returns dict:
      head_idx: index in words of unwrapped executable or None
      quoted_wrapper: bool
      via_xargs: bool
      stop_fail: bool
      cdpath: bool
      cwd: updated cwd if env -C / cd sets it
      cwd_state: 'literal' | 'unresolved'
      assigns: list[(name, value, dynamic)]
      git_env_relocated: bool
      hook_skip_env: list[str]
    """
    n = len(words)
    k = 0
    quoted_wrapper = False
    via_xargs = False
    stop_fail = False
    cdpath = False
    cwd = start_cwd
    cwd_state = start_state
    assigns = []
    git_env_relocated = False
    used_command_p = False
    allow_assign = True

    def note_assign(wval, dyn):
        nonlocal cdpath, git_env_relocated
        name, _, val = wval.partition('=')
        name = name.rstrip('+')
        assigns.append((name, val, dyn))
        if name == 'CDPATH':
            cdpath = True
        if RELOCATING_VARIABLES.match(name + '=') or re.match(r'^core\.hooksPath=', val, re.I):
            git_env_relocated = True

    while k < n:
        tok = words[k]
        w = tok.value
        if allow_assign and ASSIGNMENT.match(w):
            note_assign(w, tok.dynamic or bool(tok.substitution))
            k += 1
            continue
        allow_assign = False
        if w in PREFIX_KEYWORDS:
            if getattr(tok, '_quoted', False):
                quoted_wrapper = True
            if w == 'time':
                k += 1
                while k < n and words[k].value.startswith('-') and words[k].value != '--':
                    if words[k].value in ('-o', '-f', '--output', '--format'):
                        k += 2
                    else:
                        k += 1
                if k < n and words[k].value == '--':
                    k += 1
                continue
            k += 1
            continue

        base = posixpath.basename(w)
        if base == 'busybox':
            if k + 1 < n and words[k + 1].value in ('sh', 'ash'):
                if tok.parts or tok.dynamic or getattr(tok, '_quoted', False):
                    quoted_wrapper = True
                k += 1
                continue

        if base not in ALL_WRAPPERS and base != 'xargs':
            return {
                'head_idx': k,
                'quoted_wrapper': quoted_wrapper,
                'via_xargs': via_xargs,
                'stop_fail': stop_fail,
                'unmodelled_wrapper': False,
                'xargs_replace': None,
                'used_command_p': used_command_p,
                'cdpath': cdpath,
                'cwd': cwd,
                'cwd_state': cwd_state,
                'assigns': assigns,
                'git_env_relocated': git_env_relocated,
            }

        if tok.dynamic or getattr(tok, '_quoted', False):
            quoted_wrapper = True

        # `find`, `watch`, `su`, `flock`, `sg`, `script` extract their payloads in walk_text; `unbuffer`/`fakeroot`/etc. are unmodelled!
        if base in ('find', 'watch', 'su', 'flock', 'sg', 'script', '.'):
            return {
                'head_idx': k,
                'quoted_wrapper': quoted_wrapper,
                'via_xargs': via_xargs,
                'stop_fail': False,
                'unmodelled_wrapper': False,
                'xargs_replace': None,
                'used_command_p': used_command_p,
                'cdpath': cdpath,
                'cwd': cwd,
                'cwd_state': cwd_state,
                'assigns': assigns,
                'git_env_relocated': git_env_relocated,
            }

        if base in EXTRA_EXEC_WRAPPERS:
            return {
                'head_idx': None,
                'quoted_wrapper': quoted_wrapper,
                'via_xargs': via_xargs,
                'stop_fail': True,
                'unmodelled_wrapper': True,
                'xargs_replace': None,
                'wrapper_name': base,
                'wrapper_index': k,
                'used_command_p': used_command_p,
                'cdpath': cdpath,
                'cwd': cwd,
                'cwd_state': 'unresolved',
                'assigns': assigns,
                'git_env_relocated': git_env_relocated,
            }

        if base == 'xargs':
            found = xargs_command(words, k)
            via_xargs = True
            xrep = None
            xi = k + 1
            bad_xopt = False
            while xi < n:
                xw = words[xi].value
                if xw == '--':
                    xi += 1
                    break
                if not xw.startswith('-') or len(xw) == 1:
                    break
                if xw in ('-I', '--replace'):
                    xrep = words[xi + 1].value if xi + 1 < n else '{}'
                    xi += 2
                    continue
                if xw.startswith('-I') and len(xw) > 2:
                    xrep = xw[2:]
                    xi += 1
                    continue
                if xw.startswith('--replace='):
                    xrep = xw.split('=', 1)[1] or '{}'
                    xi += 1
                    continue
                if xw == '-i' or (xw.startswith('-i') and len(xw) > 2):
                    xrep = xw[2:] or '{}'
                    xi += 1
                    continue
                if not option_keeps_directory('xargs', xw) and xw not in ('-0', '-t', '-r', '-p', '-o', '-x', '--null', '--no-run-if-empty', '--verbose', '--interactive', '--open-tty', '--exit'):
                    if xw.startswith(('-n', '-P', '-L', '-l', '-s', '-E', '-e', '-d', '-a', '--max-args', '--max-procs', '--max-lines', '--max-chars', '--eof', '--delimiter', '--arg-file')):
                        if '=' not in xw and len(xw) == 2:
                            xi += 1
                    else:
                        bad_xopt = True
                xi += 1
            if xrep is not None or bad_xopt:
                cwd_state = 'unresolved'
                return {
                    'head_idx': xi if xi < n else None,
                    'quoted_wrapper': quoted_wrapper,
                    'via_xargs': via_xargs,
                    'stop_fail': True,
                    'unmodelled_wrapper': bad_xopt,
                    'xargs_replace': xrep,
                    'wrapper_name': base,
                    'wrapper_index': k,
                    'used_command_p': used_command_p,
                    'cdpath': cdpath,
                    'cwd': cwd,
                    'cwd_state': 'unresolved',
                    'assigns': assigns,
                    'git_env_relocated': git_env_relocated,
                }
            if found:
                sub_words = found[0]
                tail_offset = len(words) - len(sub_words)
                if tail_offset > k:
                    k = tail_offset
                    continue
            stop_fail = True
            return {
                'head_idx': xi if xi < n else None,
                'quoted_wrapper': quoted_wrapper,
                'via_xargs': via_xargs,
                'stop_fail': stop_fail,
                'unmodelled_wrapper': False,
                'xargs_replace': None,
                'wrapper_name': base,
                'wrapper_index': k,
                'used_command_p': used_command_p,
                'cdpath': cdpath,
                'cwd': cwd,
                'cwd_state': cwd_state,
                'assigns': assigns,
                'git_env_relocated': git_env_relocated,
            }

        if base == 'env':
            # Extract `-S` / `--split-string` payload preserving redirects (`>`), env options (`-i`, `-C`), and args.
            split_payload = None
            split_end = k + 1
            scan_i = k + 1
            while scan_i < n:
                sw = words[scan_i].value
                if sw == '--':
                    break
                if ASSIGNMENT.match(sw):
                    scan_i += 1
                    continue
                if not sw.startswith('-') or len(sw) == 1:
                    break
                if sw.startswith('--split-string='):
                    split_payload = sw.split('=', 1)[1]
                    split_end = scan_i + 1
                    break
                if sw == '--split-string' and scan_i + 1 < n:
                    split_payload = words[scan_i + 1].value
                    split_end = scan_i + 2
                    break
                if not sw.startswith('--') and 'S' in sw[1:]:
                    idx_s = sw.index('S')
                    rest_s = sw[idx_s + 1:]
                    if rest_s:
                        split_payload = rest_s
                        split_end = scan_i + 1
                    elif scan_i + 1 < n:
                        split_payload = words[scan_i + 1].value
                        split_end = scan_i + 2
                    else:
                        split_payload = ''
                        split_end = scan_i + 1
                    break
                scan_i += 2 if (sw in ('-u', '-C', '--unset', '--chdir') or cluster_takes_next(sw, 'uC')) else 1
            if split_payload is not None:
                return {
                    'head_idx': None,
                    'quoted_wrapper': quoted_wrapper,
                    'via_xargs': via_xargs,
                    'stop_fail': False,
                    'cdpath': cdpath,
                    'cwd': cwd,
                    'cwd_state': cwd_state,
                    'assigns': assigns,
                    'git_env_relocated': git_env_relocated,
                    'env_split_payload': split_payload,
                    'env_split_tail': words[split_end:],
                }
        # Skip wrapper and its options
        wrapper_index = k
        k += 1
        allow_assign = (base == 'env')
        if base in RELOCATING_WRAPPERS:
            cwd_state = 'unresolved'
        while k < n:
            ow = words[k].value
            if ow == '--':
                k += 1
                break
            if base == 'env' and ASSIGNMENT.match(ow):
                note_assign(ow, words[k].dynamic or bool(words[k].substitution))
                k += 1
                continue
            if not ow.startswith('-') or len(ow) == 1:
                break
            if base == 'env' and (ow == '-C' or ow.startswith('--chdir=')):
                val_tok = words[k] if '=' in ow else (words[k + 1] if k + 1 < n else None)
                val = ow.split('=', 1)[1] if '=' in ow else (val_tok.value if val_tok else '')
                dir_prefix = '--chdir=' if '=' in ow else ''
                resolved_dir = _resolve_assigned_absolute_directory(
                    val_tok, var_values, env_flags, namerefs, prefix=dir_prefix,
                )
                dyn_c = (
                    not val_tok
                    or val_tok.dynamic
                    or bool(val_tok.substitution)
                    or val_tok.glob
                    or getattr(val_tok, '_ansi_sq', False)
                )
                if resolved_dir is not None:
                    if cwd_state in ('cwd', 'literal'):
                        cwd = norm_path(resolved_dir, cwd)
                        cwd_state = 'literal'
                elif not val or dyn_c:
                    cwd_state = 'unresolved'
                elif cwd_state in ('cwd', 'literal'):
                    cwd = norm_path(val, cwd)
                    cwd_state = 'literal'
                k += 1 if '=' in ow else 2
                continue
            if base == 'command' and ow.startswith('-') and not ow.startswith('--'):
                if 'p' in ow:
                    used_command_p = True
                if 'v' in ow or 'V' in ow:
                    return {
                        'head_idx': None, 'quoted_wrapper': quoted_wrapper, 'via_xargs': via_xargs,
                        'stop_fail': False, 'unmodelled_wrapper': False, 'xargs_replace': None,
                        'used_command_p': used_command_p,
                        'cdpath': cdpath, 'cwd': cwd, 'cwd_state': cwd_state,
                        'assigns': assigns, 'git_env_relocated': git_env_relocated,
                    }
            if base in DIRECTORY_SAFE_OPTIONS and not option_keeps_directory(base, ow):
                cwd_state = 'unresolved'
                stop_fail = True
                return {
                    'head_idx': k, 'quoted_wrapper': quoted_wrapper, 'via_xargs': via_xargs,
                    'stop_fail': True, 'unmodelled_wrapper': True, 'xargs_replace': None,
                    'wrapper_name': base, 'wrapper_index': wrapper_index,
                    'used_command_p': used_command_p,
                    'cdpath': cdpath, 'cwd': cwd, 'cwd_state': 'unresolved',
                    'assigns': assigns, 'git_env_relocated': git_env_relocated,
                }
            k += 1
            if ow in LONG_VALUE_OPTIONS.get(base, ()) or (
                not ow.startswith('--') and base in WRAPPERS and cluster_takes_next(ow, WRAPPERS[base])
            ):
                k += 1
            elif base in ('timeout', 'nice') and ow.startswith(('-n', '--adjustment', '-s', '--signal', '-k', '--kill-after')):
                if '=' not in ow and len(ow) == 2:
                    k += 1
        if base in ('timeout', 'chroot') and k < n:
            k += 1  # DURATION or NEWROOT
    return {
        'head_idx': None,
        'quoted_wrapper': quoted_wrapper,
        'via_xargs': via_xargs,
        'stop_fail': stop_fail,
        'cdpath': cdpath,
        'cwd': cwd,
        'cwd_state': cwd_state,
        'assigns': assigns,
        'git_env_relocated': git_env_relocated,
        'words': words,
    }


def fold_case(text):
    """Locale-independent case fold handling ASCII + Turkish U+0130/U+0131 -> i (#1515)."""
    if not text:
        return ''
    # The ANSI-C lexer represents escaped octets as individual characters.
    text = text.replace('\xc4\xb0', '\u0130').replace('\xc4\xb1', '\u0131')
    return text.replace('\u0130', 'i').replace('\u0131', 'i').lower()


_GIT_SAFE_READONLY_SUBS = frozenset((
    'status', 'diff', 'log', 'show', 'branch', 'tag', 'rev-parse', 'ls-files',
    'grep', 'describe', 'shortlog', 'blame', 'cat-file', 'ls-tree', 'diff-tree',
    'diff-index', 'diff-files', 'version', '--version', '--help', '-h',
))


def is_risky_folded_git_command(raw_val):
    """True when `raw_val` represents an unsafe/mutating git invocation or bypass flag if executed."""
    folded = fold_case(raw_val)
    if '--no-verify' in folded or 'core.hookspath' in folded:
        return True
    if not re.search(r'(?:^|[\s;|&(/])git(?:$|[\s;|&])', folded):
        return False
    # Handle `$(git rev-parse ...)` / `$(git diff ...)` read-only substitution producing a non-command path (`$root/bin/run`)
    if '$(' in folded and any(ro in folded for ro in ('git rev-parse', 'git diff', 'git status', 'git log')):
        return False
    if any(ch in folded for ch in (';', '&', '|', '$(', '`', '\n')):
        return True
    words = folded.split()
    if not words:
        return False
    idx = 0
    while idx < len(words) and '=' in words[idx]:
        idx += 1
    if idx >= len(words):
        return False
    if posixpath.basename(words[idx]) != 'git':
        # e.g. `/repo/git-tool/run` is not `git` command itself unless flag/bypass present
        return False
    # Inspect git subcommand after global flags
    j = idx + 1
    sub = ''
    while j < len(words):
        w = words[j]
        if w in ('-c', '-C', '--git-dir', '--work-tree', '--config-env'):
            j += 2
            continue
        if w.startswith('-'):
            j += 1
            continue
        sub = w
        break
    if not sub:
        return False
    if sub in ('stash', 'worktree'):
        return not (j + 1 < len(words) and words[j + 1] == 'list')
    if sub == 'config':
        return any('hookspath' in w for w in words[j + 1:])
    if sub in _GIT_SAFE_READONLY_SUBS:
        return False
    return True


def _shell_unquote(text):
    """Drop the quote characters bash removes while it builds one word."""
    return text.replace("'", '').replace('"', '')


def _param_transform(value, op, arg):
    """Apply one `${name op arg}` rewrite to a value the text already shows."""
    if op != 'other':
        return value
    if arg.startswith('//'):
        rest = arg[2:]
        if '/' in rest:
            pat, _, repl = rest.partition('/')
            return value.replace(pat, repl) if pat else value
        return value
    if arg.startswith('/'):
        rest = arg[1:]
        if '/' in rest:
            pat, _, repl = rest.partition('/')
            return value.replace(pat, repl, 1) if pat else value
        return value
    if arg.startswith(('%', '#')):
        longest = arg.startswith(('%%', '##'))
        pat = arg[2:] if longest else arg[1:]
        if not pat:
            return value
        if arg[0] == '%' and value.endswith(pat):
            return value[:-len(pat)]
        if arg[0] == '#' and value.startswith(pat):
            return value[len(pat):]
        return value
    if arg == '@L' or any(ch in arg for ch in ',^~'):
        return fold_case(value)
    return value


def _expand_word_values(tok, var_values, namerefs=None, ifs_chars='', *, positionals=(), case_vars=()):
    """Visible values of one word: parameter rewrites, array elements, and a custom IFS split."""
    namerefs = namerefs or {}
    var_values = var_values or {}
    if tok is None:
        return []
    parts = getattr(tok, 'parts', None)
    if not parts or len(parts) != 1 or isinstance(parts[0], tuple):
        return [tok.value]
    pt = parts[0]
    arg = getattr(pt, 'arg', '') or ''
    name = getattr(pt, 'name', '') or ''
    indirect = name.startswith('!')
    if indirect:
        name = name[1:]
    if name in namerefs:
        name = namerefs[name]
    base = name.split('[', 1)[0]
    op = getattr(pt, 'op', '') or ''
    if arg in ('[@]', '[*]') or arg.startswith(('[@]/', '[*]/')):
        elems = list(var_values.get(base, []))
        if len(elems) > 1 and elems[-1] == ' '.join(elems[:-1]):
            elems = elems[:-1]
        if arg.startswith(('[@]/', '[*]/')):
            elems = [_param_transform(el, 'other', arg[3:]) for el in elems]
        return [' '.join(elems)] if elems else []
    if base.isdigit() and 0 < int(base) <= len(positionals):
        vals = [positionals[int(base) - 1]]
    elif indirect:
        vals = [value for target in var_values.get(base, ()) for value in var_values.get(target, ())]
    else:
        vals = list(var_values.get(base, []))
    if base in case_vars:
        vals = [fold_case(value) for value in vals]
    if op in (':-', '-', ':=', '=') and (not vals or vals == ['']):
        vals = [_shell_unquote(arg.replace('\\', ''))]
    vals = [_param_transform(v, op, arg) for v in vals]
    if ifs_chars and not getattr(pt, 'quoted', False):
        splitter = re.compile('[' + re.escape(ifs_chars) + ']+')
        vals = [' '.join(pieces) if len(pieces) > 1 else value
                for value in vals
                for pieces in ([p for p in splitter.split(value) if p],)]
    return vals


def _su_shape(operands):
    """Return `(login, unknown)` for a `su` operand list. Login switches the cwd."""
    login = False
    unknown = False
    known_long = {
        '--login', '--preserve-environment', '--pty', '--help', '--version',
        '--shell', '--group', '--supp-group', '--whitelist-environment',
        '--command', '--session-command',
    }
    value_long = {'--shell', '--group', '--supp-group', '--whitelist-environment'}
    i = 0
    while i < len(operands):
        word = operands[i].value
        if word == '--':
            break
        if word == '-':
            login = True
            i += 1
            continue
        if word.startswith('--'):
            name = word.split('=', 1)[0]
            if name == '--login':
                login = True
            if name not in known_long:
                unknown = True
            if name in value_long and '=' not in word:
                i += 2
                continue
            i += 1
            continue
        if len(word) > 1 and word[0] == '-' and word[1] != '-':
            for ch in word[1:]:
                if ch == 'l':
                    login = True
                elif ch not in 'cmpPhVsgGw':
                    unknown = True
            i += 1
            continue
        i += 1
    return login, unknown


def _is_risky_flag_value(raw_val, sub):
    """True when a flag value resolved from variable/expansion can bypass hooks or set hooksPath."""
    folded = fold_case(raw_val)
    if 'core.hookspath' in folded:
        return 3
    for tok_w in folded.split():
        if tok_w == '--no-verify' or (tok_w.startswith('--no-v') and '--no-verify'.startswith(tok_w)):
            return 1
        if any(ch in tok_w for ch in '*?['):
            if fnmatch.fnmatchcase('--no-verify', tok_w):
                return 1
            if sub == 'commit' and fnmatch.fnmatchcase('-n', tok_w):
                return 1
        if sub == 'commit' and re.match(r'^-[a-mo-zA-MO-Z]*n[a-zA-Z]*$', tok_w):
            return 1
    return 0


def _shopt_lastpipe_mode(cmd_ws):
    """True when shopt enables lastpipe, False when it disables it, None otherwise."""
    vals = [w.value for w in cmd_ws[1:]]
    if 'lastpipe' not in vals:
        return None
    on = off = False
    for val in vals:
        if val == '-s' or (val.startswith('-') and not val.startswith('--') and 's' in val and 'u' not in val):
            on = True
        if val == '-u' or (val.startswith('-') and not val.startswith('--') and 'u' in val):
            off = True
    if on and not off:
        return True
    if off and not on:
        return False
    return None


def _collect_taint_env(tokens, initial_positionals=None, inherit_lastpipe=False, inherit_ifs=''):
    """Collect visible variable bindings, positional args, arrays, loop vars, printf/read, and namerefs."""
    var_values = {}   # name -> list[str]
    case_vars = set() # variables declared with -l / -u
    namerefs = {}     # ref_name -> target_name
    rebound_vars = set()  # variables bound >1 times or dynamically/conditionally
    opaque_vars = set()   # variables assigned from unknown read/subst/mapfile
    tainted_vars = set()  # values that came from a command, a pipe, or a prior binding
    env_flags = {
        'custom_ifs': bool(inherit_ifs),
        'ifs_chars': inherit_ifs,
        'dynamic_head': False,
        'cdpath_dirty': False,
        'startup_stdin': False,
        'assign_limit': False,
        'seg_last_args': [],
    }
    assign_count = 0
    positionals = list(initial_positionals or [])
    copy_edges = []   # (dst_var, src_var)
    pending_for_pos = []  # loop_var for `for b;` without `in`

    def add_val(name, val, mark_rebind=False):
        nonlocal assign_count
        if not name:
            return
        assign_count += 1
        if assign_count > MAX_ASSIGNMENTS:
            env_flags['assign_limit'] = True
        if name == 'CDPATH':
            env_flags['cdpath_dirty'] = True
        if name in ('BASH_ENV', 'ENV') and val == '/dev/stdin':
            env_flags['startup_stdin'] = True
        if name in ('GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_COMMON_DIR'):
            pass
        lst = var_values.setdefault(name, [])
        if lst and mark_rebind:
            rebound_vars.add(name)
        elif lst and val not in lst:
            rebound_vars.add(name)
        if val not in lst:
            lst.append(val)

    def _apply_subst_transform(text_val, op, parg):
        if op == 'other':
            if parg.startswith(('[@]/', '[*]/')):
                parg = parg[3:]
            elif parg in ('[@]', '[*]'):
                return text_val
        if op == 'other' and parg.startswith('/'):
            rest_p = parg[2:] if parg.startswith('//') else parg[1:]
            if '/' in rest_p:
                pat, _, repl = rest_p.partition('/')
                return text_val.replace(pat, repl)
        if op and (',' in op or '^' in op or (op == 'other' and any(c in parg for c in (',', '^')))):
            return fold_case(text_val)
        return text_val

    def resolve_expr_str(tok, seg_last=''):
        """Resolve literal string and any ${var} references using current var_values."""
        if not tok.parts:
            return [tok.value]
        vals = ['']
        for part in tok.parts:
            if isinstance(part, tuple):
                ch, _q = part
                vals = [v + ch for v in vals]
                continue
            pname = getattr(part, 'name', '')
            op = getattr(part, 'op', '') or ''
            parg = getattr(part, 'arg', '') or ''
            indirect = pname.startswith('!')
            if indirect:
                pname = pname[1:]
            if pname in namerefs:
                pname = namerefs[pname]
            if pname == '_':
                vals = [v + (seg_last or '$_') for v in vals]
                continue
            if pname in ('@', '*'):
                joined = ' '.join(positionals)
                vals = [v + joined for v in vals]
                continue
            if pname.isdigit() and int(pname) >= 1:
                idx_p = int(pname) - 1
                pval = positionals[idx_p] if idx_p < len(positionals) else ''
                candidates = [pval] if pval else []
            elif indirect:
                candidates = []
                for target_n in var_values.get(pname, []):
                    candidates.extend(var_values.get(target_n, []))
            else:
                candidates = list(var_values.get(pname, []))
            if op in (':-', '-', ':=', '=') and parg and (not candidates or candidates == ['']):
                candidates = [_shell_unquote(parg.replace('\\', ''))]
            elif op in (':=', '=') and parg and not op.startswith('?'):
                cleaned = parg.strip("'\"")
                add_val(pname, cleaned, mark_rebind=True)
            if not candidates:
                candidates = [tok.value]
            next_vals = []
            for v in vals:
                for c in candidates[:8]:
                    cand_s = fold_case(c) if pname in case_vars else c
                    cand_s = _apply_subst_transform(cand_s, op, parg)
                    next_vals.append(v + cand_s)
            vals = next_vals[:16]
        return vals

    # Pre-scan array literal assignments `NAME=( elem ... )` that `lex()` splits at `(` / `)`
    i_arr = 0
    while i_arr + 2 < len(tokens):
        t0 = tokens[i_arr]
        if (
            not t0.operator
            and t0.value.endswith('=')
            and ASSIGNMENT.match(t0.value)
            and tokens[i_arr + 1].operator and tokens[i_arr + 1].value == '('
        ):
            arr_name = t0.value[:-1].rstrip('+')
            k_arr = i_arr + 2
            elems = []
            while k_arr < len(tokens) and not (tokens[k_arr].operator and tokens[k_arr].value == ')'):
                if not tokens[k_arr].operator:
                    elems.append(tokens[k_arr].value)
                k_arr += 1
            if elems:
                lst_a = var_values.setdefault(arr_name, [])
                for el in elems:
                    key_m = re.match(r'^\[(.*)]=', el)
                    if key_m:
                        env_flags.setdefault('array_keys', {}).setdefault(arr_name, []).append(key_m.group(1))
                    if el not in lst_a:
                        lst_a.append(el)
                if len(elems) > 1:
                    joined_a = ' '.join(elems)
                    if joined_a not in lst_a:
                        lst_a.append(joined_a)
            i_arr = k_arr + 1
            continue
        i_arr += 1

    prev_last = ''
    prev_sep = ''
    allexport = False
    lastpipe_on = bool(inherit_lastpipe)
    paren_depth = 0
    cond_depth = 0
    fn_brace_depth = 0
    _segs_all = _split_segments(tokens)

    def finish_scope(sep_now, scope_words):
        nonlocal paren_depth, cond_depth
        if sep_now == ')':
            paren_depth = max(0, paren_depth - 1)
        if scope_words and scope_words[0].value in ('fi', 'done', 'esac'):
            cond_depth = max(0, cond_depth - 1)

    for seg_i_t, (seg_toks, sep) in enumerate(_segs_all):
        ws, redirects = _extract_words_and_redirects(seg_toks)
        opened_by = prev_sep
        in_pipe = opened_by in PIPE_SEPARATORS
        prev_sep = sep
        if sep == '(':
            paren_depth += 1
        if any(not t.operator and t.value == '{' for t in seg_toks):
            fn_brace_depth += 1
        if any(not t.operator and t.value == '}' for t in seg_toks):
            fn_brace_depth = max(0, fn_brace_depth - 1)
        raw_head = ws[0].value if ws else ''
        if raw_head in ('if', 'while', 'until', 'case'):
            cond_depth += 1
        while ws and ws[0].value in ('{', 'do', 'then', 'else', 'elif', 'if'):
            ws = ws[1:]
        env_flags['seg_last_args'].append(prev_last)
        if not ws:
            finish_scope(sep, ws)
            continue
        seg_last_here = prev_last
        prev_last = ws[-1].value
        for t in ws:
            indexed = re.match(r'^([A-Za-z_][A-Za-z0-9_]*)\[[^\]]*]\+?=(.*)$', t.value)
            if indexed:
                add_val(indexed.group(1), indexed.group(2))
            if t.parts:
                for part in t.parts:
                    if not isinstance(part, tuple) and getattr(part, 'op', '') in (':=', '='):
                        pn = getattr(part, 'name', '')
                        pa = (getattr(part, 'arg', '') or '').strip("'\"")
                        if pn:
                            add_val(pn, pa, mark_rebind=True)
        # Process prefix assignments cleanly (skip empty `arr=(...)` prefix handled by array scan)
        head_pos = 0
        while head_pos < len(ws) and ASSIGNMENT.match(ws[head_pos].value):
            aw = ws[head_pos]
            raw_lhs, _, aval = aw.value.partition('=')
            is_append = raw_lhs.endswith('+')
            aname = raw_lhs.rstrip('+')
            if aname == 'IFS' and aval not in (' \t\n', '') and paren_depth == 0 and sep not in PIPE_SEPARATORS and sep != '&' and (not in_pipe or lastpipe_on):
                env_flags['custom_ifs'] = True
                env_flags['ifs_chars'] = aval
            if aname == 'CDPATH':
                env_flags['cdpath_dirty'] = True
            if _RELOC_ASSIGN_RE.match(aw.value) and allexport and paren_depth == 0 and sep != '&' and not in_pipe:
                env_flags['exported_reloc'] = True
            if aname == 'SHELLOPTS' and 'allexport' in aval and (head_pos + 1 < len(ws) or allexport):
                env_flags['child_allexport'] = True
                env_flags['exported_shell_env'] = True
            if aname in ('BASH_ENV', 'ENV') and (head_pos + 1 < len(ws) or allexport):
                env_flags['exported_shell_env'] = True
            if aw.value.endswith('=') and sep == '(' and head_pos == len(ws) - 1:
                head_pos += 1
                continue
            if aw.parts:
                for pt in aw.parts:
                    if not isinstance(pt, tuple) and getattr(pt, 'name', ''):
                        copy_edges.append((aname, getattr(pt, 'name', '').lstrip('!')))
            if aw.substitution:
                for vn in re.findall(r'\$\{?([A-Za-z_][A-Za-z0-9_]*)', aw.substitution):
                    copy_edges.append((aname, vn))
                add_val(aname, aw.substitution)
                opaque_vars.add(aname)
            for rv in resolve_expr_str(aw, seg_last_here):
                _, _, rval = rv.partition('=')
                if rval.startswith('(') and rval.endswith(')'):
                    rval = rval[1:-1]
                if is_append and aname in var_values:
                    for old_v in list(var_values[aname]):
                        add_val(aname, old_v + rval)
                else:
                    add_val(aname, rval)
                if aname in namerefs:
                    add_val(namerefs[aname], rval, mark_rebind=True)
            head_pos += 1
        if head_pos >= len(ws):
            finish_scope(sep, ws)
            continue
        cmd_tok = ws[head_pos]
        cmd_ws = ws[head_pos:]
        head = posixpath.basename(cmd_tok.value)
        if cmd_tok.dynamic:
            env_flags['dynamic_head'] = True
        if head in ('declare', 'typeset', 'local', 'export', 'readonly'):
            is_case = any(w.value.startswith('-') and ('l' in w.value or 'u' in w.value) for w in cmd_ws[1:] if w.value.startswith('-'))
            is_nameref = any(w.value.startswith('-') and 'n' in w.value for w in cmd_ws[1:] if w.value.startswith('-'))
            for aw in cmd_ws[1:]:
                if aw.value.startswith('-'):
                    continue
                if '=' in aw.value or head == 'export':
                    aname, _, aval = aw.value.partition('=')
                    aname = aname.rstrip('+')
                    if aname in ('BASH_ENV', 'ENV', 'SHELLOPTS'):
                        env_flags['exported_shell_env'] = True
                    reloc_cmd = head in ('export', 'declare', 'typeset', 'local') or (head == 'readonly' and allexport)
                    if reloc_cmd and paren_depth == 0 and sep != '&' and (not in_pipe or lastpipe_on) and _RELOC_ASSIGN_RE.match(aname + '=' + aval):
                        env_flags['exported_reloc'] = True
                if '=' in aw.value:
                    aname, _, aval = aw.value.partition('=')
                    is_append = aname.endswith('+')
                    aname = aname.rstrip('+')
                    if '[' in aname:
                        aname = aname.split('[', 1)[0]
                    if aname == 'IFS' and aval not in (' \t\n', '') and paren_depth == 0 and sep not in PIPE_SEPARATORS and sep != '&' and (not in_pipe or lastpipe_on):
                        env_flags['custom_ifs'] = True
                        env_flags['ifs_chars'] = aval
                    if aname == 'CDPATH':
                        env_flags['cdpath_dirty'] = True
                    if is_case:
                        case_vars.add(aname)
                    if is_nameref:
                        target = aval.replace('"', '').replace("'", '')
                        if aw.parts:
                            resolved = resolve_expr_str(aw, seg_last_here)
                            if resolved:
                                target = resolved[0].partition('=')[2].replace('"', '').replace("'", '')
                        namerefs[aname] = target
                        if target == 'CDPATH':
                            env_flags['cdpath_dirty'] = True
                    else:
                        if aw.parts:
                            for pt in aw.parts:
                                if not isinstance(pt, tuple) and getattr(pt, 'name', ''):
                                    copy_edges.append((aname, getattr(pt, 'name', '').lstrip('!')))
                        if aw.substitution:
                            for vn in re.findall(r'\$\{?([A-Za-z_][A-Za-z0-9_]*)', aw.substitution):
                                copy_edges.append((aname, vn))
                            add_val(aname, aw.substitution)
                            opaque_vars.add(aname)
                        for rv in resolve_expr_str(aw, seg_last_here):
                            _, _, rval = rv.partition('=')
                            if rval.startswith('(') and rval.endswith(')'):
                                rval = rval[1:-1]
                            if is_append and aname in var_values:
                                for old_v in list(var_values[aname]):
                                    add_val(aname, old_v + rval, mark_rebind=True)
                            else:
                                add_val(aname, rval, mark_rebind=bool(aw.parts or getattr(cmd_tok, '_quoted', False) or getattr(aw, '_quoted', False)))
                                if aname in namerefs:
                                    add_val(namerefs[aname], rval, mark_rebind=True)
        elif head == 'printf' and len(cmd_ws) >= 3 and any(w.value.startswith('-v') for w in cmd_ws[1:3]):
            v_idx = next(idx for idx in range(1, len(cmd_ws)) if cmd_ws[idx].value.startswith('-v'))
            if cmd_ws[v_idx].value == '-v' and v_idx + 1 < len(cmd_ws):
                name_tok = cmd_ws[v_idx + 1]
                names = resolve_expr_str(name_tok, seg_last_here)
                tname = names[0] if names else name_tok.value
                vals_p = ' '.join(w.value for w in cmd_ws[v_idx + 2:])
            else:
                tname = cmd_ws[v_idx].value[2:]
                vals_p = ' '.join(w.value for w in cmd_ws[v_idx + 1:])
            if tname:
                if allexport and _RELOC_ASSIGN_RE.match(tname + '='):
                    env_flags['exported_reloc'] = True
                add_val(tname, vals_p, mark_rebind=True)
                if cmd_ws[v_idx + 1:] and any(w.dynamic or w.substitution for w in cmd_ws[v_idx + 1:]):
                    opaque_vars.add(tname)
                if cmd_ws[v_idx + 1:] and any(w.substitution for w in cmd_ws[v_idx + 1:]):
                    tainted_vars.add(tname)
        elif (
            head == 'eval' and len(cmd_ws) == 2 and not cmd_ws[1].dynamic
            and not cmd_ws[1].substitution and paren_depth == 0 and fn_brace_depth == 0
            and sep not in PIPE_SEPARATORS and sep != '&' and (not in_pipe or lastpipe_on)
        ):
            assignment = re.fullmatch(r'(?:export[ \t]+)?IFS=([,:])', cmd_ws[1].value)
            if assignment:
                env_flags['custom_ifs'] = True
                env_flags['ifs_chars'] = assignment.group(1)
        elif head == 'shopt' and paren_depth == 0 and fn_brace_depth == 0 and sep not in PIPE_SEPARATORS and sep != '&' and (not in_pipe or lastpipe_on):
            mode = _shopt_lastpipe_mode(cmd_ws)
            can_clear = cond_depth == 0 and opened_by not in ('&&', '||')
            if mode is True:
                lastpipe_on = True
            elif mode is False and can_clear:
                lastpipe_on = False
        elif head == 'set' and len(cmd_ws) >= 2:
            can_set = paren_depth == 0 and not in_pipe and sep != '&'
            can_clear = can_set and fn_brace_depth == 0 and cond_depth == 0 and opened_by not in ('&&', '||')
            short_on = any(w.value == '-a' or (w.value.startswith('-') and not w.value.startswith('--') and 'a' in w.value[1:]) for w in cmd_ws[1:])
            long_on = any(w.value == 'allexport' for w in cmd_ws[1:]) and any(w.value in ('-o', '-oallexport') for w in cmd_ws[1:])
            short_off = any(w.value == '+a' for w in cmd_ws[1:])
            long_off = any(w.value == 'allexport' for w in cmd_ws[1:]) and any(w.value in ('+o', '+oallexport') for w in cmd_ws[1:])
            if can_set and (short_on or long_on):
                allexport = True
            if can_clear and (short_off or long_off):
                allexport = False
            if cmd_ws[1].value == '--':
                args_s = cmd_ws[2:]
            elif cmd_ws[1].value in ('-e', '-u', '-x', '-o', '-a', '+e', '+u', '+x', '+o', '+a', '-euo', '-eo', '-eu'):
                args_s = [w for w in cmd_ws[2:] if w.value != 'pipefail']
            else:
                args_s = [w for w in cmd_ws[1:] if w.value != '--' and not w.value.startswith(('+', '-'))]
            if args_s or cmd_ws[1].value == '--':
                positionals = []
                for a in args_s:
                    for rv in resolve_expr_str(a, seg_last_here):
                        positionals.append(rv)
        elif head in ('bash', 'sh') and any(w.value == '-a' or w.value == 'allexport' for w in cmd_ws[1:]):
            env_flags['child_allexport'] = True
        elif head in ('for', 'select') and len(cmd_ws) >= 4 and cmd_ws[2].value == 'in':
            loop_var = cmd_ws[1].value
            for item in cmd_ws[3:]:
                if item.value in ('do', ';'):
                    break
                for rv in resolve_expr_str(item, seg_last_here):
                    add_val(loop_var, rv, mark_rebind=True)
                if item.substitution:
                    add_val(loop_var, item.substitution, mark_rebind=True)
                    opaque_vars.add(loop_var)
                    tainted_vars.add(loop_var)
                if item.parts:
                    for pt in item.parts:
                        if not isinstance(pt, tuple) and getattr(pt, 'name', ''):
                            copy_edges.append((loop_var, getattr(pt, 'name', '').lstrip('!')))
        elif head == 'for' and len(cmd_ws) >= 2 and (len(cmd_ws) < 3 or cmd_ws[2].value != 'in'):
            pending_for_pos.append(cmd_ws[1].value)
        elif head in ('read', 'mapfile', 'readarray'):
            name_tok = next((w for w in reversed(cmd_ws[1:]) if not w.value.startswith('-') and not ASSIGNMENT.match(w.value)), None)
            target_names = resolve_expr_str(name_tok, seg_last_here) if name_tok is not None else []
            target_var = target_names[0] if target_names else ''
            hs_list = [r_tok for r_op, _, r_tok in redirects if r_op == '<<<']
            hs = hs_list[-1] if hs_list else None
            in_redir = any(r_op in ('<', '<>') for r_op, _, _ in redirects)
            in_subshell = paren_depth - (1 if sep == '(' else 0) > 0
            if not in_subshell and target_var == 'CDPATH':
                env_flags['cdpath_dirty'] = True
            if not in_subshell and allexport and _RELOC_ASSIGN_RE.match(target_var + '='):
                env_flags['exported_reloc'] = True
            if in_subshell:
                pass
            elif target_var and hs is not None:
                resolved_hs = resolve_expr_str(hs, seg_last_here) or [hs.value]
                names = [
                    w.value for w in cmd_ws[1:]
                    if not w.value.startswith('-') and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', w.value)
                ]
                ifs = env_flags.get('ifs_chars', '')
                if len(names) > 1 and len(resolved_hs) == 1 and '$' not in resolved_hs[0] and '`' not in resolved_hs[0]:
                    if ifs:
                        fields = re.split('[' + re.escape(ifs) + ']+', resolved_hs[0], maxsplit=len(names) - 1)
                    else:
                        fields = re.split(r'[ \t]+', resolved_hs[0].strip(' \t'), maxsplit=len(names) - 1)
                    for i, name in enumerate(names):
                        add_val(name, fields[i] if i < len(fields) else '', mark_rebind=True)
                else:
                    for rv in resolved_hs:
                        add_val(target_var, rv, mark_rebind=True)
                if hs.substitution or any(rv.startswith('$') for rv in resolved_hs):
                    opaque_vars.add(target_var)
                    if hs.substitution:
                        add_val(target_var, hs.substitution, mark_rebind=True)
                        tainted_vars.add(target_var)
            elif target_var and (in_pipe or in_redir or head == 'read'):
                if target_var in var_values:
                    rebound_vars.add(target_var)
                    tainted_vars.add(target_var)
                opaque_vars.add(target_var)
                process_subst = sep == '(' and bool(seg_toks) and seg_toks[-1].operator and seg_toks[-1].value == '<'
                if in_pipe or process_subst or any(getattr(r_tok, 'substitution', '') for _op, _, r_tok in redirects):
                    tainted_vars.add(target_var)
                add_val(target_var, '__OPAQUE__', mark_rebind=True)
        elif head == 'getopts':
            gi = 1
            while gi < len(cmd_ws) and cmd_ws[gi].value.startswith('-') and cmd_ws[gi].value != '--':
                gi += 1
            if gi < len(cmd_ws) and cmd_ws[gi].value == '--':
                gi += 1
            if gi + 1 < len(cmd_ws) and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', cmd_ws[gi + 1].value):
                gname = cmd_ws[gi + 1].value
                opaque_vars.add(gname)
                add_val(gname, '__OPAQUE__', mark_rebind=True)
        elif head == '[[':
            for idx_m, w in enumerate(cmd_ws):
                if w.value == '=~' and idx_m:
                    add_val('BASH_REMATCH', cmd_ws[idx_m - 1].value, mark_rebind=True)
                    break
        elif head == 'compgen':
            vname = ''
            wval = ''
            ci = 1
            while ci < len(cmd_ws):
                cw = cmd_ws[ci].value
                if cw == '-V' and ci + 1 < len(cmd_ws):
                    vname = cmd_ws[ci + 1].value
                    ci += 2
                    continue
                if cw == '-W' and ci + 1 < len(cmd_ws):
                    wval = cmd_ws[ci + 1].value
                    ci += 2
                    continue
                ci += 1
            if vname:
                opaque_vars.add(vname)
                add_val(vname, wval or '__OPAQUE__', mark_rebind=True)
        finish_scope(sep, ws)

    for lv in pending_for_pos:
        for pv in positionals:
            add_val(lv, pv, mark_rebind=True)

    # Record copy/transform edges across all assignments
    for t in tokens:
        if not t.operator and ASSIGNMENT.match(t.value):
            aname = t.value.partition('=')[0].rstrip('+').split('[', 1)[0]
            if t.parts:
                for pt in t.parts:
                    if not isinstance(pt, tuple) and getattr(pt, 'name', ''):
                        pn = getattr(pt, 'name', '').lstrip('!')
                        op = getattr(pt, 'op', '') or ''
                        parg = getattr(pt, 'arg', '') or ''
                        copy_edges.append((aname, pn))
                        if op and (op not in (':-', '-', ':=', '=') or '/' in op or '%' in op or '#' in op):
                            opaque_vars.add(aname)
                        for v in list(var_values.get(pn, ())):
                            add_val(aname, _apply_subst_transform(v, op, parg))
            if t.substitution:
                for vn in re.findall(r'\$\{?([A-Za-z_][A-Za-z0-9_]*)', t.substitution):
                    copy_edges.append((aname, vn))

    for _ in range(6):
        changed = False
        for ref, tgt in namerefs.items():
            if tgt in opaque_vars:
                opaque_vars.add(ref)
            if tgt in rebound_vars:
                rebound_vars.add(ref)
            for v in list(var_values.get(tgt, ())):
                if v not in var_values.get(ref, ()):
                    add_val(ref, v)
                    changed = True
        for dst, src in copy_edges:
            if src in namerefs:
                src = namerefs[src]
            if src in opaque_vars:
                opaque_vars.add(dst)
            if src in tainted_vars:
                tainted_vars.add(dst)
            for v in list(var_values.get(src, ())):
                if v not in var_values.get(dst, ()):
                    add_val(dst, v)
                    changed = True
        if not changed:
            break
    env_flags['rebound_vars'] = rebound_vars
    env_flags['opaque_vars'] = opaque_vars
    env_flags['tainted_vars'] = tainted_vars
    arith_texts = []
    for tok in tokens:
        if tok.operator or tok.dynamic or tok.substitution or '=' not in tok.value:
            continue
        if not ASSIGNMENT.match(tok.value):
            continue
        value = tok.value.partition('=')[2]
        if '$(' in value or '`' in value:
            arith_texts.append(value)
    env_flags['arith_texts'] = arith_texts
    return var_values, case_vars, namerefs, env_flags, positionals


def _substitutions_in_word(tok):
    return [tok.substitution] if getattr(tok, 'substitution', '') else []


def _parse_git_invocation(
    git_words, base_cwd, base_state, assign_map,
    via_xargs=False, git_env_relocated=False,
    var_values=None, case_vars=None, env_flags=None,
    namerefs=None, positionals=None, seg_last_arg='',
):
    """Extract subcommand, repo CWD, --no-verify status, exempt flag, and commit messages."""
    var_values = var_values or {}
    case_vars = case_vars or set()
    env_flags = env_flags or {}
    namerefs = namerefs or {}
    positionals = positionals or []
    rebound_vars = env_flags.get('rebound_vars', set())
    opaque_vars = env_flags.get('opaque_vars', set())
    tainted_vars = env_flags.get('tainted_vars', set())
    n = len(git_words)
    i = 1
    cwd = base_cwd
    cwd_state = base_state
    sub = ''
    dynamic_sub = False
    transformed_flag = False
    not_literal_cwd = False
    no_verify = 0
    if git_env_relocated:
        cwd_state = 'unresolved'
    exempt = 0
    commit_messages = []
    has_message_file = False

    def _expand_token_candidates(tok):
        """Return candidate string values of a token via var_values/positionals/namerefs/defaults."""
        if tok is None:
            return []
        w = tok.value
        if not tok.parts:
            if w == '~' and 'HOME' in var_values:
                return list(var_values['HOME'])
            return [w]
        out = ['']
        for part in tok.parts:
            if isinstance(part, tuple):
                ch, _q = part
                out = [o + ch for o in out]
                continue
            pname = getattr(part, 'name', '')
            op = getattr(part, 'op', '') or ''
            parg = getattr(part, 'arg', '') or ''
            indirect = pname.startswith('!')
            if indirect:
                pname = pname[1:]
            base_pname = pname.split('[', 1)[0]
            if base_pname in namerefs:
                base_pname = namerefs[base_pname]
            if base_pname == '_':
                cands = [seg_last_arg] if seg_last_arg else ['$_']
            elif base_pname in ('@', '*'):
                if '[' in pname:
                    # ${!a[@]} / ${a[@]} associative/indexed array keys/values
                    cands = list(var_values.get(base_pname, []))
                elif op in (':-', '-') and parg and not positionals:
                    cands = [parg.strip("'\"")]
                else:
                    if len(positionals) > 128:
                        # A truncated `"$@"` could hide a later flag. Fail closed.
                        cands = ['__TOO_MANY__']
                    else:
                        cands = list(positionals) if positionals else []
                        if positionals:
                            cands.append(' '.join(positionals))
            elif base_pname.isdigit() and int(base_pname) >= 1:
                idx_p = int(base_pname) - 1
                if 0 <= idx_p < len(positionals):
                    cands = [positionals[idx_p]]
                elif op in (':-', '-') and parg:
                    cands = [parg.strip("'\"")]
                elif op in (':+', '+') and not positionals:
                    cands = []
                else:
                    cands = []
                if op in (':+', '+') and 0 <= idx_p < len(positionals) and positionals[idx_p] and parg:
                    cands = [parg.strip("'\"")]
            elif indirect and parg in ('[@]', '[*]'):
                keys = list(env_flags.get('array_keys', {}).get(base_pname, []))
                if getattr(part, 'quoted', False) and parg == '[*]':
                    cands = [' '.join(keys)] if keys else ['']
                else:
                    cands = keys or ['']
            elif indirect:
                cands = []
                for tn in var_values.get(base_pname, []):
                    cands.extend(var_values.get(tn, []))
            elif base_pname in var_values:
                cands = list(var_values[base_pname])
            elif op in (':-', '-', ':=', '=') and parg:
                cands = [_shell_unquote(parg.replace('\\', ''))]
            else:
                cands = []
            if not cands:
                if op in (':-', '-', ':=', '=') and parg:
                    cands = [_shell_unquote(parg.replace('\\', ''))]
                else:
                    return []
            if base_pname in case_vars or (op and (',' in op or '^' in op)):
                cands = [fold_case(c) for c in cands]
            next_out = []
            for o in out:
                for c in cands[:12]:
                    next_out.append(o + c)
            out = next_out[:24]
        return out

    # Global git options before subcommand
    while i < n:
        tok = git_words[i]
        w = tok.value
        if tok.substitution:
            if not sub:
                dynamic_sub = True
            else:
                transformed_flag = True
        if w == '--':
            i += 1
            break
        if w == '-C':
            if i + 1 >= n:
                cwd_state = 'unresolved'
                break
            dir_tok = git_words[i + 1]
            resolved_dir = _resolve_assigned_absolute_directory(
                dir_tok, var_values, env_flags, namerefs,
            )
            if resolved_dir is not None:
                if cwd_state in ('cwd', 'literal'):
                    cwd = norm_path(resolved_dir, cwd)
                    cwd_state = 'literal'
            elif dir_tok.dynamic or dir_tok.substitution or dir_tok.glob or getattr(dir_tok, '_ansi_sq', False):
                cwd_state = 'unresolved'
                if getattr(dir_tok, '_ansi_sq', False):
                    not_literal_cwd = True
            elif cwd_state in ('cwd', 'literal'):
                cwd = norm_path(dir_tok.value, cwd)
                cwd_state = 'literal'
            i += 2
            continue
        if w.startswith('-C') and len(w) > 2:
            val = w[2:]
            resolved_dir = _resolve_assigned_absolute_directory(
                tok, var_values, env_flags, namerefs, prefix='-C',
            )
            if resolved_dir is not None:
                if cwd_state in ('cwd', 'literal'):
                    cwd = norm_path(resolved_dir, cwd)
                    cwd_state = 'literal'
            elif tok.dynamic or tok.substitution or getattr(tok, '_ansi_sq', False):
                cwd_state = 'unresolved'
                if getattr(tok, '_ansi_sq', False):
                    not_literal_cwd = True
            elif cwd_state in ('cwd', 'literal'):
                cwd = norm_path(val, cwd)
                cwd_state = 'literal'
            i += 1
            continue
        if w == '-c' or w == '--config-env':
            cfg_tok = git_words[i + 1] if i + 1 < n else None
            cfg = cfg_tok.value if cfg_tok else ''
            cands = _expand_token_candidates(cfg_tok) if cfg_tok else ['']
            if any(CORE_HOOKSPATH_RE.match(c) for c in ([cfg] + cands)):
                no_verify = 3
            elif tok.dynamic or (cfg_tok and (cfg_tok.dynamic or cfg_tok.substitution)):
                if any('hookspath' in fold_case(c) for c in ([cfg] + cands)) or not cands:
                    transformed_flag = True
            i += 2
            continue
        if w.startswith('--config-env=') or w.startswith('-c'):
            cfg = w.split('=', 1)[1] if w.startswith('--config-env=') else w[2:]
            cands = _expand_token_candidates(tok)
            if any(CORE_HOOKSPATH_RE.match(c if not c.startswith('-c') else c[2:]) for c in ([cfg] + cands)):
                no_verify = 3
            i += 1
            continue
        if w in ('--git-dir', '--work-tree'):
            cwd_state = 'unresolved'
            i += 2
            continue
        if w.startswith(('--git-dir=', '--work-tree=')):
            cwd_state = 'unresolved'
            i += 1
            continue
        if w in GIT_GLOBALS_NO_ARG:
            i += 1
            continue
        if w in GIT_GLOBALS_WITH_ARG:
            i += 2
            continue
        if w.startswith('-'):
            i += 1
            continue
        if tok.dynamic or tok.substitution or tok.glob:
            cands = _expand_token_candidates(tok)
            if cands and len(cands) == 1:
                w = fold_case(cands[0])
            else:
                dynamic_sub = True
        sub = w
        i += 1
        break

    # Scan subcommand options
    after_double_dash = False
    while i < n:
        tok = git_words[i]
        w = tok.value
        if after_double_dash:
            i += 1
            continue
        if w == '--':
            after_double_dash = True
            i += 1
            continue
        if w in ('--help', '-h') or w in READONLY_GIT_FLAGS:
            exempt = 1
            i += 1
            continue
        # Handle `-m VALUE` / `--message=VALUE` cleanly BEFORE generic flag-taint heuristics
        is_quoted_msg_arg = False
        if sub == 'commit' and w.startswith(('--message=', '-m', '--author=', '--date=')):
            has_unquoted_var = bool(tok.parts and any(isinstance(p, tuple) is False and not getattr(p, 'quoted', True) for p in tok.parts))
            if not has_unquoted_var:
                is_quoted_msg_arg = True

        if sub in NO_VERIFY_VERBS and not is_quoted_msg_arg:
            has_unquoted_exp = bool(tok.parts and any(isinstance(p, tuple) is False and not getattr(p, 'quoted', True) for p in tok.parts))
            has_safe_quoted_array = bool(tok.parts and all(isinstance(p, tuple) or (getattr(p, 'quoted', False) and getattr(p, 'op', '') == 'other' and getattr(p, 'arg', '') in ('[@]', '[*]')) for p in tok.parts))
            is_refspec = bool(re.match(r'^(?:HEAD|refs/|[A-Za-z0-9._-]+:)', w)) and not w.startswith('-') and not (tok.parts and any(isinstance(p, tuple) is False and (not getattr(p, 'quoted', True) or getattr(p, 'name', '') in ('@', '*')) for p in tok.parts if not (getattr(p, 'name', '').isdigit() and getattr(p, 'quoted', True))))
            if is_refspec and tok.parts:
                for p in tok.parts:
                    if isinstance(p, tuple):
                        continue
                    pn = getattr(p, 'name', '').lstrip('!').split('[', 1)[0]
                    if pn.isdigit():
                        idx = int(pn) - 1
                        if 0 <= idx < len(positionals) and _is_risky_flag_value(positionals[idx], sub):
                            no_verify = max(no_verify, 2 if via_xargs else 1)
                    elif pn in ('@', '*') and any(_is_risky_flag_value(pv, sub) for pv in positionals):
                        no_verify = max(no_verify, 2 if via_xargs else 1)
            if not is_refspec:
                if tok.glob and _is_risky_flag_value(w, sub):
                    no_verify = max(no_verify, 2 if via_xargs else 1)
                if w == '~' and ('HOME' in var_values or os.environ.get('HOME', '').startswith('-')):
                    for hv in var_values.get('HOME', []):
                        if _is_risky_flag_value(hv, sub):
                            transformed_flag = True
                if tok.dynamic or tok.substitution or (TRANSFORM_PARAM_RE.search(w) and not has_safe_quoted_array) or '$' in w:
                    cands = _expand_token_candidates(tok)
                    has_non_lead_escape = False
                    part_rebound = False
                    part_opaque = False
                    part_tainted = False
                    part_slice_or_last = False
                    part_other_transform = False
                    has_default_op = False
                    unquoted_pos_risk = False
                    if tok.parts:
                        has_lit_prefix = isinstance(tok.parts[0], tuple) and tok.parts[0][1]
                        for p in tok.parts:
                            if isinstance(p, tuple):
                                continue
                            pname_raw = getattr(p, 'name', '')
                            pname = pname_raw.lstrip('!').split('[', 1)[0]
                            op = getattr(p, 'op', '') or ''
                            parg = getattr(p, 'arg', '') or ''
                            if op in ('-', ':-', '=', ':=', '+', ':+', '?', ':?'):
                                has_default_op = True
                            if pname in rebound_vars:
                                part_rebound = True
                            if pname in opaque_vars:
                                part_opaque = True
                            if pname in tainted_vars:
                                part_tainted = True
                            if pname == '_':
                                part_slice_or_last = True
                            if not getattr(p, 'quoted', True) and (pname.isdigit() or pname in ('@', '*')) and w != '"$1"' and w != '"$2"':
                                if pname.isdigit() and int(pname) - 1 < len(positionals):
                                    pv = positionals[int(pname) - 1]
                                    if any(c.isspace() for c in pv) or _is_risky_flag_value(pv, sub):
                                        no_verify = max(no_verify, 2 if via_xargs else 1)
                                    elif isinstance(tok.parts[0], tuple) or len(tok.parts) > 1:
                                        unquoted_pos_risk = True
                                else:
                                    unquoted_pos_risk = True
                            if pname.isdigit() and int(pname) - 1 >= len(positionals):
                                lead = tok.parts[0][0] if tok.parts and isinstance(tok.parts[0], tuple) else ''
                                if lead.startswith('-') or w.startswith('-'):
                                    part_other_transform = True
                            if op == 'other':
                                if parg in ('[@]', '[*]'):
                                    if has_lit_prefix and parg == '[@]':
                                        part_other_transform = True
                                    elif getattr(p, 'quoted', False) and has_lit_prefix and parg == '[*]':
                                        continue
                                elif parg.startswith(':') or parg.startswith(('/', '//', '#', '%', '^', ',')):
                                    part_slice_or_last = True
                                    part_other_transform = True
                            if op and ('\n' in parg or re.match(r'^:[0-9]', parg)):
                                part_slice_or_last = True
                            if op and ('\\' in parg):
                                if op in ('-', ':-', '=', ':=') and re.fullmatch(r'\\?-(?:n|\\?-no-verify)', parg):
                                    no_verify = max(no_verify, 2 if via_xargs else _is_risky_flag_value(parg.replace('\\', ''), sub) or 1)
                                else:
                                    has_non_lead_escape = True
                            if op and (op.startswith(('+', ':+')) or (len(parg) > 0 and '$\\x' in parg)):
                                if any(ch in parg for ch in ("$'", '\\x', '\\0')):
                                    part_opaque = True
                    # Adversarial default check: default op `${o:-}` alongside inline secret assign or $'...' in command
                    adv_suspicious = has_default_op and (env_flags.get('has_inline_nv_assign') or env_flags.get('has_ansi_quote'))
                    if (
                        env_flags.get('custom_ifs')
                        or env_flags.get('dynamic_head')
                        or (has_default_op and env_flags.get('assign_limit'))
                        or tok.substitution
                        or has_non_lead_escape
                        or part_slice_or_last
                        or part_tainted
                        or (part_opaque and part_rebound)
                        or part_other_transform
                        or unquoted_pos_risk
                        or adv_suspicious
                        or (part_rebound and has_default_op)
                    ):
                        transformed_flag = True
                    elif cands:
                        for c in cands:
                            if c == '__TOO_MANY__' or '\\n' in c or '\\' in c:
                                transformed_flag = True
                            r_lvl = _is_risky_flag_value(c, sub)
                            if r_lvl and any(ch in c for ch in '*?['):
                                transformed_flag = True
                            elif r_lvl:
                                no_verify = max(no_verify, 2 if via_xargs else r_lvl)
                    elif TRANSFORM_PARAM_RE.search(w) and not has_safe_quoted_array:
                        transformed_flag = True
                    elif (w.startswith('$') or tok.parts) and has_unquoted_exp:
                        if _is_risky_flag_value(w, sub):
                            no_verify = max(no_verify, 2 if via_xargs else 1)
        if w == '--no-verify' or (w.startswith('--no-v') and '--no-verify'.startswith(w)):
            if sub in NO_VERIFY_VERBS:
                no_verify = max(no_verify, 2 if via_xargs else 1)
            i += 1
            continue
        if w == '-n':
            if sub == 'push':
                exempt = 1
            elif sub == 'commit':
                no_verify = max(no_verify, 2 if via_xargs else 1)
            i += 1
            continue
        if sub == 'commit':
            if w in GIT_MESSAGE_FLAGS:
                if i + 1 < n:
                    nt = git_words[i + 1]
                    if nt.parts and any(isinstance(p, tuple) is False and not getattr(p, 'quoted', True) for p in nt.parts):
                        cands_n = _expand_token_candidates(nt)
                        if any(_is_risky_flag_value(cn, sub) for cn in cands_n):
                            no_verify = max(no_verify, 2 if via_xargs else 1)
                        else:
                            transformed_flag = True
                    elif not nt.dynamic and not nt.substitution:
                        commit_messages.append(nt.value)
                i += 2
                continue
            if w.startswith('--message='):
                if not tok.dynamic and not tok.substitution:
                    commit_messages.append(w[len('--message='):])
                i += 1
                continue
            if w.startswith('-m') and len(w) > 2:
                if not tok.dynamic and not tok.substitution:
                    commit_messages.append(w[2:])
                i += 1
                continue
            if w in ('-F', '--file', '-C', '--reuse-message', '-c', '--reedit-message') or w.startswith(('--file=', '-F', '-C', '-c')):
                has_message_file = True
            if w in GIT_COMMIT_VALUE_FLAGS:
                i += 2
                continue
            if w.startswith('-') and not w.startswith('--'):
                idx_c = 1
                consumed_next = False
                while idx_c < len(w):
                    ch = w[idx_c]
                    if ch == 'n':
                        no_verify = max(no_verify, 2 if via_xargs else 1)
                    elif ch == 'm':
                        rest = w[idx_c + 1:]
                        if rest:
                            if not tok.dynamic and not tok.substitution:
                                commit_messages.append(rest)
                        elif i + 1 < n:
                            if not git_words[i + 1].dynamic and not git_words[i + 1].substitution:
                                commit_messages.append(git_words[i + 1].value)
                            consumed_next = True
                        break
                    elif ch in ('F', 'C', 'c', 'u', 't', 'S'):
                        if ch in ('F', 'C', 'c'):
                            has_message_file = True
                        if idx_c + 1 == len(w):
                            consumed_next = True
                        break
                    idx_c += 1
                i += 2 if consumed_next else 1
                continue
        i += 1

    if via_xargs and sub == '':
        # Stdin can supply the verb. Keep it a gated commit whose repo is not literal.
        sub = 'commit'
        cwd_state = 'unresolved'
        cwd = ''
    if via_xargs and sub in ('commit', 'push', 'merge', ''):
        no_verify = max(no_verify, 2)
    if sub not in ('commit', 'push', 'merge', '') and no_verify == 3:
        no_verify = 0

    return (
        GitInvocation(
            sub=sub,
            repo=cwd if cwd_state in ('cwd', 'literal') else '',
            repo_state=cwd_state,
            no_verify=no_verify,
            exempt=exempt,
            commit_messages=tuple(commit_messages),
            has_message_file=has_message_file,
        ),
        dynamic_sub,
        transformed_flag,
        not_literal_cwd,
    )


def _emit_shell_token(tok):
    """Re-emit a lexed token so a later lex() sees the same quoting.

    `shlex.quote` turns a quoted `"$@"` into the literal `'$@'`, so a function
    body walk never applies the caller's positional arguments.
    """
    if tok.operator:
        return tok.value
    parts = getattr(tok, 'parts', None)
    if not parts:
        return shlex.quote(tok.value) if tok.value else "''"
    out = []
    for part in parts:
        if isinstance(part, tuple):
            ch, quoted = part
            if quoted:
                out.append('"' + ch.replace('\\', '\\\\').replace('"', '\\"').replace('$', '\\$').replace('`', '\\`') + '"')
            elif ch and all(c not in " \t\n|&;<>()$'`\\\"" for c in ch):
                out.append(ch)
            else:
                out.append(shlex.quote(ch) if ch else "''")
        elif getattr(part, 'quoted', False):
            out.append('"' + part.text + '"')
        else:
            out.append(part.text)
    return ''.join(out)


def _plain_words(toks):
    return [t for t in toks if not t.operator and not getattr(t, 'descriptor', False)]


def _visible_producer_text(words):
    """Literal text an echo or printf would write, or '' when that text is not visible."""
    if not words:
        return ''
    base = posixpath.basename(words[0].value)
    if base == 'echo':
        return ' '.join(w.value for w in words[1:] if not w.value.startswith('-'))
    if base == 'printf':
        args = [w.value for w in words[1:] if not w.value.startswith('-')]
        return ' '.join(args[1:]) if len(args) > 1 else ''
    return ''


def _split_xargs_text(text):
    if not text:
        return []
    normalized = (
        text.replace('\\0', '\n')
        .replace('\\x00', '\n')
        .replace('\\n', '\n')
        .replace('\\r', '\n')
        .replace('\\t', ' ')
        .replace('\x00', '\n')
    )
    return [part for part in normalized.split() if part]


def _xargs_producer_operands(raw_segments, idx_seg, in_rhs_pipe, redirects):
    """Visible operand tokens supplied to xargs from a pipe producer or here-string."""
    operands = []
    if in_rhs_pipe and idx_seg > 0:
        prev_words, _ = _extract_words_and_redirects(raw_segments[idx_seg - 1][0])
        while prev_words and prev_words[0].value in ('{', 'do', 'then', 'else', 'elif'):
            prev_words = prev_words[1:]
        if prev_words:
            producer = posixpath.basename(prev_words[0].value)
            if producer == 'echo':
                i = 1
                while i < len(prev_words) and re.fullmatch(r'-[neE]+', prev_words[i].value):
                    i += 1
                for tok in prev_words[i:]:
                    if tok.dynamic or tok.substitution:
                        operands.append(tok)
                    else:
                        for piece in _split_xargs_text(tok.value):
                            operands.append(Token(piece))
            elif producer == 'printf':
                args = prev_words[1:]
                if args and args[0].value == '--':
                    args = args[1:]
                if args:
                    fmt_tok = args[0]
                    rest = args[1:]
                    if not rest:
                        if fmt_tok.dynamic or fmt_tok.substitution:
                            operands.append(fmt_tok)
                        else:
                            for piece in _split_xargs_text(fmt_tok.value):
                                operands.append(Token(piece))
                    elif not fmt_tok.dynamic and not fmt_tok.substitution and '%s' in fmt_tok.value:
                        clean_fmt = (
                            fmt_tok.value.replace('\\0', '')
                            .replace('\\x00', '')
                            .replace('\\n', '')
                            .replace('\\r', '')
                            .replace('\x00', '')
                        )
                        for tok in rest:
                            if tok.dynamic or tok.substitution:
                                operands.append(tok)
                            else:
                                rendered = clean_fmt.replace('%s', tok.value)
                                for piece in _split_xargs_text(rendered):
                                    operands.append(Token(piece))
                    else:
                        for tok in rest:
                            if tok.dynamic or tok.substitution:
                                operands.append(tok)
                            else:
                                for piece in _split_xargs_text(tok.value):
                                    operands.append(Token(piece))
            elif producer == 'find':
                spec = find_spec(prev_words, 0)
                if spec:
                    operands.extend(spec.roots if spec.roots else [Token('.')])
    for r_op, fd, r_tok in redirects:
        if r_op == '<<<' and fd in ('', '0'):
            if r_tok.dynamic or r_tok.substitution:
                operands.append(r_tok)
            else:
                for piece in _split_xargs_text(r_tok.value):
                    operands.append(Token(piece))
    return tuple(operands)


_WRAPPER_BOOL_FLAGS = frozenset((
    '-p', '-f', '-v', '-q', '-i', '-h', '-V', '-k', '-r', '-n', '-a', '-e', '-d',
))
_SAFE_NON_OPTION_VALUES = frozenset((
    'echo', 'printf', 'cat', 'head', 'tail', 'ls', 'grep', 'egrep', 'fgrep', 'rg',
    'true', 'false', 'test', '[', 'pwd', 'id', 'whoami', 'date', 'uname', 'wc',
))
_WRITE_VERBS = frozenset((
    'sed', 'perl', 'rm', 'rmdir', 'unlink', 'tee', 'cp', 'mv', 'ln', 'install',
    'touch', 'truncate', 'mkdir', 'mkfifo', 'mknod', 'chmod', 'chown', 'chgrp',
    'chflags', 'dd', 'find',
))


def _find_unmodelled_inner_head(words, start_idx):
    """Best-effort inner executable index after an unmodelled exec wrapper."""
    i = start_idx
    n = len(words)
    while i < n:
        val = words[i].value
        if val == '--':
            return i + 1 if i + 1 < n else None
        if val.startswith('-') and val != '-':
            i += 1
            if '=' not in val and i < n:
                nxt = words[i].value
                nxt_base = posixpath.basename(nxt)
                if nxt.startswith('-'):
                    continue
                if (nxt_base in _SAFE_NON_OPTION_VALUES or nxt_base in ALL_WRAPPERS
                        or nxt_base in SHELLS or nxt_base in _WRITE_VERBS
                        or nxt_base in PROCESS_TERMINATION_COMMANDS or nxt_base == 'ssh'):
                    return i
                if re.fullmatch(r'-\d+', val):
                    continue
                if val not in _WRAPPER_BOOL_FLAGS or nxt.isdigit() or any(ch in nxt for ch in '/.+:'):
                    i += 1
            continue
        if posixpath.basename(val) in ALL_WRAPPERS or posixpath.basename(val) in EXTRA_EXEC_WRAPPERS:
            i += 1
            continue
        return i
    return None


def _words_export_reloc(words):
    for i, tok in enumerate(words):
        if tok.value not in ('export', 'declare', 'typeset', 'local'):
            continue
        for nxt in words[i + 1:]:
            if nxt.value.startswith('-'):
                continue
            return bool(_RELOC_ASSIGN_RE.match(nxt.value))
    return False


def _group_exports_reloc(raw_segments, idx):
    """True when this command sits in a `{` or coproc group that exported a relocating Git variable."""
    depth = 0
    j = idx - 1
    while j >= 0:
        values = [t.value for t in _plain_words(raw_segments[j][0])]
        if '}' in values:
            depth += 1
        if '{' in values or (values and values[0] == 'coproc'):
            if depth == 0:
                for k in range(j, idx):
                    if _words_export_reloc(_plain_words(raw_segments[k][0])):
                        return True
                return False
            depth -= 1
        j -= 1
    return False


def _paren_exports_reloc(raw_segments, idx):
    """True when this command sits in ( ... ) after set -a exported a relocating Git variable."""
    depth = 0
    body = []
    found = False
    j = idx - 1
    while j >= 0:
        values = [t.value for t in _plain_words(raw_segments[j][0])]
        sep = raw_segments[j][1]
        if sep == ')':
            depth += 1
        elif sep == '(' and not values:
            if depth == 0:
                found = True
                break
            depth -= 1
        if depth == 0 and values:
            body.append(values)
        j -= 1
    if not found:
        return False
    allexport = False
    assigned = False
    for values in reversed(body):
        head = values[0]
        if head == 'set':
            if any(w == '-a' or (w == '-o' and 'allexport' in values) for w in values[1:]):
                allexport = True
            if any(w == '+a' or (w == '+o' and 'allexport' in values) for w in values[1:]):
                allexport = False
                assigned = False
        elif allexport and any(_RELOC_ASSIGN_RE.match(w) for w in values):
            assigned = True
        elif head in ('export', 'declare', 'typeset', 'local', 'readonly') and any(
            _RELOC_ASSIGN_RE.match(w) for w in values[1:]
        ):
            assigned = True
    return assigned


def _xargs_replace_hides_git(words, git_pos, replace):
    """True when an xargs replace string is the git verb or a relocating directory operand."""
    if not replace or git_pos is None:
        return False
    gw = words[git_pos + 1:]
    sub = next((w.value for w in gw if not w.value.startswith('-')), '')
    if sub == replace:
        return True
    for i, word in enumerate(gw):
        if word.value in ('-C', '--git-dir', '--work-tree') and i + 1 < len(gw) and gw[i + 1].value == replace:
            return True
    return False


def _command_reads_shell_stdin(words):
    if not words:
        return False
    idx = 0
    if posixpath.basename(words[0].value) == 'command':
        idx = 1
        while idx < len(words) and words[idx].value.startswith('-'):
            idx += 1
    if idx >= len(words):
        return False
    base = posixpath.basename(words[idx].value)
    operands = words[idx + 1:]
    vals = [w.value for w in operands]
    if base in ('source', '.'):
        args = [w for w in operands if not w.value.startswith('-')]
        return not args or args[0].dynamic or args[0].value in ('/dev/stdin', '/dev/fd/0')
    if base not in SHELLS:
        return False
    if any(v == '-c' or (v.startswith('-') and not v.startswith('--') and 'c' in v[1:]) for v in vals):
        return False
    if any(v == '-s' or (v.startswith('-') and not v.startswith('--') and 's' in v[1:]) for v in vals):
        return True
    args = [w for w in operands if not w.value.startswith('-') or w.value == '-']
    return not args or args[0].dynamic or args[0].value in ('/dev/stdin', '/dev/fd/0', '-s')


def _function_definition_at(tokens, index):
    """Return the name, body and end of a literal shell function declaration."""
    head = tokens[index]
    if head.operator or getattr(head, '_quoted', False):
        return None
    body_head = index + 1
    if head.value == 'function':
        if body_head >= len(tokens) or tokens[body_head].operator:
            return None
        name = tokens[body_head].value
        body_head += 1
    else:
        name = head.value
    explicit = head.value == 'function'
    params = tokens[body_head:body_head + 2]
    if len(params) == 2 and all(t.operator for t in params) and [t.value for t in params] == ['(', ')']:
        body_head += 2
    elif not explicit:
        return None
    if body_head >= len(tokens):
        return None
    opener = tokens[body_head]
    openers = (opener.value,)
    wrapped_body = True
    if opener.value == '{' and not opener.operator:
        closer = '}'
    elif opener.value == '(' and opener.operator:
        closer = ')'
    elif not opener.operator and not getattr(opener, '_quoted', False):
        wrapped_body = False
        if opener.value == 'if':
            closer = 'fi'
        elif opener.value == 'case':
            closer = 'esac'
        elif opener.value in ('for', 'while', 'until', 'select'):
            openers = ('for', 'while', 'until', 'select')
            closer = 'done'
        else:
            return None
    else:
        return None
    depth = 1
    for end in range(body_head + 1, len(tokens)):
        token = tokens[end]
        if token.operator != opener.operator or getattr(token, '_quoted', False):
            continue
        if token.value in openers:
            depth += 1
        elif token.value == closer:
            depth -= 1
            if depth == 0:
                body_start = body_head + 1 if wrapped_body else body_head
                body_end = end if wrapped_body else end + 1
                return name, tokens[body_start:body_end], end + 1
    return None


def _function_reads_shell_stdin(name, functions, seen=None):
    if not name or name in (seen or ()):
        return False
    body = functions.get(name)
    if body is None:
        return False
    seen = set(seen or ())
    seen.add(name)
    try:
        lexed = lex(body)
    except (ValueError, RecursionError):
        return True
    local_functions = ChainMap({}, functions)
    executable = []
    index = 0
    while index < len(lexed.tokens):
        definition = _function_definition_at(lexed.tokens, index)
        if definition:
            nested_name, nested_tokens, index = definition
            local_functions[nested_name] = ' '.join(_emit_shell_token(t) for t in nested_tokens)
        else:
            executable.append(lexed.tokens[index])
            index += 1
    for toks, _sep in _split_segments(executable):
        words, _ = _extract_words_and_redirects(toks)
        while words and words[0].value in ('{', 'do', 'then', 'else', 'elif', 'if', 'fi', 'done', 'esac'):
            words = words[1:]
        if not words:
            continue
        if _command_reads_shell_stdin(words):
            return True
        callee = posixpath.basename(words[0].value)
        if callee in local_functions and _function_reads_shell_stdin(callee, local_functions, seen):
            return True
    return False


def _procsub_feed(raw_segments, idx, functions=None):
    """Return risky input to a shell, '' for unresolved input, or None."""
    if idx <= 0 or raw_segments[idx][1] != ')' or raw_segments[idx - 1][1] != '(':
        return None
    ops = [t.value for t in raw_segments[idx - 1][0] if t.operator]
    if len(ops) >= 2 and ops[-2:] == ['<', '<']:
        kind = 'stdin'
    elif ops and ops[-1] == '<':
        kind = 'arg'
    else:
        return None
    producer = _plain_words(raw_segments[idx][0])
    if not producer:
        return None
    body = _visible_producer_text(producer)
    if posixpath.basename(producer[0].value) in DATA_PRODUCERS:
        if not is_risky_folded_git_command(body):
            return None
    else:
        body = ''
    prev = _plain_words(raw_segments[idx - 1][0])
    if not prev:
        return None
    head = posixpath.basename(prev[0].value)
    has_c = any(
        w.value == '-c' or (w.value.startswith('-') and not w.value.startswith('--') and 'c' in w.value[1:])
        for w in prev[1:]
    )
    if has_c:
        return None
    if kind == 'arg' and (head in SHELLS or head in ('source', '.')):
        return body
    if kind == 'stdin' and head in SHELLS:
        args = [w.value for w in prev[1:] if not w.value.startswith('-')]
        if not args:
            return body
    if kind == 'stdin' and functions and _function_reads_shell_stdin(head, functions):
        return body
    return None


_READ_RELOC_HEREDOC = re.compile(
    r'\bread[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*<<-?([A-Za-z_][A-Za-z0-9_]*)\n([^\n]*)\n\2\b',
)


def _eval_split(text):
    """Quote-split printed eval text. Returns (words, dynamic, meta)."""
    words = []
    word = []
    in_sq = False
    in_dq = False
    dynamic = False
    meta = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if in_sq:
            if ch == "'":
                in_sq = False
            else:
                word.append(ch)
                dynamic = dynamic or ch in '$`'
        elif in_dq:
            if ch == '"':
                in_dq = False
            elif ch == '\\' and i + 1 < n:
                i += 1
                ch = text[i]
                word.append(ch if ch in '"\\$`' else '\\' + ch)
                dynamic = dynamic or ch in '$`'
            else:
                word.append(ch)
                dynamic = dynamic or ch in '$`'
        elif ch == "'":
            in_sq = True
        elif ch == '"':
            in_dq = True
        elif ch in ' \t':
            if word:
                words.append(''.join(word))
                word = []
        elif ch == '\n':
            if word:
                words.append(''.join(word))
                word = []
            meta = True
        elif ch == '\\' and i + 1 < n:
            i += 1
            ch = text[i]
            if ch != '\n':
                word.append(ch)
                dynamic = dynamic or ch in '$`'
        elif ch in ';|&':
            if word:
                words.append(''.join(word))
                word = []
            meta = True
        else:
            word.append(ch)
            dynamic = dynamic or ch in '$`'
        i += 1
    if word:
        words.append(''.join(word))
    return words, dynamic, meta


def _eval_subst_piece(body):
    """Visible script an eval command-substitution runs, or ('', unresolved)."""
    words, dynamic, meta = _eval_split(body)
    if not words:
        return '', False
    if meta and any(posixpath.basename(w) in ('echo', 'printf') for w in words):
        return '', True
    i = 0
    while i < len(words):
        if words[i] == 'command':
            i += 1
            while i < len(words):
                if words[i] == '--':
                    i += 1
                    break
                if words[i].startswith('-'):
                    flags = words[i][1:]
                    if not flags or any(ch not in 'pvV' for ch in flags):
                        return '', True
                    i += 1
                    continue
                break
            continue
        if words[i] == 'builtin':
            i += 1
            if i < len(words) and words[i] == '--':
                i += 1
            continue
        break
    if i >= len(words):
        return '', False
    base = posixpath.basename(words[i])
    script = ''
    if base == 'echo':
        i += 1
        echo_e = False
        while i < len(words) and words[i].startswith('-') and words[i] != '-' and all(ch in 'neE' for ch in words[i][1:]):
            echo_e = echo_e or 'e' in words[i]
            i += 1
        script = ' '.join(words[i:])
        if echo_e and '\\' in script:
            return '', True
    elif base == 'printf':
        i += 1
        if i >= len(words):
            return '', False
        fmt = words[i]
        i += 1
        if fmt == '"%s"':
            if dynamic or any(any(ch in arg for ch in '"\\$`') for arg in words[i:]):
                return '', True
            return '', False
        if fmt not in ('%s', '%s\\n'):
            return '', True
        if fmt == '%s':
            script = ''.join(words[i:])
        else:
            script = '\n'.join(words[i:])
    else:
        return '', False
    if dynamic:
        return '', True
    return script, False


def _carry_eval_reads(script, var_values):
    """A literal eval runs in this shell, so its read assignments are visible afterwards."""
    try:
        lexed = lex(script)
    except (ValueError, RecursionError):
        return
    for toks, _sep in _split_segments(lexed.tokens):
        words, redirects = _extract_words_and_redirects(toks)
        if not words or posixpath.basename(words[0].value) != 'read':
            continue
        name = next((w.value for w in reversed(words[1:]) if not w.value.startswith('-')), '')
        bodies = [tok.value for op, _fd, tok in redirects if op == '<<<' and tok.value.strip()]
        if name and bodies and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name):
            var_values.setdefault(name, []).append(bodies[-1])


def _subst_stdout(body):
    """Literal stdout of an echo or printf substitution, or ''."""
    try:
        lexed = lex(body)
    except (ValueError, RecursionError):
        return ''
    words = [t for t in lexed.tokens if not t.operator and not getattr(t, 'descriptor', False)]
    return _visible_producer_text(words)


def _rewrite_read_reloc_heredoc(src):
    """Turn `read GIT_DIR <<EOF` of one literal line into an assignment the gate can see.

    The credential lexer refuses a heredoc stored in an uppercase name. A relocating
    Git variable assigned that way still has to move the following git command.
    """
    def repl(match):
        name, body = match.group(1), match.group(3)
        if '$' in body or '`' in body or not _RELOC_ASSIGN_RE.match(name + '='):
            return match.group(0)
        return name + '=' + body

    rewritten, count = _READ_RELOC_HEREDOC.subn(repl, src)
    return rewritten if count and rewritten != src else None


def inspect_command(command, cwd):
    """Parse and inspect `command` string starting from `cwd`, failing closed on unsupported syntax."""
    result = InspectResult(session_cwd=cwd or '')
    if not command or not command.strip():
        return result

    bad, collected_heredocs, top_substs, _, _ = prescan_syntax(command)
    if bad:
        result.unsupported = bad
        return result

    dir_stack = []
    cur_cwd = cwd
    cur_state = 'cwd' if cwd else 'unresolved'
    aliases = {}
    session_functions = {}
    cdpath_dirty = False
    sticky_env_relocated = False
    saw_source = False
    saw_eval = False
    saw_cd_dash = False
    saw_shell_hs = False
    saw_pipe_shell = False
    seen_texts = set()
    pipe_seq = 0

    def note_unsupported(reason):
        if reason and not result.unsupported:
            result.unsupported = reason

    def unify_segments_from(start_idx, target_pid):
        for gs in result.segments[start_idx:]:
            if gs.pipeline_id == target_pid:
                continue
            old_list = result.pipeline_commands.get(gs.pipeline_id, [])
            if gs in old_list:
                old_list.remove(gs)
            gs.pipeline_id = target_pid
            result.pipeline_commands.setdefault(target_pid, []).append(gs)

    def walk_text(src_text, w_cwd, w_state, depth=0, inherit_pipe_id=None, via_ssh=False, initial_positionals=None, force_custom_ifs=False, inherit_allexport=False, inherit_lastpipe=False, inherit_ifs='', inherited_functions=None, find_roots=()):
        nonlocal cur_cwd, cur_state, cdpath_dirty, sticky_env_relocated, pipe_seq
        nonlocal saw_source, saw_eval, saw_cd_dash
        if depth > MAX_CODE_DEPTH or len(result.segments) > MAX_SEGMENTS:
            note_unsupported('nesting too deep')
            return
        if not src_text or not src_text.strip():
            return
        bad_sub, _, nested_substs, top_seps, masked_spans = prescan_syntax(src_text)
        if bad_sub:
            note_unsupported(bad_sub)
            return
        masked_src = _mask_spans(src_text, masked_spans)
        lex_input = _prepare_text_for_lex(masked_src)
        try:
            lexed = lex(lex_input)
        except RecursionError:
            note_unsupported('unbalanced syntax')
            return
        except ValueError as exc:
            rewritten = _rewrite_read_reloc_heredoc(src_text) if 'read loop' in str(exc) else None
            if rewritten:
                walk_text(
                    rewritten, w_cwd, w_state, depth, inherit_pipe_id, via_ssh,
                    initial_positionals, force_custom_ifs, inherit_allexport, inherit_lastpipe,
                )
                return
            note_unsupported('unbalanced syntax')
            return
        _restore_lex_sentinels(lexed.tokens)
        # Annotate non-operator tokens with raw quote / $'...' metadata when counts match outer scan
        raw_meta = _scan_raw_word_flags(masked_src)
        lex_words = [t for t in lexed.tokens if not t.operator and not t.descriptor]
        if len(raw_meta) == len(lex_words):
            for tok, (_raw_s, is_q, is_asq) in zip(lex_words, raw_meta):
                setattr(tok, '_quoted', is_q)
                setattr(tok, '_ansi_sq', is_asq)
        else:
            if "$'" in src_text:
                for tok in lex_words:
                    if ("$'" + tok.value + "'") in src_text or "$'" in src_text:
                        if tok.value.startswith('/') and ("$'" in src_text):
                            setattr(tok, '_ansi_sq', True)
            for qkw in ('"fi"', "'fi'", '\\fi', '"done"', "'done'", '\\done', '"esac"', "'esac'", '\\esac', '"time"', "'time'", '\\time'):
                if qkw in src_text:
                    kw = qkw.strip('"\'\\')
                    for tok in lex_words:
                        if tok.value == kw:
                            setattr(tok, '_quoted', True)

        if top_seps > 0:
            lex_seps = sum(1 for t in lexed.tokens if t.operator and t.value in (';', ';;', '|', '|&', '&', '&&', '||', '(', ')'))
            if lex_seps == 0 and '$$"' not in src_text and "$$'" not in src_text:
                if not re.search(r'(?:""|\'\'|\\x00|\r)#', src_text):
                    note_unsupported('shell quote desync')
                    return
        tokens = expand_aliases(lexed.tokens)
        var_values, case_vars, namerefs, env_flags, taint_pos = _collect_taint_env(
            tokens, initial_positionals=initial_positionals, inherit_lastpipe=inherit_lastpipe,
            inherit_ifs=inherit_ifs,
        )
        pending_exec_stdin = ''
        _apply_printed_copies(tokens, nested_substs, var_values)
        for startup_text, startup_dynamic in _startup_feeds(tokens):
            if startup_dynamic:
                note_unsupported('unresolved shell startup file')
            elif startup_text.strip():
                before_startup = len(result.git_ops)
                walk_text(startup_text, '', 'unresolved', depth + 1, via_ssh=via_ssh)
                if len(result.git_ops) > before_startup:
                    note_unsupported('shell startup file runs git')
        if depth == 0:
            result.shell_positionals = list(taint_pos)
        if force_custom_ifs:
            env_flags['custom_ifs'] = True
            if inherit_ifs:
                env_flags['ifs_chars'] = inherit_ifs
        if inherit_allexport:
            # Child `bash -a -c` / `SHELLOPTS=allexport` treats assignments inside child `-c` as relocated if GIT_DIR=...
            if re.search(r'\b(?:GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_COMMON_DIR)\+?=', src_text):
                env_flags['exported_reloc'] = True
        if env_flags.get('cdpath_dirty'):
            cdpath_dirty = True
        local_reloc = False
        if env_flags.get('exported_reloc'):
            if depth == 0:
                sticky_env_relocated = True
            else:
                local_reloc = True
        if any(not t.operator and re.search(r'[A-Za-z_][A-Za-z0-9_]*=.*--no-v', t.value) and not ASSIGNMENT.match(t.value) for t in tokens):
            env_flags['has_inline_nv_assign'] = True
        if "$'" in src_text:
            env_flags['has_ansi_quote'] = True

        functions = session_functions if inherited_functions is None else inherited_functions
        function_scope = ChainMap(functions)
        scope_by_token = {}
        function_tokens = {}
        skip_fn_ranges = []
        uncalled_function_redirects = []
        # Detect function definitions `name() { ... }`, `name() ( ... )`, `function name { ... }`
        i_tok = 0
        conditional_definitions = []
        while i_tok + 1 < len(tokens):
            definition = _function_definition_at(tokens, i_tok)
            if definition:
                fn_name, body_toks, k = definition
                if len(function_scope) >= MAX_FUNCTIONS:
                    note_unsupported('too many function definitions')
                    return
                skip_fn_ranges.append((i_tok, k))
                called_later = any(
                    not token.operator and token.value == fn_name
                    for token in tokens[k:]
                )
                if not called_later:
                    for body_segment, _body_sep in _split_segments(body_toks):
                        _body_words, _body_redirects = _extract_words_and_redirects(body_segment)
                        uncalled_function_redirects.extend(_body_redirects)
                preceding_command = tokens[i_tok - 2].value if i_tok >= 2 else ''
                if False in conditional_definitions or (
                    i_tok >= 2 and tokens[i_tok - 1].operator and not tokens[i_tok - 2].operator
                    and (preceding_command, tokens[i_tok - 1].value) in (('false', '&&'), ('true', '||'))
                    and (i_tok == 2 or (tokens[i_tok - 3].operator and tokens[i_tok - 3].value == ';'))
                    and preceding_command not in function_scope
                ):
                    i_tok = k
                    continue
                body_str = ' '.join(_emit_shell_token(t) for t in body_toks)
                function_scope[fn_name] = body_str
                if len(function_scope.maps) == 1:
                    function_tokens[fn_name] = body_toks
                if any(not t.operator and t.value in ('cd', 'pushd', 'popd') for t in body_toks):
                    w_state = 'unresolved'
                i_tok = k
                continue
            token = tokens[i_tok]
            at_boundary = i_tok == 0 or tokens[i_tok - 1].operator
            if at_boundary and not token.operator and not getattr(token, '_quoted', False):
                if token.value == 'if':
                    tail = tokens[i_tok + 1:i_tok + 4]
                    reachable = None
                    if (len(tail) == 3 and not getattr(tail[0], '_quoted', False) and not tail[0].operator
                        and tail[0].value in ('true', 'false') and tail[0].value not in function_scope
                        and tail[1].operator and tail[1].value == ';'
                        and not getattr(tail[2], '_quoted', False) and tail[2].value == 'then'):
                        reachable = tail[0].value == 'true'
                    conditional_definitions.append(reachable)
                elif token.value in ('else', 'elif') and conditional_definitions:
                    prior = conditional_definitions[-1]
                    conditional_definitions[-1] = not prior if token.value == 'else' and prior is not None else None
                elif token.value == 'fi' and conditional_definitions:
                    conditional_definitions.pop()
            if token.operator and token.value == '(':
                function_scope = function_scope.new_child()
            elif token.operator and token.value == ')' and len(function_scope.maps) > 1:
                function_scope = function_scope.parents
            elif len(function_scope.maps) > 1:
                scope_by_token[id(token)] = function_scope
            i_tok += 1

        def _resolve_word_taints(tok, pos_args, local_vars=None, head_only=False):
            hits = []
            if not getattr(tok, 'parts', None):
                return hits
            lvars = local_vars or {}
            for pt in tok.parts:
                if isinstance(pt, tuple):
                    continue
                pn = getattr(pt, 'name', '')
                indirect = pn.startswith('!')
                if indirect:
                    pn = pn[1:]
                if pn in namerefs:
                    pn = namerefs[pn]
                if pn in ('@', '*'):
                    if head_only:
                        if pos_args:
                            hits.append(pos_args[0])
                            if fold_case(pos_args[0]).strip() == 'git' or any('--no-v' in fold_case(a) for a in pos_args[1:]):
                                hits.append(' '.join(pos_args))
                    else:
                        hits.extend(pos_args)
                elif pn.isdigit():
                    idx_p = int(pn) - 1
                    if 0 <= idx_p < len(pos_args):
                        hits.append(pos_args[idx_p])
                elif indirect:
                    for target_n in lvars.get(pn, var_values.get(pn, [])):
                        hits.extend(lvars.get(target_n, var_values.get(target_n, [])))
                elif pn in lvars:
                    hits.extend(lvars[pn])
                elif pn in var_values:
                    hits.extend(var_values[pn])
            return hits

        if depth == 0 or force_custom_ifs:
            _dyn_segs = list(_split_segments(tokens))
            for _dyn_i, (stoks, _ssep) in enumerate(_dyn_segs):
                sws, sredir = _extract_words_and_redirects(stoks)
                while sws and sws[0].value in ('{', 'if', 'then', 'elif', 'else', 'do', 'fi', 'done'):
                    sws = sws[1:]
                if not sws:
                    continue
                sh_info = _unwrap_segment_head(
                    sws, w_cwd, w_state, var_values, env_flags, namerefs,
                )
                sh_idx = sh_info['head_idx']
                if sh_idx is not None and sh_idx < len(sws):
                    ht = sws[sh_idx]
                    if ht.dynamic or ht.parts or '$' in ht.value or ht.substitution:
                        if (ht.value in ('$', '$()') or ht.substitution in ('$()',)) and nested_substs and not any(
                            any(w.value not in ('(', ')') for w in _extract_words_and_redirects(prev[0])[0])
                            for prev in _dyn_segs[:_dyn_i]
                        ):
                            produced = _subst_stdout(nested_substs[0])
                            tail_words = sws[sh_idx + 1:]
                            if not tail_words:
                                for look in range(_dyn_i + 1, len(_dyn_segs)):
                                    nws, _nre = _extract_words_and_redirects(_dyn_segs[look][0])
                                    nws = [w for w in nws if w.value not in ('(', ')')]
                                    if nws:
                                        tail_words = nws
                                        break
                            tail = ' '.join(w.value for w in tail_words)
                            if produced and is_risky_folded_git_command((produced + ' ' + tail).strip()):
                                note_unsupported('dynamic git command variable')
                        if ht.substitution and 'git' in fold_case(ht.substitution):
                            note_unsupported('dynamic git command variable')
                        elif ht.value in ('$EDITOR', '${EDITOR}', '$W', '${W}') and (
                            (len(sws) > sh_idx + 2 and posixpath.basename(sws[sh_idx + 1].value) == 'git')
                            or (len(sws) == sh_idx + 2 and 'git' in sws[sh_idx + 1].value and any(v in sws[sh_idx + 1].value for v in GATED_GIT_VERBS))
                        ):
                            note_unsupported('dynamic command word before git')
                        elif ht.value in ('$SHELL', '${SHELL}'):
                            tail = ' '.join(w.value for w in sws[sh_idx + 1:])
                            if 'SHELL' in var_values and any(verb in tail for verb in GATED_GIT_VERBS):
                                note_unsupported('dynamic command word before git')
                            coded = command_code('bash', sws[sh_idx + 1:])
                            scode, sargs = coded['shell_code'], coded['shell_args']
                            if sargs and any(
                                w.value in GATED_GIT_VERBS or _is_risky_flag_value(w.value, 'commit')
                                for w in sargs
                            ):
                                note_unsupported('dynamic command word before git')
                            if scode is not None:
                                s_tok = next((w for w in sws[sh_idx + 1:] if w.value == scode), None)
                                if s_tok and (s_tok.dynamic or s_tok.substitution) and any(posixpath.basename(w.value) == 'git' for w in sws[sh_idx + 1:]):
                                    note_unsupported('dynamic command word before git')
                                else:
                                    walk_text(scode, w_cwd, 'unresolved', depth + 1, via_ssh=via_ssh)
                        else:
                            for tv in _resolve_word_taints(ht, taint_pos, head_only=True):
                                first_tv = tv.split()[0] if tv.split() else ''
                                if posixpath.basename(first_tv) == 'git' and is_risky_folded_git_command(tv):
                                    note_unsupported('dynamic command word')
                                    break
                                if fold_case(tv).strip() == 'git' and len(sws) > sh_idx + 1:
                                    joined_tail = ' '.join(w.value for w in sws[sh_idx + 1:])
                                    if is_risky_folded_git_command('git ' + joined_tail):
                                        note_unsupported('dynamic command word')
                                        break
                                if tv.startswith('$(') or '`' in tv:
                                    walk_text(tv, w_cwd, w_state, depth + 1, via_ssh=via_ssh)
                            if ht.parts:
                                for pt in ht.parts:
                                    pa = getattr(pt, 'arg', '') or ''
                                    op_p = getattr(pt, 'op', '') or ''
                                    if pa and op_p in ('-', ':-', '=', ':=') and is_risky_folded_git_command(pa.strip("'\"") + ' ' + ' '.join(w.value for w in sws[sh_idx + 1:])):
                                        note_unsupported('dynamic command word')
                                        break
                            tail = ' '.join(w.value for w in sws[sh_idx + 1:])
                            for ev in _expand_word_values(ht, var_values, namerefs, env_flags.get('ifs_chars', '')):
                                first = ev.split()[0] if ev.split() else ''
                                candidate = (ev + ' ' + tail).strip() if tail else ev
                                if posixpath.basename(first) == 'git' and is_risky_folded_git_command(candidate):
                                    note_unsupported('dynamic command word')
                                    break
                if sh_idx is not None and sh_idx < len(sws):
                    hname = posixpath.basename(sws[sh_idx].value)
                    if hname in function_tokens:
                        hs_toks = [tok for op, _fd, tok in sredir if op == '<<<']
                        if hs_toks and _function_reads_shell_stdin(hname, functions) and is_risky_folded_git_command(hs_toks[-1].value):
                            note_unsupported('git fed to a shell')
                        resolved_args = []
                        for aw in sws[sh_idx + 1:]:
                            sub_hits = _resolve_word_taints(aw, taint_pos)
                            resolved_args.append(sub_hits[0] if sub_hits else aw.value)
                        fn_pos = list(resolved_args)
                        fn_locals = {}
                        for btoks, _ in _split_segments(function_tokens[hname]):
                            bws, _ = _extract_words_and_redirects(btoks)
                            while bws and bws[0].value in ('{', 'if', 'then', 'elif', 'else', 'do', 'fi', 'done'):
                                bws = bws[1:]
                            if not bws:
                                continue
                            bh = posixpath.basename(bws[0].value)
                            if bh == 'shift':
                                nshift = int(bws[1].value) if len(bws) > 1 and bws[1].value.isdigit() else 1
                                fn_pos = fn_pos[nshift:]
                                continue
                            if bh in ('local', 'declare', 'typeset') or ASSIGNMENT.match(bws[0].value):
                                start_a = 1 if bh in ('local', 'declare', 'typeset') else 0
                                for aw in bws[start_a:]:
                                    if aw.value.startswith('-') or '=' not in aw.value:
                                        continue
                                    ln = aw.value.partition('=')[0].split('[', 1)[0]
                                    if aw.parts:
                                        lvals = _resolve_word_taints(aw, fn_pos, fn_locals)
                                        if lvals:
                                            fn_locals.setdefault(ln, []).extend(lvals)
                                continue
                            if bws[0].parts or bws[0].dynamic:
                                bh_hits = _resolve_word_taints(bws[0], fn_pos, fn_locals, head_only=True)
                                for hv in bh_hits:
                                    if is_risky_folded_git_command(hv) or (
                                        fold_case(hv).strip() == 'git' and is_risky_folded_git_command('git ' + ' '.join(w.value for w in bws[1:]))
                                    ):
                                        note_unsupported('risky git function command')
                                        break
                            elif bh == 'eval':
                                for aw in bws[1:]:
                                    for hv in _resolve_word_taints(aw, fn_pos, fn_locals):
                                        if is_risky_folded_git_command(hv):
                                            note_unsupported('risky git in function eval')
                            elif bh in SHELLS:
                                scode = command_code('bash', bws[1:])['shell_code']
                                if scode is not None:
                                    c_tok = next((w for w in bws[1:] if w.value == scode), None)
                                    c_hits = _resolve_word_taints(c_tok, fn_pos, fn_locals) if c_tok else [scode]
                                    for hv in c_hits + [scode]:
                                        if is_risky_folded_git_command(hv):
                                            note_unsupported('risky git in function shell')
                    elif hname == 'eval':
                        for aw in sws[sh_idx + 1:]:
                            for tv in _resolve_word_taints(aw, taint_pos):
                                if is_risky_folded_git_command(tv):
                                    note_unsupported('risky git command in eval')
                    elif hname in SHELLS:
                        scode = command_code('bash', sws[sh_idx + 1:])['shell_code']
                        if scode is not None:
                            c_tok = next((w for w in sws[sh_idx + 1:] if w.value == scode), None)
                            for tv in (_resolve_word_taints(c_tok, taint_pos) if c_tok else []):
                                if is_risky_folded_git_command(tv):
                                    note_unsupported('risky git command in shell string')

        # Build token stream excluding top-level function declaration bodies (walked at call sites)
        exec_tokens = []
        idx_scan = 0
        while idx_scan < len(tokens):
            skipped = False
            for r_start, r_end in skip_fn_ranges:
                if r_start <= idx_scan < r_end:
                    idx_scan = r_end
                    skipped = True
                    break
            if skipped:
                continue
            exec_tokens.append(tokens[idx_scan])
            idx_scan += 1
        # If `command_not_found_handle` is defined and unknown commands exist, walk its body conservatively
        if 'command_not_found_handle' in functions:
            walk_text(functions['command_not_found_handle'], w_cwd, w_state, depth + 1, via_ssh=via_ssh)

        # Walk substitutions before the outer commands so a later command stays last.
        for sub_text in nested_substs:
            key = ('subst', sub_text, w_cwd, w_state, via_ssh)
            if sub_text.strip() and key not in seen_texts:
                seen_texts.add(key)
                walk_text(
                    sub_text, w_cwd, w_state, depth + 1, via_ssh=via_ssh,
                    inherit_ifs=env_flags.get('ifs_chars', ''),
                )

        raw_segments = _split_segments(exec_tokens)
        for r_op, r_fd, r_tok in uncalled_function_redirects:
            result.redirects.append(RedirectRecord(
                r_op, r_fd, r_tok, w_cwd, w_state, via_ssh,
            ))
        has_reloc_assignment = any(
            _RELOC_ASSIGN_RE.match(token.value)
            for segment, _ in raw_segments
            for token in _plain_words(segment)
        )
        pipe_id = inherit_pipe_id if inherit_pipe_id is not None else pipe_seq
        grp_stack = []  # [kind, seg_start_idx, open_pipe_id, from_incoming_pipe, saved_cwd, saved_state, entered_cond, cd_touched]
        case_depth = 0
        cond_depth = 0
        prev_sep = ''
        last_group_has_shell = False
        and_chain_cd = False
        seg_last_args = env_flags.get('seg_last_args', [])
        for idx_seg, (seg_tokens, sep) in enumerate(raw_segments):
            seg_last_val = seg_last_args[idx_seg] if idx_seg < len(seg_last_args) else ''
            in_rhs_pipe = prev_sep in PIPE_SEPARATORS
            prev_stmt_sep = prev_sep
            prev_sep = sep
            if and_chain_cd and prev_stmt_sep not in ('&&', ''):
                w_state = 'unresolved'
                and_chain_cd = False
            if sep == '(':
                grp_stack.append(['paren', len(result.segments), pipe_id, in_rhs_pipe, w_cwd, w_state, False, False])
            if not seg_tokens:
                if sep == ')':
                    if case_depth > 0:
                        continue
                    if grp_stack and grp_stack[-1][0] == 'paren':
                        _, g_start, g_pid, from_rhs, s_cwd, s_state, _, _ = grp_stack.pop()
                        last_group_has_shell = any(s.is_shell_script or s.cmd_name in ('source', '.', 'eval') for s in result.segments[g_start:])
                        w_cwd, w_state = s_cwd, s_state
                        next_sep = raw_segments[idx_seg + 1][1] if idx_seg + 1 < len(raw_segments) else ''
                        if next_sep in PIPE_SEPARATORS:
                            unify_segments_from(g_start, pipe_id)
                        elif from_rhs:
                            unify_segments_from(g_start, g_pid)
                            pipe_seq += 1
                            pipe_id = pipe_seq
                        elif next_sep not in PIPE_SEPARATORS:
                            pipe_seq += 1
                            pipe_id = pipe_seq
                    continue
                if sep not in PIPE_SEPARATORS and sep != '(':
                    if not (grp_stack and grp_stack[-1][3]):
                        pipe_seq += 1
                        pipe_id = pipe_seq
                continue

            first_word = next((t for t in seg_tokens if not t.operator), None)
            if first_word and not getattr(first_word, '_quoted', False) and first_word.value in ('{', 'if', 'elif', 'else', 'for', 'while', 'until'):
                is_cond = first_word.value != '{'
                grp_stack.append([first_word.value, len(result.segments), pipe_id, in_rhs_pipe, w_cwd, w_state, is_cond, False])
                if is_cond:
                    cond_depth += 1
                if sum(1 for t in seg_tokens if not t.operator) > 1:
                    seg_tokens = seg_tokens[seg_tokens.index(first_word) + 1:]
            if any(not t.operator and not getattr(t, '_quoted', False) and t.value == 'case' for t in seg_tokens):
                grp_stack.append(['case', len(result.segments), pipe_id, in_rhs_pipe, w_cwd, w_state, True, False])
                case_depth += 1
                if grp_stack[:-1] and w_cwd != cur_cwd:
                    w_state = 'unresolved'
            if first_word and not getattr(first_word, '_quoted', False) and first_word.value == 'esac' and case_depth > 0:
                has_more_arms = any(later_sep == ';;' for _, later_sep in raw_segments[idx_seg + 1:])
                if not has_more_arms:
                    case_depth -= 1

            words, redirects = _extract_words_and_redirects(seg_tokens)
            for r_op, _, r_tok in redirects:
                if r_op == '<<<' and r_tok.value.strip():
                    closes_compound = any(w.value in ('}', 'fi', 'done', 'esac') and not getattr(w, '_quoted', False) for w in words)
                    after_paren_shell = not words and last_group_has_shell
                    if closes_compound or after_paren_shell or env_flags.get('startup_stdin'):
                        walk_text(r_tok.value, w_cwd, 'unresolved', depth + 1, via_ssh=via_ssh)
            last_group_has_shell = False
            closed_kind = None
            if words and not getattr(words[0], '_quoted', False) and words[0].value in ('}', 'fi', 'done', 'esac'):
                closed_kind = words[0].value
                words = words[:-1]

            def finish_segment_boundary():
                nonlocal pipe_seq, pipe_id, w_cwd, w_state, last_group_has_shell
                if sep == ')' and case_depth == 0 and grp_stack and grp_stack[-1][0] == 'paren':
                    _, g_start, g_pid, from_rhs, s_cwd, s_state, _, _ = grp_stack.pop()
                    last_group_has_shell = any(s.is_shell_script or s.cmd_name in ('source', '.', 'eval') for s in result.segments[g_start:])
                    w_cwd, w_state = s_cwd, s_state
                    next_sep = raw_segments[idx_seg + 1][1] if idx_seg + 1 < len(raw_segments) else ''
                    if next_sep in PIPE_SEPARATORS:
                        unify_segments_from(g_start, pipe_id)
                    elif from_rhs:
                        unify_segments_from(g_start, g_pid)
                    if next_sep not in PIPE_SEPARATORS:
                        pipe_seq += 1
                        pipe_id = pipe_seq
                    return
                if sep not in PIPE_SEPARATORS:
                    if not (grp_stack and grp_stack[-1][3]):
                        pipe_seq += 1
                        pipe_id = pipe_seq

            info = _unwrap_segment_head(
                words, w_cwd, w_state, var_values, env_flags, namerefs,
            ) if words else {
                'head_idx': None, 'quoted_wrapper': False, 'via_xargs': False,
                'stop_fail': False, 'unmodelled_wrapper': False, 'xargs_replace': None,
                'used_command_p': False, 'cdpath': False, 'cwd': w_cwd, 'cwd_state': w_state,
                'assigns': [], 'git_env_relocated': False,
            }
            closed_redirect_cwd = None
            if closed_kind and grp_stack:
                matching = {'}': '{', 'fi': 'if', 'esac': 'case', 'done': grp_stack[-1][0]}
                if grp_stack[-1][0] in (matching.get(closed_kind), 'for', 'while', 'until', 'elif', 'else'):
                    _, g_start, g_pid, from_rhs, s_cwd, s_state, was_cond, cd_touched = grp_stack.pop()
                    closed_redirect_cwd = (s_cwd, s_state)
                    if was_cond:
                        if closed_kind != 'esac':
                            cond_depth = max(0, cond_depth - 1)
                        if cd_touched or w_state == 'unresolved' or w_cwd != s_cwd:
                            w_cwd, w_state = s_cwd, 'unresolved'
                        else:
                            w_cwd, w_state = s_cwd, s_state
                    next_sep = raw_segments[idx_seg + 1][1] if idx_seg + 1 < len(raw_segments) else ''
                    if sep in PIPE_SEPARATORS or next_sep in PIPE_SEPARATORS:
                        unify_segments_from(g_start, pipe_id)
                    elif from_rhs:
                        unify_segments_from(g_start, g_pid)

            segment_redirects = []
            if redirects:
                if closed_redirect_cwd is not None and not words:
                    r_cwd, r_state = closed_redirect_cwd
                else:
                    r_cwd, r_state = info['cwd'], info['cwd_state']
                for r_op, r_fd, r_tok in redirects:
                    record = RedirectRecord(r_op, r_fd, r_tok, r_cwd, r_state, via_ssh)
                    result.redirects.append(record)
                    segment_redirects.append(record)
                    if r_tok.value.startswith(('>(', '<(')) and r_tok.value.endswith(')'):
                        walk_text(
                            r_tok.value[2:-1], r_cwd, 'unresolved',
                            depth + 1, via_ssh=via_ssh,
                        )

            if info.get('env_split_payload') is not None:
                split_text = re.sub(r'\\_', ' ', info['env_split_payload'])
                tail_words = info.get('env_split_tail', ())
                tail_str = (' ' + ' '.join(shlex.quote(tw.value) for tw in tail_words)) if tail_words else ''
                env_cwd = info['cwd']
                env_state = info['cwd_state']
                if split_text.strip().split()[-1:] in (['-C'], ['--chdir'], ['-u']):
                    env_state = 'unresolved'
                if (split_text + tail_str).strip():
                    walk_text('env ' + split_text + tail_str, env_cwd, env_state, depth + 1, inherit_pipe_id=pipe_id, via_ssh=via_ssh)
                if sep not in PIPE_SEPARATORS:
                    pipe_seq += 1
                    pipe_id = pipe_seq
                continue
            hidx = info['head_idx']
            seg_cwd = info['cwd']
            seg_state = info['cwd_state']
            if info['cdpath']:
                cdpath_dirty = True
            # A prefix assignment applies only to this command. A bare
            # assignment persists through exported_reloc (export, declare,
            # typeset, local, or set -a), not through this segment flag.

            group_reloc = has_reloc_assignment and _group_exports_reloc(raw_segments, idx_seg)
            paren_reloc = has_reloc_assignment and _paren_exports_reloc(raw_segments, idx_seg)
            relocated_here = bool(
                local_reloc or sticky_env_relocated or info.get('git_env_relocated') or group_reloc or paren_reloc
            )
            scope_token = words[hidx] if hidx is not None else first_word
            active_functions = scope_by_token.get(id(scope_token), functions)
            fed = _procsub_feed(raw_segments, idx_seg, active_functions)
            if fed is not None:
                note_unsupported('git fed to a shell')
                if fed:
                    walk_text(fed, '', 'unresolved', depth + 1, via_ssh=via_ssh)

            # Keep every fail-closed wrapper decision and its visible inner context together.
            if (info.get('stop_fail') or info.get('unmodelled_wrapper')) and words:
                wrapper_inner_segments = []
                wrapper_xargs_operands = (
                    _xargs_producer_operands(raw_segments, idx_seg, in_rhs_pipe, redirects)
                    if info.get('via_xargs') else ()
                )
                if not via_ssh:
                    if info.get('via_xargs'):
                        process_indices = [info.get('head_idx')]
                    else:
                        # An unmodelled wrapper has no trusted executable boundary. Fail closed
                        # when its command text names a process-termination command.
                        process_indices = range(1, len(words))
                    process_pos = next((
                        idx_w for idx_w in process_indices
                        if idx_w is not None and idx_w < len(words)
                        and posixpath.basename(words[idx_w].value).lower() in PROCESS_TERMINATION_COMMANDS
                    ), None)
                    if process_pos is not None:
                        process_words = words[process_pos:]
                        process_name = posixpath.basename(process_words[0].value).lower()
                        wrapper_inner_segments.append(SegmentInfo(
                            tokens=process_words,
                            words=process_words,
                            raw_words=process_words,
                            redirects=[],
                            head_index=0,
                            cmd_name=process_name,
                            cwd=seg_cwd,
                            cwd_state='unresolved',
                            pipeline_id=pipe_id,
                            in_pipeline=(sep in PIPE_SEPARATORS),
                            via_xargs=info.get('via_xargs', False),
                            via_ssh=via_ssh,
                            unmodelled_wrapper=True,
                            stream_index=len(result.segments),
                        ))
                ssh_pos = next((idx_w for idx_w, w_tok in enumerate(words) if posixpath.basename(w_tok.value) == 'ssh'), None)
                if ssh_pos is not None:
                    wrapper_inner_segments.append(SegmentInfo(
                        tokens=seg_tokens,
                        words=words,
                        raw_words=words,
                        redirects=redirects,
                        head_index=ssh_pos,
                        cmd_name='ssh',
                        cwd=seg_cwd,
                        cwd_state=seg_state,
                        pipeline_id=pipe_id,
                        in_pipeline=(sep in PIPE_SEPARATORS),
                        has_quoted_wrapper=info['quoted_wrapper'],
                        via_xargs=info['via_xargs'],
                        via_ssh=via_ssh,
                        unmodelled_wrapper=True,
                        stream_index=len(result.segments),
                    ))
                elif info.get('xargs_replace') and in_rhs_pipe and idx_seg:
                    prev_words, _prev_re = _extract_words_and_redirects(raw_segments[idx_seg - 1][0])
                    produced = _visible_producer_text(prev_words)
                    if re.search(r'(?:^|[/\s])ssh(?:[/\s]|$)', produced):
                        wrapper_inner_segments.append(SegmentInfo(
                            tokens=seg_tokens,
                            words=words,
                            raw_words=words,
                            redirects=redirects,
                            head_index=0,
                            cmd_name='ssh',
                            cwd=seg_cwd,
                            cwd_state=seg_state,
                            pipeline_id=pipe_id,
                            in_pipeline=(sep in PIPE_SEPARATORS),
                            has_quoted_wrapper=info['quoted_wrapper'],
                            via_xargs=True,
                            via_ssh=via_ssh,
                            unmodelled_wrapper=True,
                            stream_index=len(result.segments),
                        ))
                # Check unmodelled wrapper / xargs -I before git (only block mutating/unknown git or --no-verify)
                git_pos = next((idx_w for idx_w, w_tok in enumerate(words) if posixpath.basename(w_tok.value) == 'git'), None)
                if git_pos is not None:
                    inv, dyn_sub, trans_flag, not_lit = _parse_git_invocation(
                        words[git_pos:], '', 'unresolved', info['assigns'],
                        via_xargs=info['via_xargs'],
                        git_env_relocated=relocated_here,
                        var_values=var_values, case_vars=case_vars, env_flags=env_flags,
                        namerefs=namerefs, positionals=taint_pos, seg_last_arg=seg_last_val,
                    )
                    if via_ssh:
                        inv.exempt = 1
                    if _xargs_replace_hides_git(words, git_pos, info.get('xargs_replace')):
                        result.git_ops.append(GitInvocation(
                            sub='commit', repo='', repo_state='unresolved', no_verify=2, exempt=0,
                        ))
                    elif inv.sub in GATED_GIT_VERBS or not inv.sub or inv.no_verify > 0 or dyn_sub or trans_flag:
                        u_msg = 'wrapper with unmodelled options before git' if info.get('unmodelled_wrapper') and any(posixpath.basename(w_tok.value) == 'unbuffer' for w_tok in words) else 'unmodelled wrapper before git'
                        note_unsupported(u_msg)
                        result.git_ops.append(inv)
                elif info.get('xargs_replace'):
                    rep = info['xargs_replace']
                    for w in words:
                        if rep and rep in w.value and is_risky_folded_git_command(w.value.replace(rep, '/work')):
                            result.git_ops.append(GitInvocation(
                                sub='commit', repo='', repo_state='unresolved', no_verify=2, exempt=0,
                            ))
                            break

                extra_idx = None
                extra_words = words
                extra_cwd = seg_cwd
                extra_state = seg_state
                if info.get('xargs_replace') and hidx is not None and hidx < len(words):
                    extra_idx = hidx
                else:
                    wrapper_index = info.get('wrapper_index', 0)
                    wrapper_index = wrapper_index if wrapper_index is not None else 0
                    scan_from = wrapper_index + 1
                    while scan_from < len(words) and (
                        ASSIGNMENT.match(words[scan_from].value)
                        or words[scan_from].value in PREFIX_KEYWORDS
                    ):
                        scan_from += 1
                    if scan_from < len(words):
                        base_w = posixpath.basename(words[scan_from].value)
                        if scan_from > wrapper_index or base_w in EXTRA_EXEC_WRAPPERS or base_w in ALL_WRAPPERS or base_w == 'xargs':
                            extra_idx = _find_unmodelled_inner_head(words, scan_from)
                        elif hidx is not None and hidx < len(words):
                            extra_idx = hidx
                wrapper_index = info.get('wrapper_index', 0)
                wrapper_index = wrapper_index if wrapper_index is not None else 0
                if via_ssh and extra_idx is None:
                    extra_idx = _find_unmodelled_inner_head(words, wrapper_index + 1)
                if extra_idx is not None and extra_idx < len(extra_words):
                    sub_info = _unwrap_segment_head(
                        extra_words[extra_idx:], extra_cwd, extra_state,
                        var_values, env_flags, namerefs,
                    )
                    if sub_info.get('head_idx') is not None:
                        extra_idx = extra_idx + sub_info['head_idx']
                        extra_cwd = sub_info['cwd']
                        extra_state = sub_info['cwd_state']
                    if extra_idx < len(extra_words):
                        extra_cmd = posixpath.basename(extra_words[extra_idx].value)
                        if not any(segment.cmd_name == extra_cmd for segment in wrapper_inner_segments):
                            wrapper_inner_segments.append(SegmentInfo(
                                tokens=seg_tokens,
                                words=extra_words,
                                raw_words=extra_words,
                                redirects=redirects,
                                head_index=extra_idx,
                                cmd_name=extra_cmd,
                                cwd=extra_cwd,
                                cwd_state=extra_state,
                                pipeline_id=pipe_id,
                                in_pipeline=(sep in PIPE_SEPARATORS),
                                has_quoted_wrapper=info['quoted_wrapper'],
                                via_xargs=info['via_xargs'],
                                via_ssh=via_ssh,
                                find_roots=find_roots,
                                xargs_operands=wrapper_xargs_operands,
                                xargs_replace=info.get('xargs_replace') or '',
                                is_shell_script=(extra_cmd in SHELLS),
                                unmodelled_wrapper=True,
                            ))

                wrapper_name = info.get('wrapper_name') or posixpath.basename(words[wrapper_index].value)
                inner_start = extra_idx if extra_idx is not None else hidx
                wrapper_words = (
                    tuple(words[wrapper_index:])
                    if inner_start is None or inner_start < wrapper_index
                    else tuple(words[wrapper_index:inner_start])
                )
                result.unmodelled_wrappers.append(UnmodelledWrapperRecord(
                    wrapper_name=wrapper_name,
                    wrapper_words=wrapper_words,
                    via_xargs=info.get('via_xargs', False),
                    xargs_replace=info.get('xargs_replace') or '',
                    xargs_operands=tuple(wrapper_xargs_operands),
                    cwd=seg_cwd,
                    cwd_state=seg_state,
                    via_ssh=via_ssh,
                    redirects=tuple(segment_redirects),
                    inner_segments=tuple(wrapper_inner_segments),
                    stop_fail=info.get('stop_fail', False),
                    unmodelled_wrapper=bool(info.get('unmodelled_wrapper') or info.get('stop_fail')),
                ))
                finish_segment_boundary()
                continue

            for w in words:
                raw = w.value
                if raw.startswith('BASH_ALIASES[') and '=' in raw and _alias_value_risky(raw.partition('=')[2].strip('\'"')):
                    note_unsupported('alias rebinding eval, git, a shell or a wrapper')

            if any(posixpath.basename(w.value) == 'exec' for w in words):
                for r_op, fd, r_tok in redirects:
                    if r_op == '<<<' and fd in ('', '0') and r_tok.value.strip():
                        pending_exec_stdin = r_tok.value
            if hidx is None or hidx >= len(words):
                if info.get('via_xargs') and in_rhs_pipe and idx_seg:
                    vals = [w.value for w in words]
                    takes_dir = '-C' in vals or '--chdir' in vals or any(v.startswith('--chdir=') for v in vals)
                    if takes_dir:
                        prev_words, _prev_re = _extract_words_and_redirects(raw_segments[idx_seg - 1][0])
                        produced = _visible_producer_text(prev_words)
                        supplied = produced.split()
                        git_at = next((i for i, w in enumerate(supplied) if posixpath.basename(w) == 'git'), None)
                        risky = git_at is not None and is_risky_folded_git_command(' '.join(supplied[git_at:]))
                        if risky:
                            result.git_ops.append(GitInvocation(
                                sub='commit', repo='', repo_state='unresolved', no_verify=2, exempt=0,
                            ))
                finish_segment_boundary()
                continue

            head_tok = words[hidx]
            head_val = head_tok.value
            cmd_name = posixpath.basename(head_val)
            rest = words[hidx + 1:]

            if any(w.value in ('--rcfile', '--init-file') and idx_w + 1 < len(rest) and rest[idx_w + 1].value == '/dev/stdin' for idx_w, w in enumerate(rest)):
                for r_op, _, r_tok in redirects:
                    if r_op == '<<<' and r_tok.value.strip():
                        walk_text(r_tok.value, seg_cwd, 'unresolved', depth + 1, via_ssh=via_ssh)

            is_coproc = False
            dynamic_function_names = []
            if head_tok.dynamic or head_tok.parts or '$' in head_val:
                expanded = _expand_word_values(
                    head_tok, var_values, namerefs, env_flags.get('ifs_chars', ''),
                    positionals=taint_pos, case_vars=case_vars,
                )
                tail = ' '.join(w.value for w in rest)
                dynamic_function_names = [value for value in expanded if value in active_functions]
                for ev in expanded:
                    if ev == '__OPAQUE__' or (ev.startswith('$') and not ev.startswith('$(') and ev != head_val):
                        note_unsupported('dynamic command word')
                        break
                    first = ev.split()[0] if ev.split() else ''
                    candidate = (ev + ' ' + tail).strip() if tail else ev
                    if posixpath.basename(fold_case(first)) == 'git' and is_risky_folded_git_command(candidate):
                        note_unsupported('dynamic command word')
                        break
                if not expanded and tail and not any(posixpath.basename(w) == 'git' for w in tail.split()):
                    if is_risky_folded_git_command('git ' + tail):
                        note_unsupported('dynamic command word')

            if cmd_name == 'coproc' and rest:
                is_coproc = True
                words = rest
                hidx = 0
                cmd_name = posixpath.basename(words[0].value)
                rest = words[1:]

            if cmd_name == 'cd':
                for frame in grp_stack:
                    if frame[6]:
                        frame[7] = True
                in_paren = bool(grp_stack and grp_stack[-1][0] == 'paren')
                directory_words = [w for w in rest if w.value != '--' and not w.value.startswith('-')]
                arg_tok = directory_words[0] if directory_words else None
                arg = arg_tok.value if arg_tok else ''
                resolved_arg = (
                    _resolve_assigned_absolute_directory(arg_tok, var_values, env_flags, namerefs)
                    if len(directory_words) == 1 else None
                )
                directory = resolved_arg if resolved_arg is not None else arg
                unresolved_dynamic = any(
                    (w.dynamic or w.substitution) and w is not arg_tok for w in rest
                ) or bool(
                    arg_tok
                    and (arg_tok.dynamic or arg_tok.substitution)
                    and resolved_arg is None
                )
                if is_coproc or sep == '&':
                    w_state = 'unresolved'
                elif in_rhs_pipe or sep in PIPE_SEPARATORS:
                    pass
                elif prev_stmt_sep == '&&' and sep == '&&' and not cdpath_dirty and cond_depth == 0 and case_depth == 0:
                    if directory and directory != '-' and not unresolved_dynamic:
                        w_cwd = norm_path(directory, w_cwd or cwd)
                        w_state = 'literal'
                        and_chain_cd = True
                    else:
                        w_state = 'unresolved'
                elif cond_depth > 0 or case_depth > 0 or prev_stmt_sep in ('&&', '||') or cdpath_dirty or info.get('used_command_p'):
                    w_state = 'unresolved'
                elif in_paren:
                    if directory == '-' or not directory or unresolved_dynamic:
                        w_state = 'unresolved'
                        w_cwd = ''
                    elif w_state in ('cwd', 'literal') or directory.startswith('/'):
                        w_cwd = norm_path(directory, w_cwd)
                        w_state = 'literal'
                else:
                    if directory == '-' or not directory or unresolved_dynamic:
                        w_state = 'unresolved'
                        w_cwd = ''
                        if directory == '-':
                            cur_state = 'unresolved'
                            saw_cd_dash = True
                    elif w_state in ('cwd', 'literal') or directory.startswith('/'):
                        w_cwd = norm_path(directory, w_cwd or '/')
                        w_state = 'literal'
                        cur_cwd = w_cwd
                finish_segment_boundary()
                continue
            if cmd_name in ('pushd', 'popd'):
                for frame in grp_stack:
                    if frame[6]:
                        frame[7] = True
                directory_words = [w for w in rest if w.value != '--' and not w.value.startswith('-')]
                arg_tok = directory_words[0] if directory_words else None
                resolved_arg = (
                    _resolve_assigned_absolute_directory(arg_tok, var_values, env_flags, namerefs)
                    if cmd_name == 'pushd' and len(directory_words) == 1 else None
                )
                if resolved_arg is not None and not any(
                    (w.dynamic or w.substitution) and w is not arg_tok for w in rest
                ):
                    w_cwd = norm_path(resolved_arg, w_cwd or '/')
                    w_state = 'literal'
                    cur_cwd = w_cwd
                else:
                    w_state = 'unresolved'
                finish_segment_boundary()
                continue

            if cmd_name == 'alias':
                for aw in rest:
                    if '=' in aw.value:
                        ak, _, av = aw.value.partition('=')
                        if _alias_value_risky(av):
                            note_unsupported('alias rebinding eval, git, a shell or a wrapper')
                        aliases[ak] = av
                finish_segment_boundary()
                continue

            if cmd_name == 'trap':
                # The action runs later, outside the cwd this walk can follow.
                # A parameter that is the whole action has no visible command.
                # A parameter later in a visible command (`rm -f $tmp`) does not.
                act = command_code('trap', rest)['shell_code']
                before_ops = len(result.git_ops)
                act_unseen = bool(act) and (
                    act.lstrip().startswith('${')
                    or (act.lstrip().startswith('$') and not act.lstrip().startswith('$('))
                )
                if any(r_tok.substitution for r_tok in rest) or act_unseen:
                    note_unsupported('unresolved trap action')
                elif act:
                    key = ('trap', act, 'unresolved')
                    if key not in seen_texts:
                        seen_texts.add(key)
                        walk_text(act, '', 'unresolved', depth + 1, via_ssh=via_ssh)
                    if len(result.git_ops) > before_ops:
                        note_unsupported('git with trap')
                finish_segment_boundary()
                continue

            # Expand function call body cleanly with call-site positional arguments!
            function_body = active_functions.get(cmd_name) if not info['quoted_wrapper'] else None
            function_reads_stdin = function_body is not None and _function_reads_shell_stdin(cmd_name, active_functions)
            if function_body is not None:
                body = function_body
                call_args = []
                for w in rest:
                    spread = bool(w.parts and any(
                        not isinstance(p, tuple) and getattr(p, 'name', '') in ('@', '*') and not (getattr(p, 'op', '') or '')
                        for p in w.parts
                    ))
                    if spread:
                        if len(taint_pos) > 128:
                            call_args.append('__TOO_MANY__')
                        else:
                            call_args.extend(taint_pos)
                    else:
                        call_args.append(w.value)
                if function_reads_stdin:
                    for r_op, _, r_tok in redirects:
                        if r_op == '<<<' and r_tok.value.strip():
                            walk_text(r_tok.value, seg_cwd, 'unresolved', depth + 1, via_ssh=via_ssh)
                key = ('fn', cmd_name, body, tuple(call_args), seg_cwd, seg_state)
                if key not in seen_texts:
                    seen_texts.add(key)
                    walk_text(body, seg_cwd, seg_state, depth + 1, via_ssh=via_ssh, initial_positionals=call_args,
                              inherited_functions=ChainMap({}, active_functions))

            stdin_groups = [frame[1] for frame in grp_stack if frame[3]]
            stdin_group_start = stdin_groups[0] if stdin_groups else -1
            seg_xargs_operands = (
                _xargs_producer_operands(raw_segments, idx_seg, in_rhs_pipe, redirects)
                if info['via_xargs'] else ()
            )
            seg = SegmentInfo(
                tokens=seg_tokens,
                words=words,
                raw_words=words,
                redirects=redirects,
                head_index=hidx,
                cmd_name=cmd_name,
                cwd=seg_cwd,
                cwd_state=seg_state,
                pipeline_id=pipe_id,
                in_pipeline=(sep in PIPE_SEPARATORS),
                has_quoted_wrapper=info['quoted_wrapper'],
                via_xargs=info['via_xargs'],
                via_ssh=via_ssh,
                find_roots=find_roots,
                xargs_operands=seg_xargs_operands,
                is_shell_script=(cmd_name in SHELLS),
                stream_index=len(result.segments),
                stdin_group_start=stdin_group_start,
                reads_inner_pipe=(
                    len(stdin_groups) > 1
                    or (in_rhs_pipe and stdin_group_start != len(result.segments))
                ),
                function_reads_stdin=(
                    function_reads_stdin
                    or any(_function_reads_shell_stdin(name, active_functions) for name in dynamic_function_names)
                ),
                tee_to_procsub=(
                    cmd_name == 'tee' and sep == '('
                    and seg_tokens[-1].operator and seg_tokens[-1].value == '>'
                ),
            )
            result.segments.append(seg)
            result.pipeline_commands.setdefault(pipe_id, []).append(seg)

            if idx_seg and sep == ')' and raw_segments[idx_seg - 1][1] == '(':
                producer_tokens = raw_segments[idx_seg - 1][0]
                output_procsub = len(producer_tokens) >= 2 and all(
                    token.operator and token.value == '>' for token in producer_tokens[-2:]
                )
                if output_procsub and (seg.function_reads_stdin or _command_reads_shell_stdin(words[hidx:])):
                    supplied = _visible_producer_text(_plain_words(producer_tokens))
                    if supplied:
                        result.executable_texts.append(supplied)
                        if is_risky_folded_git_command(supplied):
                            note_unsupported('git fed to a shell')

            if cmd_name == 'let' or (
                cmd_name == '[[' and any(w.value in ('-eq', '-ne', '-lt', '-le', '-gt', '-ge') for w in rest)
            ):
                env_flags['saw_arith'] = True

            if cmd_name == 'git':
                if cdpath_dirty or info['cdpath']:
                    note_unsupported('git with CDPATH')
                if saw_source:
                    note_unsupported('git with source')
                if saw_eval:
                    note_unsupported('git with eval')
                if saw_cd_dash:
                    note_unsupported('git with cd -')
                if info['quoted_wrapper']:
                    note_unsupported('quoted wrapper before git')
                inv, dyn_sub, trans_flag, not_lit = _parse_git_invocation(
                    words[hidx:],
                    seg_cwd,
                    seg_state,
                    info['assigns'],
                    via_xargs=info['via_xargs'],
                    git_env_relocated=relocated_here,
                    var_values=var_values,
                    case_vars=case_vars,
                    env_flags=env_flags,
                    namerefs=namerefs,
                    positionals=taint_pos,
                    seg_last_arg=seg_last_val,
                )
                if not_lit:
                    note_unsupported('-C argument is not a literal path')
                if dyn_sub:
                    note_unsupported('dynamic git subcommand')
                if trans_flag:
                    note_unsupported('transformed git flag')
                if info['quoted_wrapper'] or dyn_sub:
                    inv.repo_state = 'unresolved'
                    inv.repo = ''
                if via_ssh:
                    inv.exempt = 1
                result.git_ops.append(inv)
                if inv.sub == 'rebase':
                    for idx_r, tok_r in enumerate(words[hidx + 1:]):
                        if tok_r.value in ('-x', '--exec') and idx_r + 1 < len(words[hidx + 1:]):
                            walk_text(words[hidx + 1 + idx_r + 1].value, seg_cwd, seg_state, depth + 1)
                        elif tok_r.value.startswith('--exec='):
                            walk_text(tok_r.value[len('--exec='):], seg_cwd, seg_state, depth + 1)

            nested = []
            child_find_roots = find_roots
            shell_startup_untrusted = False
            shell_allexport = False
            shell_lastpipe = False
            saw_script = False
            if cmd_name == 'exec':
                for r_op, fd, r_tok in redirects:
                    if r_op == '<<<' and fd in ('', '0') and r_tok.value.strip():
                        pending_exec_stdin = r_tok.value
            if in_rhs_pipe and seg.function_reads_stdin and idx_seg:
                prev_words, _prev_re = _extract_words_and_redirects(raw_segments[idx_seg - 1][0])
                produced = _visible_producer_text(prev_words)
                if produced and is_risky_folded_git_command(produced):
                    note_unsupported('git fed to a shell')
                elif prev_words and posixpath.basename(prev_words[0].value) not in DATA_PRODUCERS and posixpath.basename(prev_words[0].value) != cmd_name:
                    note_unsupported('git fed to a shell')
            if cmd_name == 'eval':
                eval_in_current_process = (
                    sep not in PIPE_SEPARATORS and sep != '&'
                    and (not in_rhs_pipe or inherit_lastpipe)
                )
                saw_eval = True
                if result.git_ops:
                    note_unsupported('git with eval')
                if any(w.dynamic or w.substitution for w in rest) and not rest:
                    note_unsupported('unresolved eval')
                else:
                    subst_bodies = list(nested_substs)
                    for w in rest:
                        if w.value in ('$', '$()') or w.substitution in ('$()',):
                            body = subst_bodies.pop(0) if subst_bodies else ''
                            piece, bad_piece = _eval_subst_piece(body)
                            if bad_piece or not body:
                                note_unsupported('unresolved eval')
                            elif piece:
                                nested.append(piece)
                        elif w.unresolved or w.dynamic:
                            note_unsupported('unresolved eval')
                    if not any(w.unresolved or w.dynamic or w.substitution or w.value in ('$', '$()') for w in rest) and rest:
                        literal_eval = ' '.join(w.value for w in rest)
                        nested.append(literal_eval)
                        if eval_in_current_process and not any(frame[0] == 'paren' for frame in grp_stack):
                            _carry_eval_reads(literal_eval, var_values)
                for r_op, _, r_tok in redirects:
                    if r_op == '<<<' and r_tok.value.strip():
                        nested.append(r_tok.value)
            elif cmd_name in ('source', '.'):
                saw_source = True
                if result.git_ops:
                    note_unsupported('git with source')
                for r_op, _, r_tok in redirects:
                    if r_op == '<<<' and r_tok.value.strip():
                        nested.append(r_tok.value)
            elif cmd_name in SHELLS:
                runs_c = False
                si = 0
                code = None
                while si < len(rest):
                    sw = rest[si].value
                    si += 1
                    if sw in ('--', '-'):
                        break
                    if sw in ('--rcfile', '--init-file'):
                        si += 1
                    elif len(sw) > 1 and sw[0] in '-+' and not sw.startswith('--'):
                        if 'c' in sw:
                            runs_c = True
                        if 'a' in sw and sw.startswith('-'):
                            shell_allexport = True
                        if cluster_takes_next(sw, 'oO'):
                            optname = rest[si].value if si < len(rest) else ''
                            if sw.startswith('-') and 'O' in sw and optname == 'lastpipe':
                                shell_lastpipe = True
                            si += 1
                    elif sw.startswith('--'):
                        if sw == '--allexport':
                            shell_allexport = True
                        continue
                    else:
                        if runs_c:
                            code = sw
                        else:
                            saw_script = True
                        break
                if code is None and runs_c and si < len(rest):
                    code = rest[si].value
                if code is not None:
                    nested.append(code)
                    if info.get('via_xargs') and '$1' in code and 'git' in code:
                        guessed = code.replace('"$1"', 'commit').replace('$1', 'commit')
                        if is_risky_folded_git_command(guessed):
                            note_unsupported('dynamic git subcommand')
                if any(a[0] == 'BASHOPTS' and 'lastpipe' in str(a[1]) for a in info['assigns']):
                    shell_lastpipe = True
                if code is None and not saw_script and pending_exec_stdin:
                    nested.append(pending_exec_stdin)
                    pending_exec_stdin = ''
                shell_startup_untrusted = bool(
                    env_flags.get('exported_shell_env')
                    or any(a[0] in ('BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS') for a in info['assigns'])
                )
                for r_op, _, r_tok in redirects:
                    if r_op == '<<<':
                        saw_shell_hs = True
                        if result.git_ops:
                            note_unsupported('git with here-string fed to shell')
                        nested.append(r_tok.value)
            elif cmd_name == 'find':
                spec = find_spec(words, hidx)
                if spec:
                    child_find_roots = tuple(spec.roots) if spec.roots else (Token('.'),)
                    data_heads = {'echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'cat', 'ls'}
                    ifs_chars = env_flags.get('ifs_chars', '')
                    for clause in spec.clauses:
                        nested.append(' '.join(t.value for t in clause))
                        if not clause:
                            continue
                        chead = clause[0]
                        cbase = posixpath.basename(chead.value)
                        if chead.value == '{}' or (getattr(chead, 'dynamic', False) and cbase not in data_heads):
                            note_unsupported('find -exec with git')
                        elif cbase in SHELLS or cbase == 'eval':
                            for cw in clause[1:]:
                                if any(is_risky_folded_git_command(ev) for ev in _expand_word_values(cw, var_values, namerefs, ifs_chars)):
                                    note_unsupported('find -exec with git')
                                    break
            elif cmd_name == 'ssh':
                _ssh_opts, target_idx, ssh_err = parse_ssh_options(rest)
                if not ssh_err and target_idx + 1 < len(rest):
                    remote_code = ' '.join(t.value for t in rest[target_idx + 1:])
                    if remote_code.strip():
                        walk_text(remote_code, '', 'unresolved', depth + 1, via_ssh=True)
            elif cmd_name == 'flock':
                fc = command_code('flock', rest)['strings']
                if fc:
                    nested.extend(fc)
                else:
                    gp = next((idx_w for idx_w, wt in enumerate(rest) if posixpath.basename(wt.value) == 'git'), None)
                    if gp is not None:
                        nested.append(' '.join(shlex.quote(w.value) for w in rest[gp:]))
                    else:
                        lock_idx = 0
                        while lock_idx < len(rest) and rest[lock_idx].value.startswith('-'):
                            lock_option = rest[lock_idx].value
                            lock_idx += 2 if lock_option in FLOCK_VALUE_OPTIONS else 1
                        command_idx = lock_idx + 1
                        if command_idx < len(rest):
                            nested.append(' '.join(shlex.quote(w.value) for w in rest[command_idx:]))
            elif cmd_name == 'watch':
                wc = command_code('watch', rest)['shell_code']
                if wc:
                    nested.append(wc)
                if any(w.value.startswith('--unknown') for w in rest):
                    note_unsupported('wrapper with unmodelled options before git')
                elif rest and any(getattr(w, '_quoted', False) and 'git' in w.value and any(v in w.value for v in GATED_GIT_VERBS) for w in rest):
                    note_unsupported('unmodelled wrapper before git')
            elif cmd_name in GETOPT_VALUE_LETTERS:
                nested.extend(command_code(cmd_name, rest)['strings'])
                if any(w.value.startswith('--unknown') for w in rest) and any('git' in w.value for w in rest):
                    note_unsupported('wrapper with unmodelled options before git')
            elif cmd_name in ('awk', 'gawk', 'mawk', 'sed'):
                git_at = next((i for i, w in enumerate(rest) if posixpath.basename(w.value) == 'git'), None)
                if git_at is not None:
                    inv, dyn_sub, trans_flag, _lit = _parse_git_invocation(
                        rest[git_at:], '', 'unresolved', info['assigns'],
                        var_values=var_values, case_vars=case_vars, env_flags=env_flags,
                        namerefs=namerefs, positionals=taint_pos,
                    )
                    if inv.sub in GATED_GIT_VERBS or not inv.sub or inv.no_verify > 0 or dyn_sub or trans_flag:
                        note_unsupported('unmodelled wrapper before git')
            elif cmd_name == 'sg':
                sc = command_code('sg', rest)['shell_code']
                if sc:
                    nested.append(sc)

            child_ifs = bool(env_flags.get('custom_ifs')) if (cmd_name == 'eval' or cmd_name in SHELLS) else False
            child_allexp = bool(
                shell_allexport
                or (
                    (cmd_name == 'eval' or cmd_name in SHELLS)
                    and (
                        env_flags.get('child_allexport')
                        or any(a[0] in ('SHELLOPTS', 'BASHOPTS') and 'allexport' in a[1] for a in info['assigns'])
                    )
                )
            )
            su_login, su_modelled = False, False
            if cmd_name == 'su':
                su_login, su_unknown = _su_shape(rest)
                su_modelled = not su_unknown
            shell_relocated = bool(relocated_here and cmd_name in SHELLS)
            sub_state = 'unresolved' if (
                cmd_name in ('flock', 'watch', 'sg')
                or (cmd_name in GETOPT_VALUE_LETTERS and not (cmd_name == 'su' and su_modelled and not su_login))
                or (cmd_name in SHELLS and (shell_startup_untrusted or shell_relocated))
            ) else seg_state
            before_ops = len(result.git_ops)
            xargs_pos = None
            if info.get('via_xargs') and in_rhs_pipe and idx_seg > 0:
                prev_words, _prev_re = _extract_words_and_redirects(raw_segments[idx_seg - 1][0])
                while prev_words and prev_words[0].value in ('{', 'do', 'then', 'else', 'elif'):
                    prev_words = prev_words[1:]
                if prev_words:
                    producer = posixpath.basename(prev_words[0].value)
                    if producer == 'echo':
                        xargs_pos = [w.value for w in prev_words[1:]]
                    elif producer == 'printf' and len(prev_words) >= 2:
                        xargs_pos = [w.value for w in prev_words[2:]]
            for sub_code in nested:
                key = ('code', sub_code, seg_cwd, sub_state, via_ssh, child_ifs, child_allexp, tuple(xargs_pos or ()), tuple(t.value for t in child_find_roots))
                if key not in seen_texts:
                    seen_texts.add(key)
                    walk_text(
                        sub_code,
                        '' if sub_state == 'unresolved' else seg_cwd,
                        sub_state,
                        depth + 1,
                        via_ssh=via_ssh,
                        force_custom_ifs=child_ifs,
                        inherit_allexport=child_allexp,
                        inherit_lastpipe=shell_lastpipe,
                        inherit_ifs=env_flags.get('ifs_chars', '') if child_ifs else '',
                        initial_positionals=xargs_pos,
                        inherited_functions=(
                            active_functions if eval_in_current_process else ChainMap({}, active_functions)
                        ) if cmd_name == 'eval' else None,
                        find_roots=child_find_roots,
                    )
            if cmd_name == 'find':
                if any(op.sub in GATED_GIT_VERBS or not op.sub or op.no_verify > 0 for op in result.git_ops[before_ops:]):
                    note_unsupported('find -exec with git')
            elif cmd_name in ('flock', 'watch', 'sg') or (cmd_name in GETOPT_VALUE_LETTERS and not (cmd_name == 'su' and su_modelled)):
                if any(op.sub in GATED_GIT_VERBS or not op.sub or op.no_verify > 0 for op in result.git_ops[before_ops:]):
                    note_unsupported('unmodelled wrapper before git')

            if sep == ')' and case_depth == 0 and grp_stack and grp_stack[-1][0] == 'paren':
                _, g_start, g_pid, from_rhs, s_cwd, s_state, _, _ = grp_stack.pop()
                last_group_has_shell = any(s.is_shell_script or s.cmd_name in ('source', '.', 'eval') for s in result.segments[g_start:])
                w_cwd, w_state = s_cwd, s_state
                next_sep = raw_segments[idx_seg + 1][1] if idx_seg + 1 < len(raw_segments) else ''
                if from_rhs:
                    pipe_id = g_pid
                    unify_segments_from(g_start, g_pid)
                elif next_sep in PIPE_SEPARATORS:
                    unify_segments_from(g_start, pipe_id)
                if next_sep not in PIPE_SEPARATORS:
                    pipe_seq += 1
                    pipe_id = pipe_seq
                continue
            if sep not in PIPE_SEPARATORS:
                if not (grp_stack and grp_stack[-1][3]):
                    pipe_seq += 1
                    pipe_id = pipe_seq

        saw_arith = bool(env_flags.get('saw_arith'))
        if not saw_arith:
            for idx_tok, tok in enumerate(tokens):
                if tok.operator and tok.value == '(' and idx_tok + 1 < len(tokens) and tokens[idx_tok + 1].operator and tokens[idx_tok + 1].value == '(':
                    saw_arith = True
                    break
        if saw_arith:
            before_arith = len(result.git_ops)
            for arith_text in env_flags.get('arith_texts', []):
                walk_text(arith_text, '', 'unresolved', depth + 1, via_ssh=via_ssh)
            if len(result.git_ops) > before_arith:
                note_unsupported('git with arithmetic subscript')

    walk_text(command, cur_cwd, cur_state, 0)

    from credential_code import _substitutions
    heredoc_pos = list(getattr(result, 'shell_positionals', []) or [])
    for body_text, quoted_delim, seg_text, is_exec in collected_heredocs:
        if is_exec and body_text.strip():
            result.executable_texts.append(body_text)
            before_reason = result.unsupported
            walk_text(body_text, cur_cwd, cur_state, 1, initial_positionals=heredoc_pos)
            _name_runner_heredoc(result, before_reason, seg_text)
        elif not quoted_delim:
            for sub in _substitutions(body_text):
                if sub.strip():
                    result.executable_texts.append(sub)
                    walk_text(sub, cur_cwd, cur_state, 1, initial_positionals=heredoc_pos)

    for segs in list(result.pipeline_commands.values()):
        if len(segs) < 2:
            continue
        def _sink_reads_stdin(s):
            if s.cmd_name == 'eval' or s.function_reads_stdin:
                return True
            if s.cmd_name in ('source', '.'):
                return _command_reads_shell_stdin(s.words[s.head_index:])
            if s.cmd_name not in SHELLS:
                return False
            # `bash -c 'echo hi'` or `bash script.sh` ignores stdin unless `-s` / `/dev/stdin` is given
            s_rest = s.words[s.head_index + 1:]
            sc = command_code('bash', s_rest)['shell_code']
            if sc is not None:
                return any(w.value in ('-s', '/dev/stdin', '/dev/fd/0') for w in s_rest)
            non_opts = [w.value for w in s_rest if not w.value.startswith('-')]
            return not non_opts or any(v in ('/dev/stdin', '/dev/fd/0', '-') for v in non_opts)
        def _cat_drains_stdin(seg_item):
            if seg_item.in_pipeline:
                return False
            if seg_item.cmd_name == 'tee':
                return not seg_item.tee_to_procsub and not any(
                    getattr(w, 'substitution', '') or w.value in ('$', '$()') for w in seg_item.words
                )
            if seg_item.cmd_name != 'cat':
                return False
            cat_rest = seg_item.words[seg_item.head_index + 1:]
            operands = [w.value for w in cat_rest if w.value == '-' or not w.value.startswith('-')]
            return not operands or '-' in operands
        for p_idx, producer in enumerate(segs[:-1]):
            receives_stdin = False
            for s_idx in range(p_idx + 1, len(segs)):
                candidate = segs[s_idx]
                inside_input_group = (
                    candidate.stdin_group_start >= 0
                    and producer.stream_index < candidate.stdin_group_start
                )
                if inside_input_group and candidate.reads_inner_pipe:
                    continue
                if (
                    candidate.cmd_name in DATA_PRODUCERS and candidate.in_pipeline
                    and not inside_input_group
                ):
                    break
                if _sink_reads_stdin(candidate):
                    receives_stdin = True
                    break
                if _cat_drains_stdin(candidate):
                    break
            if not receives_stdin:
                continue
            p_rest = producer.words[producer.head_index + 1:]
            if producer.cmd_name == 'printf':
                args = [w.value for w in p_rest if not w.value.startswith('-')]
                text_out = ' '.join(args[1:]) if len(args) > 1 else ''
            elif producer.cmd_name in DATA_PRODUCERS:
                text_out = ' '.join(w.value for w in p_rest if not w.value.startswith('-'))
            else:
                if producer.in_pipeline:
                    note_unsupported('git fed to a shell')
                continue
            if text_out.strip() and is_risky_folded_git_command(text_out):
                note_unsupported('git fed to a shell')
            if text_out.strip():
                walk_text(text_out, '', 'unresolved', 1, inherit_pipe_id=producer.pipeline_id)

    return result


def parse_protected_branches(raw_value):
    """Parse CLAUDE_PLUGIN_OPTION_PROTECTED_BRANCHES (JSON array, CSV/whitespace string, or default)."""
    if raw_value is None:
        return list(DEFAULT_PROTECTED_BRANCHES), ' '.join(DEFAULT_PROTECTED_BRANCHES)
    raw = str(raw_value).strip()
    if raw == '[]':
        return [], ''
    if raw.startswith('['):
        try:
            loaded = json.loads(raw)
            if isinstance(loaded, list):
                pats = [str(x).strip() for x in loaded if str(x).strip()]
                return pats, ' '.join(pats)
        except ValueError:
            pass
    if not raw:
        return [], ''
    pats = [p for p in re.split(r'[,\s]+', raw) if p]
    return pats, ' '.join(pats)


def evaluate_git_gate(inspect_res, env, payload_obj):
    """Evaluate branch-safety policy, returning (exit_code, stdout_str, stderr_str)."""
    mode = str(env.get('DHPK_BRANCH_SAFETY', env.get('CLAUDE_PLUGIN_OPTION_BRANCH_SAFETY', 'warn'))).strip() or 'warn'
    warn_prefix = ''
    if mode not in BRANCH_SAFETY_MODES:
        warn_prefix = f"[branch-safety] branch_safety value '{mode}' is not warn, block, or off; using warn.\n"
        mode = 'warn'
    if mode == 'off':
        return 0, '', warn_prefix

    raw_protected = env.get('CLAUDE_PLUGIN_OPTION_PROTECTED_BRANCHES')
    protected_raw = ','.join(DEFAULT_PROTECTED_BRANCHES) if raw_protected is None else str(raw_protected)
    patterns, patterns_key = parse_protected_branches(raw_protected)

    # An unmodelled entrance (trap, alias, arithmetic) runs later. Report that
    # reason instead of a branch reminder for a command the entrance contained.
    if inspect_res.unsupported:
        ops = [GitInvocation(sub='commit', repo='', repo_state='unresolved', exempt=0)]
    else:
        ops = list(inspect_res.git_ops)

    gated = [op for op in ops if op.sub in GATED_GIT_VERBS and not op.exempt]
    if not gated:
        return 0, '', warn_prefix

    raw_sid = str(payload_obj.get('session_id') or '') if isinstance(payload_obj, dict) else ''
    session_id = re.sub(r'[^A-Za-z0-9_-]', '_', raw_sid) if raw_sid else ''
    tmpdir = env.get('TMPDIR') or '/tmp'
    state_file = os.path.join(tmpdir, f'dhpk-branch-safety-{session_id}.state') if session_id else ''
    seen_keys = set()
    if mode == 'warn' and state_file:
        try:
            with open(state_file, 'r', encoding='utf-8', errors='replace') as fh:
                seen_keys = {line.rstrip('\n') for line in fh}
        except OSError:
            seen_keys = set()

    detail = ''
    new_key = ''
    for op in gated:
        if op.repo_state == 'unresolved' or not op.repo:
            if not patterns and not inspect_res.unsupported:
                continue
            key = f'__unresolved__\t{patterns_key}'
            if mode == 'block' or not seen_keys or key not in seen_keys:
                reason = inspect_res.unsupported or 'target repository is not a literal path'
                detail = (
                    f'REMINDER: the command uses shell syntax the inspector does not model ({reason}), '
                    'so its git targets were not checked. Rewrite the command without that syntax.\n'
                    f'Protected list: {protected_raw}'
                )
                new_key = key
                break
            continue

        if not patterns:
            continue
        try:
            top = subprocess.run(
                ['git', '-C', op.repo, 'rev-parse', '--show-toplevel'],
                capture_output=True, text=True, timeout=3, check=False,
            )
            if top.returncode != 0 or not top.stdout.strip():
                continue
            repo_top = top.stdout.strip()
            br = subprocess.run(
                ['git', '-C', repo_top, 'branch', '--show-current'],
                capture_output=True, text=True, timeout=3, check=False,
            )
            if br.returncode != 0 or not br.stdout.strip():
                continue
            branch = br.stdout.strip()
        except (OSError, subprocess.SubprocessError):
            continue

        if not any(fnmatch.fnmatchcase(branch, pat) for pat in patterns):
            continue

        key = f'{branch}\t{patterns_key}'
        if mode == 'warn' and state_file and key in seen_keys:
            continue
        new_key = key
        detail = (
            f"REMINDER: {op.sub} on protected branch '{branch}'.\n"
            f'Protected list: {protected_raw}\n'
            'Suggested: create a feature branch first (`git checkout -b feat/...`)\n'
            'Override: DHPK_BRANCH_SAFETY=off (one-off) or set userConfig.protected_branches'
        )
        break

    if not detail:
        return 0, '', warn_prefix

    if mode == 'block':
        indented = '\n'.join('   ' + line for line in f'✗  BLOCKED [branch-safety]: {detail}'.splitlines())
        msg = (
            '\n-----------------------------------------------------------\n'
            f'{indented}\n'
            '-----------------------------------------------------------\n'
        )
        return 2, '', warn_prefix + msg

    if state_file and new_key:
        try:
            os.makedirs(os.path.dirname(state_file), exist_ok=True)
            with open(state_file, 'a', encoding='utf-8') as fh:
                fh.write(new_key + '\n')
        except OSError:
            pass

    warn_msg = f'[branch-safety] {detail}\n'
    out = json.dumps({'systemMessage': warn_msg}) + '\n'
    return 0, out, warn_prefix


def extract_commit_roots(inspect_res, marker, cwd):
    """Return commit roots plus whether any unsuppressed target could not be resolved."""
    roots = []
    seen = set()
    unresolved = False
    for op in inspect_res.git_ops:
        if op.sub != 'commit' or op.exempt:
            continue
        if marker and any(marker in msg for msg in op.commit_messages):
            print(f'[commit-hook] {marker} skip marker found in command; bypassing', file=sys.stderr)
            continue
        if op.repo_state not in ('cwd', 'literal'):
            unresolved = True
            print('[commit-hook] blocked: target repository is not a literal path; not checking the session checkout', file=sys.stderr)
            continue
        repo = op.repo or cwd
        try:
            top = subprocess.run(
                ['git', '-C', repo, 'rev-parse', '--show-toplevel'],
                capture_output=True, text=True, timeout=3, check=False,
            )
        except (OSError, subprocess.SubprocessError):
            unresolved = True
            print('[commit-hook] blocked: target repository is not a work tree now; run the commit as its own command', file=sys.stderr)
            continue
        root = top.stdout.rstrip('\n')
        if top.returncode != 0 or not root:
            unresolved = True
            print('[commit-hook] blocked: target repository is not a work tree now; run the commit as its own command', file=sys.stderr)
            continue
        if root not in seen:
            seen.add(root)
            roots.append(root)
    return roots, unresolved


def commit_is_plain(command, inspect_res):
    """True only when `command` is one literal `git [-C <dir>]... commit` with allowlisted options.

    Such a commit records the default index as it is when the command starts.
    Every other form returns False: a second command, an operator, an expansion,
    a prefix assignment, a wrapper, a pathspec, or an option outside the allowlist.
    """
    ops = inspect_res.git_ops
    if inspect_res.unsupported or inspect_res.dynamic_no_verify or inspect_res.redirects or inspect_res.unmodelled_wrappers:
        return False
    if len(inspect_res.segments) != 1 or len(ops) != 1:
        return False
    op = ops[0]
    if op.sub != 'commit' or op.exempt or op.repo_state not in ('cwd', 'literal'):
        return False
    try:
        lexed = lex(command.strip())
    except (ValueError, RecursionError):
        return False
    if lexed.bodies or lexed.executed_bodies:
        return False
    for tok in lexed.tokens:
        if tok.operator or tok.dynamic or tok.substitution or tok.glob or tok.bare or tok.parts or tok.unresolved or tok.descriptor:
            return False
    values = [tok.value for tok in lexed.tokens]
    if not values or values[0] != 'git':
        return False
    i = 1
    while i + 1 < len(values) and values[i] == '-C' and not values[i + 1].startswith('~'):
        i += 2
    if i >= len(values) or values[i] != 'commit':
        return False
    i += 1
    while i < len(values):
        word = values[i]
        if word in PLAIN_COMMIT_FLAGS or word.startswith(PLAIN_COMMIT_VALUE_PREFIXES):
            i += 1
        elif word in PLAIN_COMMIT_VALUE_FLAGS and i + 1 < len(values):
            i += 2
        else:
            return False
    return True
