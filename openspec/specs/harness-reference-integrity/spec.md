# harness-reference-integrity Specification

## Purpose

Keep shipped harness references resolvable and maintained documentation free
of predecessor-brand strings while excluding local development records.

## Requirements

### Requirement: Rule-file references resolve

Every `@rules/<file>` reference in shipped harness markdown (`skills/`, `commands/`, `agents/`, `rules/`, `modules/*/{skills,commands,agents}/`) SHALL resolve to an existing file under `rules/`. The reference-integrity check SHALL fail when a referenced rule file does not ship.

#### Scenario: A skill references a rule that does not ship

- **WHEN** a shipped SKILL.md contains `@rules/<name>.md` and `rules/<name>.md` does not exist
- **THEN** the reference-integrity check reports the file, line, and missing target, and exits non-zero

#### Scenario: All rule references resolve

- **WHEN** every `@rules/<file>` reference points at a file present in `rules/`
- **THEN** the reference-integrity check passes for the rule-reference class

### Requirement: Slash-command references resolve

Every `/dhpk:<name>` reference in shipped harness markdown SHALL resolve to a registered command (`commands/<name>.md` or a registered module command) or a shipped skill (`skills/<name>/SKILL.md` or a registered module skill). Imperative handoff phrases such as `invoke`, `run`, or `use` followed by a named capability SHALL resolve through the same canonical registry. The check SHALL fail on a reference whose target does not exist, unless the reference is listed in an explicit whitelist of intentional examples or an explicit alias map resolves it to a canonical target.

#### Scenario: Docs reference a command name that does not resolve

- **WHEN** shipped markdown references `/dhpk:harness-setup` and no registered command or skill named `setup` exists
- **THEN** the reference-integrity check reports the dangling reference and exits non-zero

#### Scenario: An intentional example is whitelisted

- **WHEN** a doc illustrates a hypothetical command listed in the whitelist
- **THEN** the reference-integrity check skips it and does not fail

#### Scenario: A natural-language handoff names a missing capability

- **WHEN** a workflow says to invoke `compact-save` but no skill or command with that canonical name is registered
- **THEN** validation reports the line and requires a supported replacement or an explicit optional-capability gate

#### Scenario: A legacy alias has a canonical replacement

- **WHEN** a workflow names `opsx-post-obs` and the registry defines `dhpk-opsx-post-observation`
- **THEN** validation requires the canonical name or an alias-map entry that resolves to it

### Requirement: Script path references resolve

Explicit path references of the form `${CLAUDE_PLUGIN_ROOT}/<path>` in shipped harness markdown SHALL resolve to existing files in the repository. The check SHALL fail on such a reference whose target does not exist; placeholders and consumer-side paths are skipped. A bare `scripts/…` or `hooks/…` mention in prose is not resolved.

#### Scenario: A shipped document references a deleted script

- **WHEN** shipped markdown references `${CLAUDE_PLUGIN_ROOT}/<path>` and that file has been removed
- **THEN** the reference-integrity check reports the dangling path and exits non-zero

### Requirement: Shipped assets carry no predecessor-brand strings

Shipped harness assets (`skills/`, `commands/`, `agents/`, `rules/`, `modules/*/**`, and maintained `docs/`) SHALL NOT contain the predecessor brand on a `sd0x` word boundary (covering `sd0x-dev-flow`, `.sd0x`, and `sd0x_version`). The reference-integrity check SHALL exclude local `docs/design/`, `docs/evidence/`, and legacy `docs/knowledge/` records. It SHALL fail on such occurrences in shipped assets except enumerated intentional back-compat legacy-read references (the installer reads the pre-rename manifest path/key once for migration). CHANGELOG history SHALL remain exempt.

#### Scenario: A command still names the pre-rename plugin

- **WHEN** a shipped command globs `~/.claude/plugins/**/sd0x-dev-flow/...` or writes `.sd0x/install-state.json`
- **THEN** the reference-integrity check reports the file, line, and brand string, and exits non-zero

#### Scenario: History and local development records are exempt

- **WHEN** `CHANGELOG.md` or an artifact under `docs/design/`, `docs/evidence/`, or legacy `docs/knowledge/` records the historical `sd0x-dev-flow` name
- **THEN** the check treats it as whitelisted and does not fail

#### Scenario: Maintained documentation remains checked

- **WHEN** a document under `docs/contracts/` carries the historical `sd0x-dev-flow` name without an enumerated legacy-read exception
- **THEN** the check reports the brand string and exits non-zero

#### Scenario: An enumerated back-compat legacy-read is exempt

- **WHEN** a shipped installer skill reads the legacy `.sd0x/install-state.json` / `sd0x_version` for one-time migration and that line is listed in the guard's back-compat whitelist
- **THEN** the check treats it as whitelisted and does not fail

### Requirement: Reference integrity is wired into the test suite

The reference-integrity check SHALL run as part of the repository's standard test entry point (`node tests/run-all.js`), so CI fails on any dangling reference introduced by a change.

#### Scenario: CI catches a newly introduced dangling reference

- **WHEN** a pull request adds a skill referencing a non-existent rule file and CI runs the test suite
- **THEN** the suite fails with the reference-integrity finding

### Requirement: Bare skill invocations and skill paths resolve

The reference-integrity guard SHALL also check the bare form of a `dhpk:<name>` token, not only the slash form. A token in a code span, or preceded by whitespace, `(`, or the start of a line, SHALL resolve under the same rule as the slash form. A `:`-namespaced token SHALL be skipped.

The guard SHALL also check `skills/<name>/` paths, whether bare or `${CLAUDE_PLUGIN_ROOT}`-anchored. When `<name>` is a single kebab-case segment, `skills/<name>/` SHALL be an existing skill directory. The following SHALL be excluded:
- consumer or host install paths
- package projection paths
- placeholders and globs

The check SHALL cover the files the guard already scans, plus `agent-traps/` and the root README files. It SHALL exclude historical records: the changelog, evidence logs, design records, and OpenSpec content.

#### Scenario: Stale bare invocation fails

- **WHEN** a scanned file contains `dhpk:dhpk-yii1-security-audit` and no such
  skill or command exists
- **THEN** the guard reports the file, line, and unresolved name, and exits non-zero

#### Scenario: Stale skill path fails

- **WHEN** an agent trap references `skills/dhpk-php-runtime-router/references/x.md`
  and `skills/dhpk-php-runtime-router/` does not exist
- **THEN** the guard reports the file, line, and missing skill directory

#### Scenario: Consumer install path is ignored

- **WHEN** a scanned file mentions `.agents/skills/<name>/` or `skills/*/`
- **THEN** the guard does not report it
