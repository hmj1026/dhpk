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

### Requirement: rules/execution-policy.md documents its own resolution order

`rules/execution-policy.md` SHALL state, near its top, the `POLICY_BUNDLE_ROOT`
self-locating resolution mechanism — and so SHALL any execution-bundle mirror
of it shipped inside a Skill's
`references/execution-bundle/rules/execution-policy.md` (per
`skill-directory-self-containment`): resolve the real path of the selected
`<bundle-root>/rules/execution-policy.md`, derive `POLICY_BUNDLE_ROOT` as the
real parent of that file's containing `rules` directory (the repository root
for the canonical policy, or the Skill's `references/execution-bundle`
directory for a raw Skill), and resolve required references beneath that
base. It SHALL explicitly state that the base is not inferred from an active
Skill, environment variable, checkout search, or fallback chain —
superseding the prior two-tier project-override / `${CLAUDE_PLUGIN_ROOT}`
fallback description for these self-locating files specifically. The
"Project overrides" note (a project's own short delta file) remains a
separate, unrelated concept and MAY still mention the bare project-local
path without restating this file's own resolution mechanism.

#### Scenario: Resolution order stated at the top of the file

- **WHEN** the first section of `rules/execution-policy.md` (or one of its
  execution-bundle mirrors) is read
- **THEN** it SHALL explicitly state the `POLICY_BUNDLE_ROOT` self-locating
  resolution mechanism and the prohibition on inferring the base from an
  environment variable, checkout search, or fallback chain
