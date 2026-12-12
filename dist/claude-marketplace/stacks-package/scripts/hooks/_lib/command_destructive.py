"""Destructive command & hook-bypass checks combined with credential policy verdicts."""

import json
import os
import posixpath
import re
import shlex

from command_git_gate import InspectResult, PROCESS_TERMINATION_COMMANDS, norm_path
import command_shapes
import credential_policy
import credential_verdict as verdict
from command_worker_write import worktree_write_error

DOWNLOADERS = frozenset(('curl', 'wget', 'fetch'))
EXEC_SINKS = frozenset(('sh', 'bash', 'dash', 'zsh', 'ksh', 'ash', 'mksh', 'rbash', 'fish', 'eval'))
ENV_SAFE_BASENAMES = frozenset(credential_policy.TEMPLATES)
SYSTEM_RM_PATHS = frozenset((
    '/', '/*', '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64',
    '/opt', '/private', '/proc', '/root', '/sbin', '/sys', '/System',
    '/Library', '/Applications', '/Users', '/Volumes', '/usr', '/var',
    '.', '..', './', '../', '~', '~/',
))
SYSTEM_RM_TREES = frozenset((
    'etc', 'usr', 'bin', 'sbin', 'lib', 'lib64', 'boot', 'proc', 'sys',
    'dev', 'run', 'root', 'snap',
))
SHALLOW_RM_TREES = frozenset(('home', 'opt', 'srv', 'usr'))
INLINE_STRING_RE = re.compile(r"""(['"])((?:\\.|(?!\1).)+)\1""")
POSITIVE_PID_RE = re.compile(r'^[1-9][0-9]*$')
PROCESS_TERMINATION_MESSAGE = (
    '[bash-guard] blocked: process termination is limited to one literal positive PID with the default signal; '
    "use the task's stop function or the exact literal PID recorded when the task started (kill <pid>)."
)


def _env_target_is_secret(raw_path):
    """True when target points to a .env secret file outside the credential-policy templates."""
    if not raw_path:
        return False
    base = posixpath.basename(raw_path.rstrip('/'))
    if not base.startswith('.env'):
        return False
    return base not in ENV_SAFE_BASENAMES


