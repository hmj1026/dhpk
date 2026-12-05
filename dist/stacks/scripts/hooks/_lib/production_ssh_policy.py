#!/usr/bin/env python3
"""Read-only command-text policy for configured production SSH destinations."""

import re

from command_git_gate import OUTPUT_REDIRECT_OPS, inspect_command, parse_ssh_options
from credential_shell import lex


GLOBAL_ENV = 'DHPK_GLOBAL_OPTION_PRODUCTION_SSH_HOSTS'
PROJECT_ENV = 'DHPK_PROJECT_OPTION_PRODUCTION_SSH_HOSTS'
CONFIG_ERROR_ENV = 'DHPK_PRODUCTION_SSH_CONFIG_ERROR'

_HOST_RE = re.compile(r'^(?:[A-Za-z0-9_][A-Za-z0-9_.:-]*|\[[0-9A-Fa-f:.]+\])$')
_SAFE_SSH_CONFIG_OPTIONS = frozenset((
    'addressfamily', 'batchmode', 'bindaddress', 'compression', 'connecttimeout',
    'connectionattempts', 'hostkeyalgorithms', 'identitiesonly', 'identityfile',
    'ipqos', 'loglevel', 'passwordauthentication', 'port',
    'preferredauthentications', 'pubkeyacceptedalgorithms', 'serveralivecountmax',
    'serveraliveinterval', 'stricthostkeychecking', 'user', 'userknownhostsfile',
    'globalknownhostsfile',
))
_DISALLOWED_SSH_OPTIONS = {
    'R': 'SSH remote port forwarding is not a read-only query',
    'F': 'SSH config file contents cannot be classified',
    'M': 'SSH ControlMaster multiplexing is not allowed when production SSH policy is enabled',
    'S': 'SSH ControlPath multiplexing is not allowed when production SSH policy is enabled',
    'O': 'SSH ControlMaster control commands are not allowed when production SSH policy is enabled',
    'L': 'SSH local port forwarding is not allowed when production SSH policy is enabled',
    'D': 'SSH dynamic port forwarding is not allowed when production SSH policy is enabled',
    'W': 'SSH stdio forwarding is not allowed when production SSH policy is enabled',
    'f': 'SSH background execution is not allowed when production SSH policy is enabled',
    'N': 'SSH sessions without a remote command are not allowed when production SSH policy is enabled',
    's': 'SSH subsystem invocation is not allowed when production SSH policy is enabled',
    'J': 'SSH ProxyJump is not allowed when production SSH policy is enabled',
}
_SERVICE_NAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.@+-]*$')
_READ_COMMANDS = frozenset((
    'awk', 'cat', 'df', 'echo', 'false', 'free', 'grep', 'egrep', 'fgrep',
    'head', 'journalctl', 'ls', 'printf', 'ps', 'pwd', 'rg', 'sed', 'service',
    'sort', 'ss', 'stat', 'systemctl', 'tail', 'test', 'true', 'uniq', 'uptime',
    'wc', 'zcat', 'zgrep', 'find', ':', '[',
))
_OUTPUT_REDIRECTS = OUTPUT_REDIRECT_OPS | frozenset(('<>',))
_MAX_REMOTE_DEPTH = 16

_AWK_REGEX_KEYWORDS = frozenset((
    'BEGIN', 'END', 'BEGINFILE', 'ENDFILE',
    'if', 'else', 'while', 'do', 'for', 'in', 'return',
    'print', 'printf', 'delete', 'exit', 'next', 'nextfile',
    'break', 'continue', 'case', 'default', 'switch',
    'function', 'func',
))
_AWK_COND_KEYWORDS = frozenset(('if', 'while', 'for'))
_AWK_FORBIDDEN_IDENTS = frozenset(('system', 'close', 'fflush'))


def _config_error():
    return (
        '[bash-guard] blocked: invalid production_ssh_hosts configuration; '
        'expected a JSON array of literal host names. Repair the configuration '
        'before using SSH.'
    )


def _readonly_error(detail):
    return (
        '[bash-guard] blocked: ' + detail + ' on a configured production SSH host; return query output to authorized '
        'local scratch with a local redirect, and use the consumer\'s approved '
        'operations workflow for production changes.'
    )


