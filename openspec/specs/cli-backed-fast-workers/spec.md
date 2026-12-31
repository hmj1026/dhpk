# cli-backed-fast-workers Specification

## Purpose

Define the Codex, AGY and Grok Build mechanical-worker contracts while routing all external
CLI execution through one immutable, contained transport boundary.

## Requirements

### Requirement: CLI-backed fast-worker agents preserve the mechanical contract

The plugin SHALL expose a mechanically equivalent `worker` contract for every
supported Provider Adapter. The `cli-worker` definition, which serves Codex, AGY and Grok Build,
and the Claude Code and Host-native workers use the same Provider-neutral Role contract. Each worker SHALL require
a precise task spec, make surgical edits only, independently run verification,
derive its edited-file list from the working tree, and escalate after three
failed verification attempts instead of guessing.

#### Scenario: Ambiguous spec escalates

- **WHEN** change intent, scope, authority, or verification is underspecified
- **THEN** the worker returns `BLOCKED` before invoking any external Provider

#### Scenario: Provider does not redefine the Role

- **WHEN** the same mechanical task is assigned to Claude Code, Codex CLI, AGY,
  or a Host-native Adapter
- **THEN** every worker reports canonical Role `worker` and records Provider
  separately

### Requirement: Provider invocation is immutable and transport-owned

The dispatcher SHALL resolve maximum Role authority, mode, assigned scope,
Provider-scoped Model, normalized Effort, deadline, prompt evidence, and a
named restricted runtime into a private normalized context. Compatibility
wrappers SHALL require that context and translate only legacy positional
arguments; they SHALL not fabricate authority, inherit ambient `PATH`, or add
mutable argv/options. The shared runner SHALL independently reconstruct the
named runtime evidence and exact Provider invocation before launch.

Each Provider Adapter SHALL retain its documented command, prompt, confirmation,
and Transport rules. Neither the worker nor Adapter SHALL use a different
Provider to simulate a missing target or retry after a side effect.

#### Scenario: Direct legacy call is blocked

- **WHEN** a caller invokes a compatibility wrapper without attested context
- **THEN** it returns `BLOCKED` before Provider execution

#### Scenario: Provider argv is altered

- **WHEN** a request contains an additional Provider flag or different runtime
- **THEN** the shared runner returns `BLOCKED` before Provider execution

#### Scenario: Model and Effort remain attested

- **WHEN** an Adapter receives a resolved Provider-scoped Model and normalized
  Effort
- **THEN** its translated invocation matches the attested values or returns
  `BLOCKED` without silently changing them

### Requirement: Timeout and receipt evidence are shared

The portable runner SHALL enforce the attested deadline, terminate its provider
process group when needed, and create one terminal `dhpk.cli.receipt.v1` with
status `SUCCEEDED`, `FAILED`, `BLOCKED`, or `TIMEOUT`. A `TIMEOUT` receipt is
the only accepted timeout evidence; a provider report is never independent
verification and no receipt uses `PARTIAL` as launch status.

#### Scenario: Runner timeout is contained

- **WHEN** either provider exceeds the attested deadline
- **THEN** the wrapper returns `124` and a contained `0600` terminal `TIMEOUT`
  receipt exists without a shell timeout binary

#### Scenario: A signal ends the run

- **WHEN** the launcher or the runner receives `SIGTERM`, `SIGHUP` or `SIGINT`
  while the provider works
- **THEN** the runner ends the provider process group, removes its private
  files, and writes a terminal `FAILED` receipt with the failure class
  `TIMEOUT_OR_INTERRUPTION`; the exit status is 128 plus the signal number

#### Scenario: A child of the ended CLI holds its output

- **WHEN** the CLI ended and a process that it left behind still holds an output
  stream after the bounded wait
- **THEN** the runner ends the provider process group, says so on stderr, keeps
  the result of the CLI, and exits without a further wait

### Requirement: Backend failure cannot silently widen or substitute work

Missing executable, authentication, authorization, rejected model, context, or verification errors SHALL be reported as `BLOCKED`; configured fallback may
apply only to a deterministic missing executable before a provider starts. The
agents SHALL never self-edit to simulate a provider or choose another provider
after an auth, model, execution, or timeout failure.

#### Scenario: Provider report claims success

