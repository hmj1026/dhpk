# smoke-tester-goal-gate Specification

## Purpose

TBD - created by archiving change add-smoke-tester-goal-gate. Update Purpose after archive.

## Requirements

### Requirement: smoke-tester agent contract

The system SHALL define a `dhpk:smoke-tester` agent with frontmatter `tools: Read, Bash, Grep, Glob` (no `Edit`/`Write`), `model: sonnet`, `effort: medium`. The orchestrator SHALL hand it exactly one concrete scenario (setup → trigger → expected observable outcome → timeout). The agent SHALL assert on actual observed values (log lines, API responses, exit codes) and SHALL NOT infer a pass from absence of evidence — "it should have worked" is a FAIL. The agent SHALL always clean up any scratch resources it created before returning, regardless of verdict. The agent SHALL NEVER modify application code or configuration, SHALL NEVER run git write commands (`commit`, `push`, `merge`, `rebase`, etc.), and SHALL NEVER echo secrets into its report. Its report SHALL be no more than 20 lines, with `Verdict: PASS|FAIL` as the first line, followed by Scenario / Steps / Cleanup / Unexpected sections.

#### Scenario: Structural read-only enforcement

- **WHEN** `dhpk:smoke-tester` is dispatched
- **THEN** its available tools are limited to `Read, Bash, Grep, Glob` — it has no `Edit` or `Write` tool and therefore cannot make a scenario pass by modifying code

#### Scenario: One concrete scenario end-to-end

- **WHEN** the orchestrator dispatches `dhpk:smoke-tester` with a scenario of the form setup → trigger → expected observable outcome → timeout
- **THEN** the agent executes setup, performs the trigger, observes the actual runtime output within the timeout, and reports `Verdict: PASS` only if the observed value matches the expected observable outcome

#### Scenario: Observe, don't infer

- **WHEN** the triggered action produces no direct observable evidence (e.g. no log line, no response captured) but the agent believes the action "should have" succeeded
- **THEN** the agent reports `Verdict: FAIL`, not `Verdict: PASS`, because inference without an observed value is not evidence

#### Scenario: Mandatory cleanup regardless of verdict

- **WHEN** `dhpk:smoke-tester` created scratch resources (temp files, test records, background processes) during setup or trigger
- **THEN** it removes/terminates all of them before returning, whether the verdict is PASS or FAIL

#### Scenario: Never modifies application code, config, or git history

- **WHEN** `dhpk:smoke-tester` is executing a scenario
- **THEN** it does not edit application code or configuration files and does not run any git write command, even if doing so would make the scenario pass

#### Scenario: Report stays within the line budget and lead-line convention

- **WHEN** `dhpk:smoke-tester` returns its final report
- **THEN** the report is at most 20 lines and its first line is exactly `Verdict: PASS` or `Verdict: FAIL`

### Requirement: Smoke scenario is sourced from the change's claimed behavior, never invented

The orchestrator, not `dhpk:smoke-tester`, SHALL construct the scenario dispatched to the agent, deriving it from the active change's claimed user-visible behavior (proposal.md / tasks.md). `dhpk:smoke-tester` SHALL NOT invent its own scope or scenario beyond what it is handed.

#### Scenario: Orchestrator derives the scenario from the change

- **WHEN** the orchestrator prepares a `dhpk:smoke-tester` dispatch for a goal session
- **THEN** the scenario's setup/trigger/expected-observable are derived from the active change's claimed user-visible behavior, not authored ad hoc by the agent

#### Scenario: Agent does not expand scope

- **WHEN** `dhpk:smoke-tester` is dispatched with a scenario
- **THEN** it executes exactly that scenario and does not probe additional behavior it was not asked to verify
