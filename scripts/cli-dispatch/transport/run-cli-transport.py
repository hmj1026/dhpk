#!/usr/bin/env python3
"""Contained provider-neutral external CLI runner.

This internal entrypoint deliberately accepts a request file rather than a
prompt argument. Provider adapters own argv construction; this runner owns
validation, timeout observation, redaction, bounded evidence, and atomic
receipt/follow-up persistence.
"""
from __future__ import print_function

import argparse
import ctypes
import errno
import hashlib
import json
import os
import pwd
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid

FAILURE_CLASSES = frozenset((
    "CLI_UNAVAILABLE", "AUTHENTICATION_OR_MODEL_UNAVAILABLE",
    "QUOTA_OR_RATE_LIMIT", "SAFETY_OR_USER_DENIAL",
    "TASK_OR_SEMANTIC_FAILURE", "TIMEOUT_OR_INTERRUPTION",
))
TRANSPORT_PLACEHOLDERS = frozenset(("{prompt}", "{prompt_file}", "{transport_output}"))
CONTEXT_FIELDS = (
    "requested_role", "effective_role", "role_contract", "mode", "workdir",
    "prompt_file", "artifact_root", "receipt_path", "assigned_files",
    "report_only", "timeout_secs", "task_id", "attempt_id",
    "transport", "requested_model", "requested_effort", "prompt_evidence",
    "failure_class",
)
MAX_AUTHORITY = {
    "cli-worker": "workspace-write",
    "cli-reasoner": "read-only",
    "cli-reviewer": "read-only",
}
# A deprecated name: accepted as the requested role only, for its own provider.
ROLE_ALIASES = {
    "codex-worker": ("codex", "cli-worker"),
    "agy-worker": ("agy", "cli-worker"),
    "codex-reasoner": ("codex", "cli-reasoner"),
    "codex-reviewer": ("codex", "cli-reviewer"),
}
RETIRED_ROLES = {
    "codex-fast-worker": "codex-worker",
    "codex-deep-reasoner": "codex-reasoner",
    "agy-fast-worker": "agy-worker",
}
PROVIDER_ROLES = {
    "codex": frozenset(("cli-worker", "cli-reasoner", "cli-reviewer")),
    "agy": frozenset(("cli-worker",)),
    "grok": frozenset(("cli-worker", "cli-reasoner", "cli-reviewer")),
}
REDACTION = re.compile(r"(?i)(bearer\s+|basic\s+|api[_-]?key[=:]\s*|token[=:]\s*|access_token[=:]\s*|refresh_token[=:]\s*|oauth_token[=:]\s*|password[=:]\s*|secret[=:]\s*|client_secret[=:]\s*|credential[=:]\s*|authorization[=:]\s*(?:(?:bearer|basic)\s+)?|aws_secret_access_key[=:]\s*|cookie[=:]\s*)(?:([\"'])(?:\\.|(?!\2)[^\\\n])*\\?\2|([^\s]+))")
JSON_REDACTION = re.compile(r'(?i)("(?:api[_-]?key|token|access_token|refresh_token|oauth_token|password|secret|client_secret|credential|authorization|aws_secret_access_key|cookie)"\s*:\s*)"(?:\\.|[^"\\])*"')
TOKEN_REDACTION = re.compile(r"\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b")
PEM_REDACTION = re.compile(r"-----BEGIN [^-]+-----.*?-----END [^-]+-----", re.DOTALL)
ABSOLUTE_PATH = re.compile(r"(?<![A-Za-z0-9])/(?:[^\s'\"<>]+)")
# A sign before a slash can be the end of a word before an absolute path. So a directory of a path that stays
# visible ends with an ASCII letter or a digit, as text in Chinese has no space before a path, or is a whole `__name__`, `(group)` or `[id]`.
BRACKETS = r"\([\w.-]+\)|\[{1,2}[\w.-]+\]{1,2}"
DIRECTORY = r"(?:[\w.@+~%#$-]*[A-Za-z0-9]|__[A-Za-z0-9_]+__|" + BRACKETS + r")"
LAST_COMPONENT = r"(?:[\w.@+~%#$-]|" + BRACKETS + r")+"
RELATIVE_PATH = (r"(?<![^\s'\"<>`(:,;|=])(?=[A-Za-z0-9_.])(?:\./|" + DIRECTORY + r"/)"
                 r"(?:" + DIRECTORY + r"/)*(?:" + LAST_COMPONENT + r")?")
CAPTURE_LIMIT = 4096
# The end of stderr is kept in a larger buffer, so it can be redacted before the cut.
ERROR_TAIL_LIMIT = 64 * 1024
PEM_REMAINDER = re.compile(r"\A(?:(?!-----BEGIN ).)*?-----END [^-]+-----", re.DOTALL)
# Stricter rules for the error text of a CLI only. Each pattern is matched once per
# name or from a fixed start, which keeps a long line fast.
UNENDED_PEM = re.compile(r"-----BEGIN .*", re.DOTALL)
NAME_RUN = re.compile(r"[A-Za-z0-9_-]+")
SECRET_WORD = re.compile(r"(?i)key|token|secret|password|passwd|credential|authorization|cookie|bearer|basic")
ASSIGNMENT = re.compile(r"[\\\"'\]]*[ \t]*[:=]")
SCHEME_GAP = re.compile(r"[ \t]+(?=\S)")
QUOTE_GAP = re.compile(r"[\\\"']?[ \t]+(?=[\"'])")
QUOTED_VALUE = re.compile(r"([\"'])(?:\\.|(?!\1)[^\\])*\1?")
SESSIONS_PREFIX = os.path.join(".claude", "artifacts", "sessions", "")
UNATTRIBUTED_LIMIT = 50
PROMPT_LIMIT = 1024 * 1024


INTERRUPT_SIGNALS = (signal.SIGTERM, signal.SIGHUP, signal.SIGINT)
WAIT_STEP_SECS = 0.5
STREAM_WAIT_SECS = 10


class Blocked(Exception):
    pass


def canonical_digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def contained_file(root, value, label):
    absolute = os.path.abspath(value)
    parent = os.path.dirname(absolute)
    if not absolute.startswith(root + os.sep) or os.path.commonpath((root, absolute)) != root:
        raise Blocked("%s is outside the approved artifact root" % label)
    if os.path.exists(absolute) and os.path.islink(absolute):
        raise Blocked("%s is a symlink" % label)
    parent_real = os.path.realpath(parent)
    if parent_real != parent or not parent_real.startswith(root + os.sep) and parent_real != root:
        raise Blocked("%s parent is not contained without symlink traversal" % label)
    if not os.path.isdir(parent_real):
        raise Blocked("%s parent does not exist" % label)
    return absolute


def atomic_json_at(directory_fd, name, payload, discard_untrusted_collision=False):
    temporary = ".receipt-" + uuid.uuid4().hex
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory_fd)
    except OSError as error:
        raise Blocked("could not create immutable receipt temporary: %s" % error)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w") as handle:
            json.dump(payload, handle, sort_keys=True, separators=(",", ":"))
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        for attempt in range(4):
            try:
                # link(2) gives create-if-absent semantics inside the pinned
                # artifact-root descriptor. os.replace would allow replacement.
                os.link(temporary, name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd, follow_symlinks=False)
                break
            except OSError as error:
                if getattr(error, "errno", None) != 17:
                    raise Blocked("could not create immutable receipt target: %s" % error)
                if not discard_untrusted_collision or attempt == 3:
                    raise Blocked("immutable receipt target already exists")
                try:
                    # The caller only enables this after proving the target was
                    # absent before launch. Remove a provider-created name via
                    # the pinned directory, then retry create-if-absent.
                    os.unlink(name, dir_fd=directory_fd)
                except FileNotFoundError:
                    pass
                except OSError as collision_error:
                    raise Blocked("could not remove provider-created receipt collision: %s" % collision_error)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory_fd)
        except OSError:
            pass


