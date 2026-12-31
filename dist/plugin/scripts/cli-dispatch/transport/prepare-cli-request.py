#!/usr/bin/env python3
"""Translate an attested caller context into one immutable runner request."""
from __future__ import print_function

import argparse
import errno
import hashlib
import json
import os
import pwd
import re
import select
import signal
import stat
import subprocess
import sys
import time


HELP_TIMEOUT_SECS = 10
HELP_OUTPUT_LIMIT = 64 * 1024
# The line that declares the option; a mention in a description or a longer option name does not count.
EFFORT_OPTION = re.compile(br"^[ \t]*(?:-[A-Za-z], )?--effort(?![\w-])", re.MULTILINE)


class Blocked(Exception):
    pass


FAILURE_CLASSES = frozenset((
    "CLI_UNAVAILABLE", "AUTHENTICATION_OR_MODEL_UNAVAILABLE",
    "QUOTA_OR_RATE_LIMIT", "SAFETY_OR_USER_DENIAL",
    "TASK_OR_SEMANTIC_FAILURE", "TIMEOUT_OR_INTERRUPTION",
))


CONTEXT_FIELDS = (
    "requested_role", "effective_role", "role_contract", "mode", "workdir",
    "prompt_file", "artifact_root", "receipt_path", "assigned_files",
    "report_only", "timeout_secs", "task_id", "attempt_id",
    "transport", "requested_model", "requested_effort", "prompt_evidence",
)


def context_file(path):
    try:
        info = os.lstat(path)
    except OSError as error:
        raise Blocked("attested context is unavailable: %s" % error)
    if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
        raise Blocked("attested context must be a regular non-symlink file")
    if info.st_mode & 0o077:
        raise Blocked("attested context must not grant group or other access")
    if info.st_uid != os.getuid():
        raise Blocked("attested context must be owned by the dispatching user")
    try:
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(descriptor, "rb") as handle:
            pinned = os.fstat(handle.fileno())
            if pinned.st_dev != info.st_dev or pinned.st_ino != info.st_ino:
                raise Blocked("attested context changed while opening")
            raw = handle.read()
            payload = json.loads(raw.decode("utf-8"))
    except Exception as error:
        raise Blocked("attested context is invalid JSON: %s" % error)
    if not isinstance(payload, dict) or payload.get("schema") != "dhpk.cli.context.v1":
        raise Blocked("attested context must use dhpk.cli.context.v1")
    if payload.get("failure_class") is not None and payload.get("failure_class") not in FAILURE_CLASSES:
        raise Blocked("attested context failure_class is invalid")
    for field in CONTEXT_FIELDS:
        if field not in payload:
            raise Blocked("attested context is missing %s" % field)
    return payload, os.path.realpath(path), hashlib.sha256(raw).hexdigest()


def same_real_path(left, right, label):
    if os.path.realpath(left) != os.path.realpath(right):
        raise Blocked("attested context %s does not match adapter argument" % label)


def require_regular_nofollow(path, label):
    try:
        info = os.lstat(path)
    except OSError as error:
        raise Blocked("%s is unavailable: %s" % (label, error))
    if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
        raise Blocked("%s must be a regular non-symlink file" % label)
    return os.path.realpath(path)


def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def file_evidence(path, label):
    try:
        before = os.lstat(path)
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(descriptor, "rb") as handle:
            pinned = os.fstat(handle.fileno())
            if not stat.S_ISREG(pinned.st_mode) or before.st_dev != pinned.st_dev or before.st_ino != pinned.st_ino:
                raise Blocked("%s changed while opening" % label)
            return {"path": os.path.realpath(path), "dev": pinned.st_dev, "ino": pinned.st_ino, "sha256": hashlib.sha256(handle.read()).hexdigest()}
    except OSError as error:
        raise Blocked("%s is unavailable: %s" % (label, error))


def trusted_runtime_directory(path):
    info = os.stat(path)
    if not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o022 or info.st_uid not in (0, os.getuid()):
        raise Blocked("attested runtime_path contains an untrusted directory")


