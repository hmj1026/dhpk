"""Text-only worktree write policy for Claude Code Edit/Write-only roles.

ADR 0037 limits this check to write targets represented in the Bash command
text. Interpreter bodies and writes constructed at runtime are out of scope.
"""

import os
import re


def _load_writer_roles():
    try:
        roles_path = os.path.join(os.path.dirname(__file__), 'writer-roles.txt')
        with open(roles_path, encoding='utf-8', newline='') as roles_file:
            roles = set()
            for line in roles_file:
                role = line.rstrip('\n').rstrip('\r').strip()
                if role and not role.startswith('#'):
                    roles.add(role)
            return frozenset(roles)
    except OSError:
        return frozenset()


EDIT_TOOL_ONLY_ROLES = _load_writer_roles()

OUTPUT_REDIRECTS = frozenset(('>', '>>', '>|', '&>', '&>>', '>&', '<>'))
TARGET_DIR_OPTIONS = ('--target-directory', '-t')
BACKUP_VALUE_OPTIONS = ('-S', '--suffix')
INSTALL_VALUE_OPTIONS = (
    '-m', '--mode', '-o', '--owner', '-g', '--group',
    '-S', '--suffix', '--strip-program',
)
SHELL_NAMES = frozenset((
    'sh', 'bash', 'dash', 'zsh', 'ksh', 'ash', 'mksh', 'rbash', 'yash', 'posh', 'fish',
))

_SED_CLUSTER_FLAGS = frozenset('nrEuszabcg')
_PERL_BOOL_FLAGS = frozenset('acghnpstTuUvwWX')
_PERL_VALUE_FLAGS = frozenset('IMmF')
_PERL_ATTACHED_ONLY_FLAGS = frozenset('CdDfVx')

_CHMOD_MODE_RE = re.compile(r'^-[rwxXstugo]+(?:,[ugoa]*[+-=][rwxXstugo]*)*$')
_CHMOD_OCTAL_CLUSTER_RE = re.compile(r'^(-[RcfvHLP]+)?[0-7]{3,4}$')

_FIND_EXEC_ACTIONS = frozenset(('-exec', '-execdir', '-ok', '-okdir'))
_FIND_WRITE_FILE_ACTIONS = frozenset(('-fprint', '-fprint0', '-fls', '-fprintf'))
_FIND_VALUE_TESTS = frozenset((
    '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename',
    '-regex', '-iregex', '-type', '-xtype', '-maxdepth', '-mindepth',
    '-newer', '-anewer', '-cnewer', '-perm', '-size', '-user', '-group',
    '-uid', '-gid', '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin',
    '-links', '-inum', '-samefile', '-fstype', '-regextype', '-used',
    '-context', '-lname', '-ilname', '-printf', '-files0-from',
))


def _value(word):
    return getattr(word, 'value', word if isinstance(word, str) else '')


def _expanded_value(word, env, cwd):
    """Resolve literal words and plain environment-variable expansions only."""
    if isinstance(word, str):
        return word
    if getattr(word, 'substitution', ''):
        return None
    if not getattr(word, 'dynamic', False):
        return getattr(word, 'value', None)

    parts = getattr(word, 'parts', None)
    if not parts:
        return None
    resolved = []
    for part in parts:
        if isinstance(part, tuple) and part and isinstance(part[0], str):
            resolved.append(part[0])
            continue
        name = getattr(part, 'name', None)
        if name is None or getattr(part, 'op', ''):
            return None
        if name == 'PWD':
            resolved.append(cwd)
        else:
            resolved.append(env.get(name, ''))
    value = ''.join(resolved)
    return value if '\x00' not in value else None


def _target_spec_value(spec, env, cwd):
    if isinstance(spec, tuple):
        if len(spec) == 2 and spec[0] == '__BASENAME__':
            value = _expanded_value(spec[1], env, cwd)
            if not value:
                return None
            trimmed = value.rstrip('/')
            if not trimmed:
                return None
            return os.path.basename(trimmed)
        word, prefix = spec
        value = _expanded_value(word, env, cwd)
        if value is None or not value.startswith(prefix):
            return None
        return value[len(prefix):]
    return _expanded_value(spec, env, cwd)


def _short_value_chars(value_options):
    return {
        opt[1]
        for opt in value_options
        if len(opt) == 2 and opt.startswith('-') and opt[1] != '-'
    }


