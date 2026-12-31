# codex-deep-reasoner Specification

## Purpose

Define the read-only execution, configuration, and registration contract for
the Codex deep-reasoning agent.

## Requirements

### Requirement: codex-deep-reasoner is a CLI-backed read-only reasoning agent

`agents/cli-reasoner.md` SHALL define a CLI-backed deep-reasoning agent with Codex as its only CLI, and `agents/codex-reasoner.md` SHALL be a deprecated alias that follows it. The agent SHALL mirror the Codex shell of `cli-worker` (one-shot `codex exec`, BLOCKED-never-simulated) with `deep-reasoner`'s read-only contract: it SHALL run codex in a read-only sandbox, SHALL NOT modify the working tree, and SHALL return the deep-reasoner conclusion contract (conclusion + file:line evidence + fast-worker-ready next actions). Model and effort SHALL come from `reasoner_target` or the dispatch request when it names a `codex-cli` target; without a bound value the Codex CLI default applies. The `codex-cli` Host profile's `reasoner` Role Default is `gpt-6.1-sol` @ `high`. The retired forwarder identity `codex-deep-reasoner` SHALL NOT remain an invokable agent. REQ-7.

#### Scenario: Read-only execution

- **WHEN** `cli-reasoner` completes a reasoning task
- **THEN** `git status` shows no working-tree modification attributable to the agent, and its report follows the conclusion contract

#### Scenario: Missing CLI is honestly blocked

- **WHEN** the codex executable is absent or the model is rejected at execution time
- **THEN** the agent reports `RESULT: BLOCKED` with the exact failure and never fabricates a reasoning result

#### Scenario: Retired forwarder is requested

- **WHEN** a caller requests `codex-deep-reasoner` after cutover
- **THEN** the result is a retirement diagnostic naming `codex-reasoner` and no reasoning dispatch occurs

### Requirement: codex-deep-reasoner userConfig keys

Codex reasoner model and effort SHALL be carried by the canonical `reasoner_target` setting (`codex-cli/<model>[:<effort>]`), resolved by the Dispatch Engine; the plugin SHALL NOT declare separate `codex_reasoner_model` or `codex_reasoner_effort` keys. The removed keys `codex_reasoner_model`, `codex_reasoner_effort`, `codex_deep_reasoner_model`, and `codex_deep_reasoner_effort` SHALL produce a `BLOCKED` diagnostic naming `reasoner_target` and SHALL NOT silently drive dispatch. A `reasoner_target` naming a different Target Agent SHALL NOT be applied to a `cli-reasoner` dispatch with Codex. REQ-7.

#### Scenario: userConfig override applies

- **WHEN** `reasoner_target` is `codex-cli/gpt-6.1-sol:medium`
- **THEN** effort `medium` applies to `cli-reasoner` dispatches with Codex

#### Scenario: Removed key is diagnosed

- **WHEN** `codex_reasoner_effort=medium` is found in project, global, or environment config
- **THEN** a `BLOCKED` diagnostic names `reasoner_target` and the value is not applied

### Requirement: Agent inventory and registration stay current

The canonical inventory SHALL register `cli-reasoner` and its deprecated alias
`codex-reasoner` and SHALL NOT retain
`codex-deep-reasoner` as an active agent after cutover. The catalog SHALL
report computed inventory counts; human-readable count claims are informational
and are not checked for exact prose parity. REQ-7.

#### Scenario: Catalog check preserves machine-readable invariants

- **WHEN** `node scripts/ci/catalog.js --check all` runs after the forwarder is retired
- **THEN** machine-readable retirement and projection invariants pass and the retired name is absent from active agent counts

#### Scenario: Printed count reflects the current inventory

- **WHEN** `node scripts/ci/catalog.js` prints the inventory after the forwarder is retired
- **THEN** the computed agent count includes `cli-reasoner` and does not count `codex-deep-reasoner` as active