- **WHEN** a provider exits successfully with a non-empty report
- **THEN** the worker still verifies the assigned scope independently before it
  reports completion

### Requirement: CLI Role Agents are explicit targets, not Role Aliases

`cli-worker`, `cli-reasoner`, and `cli-reviewer` SHALL be treated as CLI
Role Agents: each dispatch runs through the headless CLI of exactly one Target
Agent. `manifests/cli-registry.json` SHALL name the CLIs of each role:
`cli-worker` is a role of Codex, of AGY and of Grok Build, and the request names
which one; the two others are roles of Codex and of Grok Build, because AGY has no
option that enforces a read-only run. The CLI `grok` SHALL have the Target Agent
`cursor`, and the launcher SHALL block it when the detected Host is `cursor`. `codex-worker` and `agy-worker` SHALL be deprecated aliases of
`cli-worker`, `codex-reasoner` of `cli-reasoner`, and `codex-reviewer` of
`cli-reviewer`: each resolves to that effective role, pins its own CLI, and is
never an effective role. No CLI Role Agent or alias of one SHALL appear in the
Model Catalog's `role_aliases`.
Selecting one SHALL resolve as an explicit target (`codex-cli/<model>`,
`agy/<model>` or `grok/<model>`) validated by the Dispatch Engine, and the CLI role resolver
SHALL reject a Provider that the role or the alias does not permit. The CLI
role resolver SHALL own only role and mode authority checks and
`role_contract` evidence.

#### Scenario: Provider pin is legitimate

- **WHEN** the CLI role resolver is asked for `codex-worker` with Provider `agy`
- **THEN** it reports `BLOCKED` stating the role is not bound to that Provider

#### Scenario: The request names the CLI of the worker

- **WHEN** the CLI role resolver is asked for `cli-worker` with Provider `codex`,
  `agy` or `grok`
- **THEN** it resolves the effective role `cli-worker` with that CLI as the
  Provider constraint

#### Scenario: Worker request without a CLI

- **WHEN** a `cli-worker` request names no CLI, or a CLI that the registry does
  not list for the role
- **THEN** the agent returns `RESULT: BLOCKED`, edits nothing, and chooses no CLI

#### Scenario: Read-only role refuses AGY

- **WHEN** the CLI role resolver is asked for `cli-reasoner` or `cli-reviewer`,
  or an alias of one, with Provider `agy`
- **THEN** it reports `BLOCKED` and no `role_contract` is issued

#### Scenario: Grok Build does not dispatch to itself

- **WHEN** the launcher gets the CLI `grok` and the detected Host is `cursor`
- **THEN** it reports `BLOCKED`, writes no context and starts no CLI

#### Scenario: Deprecated alias resolves to its role

- **WHEN** the CLI role resolver is asked for a deprecated alias with its own CLI
- **THEN** it resolves the effective role of that alias, keeps the requested name
  in `requested_role`, and gives one deprecation warning

#### Scenario: CLI Role Agent is absent from the alias table

- **WHEN** the catalog `role_aliases` is loaded
- **THEN** it contains no entry for any CLI Role Agent or alias of one

#### Scenario: Retired role names stay blocked

- **WHEN** a caller requests `codex-fast-worker`, `codex-deep-reasoner`, or
  `agy-fast-worker`
- **THEN** resolution fails closed with retirement guidance naming the
  successor CLI Role Agent, or the alias of one

#### Scenario: Role and mode authority still enforced

- **WHEN** `cli-worker` or an alias of it is requested with mode `read-only`
- **THEN** the resolver reports `BLOCKED` because the role requires
  `workspace-write`, and no `role_contract` is issued

### Requirement: The shipped CLI dispatch closure includes selection support files

The native agent supporting-asset closure SHALL include the dispatch
configuration module and the Host profile manifest, in addition to the existing
contract, engine, and catalog files, so a standalone installed copy can resolve
a Role without a dhpk checkout.

#### Scenario: Shipped closure resolves

- **WHEN** the selector CLI is run from a generated native-agent package in an
  empty directory with module search paths cleared
- **THEN** it requires only files shipped in that package and returns a
  resolution or a `BLOCKED` result

#### Scenario: Closure listing is complete

- **WHEN** the support-file list is compared with the transitive `require`
  closure of the shipped selector and CLI role resolver
- **THEN** every required repository file is listed
