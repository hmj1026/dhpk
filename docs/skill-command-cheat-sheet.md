# dhpk Skill and Slash Command Cheat Sheet

> **Languages**: **English** · [繁體中文](./skill-command-cheat-sheet.zh-TW.md)
>
> Installation and support status: [platform installation SSOT](./platform-installation.md)

Use this page to choose an entry point. The inventory and generated Codex
usage catalog remain authoritative for availability and argument grammar.

## Start with these entry points

The `common` collection in `manifests/install-profiles.json` is the sole main
installation default. These four skills are common entry points, not a complete
list of the selected collection:

| Capability | Use it when | Output / stopping boundary |
|---|---|---|
| `flow-guide` | You need help, routing, policy, the next step, or closeout advice | Read-only guidance or one bounded eligible handoff; never implements an explicit-only target |
| `code-trace` | You need to explore code, inspect history, or select a navigation tool | Evidence-backed trace or an explicit blocker; does not apply a fix |
| `failure-diagnose` | You have a failure, regression, or flaky test with an unknown cause | A confirmed cause backed by a Reproduction Check, or `BLOCKED`; does not apply a fix |
| `flow-drive` | You have one bounded task to complete | Current-Host implementation, dispatched by task kind to the roles named in its `SKILL.md` when the Host has a sub-agent tool, and observed verification; `--help` is read-only |
| `change-verdict` | You need a read-only verdict on code, PRs, security, tests, docs, or risk | Findings plus `READY`, `BLOCKED`, or `INCONCLUSIVE`; never edits the reviewed scope |

Host support, selected collection membership, and supported skill selection are
documented in the [platform installation SSOT](./platform-installation.md).

## Host syntax and availability

| Host | First check | Boundary |
|---|---|---|
| Claude Code | `/dhpk:flow-guide help` | Recommended clean install: `bash scripts/install.sh`; start a new session after installation |
| Codex CLI | `$flow-guide help` | The generated catalog lists the installed Codex surface, including the common `change-verdict` entry |
| Cursor | Reload the selected Agent Plugin or project-local projection, then verify discovery | Structure or installation is not runtime proof; record unavailable client evidence as `NOT_RUN`, `BLOCKED`, or `UNAVAILABLE` |
| AGY | `agy agents` after receipt-owned installation | Native load evidence is separate from runtime execution; no direct skill syntax is claimed without a passing client probe |

## Find and add optional capabilities

- Codex: `$flow-guide help` lists installed Codex-invokable skills. A
  project-local projection can preview an additive skill with
  `install-codex-skills.sh --plan --json --skill <stable-id>` and apply it with
  the same `--skill` plus the appropriate install/update action.
- Claude: use `/dhpk:flow-guide help` to discover available entries. Current
  installation and selection routes are in the [platform installation SSOT](./platform-installation.md).
- Cursor and AGY: use the inventory-selected package for that surface. Dynamic
  per-skill writes are not documented unless the surface adapter implements
  them.

## Common workflow entries

```text
$flow-guide route <task>
$flow-guide route --go <task>
$failure-diagnose <failure>
$flow-drive "Fix the receipt total and verify it against the receipt lines."
$flow-drive --help
$change-verdict pending
$diff-review <fixed-point> [spec locator]
$lesson-learn [--since=<YYYY-MM-DD> --until=<YYYY-MM-DD> [--project=<dir>]] | [--session=<id|current>] [--write]
```

`diff-review` gives read-only Standards and Spec findings for changes since a
commit, branch, or merge-base; `change-verdict code` wraps it. `lesson-learn`
is explicit-only: it runs an evidence-based retrospective over agent session
logs (date window or single/current session) and repo guardrails, proposing
ranked Enforcement Ladder improvements without applying fixes.

Proposal authoring belongs to the external `$openspec-propose` owner. Git,
release, setup, review, and maintenance skill entries are listed in
[`docs/commands-index.md`](commands-index.md).

## Retired names and rollback

The current release does not publish invocation aliases for retired skills,
agents, or commands. A dhpk-owned seam may return a retirement or rename
diagnostic; direct Host invocation may return its own unknown-skill response.
Use the [migration guide](./skill-platform-migration.md) for successor mappings
and receipt-bound rollback. Do not recreate an old alias in the current
package.

## Installation selection and evidence

The `common` collection is the sole main installation default. Former
`minimal`, `full`, and `compat-v1` selections are historical receipt metadata,
not publication choices. Consult the [platform installation SSOT](./platform-installation.md)
for current route and receipt evidence. Structural/package evidence is not
runtime `PASS`; report unavailable probes as `NOT_RUN`, `BLOCKED`, or
`UNAVAILABLE`.
