# agy-cli-subagent-plugin Specification

## Purpose

Define the AGY form of the build, the adaptation of agent files to the AGY contract, and the evidence boundary between adapted files, AGY discovery, and runtime Subagent execution.

## Requirements

### Requirement: AGY publication is an explicit inventory surface

The inventory `agy_plugin` entry SHALL list the agents and rules of the AGY form and a versioned install-path contract. The build writes the form into `dist/plugin/`, which `agy plugin install` puts at `~/.gemini/config/plugins/dhpk/`. The contract SHALL keep `~/.gemini/antigravity-cli/plugins/dhpk/` as a legacy candidate for detection.

#### Scenario: Inventory selects the AGY form

- **WHEN** the build runs
- **THEN** the AGY agents and rules are the listed ones, with the agent trap sheets and, when an agent names them, the dispatch support files

#### Scenario: Undeclared file is present

- **WHEN** `dist/plugin/` holds a file that the build does not produce
- **THEN** `npm run build -- --check` reports it

### Requirement: AGY package layout is schema-valid and contained

The AGY form SHALL be `.antigravity-plugin/plugin.json` named `dhpk`, with `agents/` and `rules/` at the root of `dist/plugin/` and the shared `skills/`. A selected source that is missing, is a symlink or escapes the source root SHALL fail the build.

#### Scenario: Source escapes its root

- **WHEN** a selected agent or rule path leaves the source root or passes through a symlink
- **THEN** the build fails

### Requirement: AGY rule activation follows a fixed map

The AGY rule rendering SHALL take each rule's `trigger` and `description` from one fixed map keyed by canonical rule path, never from the rule's heading. The execution-policy kernel SHALL be `always_on`, and each other mapped rule `model_decision`. A rule without a map entry SHALL fail generation with its path.

#### Scenario: Kernel rule is always on

- **WHEN** the AGY form is generated
- **THEN** the execution-policy kernel rule declares `always_on` and the fixed
  kernel description

#### Scenario: Unmapped rule fails generation

- **WHEN** a selected rule has no map entry
- **THEN** generation fails and names the rule path

### Requirement: Agent frontmatter is adapted without changing canonical sources

The AGY adapter SHALL accept `tools:` as either a YAML/JSON array or a comma-separated scalar, and SHALL emit one deterministic array.

It SHALL map tools as follows:
- `Read` to `view_file`
- `Write` to `write_to_file`
- `Edit` to `replace_file_content`
- `Bash` to `run_command`
- `Grep` to `grep_search`
- `Glob` to `list_dir`
- `WebSearch` to `search_web`
- `WebFetch` to `read_url_content`
- `Agent` and `Skill` to `invoke_subagent`

A `mcp__server__tool` entry SHALL be normalized to `mcp_server_tool` only when the generated package declares `server` in its own MCP configuration. Otherwise the adapter SHALL drop the tool from the generated frontmatter and SHALL list it in the adapter result as a dropped tool with its agent path. The reason is that AGY fails to construct a subagent whose declared tool is not in the host registry.

The adapter SHALL map models as `opus → pro`, `sonnet → pro`, `fable → flash`, and `haiku → flash_lite`. It SHALL preserve valid AGY enum values, and SHALL use `inherit` when no model is declared.

The adapter SHALL accept native `view_file` in tool frontmatter. It SHALL reject `read_file` there as unsupported, reporting the agent path.

Adaptation SHALL preserve Markdown body bytes, including literal `read_file` references.

#### Scenario: Claude-style frontmatter is adapted

- **WHEN** an agent contains `tools: Read, Grep, Glob`, `model: sonnet`, and
  a normal Markdown body
- **THEN** the generated agent contains `tools: [view_file, grep_search, list_dir]`,
  `model: pro`, and the unchanged body

#### Scenario: Native view_file is already compatible

- **WHEN** an already-compatible agent declares `tools: ["view_file"]` and
  `model: inherit`
- **THEN** adaptation leaves the file byte-identical and reports no change

#### Scenario: Unsupported read_file is declared in frontmatter

- **WHEN** an agent declares `tools: [read_file]`
- **THEN** adaptation fails with the unsupported tool name and agent path

#### Scenario: Body literals survive Read adaptation

- **WHEN** an agent declares `tools: [Read, view_file, Read, Write]` and its
  Markdown body contains a literal `read_file` reference
