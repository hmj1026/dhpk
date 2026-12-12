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
layers every host shares, and not by parsing command text. The design is
general-purpose:

- No layer depends on one agent, IDE, orchestrator or terminal tool. Each
  works for any process an agent runs, whatever started it.
- No layer depends on one git platform or operating system. Each uses
  primitives that every platform has: files and permissions, git hooks, server
  branch protection plus CI, and OS process isolation or containers.
- The policy is one documented, tool-neutral file in the repository: protected
  paths, writable paths, credential mounts and network allowances. dhpk ships
  a reference implementation, but any project or tool can enforce the same
  file without dhpk.
- Host-specific configuration is allowed only as an optional supplement
  (layer 4).

The layers, from the most host-independent:

1. **Secrets absent from agent-readable paths.** Any workspace an agent works
   in, a checkout or a worktree made by any tool, carries no secret files.
   Secrets live in a secret store or outside the workspace and are injected at
   run time into the processes that need them. A dhpk check (a
   `bin/dhpk` subcommand runnable from any shell or CI) reports Protected
   Paths found in a workspace, so the rule does not rely on how the workspace
   was created.
2. **Commit policy enforced by git and the server.** Module checks move into a
   tracked, host-neutral git hook script. An explicit `dhpk setup` step
   installs it and chains any existing hook (husky, the pre-commit framework,
   `.git/hooks`) instead of overwriting `core.hooksPath`. The hook script is
   plain shell with no dhpk runtime, so any repository can adopt it. The git
   server's branch protection is the authority, with a pull or merge request
   required, no non-fast-forward push on the integration and release
   branches, and a required CI check. GitHub rulesets, GitLab protected
   branches, and Gitea branch protection all provide this. A local
   `--no-verify` then cannot land a change.
3. **OS confinement of the agent process, from one policy.** Two
   tool-neutral forms share the same policy file:
   - A generic launcher, `bin/dhpk run -- <command>`, wraps any command: any
     agent CLI, a script, or an interactive shell. It uses bubblewrap on
     Linux and WSL and `sandbox-exec` on macOS. It knows nothing about which
     agent it runs; per-agent needs (its own state directory and auth token)
     are plain policy entries.
   - A container, defined with the open Development Container
     specification. It covers agents embedded in an IDE, which a launcher
     cannot wrap, because any IDE that supports the specification opens the
     workspace inside it. It also covers operating systems the launcher does
     not, such as native Windows. Containers run on Linux, macOS and Windows,
     so this is the form that works everywhere. The launcher is the
     lightweight form where the OS supports it.

   Both allow writes only to the workspace, temp, and declared state and
   cache paths. They mount only the declared auth token of the agent in use,
   give `git push` an `ssh-agent` socket instead of key files, and give `gh`
   a scoped token. Other credentials and project `.env` files are not
   mounted.
4. **Host sandboxes as optional projections of the same policy.** Where a
   host has its own sandbox, the existing generators may write the policy
   into it, for example Claude Code `sandbox.filesystem.denyRead`, Codex
   `workspace-write` with exec rules, Cursor `sandbox.json`, or the AGY
   terminal sandbox. This is defence in depth only. A host without a
   projection still gets layers 1 to 3.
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
- The protection is the same for every agent, IDE and orchestrator, because
  it sits in the workspace contents, git, the server and the OS process, not
  in any one tool. A new host needs no dhpk change to be covered by layers 1
  to 3.
- An agent run outside both the launcher and a dev container gets layers 1
  and 2 only. The dhpk check can report that state, but cannot force it.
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
