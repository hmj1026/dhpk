# Agent Distribution Context

This context defines the language for distributing skills across agent client surfaces and the model services they can invoke. Inside a definition, a bolded word is another term defined in this file.

## Integration and Execution

**Host**:
An agent client integration surface through which skills are installed, discovered, or invoked, such as Claude Code, Codex CLI, Cursor, Grok Build, or AGY.
_Avoid_: Platform, agent platform, provider (when referring to the client surface)

**Provider**:
The real model vendor that serves a **Model**, such as `anthropic`, `openai`, `google`, or `xai`. A **Host**'s own runtime is not a Provider: when Cursor runs an Anthropic model, the Provider is `anthropic`, the Host is Cursor, and `native` is the **Invocation Route**.
_Avoid_: Host, client, `cursor-native` (that name describes a Route, not a Provider)

**Target Agent**:
The agent client or CLI selected to receive and perform a worker task, such as Claude Code, Codex CLI, Cursor, or AGY. Grok Build is the program of the Target Agent `cursor`; `grok` is a spelling of it and the name of its dispatch CLI.
_Avoid_: Provider, Model

**Model**:
A provider-scoped model identity that can be selected for agent work; the same display name under different **Providers** represents different Models.
_Avoid_: Global model name, model alias

**Invocation Alias**:
A short, human-facing name accepted when selecting a **Target Agent** or CLI and resolved to one canonical identity; `claude` means `claude-code` and `codex` means `codex-cli`.
_Avoid_: Renamed Provider, Model alias (unless it specifically aliases a Model)

**Invocation Route**:
The way a current **Host** reaches a **Target Agent** or **Model**: `native` when the Host supports that call directly, or `headless-cli` when it calls another Agent through a non-interactive CLI. The Route is decided by the **Model Catalog**, never written by the user; the public target is `agent/model[:effort]`.
_Avoid_: Universal CLI route, Provider transport, `native` as a Target Agent name

**Role Alias**:
A policy or subagent name that resolves to exactly one canonical Role (`planner`, `reasoner`, `worker`, `reviewer`) and nothing else. A Role Alias never pins a **Target Agent**, **Provider**, or **Model**; a caller that wants a specific backend states an explicit target instead.
_Avoid_: Provider-bound role, backend alias

**CLI Role Agent**:
A role-named agent that does its work through the headless CLI of a **Target Agent**. The request names the CLI: `cli-worker`, `cli-reasoner` or `cli-reviewer` with `codex`. Selecting it is an explicit target choice. A deprecated alias of one, such as `codex-worker`, is an old name that fixes the CLI; it is not a **Role Alias**.
_Avoid_: Role Alias, provider-bound role

**Bounded Consult**:
A planner consult that checks a brief's stated facts against only the sources the brief names, spawns no discovery children, and reports missing facts as a blocker instead of exploring.
_Avoid_: Lightweight consult, Facts-only consult, quick plan

**Discovery Consult**:
A planner consult that may explore beyond the brief's named sources within its read and discovery-child budget.
_Avoid_: Full consult, default consult

**Role Default**:
The preferred **Target Agent**, **Model**, and Effort for one Role on one current **Host**, followed by an explicitly ordered fallback list when the preferred choice is unavailable before side effects.
_Avoid_: Global default, first catalog entry

**Model Floor**:
The lowest **Model** tier that one Role may be dispatched on; a dispatch below it is refused rather than run. Only some Roles have one; a Role without a Model Floor may run on any tier.
_Avoid_: model minimum, tier gate

**Host Adapter**:
A generated integration that renders the canonical distribution for one **Host** without owning a second skill catalog.
_Avoid_: Independent package, reverse-sync source

**Projection**:
A generated Host-facing representation of canonical skill content, with its own layout or packaging shape but the same ownership and stable capability identity.
_Avoid_: Canonical source, mirror inventory

**Shared Project Projection**:
The single project-local **Projection** of portable skills that **Hosts** bind to, owned by one **Projection Receipt**.
_Avoid_: Universal config root, `.agents` directory (when meaning the owned content)

**Native Projection**:
A **Host**-specific **Projection** in that Host's own configuration directory, holding the assets the Host cannot share, such as agents, rules, and commands.
_Avoid_: Legacy projection, private copy