def _consume_target_options(words, options, other_value_options=()):
    """Return target-directory option values and words left for operands."""
    targets = []
    skipped = set()
    other_shorts = _short_value_chars(other_value_options)
    short_targets = _short_value_chars(options)
    long_targets = tuple(opt for opt in options if opt.startswith('--'))
    skip_next = False
    after_options = False

    for index, word in enumerate(words):
        if index in skipped:
            continue
        value = _value(word)
        if skip_next:
            skip_next = False
            continue
        if after_options:
            continue
        if value == '--':
            after_options = True
            continue
        if value in other_value_options:
            skip_next = True
            continue
        if value.startswith('--'):
            for option in long_targets:
                if value == option and index + 1 < len(words):
                    targets.append(words[index + 1])
                    skipped.update((index, index + 1))
                    break
                if value.startswith(option + '='):
                    targets.append((word, option + '='))
                    skipped.add(index)
                    break
            continue
        if value.startswith('-') and value != '-':
            cluster = value[1:]
            for idx, ch in enumerate(cluster):
                rest = cluster[idx + 1:]
                if ch in short_targets:
                    if rest:
                        targets.append((word, value[:idx + 2]))
                        skipped.add(index)
                    elif index + 1 < len(words):
                        targets.append(words[index + 1])
                        skipped.update((index, index + 1))
                    break
                if ch in other_shorts:
                    if not rest:
                        skip_next = True
                    break
    return targets, [word for index, word in enumerate(words) if index not in skipped]


def _positionals(words, value_options=()):
    """Drop visible options and their values, keeping possible file operands."""
    result = []
    short_values = _short_value_chars(value_options)
    skip_next = False
    after_options = False
    for word in words:
        value = _value(word)
        if skip_next:
            skip_next = False
            continue
        if not after_options and value == '--':
            after_options = True
            continue
        if not after_options and value in value_options:
            skip_next = True
            continue
        if not after_options and value.startswith('--'):
            continue
        if not after_options and value.startswith('-') and value != '-':
            cluster = value[1:]
            for idx, ch in enumerate(cluster):
                if ch in short_values:
                    if idx == len(cluster) - 1:
                        skip_next = True
                    break
            continue
        result.append(word)
    return result


def _sed_targets(words):
    in_place = False
    expression_option = False
    operands = []
    skip_next = False
    after_options = False
    after_bare_i = False
    bsd_suffix_idx = None

    for word in words:
        value = _value(word)
        if skip_next:
            skip_next = False
            continue
        if after_bare_i:
            after_bare_i = False
            if value == '':
                continue
            if not after_options and value == '--':
                after_options = True
                continue
            if not after_options and not value.startswith('-'):
                bsd_suffix_idx = len(operands)
                operands.append(word)
                continue
        if not after_options and value == '--':
            after_options = True
            continue
        if not after_options and value.startswith('--'):
            if value in ('--expression', '--file'):
                expression_option = True
                skip_next = True
            elif value.startswith(('--expression=', '--file=')):
                expression_option = True
            elif value == '--in-place' or value.startswith('--in-place='):
                in_place = True
            elif value == '--line-length':
                skip_next = True
            continue
        if not after_options and value.startswith('-') and value != '-':
            cluster = value[1:]
            idx = 0
            while idx < len(cluster):
                ch = cluster[idx]
                rest = cluster[idx + 1:]
                if ch in ('e', 'f'):
                    expression_option = True
                    if not rest:
                        skip_next = True
                    break
                if ch == 'i':
                    in_place = True
                    if not rest:
                        after_bare_i = True
                    break
                if ch in _SED_CLUSTER_FLAGS:
                    idx += 1
                    continue
                break
            continue
        operands.append(word)

    if not in_place:
        return []
    if expression_option:
        return operands
    # BSD/macOS sed -i .bak 's/a/b/' file: leading dot-suffix before program and file.
    if bsd_suffix_idx == 0 and len(operands) >= 3:
        first_val = _value(operands[0])
        if first_val.startswith('.') and first_val not in ('.', '..') and '/' not in first_val:
            return operands[2:]
    # Without -e/-f the first positional operand is the sed program, not a file.
    return operands[1:]