def _parse_host_list(raw):
    import json

    if raw is None:
        return []
    if not isinstance(raw, str):
        raise ValueError('host list must be text')
    if not raw.strip():
        raise ValueError('host list must be a JSON array')
    value = json.loads(raw)
    if not isinstance(value, list):
        raise ValueError('host list must be an array')
    hosts = []
    for host in value:
        if not isinstance(host, str) or not host or not _HOST_RE.fullmatch(host):
            raise ValueError('invalid host entry')
        hosts.append(_normalize_host(host))
    return hosts


def _normalize_host(host):
    normalized = host.lower()
    if normalized.endswith('.') and not normalized.endswith(']'):
        normalized = normalized[:-1]
    return normalized


def _configured_hosts(env):
    raws = []
    if GLOBAL_ENV in env:
        raws.append(env.get(GLOBAL_ENV))
    elif 'CLAUDE_PLUGIN_OPTION_PRODUCTION_SSH_HOSTS' in env:
        raws.append(env.get('CLAUDE_PLUGIN_OPTION_PRODUCTION_SSH_HOSTS'))
    if PROJECT_ENV in env:
        raws.append(env.get(PROJECT_ENV))
    malformed = env.get(CONFIG_ERROR_ENV) == '1'
    hosts = set()
    try:
        for raw in raws:
            hosts.update(_parse_host_list(raw))
    except (ValueError, TypeError, RecursionError):
        malformed = True
    return hosts, malformed


def _ssh_target_and_command(segment):
    words = segment.words[segment.head_index + 1:]
    options, index, opt_error = parse_ssh_options(words)
    if opt_error:
        return None, '', opt_error
    for option, option_value, _opt_tok, val_tok in options:
        disallowed = _DISALLOWED_SSH_OPTIONS.get(option)
        if disallowed:
            return None, '', disallowed
        if option == 'o':
            if val_tok is not None and (val_tok.dynamic or val_tok.unresolved or val_tok.substitution):
                return None, '', 'SSH option is unresolved'
            config_key, separator, _config_value = (option_value or '').partition('=')
            if not separator or config_key.lower() not in _SAFE_SSH_CONFIG_OPTIONS:
                return None, '', 'SSH option can override or execute an unclassified command'
    if index >= len(words):
        return None, '', 'SSH destination is missing'
    target_token = words[index]
    if target_token.dynamic or target_token.unresolved or target_token.substitution:
        return None, '', 'SSH destination is unresolved'
    target = target_token.value
    if target.count('@') > 1:
        return None, '', 'SSH destination is unparseable'
    if '@' in target:
        user, target = target.split('@', 1)
        if not user:
            return None, '', 'SSH destination is unparseable'
    if not target or not _HOST_RE.fullmatch(target):
        return None, '', 'SSH destination is unparseable'
    remote = ' '.join(token.value for token in words[index + 1:]).strip()
    return _normalize_host(target), remote, ''


def _args(segment):
    return segment.words[segment.head_index + 1:]


def _has_output_redirect(segment):
    return any(operator in _OUTPUT_REDIRECTS for operator, _fd, _target in segment.redirects)


def _remote_text_has_output_redirect(text, depth=0):
    """Fail-closed check for any output-redirect operator in remote command text or nested bodies."""
    if depth > _MAX_REMOTE_DEPTH:
        return True
    try:
        lexed = lex(text)
    except (ValueError, RecursionError):
        return True
    if any(token.operator and token.value in _OUTPUT_REDIRECTS for token in lexed.tokens):
        return True
    for body in (*lexed.bodies, *lexed.executed_bodies):
        if _remote_text_has_output_redirect(body, depth + 1):
            return True
    return False


def _is_dynamic_token(word):
    return bool(word.dynamic or word.substitution or word.unresolved)