def open_physical_directory(path, label, private=False):
    """Open every absolute-path component without following a symlink."""
    absolute = os.path.abspath(path)
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    descriptor = None
    try:
        descriptor = os.open(os.path.sep, flags)
        for component in [item for item in absolute.split(os.path.sep) if item]:
            child = os.open(component, flags, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
        info = os.fstat(descriptor)
        if not stat.S_ISDIR(info.st_mode):
            raise Blocked("%s must be a directory while pinned" % label)
        if private and (info.st_uid != os.getuid() or info.st_mode & 0o077):
            raise Blocked("%s must remain private while pinned" % label)
        return absolute, descriptor
    except Blocked:
        if descriptor is not None:
            os.close(descriptor)
        raise
    except OSError as error:
        if descriptor is not None:
            os.close(descriptor)
        raise Blocked("%s cannot be pinned: %s" % (label, error))


def open_pinned_child_directory(parent_fd, relative, label, private=False):
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    if relative in ("", "."):
        descriptor = os.dup(parent_fd)
    elif relative == ".." or relative.startswith(".." + os.sep):
        raise Blocked("%s is outside the pinned workdir" % label)
    else:
        descriptor = os.dup(parent_fd)
        try:
            for component in relative.split(os.sep):
                if not component or component in (".", ".."):
                    raise Blocked("%s path is invalid" % label)
                child = os.open(component, flags, dir_fd=descriptor)
                os.close(descriptor)
                descriptor = child
        except Exception:
            os.close(descriptor)
            raise
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISDIR(info.st_mode):
            raise Blocked("%s must be a directory while pinned" % label)
        if private and (info.st_uid != os.getuid() or info.st_mode & 0o077):
            raise Blocked("%s must remain private while pinned" % label)
        return descriptor
    except Exception:
        os.close(descriptor)
        raise


def pinned_artifact_root(path, workdir, workdir_fd):
    try:
        absolute = os.path.abspath(path)
        if os.path.commonpath((workdir, absolute)) != workdir:
            raise Blocked("artifact_root must be contained by workdir")
        relative = os.path.relpath(absolute, workdir)
        return absolute, open_pinned_child_directory(workdir_fd, relative, "artifact_root", private=True)
    except OSError as error:
        raise Blocked("artifact_root cannot be pinned: %s" % error)


def pinned_workdir(path):
    return open_physical_directory(path, "workdir")


def assert_pinned_workdir(path, descriptor):
    try:
        _current_path, current_fd = open_physical_directory(path, "workdir")
        pinned = os.fstat(descriptor)
        current = os.fstat(current_fd)
        os.close(current_fd)
    except (OSError, Blocked) as error:
        raise Blocked("workdir changed while provider ran: %s" % error)
    if current.st_dev != pinned.st_dev or current.st_ino != pinned.st_ino:
        raise Blocked("workdir changed while provider ran")


def assert_pinned_artifact_root(path, descriptor, workdir, workdir_fd):
    """Reject a post-launch artifact-root replacement before normal receipt publication."""
    try:
        current_workdir, current_workdir_fd = open_physical_directory(workdir, "workdir")
        pinned_workdir = os.fstat(workdir_fd)
        current_workdir_info = os.fstat(current_workdir_fd)
        os.close(current_workdir_fd)
        if (current_workdir_info.st_dev != pinned_workdir.st_dev or
                current_workdir_info.st_ino != pinned_workdir.st_ino):
            raise Blocked("workdir changed while provider ran")
        current_artifact_root, current_fd = open_physical_directory(path, "artifact_root", private=True)
        pinned = os.fstat(descriptor)
        current = os.fstat(current_fd)
        os.close(current_fd)
    except (OSError, Blocked) as error:
        raise Blocked("artifact_root changed while provider ran: %s" % error)
    if current.st_dev != pinned.st_dev or current.st_ino != pinned.st_ino:
        raise Blocked("artifact_root changed while provider ran")
    if os.path.commonpath((current_workdir, current_artifact_root)) != current_workdir:
        raise Blocked("artifact_root is no longer contained by workdir")


def private_temporary_directory(parent_fd):
    for _unused in range(32):
        name = ".cli-transport-" + secrets.token_hex(16)
        try:
            os.mkdir(name, 0o700, dir_fd=parent_fd)
            descriptor = os.open(name, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0), dir_fd=parent_fd)
            if os.fstat(descriptor).st_mode & 0o077:
                os.close(descriptor)
                raise Blocked("transport temporary directory is not private")
            return name, descriptor
        except FileExistsError:
            continue
        except OSError as error:
            raise Blocked("could not create private transport temporary directory: %s" % error)
    raise Blocked("could not allocate a unique transport temporary directory")


def assert_pinned_temporary(parent_fd, name, descriptor):
    try:
        current = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        pinned = os.fstat(descriptor)
    except OSError as error:
        raise Blocked("transport temporary directory changed while provider ran: %s" % error)
    if (not stat.S_ISDIR(current.st_mode) or stat.S_ISLNK(current.st_mode) or
            current.st_mode & 0o077 or current.st_dev != pinned.st_dev or current.st_ino != pinned.st_ino):
        raise Blocked("transport temporary directory changed while provider ran")


def remove_private_temporary(parent_fd, name, descriptor):
    try:
        for entry in os.listdir(descriptor):
            try:
                os.unlink(entry, dir_fd=descriptor)
            except OSError:
                pass
    finally:
        try:
            os.close(descriptor)
        finally:
            try:
                os.rmdir(name, dir_fd=parent_fd)
            except OSError:
                pass


def mkfifo_at(directory_fd, name, mode):
    """Create a FIFO relative to a pinned directory descriptor.

    Older macOS system Python exposes the descriptor-relative filesystem APIs
    except for ``os.mkfifo``.  Keep the same descriptor boundary by calling
    libc's ``mkfifoat`` rather than falling back to a path-based or cwd-based
    operation.
    """
    if os.mkfifo in getattr(os, "supports_dir_fd", ()):
        try:
            os.mkfifo(name, mode, dir_fd=directory_fd)
            return
        except NotImplementedError:
            pass
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        mkfifoat = libc.mkfifoat
    except (AttributeError, OSError) as error:
        raise OSError(errno.ENOSYS, "mkfifoat is unavailable: %s" % error)
    mkfifoat.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    mkfifoat.restype = ctypes.c_int
    result = mkfifoat(directory_fd, os.fsencode(name), mode)
    if result != 0:
        error_number = ctypes.get_errno() or errno.EIO
        raise OSError(error_number, os.strerror(error_number))


def report_pipe(directory_fd, directory_path):
    name = "provider-output"
    try:
        mkfifo_at(directory_fd, name, 0o600)
        reader = os.open(name, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0), dir_fd=directory_fd)
        os.set_blocking(reader, True)
        keepalive = os.open(name, os.O_WRONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0), dir_fd=directory_fd)
        return os.path.join(directory_path, name), reader, keepalive
    except OSError as error:
        raise Blocked("could not create bounded provider output stream: %s" % error)