def _perl_targets(words):
    in_place = False
    has_inline_program = False
    operands = []
    skip_next = False
    after_options = False

    for word in words:
        value = _value(word)
        if skip_next:
            skip_next = False
            continue
        if not after_options and value == '--':
            after_options = True
            continue
        if not after_options and value.startswith('--'):
            continue
        if not after_options and value.startswith('-') and value != '-':
            cluster = value[1:]
            idx = 0
            while idx < len(cluster):
                ch = cluster[idx]
                rest = cluster[idx + 1:]
                if ch in ('e', 'E'):
                    has_inline_program = True
                    if not rest:
                        skip_next = True
                    break
                if ch == 'i':
                    in_place = True
                    if len(rest) >= 2 and rest[0] in ('e', 'E') and not rest[1:].isalnum():
                        has_inline_program = True
                    break
                if ch in _PERL_VALUE_FLAGS:
                    if not rest:
                        skip_next = True
                    break
                if ch in _PERL_ATTACHED_ONLY_FLAGS:
                    break
                if ch in ('0', 'l'):
                    idx += 1
                    while idx < len(cluster) and cluster[idx] in '01234567':
                        idx += 1
                    continue
                if ch in _PERL_BOOL_FLAGS:
                    idx += 1
                    continue
                break
            continue
        # Perl stops switch processing at the first non-switch operand.
        after_options = True
        operands.append(word)

    if not in_place:
        return []
    # Without -e/-E the first operand is the Perl script. Remaining operands
    # are still visible input targets for -i; the script body stays out of scope.
    return operands if has_inline_program else operands[1:]


def _chmod_targets(words):
    after_options = False
    for word in words:
        val = _value(word)
        if not after_options and val == '--':
            after_options = True
            continue
        if not after_options and (val == '--reference' or val.startswith('--reference=')):
            return _positionals(words, ('--reference',))

    targets = []
    saw_mode = False
    after_options = False
    for word in words:
        val = _value(word)
        if saw_mode:
            if not after_options and val == '--':
                after_options = True
                continue
            if not after_options and val.startswith('-') and val != '-':
                continue
            targets.append(word)
            continue
        if not after_options and val == '--':
            after_options = True
            continue
        if after_options:
            saw_mode = True
            continue
        if val.startswith('--'):
            continue
        if (
            not val.startswith('-')
            or _CHMOD_MODE_RE.match(val)
            or _CHMOD_OCTAL_CLUSTER_RE.match(val)
        ):
            saw_mode = True
            continue
    return targets


def _find_targets(words):
    roots = []
    targets = []
    has_delete = False
    i = 0
    n = len(words)
    while i < n and (_value(words[i]) in ('-H', '-L', '-P', '-D') or _value(words[i]).startswith('-O')):
        i += 2 if _value(words[i]) == '-D' else 1
    while i < n and not _value(words[i]).startswith('-') and _value(words[i]) not in ('(', '!', ','):
        roots.append(words[i])
        i += 1
    while i < n:
        val = _value(words[i])
        if val in _FIND_EXEC_ACTIONS:
            end = i + 1
            while end < n and not (
                _value(words[end]) == ';'
                or (_value(words[end]) == '+' and _value(words[end - 1]) == '{}')
            ):
                end += 1
            i = end + 1
            continue
        if val == '-delete':
            has_delete = True
            i += 1
            continue
        if val in _FIND_WRITE_FILE_ACTIONS:
            if i + 1 < n:
                targets.append(words[i + 1])
            i += 3 if val == '-fprintf' else 2
            continue
        if val in _FIND_VALUE_TESTS:
            i += 2
            continue
        i += 1
    if has_delete:
        targets.extend(roots if roots else ['.'])
    return targets


def _has_install_directory_flag(words):
    skip_next = False
    short_values = _short_value_chars(INSTALL_VALUE_OPTIONS + ('-t',))
    for word in words:
        val = _value(word)
        if skip_next:
            skip_next = False
            continue
        if val == '--':
            break
        if val in INSTALL_VALUE_OPTIONS or val in TARGET_DIR_OPTIONS:
            skip_next = True
            continue
        if val == '--directory':
            return True
        if val.startswith('-') and not val.startswith('--') and val != '-':
            for idx, ch in enumerate(val[1:]):
                if ch == 'd':
                    return True
                if ch in short_values:
                    if idx == len(val) - 2:
                        skip_next = True
                    break
    return False