def _systemctl_readonly(args):
    if any(_is_dynamic_token(word) for word in args):
        return False
    long_flags = frozenset((
        '--all', '--failed', '--full', '--no-pager', '--no-legend', '--plain',
        '--quiet', '--show-types', '--user', '--system', '--global',
        '--recursive', '--value', '--no-ask-password', '--marked',
    ))
    long_value_options = frozenset(('--type', '--state', '--property', '--lines', '--output'))
    short_flags = frozenset(('a', 'l', 'q'))
    short_value_options = frozenset(('t', 'p', 'n', 'o'))
    verbs = frozenset((
        'status', 'is-active', 'is-failed', 'is-enabled', 'list-units',
        'list-unit-files', 'show', 'cat',
    ))
    verb = None
    after_double_dash = False
    index = 0
    while index < len(args):
        value = args[index].value
        if after_double_dash:
            if verb is None:
                verb = value
            index += 1
            continue
        if value == '--':
            after_double_dash = True
            index += 1
            continue
        if value.startswith('--'):
            name, separator, option_value = value.partition('=')
            if name in long_value_options:
                if separator:
                    if not option_value:
                        return False
                    index += 1
                else:
                    if index + 1 >= len(args):
                        return False
                    index += 2
            elif name in long_flags and not separator:
                index += 1
            else:
                return False
            continue
        if value.startswith('-') and value != '-':
            cluster = value[1:]
            cursor = 0
            while cursor < len(cluster):
                option = cluster[cursor]
                if option in short_value_options:
                    if cursor + 1 == len(cluster):
                        if index + 1 >= len(args):
                            return False
                        index += 1
                    break
                if option not in short_flags:
                    return False
                cursor += 1
            index += 1
            continue
        if verb is None:
            verb = value
        index += 1
    return verb in verbs


def _journalctl_readonly(args):
    value_options = frozenset((
        '-D', '--directory', '-i', '--file', '--root', '-u', '--unit', '-n', '--lines',
        '-p', '--priority', '-t', '--identifier', '-o', '--output', '--output-fields',
        '-S', '--since', '-U', '--until', '-g', '--grep', '-M', '--machine',
        '-F', '--field', '--namespace', '--verify-key', '-c', '--cursor',
        '--after-cursor', '--exclude-identifier', '--facility',
    ))
    optional_boolean_options = frozenset(('--case-sensitive',))
    flags = frozenset((
        '--all', '-a', '--full', '-l', '--no-pager', '--no-hostname', '-W', '--utc',
        '--local', '--boot', '--system', '--user', '--quiet', '-q', '--dmesg', '-k',
        '--pager-end', '-e', '--follow', '-f', '--reverse', '-r', '--catalog', '-x',
        '--merge', '-m', '--fields', '-N', '--list-boots', '--list-catalog',
        '--list-invocations', '--list-machines', '--list-namespaces', '--disk-usage',
        '--header', '--show-cursor', '--verify', '--case-sensitive', '--no-full',
        '--help', '-h', '--version', '--no-tail',
    ))
    short_value_options = frozenset(('D', 'i', 'u', 'n', 'p', 't', 'o', 'S', 'U', 'g', 'M', 'F', 'c'))
    short_flags = frozenset(('a', 'b', 'q', 'k', 'e', 'f', 'r', 'x', 'm', 'N', 'l', 'W'))
    index = 0
    while index < len(args):
        word = args[index]
        if _is_dynamic_token(word):
            return False
        value = word.value
        if value == '--':
            return True
        if value.startswith('--'):
            name, separator, option_value = value.partition('=')
            if name in value_options:
                if separator:
                    if not option_value:
                        return False
                else:
                    index += 1
                    if index >= len(args) or _is_dynamic_token(args[index]):
                        return False
            elif name in optional_boolean_options and separator:
                if option_value.lower() not in ('yes', 'no', 'true', 'false', '1', '0'):
                    return False
            elif name not in flags or (separator and name != '--boot'):
                return False
        elif value.startswith('-') and value != '-':
            cluster = value[1:]
            cursor = 0
            while cursor < len(cluster):
                option = cluster[cursor]
                if option == 'b':
                    cursor = len(cluster)
                    break
                if option in short_value_options:
                    if cursor + 1 == len(cluster):
                        index += 1
                        if index >= len(args) or _is_dynamic_token(args[index]):
                            return False
                    cursor = len(cluster)
                    break
                if option not in short_flags:
                    return False
                cursor += 1
        index += 1
    return True


