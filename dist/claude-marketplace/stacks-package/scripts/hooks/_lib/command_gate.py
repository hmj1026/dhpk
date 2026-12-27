#!/usr/bin/env python3
"""Unified fail-closed command gate entrypoint for Bash PreToolUse hooks."""

import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

# Python creates _lib/__pycache__ with 0o777 & ~umask, not with _lib's mode.
# Never let group or others write the bytecode the gate will load (ADR 0047).
os.umask(os.umask(0o077) | 0o022)

try:
    from command_destructive import evaluate_guard  # noqa: E402
    from command_git_gate import commit_is_plain, evaluate_git_gate, extract_commit_roots, inspect_command  # noqa: E402
    from command_shapes import RUNNER_HEREDOC, match_shape  # noqa: E402
    from credential_policy import validate_patterns  # noqa: E402
    from production_ssh_policy import evaluate_production_ssh  # noqa: E402
    import credential_verdict as verdict  # noqa: E402
except Exception:
    sys.stderr.write(
        '[bash-guard] blocked: credential inspection failure: runtime; '
        'use controlled extraction or provide non-secret information.\n'
    )
    sys.exit(2)


def _octal_escape(text):
    """Escape delimiters and control chars with 4-digit POSIX octal for Bash printf '%b'."""
    if not text:
        return ''
    return (
        text.replace('\\', '\\0134')
        .replace('|', '\\0174')
        .replace('\t', '\\0011')
        .replace('\n', '\\0012')
        .replace('\r', '\\0015')
        .replace('\x1e', '\\0036')
        .replace('\x1f', '\\0037')
    )


def _read_payload():
    raw = sys.stdin.read()
    obj = json.loads(raw)
    if not isinstance(obj, dict):
        raise ValueError('payload not object')
    tool_input = obj.get('tool_input')
    if not isinstance(tool_input, dict):
        raise ValueError('tool_input not object')
    command = tool_input.get('command')
    if not isinstance(command, str):
        raise ValueError('command not string')
    return obj, command


def _validate_policy_env(env):
    if env.get('DHPK_CREDENTIAL_CONFIG_ERROR') == '1':
        msg = verdict.inspection_failure('policy').message()
        return f'[bash-guard] blocked: {msg}\n'
    raw_paths = env.get('CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS') or '[]'
    try:
        validate_patterns(json.loads(raw_paths))
    except (ValueError, TypeError, RecursionError):
        msg = verdict.inspection_failure('policy').message()
        return f'[bash-guard] blocked: {msg}\n'
    return ''


def _encode_commit_records(inspect_res, cwd):
    """Encode commit ops as unit-separated records safe for single-line Bash envelope."""
    encoded_ops = []
    for op in inspect_res.git_ops:
        if op.sub != 'commit' or op.exempt:
            continue
        repo = (op.repo or cwd) if op.repo_state in ('cwd', 'literal') else ''
        enc_repo = _octal_escape(repo).replace(',', '\\0054').replace(';', '\\0073')
        enc_msgs = [
            _octal_escape(m).replace(',', '\\0054').replace(';', '\\0073')
            for m in op.commit_messages
        ]
        encoded_ops.append(','.join(['literal' if repo else 'unresolved', enc_repo] + enc_msgs))
    return ';'.join(encoded_ops)


def _payload_cwd(obj):
    """(#1682) The session cwd from the PreToolUse payload when it is an absolute directory, else the process cwd.

    Claude Code sends `cwd` with every hook input; the hook process may run elsewhere.
    `--command-env` mode has no payload and uses `os.getcwd()`; it never reaches `shape_allows`.
    """
    cwd = obj.get('cwd') if isinstance(obj, dict) else None
    if isinstance(cwd, str) and cwd.startswith('/') and '\x00' not in cwd and os.path.isdir(cwd):
        return os.path.normpath(cwd)
    return os.getcwd()