def trusted_runtime_executable(path, name):
    try:
        info = os.lstat(path)
    except OSError as error:
        raise Blocked("restricted runtime executable is unavailable: %s" % error)
    if (not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or
            info.st_mode & 0o022 or info.st_uid not in (0, os.getuid())):
        raise Blocked("restricted runtime executable is mutable or untrusted: %s" % name)


def is_home_or_above(directory):
    try:
        root = os.stat(directory)
        current = os.path.realpath(os.path.expanduser("~"))
        while True:
            if os.path.samestat(os.stat(current), root):
                return True
            parent = os.path.dirname(current)
            if parent == current:
                return False
            current = parent
    except OSError:
        return False


def project_directories(workdir):
    """workdir, and the outermost directory with .git at or above it; a .git in or above the home directory does not count."""
    directories, current = [workdir], os.path.realpath(workdir)
    while os.path.dirname(current) != current:
        try:
            os.lstat(os.path.join(current, ".git"))
            found = True
        except OSError as error:
            found = error.errno not in (errno.ENOENT, errno.ENOTDIR)
        if found and not is_home_or_above(current):
            directories[1:] = [current]
        current = os.path.dirname(current)
    return directories


def inside_workdir(path, workdir):
    """True when path or an ancestor is a project directory of workdir by file identity; an unreadable step counts as inside."""
    try:
        roots = [os.stat(root) for root in project_directories(workdir)]
        current = os.path.abspath(path)
        while True:
            info = os.stat(current)
            if any(os.path.samestat(info, root) for root in roots):
                return True
            parent = os.path.dirname(current)
            if parent == current:
                return False
            current = parent
    except OSError:
        return True


def require_links_outside_workdir(candidate, name, workdir):
    """Block when a link on the way to the candidate, one name at a time and at most 40, or its target sits inside the work directory."""
    refusal = "restricted runtime executable is inside the work directory: %s" % name
    current, pending, links = os.sep, candidate.split(os.sep), 0
    while pending:
        part = pending.pop(0)
        if part in ("", "."):
            continue
        if part == "..":
            current = os.path.dirname(current)
            continue
        step = os.path.join(current, part)
        try:
            target = os.readlink(step)
        except OSError as error:
            if error.errno != errno.EINVAL:
                raise Blocked("restricted runtime executable is unavailable: %s" % error)
            current = step
            continue
        links += 1
        if links > 40 or inside_workdir(current, workdir):
            raise Blocked(refusal)
        if os.path.isabs(target):
            current = os.sep
        pending = target.split(os.sep) + pending
    if inside_workdir(current, workdir):
        raise Blocked(refusal)


def require_real_cli(candidate, name):
    """Block a shim of a version manager: a link to their one program, or a script of theirs; the rule of scripts/lib/host-executable.js."""
    current, names = candidate, [os.path.basename(os.path.realpath(candidate))]
    for _link in range(40):
        try:
            target = os.readlink(current)
        except OSError:
            break
        current = os.path.join(os.path.dirname(current), target)
        names.append(os.path.basename(current))
    shim = any(item in ("volta-shim", "mise") or item.startswith(("mise-", "mise.")) for item in names)
    head = b""
    try:
        if os.path.isfile(candidate):
            with open(candidate, "rb") as handle:
                head = handle.read(16 * 1024)
    except OSError:
        pass
    lines = head.split(b"\n")
    if lines[0].startswith(b"#!"):
        for line in lines[1:65]:
            line = line[:-1] if line.endswith(b"\r") else line
            if (line.startswith((b"# asdf-plugin: ", b"exec mise x -- ", b"volta run ")) or line == b"# mise generated shim" or
                    (line.startswith(b"exec ") and re.search(br"""[ /"']asdf exec """, line))):
                shim = True
    if shim:
        raise Blocked("%s on PATH is a shim of a version manager (Volta, mise or asdf), so it was not run; "
                      "put the directory of the real %s on PATH before the shims" % (name, name))


