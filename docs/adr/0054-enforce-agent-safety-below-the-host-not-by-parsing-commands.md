# Enforce agent safety below the host, not by parsing commands

Status: proposed (#1913). Accepting it supersedes the parser-expansion path of
[ADR 0046](0046-allowlist-command-shapes-for-guard-false-positives.md) and
[ADR 0053](0053-judge-each-read-operand-not-the-whole-command-shape.md).
[ADR 0037](0037-pre-exec-guards-judge-command-text-only.md) keeps its scope
boundary for whatever text check remains. It is accepted only when the policy
schema is published and the open questions below have prototype evidence.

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
all, and only CI after the push applies. Server branch protection covers
`develop` only, with no pull-request or force-push rule.

dhpk ships to Claude Code, Codex, Cursor and AGY. Each runs agent shell
commands in an OS sandbox that confines writes, but no single host feature
denies credential reads on all four (#1913). A throwaway bubblewrap launcher
(#1917) wrapped all four CLIs on WSL2: each started and worked, a canary
secret stayed unreadable, writes outside the worktree failed, and no host
sandbox conflicted with the outer one. Its per-agent needs were plain data
(state directories and the agent's own token).

## Decision

Agent safety is enforced by mechanisms that act on what a process does, at
layers every host shares, and not by parsing command text.

### Principles

- **No tool dependence.** No layer depends on one agent, IDE, orchestrator or
  terminal tool. Each works for any process an agent runs, whatever started
  it.
- **No platform dependence.** No layer depends on one git platform or
  operating system. Each uses primitives every platform has: files and
  permissions, git hooks, server branch protection plus CI, and OS process
  isolation or containers.
- **Specification first.** The normative rules are a policy specification
  that any project or tool can implement. dhpk ships a reference
  implementation (`bin/dhpk`); nothing in a layer requires it.
- **Host features are optional.** Host-specific configuration is defence in
  depth only (layer 4).

### Policy specification

The policy has two parts:

- A **repository policy**, a versioned file in the repository (name and
  format fixed by the schema). It declares protected paths, writable paths,
  network destinations, and capabilities such as `git-push` or `forge-api`.
- A **local profile**, untracked and per user. It maps capabilities to host
  resources: an agent's state and token directory, a key or socket, cache
  paths.

The schema is versioned and fixes these rules:

- glob dialect, the base of relative paths, `~` and symlink resolution
  (symlinks resolve to their target before matching), case handling, and
  per-OS paths;
- reads outside the workspace are denied unless declared, and writes are
  allowed only to declared paths;
- a deny wins over an allow, and a malformed or unsupported rule is rejected;
- the repository policy can only narrow what the local profile grants, and
  the policy in force is read from outside the worker's writable paths;
- inherited environment variables are cleared except declared names.

A shared conformance suite of allow and deny fixtures covers these rules. A
second implementation must pass it without dhpk.

### Layers

From the most host-independent:

1. **Secrets absent from agent-readable paths.** Any workspace an agent works
   in carries no secret files. Secrets live in a secret store or outside the
   workspace and are injected at run time into the processes that need them. A
   workspace check, runnable from any shell or CI, reports protected paths in
   the working tree. It also reports secrets in git history and refuses
   protected startup when it finds any or cannot finish its inspection.
2. **Commit policy enforced by git and the server.**
   - The git server is the authority. Every protected branch (integration,
     release and hotfix branches) requires a pull or merge request, rejects
     direct and non-fast-forward pushes from agent identities, and requires a
     CI check. GitHub rulesets, GitLab protected branches, and Gitea branch
     protection all provide this.
   - Trusted CI reruns the applicable consumer checks (lint, type check,
     build) on the exact merge candidate. A missing or skipped required check
     fails.
   - A local git hook gives early feedback only. It is a tracked script, run
     with standalone checks that take an explicit change set and carry no
     Claude payload. The installer chains any existing hook (husky, the
     pre-commit framework, `.git/hooks`) and preserves its failures, instead
     of overwriting `core.hooksPath`. Hooks run on POSIX shells, and native
     Windows uses the container form. A local `--no-verify` cannot land a
     change because the server rejects it.
3. **OS confinement of the agent process.** Two tool-neutral forms enforce the
   same policy:
   - A generic launcher wraps any command: any agent CLI, a script, or an
     interactive shell. It uses bubblewrap on Linux and WSL. On macOS it uses
     the platform sandbox (`sandbox-exec` today, which Apple has deprecated,
     so its replacement is an open question).
   - A container, defined with the open Development Container specification.
     It covers IDE-embedded agents, which a launcher cannot wrap, and native
     Windows. Containers run on Linux, macOS and Windows, so this is the form
     that works everywhere.

   Both enforce the following:

   - a private `/tmp` and a private PID namespace;
   - writes only to the workspace and to the declared state and cache paths,
     with caches private to the workspace or agent rather than shared;
   - only the token directory of the agent in use, mounted as a directory so
     the agent can refresh its token, or token refresh delegated to a trusted
     process outside the sandbox;
   - for `git push`, a key that is git-only and limited to the forge host,
     never the user's full `ssh-agent`;
   - for forge API calls, a short-lived scoped forge token (`gh`, `glab`,
     `tea`, or a git credential helper);
   - outbound network denied by default, with declared destinations allowed
     through a proxy;
   - for a linked worktree, the common git directory mounted for git while
     other worktrees stay hidden; where that cannot be isolated, an
     independent clone is used.

   A launcher that lacks a required capability (user namespaces, the proxy)
   refuses protected startup and does not degrade silently.
4. **Host sandboxes as optional projections.** Where a host has its own
   sandbox, the policy may be written into it, for example Claude Code
   `sandbox.filesystem.denyRead`, a Codex permissions profile with
   `deny_read`, Cursor `sandbox.json`, or the AGY terminal sandbox. A host
   without a projection still gets layers 1 to 3.
5. **A warning tripwire.** At most a few literal checks remain, and they warn
   instead of blocking. `--no-verify` is not among them, because layer 2
   closes it.

### Guard retirement

A guard is removed only for configurations where its replacement is
verified. Each verification records the old and new outcomes for three sets
of operations: synthetic denials, legitimate operations, and real-session
commands. It also records whether rollback was tested. Where equivalence is
missing, including sessions run outside both the launcher and a container,
the guard stays active in its frozen form.

| Guard | Replaced by | Removal requires |
| --- | --- | --- |
| Git Gate commit checks, `--no-verify` block | Layer 2 | server rejection of direct and forced pushes verified on every protected branch, and CI reruns of consumer checks |
| Branch safety | Layer 2 | same as above |
| Credential Guard | Layers 1 and 3 (4 where projected) | canary denial in CI for each supported OS and form, and the workspace and history check |
| Destructive Gate | Layer 3 | confinement verified; in-workspace destruction is accepted (see Consequences) |
| Worker Write Guard | Not replaced by this ADR | stays until a separate decision; a candidate is a read-only worktree for worker shells, with edits through a trusted editing process |
| Production SSH policy ([ADR 0049](0049-scope-bash-write-policies-by-ssh-destination-and-worker-role.md)) | Not replaced by this ADR | stays until a separate decision; production read-only access is enforced on the remote side or denied |

### Freeze

Parser work that widens or tightens a guard is frozen. #1900 stays
undelivered, and #1908 and the #1665 follow-ups stay paused. Two exceptions
remain allowed:

- fixing a fail-open defect in a guard that a real session hit;
- disabling a rule that false-blocks real work, as ADR 0037 accepts a false
  block as a bug.

The freeze ends when this ADR is accepted or rejected.

## Consequences

- A credential read or a write outside the workspace fails in the kernel,
  however the command is written. The bypass and false-block trade-off of text
  parsing ends for confined processes.
- The protection is the same for every agent, IDE and orchestrator, because
  it sits in the workspace contents, git, the server and the OS process. A new
  host needs no dhpk change to get layers 1 to 3.
- A session outside both the launcher and a container gets layers 1 and 2
  only, so the frozen guards stay active for it.
- Known limits:
  - Destruction inside the workspace (`rm -rf .`, `git reset --hard`) is not
    prevented. It is recovered through git and the server copy.
  - Remote actions taken with a granted credential are bounded only by that
    credential's scope.
  - Data can still leave through an allowed destination, including the model
    API itself.
  - Secrets already in git history need rotation; the history check only
    finds them.
- `git push` and forge calls need deliberate credential plumbing, and a tool
  that writes outside the workspace needs a declared path.
- Consumers must install the git hook for early feedback. The server and CI
  remain the gate either way.

## Alternatives considered

- **Keep extending the text parser.** Rejected: it cannot be complete (see
  Context).
- **Use only each host's native sandbox.** Rejected: no feature covers reads
  on all four hosts, and Cursor's sandbox does not restrict reads.
- **Run agents as a separate OS user.** Simpler than namespaces on one
  machine, but it needs administrator setup, does not confine network or
  processes, and does not carry to containers or CI. It stays a valid local
  hardening on top of layer 3.
- **A real shell parser (a full bash grammar).** Rejected: a complete grammar
  still cannot see interpreter strings, write-then-execute, or run-time
  values.

## Open questions

Each needs prototype evidence before acceptance:

- a linked worktree's common git directory, mounted without exposing other
  worktrees;
- token refresh by atomic rename for each agent under a directory mount;
- an outbound proxy that keeps model API access working;
- the container form, including IDE extension placement and forwarded
  credentials;
- user-namespace availability under AppArmor (Ubuntu 24.04 and later), WSL,
  and CI runners;
- the macOS sandbox backend, given that `sandbox-exec` is deprecated;
- per-host projections: a Codex permissions profile with `deny_read`, AGY
  `enableTerminalSandbox`, and the real Cursor CLI, which was not tested here.
