# Skill platform consolidation, migration, and Codex MCP retirement

> **Languages**: **English** · [繁體中文](./skill-platform-migration.zh-TW.md)

This guide is the upgrade contract for the collision-safe skill platform. It
applies to maintainers, Claude marketplace consumers, projects that sync dhpk
into `.codex/`, and users who also have other external or global skills
installed.

Current Codex/Cursor installation routes and rollback boundaries live in the
[platform installation SSOT](./platform-installation.md).

The `common` collection in `manifests/install-profiles.json` is the sole main
installation default. Former `minimal`, `full`, and `compat-v1` selections are
historical receipt metadata, not publication choices. Existing receipts keep
their recorded selection until explicit migration. Current Host procedures,
support status, and lifecycle boundaries live in the [platform installation
SSOT](./platform-installation.md). Structural success never upgrades an
unobserved consumer: record `NOT_RUN`, missing tooling as `UNAVAILABLE`, and
failed prerequisites as `BLOCKED`.

## Current contract

### Final unprefixed wave

The eight rename rows below pin rollback to `0.67.0`, retain stable identity,
profiles and surfaces, and add no callable aliases or Codex membership:

| Former public name | Current public name |
|---|---|
| `dhpk-deploy-list` | `deploy-list` |
| `dhpk-feature-verify` | `feature-verify` |
| `dhpk-issue-analyze` | `issue-analyze` |
| `dhpk-project-audit` | `project-audit` |
| `dhpk-repo-intake` | `repo-intake` |
| `dhpk-openspec-artifact-guard` | `openspec-artifact-guard` |
| `dhpk-legacy-characterization-tests` | `legacy-characterization-tests` |
| `dhpk-vue-2-notes` | `vue-2-notes` |

All canonical public names are unprefixed; Claude keeps `/dhpk:`. Unchanged
receipt-owned destinations migrate; modified or unowned destinations remain as
conflicts. Rollback uses the ownership-aware installer. Characterization keeps
stable ID `legacy-code-characterization`.

`git-smart-commit` and `code-trace` relocate without injected policy files;
only `flow-guide` retains `standalone_dependencies`. Commit safety is inlined
and consumer Project Convention takes precedence over bundled formatting.
`tdd-workflow` and `code-simplify` run directly on the current Host and Model.
`code-simplify` runs four parallel read-only angle agents by default when the
Host has a sub-agent tool; single-pass four-angle review is the fallback
([`skills/code-simplify/SKILL.md`](../skills/code-simplify/SKILL.md)). Both Methods and `code-trace` return control for all five outcomes. Public Workflow
progression remains configured.

| Concern | Current implementation |
|---|---|
| Canonical source | Inventory-owned Skill packages at `skills/<public-name>/` |
| Public identity | Stable IDs and public names are owned by the distribution inventory |
| Inventory SSOT | `manifests/distribution-inventory.json` schema v2 |
| Module projection | Inventory-selected relative symlinks under `modules/*/skills/` |
| Codex project projection | Direct `.agents/skills/` discovery ([ADR-0042](adr/0042-codex-direct-shared-projection-discovery.md)) plus physical `.codex/agents/*.toml` and supporting assets; `--update` retires unchanged `.codex/skills/<name>` links |
| Codex native package | Inventory-selected physical packages under `plugins/dhpk/skills/`; no symlinks |
| Codex project receipt | `.codex/.dhpk-installed.json` schema v3 (with `DHPK_INSTALLER_ROOT` as the explicit data-source selector per [ADR-0038](adr/0038-resolve-runtime-resources-from-the-owning-package.md), never `CLAUDE_PLUGIN_ROOT`) |
| Claude project assets | Standalone Asset Receipt `.claude/dhpk/.dhpk-asset-receipt.json` (`dhpk.asset-receipt.v1`) via `scripts/setup/install-assets.sh` (auto-updates unchanged snapshots; timestamped backup before `--force`) |
| Default hooks | `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SessionStart`, `SubagentStop` |
| Main installation default | The `common` collection from `manifests/install-profiles.json`; legacy selections remain historical receipt metadata |
| Host publication | Membership and required Host helpers are owned by the distribution inventory and projection manifests |