**Projection Receipt**:
The record that is the sole lifecycle owner of the **Shared Project Projection**'s content and its **Host Bindings**.
_Avoid_: Projection manifest, install log

**Package Receipt**:
The source and ownership record shipped inside a generated **Host** package: which sources produced it and which files it owns. AGY uses the installed copy of it as its install-time ownership record.
_Avoid_: Provenance file, Projection Receipt (that one belongs to the Shared Project Projection)

**Projection Journal**:
The single record of an in-progress **Projection** install, update, uninstall, or rollback. Recovery reads only it to decide whether to finish or undo the change. It owns no content; the **Projection Receipt** does.
_Avoid_: Transaction log, install journal, second journal

**Host Binding**:
A receipt-owned record that one **Host** discovers one skill in the **Shared Project Projection**, either directly or through a per-skill link in its native directory. A Host Binding owns no content.
_Avoid_: Directory symlink, native copy

**Released Entry**:
A former receipt entry whose ownership the receipt gave up because ownership could no longer be proven; its files stay in place and no receipt manages them any more.
_Avoid_: Orphan, retired skill, deleted entry

**Asset Receipt**:
The project-local ownership record for copied **Host** support assets (such as hooks, scripts, and rule overrides), recording their installed source version and content digests so upgrades distinguish unchanged snapshots from user edits.
_Avoid_: Projection Receipt, Package Receipt, asset manifest

**Install History**:
A user-local, de-identified append-only record of installation lifecycle attempts, exit outcomes, and before-and-after state summaries used for diagnostics; it owns no files and never drives recovery.
_Avoid_: Projection Journal, install log, receipt

## Skill Distribution

**Public Plugin**:
A versioned skills-only dhpk package intended for public distribution through OpenAI's universal plugin directory to users of Codex and ChatGPT Work.
_Avoid_: Local marketplace, project sync, installed skill directory

**Directory Plugin**:
A versioned dhpk package that carries only instructions, such as skills, agents, and rules, and no code that runs on the user's computer, intended for public distribution through Anthropic's Claude plugin directory. It is a reduced form of the **Full Plugin**.
_Avoid_: Public Plugin, repository root plugin, marketplace package, community plugin

**Full Plugin**:
The complete versioned dhpk package for Claude Code, carrying skills, agents, hooks, and the scripts they run, distributed through the **Repository Marketplace**.
_Avoid_: Directory Plugin, marketplace package, verified plugin

**Manual Procedure**:
The written steps a skill follows to reach the same result as its shipped script when that script is not available, such as in the **Directory Plugin**. The skill's safety rules still apply, and its report says it ran in manual mode.
_Avoid_: Fallback script, prose variant, lite skill

**Repository Marketplace**:
The plugin catalog that the dhpk repository itself publishes, through which consumers install the **Full Plugin** and its stack plugin.
_Avoid_: Development Marketplace, official directory, self-hosted directory

**Published Package**:
Any dhpk package released for consumers outside this repository; a **Public Plugin**, a **Directory Plugin**, and a **Full Plugin** are all Published Packages.
_Avoid_: Generated tree, build output, surface

**Development Marketplace**:
A local plugin catalog used to test dhpk before public publication.
_Avoid_: Public Plugin, public release channel, Repository Marketplace

**Skill Identity**:
The stable identity of one dhpk capability, retained when its public name or distribution location changes.
_Avoid_: Public Skill Name, directory name, installation path

**Public Skill Name**:
The user-facing discovery and invocation name of a **Skill Identity** on a **Host**.
_Avoid_: Stable ID, capability ID, source path

**Public Workflow**:
A discoverable dhpk skill entry for a recognizable user task, with a defined input, outcome, and authority boundary.
_Avoid_: Task skill, 任務技能, internal runtime, Specialist Reference, every knowledge file

**Method**:
A reusable way of working, such as test-first development or failure diagnosis, that a user can invoke directly or a **Public Workflow** can apply; it does not own the task's outcome.
_Avoid_: Public Workflow, Specialist Reference, 按需方法, procedure owner

**Project Convention**:
A consumer project's own branching, test-command, delivery, and versioning practice, which a **Public Workflow** follows but never supplies.
_Avoid_: Portable policy, dhpk workflow, global rule, 消費專案指引