def _run(mode, marker, cmd_env):
    env = os.environ
    if cmd_env:
        command = env.get(cmd_env, '')
        obj = {}
    else:
        obj, command = _read_payload()
    cwd = _payload_cwd(obj)
    agent_type = obj.get('agent_type') if isinstance(obj, dict) else None

    # (#1682, ADR 0046) An exact allowlisted shape. A runner here-document body is interpreter code:
    # every gate judges only the runner line, and the guard checks the body like a `-c` code string.
    # Other shapes keep the full command for every gate.
    shape = match_shape(command, cwd) if command else None
    if shape is not None and shape.kind == RUNNER_HEREDOC:
        command = shape.head

    if not command:
        policy_err = _validate_policy_env(env)
        if policy_err:
            sys.stderr.write(policy_err)
            return 2
        if mode == 'dispatch':
            sys.stdout.write('dhpk-gate-v1|0||0|||0|\n')
            return 0
        return 0

    inspect_res = inspect_command(command, cwd)
    production_ssh_err = ''
    if mode in ('guard', 'dispatch'):
        production_ssh_err = evaluate_production_ssh(env, inspect_res, cwd)

    if mode == 'guard':
        rc, err = evaluate_guard(command, env, cwd, inspect_res, shape, agent_type)
        if production_ssh_err:
            err = production_ssh_err + '\n' + err
            rc = 2
        if err:
            sys.stderr.write(err)
        return rc

    if mode == 'git-gate':
        rc, out, err = evaluate_git_gate(inspect_res, env, obj)
        if out:
            sys.stdout.write(out)
        if err:
            sys.stderr.write(err)
        return rc

    if mode == 'has-commit':
        if any(op.sub == 'commit' and not op.exempt for op in inspect_res.git_ops):
            sys.stdout.write('commit\n')
        return 0

    if mode == 'commit-roots':
        roots, unresolved = extract_commit_roots(inspect_res, marker, cwd)
        if unresolved:
            return 3
        for r in roots:
            sys.stdout.write(r + '\n')
        return 0

    if mode == 'commit-plain':
        if shape is None and commit_is_plain(command, inspect_res):
            sys.stdout.write('plain\n')
        return 0

    if mode == 'dispatch':
        guard_rc, guard_err = evaluate_guard(command, env, cwd, inspect_res, shape, agent_type)
        if production_ssh_err:
            guard_err = production_ssh_err + '\n' + guard_err
            guard_rc = 2
        git_rc, git_out, git_err = evaluate_git_gate(inspect_res, env, obj)
        has_commit = 1 if any(op.sub == 'commit' and not op.exempt for op in inspect_res.git_ops) else 0
        fields = [
            'dhpk-gate-v1',
            str(guard_rc),
            _octal_escape(guard_err),
            str(git_rc),
            _octal_escape(git_out),
            _octal_escape(git_err),
            str(has_commit),
            _encode_commit_records(inspect_res, cwd),
        ]
        sys.stdout.write('|'.join(fields) + '\n')
        return 0

    raise ValueError(f'unknown mode: {mode}')


def _parse_args(argv):
    # argparse alone would cost a fifth of the time of a gate run.
    options = {'--mode': 'guard', '--marker': '', '--command-env': ''}
    rest = iter(argv)
    for arg in rest:
        name, equals, value = arg.partition('=')
        if name not in options:
            continue
        if not equals:
            value = next(rest, None)
            if value is None:
                raise ValueError(f'{name} needs a value')
        options[name] = value
    return options


def main(argv=None):
    try:
        options = _parse_args(sys.argv[1:] if argv is None else argv)
        return _run(options['--mode'], options['--marker'], options['--command-env'])
    except (ValueError, TypeError, OSError, RecursionError):
        msg = verdict.inspection_failure('payload').message()
        sys.stderr.write(f'[bash-guard] blocked: {msg}\n')
        return 2
    except Exception:
        msg = verdict.inspection_failure('internal').message()
        sys.stderr.write(f'[bash-guard] blocked: {msg}\n')
        return 2


if __name__ == '__main__':
    sys.exit(main())