Directory placement and README lists are not authoritative. The inventory
owns stable ids, public names, lifecycle, modules, and publication surfaces;
the validators reconcile every projection against it.

### Module design public-name migration

`dhpk-module-design` is renamed to `module-design`; its canonical source path
is owned by the `module-design` entry in the distribution inventory.
The stable ID `software-architecture`, capability ID,
four modes, parameters, and Claude/Cursor surface selection are unchanged.
The rename ledger maps the old public name to the current owner for diagnostics
and receipt-owned migration. It does not install a second compatibility skill.
The `software-architecture` legacy identifier still resolves to that owner.

Existing project receipts migrate only when their old files remain owned and
unchanged. Modified or unowned destinations retain the existing collision
handling. Rollback uses the recorded `0.64.4` release. Current generated packages
and installed consumers keep their published content until they are refreshed
through their own update flow; a canonical-source rename alone is not an update.

Claude invocation is `/dhpk:module-design`. The inventory does not select this
skill for `codex-sync` or `codex-native`; Codex usage requires independently
discovered availability and must not be inferred from its metadata file.

## Invocation syntax

Names are deliberately different across host surfaces:

| Surface | Syntax | Example |
|---|---|---|
| Claude plugin skill (no `commands/` directory) | `/dhpk:<public-skill-name>` | `/dhpk:change-verdict` (display label: `DHPK Change Verdict`) |
| Codex skill | `$<public-skill-name>` after discovery | Select the discovered `DHPK Change Verdict` row, then use `$change-verdict --mode code` |
| Cursor synced skill | `.cursor/skills/<public-skill-name>/` after `install-cursor-harness.sh` | Select the discovered `change-verdict` skill in Cursor's chooser; keep the public name unchanged |
| Codex guidance entry | `$flow-guide <help\|route\|rules\|next\|close> [--go] [query]` after discovery | `$flow-guide help flow-drive` |
| Codex implementation entry | `$flow-drive <task-text\|task-file\|confirmed-spec-or-change-id> [--help]` after discovery | `$flow-drive "Fix the receipt total and verify it."` |

Codex built-in commands (`/hooks`, `/agent`) are not dhpk custom `/dhpk:*`
commands. `flow-guide` owns read-only usage help, routing, policy, progression,
and closeout; `flow-drive` is an explicit native task/help entry that uses the
current Host and Model. It has no dispatch selectors. Availability evidence is a
receipt-owned `.agents/skills/flow-guide` or `.agents/skills/flow-drive` that
resolves as the corresponding `$name`; `codex plugin list` is management
evidence only. If a family is not discovered, instruction routing and explicit
`/opsx:*` OpenSpec commands remain available — do not claim the missing `$name`
is callable in Codex.

Codex parameter discovery is progressive: `$flow-guide help` lists the current
catalogue and `$flow-guide help <skill>` returns one metadata-only usage card.
The generated catalogue is [`codex-usage-catalog.json`](../skills/flow-guide/references/codex-usage-catalog.json),
with the human guide in [`codex-skill-usage.md`](codex-skill-usage.md). Help
does not load target procedures or grant their authority.

Proposal authoring and feasibility comparison have their own handoffs:
[OpenSpec authoring](./agent-guidance/openspec-authoring.md) routes confirmed
proposals to the external `$openspec-propose` owner, while
[feasibility comparison](./agent-guidance/feasibility-comparison.md) keeps
options analysis separate from implementation.

The `dhpk` prefix remains part of the Claude plugin namespace. The six family
names are intentionally unprefixed so users select a task-shaped capability
without learning predecessor implementation names. `git-smart-commit` remains
the standalone public commit owner; it is not renamed to or replaced by a
`commit-craft` family.

## Alias-free retirement ledger (0.47.0)