**Specialist Reference**:
Task-selected dhpk guidance for a language, framework, version, or other specialist concern, loaded by a **Public Workflow** without an independent discovery entry.
_Avoid_: Public Workflow, optional discoverable skill, second capability owner

**Discovery Source**:
An active installation source through which a **Host** discovers a dhpk skill in a particular consumer context.
_Avoid_: Canonical source, generated artifact, physical copy count

**Duplicate Discovery**:
Multiple visible entries for the same **Skill Identity** within one **Host** and consumer context, including entries under old and new public names.
A same-name collision between third-party or Host system entries is reported (as a foreign collision) but is not Duplicate Discovery of a dhpk Skill Identity: it is not dhpk drift and changes no surface state.
_Avoid_: Generated copies, shared content across different Hosts, same-name collision between distinct capabilities

**Self-Contained Skill**:
A Skill whose required code and bundled resources are contained in its canonical directory and remain usable when that directory is relocated, given its declared external tools and **Host** capabilities. Self-containment is independent of which Hosts the Skill supports.
_Avoid_: Dependency-free skill, packaged-only completeness, cross-Host support

**Managed Copy**:
A byte-identical copy of one canonical file, placed inside a **Self-Contained Skill** so the Skill never reads outside its directory, registered as a copy of its source and checked to stay identical. It is legitimate duplication: removing it breaks self-containment. Text that two Skills merely keep in sync by hand is not a Managed Copy.
_Avoid_: mirror, duplicate, vendored file

**Host-Bound Skill**:
A Skill whose functionality requires capabilities specific to a declared **Host**. A Host-Bound Skill can also be a **Self-Contained Skill**.
_Avoid_: Incomplete skill, unavailable skill

**Agent Plugin**:
A package in the vendor-neutral Agent Plugins format (agent-plugins.org): a manifest, Agent Skills, and optional MCP servers, loadable by any conforming **Host** without translation.
_Avoid_: Agents, AGENTS.md, subagent package, Host plugin

**Portable Core**:
The part of dhpk that every **Host** loads unchanged: its skills, packaged as an **Agent Plugin**.
_Avoid_: Lowest common denominator, shared projection, lite package

**Host Extension**:
A dhpk addition that only one **Host** understands, such as its subagents, hooks, or rules, produced for that Host from a **Canonical Source** and optional on that Host.
_Avoid_: Host fork, native parity, Host copy

**Canonical Source**:
The one hand-edited file from which every Host's form of a skill or subagent is produced; no other form is edited by hand.
_Avoid_: Discovery Source, generated copy, SSOT copy

## Support and Evidence

**Model Catalog**:
The declarative list of supported Host–Target-Agent–Provider–Model–Route capabilities and their selection constraints; it describes what the project supports, not what is currently available in a particular environment.
_Avoid_: Runtime inventory, availability report

**Consumer Evidence**:
An observed result from a particular **Host**, installation, discovery, or runtime check that indicates whether a catalog capability is usable in that environment.
_Avoid_: Catalog support, static support declaration

**Supported**:
A capability is intentionally included in the **Model Catalog** for a supported **Host**, **Target Agent**, **Provider**, **Model**, and **Invocation Route** combination.
_Avoid_: Available, installed, verified

**Available**:
A **Supported** capability has current **Consumer Evidence** showing that the selected environment can use it.
_Avoid_: Supported (when no environment-specific observation exists)

**Reproduction Check**:
One already-executed check that goes red on the user's exact reported symptom and is expected to go green once the cause is fixed; it is the evidence a failure diagnosis must hold before naming any root cause.
_Avoid_: Repro, feedback loop, smoke check, plausible trace

## Boundaries

- A complete Model Catalog covers every supported Host–Target-Agent–Provider–Model–Route combination; it does not claim that every vendor model is supported.
- Catalog support and environment availability are separate facts and must not be inferred from one another.
- `native` versus `headless-cli` is decided by whether the current Host can call the Target Agent directly; a different vendor does not automatically mean headless CLI.
- An Invocation Alias selects a canonical Target Agent/CLI; it does not silently choose a different Model, Provider, or Route when the requested target is unavailable.
- A user may specify Effort; when omitted, the current Host/Role default applies only if the selected target supports it.
- A Host such as AGY and a Provider or worker backend such as `agy-fast-worker` are distinct concepts even when their names are related.
- A Target Agent is an agent identity (`claude-code`, `codex-cli`, `cursor`, `agy`); the Route to it is looked up, so the same target may be `native` on one Host and `headless-cli` on another.
- A Role Alias carries a Role, never a backend; Host/Role Defaults remain the only automatic selection policy.
- A Host reads portable skills through Host Bindings to the Shared Project Projection; its Native Projection holds only what cannot be shared. Removing a Host removes its bindings, not shared content another Host still binds.
- A **Projection Receipt**, a **Package Receipt**, and an **Asset Receipt** own distinct artifact sets; **Install History** owns no files and never replaces a **Projection Journal** for crash recovery.

