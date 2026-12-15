---
trigger: model_decision
description: Opt-in model tier and cost rules
---
# Model Economics

Live model IDs, timeouts, and Codex projections are owned by `agents/*.md`, `manifests/host-profiles.json`, `manifests/provider-model-catalog.json`, `${POLICY_BUNDLE_ROOT}/scripts/lib/dispatch-config.js`, and the `gen-codex-agents.js` generator. This file keeps only tier-selection and cost-escalation judgment.

## Tier map

| Role | Default tier | Boundary |
|---|---|---|
| `Explore` / `docs-lookup` | haiku @ low | Read-only search and lookup. |
| `quick-worker` | haiku @ medium | Mechanical edits passing the admission gate in `agents/quick-worker.md`; do not pass `model: haiku` to a `fast-worker` dispatch. |
| `fast-worker` / `tdd-guide` / `doc-updater` / `refactor-cleaner` / `build-resolver` | sonnet @ medium | Standard scoped implementation and verification. |
| `qa-executor` / `smoke-tester` | sonnet @ medium | They issue PASS/FAIL/BLOCKED verdicts; do not pass `model: haiku` to these dispatches. |
| `code-reviewer` / `database-reviewer` / `frontend-reviewer` / `migration-reviewer` / `silent-failure-hunter` | sonnet @ medium | Advisory read-only reviews; escalate only on concrete high-risk triggers. |
| `security-reviewer` | sonnet @ high | Advisory read-only security review. |
| `doc-reviewer` | haiku @ medium | Advisory read-only documentation review. |
| `architect` | fable @ medium | Pre-impl architecture and unresolved module or contract boundaries. |
| `deep-reasoner` / `planner` | opus @ high | Unresolved root cause or high-ambiguity planning. |

## Architect vs deep-reasoner

- Use **`architect`** *before* implementation when module boundaries, contracts, or data ownership are unresolved.
- Use **`deep-reasoner`** *during* implementation when a concrete failure, race, or contradiction lacks a proven root cause.

## Master cost rules

1. **Default down, escalate on evidence**: start at the role's default tier; raise tier only after concrete ambiguity, failure, or material risk.
2. **Never use expensive tiers for mechanical search or formatting**: route lookups to `Explore`; route a mechanical edit that passes the admission gate in `agents/quick-worker.md` to `quick-worker`, and anything else inline (only while no implementation worker owns the change) or to `fast-worker`. A `quick-worker` `RESULT: BLOCKED` is re-dispatched once to `fast-worker` with the same spec plus the failure output; a host without the `quick-worker` role keeps using `fast-worker`.
3. **One parallel review wave**: dispatch all triggered reviewers concurrently on a single frozen snapshot instead of serial re-reviews.
4. **No redundant re-verification**: reuse valid verdicts and test runs on an unchanged snapshot.
5. **Bounded packets**: pass exact file paths, symbol names, and acceptance criteria to workers (`${POLICY_BUNDLE_ROOT}/docs/subagent-prompt-template.md`); avoid dumping full transcripts.
6. **Raise effort before changing roles**: escalate `effort` or call `deep-reasoner` only when the current tier stalls on a non-trivial diagnosis or architectural contradiction.
7. **Keep routine edits on `fast-worker` / `quick-worker`**: do not spend `opus` / `deep-reasoner` turns writing boilerplate or applying already-specified edits.
8. **Respect configured `<role>_target` overrides**: honor explicit user/project dispatch targets without silently downgrading or fabricating unavailable external CLIs.
