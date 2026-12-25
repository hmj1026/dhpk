# cli-worker-timeout-config Specification

## Purpose

Define dispatcher-resolved deadline configuration for the contained CLI runner.

## Requirements

### Requirement: Codex timeout budgets are first-class layered configuration

The plugin SHALL expose `codex_timeout_secs` with default `360`, plus role-specific `codex_worker_timeout_secs`, `codex_reasoner_timeout_secs`, and `codex_reviewer_timeout_secs`. The removed keys `codex_fast_worker_timeout_secs`, `codex_deep_reasoner_timeout_secs`, and `codex_bridge_timeout_secs` SHALL NOT be applied from any scope. The dispatch launcher SHALL take these keys from its ordered configuration layers, lowest precedence first, and SHALL NOT read Claude settings; the dispatcher passes global values before project values. It SHALL select the layer before role specificity: a later layer wins over an earlier one, and within a layer the role-specific key wins over the shared key. With neither key in any layer, a Codex role SHALL receive the shipped default. The shared key and the shipped default SHALL NOT apply to an AGY dispatch. The recorded timeout source SHALL be the selected key name, or `default`; a configuration layer carries no scope name.

#### Scenario: Shared timeout override

- **WHEN** a layer sets `codex_timeout_secs=900` and no layer has a role-specific value
- **THEN** every Codex role receives an effective budget of `900` seconds

#### Scenario: Role-specific timeout override

- **WHEN** one layer sets `codex_timeout_secs=900` and `codex_worker_timeout_secs=1800`
- **THEN** `codex-worker` receives `1800` and other Codex roles receive `900`

#### Scenario: Project value overrides global value

- **WHEN** the global layer sets `codex_timeout_secs=900` and the later project layer sets `codex_timeout_secs=1200`
- **THEN** the effective shared value is `1200`

#### Scenario: Project shared value overrides global role value

- **WHEN** the global layer sets `codex_worker_timeout_secs=1800` and the later project layer sets only `codex_timeout_secs=900`
- **THEN** `codex-worker` receives `900` because the layer is selected before role specificity

#### Scenario: Project role value overrides global shared value

- **WHEN** the global layer sets `codex_timeout_secs=900` and the later project layer sets `codex_worker_timeout_secs=1800`
- **THEN** `codex-worker` receives `1800`

#### Scenario: No configured value

- **WHEN** no layer sets a role-specific or shared key for a Codex role
- **THEN** the effective budget is `360` and the source is `default`

### Requirement: Timeout values are validated before dispatch

The selected Codex value SHALL be an integer, or a string of decimal digits, greater than or equal to zero. The integer `0` SHALL explicitly disable the portable runner deadline. An empty, fractional, negative, non-integer, or otherwise malformed selected value SHALL emit a configuration error and prevent the affected Codex dispatch; no other layer or key SHALL replace it.

#### Scenario: Zero disables the backstop

- **WHEN** a role timeout is configured as `0`
- **THEN** the immutable context records an intentional no-deadline invocation

#### Scenario: Invalid timeout is rejected

- **WHEN** the selected timeout is `abc`, negative, fractional, or otherwise malformed
- **THEN** configuration validation fails before Codex starts
- **AND** the error names the key and the accepted form

### Requirement: Role and effective budget bind into immutable transport context

Codex `codex-worker`, `codex-reasoner`, and `codex-reviewer` dispatches SHALL bind a validated
role marker and effective budget into `dhpk.cli.context.v1` before invoking the
compatibility wrapper. The three-argument wrapper invocation is callable only
when that attested context is supplied. Adapters and runners SHALL take the
budget from that context and SHALL NOT read it from the environment.

#### Scenario: Worker receives role budget

- **WHEN** `codex-worker` resolves a role-specific budget
- **THEN** the context carries the `codex-worker` role and that budget

#### Scenario: Three-argument invocation keeps the context requirement

- **WHEN** `run-codex.sh` is invoked with its three positional arguments and no override
- **THEN** it remains callable only with dispatcher-created context carrying the resolved budget

### Requirement: Timeout configuration documentation stays lockstep

The plugin manifest and the English and Traditional Chinese configuration docs SHALL describe the same timeout keys, defaults, validation, precedence, and disabled semantics.

#### Scenario: Configuration documentation is checked

- **WHEN** a timeout key is added
- **THEN** the catalog and configuration tests verify exact key coverage

### Requirement: Resolved timeout is runner-observed evidence

The resolved timeout SHALL enter the normalized request and be
observed/classified by the shared runner. `0` remains an explicit disabled backstop.

#### Scenario: Backend-native 124 is not a timeout

- **WHEN** a provider exits 124 before the runner deadline
- **THEN** the receipt status is `FAILED`, not `TIMEOUT`