## Release Evidence

**CI Runtime Baseline**:
The single Node.js version used by repository-owned CI, release automation, and local development. The one exception is the CI preflight job, which also runs the copy tests on the oldest supported Node.js version. It does not declare a minimum Node.js version for consumers or installation surfaces.
_Avoid_: Consumer runtime requirement, Node support matrix

**Published Pending**:
A release state in which the immutable GitHub Release exists but required runtime evidence is not yet complete. Pending evidence remains visible without treating publication itself as failed.
_Avoid_: Release failure, complete release

**Full-Suite Evidence**:
The record of one complete, passing run of every repository test, bound to the exact content it tested. It says nothing about any other content, even a later commit on the same branch.
_Avoid_: green CI, cached test result, CI pass

## Credential Guard

**Protected Path**:
A path that the effective credential read policy, the default patterns plus the consumer's custom patterns minus template files, forbids an agent command to read.
_Avoid_: Credential file, secret file, sensitive path

**Exclusion Proof**:
Evidence, stated in the command itself, that a recursive read excludes every effective credential pattern.
_Avoid_: Safe search, exclusion list

**Absence Proof**:
Evidence, gathered within fixed bounds at check time, that none of the files a read would open is a **Protected Path**, whether from a scan of the read's search roots or from the repository's own listing of the files involved. It is a point-in-time observation, not a guarantee for the moment the command runs.
_Avoid_: Safe directory, clean directory, credential-free directory

**Reader**:
A command or subcommand the credential guard knows can open file contents, such as `cat`, `sed`, `grep`, `rg`, or `git show`. Each Reader's arguments are understood only through that Reader's own option grammar.
_Avoid_: Read command, file tool

**Read Plan**:
What a **Reader** invocation would open: its targets, auxiliary inputs, whether it recurses and follows links, and the exclusions it states. It describes the invocation and carries no judgment about whether the read is allowed.
_Avoid_: Parsed args, classification

**Remote Wrapper**:
A command, such as `ssh`, that runs another command where the local working directory and filesystem do not apply. It is not a **Reader**; the command it carries is judged without local knowledge.
_Avoid_: Remote reader

**Credential Verdict**:
The credential guard's single decision about one agent command: allowed, or blocked for one named reason with the recovery advice for that reason. It blocks on evidence: a **Protected Path** that the command names or that a scan or listing finds, a policy that cannot be read, or a recursive read of files on disk without an **Exclusion Proof** or **Absence Proof**. An error inside the guard also blocks. Any other read that the guard cannot prove safe is allowed.
_Avoid_: Block reason, guard result

**Guard Block**:
One tool call that the Bash guard refused.

**Block Recovery**:
A successful read of the same read target as a **Guard Block** within the recovery window.

## Git Gate

**Git Gate**:
The pre-execution check that stops an agent command from skipping commit verification or committing to a protected branch.
_Avoid_: git hook, commit guard

**Git Verdict**:
The **Git Gate**'s single decision about one agent command: allowed, or blocked for one named reason with recovery advice. A command that runs `git` next to a construct the gate cannot resolve reaches a blocked verdict, never an allowed one.
_Avoid_: gate result

**Pass Receipt**:
A record that a consumer's own check writes, stating that one staged tree passed. A pre-commit hook may skip its rebuild when the commit will record exactly that tree. See [ADR-0052](docs/adr/0052-pre-commit-swift-build-trusts-a-tree-matched-pass-receipt.md).
_Avoid_: build cache, verification stamp

**Pre-Exec Guard**:
A pre-execution hook that inspects an agent's command or write request before it runs and blocks disallowed actions, covering Credential Guard, **Git Gate**, Destructive Gate, Worker Write Guard, and module pre-commit hooks.
_Avoid_: Bash guard (when referring to all pre-execution hooks), post-commit check