def runtime_plan(context, provider):
    names = (provider, "python3", "bash")
    locations = {}
    directories = []
    configured = context.get("runtime_path")
    if not isinstance(configured, str) or not configured:
        raise Blocked("attested context is missing restricted runtime_path")
    source_dirs = configured.split(os.pathsep)
    if len(source_dirs) > 3 or any(not item or not os.path.isabs(item) for item in source_dirs):
        raise Blocked("attested runtime_path is invalid")
    workdir = context.get("workdir")
    if not isinstance(workdir, str):
        raise Blocked("attested context is missing workdir")
    for directory in source_dirs:
        if os.path.realpath(directory) != directory:
            raise Blocked("attested runtime_path must not traverse symlinks")
        trusted_runtime_directory(directory)
        if inside_workdir(directory, workdir):
            raise Blocked("attested runtime_path contains a directory inside the work directory")
    for name in names:
        candidate = next((os.path.join(directory, name) for directory in source_dirs
                          if os.path.isfile(os.path.join(directory, name)) and os.access(os.path.join(directory, name), os.X_OK)), None)
        if not candidate:
            raise Blocked("attested restricted runtime is missing named executable %s" % name)
        require_links_outside_workdir(candidate, name, workdir)
        if name == provider:
            require_real_cli(candidate, name)
        resolved = os.path.realpath(candidate)
        if not os.path.isfile(resolved) or not os.access(resolved, os.X_OK):
            raise Blocked("restricted runtime executable is invalid: %s" % name)
        trusted_runtime_executable(resolved, name)
        locations[name] = resolved
        directory = os.path.dirname(resolved)
        if directory not in directories:
            directories.append(directory)
    evidence = {name: {"path": path, "sha256": file_sha256(path)} for name, path in locations.items()}
    return locations, os.pathsep.join(directories), evidence


def has_effort_option(executable, runtime_path):
    """True when `exec --help` of the attested Codex ends well, inside the time and output limits, and declares --effort."""
    try:
        process = subprocess.Popen(
            [executable, "exec", "--help"], cwd=os.sep, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, start_new_session=True,
            env={"PATH": runtime_path, "HOME": pwd.getpwuid(os.getuid()).pw_dir})
    except OSError:
        return False
    deadline, output, status = time.monotonic() + HELP_TIMEOUT_SECS, b"", None
    try:
        while len(output) <= HELP_OUTPUT_LIMIT:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([process.stdout], [], [], remaining)[0]:
                break
            chunk = os.read(process.stdout.fileno(), 4096)
            if not chunk:
                status = process.wait(timeout=max(deadline - time.monotonic(), 0))
                break
            output += chunk
    except (OSError, subprocess.TimeoutExpired):
        pass
    finally:
        if process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except OSError:
                pass
            process.wait()
        process.stdout.close()
    return status == 0 and EFFORT_OPTION.search(output) is not None


def codex_command(context, args, executable, runtime_path):
    command = [
        "codex", "exec", "--skip-git-repo-check", "--sandbox", context["mode"],
        "-c", "approval_policy=never", "--cd", context["workdir"],
    ]
    if args.model:
        command.extend(("-m", args.model))
    if args.effort and args.effort != "ultra":
        if has_effort_option(executable, runtime_path):
            command.extend(("--effort", args.effort))
        else:
            command.extend(("-c", "model_reasoning_effort=" + args.effort))
    command.extend(("--output-last-message", "{transport_output}", "-"))
    return command


def agy_command(context, args, _executable, _runtime_path):
    if context["mode"] != "workspace-write":
        raise Blocked("AGY accept-edits adapter requires workspace-write context")
    command = [
        "agy", "--dangerously-skip-permissions", "--mode", "accept-edits",
        "--add-dir", context["workdir"], "--model", args.model,
        "--print-timeout", args.print_timeout,
    ]
    command.extend(("-p", "{prompt}"))
    return command