def _sort_readonly(args):
    short_flags = frozenset('bdfgiMhnRrVcCmsuz')
    short_value_options = frozenset('ktS')
    long_flags = frozenset((
        '--ignore-leading-blanks', '--dictionary-order', '--ignore-case',
        '--general-numeric-sort', '--ignore-nonprinting', '--month-sort',
        '--human-numeric-sort', '--numeric-sort', '--random-sort', '--reverse',
        '--version-sort', '--check', '--debug', '--merge', '--stable',
        '--unique', '--zero-terminated', '--help', '--version',
    ))
    long_optional_value_options = frozenset(('--check',))
    long_value_options = frozenset((
        '--random-source', '--sort', '--batch-size', '--files0-from',
        '--key', '--buffer-size', '--field-separator', '--parallel',
    ))
    index = 0
    while index < len(args):
        word = args[index]
        if _is_dynamic_token(word):
            return False
        value = word.value
        if value == '--':
            return True
        if value.startswith('--'):
            name, separator, option_value = value.partition('=')
            if name in long_value_options:
                if separator:
                    if not option_value:
                        return False
                else:
                    index += 1
                    if index >= len(args) or _is_dynamic_token(args[index]):
                        return False
            elif name in long_optional_value_options and separator:
                if option_value not in ('diagnose-first', 'quiet', 'silent'):
                    return False
            elif name not in long_flags or separator:
                return False
        elif value.startswith('-') and value != '-':
            cluster = value[1:]
            cursor = 0
            while cursor < len(cluster):
                option = cluster[cursor]
                if option in short_value_options:
                    if cursor + 1 == len(cluster):
                        index += 1
                        if index >= len(args) or _is_dynamic_token(args[index]):
                            return False
                    break
                if option not in short_flags:
                    return False
                cursor += 1
        index += 1
    return True


def _uniq_readonly(args):
    short_flags = frozenset('cdDiuz')
    short_value_options = frozenset('fsw')
    long_flags = frozenset((
        '--count', '--repeated', '--all-repeated', '--group', '--ignore-case',
        '--unique', '--zero-terminated', '--help', '--version',
    ))
    long_optional_value_options = frozenset(('--all-repeated', '--group'))
    long_value_options = frozenset(('--skip-fields', '--skip-chars', '--check-chars'))
    positional_count = 0
    after_double_dash = False
    index = 0
    while index < len(args):
        word = args[index]
        if _is_dynamic_token(word):
            return False
        value = word.value
        if after_double_dash:
            positional_count += 1
            index += 1
            continue
        if value == '--':
            after_double_dash = True
            index += 1
            continue
        if not value.startswith('-') or value == '-':
            positional_count += 1
            index += 1
            continue
        if value.startswith('--'):
            name, separator, option_value = value.partition('=')
            if name in long_value_options:
                if separator:
                    if not option_value:
                        return False
                else:
                    index += 1
                    if index >= len(args) or _is_dynamic_token(args[index]):
                        return False
            elif name in long_optional_value_options and separator:
                if not option_value:
                    return False
            elif name not in long_flags or separator:
                return False
            index += 1
            continue
        cluster = value[1:]
        cursor = 0
        while cursor < len(cluster):
            option = cluster[cursor]
            if option in short_value_options:
                if cursor + 1 == len(cluster):
                    index += 1
                    if index >= len(args) or _is_dynamic_token(args[index]):
                        return False
                break
            if option not in short_flags:
                return False
            cursor += 1
        index += 1
    return positional_count <= 1


def _find_readonly(args):
    writes = frozenset((
        '-delete', '-exec', '-execdir', '-ok', '-okdir', '-fls', '-fprint',
        '-fprint0', '-fprintf',
    ))
    for word in args:
        if _is_dynamic_token(word) or word.value in writes:
            return False
    return True


def _awk_options_and_program(args):
    programs = []
    explicit_source = False
    index = 0
    while index < len(args):
        word = args[index]
        value = word.value
        if value == '--':
            index += 1
            if not explicit_source and index < len(args):
                programs.append(args[index])
            break
        if not value.startswith('-') or value == '-':
            if not explicit_source:
                programs.append(word)
            break
        if _is_dynamic_token(word):
            return None
        if value in ('-f', '--file', '-i', '--include') or value.startswith(('--file=', '--include=')):
            return None
        if value in ('-F', '-v', '--field-separator', '--assign', '-e', '--source'):
            if index + 1 >= len(args):
                return None
            if value in ('-e', '--source'):
                explicit_source = True
                programs.append(args[index + 1])
            index += 2
            continue
        if value.startswith('--source='):
            explicit_source = True
            programs.append(_WordValue(value.split('=', 1)[1], word))
            index += 1
            continue
        if value.startswith('-e'):
            explicit_source = True
            programs.append(_WordValue(value[2:], word))
            index += 1
            continue
        if value.startswith(('-F', '-v', '--field-separator=', '--assign=')):
            index += 1
            continue
        return None
    if not programs or any(_is_dynamic_token(program) for program in programs):
        return None
    return [program.value for program in programs]