`manifests/distribution-inventory.json` is the source of truth for retirement
identity. Its `retired_skills` contains five historical 0.47.0 rows plus the later retirement
waves; the table below is the documentation projection of those historical
rows' former identity, `reasonCode`,
replacement guidance, and rollback pin. Retirement rows are diagnostic
metadata only. Generated usage catalogs may retain their former names to
return retirement diagnostics. These records never make a skill callable or
add it to discovery or package membership.

| Former stable ID | Former public name | `reasonCode` | Replacement guidance | `rollback.release` |
|---|---|---|---|---|
| `bug-fix` | `dhpk-bug-fix` | `merged-into-adaptive-workflow` | current successor `flow-guide` `route`; the historical 0.47.0 route was `adaptive-dev-workflow` (`bug` mode) | `0.46.1` |
| `feature-dev` | `dhpk-feature-dev` | `merged-into-adaptive-workflow` | current successor `flow-guide` `route`; the historical 0.47.0 route was `adaptive-dev-workflow` (`feature` mode) | `0.46.1` |
| `post-dev-test` | `dhpk-post-dev-test` | `split-by-test-level` | stable ID `tdd`; Claude `/dhpk:tdd-workflow`; Codex `$tdd-workflow` (`unit-integration` mode); agent `e2e-runner` (`playwright-journey` mode) | `0.46.1` |
| `codex-brainstorm` | `dhpk-codex-brainstorm` | `merged-into-architect-mode` | stable ID `software-architecture`; Claude `/dhpk:module-design` (`adversarial` mode); not currently Codex-selected | `0.46.1` |
| `de-ai-flavor` | `dhpk-de-ai-flavor` | `model-default-capability-removal` | `model-default` guidance; no successor package | `0.46.1` |

### Direct-host invocation boundary

This is release-prep documentation: the checked-in package/provenance metadata
still targets `0.46.1` until a final clean release commit publishes `0.47.0`.

Dhpk-owned helper, package, and receipt-bound installation interfaces that
accept a skill identity can intercept these rows and return a stable non-zero
retirement diagnostic with the release, reason, and successor or
model-default guidance. The `scripts/run-skill.sh` seam is one such helper;
receipt-bound planning/update reports retirement evidence without materializing
an alias. An external host that invokes a Skill directly bypasses these
dhpk-owned seams. Its response remains host-owned and may be `unknown-skill`;
dhpk does not claim that unsupported direct invocation is interceptable or that
the former name remains resolvable.

Rollback is version pinning, not hidden aliasing: pin and reinstall the last
compatible release through its receipt-bound installation path rather than
reconstructing a retired package or discovery alias. The Codex MCP capability
retirement below pins `0.51.0`, the last compatible release with that grant.

<a id="alias-free-codex-mcp-retirement-ledger"></a>

## Alias-free Codex MCP capability retirement ledger (0.52.0)

This is the historical-only ledger for the nine MCP-backed capability
identities retired by the current migration. It is not an active route registry:
none of these former MCP identities is an alias, generated package, discovery
target, or hidden fallback. The parity matrix records the complete capability
evidence; this table records the identity disposition and rollback pin.

