# Basic Operations

> **Languages**: **English** · [繁體中文](./basic-operations.zh-TW.md)

## Acceptance applicability

Installed structure and selected lifecycle checks are the default acceptance
boundary. A command or CLI being present does not prove native runtime
execution; native checks are triggered by an affected integration, activation
defect, or explicit request. Preserve `NOT_RUN`, `UNAVAILABLE`, and `BLOCKED`
states in operational records.

This page walks through the operational lifecycle of dhpk: installing it, the day-to-day command flow, the automatic review cycle, and how to migrate an existing project onto it. For exact Codex/Cursor installation, status, and rollback instructions, use the [platform installation SSOT](./platform-installation.md). For the full `userConfig` knob reference, see [`docs/configuration.md`](./configuration.md).

## Decision ladder

The `common` collection in `manifests/install-profiles.json` is the sole main
installation default. Current Host routes, support status, and receipt handling
are documented in the [platform installation SSOT](./platform-installation.md).
Static package evidence is not runtime evidence: report `NOT_RUN`, `BLOCKED`, or
`UNAVAILABLE` until the corresponding consumer is observed.

For installation or activation work, inspect repository/session state, verify
the installed surface, and choose the supported Host route. For an established
environment, reuse current evidence and invoke the known task owner directly.
Claude uses `/dhpk:<name>`, Cursor its synced skill, and Codex `$<name>`
(Codex has no `/dhpk:*` command). `flow-guide` offers optional navigation;
`flow-drive` implements a confirmed task. Apply the consumer's Project
Convention and report the evidence and next action. Plugin management
(`claude plugin …`, `codex plugin …`) does not invoke a skill.

The behavior owners are [`rules/execution-policy.md`](../rules/execution-policy.md),
[`docs/configuration.md`](./configuration.md),
[`docs/skill-platform-migration.md`](./skill-platform-migration.md),
[`docs/distribution-surfaces.md`](./distribution-surfaces.md), the
[`distribution-inventory.json`](../manifests/distribution-inventory.json)
manifest, [`scripts/install.sh`](../scripts/install.sh), the supported
[`install-codex-skills.sh`](../scripts/hooks/install-codex-skills.sh), and the
supported [`install-cursor-harness.sh`](../scripts/hooks/install-cursor-harness.sh). OpenSpec
change proposals, specifications, and task evidence live under
`openspec/changes/`; a passing validator is not version-control delivery.

If you want a one-page reference that tells you which skill/command to use first,
also use the [Skill & Slash Command cheat sheet](./skill-command-cheat-sheet.md) ([繁體中文](./skill-command-cheat-sheet.zh-TW.md)).

When a destination is unclear and the work will span sessions, first record a
wayfinder checkpoint with destination candidates, current frontier, and one
next decision. A clear single-session request goes directly to its route.

## Distribution surface policy

dhpk deliberately exposes several surfaces with different support tiers:

