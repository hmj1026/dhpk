# Hooks cache Python bytecode in the package

Status: accepted

## Context

Every non-trivial Bash command ran `python3 -B scripts/hooks/_lib/command_gate.py`
from the pre-bash hooks. Issue [#1702](https://github.com/hmj1026/dhpk/issues/1702)
measured the cost of the `-B` flag:

- With `-B` Python never writes bytecode, so each call recompiles about 11k
  lines of `_lib/*.py`: roughly 150-250 ms per gate call, against 48-55 ms
  with a warm `__pycache__`. The first call with a cache is not slower.
- `-B` came from commit 1675e665 (#1206) with no stated reason and no ADR, and
  was copied unchanged by later hooks.
- `-B` only stops Python from writing bytecode. Python still reads an existing
  `.pyc`: a tampered `.pyc` with a matching header was executed under `-B`. The
  flag therefore protects nothing; anyone who can write the plugin directory
  can already edit the `.py` source.

## Decision

The four hook call sites drop `-B`: `pre-bash-dispatch.sh`,
`pre-bash-guard.sh`, `pretool-git-gate.sh`, and `_lib/command-inspect.sh`.
Hook Python runs isolated without `site` (`python3 -I -S`). Python still
caches bytecode in the installed plugin's `scripts/hooks/_lib/__pycache__`;
`-I` does not imply `-B`.

When `_lib` is not writable, the import system swallows the write error and
Python compiles in memory, so the verdict is unchanged and only the speed
benefit is lost. Package fingerprint, inventory, and artifact walkers already
skip bytecode, and `scripts/build/parity.js` skips it as part of this change.

## Considered Options

- Keep `-B`. Rejected: it costs about 100-200 ms on every gate call and gives
  no protection, because an existing `.pyc` is still read.
- Set `PYTHONPYCACHEPREFIX` to a cache directory outside the package.
  Rejected: the first call took 294-364 ms and the setting moves stdlib
  bytecode into a user-writable directory.
- Ship `.pyc` files in the package. Rejected: bytecode is tied to the Python
  minor version, and generated surfaces would carry binary artifacts.
- Precompile at install time. Rejected: the Host owns plugin installation and
  dhpk has no install step to hook for the Claude Code package.

## Consequences

Python now writes into the Host-managed plugin snapshot on the first
non-trivial command. A `.pyc` with a valid header but a damaged body makes the
gate exit non-zero with `credential inspection failure: runtime`, so the Bash
call is blocked (fail-closed); a damaged header is ignored and the module is
recompiled. Because the same gate also blocks the cleanup command, the remedy
is to delete `scripts/hooks/_lib/__pycache__` from a terminal outside the
agent. Python creates `__pycache__` with the process umask, not with the mode
of `_lib`, so the gate tightens its umask to at least `022` before importing
its modules; group and others can never write the bytecode it loads. Hook
Python runs isolated: [#1703](https://github.com/hmj1026/dhpk/issues/1703)
added `-I`, and [#1723](https://github.com/hmj1026/dhpk/issues/1723) added
`-S` and the remaining launches. Test runs still
precompile once per run (`tests/_lib/hook-bytecode.js`) because a fresh CI
checkout has no cache and parallel workers would otherwise race to compile.

A package directory that hooks run from therefore accumulates
`_lib/__pycache__`: a checkout whose `dist/plugin` is loaded by a running
session holds bytecode there within seconds of any Bash call. The Portable Core
provenance validation lists every file and does not skip bytecode on purpose,
because it is the release gate and a release artifact that contains bytecode
must fail it. Tests that validate `dist/plugin` therefore validate a
bytecode-free export of it (`scripts/lib/portable-core-export.js`), so they pass
whether or not the live directory holds bytecode
([#1850](https://github.com/hmj1026/dhpk/issues/1850)).

The local pre-tag package gate validates the same export when `CI` is not set.
The CI release gate validates the real directory. A release artifact that
contains bytecode still fails.