| Former stable ID | Former MCP-facing identity | Replacement owner and behavior | `reasonCode` | `rollback.release` |
|---|---|---|---|---|
| `codex-architect` | `dhpk-codex-architect` | `module-design`; current-model design/review/compare/adversarial modes, with explicit optional `codex exec` only | `migrated-to-module-design` | `0.51.0` |
| `codex-implement` | `dhpk-codex-implement` | `flow-drive`; current-model decomposition, implementation, verification, review, and bounded retry loop (`implement` mode) | `migrated-to-backend-neutral-implement` | `0.51.0` |
| `codex-code-review` | `dhpk-change-review` with the MCP default | `dhpk-change-review --backend cli`; current-model default and explicit CLI review, with no MCP fallback | `migrated-to-cli-review-owner` | `0.51.0` |
| `doc-review` | `dhpk-doc-review` with MCP review/reply | `dhpk-doc-review`; portable five-dimension review and gate, with explicit optional `codex exec` only | `migrated-to-portable-review` | `0.51.0` |
| `test-review` | `dhpk-test-review` with MCP review/reply | `dhpk-test-review`; portable sufficiency, edge-case, quality, and AC-trace review; generation remains `dhpk-tdd-workflow` | `migrated-to-portable-review` | `0.51.0` |
| `codebase-exploration` | `dhpk-codebase-exploration` with MCP dual perspective | `dhpk-codebase-exploration`; current-model trace plus isolated or explicitly selected CLI second opinion | `migrated-to-isolated-perspective` | `0.51.0` |
| `feature-verify` | `dhpk-feature-verify` with MCP P5 verdict | `feature-verify`; current Host/Model verdict with optional explicitly requested independent review | `migrated-to-explicit-reviewer` | `0.51.0` |
| `issue-analyze` | `dhpk-issue-analyze` with a fresh MCP verdict | `issue-analyze`; current Host/Model classification with optional independent opinion | `migrated-to-explicit-reviewer` | `0.51.0` |
| `feasibility-study` | `dhpk-feasibility-study` with MCP discussion/reply | `dhpk-feasibility-study`; current-model options/comparison with isolated or explicitly selected CLI opinion | `migrated-to-explicit-reviewer` | `0.51.0` |

The rollback path for every row is the same: pin the last compatible `0.51.0`
release and reinstall it through the receipt-bound installation flow. Never
restore one of these names as a discovery alias or add a silent MCP retry to
the current release. See the [capability-parity matrix](./codex-mcp-capability-parity.md)
for the eight rows (the issue and feasibility owners intentionally share one
row) and their migration evidence.

## Historical 0.53 capability families

The 22 first-party discovery identities retired in 0.53.0 were addressed by six
mode-shaped families. This section is preserved as the 0.53 historical record;
the live 0.54 family contract follows the second-wave ledger below. The
predecessor stable IDs remain only in historical retirement metadata.

| Family in 0.53.0 | Modes | Retained predecessor contracts |
|---|---|---|
| `skill-scope` | `health`, `judge`, `stocktake`, `scout` | skill health, quality, inventory, and discovery checks |
| `skill-forge` | `create`, `distill-rules` | skill authoring and rule distillation |
| `flow-guide` | `classify`, `policy`, `next`, `checklist` | workflow classification, execution policy, progression, and closeout |
| `flow-drive` | `route`, `implement` | deterministic routing and ordered implementation |
| `change-verdict` | `code`, `pr`, `security`, `tests`, `docs`, `risk` | read-only code, PR, security, test, documentation, and risk verdicts |
| `code-trace` | `explore`, `diagnose`, `history`, `select-tool` | code exploration, root-cause, history, and tool-selection traces |

Mode-specific mechanics remain behind each family's conditional references;
there are no compatibility aliases or duplicate predecessor packages.

## Capability-family retirement ledger (0.53.0)

The inventory owns exactly 22 alias-free rows. Every row uses
`reasonCode: capability-family-consolidation`, rolls back to `0.52.0`, and
points to one family mode, except the two rows noted below. This table is a documentation projection of that
closed mapping; it is not a discovery or compatibility registry.

