# cursor-plugin-projection Specification

## Purpose

Define the Cursor form of the build: the `.cursor-plugin/plugin.json` manifest, Cursor agents and rules in the Cursor extension directory of `dist/plugin/`, the shared skills, fixed rule activation, the dispatch contract, and separate evidence classes for discovery and runtime.

## Requirements

### Requirement: Cursor components form a Cursor Extension

The build SHALL write `.cursor-plugin/plugin.json` named `dhpk` into `dist/plugin/`, pointing `agents` and `rules` at `com.cursor/` directories and `skills` at `./skills/`. Every literal `com.cursor/` path that a Cursor document names SHALL be a file of the extension.

#### Scenario: The extension is built

- **WHEN** the Cursor form is built
- **THEN** it holds every canonical agent, every consumer rule, the agent trap sheets and the manifest, and no maintainer-only rule

### Requirement: Cursor reads the shared skills

The Cursor form SHALL NOT hold its own copy of a skill. Cursor SHALL load skills from the shared `skills/` directory of `dist/plugin/`.

#### Scenario: No Cursor skill copy

- **WHEN** the Cursor form is built
- **THEN** it emits no skill file, and the manifest `skills` field is `./skills/`

### Requirement: Cursor projection preserves canonical identity and policy

Cursor agents and rules SHALL keep their canonical names and adapt only what Cursor requires: agent frontmatter is `name`, `description`, `model` and `readonly`; rule frontmatter is `name`, `description`, `alwaysApply` and `globs`. A source document that Cursor cannot load SHALL fail the build.

#### Scenario: Cursor frontmatter needs adaptation

- **WHEN** a canonical agent holds Claude-only frontmatter
- **THEN** the Cursor file keeps the name, drops those fields and is `readonly` unless the agent can write or edit

#### Scenario: Unloadable document

- **WHEN** an agent has no description or a name that is not Cursor-safe
- **THEN** the build fails

### Requirement: The Cursor manifest declares no hooks and no secrets

The Cursor manifest SHALL declare `variables` as a schema with no property and SHALL NOT declare `hooks` or `commands`.

#### Scenario: Manifest content

- **WHEN** the Cursor manifest is built
- **THEN** it holds no secret value, no `hooks` key and no `commands` key

### Requirement: Cursor marketplace and local-install evidence is explicit

A static manifest or marketplace listing SHALL NOT count as runtime discovery evidence. The manual Cursor probe SHALL stage a disposable copy outside the checkout and leave the user's Cursor configuration to the maintainer, who records the client version and result.

#### Scenario: Probe fixture is staged

- **WHEN** `scripts/release/portable-core-cursor-probe.js` runs with an empty directory outside the checkout
- **THEN** it stages the copy and prints the manual steps

#### Scenario: No client probe

- **WHEN** the root marketplace is valid and no Cursor load was run
- **THEN** no runtime support is claimed

### Requirement: Cursor projection exposes the Provider-neutral dispatch contract

The dispatch projection of the `cursor-plugin` surface SHALL carry the same Role, authority, Effort, Transport, fallback and receipt contract as every other surface. A Cursor Host SHALL keep an explicit external target and SHALL NOT replace it with a Cursor native Model.

#### Scenario: Explicit external target

- **WHEN** a Cursor Host names a Claude Code or Codex CLI target and its policy and evidence allow it
- **THEN** the resolved target keeps that Provider and Model

#### Scenario: Denied Provider

- **WHEN** the Host policy denies the named Provider
- **THEN** resolution is `BLOCKED` without a probe

#### Scenario: Fallback is visible

- **WHEN** an explicit target is unavailable before side effects and fallback is allowed
- **THEN** the decision names the selected target and records the failed one

### Requirement: Cursor runtime evidence distinguishes projection from execution

The Cursor projection SHALL report package discovery, projection parity,
Provider availability, and actual SubAgent execution as separate evidence
classes. A valid
Cursor manifest SHALL not be treated as proof that Claude Code, Codex CLI, AGY,
or Cursor native execution is available.

#### Scenario: Static projection without runtime probe

- **WHEN** the Cursor package validates structurally but no Provider runtime
  probe has run
- **THEN** projection validation may pass structurally but execution remains
  `NOT_RUN` or `UNAVAILABLE`

#### Scenario: Missing external runtime is explicit

- **WHEN** Cursor requests Codex CLI but the executable or authentication is
  unavailable
- **THEN** the report names the missing evidence and applies only the permitted
  fallback policy

### Requirement: Cursor rule activation follows a fixed map

The Cursor rule rendering SHALL take each rule's `alwaysApply` and `description` from one fixed map keyed by canonical rule path, never from the rule's heading. The execution-policy kernel SHALL be `alwaysApply: true`, and each other mapped rule `false`. AGY SHALL use the same map: `always_on` is `true` and `model_decision` is `false`. A rule without a map entry SHALL fail generation with its path.

#### Scenario: Kernel rule is always applied

- **WHEN** the Cursor projection is generated
- **THEN** the projected execution-policy kernel rule declares
  `alwaysApply: true` and the fixed kernel description

#### Scenario: Conditional rule carries a request description

- **WHEN** the Cursor projection is generated
- **THEN** the projected full execution policy declares `alwaysApply: false`
  and the same description as its AGY `model_decision` entry

#### Scenario: Unmapped rule fails generation

- **WHEN** a canonical rule has no map entry
- **THEN** generation fails and names the rule path