def grok_command(context, args, _executable, _runtime_path):
    if not args.model:
        raise Blocked("Grok adapter requires a model")
    if args.effort == "ultra":
        raise Blocked("Grok has no effort ultra")
    command = [
        "grok", "--sandbox", "read-only" if context["mode"] == "read-only" else "workspace",
        "--always-approve", "--cwd", context["workdir"], "--model", args.model,
    ]
    if args.effort:
        command.extend(("--effort", args.effort))
    # With a sandbox Grok does not read a prompt from standard input, so it takes a file.
    command.extend((
        "--no-subagents", "--no-memory", "--no-plan", "--disable-web-search", "--deny", "MCPTool",
        "--output-format", "plain", "--verbatim", "--prompt-file", "{prompt_file}",
    ))
    return command


# By provider: transport, stdin mode, and the builder of the command.
PROVIDER_COMMANDS = {
    "codex": ("codex-exec", "prompt", codex_command),
    "agy": ("agy-print", "agy-confirmation", agy_command),
    "grok": ("grok-print", "prompt-file", grok_command),
}


def build(args):
    context, context_path, context_sha256 = context_file(args.context)
    if context.get("provider") != args.provider:
        raise Blocked("attested context provider does not match adapter")
    if context.get("mode") != args.mode:
        raise Blocked("attested context mode does not match adapter argument")
    same_real_path(context["workdir"], args.workdir, "workdir")
    same_real_path(context["prompt_file"], args.prompt_file, "prompt_file")
    require_regular_nofollow(args.prompt_file, "prompt_file")
    if context.get("prompt_evidence") != file_evidence(args.prompt_file, "prompt_file"):
        raise Blocked("attested context prompt_evidence does not match prompt_file")
    expected_model = args.model or None
    expected_effort = args.effort or None
    transport, stdin_mode, build_command = PROVIDER_COMMANDS[args.provider]
    if context.get("requested_model") != expected_model or context.get("requested_effort") != expected_effort:
        raise Blocked("attested context model or effort does not match adapter arguments")
    if context.get("transport") != transport:
        raise Blocked("attested context transport does not match adapter")
    executables, runtime_path, runtime_executables = runtime_plan(context, args.provider)
    bootstrap = args.bootstrap_python
    if bootstrap and os.path.realpath(bootstrap) != executables["python3"]:
        raise Blocked("bootstrap python3 is not the attested runtime entry")
    command = build_command(context, args, executables[args.provider], runtime_path)
    request = {field: context[field] for field in CONTEXT_FIELDS}
    request["failure_class"] = context.get("failure_class")
    request.update({
        "schema": "dhpk.cli.request.v1", "provider": args.provider,
        "transport": transport, "command": command, "stdin_mode": stdin_mode,
        "requested_model": expected_model, "requested_effort": expected_effort,
        "adapter_metadata": {},
        "runtime_path": runtime_path,
        "runtime_source_path": context["runtime_path"],
        "runtime_executables": runtime_executables,
        "attestation": {"context_path": context_path, "context_sha256": context_sha256},
    })
    request["command"][0] = executables[args.provider]
    return request


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--context", required=True)
    parser.add_argument("--provider", required=True, choices=tuple(PROVIDER_COMMANDS))
    parser.add_argument("--mode", required=True, choices=("read-only", "workspace-write"))
    parser.add_argument("--workdir", required=True)
    parser.add_argument("--prompt-file", required=True)
    parser.add_argument("--model", default="")
    parser.add_argument("--effort", default="")
    parser.add_argument("--print-timeout", default="300s")
    parser.add_argument("--bootstrap-python", default="")
    parser.add_argument("--validate-context", action="store_true")
    args = parser.parse_args()
    try:
        if args.validate_context:
            context, _context_path, _context_sha256 = context_file(args.context)
            if context.get("provider") != args.provider:
                raise Blocked("attested context provider does not match adapter")
            executables, _runtime_path, _runtime_evidence = runtime_plan(context, args.provider)
            if not args.bootstrap_python or os.path.realpath(args.bootstrap_python) != executables["python3"]:
                raise Blocked("bootstrap python3 is not the attested runtime entry")
            return 0
        request = build(args)
    except Blocked as error:
        print("dhpk-cli-transport: BLOCKED: %s" % error, file=sys.stderr)
        return 65
    json.dump(request, sys.stdout, sort_keys=True, separators=(",", ":"))
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
