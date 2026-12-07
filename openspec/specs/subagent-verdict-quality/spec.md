# subagent-verdict-quality Specification

## Purpose

TBD - created by archiving change consolidate-hooks-delegation-verdicts. Update Purpose after archive.

## Requirements

> Retired compatibility specification: Sentinel auto-clear and hook-ordering
> requirements below describe the pre-Review-Gate implementation. They remain
> for historical traceability and are not active requirements after direct
> Sentinel retirement.
>
### Requirement: Reviewer agents complete their verdict in a single run

The shared reviewer contract in the code, database, doc, security, frontend, and migration reviewer definitions SHALL require the reviewer to write its final verdict in the same run that performed the review. If escalation is needed, it occurs after the verdict is written.

#### Scenario: Reviewer writes its verdict before escalation

- **WHEN** a reviewer completes its analysis
- **THEN** it writes the final verdict in the same run and escalates, if needed, after it is written