def _scan_awk_regex(program, index):
    """Advance past an awk /.../ regex body starting at the char after opening '/'."""
    in_class = False
    n = len(program)
    while index < n:
        ch = program[index]
        if ch == '\\':
            if index + 1 >= n:
                return -1
            index += 2
            continue
        if ch == '\n':
            return -1
        if in_class:
            if ch == '[' and index + 1 < n and program[index + 1] in (':', '.', '='):
                close_pair = program[index + 1] + ']'
                end_pos = program.find(close_pair, index + 2)
                if end_pos < 0:
                    return -1
                index = end_pos + 2
                continue
            if ch == ']':
                in_class = False
            index += 1
            continue
        if ch == '[':
            in_class = True
            index += 1
            if index < n and program[index] == '^':
                index += 1
            if index < n and program[index] == ']':
                index += 1
            continue
        if ch == '/':
            return index + 1
        index += 1
    return -1


def _awk_program_readonly(program):
    n = len(program)
    index = 0
    prev_can_divide = False
    prev_keyword = ''
    paren_is_cond = []
    in_print = False

    while index < n:
        ch = program[index]
        if ch in ' \t\r':
            index += 1
            continue
        if ch == '\\' and index + 1 < n and program[index + 1] == '\n':
            index += 2
            continue
        if ch == '#':
            newline = program.find('\n', index)
            if newline < 0:
                break
            index = newline
            continue
        if ch == '\n':
            prev_can_divide = False
            prev_keyword = ''
            in_print = False
            index += 1
            continue
        if ch == '"':
            index += 1
            closed = False
            while index < n:
                if program[index] == '\\':
                    if index + 1 >= n:
                        return False
                    index += 2
                    continue
                if program[index] == '"':
                    index += 1
                    closed = True
                    break
                if program[index] == '\n':
                    return False
                index += 1
            if not closed:
                return False
            prev_can_divide = True
            prev_keyword = ''
            continue
        if ch == "'":
            return False
        if ch == '@':
            return False
        if ch == '/':
            if prev_can_divide:
                if index + 1 < n and program[index + 1] == '=':
                    index += 2
                else:
                    index += 1
                prev_can_divide = False
                prev_keyword = ''
                continue
            end_re = _scan_awk_regex(program, index + 1)
            if end_re < 0:
                return False
            index = end_re
            prev_can_divide = True
            prev_keyword = ''
            continue
        if ch == '|':
            if index + 1 < n and program[index + 1] == '|':
                index += 2
                prev_can_divide = False
                prev_keyword = ''
                continue
            return False
        if ch == '>':
            if in_print:
                return False
            index += 2 if (index + 1 < n and program[index + 1] in ('>', '=')) else 1
            prev_can_divide = False
            prev_keyword = ''
            continue
        if ch.isalpha() or ch == '_':
            start = index
            while index < n and (program[index].isalnum() or program[index] == '_'):
                index += 1
            ident = program[start:index]
            if ident in _AWK_FORBIDDEN_IDENTS:
                return False
            if ident in ('print', 'printf'):
                in_print = True
            elif ident == 'else':
                in_print = False
            prev_keyword = ident if ident in _AWK_COND_KEYWORDS else ''
            prev_can_divide = ident not in _AWK_REGEX_KEYWORDS
            continue
        if ch.isdigit() or (ch == '.' and index + 1 < n and program[index + 1].isdigit()):
            while index < n and (program[index].isalnum() or program[index] == '.'):
                index += 1
            prev_can_divide = True
            prev_keyword = ''
            continue
        if ch == '(':
            paren_is_cond.append(prev_keyword in _AWK_COND_KEYWORDS)
            prev_can_divide = False
            prev_keyword = ''
            index += 1
            continue
        if ch == ')':
            was_cond = paren_is_cond.pop() if paren_is_cond else False
            prev_can_divide = not was_cond
            prev_keyword = ''
            index += 1
            continue
        if ch == ']':
            prev_can_divide = True
            prev_keyword = ''
            index += 1
            continue
        if ch in (';', '{', '}'):
            in_print = False
            prev_can_divide = False
            prev_keyword = ''
            index += 1
            continue
        if ch in ('+', '-') and index + 1 < n and program[index + 1] == ch:
            index += 2
            prev_keyword = ''
            continue
        two = program[index:index + 2]
        if two in ('==', '!=', '<=', '&&', '!~', '+=', '-=', '*=', '%=', '^='):
            index += 2
        else:
            index += 1
        prev_can_divide = False
        prev_keyword = ''
    return True


