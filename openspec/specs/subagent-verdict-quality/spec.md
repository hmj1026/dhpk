# Reviewer Verdict Contract Specification

## Purpose

Define reply-format and completion contracts for reviewers and named delegation agents so their results can be parsed and treated as completion evidence.

## Requirements

### Requirement: Verdict lead-line is the first line of a reviewer or delegated agent's reply

For the seven sentinel reviewer agents (`code-reviewer`, `doc-reviewer`, `database-reviewer`, `security-reviewer`, `frontend-reviewer`, `migration-reviewer`, `polyfill-reviewer`) and for `deep-reasoner`, `fast-worker`, and `e2e-runner`, the agent's reply SHALL place its gate/verdict line as the FIRST line, and that line SHALL be machine-parseable — a `VERDICT:` line, a `RESULT:` line, or a line whose sole content is the gate symbol/status word contract already in use. This supersedes placing the gate symbol at the end of free text. `codex-bridge` is exempt from this requirement, because it relays Codex's own output verbatim and imposing a lead-line contract on it would mean editing a third party's text. Utility agents outside the named ten are out of scope for this requirement.

#### Scenario: Reviewer agent's verdict is the first line

- **WHEN** a dispatched sentinel reviewer (e.g. `code-reviewer`) completes a review
- **THEN** the first line of its reply is a machine-parseable `VERDICT:`/`RESULT:`/gate-symbol line, not free-text findings followed by a trailing gate line

#### Scenario: deep-reasoner, fast-worker, and e2e-runner also lead with their verdict

- **WHEN** `deep-reasoner`, `fast-worker`, or `e2e-runner` returns a report that concludes a task
- **THEN** the first line of that report is a machine-parseable verdict/result line

#### Scenario: codex-bridge is exempt

- **WHEN** `codex-bridge` relays Codex's own reply verbatim
- **THEN** no lead-line verdict requirement is imposed on that relayed text

#### Scenario: Utility agents outside the named ten are unaffected

- **WHEN** an agent not among the seven sentinel reviewers, `deep-reasoner`, `fast-worker`, or `e2e-runner` returns a reply
- **THEN** this requirement does not apply to that agent's reply format

### Requirement: Reviewer agents complete their verdict in a single run

The shared reviewer contract and all seven sentinel-driven reviewer definitions (code, database, doc, security, frontend, migration, polyfill) SHALL require the final verdict to be emitted within the same run that performed the review, and SHALL forbid stopping for advisory or intermediary input before the final verdict is written. Post-verdict escalation remains permitted. A reviewer run that stops without a parseable verdict is a quality-contract defect, not a valid intermediate state. `.unresolved-verdict` SHALL keep a malformed or missing verdict visible and prevent it from being treated as satisfied completion evidence.

#### Scenario: Frontend reviewer does not pause before its verdict

- **WHEN** `frontend-reviewer` completes its analysis and its definition suggests consulting advisory material
- **THEN** it folds the advisory step into the same run and stops only after the verdict artifact is written

#### Scenario: Verdict-less stop is treated as a failed review

- **WHEN** a reviewer subagent stops without a verdict in its artifact
- **THEN** the run is treated as unfinished by unresolved-verdict tracking and is not accepted as completion evidence

#### Scenario: Polyfill reviewer follows the shared single-run contract

- **WHEN** `polyfill-reviewer` performs a sentinel-driven review
- **THEN** it emits its parseable final verdict in that same run and does not pause for advisory input before writing the verdict