| Surface | Tier | Meaning |
|---|---|---|
| Claude marketplace | Supported | Primary consumer install and update path. |
| `claude --plugin-dir` | Development-only | Working-tree iteration; not a release channel. |
| `scripts/install.sh` | Convenience wrapper | Runs the Claude install contract; it is not a separate distribution. |
| Codex native plugin | Supported native route | First choice for Codex, with `$dhpk-setup` for the subagents ([commands](#native-routes)). |
| Cursor native plugin | Supported native route | First choice for Cursor: a copy of `dist/plugin/` ([commands](#native-routes)). |
| AGY `agy plugin install` | Supported native route | First choice for AGY ([commands](#native-routes)). |
| `install-codex-skills.sh` | Supported | Older Codex project sync that ADR-0045 retires; runtime activation is mutually exclusive with the native `dhpk@dhpk` plugin. |
| `install-cursor-harness.sh` | Supported | Older Cursor project-local sync (`.cursor/`) that ADR-0045 retires. |
| OpenAI Public Plugin Directory | Submission candidate (`NOT_PUBLISHED`) | Intended daily-use route for Codex and ChatGPT Work after platform approval and publication; local/repository marketplaces are development/testing sources. |
| Antigravity / AGY sync | Adapter/package | Antigravity project skills use `.agents/skills` mapping while rules/workflows remain under `.agent`; AGY uses its native plugin package and validator. |

The OpenAI Public Plugin is not yet available in the public directory. Until it
is published, use the existing supported and compatibility procedures below
only where they currently apply. The public directory becomes the target
daily-use route after publication; no one-time legacy-installation cutover
executor has shipped. The native Codex marketplace route is a separate
package, and a local repository marketplace does not publish the
OpenAI listing. See the [submission preparation SSOT](./openai-submission.md).

Plugin management commands (`claude plugin …`, `codex plugin …`) are separate
from skill invocation. Choose one Codex runtime route per host: the native
plugin, or the older project-local `codex-sync` path, never both.
Claude workflows enter through `/dhpk:flow-guide`,
`/dhpk:flow-drive`, or an explicit family skill; Cursor uses the synced
skill after `install-cursor-harness.sh`; Codex enters through `$flow-guide` /
`$flow-drive` after project-local `.codex/` sync (Codex has no `/dhpk:*` command).

## Install

<a id="native-routes"></a>

### Codex, Cursor and AGY: native routes first

Run these from the root of a checkout or release source archive. Details and
evidence: [platform installation](./platform-installation.md#native-codex).

Codex, the **Supported native route** (then run `$dhpk-setup` in a session):

```bash
codex plugin marketplace add <checkout>          # install
codex plugin add dhpk@dhpk
codex plugin remove dhpk@dhpk && codex plugin add dhpk@dhpk   # update
codex plugin remove dhpk@dhpk && codex plugin marketplace remove dhpk   # remove
```

Run `$dhpk-setup` again after an update, and `$dhpk-setup uninstall` before a
removal.

Cursor, the **Supported native route** (the target must not exist at install):

```bash
mkdir -p ~/.cursor/plugins/local
cp -R dist/plugin ~/.cursor/plugins/local/dhpk   # install
rm -rf ~/.cursor/plugins/local/dhpk && cp -R dist/plugin ~/.cursor/plugins/local/dhpk   # update
rm -rf ~/.cursor/plugins/local/dhpk              # remove
```

AGY, the **Supported native route**:

```bash
agy plugin install dist/plugin                                  # install
agy plugin uninstall dhpk && agy plugin install dist/plugin     # update
agy plugin uninstall dhpk                                       # remove
```

### Claude Code

dhpk follows the standard [Claude Code plugin distribution model](https://docs.claude.com/en/docs/claude-code/plugins): the same marketplace + manifest is reachable from **two surfaces**, pick whichever fits your workflow:

- **Terminal** — `claude plugin marketplace add …` / `claude plugin install …`
- **Inside a Claude Code session** — `/plugin marketplace add …` / `/plugin install …` (or the interactive `/plugin` browser)

Both surfaces read the same `.claude-plugin/marketplace.json` shipped in this repo, so the result is identical.

### Path A — From GitHub (recommended)

No clone needed. Fastest path for end users.

The GitHub marketplace uses the selected common default collection. Current
Claude install, update, migration, receipt, and collision procedures are owned
by the [platform installation SSOT](./platform-installation.md).

```bash
# Terminal
claude plugin marketplace add hmj1026/dhpk
claude plugin install dhpk@dhpk
```

```text
# …or inside Claude Code
/plugin marketplace add hmj1026/dhpk
/plugin install dhpk@dhpk
```

Add `--config` flags to pre-seed config (skip if you'd rather answer interactively via `/dhpk:harness-setup` after install) — see [`docs/configuration.md`](./configuration.md) for the full knob reference:

```bash
claude plugin install dhpk@dhpk \
  --config modules=php-8.x,laravel-11,phpunit-11,library-author \
  --config hook_profile=standard
```

To pin a specific release, pin the marketplace to a tag; see the [platform installation SSOT](./platform-installation.md). `claude plugin install` takes `<plugin>@<marketplace>` and has no separate version argument. Available stacks/versions live in `manifests/module-catalog.json` (SSOT); curated module presets are in `manifests/install-profiles.json`. Docker prerequisites: see [`docs/docker-setup.md`](./docker-setup.md).

After install, reconfigure any time from inside Claude Code:

```text
/dhpk:harness-setup           # rerun the same questions
/dhpk:harness-setup --show    # print current effective config
```

### Path B — Local clone + interactive installer

Use this for an out-of-Claude shell wizard or when hacking on the plugin source.
It is a convenience/development path, not a second release channel. **You must
`git clone` first** — the installer lives inside the repo.

```bash
git clone https://github.com/hmj1026/dhpk ~/projects/dhpk
claude plugin marketplace add ~/projects/dhpk
bash ~/projects/dhpk/scripts/install.sh        # interactive (gum / python3 fallback)
```

With no stack modules selected, the installer uses the selected common default
collection. The [platform installation SSOT](./platform-installation.md) owns
the current Host install/update/uninstall commands and receipt behavior; this
guide keeps the local-clone route as a development entry point.

Validate the local checkout with the source gates:

```bash
node scripts/ci/validate-plugin.js
node scripts/ci/validate-skills.js --strict
```

These commands validate repository source and are not proof of the official
consumer. The Claude marketplace points at the generated physical package
under `dist/claude-marketplace/package`; it excludes the development-only
root `CLAUDE.md` before the package enters the marketplace cache. Verify that
projection is current with:

```bash
node scripts/ci/gen-claude-marketplace-package.js --check
```

When the Claude CLI is available and `claude plugin list --json` reports an
`installPath`, retain both the staged-package check and the installed-cache
command `claude plugin validate <installed>/.claude-plugin/plugin.json --strict`
as official evidence. A non-zero result is blocking. If the CLI omits
`installPath`, the consumer gate records installed-cache validation as `NOT
RUN`, returns `FAIL`, and blocks completion; no official PASS may be claimed.
When the CLI is unavailable, record `NOT RUN` and do not claim an official
PASS.

For live source edits during plugin development (no reinstall loop), see [§ Development](#development).

### Update / Uninstall

```bash
# User-scoped install (the CLI default)
claude plugin update -y dhpk@dhpk
# Project-scoped install
claude plugin update --scope project -y dhpk@dhpk
claude plugin uninstall dhpk@dhpk      # remove the plugin
claude plugin marketplace remove dhpk  # forget the marketplace entry
```

Use the same scope that was used to install the plugin. The update command
defaults to the user scope, so a project-scoped install requires
`--scope project`; `-y`/`--yes` avoids the confirmation prompt in non-TTY or CI
environments.

The same actions are available as `/plugin update dhpk@dhpk`, `/plugin uninstall dhpk@dhpk`, `/plugin marketplace remove dhpk` inside Claude Code.

For a project that uses the supported Codex projection, update Claude first and
then refresh the project-local files from a persistent checkout. An installed
Claude plugin cannot supply `codex/`. Set `DHPK_ROOT=/absolute/path/to/dhpk` and
run `bash "$DHPK_ROOT/scripts/hooks/install-codex-skills.sh" ...`. Do not
hard-code an ephemeral marketplace cache path.

```bash
claude plugin update -y dhpk@dhpk
DHPK_ROOT=/absolute/path/to/dhpk
bash "$DHPK_ROOT/scripts/hooks/install-codex-skills.sh" --update
```

If the project has a pre-consolidation Codex receipt or unprefixed dhpk skill
directories, migrate ownership explicitly before the normal update:

```bash
DHPK_ROOT=/absolute/path/to/dhpk
bash "$DHPK_ROOT/scripts/hooks/install-codex-skills.sh" --migrate --update
```

`--migrate` adopts only unchanged destinations whose legacy source matches
exactly. User-owned, edited, retargeted, malformed, and ambiguous entries are
preserved and reported. `--force` only bypasses the project-root heuristic; it
never overrides ownership, collision, symlink, containment, or modified-file
safety. Use `--uninstall` to remove only unchanged receipt-owned entries. See
the complete rename/merge and rollback guide in
[`skill-platform-migration.md`](./skill-platform-migration.md).

To remove both surfaces, reverse the installation order: first run the Codex
projection script with `--uninstall` in every project while the plugin root is
still available, then run `claude plugin uninstall dhpk@dhpk`, and finally
remove the marketplace entry if desired. This avoids broken project symlinks
and is also the safe order for copy mode.

### Install troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `marketplace add` says the path doesn't exist | You followed Path B but skipped the `git clone` step | Run `git clone https://github.com/hmj1026/dhpk ~/projects/dhpk` first — or switch to Path A which needs no clone |
| `claude plugin install dhpk@dhpk` says marketplace not found | `marketplace add` didn't run, or you removed it earlier | Re-run the `marketplace add` line from your chosen path |
| `/dhpk:*` commands or hooks don't appear after install | Session loaded its skill list before install finished | Run `/reload-plugins` inside Claude Code, or restart the session |
| `claude plugin list` shows dhpk but `/dhpk:harness-setup` is missing | Plugin is installed but disabled | `claude plugin enable dhpk@dhpk` (or `/plugin enable dhpk@dhpk`) |
| `install.sh` errors on `gum` / `jq` not found | Optional UI deps missing | The script falls back to plain shell / `python3`; install `gum` and `jq` for the nicer flow, or ignore the warning |
| Some skill descriptions truncated/dropped (seen in `/doctor`) | Many modules shipped → skill-listing budget overflow (module skills list regardless of `modules`, [#12](https://github.com/hmj1026/dhpk/issues/12)) | Raise `skillListingBudgetFraction` in `settings.json` (default ~1% → `0.02`–`0.03`), or install fewer modules / disable the whole plugin with `/plugin` where unused |
| Version advisory asks you to update `.claude/dhpk-versions.json`, but it is a symlink | The Write tool refuses symlink targets | Run `realpath .claude/dhpk-versions.json` and write the verified entry to that real path; `scripts/version-diff.sh` prints the same safe instruction |

## Common workflows

Choose the capability that supplies the missing outcome for daily development:

```text
missing outcome → owning workflow or method → applicable evidence → next action
```

When you know the outcome but haven't decided which capability to dispatch, Claude uses `/dhpk:flow-guide`, Codex uses `$flow-guide`, and Cursor uses its synced skills. When the exact workflow is known, invoke the specific project skill directly.

For a fast lookup, see the cheat sheet: [Skill and Slash Command Cheat Sheet](./skill-command-cheat-sheet.md) · [繁體中文](./skill-command-cheat-sheet.zh-TW.md).

### Task scenarios<a id="task-scenarios"></a>

Pick an entry from the goal, risk, dependencies, and evidence already in
hand. These four cases are not four copies of the 5-step cadence. File count
does not start OpenSpec, `flow-guide`, or the full pipeline. A sufficient
plan, diagnosis, review, or verification is reused; do not rerun named agents
because a case lists them.

Skills still need the Host capability and their declared required resources.
Optional helpers do not block. A missing required capability is
`BLOCKED`, `UNAVAILABLE`, or `NOT_RUN` — not a silent fallback.
Installability follows dependency-closure and the distribution contract. Copy
the complete canonical skill directory; declared Host capabilities and
required resources define what the skill needs.

`flow-guide` is read-only advice. `flow-drive` is an explicit native task/help
entry. None of the cases below authorizes commit, push, merge, or deploy.
Claude uses `/dhpk:<name>`; Codex uses `$<name>` after project-local sync;
Cursor uses the synced skill. Full Host grammar stays in
[README — What you get](../README.md#what-you-get) and
[Codex skill usage](./codex-skill-usage.md).

If a run dispatches a subagent, one representative packet is enough: required
inputs, write/read scope and tools, expected output, acceptance check, and
confirmed prior conclusions. Reuse still-applicable context; block when a
critical input is missing. Not every case needs a subagent.

#### Bug fix

Single-skill start: diagnose first.

- **Input**: a failing observation (error, failing test, or log) that still
  needs a cause.
- **Entry**: `/dhpk:failure-diagnose <symptom>`.
- **Output**: a falsifiable cause. After the cause is confirmed, a bounded
  repair (`tdd-workflow` or `/dhpk:flow-drive <confirmed-spec>`) plus the
  same-behavior check.
- **Done**: the original observation is explained and that same check passes.
- **Blocked**: no reproducing evidence, or the Host/runtime required for the
  check is missing.
- **Skip**: `flow-guide` when the owner is already `code-trace` or
  `flow-drive`; OpenSpec on a known-cause repair; extra reviewers or
  verifiers whose evidence still matches this diff.

#### New feature

On-demand chain: implement a confirmed contract.

- **Input**: confirmed requirements and acceptance criteria.
- **Entry**: `/dhpk:flow-drive <task-text|task-file|confirmed-spec-or-change-id>`.
- **Output**: an implementation that meets acceptance, then applicable review
  and verification of the **final** diff.
- **Done**: acceptance checks pass on that diff; required reviews for
  triggered paths are current.
- **Blocked**: acceptance is missing; a required capability is unavailable;
  `flow-drive` was not invoked (it is explicit-only).
- **Skip**: OpenSpec when a sufficient spec already exists; `flow-guide` when
  the implement owner is already known; optional skills that are not required
  resources. File count does not start this chain.

#### Legacy change

Minimal edit under a compatibility contract.

- **Input**: the version or compatibility limit and the behavior that must
  stay.
- **Entry**: the family skill that owns that contract (for example
  `/dhpk:legacy-characterization-tests` or the active stack module), or
  `/dhpk:flow-drive` with that contract as the confirmed spec.
- **Output**: the smallest diff that preserves the contract, plus the
  required regression evidence.
- **Done**: compatibility behavior still holds; required regression is
  current.
- **Blocked**: the compatibility contract is unknown, or the runtime needed
  to prove it is missing.
- **Skip**: feature-delivery planning, OpenSpec, and reviewers that the
  final diff does not trigger.

#### Prepare a PR

Reuse evidence; mutate first, then review the final diff.

- **Input**: the selected change plus any still-applicable plan, diagnosis,
  review, or test evidence.
- **Entry**: complete any project-required mutating checks (for example
  `/dhpk:precommit` or the project's formatter), then obtain the missing
  review evidence for **that** diff. Reuse adequate current evidence and invoke
  `/dhpk:create-pr` (dry-run by default; `--execute` creates the PR).
- **Output**: a final diff, current evidence for the affected paths, and a
  `gh pr create` command or PR URL.
- **Done**: required gates for this diff are current, and any created PR was
  covered by your request or by user or project standing instructions.
- **Blocked**: mutating checks fail, or later edits left review/verify
  evidence stale.
- **Skip**: re-running every reviewer; re-diagnosing a settled cause;
  OpenSpec. After a post-review edit, recheck only the affected evidence.
  `create-pr` does not commit, push, merge, or deploy.

### Project-defined development workflow<a id="standard-5-step-development-workflow"></a>

Select the parts below from the task, its risks, and evidence already in hand.
Reuse adequate current outcomes. The consumer's **Project Convention** owns
branching, test commands, OpenSpec adoption, changelog, CI, and delivery steps.
A directly invoked Method returns its evidence and stops; a Public Workflow
owns the requested outcome. The vocabulary and boundary are defined in
[ADR 0028](./adr/0028-public-workflow-method-and-project-convention.md).

#### Step 1: Verify Environment & Active Modules

- **Actions**:
  - For installation, activation, or unfamiliar configuration, use `/dhpk:flow-guide help` (Codex: `$flow-guide help`) for available entries.
  - When module configuration needs inspection, use `/dhpk:harness-setup --show` on its supported Host. Reuse an established environment for routine work.
- **Completion Criterion**: Active modules and configuration match project requirements without missing prerequisites.

#### Step 2: Inquire, Explore & Route

- **Actions**:
  - **Workflow Consultation**: When ownership is unclear, ask the optional guide:
    ```text
    /dhpk:flow-guide route how does the login flow work
    /dhpk:flow-guide route --go how does the login flow work
    ```
    Adding `--go` (e.g., `/dhpk:flow-guide route --go <task>`) triggers a single bounded handoff if the matched target is `implicit-eligible`; `explicit-only` targets report exact command syntax without executing. `implement password reset notification email` is outside the high-precision route table (`NO_MATCH`). A miss stays deliberate classification. `--go` does not hand off a miss.
  - **Code Exploration & Root-Cause Diagnosis**: For unfamiliar modules, history investigations, or regressions, use read-only `code-trace` inspection; `failure-diagnose` may add only scratch harnesses, tagged instrumentation it removes before returning, and one uncommitted failing test:
    ```text
    /dhpk:code-trace --mode explore <module-or-class>      # inspect symbols, callers, and structure
    /dhpk:code-trace --mode history <function-or-file>    # trace Git timeline and breaking changes
    /dhpk:failure-diagnose <error-or-symptom>              # confirm a cause with a Reproduction Check
    ```
- **Completion Criterion**: Clear ownership boundary identified or a single falsifiable root cause supported by a Reproduction Check; no production code is modified or committed in this step.

#### Step 3: Implement Confirmed Work with TDD

- **Actions**:
  - Once task scope and acceptance criteria are clear, invoke the native task front door:
    ```text
    /dhpk:flow-drive <task-text|task-file|confirmed-spec-or-change-id>
    ```
  - **Test-Driven Development (TDD)**: For behavior changes, apply `tdd-workflow` on the current Host and Model through RED → GREEN → REFACTOR. Prose-only work uses semantic review and applicable metadata/reference checks.
- **Implementation & Dispatch Policy (Co-located Rules)**:
  - **Pre-Implementation Decision State**: Every task must begin with an explicit state label: `CLEAR`, `REASONER_REQUIRED`, `HUMAN_REQUIRED`, or `BLOCKED`. Domain boundary questions consult `architect`; unresolved uncertainty requires a read-only Reasoner before any Writer runs.
  - **OpenSpec Lifecycle**: When the Project Convention or confirmed task adopts OpenSpec, use its external authoring workflow. Resolve applicable task, verification, and review obligations before archiving. A sufficient confirmed specification may proceed directly to implementation; cross-session work alone does not require new artifacts.
  - **Planner Consult Scope**: When a supported caller requests a planner consult, choose `auto`, `bounded` (max 4 direct reads, 0 child agents), or `discovery` (up to 12 reads, 2 read-only children) from the consult brief. Flow Drive does not expose a planner option.
  - **Worker Dispatch**: When `orchestration_dispatch=on` (default), choose inline or a supported delegated route from [Implementation dispatch](../rules/execution-policy.md#implementation-dispatch); file count alone does not decide. Flow Drive itself has no worker selector.
  - **Codex CLI Integration**: Flow Drive uses the current Host and Model. Shared Codex CLI roles and independent second opinions remain available only through their supported owners. Missing binaries report unavailable optional backends without bypassing security gates.
- **Completion Criterion**: The accepted scope has current applicable verification; unmet obligations and skipped checks remain explicit.

#### Step 4: Review, Audit & Quality Gates

- **Actions**:
  - **Pending-Change Review**: A read-only review of the modified files, delegated to `code-reviewer`; `UNAVAILABLE` when that agent is absent, with no substitute:
    ```text
    /dhpk:change-verdict pending                              # review all currently modified files
    /dhpk:change-verdict pending --files="app/Models/User.php" # review designated file subset
    ```
  - **Standalone Quality Verdicts**: Evaluate code standards, security vulnerabilities, test adequacy, or change risk:
    ```text
    /dhpk:change-verdict --mode code                  # code verdict via diff-review: independent Standards and Spec axes
    /dhpk:change-verdict --mode security              # OWASP security and secrets audit
    /dhpk:change-verdict --mode tests --ac-trace      # acceptance criteria traced to test results
    /dhpk:change-verdict --mode risk                  # blast radius and breaking change risk
    ```
  - **Pre-Commit Verification Pipelines**:
    ```text
    /dhpk:precommit --fast --dry-run                  # preview selected commands
    /dhpk:precommit --fast                            # omit build; selected tests may be the full suite
    /dhpk:precommit                                   # full pipeline (lint:fix -> build -> test:unit)
    /dhpk:repo-verify                                      # cross-layer validation (includes integration & e2e)
    ```
    Select the checks required by the project and change scope. Apply the kernel's
    [Evidence snapshots](../rules/execution-policy-kernel.md#evidence-snapshots)
    rule when mutating checks affect verification or review evidence.
- **Delivery Sequence & Handoff Policy**:
  - CRITICAL findings must be remediated prior to delivery.
  - Follow the consumer's Project Convention for applicable archive/sync, changelog, branch targets, CI, and merge steps. Preserve the caller's authority for each external or Git mutation.
  - Handoff reports must record explicit states: `PASS`, `FAIL`, `BLOCKED`, `NOT_RUN`, or `UNAVAILABLE`.
- **Completion Criterion**: No unresolved CRITICAL findings; all required review and verification outcomes have applicable evidence. A named pipeline is required only when the project or task requires it.

#### Step 5: Atomic Commit, PR & Release

- **Actions**:
  - **Smart Batch Commit**: When commit work is authorized, group changes by cohesion into project-compliant messages and runnable Git commands:
    ```text
    /dhpk:git-smart-commit
    /dhpk:git-smart-commit --scope resources/assets/js --type refactor
    ```
  - **Open Pull Request**: Extract ticket IDs and generate project-compliant PR summaries:
    ```text
    /dhpk:create-pr                                   # preview gh pr create command (--dry-run default)
    /dhpk:create-pr --execute                         # use the base selected by project instructions
    ```
  - **Release & Deployment Checklist**: Use for a separately requested release or deployment outcome:
    ```text
    /dhpk:release-creator                              # version bump, changelog update, and Git tag
    deploy-list --tag="[RELEASE-1.0.0]" --description="Release summary" --lang=en
    ```
- **Completion Criterion**: The requested handoff outcome is produced under the Project Convention, with required checks accounted for. Commit, PR, merge, release, and deployment remain separate states.

### Standalone Assistance Workflows

Outside the primary delivery flow, specialized agents can be invoked directly:
- **E2E Testing Workflow**: `/dhpk:flow-guide route write E2E tests` routes to `e2e-runner` to author specs, helpers, fixtures, and journey artifacts. Application defects yield a worker-ready fix specification.
- **Documentation Updates**: Structural changes route to `doc-updater` to synchronize codemaps and user documentation against fresh evidence.
- **OpenSpec Long Apply Save & Resume**: Use `/dhpk:opsx-apply-resume [<change-id>]` to snapshot working state before token exhaustion and resume execution in a fresh session.<a id="6-unattended-openspec-session-large-uncertainty-on-ramp"></a>

---

### Detailed Parameter Reference & Examples for Core Workflow Skills

The following sections describe parameters, defaults, limits, and examples for
the core capabilities used in the project-defined workflow:

#### 1. flow-guide (Workflow Consultation, Routing & Policy Guidance)

- **Purpose**: Read-only workflow consultant and routing hub. Handles navigation, policy queries, readiness verification, and bounded handoffs. Never mutates workspace code or invokes explicit-only commands.
- **Invocation Syntax**: `/dhpk:flow-guide <action> [--go] [--host <host>] [<query>]` (Codex: `$flow-guide <action> [--go] [--host <host>] [<query>]`)
- **Parameter Breakdown**:

  | Parameter | Type / Choices | Required | Description |
  |---|---|---|---|
  | `<action>` | `help` \| `route` \| `rules` \| `next` \| `close` | Yes | The single action to execute. |
  | `help` | Subcommand | — | Query the skill catalog; when given a skill name (e.g., `help flow-drive`), prints a single metadata usage card. |
  | `route` | Subcommand | — | Match natural language intent to the best skill or workflow. |
  | `rules` | Subcommand | — | Retrieve policy pointers, pre-plan checklists, or phase delivery criteria. |
  | `next` | Subcommand | — | Recommend the next action based on current workspace, Git branch, and status. |
  | `close` | Subcommand | — | Closeout gate check: inspect changed files, test evidence, review obligations, and open risks. |
  | `[--go]` | Boolean flag | No | Valid only with `route`. If the matched target is implicit-eligible, executes a single bounded handoff; if explicit-only, outputs the exact command syntax without executing. |
  | `[--host <host>]` | String | No | Valid only with `next`. Selects the Host for invocation formatting and handoff; Codex passes `codex-cli`. |
  | `[query]` | String | No | Free-text task description, error symptom, or skill name. |

- **Practical Examples**:
  ```text
  # View parameter usage card for a specific skill
  /dhpk:flow-guide help flow-drive

  # Consult route for a new task (advisory only, no downstream execution)
  /dhpk:flow-guide route how does the login flow work

  # Consult and hand off one implicit-eligible target
  /dhpk:flow-guide route --go how does the login flow work

  # Query suggested next action in the current workspace
  /dhpk:flow-guide next

  # Format the suggested next action for the Codex Host
  $flow-guide next --host codex-cli

  # Run full closeout gate checks before committing or finalizing
  /dhpk:flow-guide close
  ```

#### 2. flow-drive (Native Task Implementation)

- **Purpose**: Complete one bounded, authorized task with the current Host and Model; report the verification evidence actually observed or the precise blocker.
- **Invocation Syntax**: `/dhpk:flow-drive <task-text|task-file|confirmed-spec-or-change-id> [--help]` (Codex: `$flow-drive ...`)
- The task entry is explicit-only and has no worker, reasoner, provider, planning, or architect selection options. Use `--help` for a read-only usage card.

| Parameter | Type / Choices | Default | Description |
|---|---|---|---|
| `<task-text\|task-file\|confirmed-spec-or-change-id>` | String | Required | One bounded task, task-file path, or confirmed specification / OpenSpec Change ID. |
| `--help` | Boolean flag | Off | Show the task-only entry and migration reference without changing the project. |

```text
# Complete and verify one task with the current Host and Model
/dhpk:flow-drive "Fix the receipt total and verify it against the receipt lines."

# Read the current invocation and migration guidance
/dhpk:flow-drive --help
```

Inside the task, Flow Drive dispatches each kind of work to a matching role when
the Host provides one: broad search to `Explore`, multi-file root-cause
reasoning to `deep-reasoner`, seam choice / live test setup / separate RED
ownership to `tdd-guide` (default: RED then fix-spec for GREEN),
implementation from a settled spec to `fast-worker`, final-diff review to
`diff-review`, document review to `doc-reviewer`, and live verification to
`smoke-tester` or `qa-executor`. A missing role is performed inline and marked
`inline` in the report. Code changes follow a four-stage pipeline: test first
(`tdd-workflow`; `tdd-guide` when seam/RED needs a separate owner, then
`fast-worker`), simplify (`code-simplify`), review (`diff-review`), then fix
and rerun the tests; docs-only and configuration-only tasks skip the first two
stages. Dispatch is automatic and is not a user-facing selector.

When a confirmed specification is split into two or more tickets (GitHub issues,
local Markdown tickets, or the numbered sections of an OpenSpec `tasks.md`), one
invocation delivers them in dependency order. Name a subset in the task text to
deliver only those tickets. Before the first edit you see the order and every
commit, push, pull request, merge, and ticket-closing action, and confirm once.

The previous worker, reasoner, cross-provider, planner, architect, backend, and
programmatic runner interfaces are retired. See the
[Flow Drive migration guide](../skills/flow-drive/references/migration.md) for
legacy dispositions and the pinned release that retains those interfaces.

#### 3. code-trace (Code Exploration, History & Tool Selection)

- **Purpose**: Read-only code exploration tool. Traces call hierarchies, inspects Git history, or selects optimal code-navigation tools.
- **Invocation Syntax**: `/dhpk:code-trace [--mode <mode>] [options] <target>`
- **Parameter Breakdown**:

  | Parameter | Type / Choices | Default | Description |
  |---|---|---|---|
  | `--mode <mode>` | `explore` \| `history` \| `select-tool` | Inferred | Trace mode. `explore` (symbols/flows), `history` (Git evolution), `select-tool` (navigation tool selection). |
  | `--depth <depth>` | `brief` \| `normal` \| `deep` | `normal` | `explore` mode only: report verbosity and traversal depth. |
  | `--dual` | Boolean flag | Off | `explore` mode only: dispatches two fully isolated exploration perspectives and reconciles consensus vs differences. |
  | `--explain` | Boolean flag | Off | `explore` mode only: generates step-by-step explanatory prose and dataflow narrative. |
  | `<target>` | String | (Required) | Symbol name, class, file path, error message, or symptom description. |

- **Practical Examples**:
  ```text
  # Deeply explore authentication flow architecture
  /dhpk:code-trace --mode explore --depth deep "App\Services\AuthManager"

  # Dual-perspective independent exploration of a state machine
  /dhpk:code-trace --mode explore --dual "OrderStateMachine"

  # Diagnose bug root-cause and reproduction conditions
  /dhpk:failure-diagnose "OAuth2 redirect loop on Safari"

  # Trace recent commit history and breaking changes for a function
  /dhpk:code-trace --mode history "UserController::updateProfile"

  # Determine optimal navigation tool route (cx vs gitnexus vs grep)
  /dhpk:code-trace --mode select-tool "Find all callers of PaymentGateway::charge"
  ```

#### 4. change-verdict (Change Review & Multi-Dimensional Quality Verdict)

- **Purpose**: Read-only quality review skill providing evidence-backed verdicts (`READY`, `BLOCKED`, or `INCONCLUSIVE`) across code standards, security, test coverage, documentation consistency, and change risk.
- **Invocation Syntax**: `/dhpk:change-verdict --mode <mode> [options] [scope]`
- **Parameter Breakdown**:

  | Parameter | Type / Choices | Default | Description |
  |---|---|---|---|
  | `--mode <mode>` | `code` \| `pr` \| `security` \| `tests` \| `docs` \| `risk` | (Required) | Review dimension. `code` (delegates to `diff-review` and returns its Standards and Spec axis report unchanged; `UNAVAILABLE` when `diff-review` is missing), `pr` (PR hygiene), `security` (OWASP/secrets), `tests` (coverage), `docs` (consistency), `risk` (blast radius). |
  | `--ac-trace` | Boolean flag | Off | Used in `tests` mode: traces acceptance criteria to concrete test cases and outcomes. |
  | `--coverage` | Boolean flag | Off | Used in `tests` mode: includes coverage evidence in the review. |
  | `--second-opinion=codex-exec` | String | None | Requests an independent blind review pass via Codex CLI, presented in isolation. |
  | `[scope]` | Commit range / branch / file list | Uncommitted diff | Review scope (e.g., `HEAD~1..HEAD`, `main..feature`, or `app/Models/`). |

- **Practical Examples**:
  ```text
  # Review all uncommitted code modifications against project standards
  /dhpk:change-verdict --mode code

  # Audit branch diff for OWASP security vulnerabilities
  /dhpk:change-verdict --mode security origin/main..HEAD

  # Trace acceptance criteria against test suite evidence
  /dhpk:change-verdict --mode tests --ac-trace

  # Assess breaking change risk and blast radius of working tree
  /dhpk:change-verdict --mode risk

  # Check documentation consistency against current implementation
  /dhpk:change-verdict --mode docs docs/basic-operations.md
  ```

#### 5. change-verdict pending (Pending Changes Review)

- **Purpose**: Performs a read-only review of working tree changes by delegating to `code-reviewer` and relaying its report. If `code-reviewer` is unavailable, it reports `UNAVAILABLE`; no other agent or self-review substitutes.
- **Invocation Syntax**: `/dhpk:change-verdict pending [--files=<rel-paths>]`
- **Parameter Breakdown**:

  | Parameter | Type | Default | Description |
  |---|---|---|---|
  | `--files=<rel-paths>` | Comma-separated string | `git diff HEAD --name-only` | Restrict review to specific relative file paths. Defaults to all modified files. |

- **Practical Examples**:
  ```text
  # Review all currently modified (staged + unstaged) files
  /dhpk:change-verdict pending

  # Review only designated critical files
  /dhpk:change-verdict pending --files="app/Models/User.php,routes/api.php"
  ```

#### 6. tdd-workflow (Test-Driven Development Workflow)

- **Purpose**: Guides strict behavior-first unit and integration testing following RED → GREEN → REFACTOR, eliminating tautological test antipatterns.
- **Invocation Syntax**: `/dhpk:tdd-workflow [test-generation] <task>` (Codex: `$tdd-workflow [test-generation] <task>`)
- **Parameter Breakdown**:

  | Parameter | Type / Choices | Required | Description |
  |---|---|---|---|
  | `[test-generation]` | Optional keyword | No | Generate a minimal behavior-focused failing-test scaffold for a named production seam; production code stays unchanged unless implementation is separately requested. Omit it for the default standard TDD cycle: failing test (RED) -> minimal code to pass (GREEN) -> clean up (REFACTOR). |
  | `<task>` | String | Yes | The behavior-first development task, or the production seam or file for `test-generation`. |

  A worker handback (a bounded GREEN or scaffold task using the caller's settled seam and verification command) is chosen by the dispatching caller, not passed as an argument.

- **Practical Examples**:
  ```text
  # Standard TDD cycle for a new behavior (default)
  /dhpk:tdd-workflow lock account for 15 minutes after three invalid login attempts

  # Generate a behavior test scaffold for an existing controller
  /dhpk:tdd-workflow test-generation app/Http/Controllers/Api/OrderController.php
  ```

#### 7. precommit (Pre-Commit Quality Pipeline)

- **Purpose**: Deterministic pre-commit verification pipeline executing lint formatting, build checks, and unit tests tailored to the project ecosystem.
- **Invocation Syntax**: `/dhpk:precommit [--fast] [--dry-run]`
- **Parameter Breakdown**:

  | Parameter | Type | Description |
  |---|---|---|
  | `--fast` | Boolean flag | Omit build. Configured test commands or the package-script fallback may still select the full test suite. Omitted = full stage set (`lint:fix -> build -> test:unit`). |
  | `--dry-run` | Boolean flag | Preview selected stages, commands, and working directories without executing checks or writing cache/log files. A plan supplies no verification result. |

- **Practical Examples**:
  ```text
  # Run fast pre-commit check
  /dhpk:precommit --fast

  # Run full deterministic quality gate
  /dhpk:precommit
  ```

#### 8. repo-verify / /dhpk:repo-verify (Repository Cross-Layer Verification)

- **Purpose**: Read-only cross-layer validation across all project levels (lint, typecheck, unit, integration, e2e).
- **Invocation Syntax**: `/dhpk:repo-verify [<mode>] [--integration=<path>] [--e2e=<path>]` (Codex: `$repo-verify ...`)
- **Parameter Breakdown**:

  | Parameter | Type / Choices | Default | Description |
  |---|---|---|---|
  | `<mode>` | `fast` \| `full` | `full` | Verification mode. `fast` (lint + unit tests); `full` (all stages: lint + typecheck + unit + integration + e2e). |
  | `--integration=<path>` | String | None | Specify custom integration test path. |
  | `--e2e=<path>` | String | None | Specify custom end-to-end test path. |

- **Practical Examples**:
  ```text
  # Run full repository verification
  /dhpk:repo-verify

  # Run fast verification stage
  /dhpk:repo-verify fast

  # Run full verification with customized test directories
  /dhpk:repo-verify full --integration=tests/Integration --e2e=tests/E2E
  ```

#### 9. git-smart-commit (Smart Atomic Batch Commit)

- **Purpose**: Analyzes unstaged/staged files, groups them by cohesion, formats Conventional Commit messages matching project conventions, and produces copy-pasteable Git commands.
- **Invocation Syntax**: `/dhpk:git-smart-commit [--scope <path>] [--type <type>] [--ai-co-author]`
- **Parameter Breakdown**:

  | Parameter | Type | Description |
  |---|---|---|
  | `--scope <path>` | Path string | Restrict staging and commit grouping to a designated directory or path. |
  | `--type <type>` | String | Enforce commit type prefix (e.g., `feat`, `fix`, `refactor`, `docs`, `test`, `chore`). |
  | `--ai-co-author` | Boolean flag | Append AI co-author trailer (`Co-authored-by: ...`) to commit messages. |

- **Practical Examples**:
  ```text
  # Analyze all working tree changes and group into atomic commits
  /dhpk:git-smart-commit

  # Stage only frontend assets and enforce refactor type
  /dhpk:git-smart-commit --scope resources/assets/js --type refactor

  # Include AI co-author trailer
  /dhpk:git-smart-commit --ai-co-author
  ```

#### 10. create-pr (Pull Request Creation)

- **Purpose**: Extracts ticket IDs from branch history and commits, composing project-compliant PR titles, summaries, and verification evidence.
- **Invocation Syntax**: `/dhpk:create-pr [--head=<branch>] [--base=<branch>] [--title=<text>] [--execute] [--dry-run]`
- **Parameter Breakdown**:

  | Parameter | Type | Default | Description |
  |---|---|---|---|
  | `--dry-run` | Boolean flag | Enabled | Outputs copy-pasteable `gh pr create` command preview without making changes. |
  | `--execute` | Boolean flag | Off | Actually executes `gh pr create` and returns the resulting PR URL. |
  | `--head=<branch>` | String | Current branch | Source branch to open PR from. |
  | `--base=<branch>` | String | Project target; otherwise `main` | Explicit base wins over the target supplied by project instructions. |
  | `--title=<text>` | String | Auto-generated | Explicit PR title overriding ticket-aware default. |

- **Practical Examples**:
  ```text
  # Preview PR title, body, and gh command (dry-run mode)
  /dhpk:create-pr

  # Open PR using the target supplied by project instructions
  /dhpk:create-pr --execute

  # Target main branch with custom title
  /dhpk:create-pr --base=main --title="feat: [PROJ-890] Refactor checkout payment pipeline" --execute
  ```

#### 11. deploy-list (Cross-Ecosystem Deploy File-List Generator)

- **Purpose**: Generates a release file checklist from Git history, filtering dev-only assets (tests, CI, docs) and grouping files by ecosystem preset (Yii, Laravel, Node, Python, generic).
- **Invocation Syntax**: `deploy-list --tag <[TAG]> --description "<text>" [options]`
- **Parameter Breakdown**:

  | Parameter | Type | Required | Description |
  |---|---|---|---|
  | `--tag <[TAG]>` | String | Yes | Release tag metadata (must match bracket format `^\[.+\]$`, e.g. `[PROD-20261006]`). |
  | `--description "<text>"` | String | Yes | Freeform release summary. |
  | `--deploy-commits <shas>` | Comma-separated string | No | Pinned commit SHAs; diff union forms the primary deployment group. |
  | `--anchor "<string>"` | String | No | Search source files for an inline anchor marker (mutually exclusive with `--deploy-commits` and `--auto-detect-tag`). |
  | `--base <ref>` / `--head <ref>` | Git ref | No | Git revision comparison range (default: `main..HEAD`). |
  | `--preset <preset>` | String | No | Ecosystem preset rule (`php-yii`, `laravel`, `node`, `python`, `generic`). |
  | `--lang <en\|zh-TW>` | String | No | Output checklist language (default: `en`). |
  | `--auto-detect-tag` | Boolean flag | No | Auto-search `$TAG` in commit messages to populate `--deploy-commits`. |

- **Practical Examples**:
  ```text
  # Generate standard deployment checklist against main
  deploy-list --tag="[RELEASE-1.4.0]" --description="User profile redesign" --lang=en

  # Pin specific commit range for hotfix release
  deploy-list --tag="[HOTFIX-20261006]" --description="Fix checkout float precision" --deploy-commits="a1b2c3d,e4f5a6b" --lang=en
  ```

#### 12. opsx-apply-resume (Long-Running Task Context Save & Resume)

- **Purpose**: Snapshots live workspace state when approaching context/token limits in long apply sessions, and restores execution progress and verification gates in a fresh session.
- **Invocation Syntax**: `/dhpk:opsx-apply-resume [save|resume] [<change-id>]`
- **Parameter Breakdown**:

  | Parameter | Type | Description |
  |---|---|---|
  | `save` \| `resume` | Optional keyword | Names the task: `save` snapshots current apply progress; `resume` restores it. With only a change ID, the skill detects the phase. |
  | `<change-id>` | String (optional) | Target OpenSpec Change ID; the handoff lives at `.scratch/<change-id>/apply-resume.md`. Without an ID, Resume selects the single saved or consuming handoff under `.scratch/`; if none exists it checks the two legacy handoff files and otherwise asks. |

- **Practical Examples**:
  ```text
  # Save live state before context exhaustion in the current session
  /dhpk:opsx-apply-resume save change-refactor-auth-v2

  # Resume the single saved handoff in a fresh session
  /dhpk:opsx-apply-resume resume

  # Resume a specific change
  /dhpk:opsx-apply-resume resume change-refactor-auth-v2
  ```

#### 13. diff-review (Standards and Spec Review of a Commit Range)

- **Purpose**: Independent, read-only review of changes since a commit, branch, or merge-base. It reports one verdict per Review Axis, Standards (via `code-reviewer`) and Spec, and keeps findings with their axis. `change-verdict --mode code` wraps this skill.
- **Invocation Syntax**: `/dhpk:diff-review <fixed-point> [spec locator]`
- **Parameter Breakdown**:

  | Parameter | Type | Required | Description |
  |---|---|---|---|
  | `<fixed-point>` | String | Yes | Commit, branch, or merge-base to review from; the skill asks when it is missing. |
  | `[spec locator]` | String | No | Where to find the specification for the Spec axis (for example a tracker issue). Without a spec the Spec axis reports `NOT_RUN`. |

- **Practical Examples**:
  ```text
  # Review the current branch against its target branch
  /dhpk:diff-review origin/develop
  ```

#### 14. lesson-learn (Session-Log Retrospective)

- **Purpose**: Explicit-only retrospective over Claude Code and Codex session logs (date window or single/current session) plus repository guardrails and `Repeat-mistake rules`. It finds what you had to correct, repeat, or remind the agent about, and proposes ranked improvements on the four-level **Enforcement Ladder** with evidence and proof/acceptance criteria. It does not review a diff, diagnose one failure, or apply fixes.
- **Invocation Syntax**: `/dhpk:lesson-learn [--since=<YYYY-MM-DD> --until=<YYYY-MM-DD> [--project=<dir>]] | [--session=<id|current>] [--write]`
- **Parameter Breakdown**:

  | Parameter | Type | Required | Description |
  |---|---|---|---|
  | `--since=<YYYY-MM-DD>` | Date | No | First day of the session window (pairs with `--until`). |
  | `--until=<YYYY-MM-DD>` | Date | No | Last day of the session window, inclusive (pairs with `--since`). |
  | `--project=<dir>` | String | No | Limit window mode to one session project directory. |
  | `--session=<id\|current>` | String | No | Inspect one historical session ID or `current` (default when no args). |
  | `--write` | Boolean | No | Write report files and propose issues in single-session mode. |

- **Practical Examples**:
  ```text
  /dhpk:lesson-learn
  /dhpk:lesson-learn --since=2026-11-01 --until=2026-11-30
  ```

## Sync Codex CLI content

This project sync is the older route that ADR-0045 retires. Use the
[native route](#native-routes) for a new install.

Projects using both Claude Code and Codex CLI:

An installed Claude plugin cannot supply `codex/`; run the installer from a
repository checkout. Use the persistent-checkout form documented in
[Update / Uninstall](#update--uninstall).

```bash
# From any project root and a persistent local dhpk checkout:
DHPK_ROOT=/absolute/path/to/dhpk
bash "$DHPK_ROOT/scripts/hooks/install-codex-skills.sh"
```

Set `DHPK_ROOT` explicitly; never copy an ephemeral marketplace-cache path into
a project command.

The script is the supported Codex distribution path, with a hybrid default
and a fully physical fallback:

- **`--copy` (portable supported fallback).** Materializes every managed entry
  under `.codex/`. Recommended whenever the project may move, be archived, or be
  checked out somewhere the plugin source tree isn't guaranteed to sit
  alongside it — copied content has no dependency on the plugin checkout
  surviving.
- **Hybrid (default, source-checkout dependent).** Links skills and supporting
  assets back to the plugin source, but always writes agent TOMLs as physical
  files. Linked entries are faster to re-sync and stay current with the source
  checkout, but those links break if that plugin
  root/cache is moved, pruned, or deleted. A marketplace cache is a
  valid source while it remains present; `--update` can adopt a new owned
  plugin root. Broken source lifetime was the failure mode behind
  [issue #88](https://github.com/hmj1026/dhpk/issues/88). Use `--copy`
  instead whenever the plugin source's continued presence isn't guaranteed.

Both modes record version, source-fingerprint, and per-entry mode in schema-v3
managed provenance at `.codex/.dhpk-installed.json`; skill entries include
their stable inventory id and current public `dhpk-*` name. Re-run with
`--update` after a
plugin update. Unowned collisions are preserved, and `--migrate` renames only
receipt-owned unchanged legacy destinations; edited, third-party, retargeted,
malformed, or ambiguous legacy paths remain reported conflicts. Use
`--uninstall` to remove unchanged receipt-owned entries without deleting
unrelated project assets.
The Codex tree is an explicitly curated subset of the canonical Claude
packages, not a second complete inventory. `codex/agents/` ships 20 direct
roles: four hand-maintained generic roles and 16 generated from canonical
Claude agents via `scripts/gen-codex-agents.js`. See `codex/guidance.md` and
`codex/README.md` for the dual-harness model.

Generated roles may depend on shared prompt-defense, trap-sheet,
artifact-contract, or execution-policy content. Those support files are mapped in
the `supporting_assets` section of `manifests/distribution-inventory.json`, copied
under `.codex/dhpk/`, and tracked in the same schema-v3 receipt. The runtime
projection validator rejects unreachable references or Claude plugin-root paths.

### Codex Plugin Marketplace

Codex installs the Portable Core Public Plugin from `dist/plugin/`. The
directory submission is built outside this checkout, and no tracked native
package is maintained here. Use this route with no project-local `.codex/`
projection. The [native routes](#native-routes) list the short form.

```bash
codex plugin marketplace add hmj1026/dhpk   # or a local path during development
codex plugin add dhpk@dhpk
codex plugin list --marketplace dhpk
```

The commands above are conditional repository instructions for a CLI that
supports the route; official Codex documentation is not dhpk-specific install
proof.

Lifecycle commands (the marketplace upgrade form applies to a
configured Git marketplace; for a local-path development marketplace, refresh
or re-add that local source before reinstalling the plugin):

```bash
codex plugin marketplace upgrade dhpk
codex plugin remove dhpk@dhpk
codex plugin add dhpk@dhpk        # reinstall from the refreshed snapshot

# Full teardown:
codex plugin remove dhpk@dhpk
codex plugin marketplace remove dhpk
```

`codex plugin list` is management evidence only. Do not activate the
marketplace plugin beside the `install-codex-skills.sh` project sync on the
same host.

If the native plugin is enabled and you choose project-local sync, remove it
manually with `codex plugin remove dhpk@dhpk`, then start a new Codex session.
The sync installer checks `codex plugin list --json --marketplace dhpk` before install, update,
migrate, and plan: a positively enabled native plugin blocks those operations
before writes, and `--force` cannot bypass the gate. `--uninstall` remains
available. If the query is missing or unsupported, the result reports
`providerCheck: UNAVAILABLE` and sync may proceed; the installer never removes
the global plugin automatically. Do not delete the whole `.codex/` directory.

## Migrating an existing project

If the project already has its own `.claude/` harness, the following is a
legacy migration plan for hook compatibility. New review work uses the advisory
reviewer trigger table described above.

1. **Phase A — baseline**: snapshot pre-install hook outputs and test results.
2. **Phase B — install (parallel)**: install the plugin with `userConfig.review_agents` pointing at the project's existing agents. Both sets of hooks fire side-by-side.
3. **Phase C — discovery**: confirm `/agents` and `/plugin details dhpk@dhpk` show expected components.
4. **Phase D — hook parity**: diff plugin-side safety hooks vs project-side. Document any expected differences; do not add a legacy sentinel route.
5. **Phase E — cutover**: disable the project's in-tree hooks via `.claude/settings.local.json` (`"hooks": {}`); run regression tests.
6. **Phase F — cleanup**: delete project files now provided by the plugin; keep project-specific overrides.

Each phase has a rollback gate. Tag `pre-dhpk-migration` before deleting anything.

## Development

For iterating on the plugin source itself (no install/reinstall loop), launch Claude Code against the working tree directly:

```bash
git clone https://github.com/hmj1026/dhpk ~/projects/dhpk
claude --plugin-dir ~/projects/dhpk
```

Edits to plugin files take effect after `/reload-plugins` (hooks, MCP, LSP) or session restart (monitors, skill listings).

The marketplace install path (`claude plugin install`) copies the plugin into `~/.claude/plugins/cache/`, so edits to the source repo do NOT take effect there until `claude plugin update -y dhpk@dhpk` (or the equivalent command with `--scope project` for a project-scoped install).

### npm script shortcuts

The root `package.json` is private and has zero dependencies. It offers two kinds of commands.

**For package installers (`bin`)** — available through `npx` or after a global install. A marketplace-only install does not put `dhpk-install` on `PATH`; see [`dhpk-install` on `PATH` after a marketplace install](./platform-installation.md#dhpk-install-on-path):

| Command | Purpose |
|---------|---------|
| `dhpk-install <claude\|cursor\|codex-sync\|agy-plugin> <plan\|status\|verify>` | Plan, check, or verify an install surface |
| `dhpk harness ...` | Harness facade |
| `dhpk distribution <surface> <generate\|preview\|validate\|verify>` | Distribution package operations |

**For developers (`npm run` inside a clone)**:

| Group | Command | Runs |
|-------|---------|------|
| Setup | `npm run setup` | Interactive installer (`scripts/install.sh`) |
| | `npm run setup:dry-run` | Non-interactive installer dry run |
| | `npm run setup:status` | `dhpk-install claude status --scope user` |
| | `npm run dhpk-install -- <surface> <action>` | `scripts/dhpk-install.js` |
| Test | `npm test` | Full suite (`tests/run-all.js`) |
| | `npm run test:hooks` | Hook tests |
| | `npm run test:one -- tests/<name>.test.js` | One test file |
| Validate | `npm run validate` | Every CI validator (`validate:*`) |
| | `npm run check:generated` | Generated manifest, marketplace, skill-resource, and package drift checks |
| | `npm run check:portability` | Portability check |
| | `npm run catalog:check` | `catalog.js --check all` |
| | `npm run ci` | `validate` + `check:generated` + `catalog:check` + `test` |
| Generate (writes files) | `npm run gen:all` | `catalog:write`, then `gen:manifest`, `gen:marketplace`, `gen:codex-agents` |

Notes:
- `catalog:write` must run before the other generators; `gen:all` keeps that order.
- No npm lifecycle script (`install`, `postinstall`, `prepare`, ...) is defined, so installing the package never runs developer scripts.
- Release scripts and `gen-distribution-inventory.js --write` are intentionally not exposed; run them by hand.
- The `package.json` version is part of the release version lockstep.
