# Portable command workflows

Codex invokes installed Skills with `$<public-name>`. Claude invokes the same
skills as `/dhpk:<skill-name>`; the plugin ships no command forwarders.
Use `$flow-guide help` to discover the installed grammar; package presence and
runtime availability are separate evidence.

## Names and migration

| Existing entry | Portable Skill |
| --- | --- |
| `deep-analyze` | `$proposal-analyze` |
| `verify` | `$repo-verify` |
| `simplify` | `$code-simplify` |
| `smart-commit` | `$git-smart-commit` |
| `create-release` | `$release-creator` |
| `setup` | `$harness-setup` |
| `matrix-cell-onboard` | `$library-author cell-onboard` |
| `doc-refactor` | `$doc-maintain refactor` |
| `update-codemaps` | `$doc-maintain codemap` |
| `update-docs` | `$doc-maintain update` |
| `ts-check-status` | `$js-static-checks status --path <directory>` |

The `Existing entry` names are removed commands; use the current skill
directly (`/dhpk:<skill>` in Claude).

The other generic workflows are skills of the same name:
`create-pr`, `git-worktree`, `merge-prep`, `pr-summary`, `project-brief`,
and `precommit`. Dependency
audit and pending-change review use the `change-verdict` tasks `deps` and
`pending`. Current `flow-guide` and `flow-drive` keep their names.

The earlier commit, release, matrix onboarding, and TDD public-name migrations
retain their stable IDs and capability identities; the rename ledger supplies
diagnostics without publishing duplicate aliases.

The self-contained families `swift`, `python`, `js-static-checks`, `php`, and
`yii1` select task and runtime branches within their own directories. React
and Next.js remain separate families, `react` and `nextjs`; resolve each target
package and version before loading version-specific guidance. Resume/save
helpers belong to `opsx-apply-resume`. These family owners replace their former
specialist entry points without publishing compatibility aliases.

The purpose ledger records Skills as ADR-backed additions. The distribution
inventory owns current active membership.

### Historical runner and script migration

These exclusive script paths are removed as a breaking cutover; no
compatibility shims are published:

| Removed path | Owning Skill directory |
| --- | --- |
| `scripts/precommit-runner.js` | `skills/precommit/scripts/` |
| `scripts/verify-runner.js` | `skills/repo-verify/scripts/` |
| `scripts/opsx-apply-resume/*.sh` | `skills/opsx-apply-resume/scripts/` |

The setup installer copies complete local trees to
`.claude/dhpk/skills/precommit/scripts/`,
`.claude/dhpk/skills/repo-verify/scripts/`, including each runner's adjacent
`lib/runner-utils.js` helper where one exists. A Skill resolves its helpers from
its own directory automatically, so it does not need an ambient dhpk checkout.
The resume helpers are used from the installed `opsx-apply-resume` Skill; the
setup installer no longer copies them and does not remove copies left under
`.claude/dhpk/scripts/opsx-apply-resume/` by an older install. It reports each
leftover as `LEGACY PRESERVED <path>` without blocking the install; delete
those copies manually once nothing of yours calls them.

The setup installer has no ownership receipt for the former root files. It
preserves any existing legacy runner file, reports the exact path and manual
reconciliation action, and stops preflight with exit 3 even when `--force` is
present. Real installation requires Python 3 for the writer's file-descriptor
based physical writes and stops before target mutation with exit 2 when it is
unavailable; `--dry-run` remains available without Python 3.

To migrate a receipt-owned installation, use the separate receipt-aware Codex
route, `scripts/hooks/install-codex-skills.sh`, rather than the no-receipt setup
copy above. That route permits migration only of unchanged managed entries.
Edited or unowned entries and third-party name collisions are preserved and
reported. Resolve the reported conflict before retrying. Rollback uses the
previous release and the same receipt-aware route, not manual directory
replacement.

## Self-contained Skill directories

Each canonical Skill directory is its complete distribution unit: `SKILL.md`,
`references/`, `scripts/`, and any other files it needs live inside it.

- **Breaking:** the per-Skill `skill-package.json` descriptors are removed. No
  publisher or installer reads a descriptor, injects files from outside a
  Skill directory, or installs a peer Skill implicitly.
- Helpers shared by several Skills are copied into each Skill that needs them.
  dhpk maintainers keep those copies in sync with a repository-only tool;
  consumers never run a synchronization or build step.
- The Claude marketplace package and the AGY package publish each selected Skill's
  full directory. Previously some Skills shipped only `SKILL.md`.
- New package receipts omit `skillPackageClosure`. Older receipts that still
  carry it remain valid.
- Upgrading a receipt-owned Codex install removes an unchanged descriptor or
  helper that the new Skill no longer ships. Edited or unowned files are kept
  and reported.
- Host support is unchanged. Delegating to another Skill is optional. Required
  tools, Host capabilities, and independent reviews still apply. When a
  required review is unavailable, the result is `BLOCKED`.

These statements describe the specified and fixture-tested behavior. Consumer
installs and Host probes for the published packages are recorded separately
after publication.

## Execution boundaries

- `repo-verify` runs checks; `precommit` may run format fixes.
- `change-verdict deps` and `change-verdict pending` are read-only by default.
  An explicit `$change-verdict deps fix` request permits bounded dependency remediation followed
  by independent security review; report the fix result and security verdict
  separately.
- `create-pr` previews by default; release and Git operations retain their
  explicit execution and authorization boundaries.
- `change-verdict pending` returns reviewer evidence only. Its result is
  informational and is not merge-gate clearance
  ([ADR-0026](adr/0026-remove-review-gate.md)).
- `harness-setup`, `opsx-apply-resume`, and `ui-ux-verify` have Host-specific
  adapters. Their Codex publication requires consumer evidence; missing tools
  or configuration produce an explicit unavailable or blocked result.

Required runners and references are package resources. A consumer does not
need an ambient dhpk checkout for a supported portable workflow. A missing
optional provider is reported rather than treated as a successful invocation.