| Former stable ID | Former public name | Replacement family/mode | `reasonCode` | `rollback.release` |
|---|---|---|---|---|
| `skill-health-check` | `dhpk-skill-health-audit` | `skill-scope` / `health` | `capability-family-consolidation` | `0.52.0` |
| `skill-judge` | `dhpk-skill-quality-judge` | `skill-scope` / `judge` | `capability-family-consolidation` | `0.52.0` |
| `skill-stocktake` | `dhpk-skill-stocktake` | `skill-scope` / `stocktake` | `capability-family-consolidation` | `0.52.0` |
| `skill-scout` | `dhpk-skill-scout` | `skill-scope` / `scout` | `capability-family-consolidation` | `0.52.0` |
| `create-skill` | `dhpk-create-skill` | model default (was `skill-forge` / `create`) | `capability-family-consolidation` | `0.52.0` |
| `rules-distill` | `dhpk-rules-distill` | model default (was `skill-forge` / `distill-rules`) | `capability-family-consolidation` | `0.52.0` |
| `adaptive-dev-workflow` | `dhpk-adaptive-dev-workflow` | `flow-guide` / `classify` | `capability-family-consolidation` | `0.52.0` |
| `dhpk-execution-policy` | `dhpk-execution-policy` | `flow-guide` / `policy` | `capability-family-consolidation` | `0.52.0` |
| `next-step` | `dhpk-next-step` | `flow-guide` / `next` | `capability-family-consolidation` | `0.52.0` |
| `execution-checklist` | `dhpk-execution-checklist` | `flow-guide` / `checklist` | `capability-family-consolidation` | `0.52.0` |
| `do` | `dhpk-do` | `flow-drive` / `route` | `capability-family-consolidation` | `0.52.0` |
| `implement` | `dhpk-implement` | `flow-drive` / `implement` | `capability-family-consolidation` | `0.52.0` |
| `codex-code-review` | `dhpk-change-review` | `change-verdict` / `code` | `capability-family-consolidation` | `0.52.0` |
| `pr-review` | `dhpk-pr-review` | `change-verdict` / `pr` | `capability-family-consolidation` | `0.52.0` |
| `security-review` | `dhpk-security-review` | `change-verdict` / `security` | `capability-family-consolidation` | `0.52.0` |
| `test-review` | `dhpk-test-review` | `change-verdict` / `tests` | `capability-family-consolidation` | `0.52.0` |
| `doc-review` | `dhpk-doc-review` | `change-verdict` / `docs` | `capability-family-consolidation` | `0.52.0` |
| `risk-assess` | `dhpk-risk-assess` | `change-verdict` / `risk` | `capability-family-consolidation` | `0.52.0` |
| `code-explore` | `dhpk-codebase-exploration` | `code-trace` / `explore` | `capability-family-consolidation` | `0.52.0` |
| `bug-investigation` | `dhpk-root-cause-investigation` | `failure-diagnose` | `capability-family-consolidation` | `0.52.0` |
| `git-investigate` | `dhpk-git-history-investigation` | `code-trace` / `history` | `capability-family-consolidation` | `0.52.0` |
| `tool-routing` | `dhpk-tool-routing` | `code-trace` / `select-tool` | `capability-family-consolidation` | `0.52.0` |

In 0.65.0, `skill-forge` itself was retired (reason code
`third-party-text-overlap`), so the `create-skill` and `rules-distill` rows now
point to the model default instead of a family mode.

## 0.54 capability-family history and retirement

The 0.54 release introduced the portable families listed below. The optional-tool
retirement in 0.65 removed `skill-scope` and `harness-govern`; they are not
current entry points. The table records release-time interfaces before that
retirement. Current public names are owned by
`manifests/distribution-inventory.json`.

| 0.54 family | Interface | Boundary at that release |
|---|---|---|
| `skill-scope` | `health`, `judge`, `stocktake`, `scout` | explicit governance handoff |
| `flow-guide` | `help`, `route`, `rules`, `next`, `close` | read-only guidance; `route --go` is one bounded handoff |
| `flow-drive` | confirmed specification or change; no mode | explicit-only implementation |
| `change-verdict` | `code`, `pr`, `security`, `tests`, `docs`, `risk` | read-only review |
| `code-trace` | `explore`, `history`, `select-tool` | evidence-backed investigation |
| `failure-diagnose` | standalone; no mode | Reproduction Check-gated failure diagnosis (formerly `code-trace --mode diagnose`) |
| `laravel` | selectors `5.4`, `6`, `7`, `8`, `9`, `10`, `11`, `mix` | version selection; one reference loaded |
| `phpunit` | selectors `9`, `10`, `11` | version selection; one reference loaded |
| `harness-govern` | `health`, `budget`, `fill`, `revise`, `sync` | explicit harness governance |

The inventory `usage` contract owns Codex syntax, actions, options, authority,
and examples. Users discover it with `$flow-guide help` or
`$flow-guide help <skill>`; the generated catalogue and human guide are linked
from [`docs/codex-skill-usage.md`](codex-skill-usage.md). `git-smart-commit`
remains a standalone public skill with its existing name; no `commit-craft`
family is introduced. OpenSpec proposal authoring belongs to the external
`$openspec-propose` skill. OnePassword setup is the operator action `op signin`.