def _check_rm_segment(seg):
    """Block rm on protected directories and recursive rm within system trees."""
    words = seg.words[seg.head_index + 1:]
    recursive = False
    targets = []
    after_dash = False
    for tok in words:
        w = tok.value
        if after_dash:
            targets.append(tok)
            continue
        if w == '--':
            after_dash = True
            continue
        if w == '--recursive':
            recursive = True
            continue
        if w.startswith('-') and not w.startswith('--') and len(w) > 1:
            if 'r' in w[1:] or 'R' in w[1:]:
                recursive = True
            continue
        targets.append(tok)
    if not targets:
        return ''
    home_dir = norm_path(os.environ.get('HOME', ''))
    for tok in targets:
        w = tok.value
        rm_lbl = 'rm -rf' if recursive else 'rm'
        # Relative target under an unknown/remote CWD (`ssh host "rm -rf foo"`) is not local `/`
        if seg.cwd_state == 'unresolved' and not w.startswith('/') and not w.startswith('~'):
            continue
        if tok.dynamic or tok.substitution or tok.glob:
            raw_prefix = re.split(r'[\$\*\?\[]', w, 1)[0]
            prefix = raw_prefix.rstrip('/')
            norm_pfx = norm_path(prefix, seg.cwd) if prefix else ''
            pfx_parts = [p for p in norm_pfx.split('/') if p]
            # Allow `"$TMPDIR/x"` / `$VAR/sub` when prefix isn't empty-plus-bare or HOME/system root.
            var_home = w in ('$HOME', '${HOME}', '$HOME/*', '${HOME}/*') or w.startswith(('$HOME/', '${HOME}/', '~'))
            bare_dyn = w.startswith('$') and '/' not in w
            if (
                w in ('*', '.*', '/*', '$HOME', '${HOME}')
                or raw_prefix == '/'
                or var_home
                or bare_dyn
                or (prefix.startswith('/') and (
                    norm_pfx in ('', '/', '/home', '/Users', '/etc', '/usr', '/var', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/root', '/System', '/Library')
                    or (pfx_parts and pfx_parts[0] in SYSTEM_RM_TREES)
                    or (len(pfx_parts) <= 1 and pfx_parts != ['tmp'])
                    or (len(pfx_parts) == 2 and pfx_parts[0] in ('home', 'Users', 'usr', 'var', 'opt'))
                ))
            ):
                return f'[bash-guard] blocked: {rm_lbl} targets unresolved path ({w}).'
            continue
        resolved = norm_path(w, seg.cwd)
        parts = [part for part in resolved.split('/') if part]
        # Only interpret single-component `/x` as system root when original token didn't escape upward via `..` from a test dir
        if resolved.startswith('/'):
            system_root = (len(parts) == 1 and parts[0] in SYSTEM_RM_TREES)
            shallow = 0 < len(parts) <= 2 and parts[0] in SHALLOW_RM_TREES
            system_descendant = recursive and parts and parts[0] in SYSTEM_RM_TREES
            if resolved == '/' or system_root or shallow or system_descendant:
                return f'[bash-guard] blocked: {rm_lbl} against root or system directory ({w}).'
        if not recursive:
            continue
        if w in SYSTEM_RM_PATHS or resolved in SYSTEM_RM_PATHS:
            return f'[bash-guard] blocked: {rm_lbl} targets system/root/top-level directory ({w}).'
        if home_dir and (resolved == home_dir or w in ('$HOME', '${HOME}', '$HOME/', '${HOME}/')):
            return f'[bash-guard] blocked: {rm_lbl} targets system/root/top-level directory ({w}).'
        if (len(parts) <= 1 and w.startswith('/')) or (len(parts) == 2 and parts[0] in ('Users', 'home')):
            return f'[bash-guard] blocked: {rm_lbl} targets system/root/top-level directory ({w}).'
    return ''


def _check_curl_pipe_shell(inspect_res):
    """Pattern 2: downloader stdout piped into shell execution, eval, or process substitution."""
    for segs in inspect_res.pipeline_commands.values():
        if len(segs) < 2:
            continue
        saw_downloader = False
        for seg in segs:
            if seg.cmd_name in DOWNLOADERS:
                saw_downloader = True
            elif saw_downloader and (seg.cmd_name in EXEC_SINKS or (seg.cmd_name == 'xargs' and any(w.value in EXEC_SINKS for w in seg.words))):
                return '[bash-guard] blocked: piping remote download into shell execution.'
    # Process substitution `bash <(curl ...)` or command substitution `eval "$(curl ...)"`
    for seg in inspect_res.segments:
        if seg.cmd_name in EXEC_SINKS:
            for tok in seg.tokens:
                if tok.substitution and any(re.search(r'\b' + dl + r'\b', tok.substitution) for dl in DOWNLOADERS):
                    return '[bash-guard] blocked: piping remote download into shell execution.'
    return ''


def _check_chmod_segment(seg):
    """Pattern 3: world-writable permissions chmod 777/666/a+rwx/o+w on the mode operand."""
    words = seg.words[seg.head_index + 1:]
    i = 0
    while i < len(words):
        w = words[i].value
        if w == '--':
            i += 1
            break
        if w.startswith('--reference='):
            return ''
        if w == '--reference':
            return ''
        if w.startswith('--'):
            i += 1
            continue
        if re.match(r'^-[Rcfv]+$', w):
            i += 1
            continue
        if re.match(r'^(-[Rcfv]+)?(0?[67]7[67]|0?666|[ugo]*a[+=].*w|[ugo]*o[+=].*w)$', w):
            return '[bash-guard] blocked: world-writable permission (chmod 777/666).'
        # First non-flag word (or attached -R755 mode cluster) is the mode operand; later operands are file paths.
        if not w.startswith('-') or re.match(r'^(-[Rcfv]+)?[0-7]{3,4}$', w) or re.match(r'^-[rwxXstugo]+$', w):
            break
        i += 1
    return ''


def _check_process_termination_segment(seg):
    """Limit local process termination to one literal positive PID with the default signal."""
    if seg.via_ssh:
        return ''
    cmd_name = seg.cmd_name.lower()
    if cmd_name not in PROCESS_TERMINATION_COMMANDS:
        return ''
    if seg.via_xargs:
        return PROCESS_TERMINATION_MESSAGE
    if cmd_name in ('pkill', 'killall'):
        return PROCESS_TERMINATION_MESSAGE

    args = seg.words[seg.head_index + 1:]
    if len(args) != 1:
        return PROCESS_TERMINATION_MESSAGE

    target = args[0]
    if (
        not POSITIVE_PID_RE.fullmatch(target.value)
        or target.dynamic
        or target.substitution
        or target.parts
    ):
        return PROCESS_TERMINATION_MESSAGE
    return ''


def _check_no_verify(inspect_res, env):
    """Pattern 5: git --no-verify / xargs / core.hooksPath bypass."""
    allow_nv = env.get('DHPK_ALLOW_NO_VERIFY') == '1'
    for op in inspect_res.git_ops:
        if op.sub in ('commit', 'push', 'merge', ''):
            if op.no_verify == 3:
                return "[bash-guard] blocked: 'core.hooksPath' bypasses git hooks on git commit/push/merge; remove -c core.hooksPath."
            if op.no_verify == 2 and not allow_nv:
                return "[bash-guard] blocked: xargs may supply git flags to git commit/push/merge (e.g. '--no-verify' bypasses the pre-commit/pre-push gates); run without xargs."
            if op.no_verify == 1 and not allow_nv:
                return "[bash-guard] blocked: '--no-verify' bypasses the pre-commit/pre-push gates; run without --no-verify."
    return ''


def _check_env_writes(inspect_res):
    """Pattern 6: direct redirect or `tee` write (and quoted `> .env` text) to `.env*` secret files."""
    for redirect in inspect_res.redirects:
        if redirect.writes_output and _env_target_is_secret(redirect.target.value):
            return f'[bash-guard] blocked: writing to .env via shell redirection/tee ({redirect.target.value}).'
    for seg in inspect_res.segments:
        if seg.cmd_name == 'tee':
            for tok in seg.words[seg.head_index + 1:]:
                if tok.value.startswith('-') and tok.value != '-':
                    continue
                if _env_target_is_secret(tok.value):
                    return f'[bash-guard] blocked: writing to .env via shell redirection/tee ({tok.value}).'
        for tok in seg.tokens:
            if not tok.operator and '>' in tok.value:
                m = re.search(r'(?:^|\s)>>?\s*\|?\s*([^\s;&|()\'"]+)', tok.value)
                if m and _env_target_is_secret(m.group(1)):
                    return f'[bash-guard] blocked: writing to .env via shell redirection/tee ({m.group(1)}).'
    return ''


def _extract_inline_payloads(inspect_res):
    """Find inline `-c`/`-e`/`-r` code strings and quoted runner here-documents passed to interpreters."""
    payloads = list(getattr(inspect_res, 'inline_payloads', ()) or ())
    for seg in inspect_res.segments:
        if seg.cmd_name not in ('python', 'python3', 'python2', 'node', 'nodejs', 'perl', 'ruby', 'php'):
            continue
        rest = seg.words[seg.head_index + 1:]
        for i, tok in enumerate(rest):
            if tok.value in ('-c', '-e', '-r') and i + 1 < len(rest):
                payloads.append(rest[i + 1].value)
    return payloads


def evaluate_guard(command, env, cwd, inspect_res=None, shape=None, agent_type=None):
    """Run credential verdict + unsupported syntax + destructive command patterns.

    `shape` is an allowlisted command shape (#1682, ADR 0046); when its own proof holds it replaces the
    credential verdict. The destructive checks always run.
    Returns (exit_code, stderr_msg). Caller enforces fail-closed try/except!
    """
    if env.get('DHPK_CREDENTIAL_CONFIG_ERROR') == '1':
        msg = verdict.inspection_failure('policy').message()
        return 2, f'[bash-guard] blocked: {msg}\n'

    raw_paths = env.get('CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS') or '[]'
    try:
        loaded = json.loads(raw_paths)
        patterns = credential_policy.validate_patterns(loaded)
    except (ValueError, TypeError, RecursionError):
        msg = verdict.inspection_failure('policy').message()
        return 2, f'[bash-guard] blocked: {msg}\n'

    if shape is not None and command_shapes.shape_allows(shape, patterns):
        cred = verdict.allow()
    else:
        cred = credential_policy.analyze(command, patterns, cwd)
    if not cred.allowed:
        glob_paths = ()
        # A matched shape already ran the same bounded expansion. If it failed, keep its block message unchanged.
        if cred.glob_target and not (shape is not None and shape.kind == command_shapes.GLOB_READ):
            glob_paths = command_shapes.validated_glob_paths(cred.glob_target, cred.glob_cwd, patterns) or ()
        return 2, f'[bash-guard] blocked: {cred.message(glob_paths)}\n'

    if inspect_res is None:
        return 2, '[bash-guard] blocked: internal inspection result missing.\n'

    curl_err = _check_curl_pipe_shell(inspect_res)
    if curl_err:
        return 2, curl_err + '\n'

    if inspect_res.unsupported:
        return 2, f'[bash-guard] blocked: unsupported shell syntax ({inspect_res.unsupported}); rewrite the command without it.\n'

    nv = _check_no_verify(inspect_res, env)
    if nv:
        return 2, nv + '\n'

    env_err = _check_env_writes(inspect_res)
    if env_err:
        return 2, env_err + '\n'

    for wrapper in inspect_res.unmodelled_wrappers:
        for seg in wrapper.inner_segments:
            process_err = _check_process_termination_segment(seg)
            if process_err:
                return 2, process_err + '\n'

    for seg in inspect_res.segments:
        process_err = _check_process_termination_segment(seg)
        if process_err:
            return 2, process_err + '\n'
        if seg.cmd_name == 'rm':
            err = _check_rm_segment(seg)
            if err:
                return 2, err + '\n'
        elif seg.cmd_name == 'chmod':
            err = _check_chmod_segment(seg)
            if err:
                return 2, err + '\n'

    # Check literal string arguments inside inline scripts (python -c, node -e, ...)
    payloads = _extract_inline_payloads(inspect_res)
    if shape is not None and shape.kind == command_shapes.RUNNER_HEREDOC:
        payloads.append(shape.body)
    for code in payloads:
        if re.search(r'(curl|wget|fetch)\b[^|]*\|\s*(sh|bash|zsh|dash)\b', code):
            return 2, '[bash-guard] blocked: piping remote download into shell execution.\n'
        if re.search(r'\brm\s+(-[a-zA-Z]*[rR][a-zA-Z]*\s+)+(?:(\/|\/etc|\/usr|\/var|\/Users|\/home|~|\$HOME)\b|[\/~](?=\s|$|[\'";)]))', code):
            return 2, '[bash-guard] blocked: recursive rm on system/root/top-level directory (inline script).\n'
        if re.search(r'\bchmod\s+0?[67]7[67]\b', code):
            return 2, '[bash-guard] blocked: world-writable permission (chmod 777/666).\n'
        if re.search(r'\bgit\b[^;\n]*--(no-verify)\b', code):
            return 2, '[bash-guard] blocked: --no-verify / -n on git commit/push/merge skips verification hooks; run without --no-verify.\n'
        for m in re.finditer(r'(?:^|\s)>>?\s*\|?\s*([^\s;&|()\'"]+)', code):
            if _env_target_is_secret(m.group(1)):
                return 2, f'[bash-guard] blocked: writing to .env via shell redirection/tee ({m.group(1)}).\n'

    worker_write_err = worktree_write_error(inspect_res, agent_type, env)
    if worker_write_err:
        return 2, worker_write_err + '\n'

    return 0, ''
