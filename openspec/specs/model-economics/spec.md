# model-economics Specification

## Purpose

TBD - created by archiving change orchestrator-token-economics. Update Purpose after archive.

## Requirements

### Requirement: Model-economics SSOT document

`rules/model-economics.md` SHALL remain the single source of truth for model
tier selection and cost-escalation guidance. It SHALL name the owners of live
model IDs and Codex projections (`agents/*.md`, the Host and model manifests,
and the Codex agent generator) rather than restate them.

#### Scenario: Tier guidance resolves to one document

- **WHEN** a reader needs the cost rationale for a role's tier
- **THEN** related guidance points to `rules/model-economics.md`
- **AND** dispatch routing is referenced from `execution-policy` rather than
  duplicated

### Requirement: Worker-scoped effort configuration

Worker and reasoner effort SHALL be carried by the effort segment of the canonical `worker_target` and `reasoner_target` settings (`agent/model[:effort]`), not by separate effort keys; the removed `deep_reasoner_effort` and `fast_worker_effort` keys SHALL NOT drive dispatch.

The target effort SHALL be passed on the `Agent` call's `effort` param, agent frontmatter is never edited, and an invalid value is reported `BLOCKED` for that field only and is never applied. No reviewer-effort key is added; reviewers keep their default tiers and the review gate is unchanged.

#### Scenario: Effort override is applied per dispatch without editing frontmatter

- **WHEN** `worker_target` is configured with effort `low` and a `fast-worker` dispatch occurs
- **THEN** the orchestrator passes `effort=low` on that `Agent` call and the agent's frontmatter file is left unmodified

#### Scenario: Invalid effort value falls back, never fails

- **WHEN** a `worker_target` or `reasoner_target` holds a value the Dispatch Engine cannot parse or the running Claude Code does not support
- **THEN** the affected field is reported `BLOCKED` with a diagnostic naming the key, the value is not applied, and other valid fields still resolve

### Requirement: CLI-backed roles use the canonical vocabulary

External roles SHALL be named with the canonical vocabulary (`cli-worker`,
`cli-reasoner`, and `cli-reviewer`). `codex-worker`, `agy-worker`,
`codex-reasoner`, and `codex-reviewer` are deprecated aliases of them. Their provider, model,
and effort come from the Host Profile's Role targets or the configured
`<role>_target`; an unbound Codex model falls to the Codex CLI default, and
`agy` has no separate effort dial. Legacy names
MAY appear only in a bounded migration note. Model selection and runtime success
SHALL remain separate concerns.

#### Scenario: Legacy name is not a second authority

- **WHEN** a documentation or config search finds `codex-fast-worker`
- **THEN** it is either a compatibility note or historical fixture, not a
  competing model-economics definition

### Requirement: Codex role model and effort metadata follows the approved map

The generator runtime metadata and committed Codex role files SHALL set no
model and SHALL use this effort map:

| Roles | Effort |
|---|---|
| `architect`, `deep-reasoner`, `security-reviewer`, `migration-reviewer`, `planner`, `database-reviewer`, `doc-reviewer`, `tdd-guide`, `explorer` | `high` |
| `bug-investigator`, `code-reviewer`, `frontend-reviewer`, `e2e-runner`, `ui-verifier`, `docs-writer`, `qa-executor`, `scoped-worker`, `quick-worker`, `worker` | `medium` |
| `monitor` | `low` |

#### Scenario: Role metadata matches the approved map

- **WHEN** runtime contract tests inspect every direct role
- **THEN** no role sets `model` and each role's effort equals the map above

#### Scenario: The configuration example holds the subagent defaults

- **WHEN** `codex/config.toml.example` is inspected
- **THEN** its subagent defaults are `gpt-6.1-sol` and `medium`

### Requirement: Subagent turn caps are not used as a safety net

Canonical agent definitions SHALL omit `maxTurns`; runaway protection comes
from in-body stop conditions and scope budgets. When Claude Code marks an
identified resumable subagent result partial, the orchestrator SHALL send one
`SendMessage` continuation before re-dispatching. Built-in one-shot Explore
and Plan results without an agent ID, safety or blocker stops, and explicit
cancellation SHALL NOT be resumed. The validator SHALL NOT warn when
`maxTurns` is absent and SHALL reject any present nonempty value that is not a
positive integer.
Explicitly empty values SHALL retain the existing warning behavior and
`--strict` promotion.

#### Scenario: Review agents are not cut off before their verdict

- **WHEN** a review-family agent traces a large diff
- **THEN** no frontmatter turn cap stops it before it emits its verdict

#### Scenario: Addressable partial output is resumed once before re-dispatch

- **WHEN** an identified resumable Claude subagent returns a partial result on
  a Claude Code version that supports partial markers
- **THEN** the orchestrator sends one `SendMessage` continuation before any
  re-dispatch

#### Scenario: One-shot and stopped work is not resumed

- **WHEN** a built-in one-shot Explore or Plan result has no agent ID, a run
  stopped for safety or a blocker, or the user cancelled it
- **THEN** the orchestrator does not send a `SendMessage` continuation

#### Scenario: Missing and invalid maxTurns values keep distinct outcomes

- **WHEN** an agent definition omits `maxTurns` or contains a present
  nonempty value that is not a positive integer
- **THEN** the validator emits no missing-value warning for the absent field
- **AND** it rejects the present nonempty invalid value
- **AND** an explicitly empty value retains its current normal warning and
  strict-mode failure behavior

### Requirement: Model selection accounts for token and retry cost

The model policy SHALL prefer the cheapest model expected to pass the role's
acceptance contract, shall raise tier or effort only on evidence, and shall consider total accepted-outcome cost (including retries and
parallel subagent work) rather than sticker price alone. It SHALL NOT invent a
Codex custom-agent token-limit field that the runtime does not support.

#### Scenario: High-frequency review avoids unnecessary frontier cost

- **WHEN** a normal code review has no high-risk escalation trigger
- **THEN** it runs on the role's default tier
- **AND** a higher-cost escalation is reserved for a concrete risk condition
