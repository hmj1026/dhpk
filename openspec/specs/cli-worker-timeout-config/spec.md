# cli-worker-timeout-config Specification

## Purpose

Define dispatcher-resolved deadline configuration for the contained CLI runner.

## Requirements

### Requirement: Codex timeout budgets are first-class layered configuration

The plugin SHALL expose `codex_timeout_secs`, plus role-specific `codex_worker_timeout_secs`, `codex_reasoner_timeout_secs`, and `codex_reviewer_timeout_secs`; none of these four keys SHALL have a manifest default, and the shipped default of `360` seconds SHALL be the launcher's own. When `CLAUDE_PROJECT_DIR` is set and not empty, the dispatch launcher SHALL block the dispatch, with a message that names the variable, unless it is the absolute path of a directory that can be inspected. The removed keys `codex_fast_worker_timeout_secs`, `codex_deep_reasoner_timeout_secs`, and `codex_bridge_timeout_secs` SHALL NOT be applied from any scope. The dispatch launcher SHALL read the values a user set for the plugin in the global settings and then in the project settings (`settings.local.json` when it exists, else `settings.json`), and SHALL apply its `--config-layer` files after them. It SHALL NOT take a manifest default or a `CLAUDE_PLUGIN_OPTION_*` variable as a value. A settings file that exists and cannot be read or parsed SHALL block the dispatch with a message that names the file and not its content. It SHALL select the layer before role specificity: a later layer wins over an earlier one, and within a layer the role-specific key wins over the shared key. With neither key in any layer, a Codex role SHALL receive the shipped default. The shared key and the shipped default SHALL NOT apply to an AGY dispatch. The immutable context SHALL record the timeout source: `global:<key>` or `project:<key>` for a settings file, the key name for a `--config-layer` file, or `default`.

#### Scenario: Setting without a layer file

- **WHEN** the project settings hold only `codex_timeout_secs=900` and no layer file is given
- **THEN** the context records `900` with source `project:codex_timeout_secs`

#### Scenario: Worktree of the project

- **WHEN** the work directory is a linked worktree and `CLAUDE_PROJECT_DIR` is not set
- **THEN** the project settings of the main checkout apply

#### Scenario: Project directory that names no directory

- **WHEN** `CLAUDE_PROJECT_DIR` is a relative path, a file, a missing directory, or a directory that cannot be inspected
- **THEN** the launcher blocks before the client starts and names the variable

#### Scenario: Shared timeout override

- **WHEN** a layer sets `codex_timeout_secs=900` and no layer has a role-specific value
- **THEN** every Codex role receives an effective budget of `900` seconds

#### Scenario: Role-specific timeout override

- **WHEN** one layer sets `codex_timeout_secs=900` and `codex_worker_timeout_secs=1800`
- **THEN** `cli-worker` with Codex receives `1800` and other Codex roles receive `900`

#### Scenario: Project value overrides global value

- **WHEN** the global layer sets `codex_timeout_secs=900` and the later project layer sets `codex_timeout_secs=1200`
- **THEN** the effective shared value is `1200`

#### Scenario: Project shared value overrides global role value

- **WHEN** the global layer sets `codex_worker_timeout_secs=1800` and the later project layer sets only `codex_timeout_secs=900`
- **THEN** `cli-worker` with Codex receives `900` because the layer is selected before role specificity

#### Scenario: Project role value overrides global shared value

- **WHEN** the global layer sets `codex_timeout_secs=900` and the later project layer sets `codex_worker_timeout_secs=1800`
- **THEN** `cli-worker` with Codex receives `1800`

#### Scenario: No configured value

- **WHEN** no layer sets a role-specific or shared key for a Codex role
- **THEN** the effective budget is `360` and the source is `default`

### Requirement: Grok timeout budgets follow the Codex rules

The plugin SHALL expose `grok_timeout_secs`, `grok_worker_timeout_secs`, `grok_reasoner_timeout_secs`, and `grok_reviewer_timeout_secs`. They SHALL have the layers, the precedence, the validation, the shipped default of `360` seconds and the recorded sources of the four Codex keys. A key of one CLI SHALL NOT apply to a dispatch of another CLI.

#### Scenario: Shared Grok value

- **WHEN** a layer sets `grok_timeout_secs=900` and `codex_timeout_secs=600`, and no layer has a role-specific value
- **THEN** each Grok role receives `900` and each Codex role receives `600`

### Requirement: Timeout values are validated before dispatch

The selected Codex or Grok value SHALL be an integer, or a string of decimal digits, greater than or equal to zero. The integer `0` SHALL explicitly disable the portable runner deadline. An empty, fractional, negative, non-integer, or otherwise malformed selected value SHALL emit a configuration error and prevent the affected dispatch; no other layer or key SHALL replace it.

#### Scenario: Zero disables the backstop

- **WHEN** a role timeout is configured as `0`
- **THEN** the immutable context records an intentional no-deadline invocation

#### Scenario: Invalid timeout is rejected

- **WHEN** the selected timeout is `abc`, negative, fractional, or otherwise malformed
- **THEN** configuration validation fails before Codex starts
- **AND** the error names the key and the accepted form

### Requirement: Role and effective budget bind into immutable transport context

Codex `cli-worker`, `cli-reasoner`, and `cli-reviewer` dispatches SHALL bind a validated
role marker and effective budget into `dhpk.cli.context.v1` before invoking the
compatibility wrapper. The three-argument wrapper invocation is callable only
when that attested context is supplied. Adapters and runners SHALL take the
budget from that context and SHALL NOT read it from the environment.

#### Scenario: Worker receives role budget

- **WHEN** `cli-worker` with Codex, or its alias `codex-worker`, resolves a role-specific budget
- **THEN** the context carries the effective role `cli-worker` and that budget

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