def hide_paths(text, workdir):
    """Hide each absolute path, but keep one below the work directory as a relative path: a report names
    its evidence with it. What is attached to such a path and holds a slash can be a second path."""
    root = re.escape((workdir or "").rstrip("/"))
    patterns = ["(?P<relative>%s)" % RELATIVE_PATH, ABSOLUTE_PATH.pattern]
    if root:
        end = r"(?=/|\Z|[\s'\"<>:,;|=`)\]]|\.(?:\s|\Z))"
        patterns.insert(0, root + end + r"(?P<below>(?:/" + DIRECTORY + r"(?=/))*(?:/(?:" + LAST_COMPONENT + r")?)?)"
                        r"(?:(?P<sign>[^\s'\"<>/]*)(?!" + root + end + r")/[^\s'\"<>]*)?")

    def replace(match):
        found = match.groupdict()
        if found["relative"]:
            return match.group()
        below = found.get("below")
        if below is None or ".." in below.split("/"):
            return "[PRIVATE_PATH]"
        shown = below.lstrip("/") or "[PRIVATE_PATH]"
        return shown + ("" if found["sign"] is None else found["sign"] + "[PRIVATE_PATH]")
    text = re.sub("|".join(patterns), replace, text)
    return text.replace(workdir.rstrip("/"), "[PRIVATE_PATH]") if root else text


def redact_text(raw, workdir=None):
    text = raw.decode("utf-8", "replace")
    text = REDACTION.sub(r"\1[REDACTED]", text)
    text = JSON_REDACTION.sub(r'\1"[REDACTED]"', text)
    text = TOKEN_REDACTION.sub("[REDACTED]", text)
    text = PEM_REDACTION.sub("[REDACTED_PEM]", text)
    return hide_paths(text, workdir)


def redacted_metadata(value):
    try:
        raw = json.dumps(value, sort_keys=True, separators=(",", ":")).encode("utf-8")
    except (TypeError, ValueError):
        return {"redacted": "[INVALID_METADATA]"}
    if len(raw) > CAPTURE_LIMIT:
        return {"redacted": "[METADATA_EXCEEDS_CAPTURE_LIMIT]"}
    try:
        return json.loads(redact_text(raw))
    except ValueError:
        return {"redacted": "[INVALID_METADATA]"}


def redact_and_digest(raw, workdir=None):
    text = redact_text(raw, workdir)
    return canonical_digest({"capture": text[:CAPTURE_LIMIT]}), len(text) > CAPTURE_LIMIT


def redacted_capture(raw, workdir=None):
    return redact_text(raw, workdir)[:CAPTURE_LIMIT]


def hide_named_values(line):
    """Hide what follows a name of a secret on one line."""
    kept, done = [], 0
    for name in NAME_RUN.finditer(line):
        if name.start() < done or not SECRET_WORD.search(name.group()):
            continue
        rest = ASSIGNMENT.match(line, name.end())
        if not rest and name.group().lower().endswith(("bearer", "basic")):
            rest = SCHEME_GAP.match(line, name.end())
        if rest and line[rest.end():].strip():
            return "".join(kept) + line[done:rest.end()] + " [REDACTED]"
        gap = QUOTE_GAP.match(line, name.end())
        if gap:
            kept.append(line[done:gap.end()] + "[REDACTED]")
            done = QUOTED_VALUE.match(line, gap.end()).end()
    return "".join(kept) + line[done:]


def hide_opaque_run(match):
    """A long run of letters and digits can be a key of an unknown shape."""
    run = match.group()
    opaque = (len(run) >= 20 and re.search(r"[A-Za-z]", run) and re.search(r"[0-9]", run)
              and any(len(part) >= 16 for part in run.split("-")))
    return "[REDACTED]" if opaque else run


def redact_error_text(text):
    text = UNENDED_PEM.sub("[REDACTED_PEM]", text)
    text = "\n".join(hide_named_values(line) for line in text.split("\n"))
    return NAME_RUN.sub(hide_opaque_run, text)


def tail_text(tail):
    """The text of a kept end of a stream, and whether its start was dropped."""
    cut = len(tail) > ERROR_TAIL_LIMIT
    raw = bytes(tail[-ERROR_TAIL_LIMIT:])
    if cut:
        # The first line can have lost the label that marks its value as a secret.
        raw = raw.partition(b"\n")[2]
    text = raw.decode("utf-8", "replace")
    if cut:
        text = PEM_REMAINDER.sub("[REDACTED_PEM]", text)
    return text, cut


def redacted_end(tail, workdir=None):
    text, _cut = tail_text(tail)
    return redact_text(text.encode("utf-8"), workdir)[-CAPTURE_LIMIT:]


def error_report(tail, workdir=None):
    """The stderr lines that show how a failed CLI's stderr ended."""
    text, cut = tail_text(tail)
    text = redact_error_text(redact_text(text.encode("utf-8"), workdir))[-CAPTURE_LIMIT:]
    if not text.strip():
        if cut:
            return "dhpk-cli-transport: the last stderr line of the CLI is too long to show\n"
        return "dhpk-cli-transport: the CLI wrote no error text on stderr\n"
    heading = "dhpk-cli-transport: last stderr of the CLI (redacted, at most %d characters):\n" % CAPTURE_LIMIT
    return heading + text + ("" if text.endswith("\n") else "\n")


def snapshot(workdir, excluded_paths=()):
    result = {}
    excluded = tuple(os.path.abspath(item) for item in excluded_paths)
    def is_excluded(candidate):
        absolute = os.path.abspath(candidate)
        return any(absolute == item or absolute.startswith(item + os.sep) for item in excluded)
    for parent, dirs, files in os.walk(workdir):
        if is_excluded(parent):
            dirs[:] = []
            continue
        retained_dirs = []
        for name in dirs:
            candidate = os.path.join(parent, name)
            if is_excluded(candidate):
                continue
            retained_dirs.append(name)
        dirs[:] = retained_dirs
        for name in dirs + files:
            candidate = os.path.join(parent, name)
            try:
                info = os.lstat(candidate)
            except OSError:
                continue
            relative = os.path.relpath(candidate, workdir)
            if stat.S_ISLNK(info.st_mode):
                result[relative] = ("symlink", os.readlink(candidate), info.st_mtime_ns, info.st_ctime_ns)
            elif stat.S_ISDIR(info.st_mode):
                # A directory's mtime changes when the runner creates its own
                # contained files. File and new-directory entries still make
                # provider-created paths observable without treating that
                # bookkeeping as an out-of-scope write.
                result[relative] = ("directory", info.st_dev, info.st_ino)
            else:
                result[relative] = (
                    "entry", stat.S_IFMT(info.st_mode), info.st_dev, info.st_ino,
                    info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_nlink,
                )
    return result


def is_link(detail):
    """Whether a snapshot entry is a symlink or a file with more than one hard link."""
    return detail is not None and (detail[0] == "symlink" or (detail[0] == "entry" and detail[-1] > 1))


def linked_assigned_files(workdir, assigned):
    """Assigned names that are, or are reached through, a link; nothing is followed."""
    linked = []
    for name in assigned:
        path = workdir
        for part in name.split(os.sep):
            path = os.path.join(path, part)
            try:
                info = os.lstat(path)
            except OSError:
                break
            if stat.S_ISLNK(info.st_mode) or (not stat.S_ISDIR(info.st_mode) and info.st_nlink > 1):
                linked.append(name)
                break
    return sorted(linked)


