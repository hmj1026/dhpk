# policy-content-dedup Specification

## Purpose

Keep execution-policy prose compact by assigning normative detail to its
canonical reference files and preserving a single definition for exemptions.

## Requirements

### Requirement: Policy paragraphs whose reference file already exists are summary-plus-pointer, not restatements

`rules/execution-policy.md` SHALL NOT carry a dense restatement of content owned by an existing reference file (`skills/flow-guide/references/implementation-dispatch.md`, `rules/model-economics.md`). A block that summarizes such content SHALL be at most a 1–2-line normative summary plus the pointer to its owner.

#### Scenario: Dispatch elaboration stays in its reference

- **WHEN** `rules/execution-policy.md` §Orchestration & dispatch is read
- **THEN** the orchestrator-posture and Repository-Discovery-Gate elaboration is not restated there, and `skills/flow-guide/references/implementation-dispatch.md` holds it

### Requirement: Mid-task-only policy sections live in references with pointers in the rule body

Sections needed only mid-task (multi-AI independence, in-flight doubt cycle, script test coverage policy, component-addition gate) SHALL live under `skills/flow-guide/references/` and SHALL NOT be restated in `rules/execution-policy.md`.

#### Scenario: Doubt cycle relocated

- **WHEN** a session needs the in-flight doubt cycle detail
- **THEN** it loads `skills/flow-guide/references/premise-verification.md`

### Requirement: The append-only exemption has exactly one normative definition

`docs/subagent-prompt-template.md` SHALL be the one definition of the conditions of the append-only exemption from `gitnexus_impact`. The exemption applies only when a new function, method or class is added without touching existing symbols, no existing signature, body, PHPDoc or typehint changes, and no module-level state (imports, top-level constants) changes; the change is labelled `append-only — gitnexus_impact skipped`.

#### Scenario: A change to module-level state is not exempt

- **WHEN** a change adds a function and also changes an import or top-level constant
- **THEN** the exemption does not apply
