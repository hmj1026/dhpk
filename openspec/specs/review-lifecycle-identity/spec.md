# review-lifecycle-identity Specification

## Purpose

Define the identity that dispatch and review evidence carries, as stated by the
implementation-dispatch reference.

## Requirements

### Requirement: Dispatch identity separates task and attempt

Every dispatch and handoff SHALL record one durable `task_id`. A retry of that
task SHALL keep the `task_id` and receive a new `attempt_id`; an unrelated scope,
session, or work item SHALL receive a new task identity. The lifecycle envelope
MAY also carry `producer`, `wave`, evidence `scope`, `adapter`, `stage`, and
`plan_fingerprint` / `artifact_fingerprint` fields.

#### Scenario: Retry preserves task identity

- **WHEN** a task is retried under a new attempt
- **THEN** it keeps the same `task_id` and gets a distinct `attempt_id`

### Requirement: Supplied identity that does not match fails closed

Older scope/diff-only records SHALL remain readable. A supplied new identity that
is absent or mismatched SHALL fail closed.

#### Scenario: Scope and diff only record

- **WHEN** an older record holds only scope and diff identity
- **THEN** it can still be read

#### Scenario: Foreign or stale identity

- **WHEN** a record supplies a new identity that does not match the current task
- **THEN** it does not satisfy the current review obligation

### Requirement: A lifecycle event is not a verdict

A message, aggregate `EvidenceResult`, or terminal lifecycle event alone SHALL NOT
count as completion and SHALL NOT be copied into the identity fields as a
verdict.

#### Scenario: Lifecycle ends without a verdict

- **WHEN** a dispatch reaches a terminal lifecycle event and nothing else
- **THEN** review approval stays unsatisfied
