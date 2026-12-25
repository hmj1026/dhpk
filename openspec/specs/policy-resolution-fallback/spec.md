# policy-resolution-fallback Specification

## Purpose

Define the two-tier resolution and integrity rules for references to the
project override and plugin-shipped execution policy.

## Requirements

### Requirement: execution-policy.md references state the project-override / plugin-default fallback mechanism

A reference from an agent or skill definition to the project override `.claude/rules/execution-policy.md` SHALL state the two-tier resolution mechanism — the project file takes precedence when present (as a delta overlay), otherwise resolve to `${CLAUDE_PLUGIN_ROOT}/rules/execution-policy.md` (the plugin SSOT) — rather than a bare, single, environment-assuming path.

#### Scenario: ui-ux-verifier agent reference is dual-path

- **WHEN** `agents/ui-ux-verifier.md`'s References section is inspected
- **THEN** its `execution-policy.md` reference SHALL state both the project-local path and the `${CLAUDE_PLUGIN_ROOT}` fallback, with the precedence rule stated or clearly implied

#### Scenario: harness-reviser agent reference is dual-path

- **WHEN** `agents/harness-reviser.md`'s reviewer-policy reference is inspected
- **THEN** its `execution-policy.md` reference SHALL state both the project-local path and the `${CLAUDE_PLUGIN_ROOT}` fallback

### Requirement: The policy kernel states how the policy base resolves

`rules/execution-policy-kernel.md`, and each execution-bundle copy of it, SHALL
state that `POLICY_BUNDLE_ROOT` resolves from the owning skill bundle or the
repository root. The `flow-guide` Skill SHALL resolve its bundled policy
resources from that bundle only, with no checkout, sibling Skill, environment
variable, or upward search.

#### Scenario: A bundled resource is missing

- **WHEN** `flow-guide` cannot find a required resource inside its bundle
- **THEN** it reports `BLOCKED_RESOURCE_MISSING` and does not search elsewhere