def changed_outside_scope(before, after, assigned):
    """Changed names that are not assigned, or that changed into or as a link.

    A directory that the run creates to lead to an assigned name is in scope.
    A name in a non-normal form matches nothing, so it allows no directory.
    """
    allowed = set(assigned)
    parents = set()
    for name in allowed:
        parent = os.path.dirname(name) if name == os.path.normpath(name) else ""
        while parent:
            parents.add(parent)
            parent = os.path.dirname(parent)

    def in_scope(name):
        detail = after.get(name)
        if name in parents and name not in before and detail[0] == "directory":
            return True
        return name in allowed and not is_link(detail)

    return sorted(name for name in set(before) | set(after)
                  if before.get(name) != after.get(name) and not in_scope(name))


def split_changes(changed, after, mode):
    """Split changes into (fail the run, only recorded).

    A read-only CLI runs in a read-only sandbox, so no change can count against
    it. A writer run also only records a change below the session directory of
    dhpk, where hooks write logs, unless that path is now a link.
    """
    failing, recorded = [], []
    for name in changed:
        unattributed = mode == "read-only" or (name.startswith(SESSIONS_PREFIX) and not is_link(after.get(name)))
        (recorded if unattributed else failing).append(name)
    return failing, recorded


def read_attested_context(request):
    attestation = request.get("attestation")
    if not isinstance(attestation, dict):
        raise Blocked("runner request is missing attested caller context")
    path = attestation.get("context_path")
    expected_sha256 = attestation.get("context_sha256")
    if not isinstance(path, str) or not os.path.isabs(path) or not re.match(r"^[0-9a-f]{64}$", expected_sha256 or ""):
        raise Blocked("attested context binding is invalid")
    try:
        before = os.lstat(path)
        if not stat.S_ISREG(before.st_mode) or stat.S_ISLNK(before.st_mode) or before.st_mode & 0o077:
            raise Blocked("attested context must be a private regular non-symlink file")
        if before.st_uid != os.getuid():
            raise Blocked("attested context must be owned by the dispatching user")
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(descriptor, "rb") as handle:
            pinned = os.fstat(handle.fileno())
            if pinned.st_dev != before.st_dev or pinned.st_ino != before.st_ino:
                raise Blocked("attested context changed while opening")
            raw = handle.read()
    except OSError as error:
        raise Blocked("attested context is unavailable: %s" % error)
    if hashlib.sha256(raw).hexdigest() != expected_sha256:
        raise Blocked("attested context digest does not match")
    try:
        context = json.loads(raw.decode("utf-8"))
    except Exception as error:
        raise Blocked("attested context is invalid JSON: %s" % error)
    if not isinstance(context, dict) or context.get("schema") != "dhpk.cli.context.v1":
        raise Blocked("attested context schema is invalid")
    if context.get("provider") != request.get("provider"):
        raise Blocked("attested context provider does not match request")
    for field in CONTEXT_FIELDS:
        if context.get(field) != request.get(field):
            raise Blocked("attested context %s does not match request" % field)
    if context.get("runtime_path") != request.get("runtime_source_path"):
        raise Blocked("attested context runtime_path does not match request")
    return context


