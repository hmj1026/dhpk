# Agent Guidance Index

This directory is the detailed guidance behind the minimal repository-root
`AGENTS.md` index. `CLAUDE.md`, `codex/AGENTS.md`, and `cursor/AGENTS.md`
are symlinks to that source. Load only the topic required by the
current branch of work.

- [GitNexus and repository exploration](gitnexus.md) — exploration tool order
  and recovery from stale, mismatched, or ambiguous GitNexus results.
- [Plugin development](plugin-development.md) — source/consumer boundaries,
  validation gates, generated artifacts, and release acceptance.
- [Writing for agents](writing-for-agents.md) — context pointers, disclosure,
  SSOT ownership, completion evidence, and document-class contracts.
- [Frontmatter schema](frontmatter-schema.md) — official Claude Code agent and
  skill fields, plugin-ignored fields, and labeled dhpk local policy.
- [Command contract](command-contract.md) — consumer-owned command
  invocation, failure boundaries, preserved arguments, and observable
  completion.
- [Maintainer delivery](maintainer-delivery.md) — issue snapshots, recoverable
  verification, and explicitly authorized exact-head PR delivery for dhpk.
- [Parallel worktree workers](parallel-worktree-workers.md) — shared machine
  locks, worker setup, generated-surface merges, interrupted workers, and
  merge order for multi-worktree dispatch.
- [Deprecated aliases](command-aliases.md) — consumer-owned alias forwarding
  and target-verdict propagation; dhpk ships no aliases.
- [Feasibility comparison](feasibility-comparison.md) — handing a feasibility
  request to the `module-design` comparison capability.
- [Frontend framework routing](frontend-framework-routing.md) — choosing the
  `react` or `nextjs` family and its version references.
- [OpenSpec authoring](openspec-authoring.md) — proposals, designs, delta
  specs, and task lists, including storage destinations.
- [Skill disposition](skill-disposition.md) — which source owns skill identity,
  retirement, and rollback facts.
- [Verification handoff](verification-handoff.md) — the writer receipt required
  before downstream verification.

The Codex-specific projection contract remains in [`codex/guidance.md`](../../codex/guidance.md).
