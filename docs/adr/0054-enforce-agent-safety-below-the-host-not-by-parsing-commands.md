# Enforce agent safety below the host, not by parsing commands

Status: proposed (#1913). Accepting it supersedes the parser-expansion path of
[ADR 0046](0046-allowlist-command-shapes-for-guard-false-positives.md) and
[ADR 0053](0053-judge-each-read-operand-not-the-whole-command-shape.md).
[ADR 0037](0037-pre-exec-guards-judge-command-text-only.md) keeps its scope
boundary for whatever text check remains.

## Context

The **Pre-Exec Guards** read an agent's Bash command text before it runs and
decide whether it reads a credential, destroys data, or bypasses commit
checks. Bash has no bound on how one intent can be written, so the parser can
never be complete. Each fix closes one shape and opens a false block or a
bypass elsewhere:

- About 12,700 lines in `scripts/hooks/_lib/command_*.py` and
  `credential_*.py`; `command_git_gate.py` alone is 4,862 lines.
- About 40 guard issues in November and December 2026. #1665 measured guard
  blocks as 69% of avoidable tool failures.
- #1892 took eight review rounds. #1900 reached a fifth fix round, and its
  fourth and fifth rounds broke `grep -f *.txt` and `dd --version`.
- ADR 0037 already concedes that an interpreter code string and
  write-then-execute are out of reach of text inspection.

The guards are also Claude-only. #1915 found that every commit-time check
runs as a Claude Code PreToolUse hook. Codex, Cursor and AGY commits skip them
all, and only CI after the push applies.

dhpk ships to Claude Code, Codex, Cursor and AGY. A survey of their documents
(#1913) found that each runs agent shell commands in an OS sandbox that
confines writes to the workspace, but no single feature denies credential
reads on all four. Cursor's sandbox does not restrict reads, and its
`.cursorignore` does not cover the terminal.

## Decision

Agent safety is enforced by mechanisms that act on what a process does, at
layers every host shares, and not by parsing command text. The layers, from
the most host-independent:

1. **Secrets absent from agent-readable paths.** Agent worktrees carry no
   secrets: orca's `.worktreeinclude` already omits `.env`. Consumer guidance
   keeps secrets out of the checkout and injects them at run time from a
   secret store.
2. **Commit policy enforced by git and the server.** Module checks move into a
   tracked, host-neutral git hook script. An explicit `dhpk setup` step
   installs it and chains any existing hook (husky, the pre-commit framework,
   `.git/hooks`) instead of overwriting `core.hooksPath`. The branch ruleset
   (pull request required, no non-fast-forward push on develop, main and
   release branches) and the required CI check are the authority. A local
   `--no-verify` then cannot land a change.
3. **OS confinement from a dhpk launcher.** A launcher wraps each CLI agent
   process from one policy: bubblewrap on Linux and WSL, `sandbox-exec` on
   macOS. It allows writes only to the worktree, temp, and the agent's own
   state and caches. It mounts only the running agent's own auth token, gives
   `git push` an `ssh-agent` socket instead of key files, and gives `gh` a
   scoped token. It does not mount other credentials or project `.env` files.
4. **Host sandboxes as projections of the same policy.** The existing
   generators write the policy into each host's native configuration: Claude
   Code `sandbox.filesystem.denyRead`, Codex `workspace-write` with exec
   rules, Cursor `sandbox.json` with `failClosed` hooks, and the AGY terminal
   sandbox with `permissions.deny`. These supplement layer 3. They are the
   only confinement for IDE-embedded agents, which a launcher cannot wrap.
5. **A literal tripwire.** The text guards shrink to a few literal checks,
   such as `--no-verify` and `rm -rf /`, with no shell parsing. The fate of
   the existing parser code is decided after layers 1 to 4 are proven.

From the date of this decision, guard parser fixes are frozen. No issue that
widens or tightens the parser is taken. #1900 stays undelivered, and #1908
and the #1665 follow-ups stay paused.

## Consequences

- A credential read or a write outside the workspace fails in the kernel
  however the command is written, so the bypass and false-block trade-off of
  text parsing ends.
- The protection is the same on every host that runs through the launcher.
  IDE-embedded agents get the host sandbox only, which is weaker on Cursor for
  reads.
- `git push` and `gh` need deliberate credential plumbing: an `ssh-agent`
  socket and a scoped token. A tool that writes outside the worktree needs an
  explicit writable path in the policy.
- Consumers must run `dhpk setup` to get the commit hook. A consumer that
  skips it keeps CI as the only gate.
- Open questions, answered by the prototype (#1917) before this ADR is
  accepted:
  - whether each CLI starts and works under the launcher;
  - whether an outer bubblewrap conflicts with a host's own sandbox;
  - the Codex configuration key for denying reads;
  - Cursor's sandbox on WSL;
  - the AGY terminal sandbox default.