def file_sha256(path, label):
    try:
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(descriptor, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise Blocked("%s must be a regular file" % label)
            digest = hashlib.sha256()
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
            return digest.hexdigest()
    except OSError as error:
        raise Blocked("%s is unavailable: %s" % (label, error))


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
                raise Blocked("attested runtime executable is unavailable: %s" % error)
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


def attested_runtime_plan(context):
    source = context.get("runtime_path")
    if not isinstance(source, str) or not source:
        raise Blocked("attested context is missing restricted runtime_path")
    source_dirs = source.split(os.pathsep)
    if len(source_dirs) > 3 or any(not item or not os.path.isabs(item) for item in source_dirs):
        raise Blocked("attested runtime_path is invalid")
    workdir = context.get("workdir")
    if not isinstance(workdir, str):
        raise Blocked("attested context is missing workdir")
    for directory in source_dirs:
        try:
            info = os.stat(directory)
        except OSError as error:
            raise Blocked("attested runtime_path is unavailable: %s" % error)
        if os.path.realpath(directory) != directory or not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o022 or info.st_uid not in (0, os.getuid()):
            raise Blocked("attested runtime_path contains an untrusted directory")
        if inside_workdir(directory, workdir):
            raise Blocked("attested runtime_path contains a directory inside the work directory")
    locations, directories = {}, []
    for name in (context["provider"], "python3", "bash"):
        candidate = next((os.path.join(directory, name) for directory in source_dirs
                          if os.path.isfile(os.path.join(directory, name)) and os.access(os.path.join(directory, name), os.X_OK)), None)
        if not candidate:
            raise Blocked("attested runtime_path is missing named executable %s" % name)
        require_links_outside_workdir(candidate, name, workdir)
        if name == context["provider"]:
            require_real_cli(candidate, name)
        resolved = os.path.realpath(candidate)
        try:
            info = os.lstat(resolved)
        except OSError as error:
            raise Blocked("attested runtime executable is unavailable: %s" % error)
        if (not os.path.isfile(resolved) or not os.access(resolved, os.X_OK) or
                not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or
                info.st_mode & 0o022 or info.st_uid not in (0, os.getuid())):
            raise Blocked("attested runtime executable is invalid: %s" % name)
        locations[name] = resolved
        directory = os.path.dirname(resolved)
        if directory not in directories:
            directories.append(directory)
    evidence = {name: {"path": value, "sha256": file_sha256(value, "attested runtime executable")} for name, value in locations.items()}
    return locations, os.pathsep.join(directories), evidence


def restricted_runtime_path(request, context):
    locations, expected_path, evidence = attested_runtime_plan(context)
    if request.get("runtime_source_path") != context["runtime_path"] or request.get("runtime_path") != expected_path or request.get("runtime_executables") != evidence:
        raise Blocked("runtime request values do not match attested context")
    return expected_path, locations[context["provider"]]


def assert_attested_runtime_executable(path, evidence, name):
    try:
        info = os.lstat(path)
    except OSError as error:
        raise Blocked("attested runtime executable changed before launch: %s" % error)
    if (not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or
            info.st_mode & 0o022 or info.st_uid not in (0, os.getuid()) or
            file_sha256(path, "attested runtime executable") != evidence.get("sha256")):
        raise Blocked("attested runtime executable changed before launch: %s" % name)


def codex_command_validation(request, workdir, executable):
    expected = ["exec", "--skip-git-repo-check", "--sandbox", request["mode"],
                "-c", "approval_policy=never", "--cd", workdir]
    if request.get("requested_model"):
        expected.extend(("-m", request["requested_model"]))
    # An installed Codex takes the effort in one of two forms.
    effort_forms = [[]]
    if request.get("requested_effort") and request["requested_effort"] != "ultra":
        effort_forms = [["--effort", request["requested_effort"]],
                        ["-c", "model_reasoning_effort=" + request["requested_effort"]]]
    tail = ["--output-last-message", "{transport_output}", "-"]
    if request["command"] not in [[executable] + expected + form + tail for form in effort_forms]:
        raise Blocked("Codex command does not match the contained transport contract")


def agy_command_validation(request, workdir, executable):
    expected = ["--dangerously-skip-permissions", "--mode", "accept-edits",
                "--add-dir", workdir, "--model", request.get("requested_model"),
                "--print-timeout", "300s"]
    if request["command"] != [executable] + expected + ["-p", "{prompt}"]:
        raise Blocked("AGY command does not match the contained transport contract")
    if "{transport_output}" in request["command"]:
        raise Blocked("AGY command must not claim Codex output transport")


def grok_command_validation(request, workdir, executable):
    expected = ["--sandbox", "read-only" if request["mode"] == "read-only" else "workspace",
                "--always-approve", "--cwd", workdir, "--model", request.get("requested_model")]
    if request.get("requested_effort"):
        expected.extend(("--effort", request["requested_effort"]))
    expected.extend(("--no-subagents", "--no-memory", "--no-plan", "--disable-web-search", "--deny", "MCPTool",
                     "--output-format", "plain", "--verbatim", "--prompt-file", "{prompt_file}"))
    if request["command"] != [executable] + expected or request.get("requested_effort") == "ultra":
        raise Blocked("Grok command does not match the contained transport contract")


# By provider: transport, stdin mode, the refusal of another stdin mode, and the check of the command.
PROVIDER_COMMANDS = {
    "codex": ("codex-exec", "prompt", "Codex transport requires prompt stdin mode", codex_command_validation),
    "agy": ("agy-print", "agy-confirmation", "AGY transport requires confirmation stdin mode", agy_command_validation),
    "grok": ("grok-print", "prompt-file", "Grok transport requires prompt-file stdin mode", grok_command_validation),
}
# Grok loads the hooks and MCP servers of other Hosts from the project; these fixed values turn them off.
PROVIDER_ENVIRONMENT = {
    "grok": {
        "GROK_CLAUDE_HOOKS_ENABLED": "false", "GROK_CURSOR_HOOKS_ENABLED": "false",
        "GROK_CLAUDE_MCPS_ENABLED": "false", "GROK_CURSOR_MCPS_ENABLED": "false",
        "GROK_DISABLE_AUTOUPDATER": "1",
    },
}
# The plain output of Grok holds the text of all turns, so its report is the end of the output.
REPORT_AT_END = frozenset(("grok",))
GROK_TEMPORARY_ROOTS = ("/tmp", "/var/tmp")


def grok_home():
    return os.path.join(pwd.getpwuid(os.getuid()).pw_dir, ".grok")


def provider_environment(provider, private_home):
    """The variables of one run. Grok gets an empty home: it takes plugins from the Claude settings of the
    home directory, and their hooks write files that the task did not ask for, which fails a writer run."""
    fixed = PROVIDER_ENVIRONMENT.get(provider, {})
    return dict(fixed, HOME=private_home, GROK_HOME=grok_home()) if private_home else dict(fixed)


def make_private_home(provider):
    if provider != "grok":
        return None
    try:
        return tempfile.mkdtemp(prefix="dhpk-grok-home-")
    except OSError as error:
        raise Blocked("the private home of the run cannot be made: %s" % error)


def grok_writable_roots():
    """The directories that each sandbox profile of Grok lets a run write."""
    roots = list(GROK_TEMPORARY_ROOTS) + [grok_home()]
    if sys.platform == "darwin":
        try:
            # CS_DARWIN_USER_TEMP_DIR, which Python has no name for before 3.12.
            roots.append(os.confstr(65537))
        except (OSError, ValueError) as error:
            raise Blocked("the temporary directory of the user is unknown: %s" % error)
    return roots


def at_or_below(path, root):
    """True when path is root or below it, by file identity."""
    current = os.path.realpath(path)
    while True:
        if os.path.samefile(current, root):
            return True
        parent = os.path.dirname(current)
        if parent == current:
            return False
        current = parent


def require_enforced_sandbox(request, workdir):
    """Block a Grok run whose sandbox profile does not limit it."""
    if request["provider"] != "grok":
        return
    if sys.platform not in ("linux", "darwin"):
        raise Blocked("Grok enforces no sandbox profile on this system")
    if request["mode"] != "read-only":
        return
    for root in grok_writable_roots():
        try:
            permitted = os.path.exists(root) and (at_or_below(workdir, root) or at_or_below(root, workdir))
        except OSError as error:
            raise Blocked("the work directory cannot be compared with the temporary directories: %s" % error)
        if permitted:
            raise Blocked("a read-only Grok run needs a work directory apart from the temporary directories "
                          "and the Grok home; its sandbox permits writes there")


def provider_command_validation(request, workdir, executable):
    PROVIDER_COMMANDS[request["provider"]][3](request, workdir, executable)


def reject_reserved_transport_placeholders(request):
    for field in ("requested_model", "workdir"):
        value = request.get(field)
        if isinstance(value, str) and any(marker in value for marker in TRANSPORT_PLACEHOLDERS):
            raise Blocked("%s must not contain a reserved transport placeholder" % field)


def canonical_role(requested_role, mode, provider):
    if requested_role in RETIRED_ROLES:
        raise Blocked(f"retired role {requested_role} in 0.66.2; use {RETIRED_ROLES[requested_role]}; rollback 0.66.1")
    if mode not in ("read-only", "workspace-write"):
        raise Blocked("mode is invalid")
    role = requested_role
    if requested_role in ROLE_ALIASES:
        alias_provider, role = ROLE_ALIASES[requested_role]
        if provider != alias_provider:
            raise Blocked("effective role is not bound to provider")
    authority = MAX_AUTHORITY.get(role)
    if authority is None:
        raise Blocked("role contract role is unknown")
    if authority != mode:
        raise Blocked("role authority contradicts mode")
    return role


def role_validation(request):
    requested_role = request.get("requested_role")
    role = request.get("effective_role")
    expected_role = canonical_role(requested_role, request.get("mode"), request.get("provider"))
    if role != expected_role:
        raise Blocked("role labels must be canonicalized before the contained runner")
    provider_roles = PROVIDER_ROLES.get(request.get("provider"))
    if provider_roles is None or role not in provider_roles:
        raise Blocked("effective role is not bound to provider")
    contract = request.get("role_contract")
    if not isinstance(contract, dict) or contract.get("schema") != "dhpk.role-contract.v1":
        raise Blocked("role_contract must use dhpk.role-contract.v1")
    if set(contract) != set(("schema", "requested_role", "effective_role", "authority", "source_id", "evidence_sha256")):
        raise Blocked("role_contract contains unsupported fields")
    fields = {key: contract.get(key) for key in ("requested_role", "effective_role", "authority", "source_id")}
    if fields["requested_role"] != request.get("requested_role") or fields["effective_role"] != role:
        raise Blocked("role contract values do not match request")
    if fields["authority"] not in ("read-only", "workspace-write"):
        raise Blocked("role contract authority is invalid")
    if not re.match(r"^[a-z0-9][a-z0-9._-]*$", fields["source_id"] or ""):
        raise Blocked("role contract source_id is invalid")
    if contract.get("evidence_sha256") != canonical_digest(fields):
        raise Blocked("role contract digest does not match canonical fields")
    effective_maximum = MAX_AUTHORITY.get(role)
    if fields["authority"] != effective_maximum:
        raise Blocked("role contract authority exceeds or contradicts role maximum")
    if request["mode"] != fields["authority"]:
        raise Blocked("mode contradicts role authority")
    return contract


def stdin_payload(request, prompt):
    mode = request.get("stdin_mode")
    if mode in ("none", "prompt-file"):
        return b""
    if mode == "prompt":
        descriptor = os.open(prompt, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(descriptor, "rb") as handle:
            info = os.fstat(handle.fileno())
            evidence = request.get("prompt_evidence") or {}
            if not stat.S_ISREG(info.st_mode):
                raise Blocked("prompt_file must be a regular non-symlink file")
            payload = handle.read(PROMPT_LIMIT + 1)
        if evidence.get("path") != os.path.realpath(prompt) or evidence.get("dev") != info.st_dev or evidence.get("ino") != info.st_ino or evidence.get("sha256") != hashlib.sha256(payload).hexdigest():
            raise Blocked("prompt_file no longer matches its attested evidence")
        if len(payload) > PROMPT_LIMIT:
            raise Blocked("prompt exceeds the bounded stdin limit")
        return payload
    if mode == "agy-confirmation":
        return b"Y\n"
    raise Blocked("stdin_mode must be one of none, prompt, prompt-file, or agy-confirmation")


def private_prompt_file(request, prompt, temporary_fd, temporary):
    """Write the attested prompt bytes to a private file, so the CLI cannot read a later change of prompt_file."""
    payload = stdin_payload(dict(request, stdin_mode="prompt"), prompt)
    descriptor = os.open("provider-prompt", os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600, dir_fd=temporary_fd)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(payload)
    return os.path.join(temporary, "provider-prompt")


def validate(request):
    if request.get("schema") != "dhpk.cli.request.v1":
        raise Blocked("request schema must be dhpk.cli.request.v1")
    provider = request.get("provider")
    if not isinstance(provider, str) or provider not in PROVIDER_COMMANDS:
        raise Blocked("provider is invalid")
    transport, stdin_mode, stdin_refusal = PROVIDER_COMMANDS[provider][:3]
    if not isinstance(request.get("task_id"), str) or not request["task_id"] or not isinstance(request.get("attempt_id"), str) or not request["attempt_id"]:
        raise Blocked("task_id and attempt_id are required")
    if not isinstance(request.get("assigned_files"), list) or any(not isinstance(name, str) or not name or "\0" in name or os.path.isabs(name) or ".." in name.split(os.sep) for name in request["assigned_files"]):
        raise Blocked("assigned_files must be bounded repository-relative paths")
    if not isinstance(request.get("timeout_secs"), int) or request["timeout_secs"] < 0:
        raise Blocked("timeout_secs must be a non-negative integer")
    if request.get("report_only") is not True:
        raise Blocked("report_only must be explicitly true")
    if request.get("transport") not in [row[0] for row in PROVIDER_COMMANDS.values()]:
        raise Blocked("transport is invalid")
    if request["transport"] != transport:
        raise Blocked("transport does not match provider")
    if request.get("requested_model") is not None and (not isinstance(request.get("requested_model"), str) or len(request["requested_model"]) > 160 or "\x00" in request["requested_model"]):
        raise Blocked("requested_model is invalid")
    if request.get("requested_effort") not in (None, "low", "medium", "high", "xhigh", "max", "ultra"):
        raise Blocked("requested_effort is invalid")
    if request.get("failure_class") is not None and request.get("failure_class") not in FAILURE_CLASSES:
        raise Blocked("failure_class is invalid")
    reject_reserved_transport_placeholders(request)
    if not isinstance(request.get("adapter_metadata") or {}, dict):
        raise Blocked("adapter_metadata is invalid")
    if not isinstance(request.get("command"), list) or not request["command"] or any(not isinstance(value, str) or not value for value in request["command"]):
        raise Blocked("adapter command must be a non-empty argv list")
    context = read_attested_context(request)
    runtime_path, executable = restricted_runtime_path(request, context)
    workdir, workdir_fd = pinned_workdir(request.get("workdir", ""))
    try:
        artifact_root, artifact_fd = pinned_artifact_root(request.get("artifact_root", ""), workdir, workdir_fd)
    except Exception:
        os.close(workdir_fd)
        raise
    try:
        receipt_path = contained_file(artifact_root, request.get("receipt_path", ""), "receipt_path")
        if os.path.dirname(receipt_path) != artifact_root:
            raise Blocked("receipt_path must be directly contained by artifact_root")
    except Exception:
        os.close(artifact_fd)
        os.close(workdir_fd)
        raise
    try:
        prompt = request.get("prompt_file", "")
        try:
            prompt_info = os.lstat(prompt)
        except OSError as error:
            raise Blocked("prompt_file is unavailable: %s" % error)
        if not stat.S_ISREG(prompt_info.st_mode) or stat.S_ISLNK(prompt_info.st_mode):
            raise Blocked("prompt_file must be a regular non-symlink file")
        if request.get("stdin_mode") not in ("none", "prompt", "prompt-file", "agy-confirmation"):
            raise Blocked("stdin_mode must be explicit and bounded")
        if request["stdin_mode"] != stdin_mode:
            raise Blocked(stdin_refusal)
        provider_command_validation(request, workdir, executable)
        contract = role_validation(request)
        return workdir, artifact_root, receipt_path, prompt, contract, runtime_path, workdir_fd, artifact_fd
    except Exception:
        os.close(artifact_fd)
        os.close(workdir_fd)
        raise


def receipt(request, status, interrupted=False, **extra):
    result = {
        "schema": "dhpk.cli.receipt.v1", "status": status,
        "requested_provider": request.get("provider"), "effective_provider": request.get("provider"),
        "provider": request.get("provider"),
        "requested_role": request.get("requested_role"), "effective_role": request.get("effective_role"),
        "requested_transport": request.get("transport"), "effective_transport": request.get("transport"),
        "transport": request.get("transport"), "mode": request.get("mode"), "task_id": request.get("task_id"),
        "attempt_id": request.get("attempt_id"), "launch_id": uuid.uuid4().hex,
        "requested_model": request.get("requested_model"), "requested_effort": request.get("requested_effort"),
        "failure_class": request.get("failure_class") or ("TIMEOUT_OR_INTERRUPTION" if status == "TIMEOUT" or interrupted else None),
        "effective_model": "unknown", "effective_effort": "unknown", "model_evidence": "unavailable",
        "verification": "not-run", "verified_timeout": False,
        "exit_code": None, "timeout_secs": request.get("timeout_secs"), "enforced_timeout": False,
        "report_present": False, "report_sha256": None,
        "assigned_scope_sha256": canonical_digest(sorted(request.get("assigned_files") or [])),
        "adapter_metadata": redacted_metadata(request.get("adapter_metadata") or {}),
    }
    result.update(extra)
    return result


def persist(request, artifact_fd, receipt_path, payload, discard_untrusted_collision=False):
    follow = {"schema": "dhpk.cli.follow-up.v1", "receipt_launch_id": payload["launch_id"], "terminal_status": payload["status"], "immutable": True}
    # Keep the follow-up record inside the one immutable receipt. Two sibling
    # files cannot be committed atomically without risking an orphan if the
    # second link fails.
    payload["follow_up"] = {"record": follow, "sha256": canonical_digest(follow)}
    atomic_json_at(artifact_fd, os.path.basename(receipt_path), payload, discard_untrusted_collision)


def drain_bounded(handle, destination, tail=None):
    # A buffered `read` returns only with all its bytes or at the end of the stream, and a stream that is still
    # held has no end: a short report would never arrive.
    read = getattr(handle, "read1", handle.read)
    try:
        while True:
            chunk = read(8192)
            if not chunk:
                return
            if tail is not None:
                # One byte over the limit tells the reader that the start was dropped.
                tail.extend(chunk)
                del tail[:-(ERROR_TAIL_LIMIT + 1)]
            if len(destination) < CAPTURE_LIMIT + 1:
                destination.extend(chunk[:CAPTURE_LIMIT + 1 - len(destination)])
    finally:
        handle.close()


def process_group_has_live_members(group_id):
    """Return true only while a process group has a non-zombie member.

    Linux can retain a killed descendant as a zombie briefly after its leader
    has been reaped.  `killpg(group_id, 0)` treats that already-terminated
    process as group liveness, so inspect `/proc` when available.  If the
    process table cannot be inspected, retain the conservative signal probe.
    """
    try:
        members = os.listdir("/proc")
    except OSError:
        try:
            os.killpg(group_id, 0)
        except OSError:
            return False
        return True
    for member in members:
        if not member.isdigit():
            continue
        try:
            with open(os.path.join("/proc", member, "stat"), "r") as handle:
                fields = handle.read().rsplit(")", 1)[1].split()
            if len(fields) >= 3 and fields[0] != "Z" and int(fields[2]) == group_id:
                return True
        except (OSError, IndexError, ValueError):
            continue
    return False


class Interruption:
    """The first signal that asks the runner to stop.

    The handler only records it. The CLI is in a session of its own, so the signal does not reach it: the
    runner has to end it, and an exception from a handler could skip that or the removal of a private file.
    """

    def __init__(self):
        self.number = None
        for number in INTERRUPT_SIGNALS:
            # A caller that ignores a signal, such as nohup, wants the run to go on.
            if signal.getsignal(number) != signal.SIG_IGN:
                signal.signal(number, self.record)

    def record(self, number, _frame):
        if self.number is None:
            self.number = int(number)


def wait_for_provider(process, timeout_secs, interruption):
    """Wait for the end of the CLI, its deadline or a signal: "ended", "timeout" or "interrupted"."""
    deadline = time.monotonic() + timeout_secs if timeout_secs else None
    while True:
        step = WAIT_STEP_SECS if deadline is None else min(WAIT_STEP_SECS, max(deadline - time.monotonic(), 0))
        try:
            process.wait(timeout=step)
            return "ended" if interruption.number is None else "interrupted"
        except subprocess.TimeoutExpired:
            if interruption.number is not None:
                return "interrupted"
            if deadline is not None and time.monotonic() >= deadline:
                return "timeout"


def stream_thread(target, *arguments):
    # A process that left the group of the CLI can hold a stream for as long as it likes. As a daemon, the
    # thread of that stream does not keep the runner alive.
    return threading.Thread(target=target, args=arguments, daemon=True)


def join_streams(threads):
    """Give the threads one time limit together, and return True when all of them ended."""
    deadline = time.monotonic() + 5
    for thread in threads:
        thread.join(max(deadline - time.monotonic(), 0))
    return not any(thread.is_alive() for thread in threads)


def wait_for_streams(threads, interruption):
    """A child of the CLI can hold a stream after the CLI ended. True when a signal came during that wait."""
    deadline = time.monotonic() + STREAM_WAIT_SECS
    while (interruption.number is None and time.monotonic() < deadline
           and any(thread.is_alive() for thread in threads)):
        time.sleep(0.02)
    return interruption.number is not None


def tell(text):
    """Write a diagnostic. A Host that ended can have closed the pipe, and the receipt must still be written."""
    try:
        sys.stderr.write(text)
        sys.stderr.flush()
    except OSError:
        # The flush at the exit would fail again and change the exit status.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stderr.fileno())


def end_provider_group(process, cause):
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except OSError:
        process.kill()
    try:
        process.wait(timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        raise Blocked("provider did not terminate after %s" % cause)
    deadline = time.monotonic() + 5
    while process_group_has_live_members(process.pid) and time.monotonic() < deadline:
        time.sleep(0.02)
    if process_group_has_live_members(process.pid):
        raise Blocked("provider process group did not terminate after %s" % cause)


def write_stdin(handle, payload):
    try:
        if payload:
            handle.write(payload)
            handle.flush()
    except OSError:
        pass
    finally:
        handle.close()


def read_private_request(path, opened=None):
    # `opened`, when given, receives the (st_dev, st_ino) of the file actually
    # opened, so a caller can later remove exactly that file and nothing else.
    try:
        before = os.lstat(path)
        if not stat.S_ISREG(before.st_mode) or stat.S_ISLNK(before.st_mode) or before.st_mode & 0o077 or before.st_uid != os.getuid():
            raise Blocked("request file must be a private regular non-symlink file")
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(descriptor, "rb") as handle:
            pinned = os.fstat(handle.fileno())
            if pinned.st_dev != before.st_dev or pinned.st_ino != before.st_ino:
                raise Blocked("request file changed while opening")
            if opened is not None:
                opened.append((pinned.st_dev, pinned.st_ino))
            return json.loads(handle.read().decode("utf-8"))
    except Blocked:
        raise
    except (OSError, ValueError) as error:
        raise Blocked("request file is invalid: %s" % error)


def consume_request_file(path, opened):
    """Unlink `path` only if it is still the regular file that was opened."""
    if not opened:
        return
    try:
        current = os.lstat(path)
        if not stat.S_ISREG(current.st_mode) or (current.st_dev, current.st_ino) != opened[0]:
            return
        os.unlink(path)
    except FileNotFoundError:
        return
    except OSError as error:
        print("dhpk-cli-transport: could not remove request file %s (errno %s)" % (path, error.errno), file=sys.stderr)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True)
    # The shell adapters exec this runner, so their EXIT trap never fires. With
    # this flag the runner removes the (possibly prompt-bearing) request file as
    # soon as it has been read, on every path including a rejected request.
    parser.add_argument("--consume-request", action="store_true")
    args = parser.parse_args()
    interruption = Interruption()
    try:
        opened = []
        try:
            request = read_private_request(args.request, opened)
        finally:
            if args.consume_request:
                consume_request_file(args.request, opened)
    except Blocked as error:
        print("dhpk-cli-transport: BLOCKED: %s" % error, file=sys.stderr)
        return 64
    receipt_path = None
    workdir_fd = None
    artifact_fd = None
    contract = None
    receipt_target_was_absent = False
    try:
        workdir, artifact_root, receipt_path, prompt, contract, runtime_path, workdir_fd, artifact_fd = validate(request)
        if os.path.lexists(receipt_path):
            raise Blocked("immutable receipt target already exists")
        receipt_target_was_absent = True
        require_enforced_sandbox(request, workdir)
        linked = linked_assigned_files(workdir, request["assigned_files"])
        if linked:
            raise Blocked("assigned files must not be a link or be reached through one: %s" % ", ".join(linked))
        before = snapshot(workdir)
        temporary_name, temporary_fd = private_temporary_directory(artifact_fd)
        temporary = os.path.join(artifact_root, temporary_name)
        try:
            report_capture = bytearray()
            report_thread = None
            report_keepalive = None
            provider_output = None
            if any("{transport_output}" in value for value in request["command"]):
                provider_output, report_reader, report_keepalive = report_pipe(temporary_fd, temporary)
                report_thread = stream_thread(drain_bounded, os.fdopen(report_reader, "rb", 0), report_capture)
                report_thread.start()
            command = list(request["command"])
            if provider_output is not None:
                command[command.index("{transport_output}")] = provider_output
            if "{prompt}" in command:
                prompt_request = dict(request)
                prompt_request["stdin_mode"] = "prompt"
                prompt_bytes = stdin_payload(prompt_request, prompt)
                if len(prompt_bytes) > PROMPT_LIMIT:
                    raise Blocked("prompt exceeds the bounded argv limit")
                prompt_text = prompt_bytes.decode("utf-8", "replace")
                command[command.index("{prompt}")] = prompt_text
            if "{prompt_file}" in command:
                command[command.index("{prompt_file}")] = private_prompt_file(request, prompt, temporary_fd, temporary)
            stdin = stdin_payload(request, prompt)
            started = time.time()
            runtime_env = {"PATH": runtime_path, "HOME": pwd.getpwuid(os.getuid()).pw_dir}
            private_home = make_private_home(request["provider"])
            runtime_env.update(provider_environment(request["provider"], private_home))
            process = ending = None
            left_holder = False
            streams = []
            try:
                def enter_pinned_workdir():
                    os.fchdir(workdir_fd)
                assert_attested_runtime_executable(
                    command[0], request["runtime_executables"][request["provider"]], request["provider"],
                )
                if interruption.number is not None:
                    raise Blocked("signal %d ended the run before the CLI started" % interruption.number)
                process = subprocess.Popen(command, cwd=None, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE, start_new_session=True, env=runtime_env, preexec_fn=enter_pinned_workdir)
                output_capture, output_tail, error_capture, error_tail = bytearray(), bytearray(), bytearray(), bytearray()
                stdout_thread = stream_thread(drain_bounded, process.stdout, output_capture, output_tail)
                stderr_thread = stream_thread(drain_bounded, process.stderr, error_capture, error_tail)
                stdin_thread = stream_thread(write_stdin, process.stdin, stdin)
                stdout_thread.start(); stderr_thread.start(); stdin_thread.start()
                streams = [thread for thread in (stdin_thread, stdout_thread, stderr_thread, report_thread) if thread]
                ending = wait_for_provider(process, request["timeout_secs"], interruption)
                if ending == "ended":
                    if report_keepalive is not None:
                        # The end of the last writer is the end of the report.
                        os.close(report_keepalive)
                        report_keepalive = None
                    if wait_for_streams(streams, interruption):
                        ending = "interrupted"
                    elif any(thread.is_alive() for thread in streams):
                        # The runner would wait for what the CLI left behind without a limit.
                        left_holder = True
                        end_provider_group(process, "the end of the CLI")
                timed_out = ending == "timeout"
                if ending != "ended":
                    end_provider_group(process, "timeout" if timed_out else "signal %d" % interruption.number)
            except OSError as error:
                raise Blocked("provider command could not start: %s" % error)
            finally:
                if private_home:
                    shutil.rmtree(private_home, ignore_errors=True)
                if report_keepalive is not None:
                    os.close(report_keepalive)
                    report_keepalive = None
                if not join_streams(streams):
                    tell("dhpk-cli-transport: a process outside the group of the CLI still holds its output, and was not ended\n")
                elif left_holder:
                    tell("dhpk-cli-transport: processes that the CLI left behind held its output, and were ended\n")
            output, errors = bytes(output_capture), bytes(error_capture)
            elapsed = round(time.time() - started, 3)
            report = bytes(report_capture) if report_thread is not None else output
            report_text = (redacted_end(output_tail, workdir) if request["provider"] in REPORT_AT_END
                           else redacted_capture(report, workdir))
            if report and not report_text.strip():
                # No report means no success. A kept end of one cut line could show a part of a secret.
                kept = output_tail if request["provider"] in REPORT_AT_END else report
                tell("dhpk-cli-transport: the report %s\n" % (
                    "has no complete line in its kept end" if kept.strip() else "is blank"))
                report = b""
            output_digest, output_truncated = redact_and_digest(output, workdir)
            error_digest, error_truncated = redact_and_digest(errors, workdir)
            if process.returncode != 0 or not report:
                tell(error_report(error_tail, workdir))
            assert_pinned_workdir(workdir, workdir_fd)
            assert_pinned_temporary(artifact_fd, temporary_name, temporary_fd)
            after = snapshot(workdir, (temporary,))
            outside, unattributed = split_changes(
                changed_outside_scope(before, after, request["assigned_files"]), after, request["mode"])
            temporary_entries = snapshot(temporary)
            allowed_temp_entries = set(("provider-output", "provider-prompt"))
            unsafe_temporary_entries = sorted(name for name, detail in temporary_entries.items()
                                              if name not in allowed_temp_entries or detail[0] in ("symlink", "directory") or (detail[0] == "entry" and detail[-1] > 1))
            if unsafe_temporary_entries:
                outside = sorted(set(outside) | set(".cli-transport/" + name for name in unsafe_temporary_entries))
            interrupted = interruption.number is not None and not timed_out
            if interrupted and ending == "ended":
                end_provider_group(process, "signal %d" % interruption.number)
            if timed_out:
                status, exit_code = "TIMEOUT", 124
            elif interrupted:
                status, exit_code = "FAILED", 128 + interruption.number
                tell("dhpk-cli-transport: signal %d ended the run\n" % interruption.number)
            elif outside:
                status, exit_code = "FAILED", getattr(process, "returncode", 1) or 1
            elif process.returncode == 0 and report:
                status, exit_code = "SUCCEEDED", 0
            elif process.returncode == 0:
                status, exit_code = "FAILED", 1
            else:
                status, exit_code = "FAILED", process.returncode or 1
            payload = receipt(request, status, interrupted=interrupted, role_contract=contract, exit_code=exit_code,
                timeout_secs=request["timeout_secs"], enforced_timeout=timed_out, verified_timeout=timed_out, elapsed_secs=elapsed,
                stdin_mode=request["stdin_mode"],
                stdout_sha256=output_digest, stderr_sha256=error_digest,
                report_present=bool(report), report_sha256=canonical_digest({"capture": report_text}),
                capture_truncated=output_truncated or error_truncated or len(report) > CAPTURE_LIMIT, out_of_scope_paths=outside,
                unattributed_paths=unattributed[:UNATTRIBUTED_LIMIT], unattributed_count=len(unattributed))
            assert_pinned_artifact_root(artifact_root, artifact_fd, workdir, workdir_fd)
            persist(request, artifact_fd, receipt_path, payload)
            if unattributed:
                tell("dhpk-cli-transport: %d changed path(s) did not fail the run; see unattributed_paths in the receipt\n" % len(unattributed))
            if status == "SUCCEEDED" and report:
                sys.stdout.write(report_text)
            return exit_code
        finally:
            remove_private_temporary(artifact_fd, temporary_name, temporary_fd)
    except Blocked as error:
        if receipt_path and artifact_fd is not None:
            try:
                assert_pinned_artifact_root(request.get("artifact_root", ""), artifact_fd, request.get("workdir", ""), workdir_fd)
                persist(request, artifact_fd, receipt_path, receipt(
                    request, "BLOCKED", role_contract=contract, exit_code=65,
                    timeout_secs=request.get("timeout_secs"), enforced_timeout=False, verified_timeout=False,
                    reason=redact_text(str(error).encode("utf-8"), request.get("workdir")),
                ), discard_untrusted_collision=receipt_target_was_absent)
            except Exception:
                pass
        tell("dhpk-cli-transport: BLOCKED: %s\n" % redact_text(str(error).encode("utf-8"), request.get("workdir")))
        return 65
    finally:
        if workdir_fd is not None:
            os.close(workdir_fd)
        if artifact_fd is not None:
            os.close(artifact_fd)


if __name__ == "__main__":
    sys.exit(main())