### Capability-family retirement ledger (0.54.0)

The inventory owns exactly 21 new alias-free rows. Each row rolls back to
`0.53.0`; retirement records are diagnostic metadata only and never become
discovery aliases or generated packages.

| Former stable ID | Former public name | Replacement | `reasonCode` | `rollback.release` |
|---|---|---|---|---|
| `laravel-5.4-notes` | `dhpk-laravel-5-4-notes` | `laravel` / selector `5.4` | `version-family-alias-removal` | `0.53.0` |
| `laravel-6-notes` | `dhpk-laravel-6-notes` | `laravel` / selector `6` | `version-family-alias-removal` | `0.53.0` |
| `laravel-7-notes` | `dhpk-laravel-7-notes` | `laravel` / selector `7` | `version-family-alias-removal` | `0.53.0` |
| `laravel-8-notes` | `dhpk-laravel-8-notes` | `laravel` / selector `8` | `version-family-alias-removal` | `0.53.0` |
| `laravel-9-notes` | `dhpk-laravel-9-notes` | `laravel` / selector `9` | `version-family-alias-removal` | `0.53.0` |
| `laravel-10-notes` | `dhpk-laravel-10-notes` | `laravel` / selector `10` | `version-family-alias-removal` | `0.53.0` |
| `laravel-11-notes` | `dhpk-laravel-11-notes` | `laravel` / selector `11` | `version-family-alias-removal` | `0.53.0` |
| `laravel-mix-notes` | `dhpk-laravel-mix-notes` | `laravel` / selector `mix` | `version-family-alias-removal` | `0.53.0` |
| `phpunit-9-modern` | `dhpk-phpunit-9-modern` | `phpunit` / selector `9` | `version-family-alias-removal` | `0.53.0` |
| `phpunit-10-notes` | `dhpk-phpunit-10-notes` | `phpunit` / selector `10` | `version-family-alias-removal` | `0.53.0` |
| `phpunit-11-notes` | `dhpk-phpunit-11-notes` | `phpunit` / selector `11` | `version-family-alias-removal` | `0.53.0` |
| `claude-health` | `dhpk-claude-health` | `harness-govern` / `health` | `remaining-capability-family-consolidation` | `0.53.0` |
| `harness-budget` | `dhpk-harness-budget` | `harness-govern` / `budget` | `remaining-capability-family-consolidation` | `0.53.0` |
| `harness-fill` | `dhpk-harness-fill` | `harness-govern` / `fill` | `remaining-capability-family-consolidation` | `0.53.0` |
| `harness-revise` | `dhpk-harness-revise` | `harness-govern` / `revise` | `remaining-capability-family-consolidation` | `0.53.0` |
| `multi-ai-sync` | `dhpk-cross-agent-sync` | `harness-govern` / `sync` | `remaining-capability-family-consolidation` | `0.53.0` |
| `agy-commit` | `dhpk-agy-commit` | `git-smart-commit` | `remaining-capability-family-consolidation` | `0.53.0` |
| `feasibility-study` | `dhpk-feasibility-study` | `software-architecture` / `compare` | `remaining-capability-family-consolidation` | `0.53.0` |
| `tech-spec` | `dhpk-tech-spec` | external `openspec-propose` / `propose` | `openspec-authoring-consolidation` | `0.53.0` |
| `create-request` | `dhpk-create-request` | external `openspec-propose` / `propose` | `openspec-authoring-consolidation` | `0.53.0` |
| `op-session` | `dhpk-onepassword-session` | operator action `onepassword-cli` / `signin` | `operator-action-capability-removal` | `0.53.0` |

No compatibility alias is emitted for these rows. Edited or user-owned project
files remain protected during projection migration; rollback means pinning and
reinstalling 0.53.0, not recreating a retired name in 0.54.