def _awk_readonly(programs):
    return all(_awk_program_readonly(program) for program in programs)


def _sed_scripts(args):
    safe_long_flags = frozenset((
        '--quiet', '--silent', '--regexp-extended', '--separate', '--unbuffered',
        '--sandbox', '--posix', '--debug', '--null-data',
    ))
    safe_short_flags = frozenset('nErsuz')
    explicit_scripts = []
    first_positional = None
    first_positional_before_e = False
    index = 0
    while index < len(args):
        word = args[index]
        value = word.value
        if value == '--':
            index += 1
            if not explicit_scripts and first_positional is None and index < len(args):
                first_positional = args[index]
            break
        if _is_dynamic_token(word):
            return None
        if not value.startswith('-') or value == '-':
            if first_positional is None:
                first_positional = word
            index += 1
            continue
        if value in ('--in-place', '-f', '--file') or value.startswith(('--in-place=', '--file=')):
            return None
        if value in ('-e', '--expression'):
            if index + 1 >= len(args) or _is_dynamic_token(args[index + 1]):
                return None
            if first_positional is not None:
                first_positional_before_e = True
            explicit_scripts.append(args[index + 1])
            index += 2
            continue
        if value.startswith('--expression='):
            if first_positional is not None:
                first_positional_before_e = True
            explicit_scripts.append(_WordValue(value.split('=', 1)[1], word))
            index += 1
            continue
        if value.startswith('--'):
            if value not in safe_long_flags:
                return None
            index += 1
            continue
        cluster = value[1:]
        cursor = 0
        while cursor < len(cluster):
            option = cluster[cursor]
            if option == 'e':
                if first_positional is not None:
                    first_positional_before_e = True
                if cursor + 1 < len(cluster):
                    explicit_scripts.append(_WordValue(cluster[cursor + 1:], word))
                else:
                    if index + 1 >= len(args) or _is_dynamic_token(args[index + 1]):
                        return None
                    index += 1
                    explicit_scripts.append(args[index])
                break
            if option not in safe_short_flags:
                return None
            cursor += 1
        index += 1
    if explicit_scripts:
        scripts = list(explicit_scripts)
        if first_positional_before_e and first_positional is not None:
            scripts.append(first_positional)
    elif first_positional is not None:
        scripts = [first_positional]
    else:
        return None
    if any(_is_dynamic_token(script) for script in scripts):
        return None
    return [script.value for script in scripts]


class _WordValue:
    """Small static token wrapper used for an attached `sed -eSCRIPT` or `awk -ePROG` option."""
    def __init__(self, value, source):
        self.value = value
        self.dynamic = source.dynamic
        self.substitution = source.substitution
        self.unresolved = source.unresolved


def _consume_sed_delimited(script, index, delimiter):
    while index < len(script):
        if script[index] == '\\':
            index += 2
        elif script[index] == delimiter:
            return index + 1
        else:
            index += 1
    return -1


def _sed_address(script, index):
    if index >= len(script):
        return index
    if script[index] == '/':
        return _consume_sed_delimited(script, index + 1, '/')
    start = index
    while index < len(script) and (script[index].isdigit() or script[index] in '$+~'):
        index += 1
    return index if index > start else start


def _sed_script_readonly(script):
    index = 0
    while index < len(script):
        while index < len(script) and (script[index].isspace() or script[index] in ';{}'):
            index += 1
        if index >= len(script):
            return True
        if script[index] == '#':
            newline = script.find('\n', index)
            return True if newline < 0 else _sed_script_readonly(script[newline + 1:])
        address = _sed_address(script, index)
        if address < 0:
            return False
        if address > index:
            index = address
            if index < len(script) and script[index] == ',':
                index = _sed_address(script, index + 1)
                if index < 0:
                    return False
            if index < len(script) and script[index] == '!':
                index += 1
        while index < len(script) and script[index].isspace():
            index += 1
        if index >= len(script):
            return True
        command = script[index]
        index += 1
        if command in ('w', 'W', 'e'):
            return False
        if command in ('s', 'y'):
            if index >= len(script):
                return False
            delimiter = script[index]
            index += 1
            for _ in range(2):
                index = _consume_sed_delimited(script, index, delimiter)
                if index < 0:
                    return False
            if command == 's':
                flags_start = index
                while index < len(script) and script[index] not in ';\n':
                    if script[index] in 'wWe':
                        return False
                    if not script[index].isspace():
                        index += 1
                    else:
                        break
                if index == flags_start and index < len(script) and script[index] in 'wWe':
                    return False
        elif command in ('r', 'R'):
            while index < len(script) and script[index] not in ';\n':
                index += 1
        elif command not in 'acdiInpPqQxXhHgGlL=0123456789':
            return False
    return True