**Constructed Bypass**:
A command or syntax shape crafted solely to defeat a **Pre-Exec Guard** rather than observed in real agent work; it is closed as accepted rather than patched into the parser.
_Avoid_: real-session miss, regression, false block

**Text Guard Scope**:
What a **Pre-Exec Guard** can judge: only what the command text itself states. Content produced or written at run time, such as a script written then executed or an interpreter's code string, lies outside it.
_Avoid_: guard coverage, threat model

## Implementation Workflow

**Implementation Pipeline**:
The fixed order a code change passes through before it is done: test-first build, a **Simplification Pass**, review along every applicable **Review Axis**, then fixes for the findings.
_Avoid_: implementation flow, dev loop

**Simplification Pass**:
The behavior-preserving step of the **Implementation Pipeline** that checks a change for reuse, simplification, efficiency and altitude, and fixes what lies inside the change.
_Avoid_: cleanup review, simplify review

**Review Axis**:
One independent question a review answers about a change, such as Standards (does it follow the project's rules) or Spec (does it do what the originating issue or change asked); each axis yields its own findings.
The angles of a **Simplification Pass** (Reuse, Simplification, Efficiency, Altitude) are not Review Axes.
_Avoid_: review dimension, review angle

**Review Verdict**:
The overall judgment a reviewing or verifying agent returns on the first line of its reply, so a reader or a gate can act on it without parsing the findings. Its vocabulary depends on the agent, such as approve, warning or block. It is distinct from a **Credential Verdict** or a **Git Verdict**, which judge one command rather than a change or a plan.
_Avoid_: review result, terminal verdict

**Guard Review**:
A **Review Axis** for changes to any **Pre-Exec Guard** that checks only cross-guard regressions against the base branch and real-session false blocks, never hunting **Constructed Bypasses**.
_Avoid_: adversarial bypass hunt, security-reviewer guard audit

**Batch Ledger**:
The record an orchestrating session writes at a phase boundary of a multi-task batch, holding only what cannot be re-derived from the repository or the issue tracker: which task went to which worker, branch, and worktree, the decisions still open, and the next step. A fresh session continues the batch from it after a **Context Reset**.
_Avoid_: handoff, checkpoint, state file

**Context Reset**:
Clearing an orchestrating session's conversation at a phase boundary so that the next phase starts from the **Batch Ledger** alone. Only the user can perform it; the session writes the ledger, checks it, and asks.
_Avoid_: handoff, compaction

**Enforcement Level**:
One of four ordered prevention tiers for a recurring mistake, from strongest to weakest: architecture (`L1`), types/lint/CI (`L2`), behavior test (`L3`), and rule or doc (`L4`).
_Avoid_: fix priority, severity tier, guardrail level

**Ratchet**:
A committed baseline that a check lets move only toward improvement: a result worse than the baseline fails, and a result better than it fails until the baseline is lowered or its entry deleted, so tolerated debt only shrinks. Each entry carries the reason it is tolerated.
_Avoid_: allowlist (when the entries may grow), budget, grandfather list

**Repeat-Mistake Rule**:
An entry in a repository's agent instruction table pairing a recurring mistake rule with what enforces it; a repeated violation escalates the rule to a higher **Enforcement Level**, and a rule whose mistake can no longer happen is dropped.
_Avoid_: rule table row, permanent rule, prose guardrail

**Reachability Eval**:
A repeatable experiment that removes one piece of agent text at a time and uses deterministic tasks to judge whether each **Host**'s weakest supported **Model** still needs it.
_Avoid_: ablation eval, prose eval

**Issue Intake**:
The maintainer activity of taking an issue from unlabelled to a recorded state: checking it against what already exists, verifying its claim, then asking the reporter, briefing a worker, or declining it. Each step runs alone; the caller composes them. See [ADR-0051](docs/adr/0051-internalize-missing-mechanisms-as-modes-of-existing-skills.md).
_Avoid_: triage (except in label names), screening, grooming

**Agent Brief**:
The issue comment that specifies an issue for unattended work. It supersedes the issue body for whoever implements it. Its fields are listed in the `brief` section of `skills/issue-analyze/references/intake-modes.md`.
_Avoid_: spec comment, ticket summary, work order
