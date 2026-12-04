# Root route index and host-aware rule delivery

Status: accepted

## Context

The 2026-12-04 agent-text prune deleted 16 guidance files and cut the shipped
rules by about 88%. A pre-registered experiment then measured how agents reach
the surviving content. Each run used a fresh sandbox (bubblewrap, no git
history, no user memory or plugins), Sonnet 5.5, and prompts with no path hints.
The pre-registration, graders and transcript hashes are kept locally in the
gitignored `docs/evidence/agent-text-reachability-20261204/`. The findings:

- With no root pointers, maintainer tasks fell to 20/27 correct against 24/27
  on develop. Failures were entry-blind (the agent treated `AGENTS.md` as
  complete and answered without searching, 0/3) or search misses (the agent
  searched and concluded an existing tool did not exist, 0/3).
- A 23-line `AGENTS.md` with an 8-line "Where to look" route index scored 27/27
  with a median of one tool call and about half the cost. Real `--help` output
  alone scored 22/27: it fixed search misses but not entry blindness, because an
  agent that believes the root is complete never runs the CLI.
- Shipped rules only change behavior where the host keeps them in context. The
  same "never stash changes you did not make" kernel line moved AGY (always-on
  kernel) from 0/2 to 2/2. It had no effect on Claude Code, which does not load
  `rules/` into context, and Cursor's Composer model ignored it.
- After the handoff-verification rule went into the Claude SessionStart delta
  and the kernel, consumer agents that named the `verify-handoff` mechanism
  went from 1/6 to 6/6 across Claude, Cursor and AGY.

## Decision

- Keep the root `AGENTS.md` within 50 lines and 1.5k tokens (target 25), and
  give it a short route index from situations to the authoritative source.
  Leaf docs stay lean, and scripts named by the index carry a real `--help`.
- Prefer moving a non-obvious rule into a validator, test, or CLI over prose.
  The index covers what cannot be enforced.
- Deliver consumer behavior rules per host: the always-loaded kernel for Cursor
  and AGY, and the SessionStart delta for Claude Code. A rule that exists only
  in a pull-only `rules/` file does not count as delivered on Claude Code.

## Considered Options

- **Minimal root with no pointers.** This is the pruned state. It was rejected
  because of entry blindness.
- **Discoverability only through CLIs and validators.** This adds no root lines.
  It was rejected as the sole mechanism because it fixed only search misses.
- **The pre-registered literal rule, which selected CLI-only.** The primary
  metric, first-hit tool index, saturated at 1 in every arm and could not
  discriminate. The decision deviates on correctness, calls, and cost, and the
  deviation is recorded in the evidence pre-registration.
- **A PreToolUse hook that blocks `git stash` for consumers.** It was rejected
  because it would also block stashes the user explicitly asks for.
