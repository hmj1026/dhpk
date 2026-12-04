# Writing for Agents

Repo-local authoring rubric complementing the upstream `writing-for-agents` skill.

## Six checks before keeping prose

1. **Pointer over copy:** link to canonical code, manifests, or `--help` instead of duplicating tables or flags.
2. **Hierarchy:** put universal rules at the root, topic rules in scoped guides, and mechanics in validators.
3. **Completion:** state observable exit conditions and failure boundaries, not vague intent.
4. **Pruning:** delete prose once a linter, schema validator, hook, or test enforces the same invariant.
5. **Boundary:** declare both when a doc/skill applies and when it does *not* apply.
6. **Phrasing:** prefer concrete constraints over motivational filler.

## Document-class boundaries

- **Root guidance (`AGENTS.md`)**: minimal index (`<= 50` non-GitNexus lines) with relative symlinks (`CLAUDE.md`, `codex/AGENTS.md`, `cursor/AGENTS.md`), enforced by `npm run validate:agent-guidance`.
- **Rules (`rules/*.md`)**: portable judgment rules only; never duplicate script code or manifests.
- **Skills / Agents**: own their trigger boundary, inputs, failure modes, and output contract.
- **Doc reviews**: `doc-reviewer` owns documentation review (not the two-axis code review). For release acceptance boundaries, see [plugin-development.md](plugin-development.md#release-acceptance).