The retired OnePassword wrapper is not a credential-migration mechanism. An
operator upgrading from 0.53.0 must run `op signout`, confirm that no process
still depends on the old session, inspect the ownership and contents policy of
`~/.op-claude-session`, and remove that legacy cache through the operator's
normal secure-file procedure. Automation must not read, print, copy, revoke, or
delete that file on the operator's behalf. Future access uses an interactive
`op signin` operator action with the narrowest required account and vault scope.

## Hooks and commands after consolidation

The default hook surface has these focused responsibilities:

1. Protect edits to sensitive paths.
2. Combine shell safety and Git/review-debt checks before Bash.
3. Record validation passes after Bash (`PostToolUse`) and latch repeated validation failures (`PostToolUseFailure`); advisory by default.
4. Print the core dispatch delta at session start; stack module validation and activation run in the `dhpk-stacks` SessionStart hook.
5. Clean up stopped fast-worker liveness state at subagent stop.

Reviewer selection is orchestrator-owned and advisory; hooks never enforce a
review gate.

Formatting, lint, Docker probes, prompt hints, session snapshots, and other
advisory work are explicit consumer extensions rather than default hooks.
See [Hook extension model](./hook-extension.md).

Skills remain namespaced `/dhpk:<name>` on Claude. Cursor uses the synced
skill. Codex uses `$flow-guide` for discovery and advice, `$flow-drive` for
confirmed implementation, and has no `/dhpk:do` command. Overlapping workflows
use these primary entry points:

- `$flow-guide <help|route|rules|next|close> [--go] [query]` for Codex guidance.
- `$flow-drive <task-text|task-file|confirmed-spec-or-change-id>` for a bounded native Codex task; `--help` is read-only.
- `/dhpk:flow-guide <help|route|rules|next|close> [query]` on Claude when explicitly invoked.
- `/dhpk:flow-drive <task-text|task-file|confirmed-spec-or-change-id>` on Claude when explicitly invoked; `--help` is read-only.
- `/dhpk:change-verdict --mode <code|pr|security|tests|docs|risk>` for read-only review variants.
- `/dhpk:precommit` with `--fast` where applicable.
- `/dhpk:harness-setup --install hooks|rules|scripts|all` for configuration and assets.

No discovery or compatibility alias is published for the five `0.47.0`
retirements or the nine `0.52.0` Codex MCP capability retirements above. Any
unrelated command alias that remains for a separately documented compatibility
window is not a retired skill record and must not be used as a replacement for
one of these names.

## Upgrade a Claude marketplace installation

```bash
# User-scoped install (the CLI default)
claude plugin update -y dhpk@dhpk
# Project-scoped install
claude plugin update --scope project -y dhpk@dhpk
```

Use the command matching the scope used to install the plugin. The CLI defaults
to the user scope, and `-y`/`--yes` is required when the update runs without a
TTY (for example in CI).

Start a fresh Claude session or run `/reload-plugins`. Confirm that
`/dhpk:harness-setup`, `/dhpk:flow-guide`, `/dhpk:flow-drive`, and `/dhpk:change-verdict` resolve. Project-local
copies of old dhpk skills are not updated by the marketplace; remove them only
after confirming they are redundant and version controlled or otherwise
recoverable.

## Upgrade a project-local Codex projection

Run from the project root after updating the Claude plugin (set
`DHPK_INSTALLER_ROOT=/path/to/dhpk` when selecting an explicit data source per
[ADR-0038](adr/0038-resolve-runtime-resources-from-the-owning-package.md);
`CLAUDE_PLUGIN_ROOT` never selects Codex/Cursor installer data):

```bash
DHPK_INSTALLER_ROOT=/path/to/dhpk bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh --update --plan --json
bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh --migrate --update
# Or through the unified lifecycle CLI:
dhpk-install codex-sync update --project-root "$PWD"
```

Under [ADR-0042](adr/0042-codex-direct-shared-projection-discovery.md), Codex
discovers project skills directly from `.agents/skills/`, and `--update`
retires unchanged receipt-owned `.codex/skills/<name>` links or copies once
their Skill Identity is verified in `.agents/skills/` (reporting
`COMPATIBILITY_PROJECTION_STALE` if a source-checkout `.agents/skills` tree
needs `npm run sync:local-skills`).