def _command_targets_for(command, words):
    if command == 'sed':
        return _sed_targets(words)
    if command == 'perl':
        return _perl_targets(words)
    if command == 'find':
        return _find_targets(words)
    if command in ('rm', 'rmdir', 'unlink'):
        return _positionals(words)
    if command == 'tee':
        return _positionals(words)
    if command == 'mv':
        target_dirs, remaining = _consume_target_options(words, TARGET_DIR_OPTIONS, BACKUP_VALUE_OPTIONS)
        operands = _positionals(remaining, BACKUP_VALUE_OPTIONS)
        return target_dirs + operands
    if command == 'cp':
        target_dirs, remaining = _consume_target_options(words, TARGET_DIR_OPTIONS, BACKUP_VALUE_OPTIONS)
        if target_dirs:
            return target_dirs
        operands = _positionals(remaining, BACKUP_VALUE_OPTIONS)
        return operands[-1:] if len(operands) >= 2 else []
    if command == 'ln':
        target_dirs, remaining = _consume_target_options(words, TARGET_DIR_OPTIONS, BACKUP_VALUE_OPTIONS)
        if target_dirs:
            return target_dirs
        operands = _positionals(remaining, BACKUP_VALUE_OPTIONS)
        if len(operands) >= 2:
            return operands[-1:]
        if len(operands) == 1:
            return [('__BASENAME__', operands[0])]
        return []
    if command == 'install':
        target_dirs, remaining = _consume_target_options(words, TARGET_DIR_OPTIONS, INSTALL_VALUE_OPTIONS)
        if target_dirs:
            return target_dirs
        operands = _positionals(remaining, INSTALL_VALUE_OPTIONS)
        if _has_install_directory_flag(words):
            return operands
        return operands[-1:] if len(operands) >= 2 else []
    if command == 'touch':
        return _positionals(words, ('-d', '--date', '-t', '--time', '-r', '--reference'))
    if command == 'truncate':
        return _positionals(words, ('-s', '--size', '-r', '--reference'))
    if command in ('mkdir', 'mkfifo', 'mknod'):
        operands = _positionals(words, ('-m', '--mode', '--context'))
        return operands[:1] if command == 'mknod' else operands
    if command == 'chmod':
        return _chmod_targets(words)
    if command in ('chown', 'chgrp', 'chflags'):
        value_options = ('--reference', '--from')
        references_target = any(
            _value(word) == '--reference' or _value(word).startswith('--reference=')
            for word in words
        )
        operands = _positionals(words, value_options)
        return operands if references_target else operands[1:]
    if command == 'dd':
        return [(word, 'of=') for word in words if _value(word).startswith('of=')]
    return []


def _extract_shell_c_code(words):
    runs_c = False
    i = 0
    while i < len(words):
        w = _value(words[i])
        i += 1
        if w in ('--', '-'):
            break
        if w in ('--rcfile', '--init-file'):
            i += 1
            continue
        if len(w) > 1 and w[0] in '-+' and not w.startswith('--'):
            if 'c' in w:
                runs_c = True
            if w[-1] in ('o', 'O'):
                i += 1
            continue
        if w.startswith('--'):
            continue
        return w if runs_c else ''
    if runs_c and i < len(words):
        return _value(words[i])
    return ''


def _expand_segment_targets(segment, env, base_cwd):
    command = segment.cmd_name.rsplit('/', 1)[-1]
    words = list(segment.words[segment.head_index + 1:])
    xargs_replace = getattr(segment, 'xargs_replace', '') or ''
    xargs_operands = getattr(segment, 'xargs_operands', ()) or ()
    find_roots = getattr(segment, 'find_roots', ()) or ()

    if getattr(segment, 'via_xargs', False) and not xargs_replace and xargs_operands:
        words.extend(xargs_operands)

    raw_targets = _command_targets_for(command, words)
    expanded = []
    for spec in raw_targets:
        val = _target_spec_value(spec, env, base_cwd)
        if find_roots and val is not None and '{}' in val:
            for root in find_roots:
                root_val = _expanded_value(root, env, base_cwd)
                if root_val is not None:
                    expanded.append(val.replace('{}', root_val))
                else:
                    expanded.append(root)
            continue
        if xargs_replace and xargs_operands and val is not None and xargs_replace in val:
            for operand in xargs_operands:
                op_val = _expanded_value(operand, env, base_cwd)
                if op_val is not None:
                    expanded.append(val.replace(xargs_replace, op_val))
                else:
                    expanded.append(operand)
            continue
        expanded.append(spec)
    return expanded


def _is_file_descriptor_redirect(operator, target):
    if operator != '>&':
        return False
    return target == '-' or target.isdigit()