- **THEN** the generated tools are `[view_file, write_to_file]` and the
  Markdown body remains byte-identical

#### Scenario: Adaptation is idempotent

- **WHEN** the adapter runs twice on an already adapted agent
- **THEN** the second output is byte-identical and reports no further change

#### Scenario: Unknown model is encountered

- **WHEN** an agent declares a model outside the supported AGY enum and the
  compatibility matrix has no alias
- **THEN** adaptation fails with the agent path and model value rather than
  silently selecting a fallback

#### Scenario: MCP tool without a packaged server is dropped

- **WHEN** an agent declares `tools: Read, Grep, mcp__gitnexus__impact` and
  the generated package declares no `gitnexus` MCP server
- **THEN** the generated tools are `[view_file, grep_search]`, the adapter
  result lists `mcp__gitnexus__impact` as dropped with the agent path, and
  the Markdown body remains byte-identical

#### Scenario: MCP tool with a packaged server is kept

- **WHEN** an agent declares `mcp__context7__query_docs` and the generated
  package declares a `context7` MCP server
- **THEN** the generated tools include `mcp_context7_query_docs`

### Requirement: Unsupported Claude metadata is removed with an audit result

The generated AGY frontmatter SHALL contain only the AGY allowlist
(`name`, `description`, `tools`, and `model`). Claude-only fields such as
`effort`, `maxTurns`, `color`, and `skills` SHALL be removed from the
projection. The adapter result SHALL list every dropped field and warning;
canonical source files SHALL remain unchanged.

#### Scenario: Unsupported fields are projected safely

- **WHEN** an agent contains `effort`, `maxTurns`, `color`, or `skills`
- **THEN** those keys are absent from the AGY file, the result records them in
  `droppedFields`, and the source agent is byte-identical

#### Scenario: Unsupported field is not silently accepted

- **WHEN** a new non-allowlisted field appears in a source agent
- **THEN** the field is removed, and the result lists it with a warning

### Requirement: AGY receipts are owner-scoped

An AGY receipt, of an installed copy or of an adapter staging tree, SHALL name the owner that `scripts/lib/platform-provenance.js` assigns to the `agy-plugin` surface and record a fingerprint for its files. A receipt of another surface or owner SHALL NOT establish AGY ownership. The adapter SHALL verify a staging receipt before it writes and SHALL refuse an installed plugin directory.

#### Scenario: Foreign receipt is presented

- **WHEN** a receipt of another surface is read for an AGY copy
- **THEN** reading reports an ownership mismatch

#### Scenario: Staging receipt disagrees

- **WHEN** a staging file does not match its recorded fingerprint
- **THEN** the adapter fails before it changes a file

### Requirement: Discovery probes do not invoke agy plugin install

Isolated discovery probes MUST NOT invoke `agy plugin install`.

#### Scenario: Discovery probe does not install

- **WHEN** the AGY project probe runs
- **THEN** it gives a copy of the project to `agy` with `--add-dir` in plan mode and runs no `agy plugin` command

### Requirement: AGY verification reports separate support states

AGY verification SHALL report structural validation and runtime execution as separate results from the closed set `PASS`, `FAIL`, `NOT_RUN`, `NOT_CONFIGURED`, `SKIP_INCOMPATIBLE`, `BLOCKED` and `UNAVAILABLE`. A static manifest, receipt or discovery result SHALL NOT upgrade runtime support.

#### Scenario: Runtime probe is not requested

- **WHEN** the AGY project probe runs without `--execute`
- **THEN** the result is `NOT_RUN`

#### Scenario: AGY CLI is unavailable

- **WHEN** the artifact is structurally valid and `agy` is not on `PATH`
- **THEN** the result is `UNAVAILABLE` and no runtime support is claimed

#### Scenario: Read-only probe passes

- **WHEN** the executed probe returns its expected marker
- **THEN** the result is `PASS` and carries the receipt plan and artifact fingerprints

### Requirement: AGY prompt and confirmation channels stay compatible

AGY SHALL retain the attested `-p` prompt argument because its supported stream
prompt mode consumes stdin. It SHALL send only exact bounded `Y\n` confirmation
on stdin, never inherit caller stdin, and never silently retry another transport.

#### Scenario: AGY plan confirmation is bounded

- **WHEN** AGY launches in accept-edits mode
- **THEN** its stdin is exactly `Y\n` and its prompt remains the attested `-p`
  argument
