# portable-core-package Specification

## Purpose

Defines the single multi-Host dhpk package: one shared set of skills that every Host loads unchanged, Host Extensions that only their own Host loads, and the build, validation, and marketplace rules that keep it reproducible from the Canonical Sources.

## Requirements

### Requirement: One package serves every Host

The repository SHALL commit exactly one core package directory, `dist/plugin/`, and one stack package directory, `dist/stacks/`. `dist/plugin/` SHALL contain one `skills/` directory that every supported Host (Claude Code, Codex, Cursor, AGY) discovers, plus one manifest per Host: `.codex-plugin/plugin.json` in Codex's native form, `.claude-plugin/plugin.json`, `.cursor-plugin/plugin.json`, and `.antigravity-plugin/plugin.json`. The package root SHALL NOT contain a `plugin.json`, because AGY strict validation rejects one beside `.antigravity-plugin/plugin.json`. The skill set SHALL be identical for every Host.

#### Scenario: Same skills on every Host

- **WHEN** the package is built from a given source revision
- **THEN** the set of skill directories each Host manifest resolves to is the single `dist/plugin/skills/` set, with no Host-specific skill subset

#### Scenario: Codex manifest is native

- **WHEN** `dist/plugin/.codex-plugin/plugin.json` is read
- **THEN** it names `dhpk`, carries the `package.json` version, points `skills` at `./skills/`, and carries the listing `interface`, and no root `plugin.json` exists

### Requirement: Host Extensions load only on their own Host

Subagents, hooks, and rules that only one Host understands SHALL be placed so that only that Host loads them. The package root `agents/` and `rules/` SHALL hold the AGY form. Claude Code agents and hooks SHALL live under `com.anthropic.claude-code/` and be referenced only from `.claude-plugin/plugin.json`, which SHALL list each agent file individually. Cursor agents and rules SHALL live under `com.cursor/` and be referenced only from `.cursor-plugin/plugin.json`.

#### Scenario: Claude hooks are invisible to other Hosts

- **WHEN** the package is installed on Codex, Cursor, or AGY
- **THEN** that Host loads no hook defined under `com.anthropic.claude-code/`

#### Scenario: Each Host loads its own agents only

- **WHEN** the package is installed on Claude Code or Cursor
- **THEN** that Host lists the agents from its own extension directory and none of the AGY-form agents at the package root

### Requirement: Package root excludes default-loaded entries

The `dist/plugin/` root SHALL NOT contain `plugin.json`, `hooks/`, `hooks.json`, `commands/`, `bin/`, `.mcp.json`, `mcp.json`, or `mcp_config.json`, because at least one Host loads or rejects each by default. The `skills/` tree SHALL contain only skill directories. All manifest component paths SHALL start with `./`, resolve inside the package root, and contain no `..` segment. The package SHALL contain no symlinks.

#### Scenario: Forbidden root entry fails the build check

- **WHEN** a build places any forbidden entry at the package root
- **THEN** the package check fails and names the entry

### Requirement: Single-pass reproducible build

One command, `npm run build`, SHALL write `dist/plugin/` and `dist/stacks/` from the Canonical Sources in a single pass, without writing outside the checkout and without a second generation step. Running it twice on the same revision SHALL produce byte-identical output. CI SHALL fail when a rebuild changes any tracked file under `dist/plugin/` or `dist/stacks/`.

#### Scenario: Stale package is caught

- **WHEN** a Canonical Source changes and the committed package was not rebuilt
- **THEN** the CI rebuild check fails and lists the changed package files

#### Scenario: Rebuild is stable

- **WHEN** `npm run build` runs twice with no source change
- **THEN** the second run changes no file

### Requirement: Host validators pass

CI SHALL run `claude plugin validate --strict` and `agy plugin validate --strict` against `dist/plugin/` and fail on any error or unresolved warning. A missing validator CLI SHALL fail the check as `UNAVAILABLE`, never pass it. CI installs AGY through the official installer (`https://antigravity.google/cli/install.sh`), which only serves the latest release, so CI records the installed version and warns when it differs from the recorded one.

#### Scenario: Validator unavailable

- **WHEN** the CI job cannot run one of the Host validators
- **THEN** the check reports `UNAVAILABLE` and the job fails

### Requirement: Marketplaces source the shared package

The repository root SHALL provide a Claude marketplace (`.claude-plugin/marketplace.json`), a Codex marketplace (`.agents/plugins/marketplace.json`), and a Cursor marketplace (`.cursor-plugin/marketplace.json`) whose `dhpk` entries source `./dist/plugin` and whose `dhpk-stacks` entries, where the Host supports stacks, source `./dist/stacks`. Plugin names SHALL stay `dhpk` and `dhpk-stacks`. The Claude and Codex entries SHALL move to the shared package only after the parity gate shows the shared package carries every skill, agent, and hook the entry's previous package carried.

#### Scenario: In-place update for existing users

- **WHEN** a Claude Code user who installed `dhpk@dhpk` updates the marketplace after the move
- **THEN** the plugin updates under the same name with the same skills, agents, and hooks

#### Scenario: Parity gate blocks the move

- **WHEN** the shared package lacks a skill, agent, or hook that the previous Claude or Codex package carried
- **THEN** the marketplace entry keeps its previous source and the gate reports the missing items

### Requirement: Host behaviour probes gate the layout

Before the marketplace move, the change SHALL record Consumer Evidence from disposable isolated environments for: that Cursor reads `.cursor-plugin/plugin.json` in the shipped layout; whether Cursor loads plugin `agents`; whether Cursor shows duplicate agents when `.claude/agents/` holds the same names; whether `agy plugin install` accepts a GitHub subdirectory URL; and that no Host loads another Host's extension directory. Each probe SHALL record the client version and a result of `PASS`, `FAIL`, `UNAVAILABLE`, or `BLOCKED`.

#### Scenario: Probe cannot run

- **WHEN** a required client is unavailable in the probe environment
- **THEN** that probe is recorded as `UNAVAILABLE` and the dependent marketplace move does not proceed

### Requirement: The Codex manifest carries the public listing keywords

`dist/plugin/.codex-plugin/plugin.json` SHALL carry the listing `keywords`, so the Portable Core package is a complete Codex listing source after `plugins/dhpk/` is retired. `dist/plugin/` SHALL NOT carry a `fingerprints.json`; `npm run build -- --check` is the drift guard and compares the package byte for byte.

#### Scenario: Codex manifest lists keywords

- **WHEN** `dist/plugin/.codex-plugin/plugin.json` is read
- **THEN** it carries the listing `keywords`

#### Scenario: Package drift is detected without fingerprints

- **WHEN** a tracked file under `dist/plugin/` differs from a fresh build
- **THEN** `npm run build -- --check` fails, and `dist/plugin/` contains no `fingerprints.json`