def _sed_readonly(scripts):
    return all(_sed_script_readonly(script) for script in scripts)


def _segment_is_readonly(segment):
    if segment.head_index != 0 or segment.is_shell_script or segment.cmd_name not in _READ_COMMANDS:
        return False
    if not segment.words or segment.words[0].value != segment.cmd_name:
        return False
    if _has_output_redirect(segment):
        return False
    args = _args(segment)
    command = segment.cmd_name
    if command == 'systemctl':
        return _systemctl_readonly(args)
    if command == 'service':
        values = [word.value for word in args]
        return (
            len(values) == 2
            and values[-1] == 'status'
            and _SERVICE_NAME_RE.fullmatch(values[0]) is not None
            and not any(_is_dynamic_token(word) for word in args)
        )
    if command == 'journalctl':
        return _journalctl_readonly(args)
    if command == 'sort':
        return _sort_readonly(args)
    if command == 'uniq':
        return _uniq_readonly(args)
    if command == 'find':
        return _find_readonly(args)
    if command == 'awk':
        programs = _awk_options_and_program(args)
        return programs is not None and _awk_readonly(programs)
    if command == 'sed':
        scripts = _sed_scripts(args)
        return scripts is not None and _sed_readonly(scripts)
    if command in ('grep', 'egrep', 'fgrep', 'rg'):
        if command == 'rg' and any(word.value in ('--pre', '--pre-glob') or word.value.startswith('--pre=') for word in args):
            return False
    return True


def _evaluate_ssh_segments(hosts, inspect_result, cwd, depth=0, seen=None):
    if depth > _MAX_REMOTE_DEPTH:
        return _readonly_error('nested SSH command nesting exceeded depth limit')
    if seen is None:
        seen = set()
    ssh_segments = [
        segment for segment in inspect_result.segments
        if segment.cmd_name == 'ssh'
    ]
    for segment in ssh_segments:
        if segment.unmodelled_wrapper or segment.via_xargs:
            return _readonly_error('SSH invoked via an unmodelled wrapper or xargs cannot be classified')
        head_index = segment.head_index
        if (
            head_index < 0
            or head_index >= len(segment.words)
            or segment.words[head_index].value != 'ssh'
            or _is_dynamic_token(segment.words[head_index])
        ):
            return _readonly_error('the SSH executable cannot be classified')
        host, remote_command, parse_error = _ssh_target_and_command(segment)
        if parse_error:
            return _readonly_error('production SSH policy is enabled but ' + parse_error)
        if host not in hosts:
            if remote_command and remote_command not in seen:
                seen.add(remote_command)
                nested = inspect_command(remote_command, cwd)
                nested_err = _evaluate_ssh_segments(hosts, nested, cwd, depth + 1, seen)
                if nested_err:
                    return nested_err
            continue
        if not remote_command:
            return _readonly_error('interactive SSH sessions to configured production hosts are blocked')
        if _remote_text_has_output_redirect(remote_command):
            return _readonly_error('remote output redirection is not allowed')
        remote = inspect_command(remote_command, cwd)
        if remote.unsupported or remote.has_unmodelled_wrapper or not remote.segments:
            return _readonly_error('the remote SSH command could not be classified as read-only')
        if any(not _segment_is_readonly(child) for child in remote.segments):
            return _readonly_error('the remote SSH command is not a recognized read-only query')
    return ''


def evaluate_production_ssh(env, inspect_result, cwd):
    """Return a refusal message when an SSH command violates the configured read-only policy."""
    ssh_segments = [
        segment for segment in inspect_result.segments
        if segment.cmd_name == 'ssh'
    ]
    if not ssh_segments:
        return ''
    hosts, malformed = _configured_hosts(env)
    if malformed:
        return _config_error()
    if not hosts:
        return ''
    return _evaluate_ssh_segments(hosts, inspect_result, cwd)