def _nearest_worktree_root(target):
    current = target
    while True:
        marker = os.path.join(current, '.git')
        if os.path.isdir(marker) or os.path.isfile(marker):
            return current
        parent = os.path.dirname(current)
        if parent == current:
            return None
        current = parent


def _resolve_base_cwd(cwd, session_cwd):
    if cwd and os.path.isabs(cwd):
        return cwd
    if session_cwd and os.path.isabs(session_cwd):
        return session_cwd
    return ''


def _is_worktree_target(spec, cwd, cwd_state, env, session_cwd=''):
    base_cwd = _resolve_base_cwd(cwd, session_cwd)
    value = _target_spec_value(spec, env, base_cwd)
    if not value:
        return False
    if value == '~':
        value = env.get('HOME', '~')
    elif value.startswith('~/'):
        value = os.path.join(env.get('HOME', '~'), value[2:])
    elif value.startswith('~'):
        return False

    if os.path.isabs(value):
        raw_target = value
    else:
        if not base_cwd:
            return False
        raw_target = os.path.join(base_cwd, value)

    lexical_target = os.path.abspath(os.path.normpath(raw_target))
    real_target = os.path.realpath(raw_target)
    return (
        _nearest_worktree_root(lexical_target) is not None
        or _nearest_worktree_root(real_target) is not None
    )


def _check_redirect(operator, target_word, r_cwd, r_state, env, session_cwd):
    if operator not in OUTPUT_REDIRECTS:
        return False
    base_cwd = _resolve_base_cwd(r_cwd, session_cwd)
    target = _target_spec_value(target_word, env, base_cwd)
    if target is None or _is_file_descriptor_redirect(operator, target):
        return False
    return _is_worktree_target(target_word, r_cwd, r_state, env, session_cwd)


def worktree_write_error(inspect_res, agent_type, env, _depth=0):
    """Return a recovery diagnostic when an Edit/Write-only role names a repo write."""
    if not isinstance(agent_type, str) or agent_type not in EDIT_TOOL_ONLY_ROLES:
        return ''

    session_cwd = getattr(inspect_res, 'session_cwd', '') or ''
    recorded_redirects = getattr(inspect_res, 'redirects', None)
    if recorded_redirects:
        for redirect in recorded_redirects:
            if redirect.via_ssh or not redirect.writes_output:
                continue
            if _check_redirect(
                redirect.operator, redirect.target, redirect.cwd, redirect.cwd_state, env, session_cwd,
            ):
                return _diagnostic(agent_type)

    wrapper_segments = [
        segment
        for wrapper in (getattr(inspect_res, 'unmodelled_wrappers', ()) or ())
        for segment in wrapper.inner_segments
    ]
    wrapper_segment_ids = {id(segment) for segment in wrapper_segments}

    for segment in list(inspect_res.segments) + wrapper_segments:
        if getattr(segment, 'via_ssh', False):
            continue
        base_cwd = _resolve_base_cwd(segment.cwd, session_cwd)
        if id(segment) in wrapper_segment_ids and _depth < 3:
            cmd = segment.cmd_name.rsplit('/', 1)[-1]
            if cmd in SHELL_NAMES:
                code = _extract_shell_c_code(segment.words[segment.head_index + 1:])
                if code:
                    from command_git_gate import inspect_command
                    xrep = getattr(segment, 'xargs_replace', '') or ''
                    xops = getattr(segment, 'xargs_operands', ()) or ()
                    sub_cmds = []
                    if xrep and xrep in code and xops:
                        for op in xops:
                            op_val = _expanded_value(op, env, base_cwd)
                            if op_val is not None:
                                sub_cmds.append(code.replace(xrep, op_val))
                    else:
                        sub_cmds.append(code)
                    for sub_cmd in sub_cmds:
                        sub_res = inspect_command(sub_cmd, base_cwd)
                        err = worktree_write_error(sub_res, agent_type, env, _depth + 1)
                        if err:
                            return err
        for target_spec in _expand_segment_targets(segment, env, base_cwd):
            if _is_worktree_target(target_spec, segment.cwd, segment.cwd_state, env, session_cwd):
                return _diagnostic(agent_type)
    return ''


def _diagnostic(agent_type):
    return (
        f'[bash-guard] blocked: {agent_type} cannot write directly through Bash inside the worktree, '
        'including tracked, untracked, ignored, and newly created files. Use Edit/Write tools for '
        'source edits; authorized scratch writes must use a location outside the worktree. The '
        'coordinator runs repository-writing generators and formatters when authorized.'
    )
