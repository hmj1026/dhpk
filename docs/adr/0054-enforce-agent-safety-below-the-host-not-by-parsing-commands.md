# Enforce agent safety below the host, not by parsing commands

Status: accepted 2026-12-13 by the maintainer (#1913, #1914, PR #1918). It
supersedes the parser-expansion path of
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

At the time of #1915, commit-time checks ran only in Claude Code
PreToolUse hooks. Codex, Cursor and AGY skipped them. The first two waves
of #1913 added portable checks, changed server rules and delegated runtime
isolation. The evidence below distinguishes those changes from the remaining
conditions for guard retirement.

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
- **No platform dependence.** The policy is independent of the git platform
  and operating system. Each isolation backend requires verification on
  every OS it supports.
- **Specification first.** The normative rules are a policy specification
  that any project or tool can implement. dhpk ships a reference
  implementation (`bin/dhpk`); nothing in a layer requires it.
- **Host features are optional.** Host-specific configuration is defence in
  depth only (layer 4).

### Policy specification

The [version 1 specification](../agent-safety-policy.md) (#1919, PR #1930,
resolver fixes #1933, PR #1937) defines two parts. HEAD supplies inventory
only. A worker can commit a new HEAD. For enforcement, the trusted launcher
must verify the policy against a revision approved outside worker control
and keep the effective policy, profile and settings outside worker writes
(#1913 independent consult).

- A **repository policy**, the versioned file `.agent-safety.json` at the
  repository root. It declares protected paths, writable paths,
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
- inherited environment grants require both lists. Layer 3 records the
  launcher's runtime exceptions.

A shared conformance suite of allow and deny fixtures covers these rules. A
second implementation must pass it without dhpk.

### Layers

From the most host-independent:

1. **Workspace inventory and portable checks.** Keep secrets outside the
   workspace and grant them only to processes that need them.
   [`dhpk check paths`](../check-paths.md) (#1925, PR #1935) inventories
   protected names, including ignored and untracked paths. Optional
   `--history` adds names reachable from local refs and HEAD. Neither scan
   inspects file contents. A match (exit 1) or incomplete workspace scan
   (exit 2) prevents launch.

   The manager-neutral `dhpk check <module>` takes `--staged` locally or
   `--from-ref` and `--to-ref` for CI. The [integration recipes](../integrations/module-check.md)
   cover pre-commit, prek, Lefthook, GitHub Actions, Gitea Actions and GitLab
   CI (#1924, PR #1931). Skipping an applicable check for a missing tool or
   dependency returns exit 2, including in CI (#1932, PR #1936).

   The chained git hook ships frozen (#1920, PR #1929). Its installer
   chains an existing `.git/hooks/pre-commit`. When `core.hooksPath` is
   set, as hook managers such as Husky do, the installer refuses installation
   instead of chaining, per the maintainer's decision on #1913. Local hooks
   give feedback. CI and server rulesets are authoritative.

2. **Commit policy enforced by git and the server.** On 2026-12-12, #1920
   applied three rulesets. All prohibit non-fast-forward pushes and deletion.
   Admin bypass started as pull-request only.

   - `develop` (26095295) requires `Validate harness assets`. It permits a
     direct fast-forward of a commit that passed CI for the release workflow's
     `sync-develop` job. GitHub rejected an Actions bypass on this user-owned
     repository. On 2026-12-14 the maintainer restored repository-admin bypass
     mode `always` (#1984), so `RELEASE.md` can push the release bump straight
     to `develop`. Develop will not require a pull request (#1969, #1970).
     An agent using the admin account can use that same bypass.
   - `main` (23606570) requires the strict status check and a pull request
     with zero required approvals. Admin bypass stays pull-request only.
   - `release/*` and `hotfix/*` (29358315) have no required CI or pull
     request rule. Admin bypass stays pull-request only.

   Push probes used a temporary ruleset. Agents still use the maintainer's
   admin account, so the server cannot distinguish them from the maintainer
   on `develop`. `main` still requires a pull request and trusted CI on the
   exact merge candidate.

3. **OS confinement of the agent process.** Layer 3 delegates isolation
   to Anthropic sandbox-runtime (`srt` 0.0.83, beta). Following the #1913
   research decision, `dhpk run` invokes srt instead of implementing its own
   isolation launcher (#1927, PR #1941). [Projection evidence](../agent-safety-projections.md)
   covers non-root WSL2.

   The [container form](../agent-safety-projections.md) (devcontainer or
   Docker sbx) remains an option for stronger isolation. This ADR does not
   yet specify it as a Layer 3 backend. Native Windows is outside coverage.

   - `dhpk project srt --print` starts with `denyRead /` because srt permits
     host-wide reads by default. The workspace alone could not start Bash.
     Only the trusted profile can add literal read-only `runtimeRead` roots.
     With those roots, Bash and Node started, protected and undeclared
     outside reads failed, and a jointly granted outside read succeeded.
   - srt always binds `/tmp/claude` when present. A write deny left it
     readable. Projection refuses that directory and the launcher rechecks
     both it and `/private/tmp/claude` immediately before spawn.
   - A protected glob such as `**/*.pem` missed matching files created
     after startup. Projection refuses such a rule by name.
   - `dhpk run [--agent NAME] -- <cmd...>` requires an independent clone,
     a clean path scan and fresh settings verified byte for byte outside
     writable paths. It refuses linked worktrees and has no fallback.
   - srt passes the environment through. The launcher intersects policy and
     profile `env` lists, retaining `HOME` and a filtered `PATH` for runtime
     use. It removes ungranted `NODE_V8_COVERAGE` from its own environment
     because Node implicitly copies it even with an explicit child environment.
   - The allowed HTTPS request returned 200 and the denied CONNECT returned
     403. A host marker in `/tmp` was readable under defaults despite PID
     isolation. Private temporary storage cannot be assumed.

4. **Host sandboxes as optional projections.** Layer 4 includes host-native
   projections and the srt settings generator (`dhpk project srt`, #1926,
   PR #1938). The #1921 prototypes tested host settings independently of
   dhpk generation. Codex 0.177.3 denied
   the canary read with `default_permissions=<name>` and
   `permissions.<name>.filesystem={'<path>'='deny'}`. Only managed
   requirements support `deny_read`. AGY 1.5.30 allowed the canary read
   with `--sandbox`, so its projection is held. For Cursor, no read-deny
   control was verified. Its CLI documents `Read()` deny rules and
   `--readonly-paths` (untested, #1921 Part B). Claude and Codex projections
   remain in #1939.

5. **A warning tripwire.** After verified replacement, any remaining literal
   checks give warnings. Guard retirement depends on the evidence below.

### Guard retirement

The #1913 independent consult limits round 1 to the agreed fixture matrix
for the pinned backend and supported OS. Round 2 verifies fixes and direct
regressions only. Unresolved blockers mean `BLOCKED`. Narrow the target or
redesign it. A skipped runtime test leaves that target unverified.

A guard is removed only for configurations where its replacement is
verified. Each verification records the old and new outcomes for three sets
of operations: synthetic denials, legitimate operations, and real-session
commands. It also records whether rollback was tested. Where equivalence is
missing, including sessions outside the verified Layer 3 backend,
the guard stays active in its frozen form.

| Guard | Replaced by | Removal requires |
| --- | --- | --- |
| Git Gate commit checks, `--no-verify` block | Layer 2 | server rejection of direct and forced pushes verified on every protected branch, and CI reruns of consumer checks |
| Branch safety | Layer 2 | same as above |
| Credential Guard | Layers 1 and 3 (4 where projected) | canary denial in CI for each supported OS and Layer 3 backend, and the workspace and history check |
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

This ADR was accepted on 2026-12-13, so the parser-expansion work stays
superseded rather than paused. The two exceptions above remain the only
allowed guard changes.

Added 2026-12-23 (#2475): the Credential Guard allows a git read when no
repository that the command can reach holds a protected name in its index, its
HEAD tree, or the history of its refs and reflogs. The reach is the session
directory and every literal absolute `cd` target. The history answer comes from
a per-user cache that a detached build fills. The change uses the second
exception and adds no shell grammar. An unknown reach, a filesystem read, or a
missing cache keeps the earlier verdict. A replay of the Bash commands in local
transcripts is its evidence; #2475 and its pull request give the counts.

Added 2026-12-31 (#2783): the Credential Guard blocks on evidence. This
replaces the #2475 rule above, and its history walk and cache are removed.

- **Measurement.** In 30 days of local transcripts (168,209 Bash calls) the
  Bash guard blocked 8,528 calls, about 8,000 of them by the Credential Guard.
  4,569 distinct commands were judged again on 0.111.0: 3,130 blocks had no
  evidence of a protected file, and 20 named or found one. Of the blocks
  without evidence, 1,807 were git reads, and no directory that they named had
  a protected file in its index (history was not checked). 449 were recursive
  reads of files on disk, and 269 of these named a directory that holds a
  protected file.
- **Rule.** Evidence is a protected file that the command names or that a scan,
  a git listing or a glob in a known directory finds, a policy that cannot be
  read, and a recursive read of files on disk (`grep -r`, `rg`, `tar`, `cp -r`,
  `find` with a reader) that has no proof. A verdict without evidence does not
  end the analysis. It blocks only when a word of the command text names a
  protected file, also with a wildcard at its start or end (`.env*`). An error
  inside the guard still blocks.
- **Reads that now pass.** A path known only at run time (a variable, a command
  substitution, a blob named by its object name), a git listing that cannot run
  or complete (an unknown directory, a wrapper, a time limit), and an option or
  syntax that the guard does not know. Such a read can open a protected file
  that the text does not name. Layers 1 and 3 cover that case.

The change uses the second exception and adds no shell grammar and no setting.

## Consequences

- Confinement depends on the effective grants and the tested runtime.
  The launcher can wrap any CLI, but nested host sandboxes remain unverified.
  Sessions outside `dhpk run` get only layers 1 and 2 from this design.
  Frozen guards stay active wherever replacement evidence is missing.
- Layer 3 has no specified container backend yet and does not cover native Windows.
- Known limits:
  - Destruction inside the workspace (`rm -rf .`, `git reset --hard`) is not
    prevented. It is recovered through git and the server copy.
  - Remote actions taken with a granted credential are bounded only by that
    credential's scope.
  - Data can still leave through an allowed destination, including the model
    API itself.
  - Secrets already in git history need rotation; history inventory only
    reports matching names.
- `git push` and forge calls need deliberate credential plumbing, and a tool
  that writes outside the workspace needs a declared path.
- Consumers can choose a hook manager for early feedback. The server and CI
  remain the gate either way.

## Alternatives considered

The [guard evaluation](../research/2026-12-12-command-guard-evaluation.md)
(#1928, PR #1934) recommends neither replacement. Both missed #1732 in
adapter replay. The host applications were outside the test.

- **cc-safety-net 2.9.6** missed 9/17 expected blocks and false-blocked 1/19 safe cases on each of four adapters.
- **nah 2.0.0** missed 14/17 expected blocks with 0/19 false blocks on each tested adapter and had no Cursor adapter.
- **Keep extending the text parser.** Rejected: it cannot be complete (see
  Context).
- **Use only each host's native sandbox.** Read restrictions were not
  verified across all four hosts. For Cursor, no read-deny control was
  verified. Its CLI documents `Read()` deny rules and `--readonly-paths`
  (untested, #1921 Part B).
- **Run agents as a separate OS user.** Simpler than namespaces on one
  machine, but it needs administrator setup, does not confine network or
  processes, and does not carry to containers or CI. It stays a valid local
  hardening on top of layer 3.
- **A real shell parser (a full bash grammar).** Rejected: a complete grammar
  still cannot see interpreter strings, write-then-execute, or run-time
  values.

## Open questions

The following implementation choices are settled (see Layers 3 and 4 above).

- Use independent clones (#1921 Part A). Hiding sibling worktrees still
  left their refs and indexes writable through shared Git metadata.
- Mount a directory for token refresh (#1921 Part A). Synthetic atomic
  rename worked on a directory bind and failed on a single-file bind.
- Use the Codex permissions profile form and hold AGY (#1921 Part B).
- Delegate OS isolation to srt (#1926, PR #1938). The macOS investigation
  was research only.
- Accept this ADR: the maintainer accepted it on 2026-12-13 (#1914).

Remaining decisions and evidence gaps follow.

- Which separate identity without admin bypass will the maintainer assign
  to agents, and how will `sync-develop` accommodate required PRs (#1940)?
- Can the pinned CI image run srt under its user namespace and AppArmor
  restrictions? The CI image probe is `NOT_RUN` (#1939). WSL2 succeeded.
- #1939 also tracks Claude and Codex projections, settings writes and port
  support. Host nesting and macOS runtime behavior remain unverified.
- #1921 left authenticated model access and per-agent token refresh open.
  The proxy carried a request with a synthetic invalid key. Container shell
  confinement worked, but IDE extension placement and credential forwarding
  remain unverified.