The schema-v3 receipt records stable id, public name, destination, source,
mode, and fingerprint for every managed skill, agent, and supporting asset.
`--plan --json` emits structured remediation (`READY` exit `0`,
`CHANGES_PENDING` exit `1`, `BLOCKED` exit `2`, naming `reasonCode`,
`receiptVersion`, `journalVersion`, `affectedPaths`, and transition versions
such as `0.69.x` or `0.74.x`). Migration adopts only unchanged exact legacy
matches. It preserves and reports user-owned, edited, retargeted, malformed,
ambiguous, or colliding content.

For Claude project assets (`.claude/dhpk`), `scripts/setup/install-assets.sh`
tracks a standalone Asset Receipt (`.claude/dhpk/.dhpk-asset-receipt.json`,
`dhpk.asset-receipt.v1`) and supports `--plan --json`, auto-updating unchanged
receipt-owned snapshots and saving differing files to
`.claude/dhpk/.dhpk-asset-backups/<UTC timestamp>/` before `--force` overwrite.
All lifecycle entrypoints append de-identified diagnostic records to Install
History (`DHPK_INSTALL_HISTORY_FILE`, opt out with `DHPK_NO_INSTALL_HISTORY=1`).

Available operations:

| Flag | Contract |
|---|---|
| `--copy` | Materialize regular files; portable when the plugin root may disappear. |
| `--update` | Reconcile receipt-owned entries with the current plugin root and retire unchanged `.codex/skills/<name>` duplicates. |
| `--migrate` | Adopt exact unchanged legacy destinations and rename them to the current public names. |
| `--plan --json` | Read-only reconciliation plan with structured `READY` / `CHANGES_PENDING` / `BLOCKED` remediation. |
| `--uninstall` | Remove only unchanged receipt-owned entries; preserve edited/orphaned/unrelated files. |
| `--force` | Bypass only the project-root heuristic; never bypass ownership or filesystem safety. |

Do not delete the whole `.codex/` directory: it may contain project-owned
agents, skills, MCP configuration, and hooks.

## Verification

Maintainers and operators should run:

```bash
dhpk-install status --all --project-root "$PWD" --strict --json
node scripts/ci/check-duplicate-discovery.js --project-root "$PWD"
node scripts/ci/validate-distribution.js
node scripts/ci/validate-openai-metadata.js
bin/dhpk distribution codex-native verify --json
node scripts/release/release-rehearsal.js --offline --json
node tests/run-all.js
```

The distribution validator checks inventory-owned canonical packages and
project/native projections. It also checks relative symlinks in module/Codex projections and the
native package's physical-file policy. The nine MCP capability identities above
are ledger rows only and are excluded from active publication.

## Third-party text overlap retirement (0.65.0)

On 2026-10-03 these items were removed from every package because they
contained third-party text without a retained notice. Each skill has an
alias-free retirement row with `reasonCode: third-party-text-overlap`, a
`model-default` replacement, and rollback release `0.64.4`.

| Removed item | Kind |
|---|---|
| `agent-architecture-audit` (`dhpk-agent-architecture-audit`) | skill |
| `skill-forge` | skill |
| `spec-mine` | skill and `/dhpk:spec-mine` command |
| `agent-evaluator` | agent |
| `spec-miner` | agent |

## Rollback

Before migration, commit or snapshot `.codex/` and its receipt. If migration
reports a collision, do not force deletion: restore the snapshot or resolve the
specific user-owned destination, then rerun `--migrate --update`. To leave dhpk
project sync, run `--uninstall`; it preserves modified and unrelated entries.

If a post-migration Codex capability regresses, pin the last compatible `0.51.0`
release with its MCP grant intact. Do not reintroduce a hidden MCP fallback or
recreate a retired identity in the current release.

The canonical source and generated native package must never be edited in
parallel. Edit `skills/<public-name>/`, regenerate the native package, validate, and
commit both the source and generated artifact together.
