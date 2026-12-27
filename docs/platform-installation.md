# Platform installation

> **Languages**: **English** · [繁體中文](./platform-installation.zh-TW.md)

## Scope and runtime evidence (#848/#854)

Installation acceptance covers the selected format, resources, configuration,
ownership and lifecycle checks. Native runtime evidence is required only for a
selected integration change, activation defect, or explicit native request.
An unavailable or failing required check remains non-passing. Skills-only
installation does not imply blanket Host runtime proof.

This is the installation and support-status SSOT for dhpk distribution
surfaces. A package or manifest is structural evidence only; a client is
callable only after the named consumer probe discovers the projected content.

<a id="surface-matrix"></a>

## Surface matrix

> Commands below use the short `dhpk-install ...` form. A marketplace-only
> install does not put it on `PATH`; see
> [`dhpk-install` on `PATH` after a marketplace install](#dhpk-install-on-path).

| Surface | Install | Update / remove | Verify | Support boundary |
|---|---|---|---|---|
| Claude Code Full Plugin (Repository Marketplace) | `/plugin marketplace add hmj1026/dhpk`, then `/plugin install dhpk@dhpk` (from a checkout: `bash scripts/install.sh`) | In-session: `/plugin marketplace update dhpk`, then `/reload-plugins`. Terminal route (requires the `claude` binary): `claude plugin marketplace update dhpk`, then `claude plugin update dhpk@dhpk`, then restart Claude Code; `/reload-plugins` applies to the in-session route. Remove with `/plugin uninstall dhpk@dhpk` | Fresh-session `/dhpk:flow-guide help`; `dhpk-install claude status --strict` | Structural checks can pass; consumer discovery stays `NOT_RUN` until observed |
| Claude Code stack modules | `/plugin install dhpk-stacks@dhpk` (requires Full Plugin `dhpk`) | In-session: same as above. Terminal route: after the commands above, also `claude plugin update dhpk-stacks@dhpk`. Remove it before `dhpk`: `/plugin uninstall dhpk-stacks@dhpk`. `modules` lives in this plugin's settings | Fresh-session `/dhpk:harness-setup --show` | Stack skills and modules only; no module is active until `modules` selects it |
| Claude Code Directory Plugin (`dhpk-lite`, instruction-only) | Not listed in the official Claude Plugin Directory (`NOT_PUBLISHED`); install the Full Plugin with `/plugin marketplace add hmj1026/dhpk` then `/plugin install dhpk@dhpk` (package source: `dist/claude-directory/package`); mutually exclusive with Full Plugin `dhpk` | Disable/uninstall `dhpk-lite` via `/plugin uninstall dhpk-lite` before installing `dhpk@dhpk` | Fresh-session `/dhpk-lite:flow-drive` | Instruction-only (`/dhpk-lite:<skill>`); ships every catalog skill in the package (6 via Manual Procedures in `mode: manual`) and its agents; omits hooks, scripts, `userConfig`, `agents/INDEX.md`, and external CLI agents |
| Codex Public Plugin (native) | From a checkout: `codex plugin marketplace add <checkout>`, then `codex plugin add dhpk@dhpk`, then `$dhpk-setup` in a session for the subagents | [Update and remove](#native-codex) | `node scripts/maintainer/native-route-probe.js --host codex` | **Supported native route** for Codex when recorded `PASS`; do not activate it beside a leftover project sync |
| Cursor local package (Portable Core, not verified) | Cursor desktop app only, from a checkout or release source: `cp -R dist/plugin ~/.cursor/plugins/local/dhpk` (the target must not exist) | [Update and remove](#native-cursor) | None: no probe | No supported native route for Cursor in this release; not verified by a release gate |
| AGY `agy plugin install` (Portable Core) | From a checkout or release source: `agy plugin install dist/plugin` | [Update and remove](#native-agy) | `node scripts/maintainer/native-route-probe.js --host agy` | **Supported native route** for AGY when recorded `PASS`; do not combine it with a retired receipt-owned AGY install |
| Codex project-local sync | Removed | No command in this release; see [the last release with the uninstall](#last-release-with-uninstall) | `dhpk-install codex-native status --project-root <dir>` | Removed (ADR-0045); use [the native route](#native-codex) |
| OpenAI Public Plugin Directory (Codex and ChatGPT Work) | Search for DHPK in the product's Plugins Directory after the public listing appears | Use that product's plugin manager | Approved public listing and a fresh-session workflow probe per Host | Candidate only; currently `NOT_PUBLISHED`; local/repository marketplaces are development sources |
| Standard Agent Plugin | Retired: no new local install or update; see [the last release with the archives](#last-release-with-archives) | [Remove a local directory by hand](#cursor-local-package-upgrade) | `dhpk-install agent-plugin status` | Retired by ADR-0045; use the native route of [AGY](#native-agy). Cursor has none: see [the unverified local package](#native-cursor) |
| Cursor standard Agent Plugin (`dhpk-agent`) | Retired: no new local install or update | [Remove the directory by hand](#cursor-local-package-upgrade) | `dhpk-install agent-plugin status` | Retired by ADR-0045; no supported native route: see [the unverified local package](#native-cursor) |
| Cursor Plugin (`dhpk-cursor`) | Retired: no new local install or update | [Remove the directory by hand](#cursor-local-package-upgrade) | `dhpk-install cursor status` | Retired by ADR-0045; no supported native route: see [the unverified local package](#native-cursor) |
| Cursor project-local sync | Removed | No command in this release; see [the last release with the uninstall](#last-release-with-uninstall) | `dhpk-install cursor status --project-root <dir>` | Removed (ADR-0045); no supported native route: see [the unverified local package](#native-cursor) |
| AGY native plugin | Removed: the custom receipt-owned installer | Back up the directory and move it away, or see [the last release with the uninstall](#last-release-with-uninstall) | `dhpk-install agy-plugin status` | Removed (ADR-0045); use [the native route](#native-agy) |

<a id="cross-host-installation-matrix"></a>

## Cross-Host installation and verification matrix

Use this matrix as the single linkable entry index for Host entrypoints, explicit installer data-source selection, migration/recovery boundaries, and verification commands.

| Host / surface | Canonical entrypoint(s) | Data-source selector (ADR-0038) | Migration & ownership notes | Verification commands |
|---|---|---|---|---|
| Claude Code (`claude`) | `/plugin install dhpk@dhpk`, `/plugin install dhpk-stacks@dhpk`, `bash scripts/install.sh`, `scripts/setup/install-assets.sh` (or Skill-local `skills/harness-setup/scripts/install-assets.sh`) | Owning plugin/package root (`dhpk_plugin_root` / `package-root.js`); `install-assets.sh` uses `--source <dir>` / `--source-artifact <dir>` | Never enable `dhpk@dhpk` and `dhpk-lite` together; project assets use standalone Asset Receipt `.claude/dhpk/.dhpk-asset-receipt.json` (`dhpk.asset-receipt.v1`) | `dhpk-install claude status --project-root <dir> --strict --json`, `node scripts/ci/check-duplicate-discovery.js --host claude --project-root <dir>`, `claude plugin validate /path/to/dhpk --strict` |
| Claude Code Directory (`dhpk-lite`) | `NOT_PUBLISHED` in the official Claude Plugin Directory; install the Full Plugin (`/plugin marketplace add hmj1026/dhpk`, then `/plugin install dhpk@dhpk`) instead (package source: `dist/claude-directory/package`) | Self-contained reduced package (`mode: manual` for script-backed skills) | Uninstall `dhpk-lite` before installing `dhpk@dhpk` | `npm run validate:directory-plugin`, fresh-session `/dhpk-lite:flow-drive` |
| Codex Public Plugin (`codex-native`) | `codex plugin marketplace add <checkout>` + `codex plugin add dhpk@dhpk` + `$dhpk-setup` | Committed Portable Core `dist/plugin/` | **Supported native route** for Codex ([steps](#native-codex)); mutually exclusive with a leftover project sync | `node scripts/maintainer/native-route-probe.js --host codex`, `dhpk-install codex-native status --strict` |
| Cursor local package | `cp -R dist/plugin ~/.cursor/plugins/local/dhpk` (desktop app only) | Committed Portable Core `dist/plugin/` | No supported native route for Cursor; not verified by a release gate ([steps](#native-cursor)) | None; check in the desktop app by hand |
| AGY `agy plugin install` | `agy plugin install dist/plugin` | Committed Portable Core `dist/plugin/` | **Supported native route** for AGY ([steps](#native-agy)) | `node scripts/maintainer/native-route-probe.js --host agy` |
| Leftover project sync (Codex, Cursor) | None; [the last release with the uninstall](#last-release-with-uninstall) removes it | None | Removed (ADR-0045); status reports a leftover receipt as `RETIRED_ROUTE` | `dhpk-install codex-native status --project-root <dir> --strict`, `dhpk-install cursor status --project-root <dir> --strict` |
| Cursor / Standard Agent Plugin (`agent-plugin`, retired local packages) | `dhpk-install agent-plugin status`, then remove `~/.cursor/plugins/local/dhpk-{agent,cursor}` by hand | None; [no release builds the archives](#last-release-with-archives) | Retired (ADR-0045); only status and removal remain. Cursor UI marketplace hash cache (`~/.cursor/plugins/cache/dhpk/`) is not SSOT (`CACHE_DRIFT`, a notice) | `dhpk-install agent-plugin status --strict` |
| AGY custom install (`agy-plugin`, installer removed) | `dhpk-install agy-plugin status` | Canonical target `~/.gemini/config/plugins/dhpk/`; legacy `$HOME/.gemini/antigravity-cli/plugins/dhpk/` | Removed (ADR-0045); status reports the install. `FOREIGN_CHECKOUT` and `AMBIGUOUS_TARGETS` fail closed | `dhpk-install agy-plugin status --strict` |
| Grok Build (`grok`, status only) | `grok plugin marketplace add hmj1026/dhpk` + `grok plugin install dhpk --trust`; `dhpk-install grok status`; [Grok Build](#grok-build) | None: status reads the path that Grok Build reports | **Supported native route** for Grok Build ([steps](#native-grok)). `dhpk-install` installs, updates and removes nothing for Grok Build. A copy that Grok Build installed is its own; any other copy belongs to Claude Code | `dhpk-install grok status --project-root <dir> --strict --json`, `grok inspect` |
| Cross-Host diagnostics | `dhpk-install status --all`, `node scripts/ci/check-duplicate-discovery.js`, `node scripts/release/release-rehearsal.js` | Owning checkout/package root (`scripts/lib/package-root.js`); Install History uses `DHPK_INSTALL_HISTORY_FILE` / `XDG_STATE_HOME` | Never pass bare `codex` to `dhpk-install` (exit 64); use `codex-native` | `dhpk-install status --all --project-root <dir> --strict --json`, `node scripts/ci/check-duplicate-discovery.js --project-root <dir>` |

<a id="dhpk-installer-root-contract"></a>

### Data-source selection contract (`DHPK_INSTALLER_ROOT`, ADR-0038)

Per [ADR-0038](adr/0038-resolve-runtime-resources-from-the-owning-package.md), runtime executable code and installer payload data have a strict boundary:

- **Executable code root**: Bash scripts (`dhpk_plugin_root` / `$HERE`) and Node.js modules (`scripts/lib/package-root.js` `resolveOwningPackageRoot`) always resolve executable code from their own physical owning package. They **never** read or inject `CLAUDE_PLUGIN_ROOT` to select runtime scripts or installer logic.
- **Removed installer selector (`DHPK_INSTALLER_ROOT`)**: the Codex and Cursor project sync installers read this variable. They are removed. The native routes do not use it.
- **Checkout validator variable (`DHPK_ROOT`)**: When running repository validators or tests outside a consumer project (`scripts/ci/...`, `tests/...`), `DHPK_ROOT=/absolute/path/to/dhpk` is only a shell variable in maintainer commands.

Codex users who need only Flow Drive can install the complete pinned canonical
skill into the current project. Follow the [standalone Flow Drive guide](./flow-drive-standalone.md)
for installation, explicit update and removal, and the managed-install switch.

## Prerequisites and version assumptions

The route sections below use the corresponding row. This repository records
package and schema versions. The Codex CLI minimum is 0.159.0, derived from the
`gpt-6.1-terra` model requirement and not run on 0.159.0 itself (dhpk was
probed on 0.166.0 on 2026-11-01); other consumer-client minimums are not
verified. Release evidence must record the actual client version and probe
result; do not infer a runtime `PASS` from a package check.

| Route | Client/version assumption | OS and shell assumption | Required tooling | Evidence gate |
|---|---|---|---|---|
| Claude Code | Marketplace/plugin support; minimum version not established | Client-supported OS and POSIX shell | `bash`, `python3`, Claude Code | Run the marketplace install or the installer and observe the selected package in a fresh session |
| Codex Public Plugin (native) | Codex CLI with marketplace/plugin commands; run `codex --version`; minimum Codex CLI 0.159.0 (roles use `gpt-6.1-terra`, which requires 0.159.0+; probed on 0.166.0, 2026-11-01) | Linux, macOS, or WSL shell for the documented route; no leftover project sync in the same project | `codex`, marketplace access, `git` | Execute the marketplace route and record CLI output; absent CLI/route is `UNAVAILABLE` or `BLOCKED` |
| OpenAI Public Plugin Directory | Codex or ChatGPT Work with the public plugin manager; minimum client version not established | Product-supported client or web surface | Published DHPK listing and account access | `NOT_PUBLISHED` until the approved listing is visible; record client version and fresh-session discovery separately |
| Standard Agent Plugin | Agent Plugins 1.0.0 schema consumer; minimum client version not established | Client-supported OS; package validation is performed from a POSIX shell | A verified Agent Plugin loader; Node.js for structural validation | Run both package commands, then record client discovery evidence |
| Cursor standard Agent Plugin | Cursor desktop/plugin loader that accepts the portable package; record Cursor version; minimum version not established | A Cursor-supported desktop OS; local path is `~/.cursor/plugins/local/` | Cursor Customize → Plugins or its local loader; Node.js for validation only | Observe discovered skills/MCP after reload; no loader is `UNAVAILABLE` or `BLOCKED` |
| Cursor Plugin (local package, not verified) | Cursor plugin loader supporting `.cursor-plugin/plugin.json`; record Cursor version; minimum version not established | A Cursor-supported desktop OS; local path is `~/.cursor/plugins/local/` | Cursor reload/UI, local filesystem, and secret-free variable configuration; compare shared IDs with Agent provenance | Observe each selected native component and hook behavior after reload; an explicit matrix overlay is the only reason for a Cursor `skills/` directory |
| AGY native plugin | `agy` version and supported AGY model/tool enum are not pinned; record `agy --version` when available; AGY 1.5.32 has been observed loading the canonical path `~/.gemini/config/plugins/dhpk/`, and AGY 1.4.12 loaded the legacy path `~/.gemini/antigravity-cli/plugins/dhpk/` | Linux, macOS, or WSL POSIX shell; install root is user-scoped | Node.js, `git`, generated package, and optional `agy` CLI | Run structural validation first; `agy plugins list` is import-only and isolated `agy agents` is native load; runtime remains `NOT_RUN` without an applicable explicitly requested native probe |

The Claude Bash gate requires `python3`; if it is unavailable, the gate blocks with
exit 2. See [credential read protection](./hook-extension.md#credential-read-protection)
for its scope and controlled extraction.

## Status vocabulary

- `PASS`: applicable evidence was executed and verified.
- `FAIL`: an applicable check failed.
- `NOT_RUN`: planned evidence was not executed.
- `NOT_CONFIGURED`: the surface was not selected and no marker is present.
- `SKIP_INCOMPATIBLE`: a named capability has no supported representation and
  its fallback is recorded.
- `BLOCKED`: explicitly requested, but a prerequisite or route is absent.
- `UNAVAILABLE`: the required client/tooling is not installed or exposed.

Never turn a static manifest, marketplace entry, generated file, or enabled
flag into a runtime `PASS`.

## DHPK Change Verdict discovery and invocation

The DHPK review capability keeps the stable public name `change-verdict` and
capability ID `dhpk.skill.change-verdict`. Hosts that support a display label
may show it as **DHPK Change Verdict**; the label is not a second skill or an
alias.

| Host route | Discovery and selection | Public invocation |
|---|---|---|
| Claude Code | After install/update, start a fresh session and select the DHPK plugin skill shown as `DHPK Change Verdict` | `/dhpk:change-verdict --mode code` |
| Codex Public Plugin | After the approved public listing is available, select the discovered `DHPK Change Verdict` row in a fresh session; this route is currently `NOT_PUBLISHED` | `$change-verdict --mode=code` |

Record discovery and invocation separately. A package or selected
row is discovery evidence only; an unexecuted invocation remains `NOT_RUN`, and
an absent Host capability is `UNAVAILABLE`.

## Claude Code installation paths

DHPK offers two Claude Code distributions. Install **one** of them (never enable both `dhpk` and `dhpk-lite` simultaneously because their skills and agents overlap):

1. **Full Plugin (`dhpk`, Repository Marketplace — recommended for local development):** includes runtime hooks, guardrails, helper scripts, `userConfig`, stack modules (`dhpk-stacks`), and `/dhpk:<skill>` commands.
2. **Directory Plugin (`dhpk-lite`, instruction-only; currently `NOT_PUBLISHED` and not installable from the official Claude Plugin Directory, so install the Full Plugin with `/plugin marketplace add hmj1026/dhpk` then `/plugin install dhpk@dhpk` if you cannot find the listing):** ships every catalog skill and the agents that need no external CLI, omitting hooks, scripts, `manifests/`, `userConfig`, `agents/INDEX.md`, and the 3 external-CLI agents (`codex-worker`, `codex-reasoner`, `agy-worker`). The 6 script-backed skills (`flow-guide`, `git-smart-commit`, `harness-setup`, `precommit`, `release-creator`, `opsx-apply-resume`) run via their `references/manual-procedure.md` workflows (`mode: manual`), and `skill-next-map.json` lives at the package root for pure-instruction routing under `/dhpk-lite:<skill>`. To upgrade from `dhpk-lite` to the Full Plugin, run `/plugin uninstall dhpk-lite` first, then follow the marketplace instructions below.

## Claude Code marketplace installation (recommended)

Install from the marketplace inside Claude Code:

```text
/plugin marketplace add hmj1026/dhpk
/plugin install dhpk@dhpk
```

Stack modules and the stack skills (`swift`, `php`, `laravel`, `yii1`,
`js-static-checks`, `python`, `react`, `nextjs`) ship in a second plugin that
requires `dhpk`. Install it only when the project uses a stack, then select
modules in its `modules` setting:

```text
/plugin install dhpk-stacks@dhpk
```

The plugins ship skills and agents with no `commands/` directory: call a skill
as `/dhpk:<skill-name>`, for example `/dhpk:repo-verify` or `/dhpk:harness-setup`.
The BREAKING changelog entries map each removed command name to its skill.

To pin a release, add the marketplace at its tag, for example
`claude plugin marketplace add hmj1026/dhpk@vX.Y.Z`. A pinned marketplace gets no
update until you remove it and add it again.

From the root of a checkout, add the checkout as the marketplace once, then preview
and run the installer:

```bash
claude plugin marketplace add "$PWD"
bash scripts/install.sh --dry-run
bash scripts/install.sh
```

The installer, the launchers in `bin/`, the Node commands that they start, the
scripts that this guide or a dhpk report tells you to run for a project, and the
asset installers do not use a `PATH` entry that is relative or inside the
project. Each removes these entries once, when it starts, and everything that it
starts inherits the result. The projects are those of the working directory and
of each directory that `--project-root` or `--workspace` names (for the asset
installers, `--target`). The project of a directory is the outermost directory
with a `.git` entry at or above it, where a `.git` in or above the home
directory is ignored, or else the directory itself. A home directory, a directory
above it, and `/` are no project here, so the entries below the home directory
stay usable. The lookup of a Host CLI (`claude`, `codex`, `grok`, `agy`) is
stricter: a directory that `--project-root` or `--workspace` names also counts
when it is the home directory or above it. A `claude` found only in the project stops the installer.

A named directory counts twice: by the directory it leads to, and by the
repository around the path as you wrote it, which a link of that path can leave.
For a `--target` that does not exist yet, the nearest existing directory counts.

Because of this rule, `dhpk run -- <cmd>` gives its sandbox no `PATH` entry of a
repository around the workspace.

Limits. A name that was resolved before dhpk could filter `PATH`, or a tool of
the project that you ask for, is not covered:

- The launchers and scripts start through `bash` from `PATH`
  (`#!/usr/bin/env bash`), and so does a `node` that you type.
- A Host or an agent starts hooks, the status line (`statusline.sh`) and Skill
  helper scripts, among them `version-diff.sh`, `run-skill.sh`,
  `resolve-feature.sh` and `git-hooks/install.sh`. They use the `PATH` of its
  shell.
- `dhpk check <module>` uses your `PATH` from the moment it loads the module
  check, and the command of `verify-handoff` after `--` uses it too.
- A link that you made in a `PATH` directory outside the project, pointing to a
  file of the project, is refused only by the lookups of the Host CLIs and of
  `node`. The content of that file changes with the project.
- The maintainer scripts of a dhpk checkout treat only that checkout as theirs.

For scripted or CI use, the installer also accepts non-interactive flags
(the `claude` CLI is required):

```bash
bash scripts/install.sh --dry-run --non-interactive
bash scripts/install.sh --non-interactive --yes
```

`--non-interactive` skips every prompt and cannot install without `--yes`;
`--hook-profile minimal|standard|strict` selects the hook profile (default
`standard`).

`dhpk@dhpk` publishes the shared catalog's `common` entries and required Host runtime/reference content. Start a fresh Claude session and run `/dhpk:flow-guide help`; runtime evidence remains `NOT_RUN` until observed. The installer does not create a separate common variant.

### Migrate a marketplace that points at `generated/`

A local marketplace added from an earlier checkout may still point at
`generated/claude-marketplace/package`. The committed directory is now `dist/`.
Refresh the marketplace, then reload or reinstall:

```text
/plugin marketplace update dhpk
/reload-plugins
```

If the plugin still loads from the old path, reinstall it:

```text
/plugin uninstall dhpk@dhpk
/plugin install dhpk@dhpk
```

If the marketplace was added from a local path whose checkout predates the
rename, run `/plugin marketplace remove dhpk` and add it again.

Maintainers may generate one optional capability for development inspection:

```bash
node scripts/ci/gen-claude-profile-bundles.js --standalone <stable-id> --out /tmp/dhpk-standalone
```

Generic `dhpk-install` writes remain `BLOCKED` / `NOT_IMPLEMENTED`; use the
host-specific adapters below. Roll back to the package identity in the previous
receipt or a version-pinned compatibility package. Rollback restores no alias.

<a id="claude-asset-installer"></a>

### Claude project asset installer and standalone Asset Receipt

For copying selected Claude project assets (`hooks`, `rules`, `scripts`, or
`all`) into `<project>/.claude/dhpk`, use `scripts/setup/install-assets.sh` (or
the Skill-local wrapper `skills/harness-setup/scripts/install-assets.sh` via
`/dhpk:harness-setup --source-artifact <dir> --install <group>`):

```bash
bash scripts/setup/install-assets.sh \
  --source /path/to/dhpk \
  --target /path/to/project/.claude/dhpk \
  --install all --plan --json
```

`TARGET/.dhpk-asset-receipt.json` (`schema: dhpk.asset-receipt.v1`) is the
standalone **Asset Receipt** (independent of the multi-Host Projection Journal).
Each destination is classified as:

- `updatable`: absent, or unchanged since the Asset Receipt recorded its SHA-256
  digest (auto-updated without `--force`).
- `unchanged`: byte-identical to the new source (skipped, and adopted into the
  receipt even if another conflict stops the run).
- `user-modified`: receipt-owned, but edited since the receipt recorded it.
- `unmanaged-existing`: not in the Asset Receipt and differs from the source.

`--plan --json` emits `schema: dhpk.asset-plan.v1` (`verdict: READY | CONFLICT | BLOCKED`)
without writing. `user-modified` and `unmanaged-existing` conflicts stop with
exit `3` unless `--force` is supplied, in which case differing files are first
saved under `TARGET/.dhpk-asset-backups/<UTC timestamp>/` before overwrite.
Symlinks in any path component fail closed (exit `4`) even with `--force`;
unowned legacy runners (`precommit-runner.js`, `verify-runner.js`,
`harness-audit.js` under `TARGET/scripts/`) stop with exit `3`
(`LEGACY_RUNNER_CONFLICT`) and are never overwritten by `--force`. Missing
`python3` descriptor capabilities exit `2` before mutation (plain-text
`--dry-run` remains available without `python3`). Default `--install rules` /
`--install all` writes `<parent-of-TARGET>/rules/dhpk-overrides.md` instead of
copying upstream policy (`--vendor` restores the discouraged verbatim copy).

## Native install routes for Codex, AGY and Grok Build

Use these routes first ([ADR-0045](adr/0045-one-portable-core-with-per-host-extensions.md)).
Cursor has no supported native route; its section below describes an unverified
local package. The Codex and AGY routes install the committed `dist/plugin/` of a checkout or of a release
source archive. Run their commands from that root. The
[Grok Build route](#grok-build) adds this repository as a marketplace. These routes,
with the Claude Code marketplace, are the only
supported install routes. The project sync and the custom AGY installer are removed
(ADR-0045). A leftover install of one of them can list one name twice; see
[the last release with the uninstall](#last-release-with-uninstall).

A route is supported only while its record in
`manifests/native-route-evidence.json` is `PASS`.
`node scripts/maintainer/native-route-probe.js --host <codex|agy|grok> --write`
repeats the check in a disposable home, with a logged-in client for Codex and AGY
and with no login for Grok Build, and records the
client version, package version, checks and result. It does not run in CI.
`UNAVAILABLE` or `NOT_RUN` leaves an earlier `PASS` in place.

<a id="native-codex"></a>

### Codex native plugin

This is the **Supported native route** for Codex. Minimum Codex CLI: 0.159.0.

```bash
codex plugin marketplace add hmj1026/dhpk
codex plugin add dhpk@dhpk
```

From a checkout, `codex plugin marketplace add <checkout>` adds the local copy
instead. Then start a session and run `$dhpk-setup`. It shows its plan and writes
the dhpk subagents only after your approval. Start a new session afterwards.

Update, then run `$dhpk-setup` again. For a local checkout, run `git pull` in it
instead of the first command, which accepts only a Git marketplace:

```bash
codex plugin marketplace upgrade dhpk
codex plugin remove dhpk@dhpk
codex plugin add dhpk@dhpk
```

Remove: run `$dhpk-setup uninstall` in a session first, then:

```bash
codex plugin remove dhpk@dhpk
codex plugin marketplace remove dhpk
```

The probe runs the two install commands with the checkout form. It runs the script of
`dhpk-setup` directly, not the skill. Not run by the probe: the update and
remove commands. If `codex` or the marketplace route is missing, record
`UNAVAILABLE` or `BLOCKED`. The Codex manifest is never counted as proof of
Agent Plugins conformance.

<a id="native-cursor"></a>

### Cursor local package (not verified)

This release has no supported native route for Cursor. The commands below are
not verified by a release gate and are for the Cursor desktop app only: the
Cursor CLI is retired, and `cursor-agent` on `PATH` is now the Grok Build CLI.
The target must not exist:

```bash
mkdir -p ~/.cursor/plugins/local
cp -R dist/plugin ~/.cursor/plugins/local/dhpk
```

Reload Cursor. Update or remove:

```bash
rm -rf ~/.cursor/plugins/local/dhpk
cp -R dist/plugin ~/.cursor/plugins/local/dhpk   # update only
```

The install, update and remove commands ran on 2026-12-24 as printed, from a
checkout with a temporary `HOME`.

By hand on 2026-12-25, the desktop app 3.36.4 on Windows (it now names itself
Grok Build) loaded a probe copy of the package from
`.cursor/plugins/local/dhpk-portable-probe`. The `dhpk` directory of the
commands above was not checked in the app. The counts recorded in
[#2549](https://github.com/hmj1026/dhpk/issues/2549) are 21 skills, 30
subagents and 5 rules. No subagent ran in that check. The Windows app reads
`.cursor/plugins/local/` in the Windows home, not in the home of a WSL
distribution.

<a id="native-agy"></a>

### AGY native install

This is the **Supported native route** for AGY. `agy plugin install` replaces an
existing `~/.gemini/config/plugins/dhpk/` without a question. To get a checkout, run
`git clone https://github.com/hmj1026/dhpk` and work in its root. If a custom AGY
install or your own files are there, back up the directory and move it away first:

```bash
agy plugin install dist/plugin
```

Update. First get the new version: run `git pull` in the checkout, or extract the
new source archive. The commands install the version of the checkout:

```bash
agy plugin uninstall dhpk
agy plugin install dist/plugin
```

Remove:

```bash
agy plugin uninstall dhpk
```

The probe runs the install command
with the absolute path of `dist/plugin`. Not run by the probe: the update and
remove commands. AGY does not list explicit-only skills to the model.

<a id="grok-build"></a>
<a id="native-grok"></a>

### Grok Build

This is the **Supported native route** for Grok Build:

```bash
grok plugin marketplace add hmj1026/dhpk
grok plugin install dhpk --trust
```

If Claude Code already has the `dhpk` marketplace, the first command ends with
`Marketplace source already configured`. Then run only the second command.

For the stack modules, also run `grok plugin install dhpk-stacks --trust`. The
subagents need a release after 0.107.0: the published 0.107.0 has no
`.grok-plugin` manifest and registers no dhpk agent. From a checkout,
`grok plugin marketplace add <checkout>` adds the local copy instead. The
marketplace then has the name of that directory, so remove it by that name.

Update (for the stack modules, also `grok plugin update dhpk-stacks`):

```bash
grok plugin update dhpk
```

Remove (for the stack modules, also `grok plugin uninstall dhpk-stacks`):

```bash
grok plugin uninstall dhpk
```

Run `grok plugin marketplace remove dhpk` only on a machine where Claude Code does
not use the `dhpk` marketplace. The command also deletes that marketplace from the
settings of Claude Code, and the dhpk plugin of Claude Code then fails to load with
`Marketplace dhpk not found`. To repair it, run
`claude plugin marketplace add hmj1026/dhpk`.

The probe runs the two install commands with the checkout form and compares
`grok inspect --json` with the package. It starts no session and sends no prompt.
Not run by the probe: the update and remove commands. Outside of the probe, a
real session dispatched `dhpk:doc-reviewer` from a marketplace install of the
develop package on 2026-12-25 and got the right answer.

Grok Build also finds the dhpk plugin that Claude Code installed; when both
copies exist, the Grok Build copy is used. Check what Grok Build loaded:

```bash
grok inspect
```

The list shows `dhpk`, and `dhpk-stacks` when that plugin is installed, with
their skills, hooks and agents.

`dhpk-install grok status` (also part of `status --all`) reports what Grok Build
says it loaded. It runs `grok --version`, `grok inspect --json` and, when `dhpk`
is listed, `grok plugin list --json` in the project root, and reads the manifests
at the path that Grok Build reports. dhpk writes nothing, but the Grok Build
client writes its own log and cache when it is asked (in an empty home, also its
documentation). It starts no session and needs no login.

The version comes from `.grok-plugin/plugin.json` of the package. A package
without that file, such as 0.107.0, gives it in `.claude-plugin/plugin.json`.

| State or code | Meaning |
| --- | --- |
| `CURRENT` | The listed `dhpk` plugin is enabled and trusted, has the source version and registered every agent |
| `ABSENT` | Grok Build lists no plugin named `dhpk` |
| `UNAVAILABLE` (`GROK_UNAVAILABLE`) | No `grok`, another product, a time-out, a failed command, an answer that cannot be read, or `--offline`. The reason is printed. It does not change the exit code of `--strict` |
| `PLUGIN_DISABLED`, `PLUGIN_UNTRUSTED` (drift) | Grok Build has the plugin disabled, or does not trust it |
| `VERSION_DRIFT` (drift) | The manifest at the reported path has another version than the source |
| `AGENTS_MISSING` (drift) | Grok Build registered fewer `dhpk:` agents than the Claude manifest of the package lists |

The next step of a drift depends on `grok plugin list --json`. When it lists
`dhpk`, run `grok plugin update dhpk`. When it does not, the copy belongs to
Claude Code: run `dhpk-install claude status`. `dhpk-install` has no other action
for `grok`, and `update --all` only prints this step. When `update --all` updated
the Claude Code copy that Grok Build loads and no finding remains, the row is
`CURRENT` and no step is printed.

For a copy that Grok Build installed, two findings have another step:

- `PLUGIN_DISABLED`: run `grok plugin enable dhpk`.
- `PLUGIN_UNTRUSTED`: `grok plugin` has no trust command. Check the plugin in the
  `/plugins` interface of Grok Build. The user guide of the client grants trust by
  installing the plugin again with `--trust`.

When `grok plugin list --json` fails, the state stays as `inspect` shows it, the
next step is that command, and its summary names the failure.

<a id="verified-upgrade-origins"></a>

## Verified upgrade origins

An upgrade was run from **0.104.1** and from 0.107.0 to 0.108.2 on 2026-12-26, in
disposable homes. The one from 0.104.1 included the removal of the retired
project syncs and of the custom AGY install. An upgrade from an older release is
not verified.

<a id="last-release-with-uninstall"></a>

## Last release with the uninstall

The last release that can uninstall a project sync or a custom AGY install is
**0.105.0**. This release cannot. It has no project sync, no shell installer, no
custom AGY installer, no `dhpk-install --recover` and no uninstall for them.

If you still have one of these installs, run the old release from its own
checkout:

<!-- retired-command: commands of the old release, run from its own checkout -->
```bash
git clone --branch v0.105.0 https://github.com/hmj1026/dhpk.git dhpk-last-uninstall
bash dhpk-last-uninstall/bin/dhpk-install --recover --project-root <dir>   # only after an interrupted run
bash dhpk-last-uninstall/bin/dhpk-install codex-sync uninstall --project-root <dir>
bash dhpk-last-uninstall/bin/dhpk-install cursor uninstall --project-root <dir>
node dhpk-last-uninstall/scripts/ci/install-agy-plugin.js uninstall --target <root>
```

Run the clone outside of your project. `<root>` is the plugin directory itself:
`~/.gemini/config/plugins/dhpk`, or `~/.gemini/antigravity-cli/plugins/dhpk` for an old
install. Run only the lines for the installs that you have. Then follow the native steps
of the Host. For a custom AGY install you can instead back up the directory and
move it away. Do one of the two before `agy plugin install`, which replaces the
directory without a question.

`dhpk-install status` reports a leftover receipt `.codex/.dhpk-installed.json` on
`codex-native`, and `.cursor/.dhpk-installed.json` on `cursor`, each as
`RETIRED_ROUTE`. It does not read the content of the receipt. It reports retired
Cursor packages and a custom AGY install as `RETIRED_ROUTE` too.

The uninstalls of the old release can leave the shared projection. If the
receipt `.agents/.dhpk-installed.json` stays after the Host uninstalls, run this
with a checkout of this release:
`node <checkout>/scripts/ci/gen-agents-skills.js --project-root <dir> --uninstall`.
It removes the projection for every Host in the receipt. Links in
`.claude/skills/` which dhpk does not own can be left dangling; remove them by
hand.

`codex-sync` is no surface of `dhpk-install`: its actions and `--recover` end with
exit status 64. `cursor` keeps only `status`; its other actions end with
`RETIRED_ROUTE` and exit status 2.

A project `.codex/config.toml` can keep `[agents.<name>]` tables whose
`config_file` no longer exists. `dhpk-install status` reports them on
`codex-native` as `CODEX_ROLE_FILE_MISSING`. Remove each named table, or restore
the file, and start a new Codex session. dhpk never edits `config.toml`.

<a id="last-release-with-archives"></a>

## Last release with the three archives

The last release with the archives `dhpk-agent-<version>.tar.gz`,
`dhpk-cursor-<version>.tar.gz` and `dhpk-agy-<version>.tar.gz` is **0.105.0**.
Later releases do not build or attach them. The assets of earlier releases do
not change. An installed copy keeps working at its version. It gets no update.
Use the native route of your Host: [Codex](#native-codex) or [AGY](#native-agy).
Cursor has none: see [the unverified local package](#native-cursor).

## Controlled authenticated runner preflight

Issue #237 release evidence starts on a clean checkout of the exact merged
commit. Run the bounded preflight before any consumer probe:

```bash
node scripts/release/consumer-runtime-preflight.js \
  --root /absolute/path/to/dhpk \
  --task-id issue-237-runtime \
  --attempt-id attempt-<unique> --json
```

The command records only task/attempt, source and target commit/tree, clean
worktree state, selected surfaces, tool versions, sandbox/network status, and
allowlisted session file names/counts. It never records token values, OAuth
payloads, cookies, private paths, or arbitrary HOME files. `PASS` means the
runner is ready; it is not consumer-runtime proof. A missing client or
`bwrap` is `UNAVAILABLE`, a missing allowlisted login is `BLOCKED`, and a
foreign/stale identity is `BLOCKED` with `IDENTITY_INVALID` or
`FOREIGN_PREFLIGHT`.

Provision the runner with a disposable workspace and an explicit session
source (`DHPK_AGY_HOST_HOME`). Refresh the session
through the provider's login flow before the run; do not copy a developer HOME
or place credentials in command arguments, logs, or receipts. The release
gate probes only `claude-core` and `codex-native`. A separate AGY
probe keeps the package read-only, uses a disposable HOME, and requires the
controlled bubblewrap namespace. The probe runs with networking disabled
(`--unshare-net`); DNS/proxy failures are reported as `DNS_UNAVAILABLE` or
`TRANSPORT_UNAVAILABLE`, and bounded timeout output remains non-PASS.

The supervised sequence is: preflight the exact tree, deploy that same tree,
verify the rows of the two required surfaces, `claude-core` and `codex-native`,
and retain the receipt. On failure, preserve the receipt, remove only receipt-owned
temporary files, revoke/refresh the session through the provider, and roll
back the deployment before retrying. Never reuse a dirty checkout or promote
preflight `PASS` to `COMPLETE`.

<a id="unified-lifecycle-cli"></a>

## Unified lifecycle CLI

`dhpk-install <surface> <action>` is the common lifecycle entrypoint (with
`dhpk-install status --all`, `dhpk-install update --all`, and `dhpk-install verify` as cross-surface
commands). `<surface> verify` is the plan and distribution check for one surface;
`dhpk-install verify` is the read-only consumer structural acceptance check across all
surfaces (`dhpk.consumer-verify.v1`, with opt-in `--expect-project-surfaces <list>`).
The only surface that the list accepts is `claude`.
`--strict` is accepted for parity with `status`; `verify` fails on findings with or without it.

`dhpk-install verify --upgrade-plan --project-root <dir>` previews upgrade steps from
status and marks actions that must run on the host. Add `--json` to read the
`upgradePlan` field. The `phase` of a step is `user-scope` (`cursor`,
`agy-plugin`), `host-side` (`claude`, `codex-native`, `agent-plugin`, `grok`) or `verify`.
The `project-sync` phase of earlier releases is removed.
If verification fails, the plan cannot be `READY`. A policy violation blocks
steps on that surface. This includes a missing required project installation.
Exempt drift still shows `CHANGES_PENDING` and exits 0.

`dhpk-install update --all [--project-root <dir>] [--dry-run] [--yes] [--json]`
previews changes without `--yes`, just like `--dry-run`. With `--yes`, it updates
installed surfaces in a fixed order, then runs `dhpk-install status --all --strict`.
`npm run setup:update` passes `--yes`. A current surface stays `CURRENT` and is not rewritten. For Claude, it
updates every stale `dhpk` and `dhpk-stacks` installation that applies to the
project root (user, project and local scope). It then checks each installed
version. `--dry-run` changes nothing. In `update --all --dry-run`, rows show the
source checkout version as `newVersion` for `PLANNED` updates and include a
`plannedAction` column (also present as `action` in JSON) describing the
update, host-owned step, or blocked reason. A surface with nothing to change is
`CURRENT`. Pending changes do not make the dry run fail.
Non-dry-run rows keep the `surface`, `oldVersion`, `newVersion`, and
`result` columns. An absent surface is skipped, not
installed. A missing host CLI marks that surface `UNAVAILABLE` and the run
continues. `claude` is not run when its `PATH` entry, a link on the way to it,
or its target is inside the project root, and an empty or relative `PATH` entry
is never used. When `claude` is only inside the project, the Claude row is
`BLOCKED` with `CLAUDE_TEXT_PROBE_FAILED`. When no `claude` can be used for
another reason, the row is `UNAVAILABLE` with `CLI_NOT_FOUND` or
`CLI_NOT_EXECUTABLE`. A Host CLI that is a shim of a version manager (Volta,
mise or asdf) is not run either, because such a shim selects its program from
files in the working directory: the status rows give the reason
`host-cli-version-manager-shim`, and the fix is to put the directory of the real
CLI on `PATH` before the shims. For this rule the project root is
`--project-root` (or the working directory), the repository around it, and the
working directory with the repository around that; the repository is the
outermost directory with a `.git` entry, and the home directory or a directory
above it counts only when `--project-root` names it.
Two limits apply. A tree without `.git` is recognized only from its top
directory. Skill helper scripts that an agent runs use the `PATH` of the agent's
shell. A started Host CLI gets a `PATH`
without empty, relative and in-project entries, so that its own lookups (for
example `env node`) follow the same rule, and so does every other program that
the command starts. An invalid receipt or an ambiguous AGY target stops that surface
with its existing code and continues with the rest. No network leaves the
Claude marketplace step `BLOCKED` with the reason; local surfaces still run.
The command never forces ownership of a foreign target and never passes
`--force`. A host-owned step, including the Cursor marketplace cache, is
printed as an action for the operator. A stale Cursor marketplace cache is
information only: it gives no row, reason code or failing exit code.
A custom AGY install and the `dhpk-agent` and `dhpk-cursor` packages get
the row `RETIRED` with the steps that remove them: nothing is built, run or
removed. The native AGY package is `CURRENT`, or `HOST_OWNED` when it is older.
A Grok Build plugin gets the row `HOST_OWNED` with its [next step](#grok-build):
nothing is changed. A reset treats it the same way.

`dhpk-install <surface> update --reset [--dry-run] [--yes] [--json]` and
`dhpk-install update --all --reset [--dry-run] [--yes] [--json]` preview
the reset and list stale cache paths when you omit `--yes` or use `--dry-run`.
With `--yes`, `claude` updates in place, then cleans up stale dhpk caches. It
does not uninstall. A failed update leaves caches in place.
If the Claude plugin is absent, reset only cleans its cache.
Reset deletes only directories whose path and manifest identify them as
dhpk and whose version differs from the target. It then runs
`status --strict`. Other plugins and unknown directories stay untouched. A
cache directory whose manifest does not identify dhpk is kept and reported.
A cache path that is a symlink, or that resolves outside the host cache
root, is refused. Any surface with no install and no cache reports `ABSENT`.
An installed `claude` with nothing to change reports `CURRENT`.
The Claude plugin cache is shared by all projects. A version that
another installation still uses is kept and listed under `kept`. If the Claude
plugin registry is invalid, or Claude still loads an old copy after the update,
no Claude cache is removed.

The reset of `cursor`, `agent-plugin` and `agy-plugin` is retired
(ADR-0045): it removes nothing, the single form ends with `RETIRED_ROUTE` and
`--all` reports the row as `RETIRED`.

`--purge` was the opt-in of the `cursor` reset for the Cursor marketplace cache
(`~/.cursor/plugins/cache/dhpk/`). That reset is retired, so no dhpk command
reaches this cache. Update or uninstall the `dhpk` plugin in Cursor's
Plugins/Marketplace UI, then reload or restart Cursor. `--purge` still requires
`--reset`; used without it the command exits with an error and removes nothing.

<a id="consumer-probe-canaries"></a>

`dhpk-install verify --consumer-probe --project-root <dir> --json` runs one bounded
model canary per configured Host using the caller's `PATH` (without the entries
inside the project), `HOME`, and login.
The flag works with `--upgrade-plan`. `--offline` applies to the structural check.
Host CLIs run inside the project root and honour the repository's hooks and MCP
configuration, so use this flag only on trusted checkouts.

| Host | Canary |
| --- | --- |
| Claude | `claude -p '/dhpk:flow-guide help'` |
| Codex | `codex exec '$flow-guide help'` |
| AGY | `agy --print-timeout 119s -p '/flow-guide help'` |

Exit 0 with `Available Codex skills (read-only usage catalog):` in stdout is `PASS`; so is exit 0 with every public skill name from the usage catalog in stdout as a whole token, which accepts a catalog whose header a reply-language instruction translated. A missing executable is `BLOCKED`. An executable is not run when its `PATH` entry, a link on the way to it, or its target is inside the project root, and an empty or relative `PATH` entry is never used: the surface is `BLOCKED` with `CLI_INSIDE_PROJECT`, and a later absolute `PATH` entry outside the project is still used. An executable that is a shim of a version manager (Volta, mise or asdf) is not run either: the surface is `BLOCKED` with `CLI_VERSION_MANAGER_SHIM` unless a later `PATH` entry holds the real CLI.
`BLOCKED` with `DIRECTORY_NOT_TRUSTED` means that Codex refused to start because the project root is not in a Git
repository. Run the check in a Git repository. A `trust_level` entry in the Codex config does not remove this refusal.
Each canary has a 120 s limit per Host. A timeout, non-zero exit, or missing marker is `FAIL`. Both `FAIL` and `BLOCKED`
raise the verify exit code to at least 1. Absent surfaces and structurally blocked checks
report `NOT_RUN`. The `cursor` and `agent-plugin` surfaces have no CLI to test, so when configured they
report `NOT_RUN` with `NO_CLI_PROBE` and do not change the result. The text output names
each surface that is not `PASS` and its reason code. The report includes `consumerProbe` and per-surface results in
`consumerProbeSurfaces` with redacted commands and bounded, redacted stdout tails.

The accepted canonical surfaces are `claude`,
`codex-native`, `agent-plugin`, `cursor`, `agy-plugin`, and `grok`. `grok` has
only `status`; every other action ends with exit status 64 and names the Grok
commands. `agent-plugin`,
`cursor` and `agy-plugin` are retired: `plan`, `verify`, `install`,
`update` and `update --reset` end with `RETIRED_ROUTE` (exit 2), and `cursor`
keeps only `status`. `codex-sync` and `--recover` are gone and end with exit
status 64. Passing
the ambiguous bare surface `codex` fails with exit `64` (`INVALID_ARGUMENT`)
and directs the caller to `codex-native` or `dhpk-install status --all`.
For example:

```bash
dhpk-install claude plan --scope project --json
dhpk-install status --all --project-root /path/to/project --strict --json
```

<a id="dhpk-install-on-path"></a>

### `dhpk-install` on `PATH` after a marketplace install

`/plugin install dhpk@dhpk` does not put `dhpk-install` on `PATH`: the plugin
copy in the Claude Code plugin cache has no `bin/` directory. The runnable CLI exists in two places only: the
marketplace checkout that Claude Code keeps after `/plugin marketplace add
hmj1026/dhpk` (by default `~/.claude/plugins/marketplaces/dhpk/`) and your own
clone. Confirm the checkout exists before you rely on it:

```bash
ls ~/.claude/plugins/marketplaces/dhpk/bin/dhpk-install
```

Then choose one of these, once:

- Call it by absolute path:
  `bash ~/.claude/plugins/marketplaces/dhpk/bin/dhpk-install status --all --strict`.
- Link it onto `PATH` (the link keeps working because the script resolves its
  own real location):

  ```bash
  mkdir -p ~/.local/bin
  ln -s ~/.claude/plugins/marketplaces/dhpk/bin/dhpk-install ~/.local/bin/dhpk-install
  dhpk-install status --all --offline
  ```

  Make sure `~/.local/bin` is on your `PATH`.

If you added the marketplace from a local path, or no marketplace checkout
exists, use the path of your own clone instead
(`bash /path/to/dhpk/bin/dhpk-install ...` or a link to that file). Claude Code
owns the marketplace checkout, and this guide does not promise that it keeps
that path across Claude Code versions; re-run the `ls` check after an upgrade.
Examples elsewhere in this guide show the short `dhpk-install ...` form and
assume this setup.

The JSON result binds the normalized request to a versioned
`dhpk.installation-plan.v1` identity. It records source version, target scope,
profile and selected stable IDs, support closure, owned roots, plan/inventory
fingerprints, preview, backup, transaction, recovery, and rollback identity.
Native surface receipts may embed the corresponding
`dhpk.installation-receipt.v1` identity while retaining their native receipt
schema. The inventory-owned `installation_contract` is the support-tier and
surface × operation matrix; `ADAPTER` names an existing characterized route,
not permission for this generic CLI to write.

The plan keeps the
closed projection evidence vocabulary separate from lifecycle presentation.
`INSTALL_PASS + CONSUMER_BLOCKED` is never a projection `PASS` and cannot
promote a support tier. A retired write ends with `RETIRED_ROUTE`
(ADR-0045). Every other write action returns `BLOCKED` with the stable
`NOT_IMPLEMENTED` diagnostic before any mutation. The generic route stays
fail-closed until a future change explicitly transfers ArtifactStore write
ownership; adapter characterization alone never enables mutation.

A legacy Codex Sync or Cursor projection is not migrated any more: see
[the last release with the uninstall](#last-release-with-uninstall) and use the
native route of the Host (Cursor has none).

<a id="dhpk-install-status"></a>

### Read-only cross-Host inspection (`dhpk-install status`)

`dhpk-install status --all [--project-root <dir>] [--scope <project|user|local>] [--offline] [--strict] [--json]`
(and `dhpk-install <surface> status [...]`) writes no file itself
(`schema: dhpk.install-status.v1`, `mutation.performed: false`). A Host client
that status starts can write its own files; [Grok Build](#grok-build) writes its
log and cache.

- **Scopes & surfaces**: inspects all six canonical surfaces (`claude`,
  `codex-native`, `agent-plugin`, `cursor`, `agy-plugin`, [`grok`](#grok-build)),
  project/user/local/managed scopes, symlink health (`BROKEN_LINK`,
  `LEGACY_MIGRATED_LINK`), Asset Receipt (`.claude/dhpk/.dhpk-asset-receipt.json`),
  version pins (`.claude/dhpk-versions.json`), Cursor hash cache drift, AGY
  candidate paths, and dual-layer Duplicate Discovery.
- **Claude dual evidence**: compares plain-text `claude plugin list`, JSON
  `claude plugin list --json`, and `~/.claude/plugins/installed_plugins.json`
  side-by-side, reporting `VERSION_DRIFT`, `SOURCE_MISMATCH`, and
  `ENABLED_STATE_MISMATCH` alongside raw CLI evidence.
  Plain-text entries of scope `project` or `local` carry no `projectPath`, so they
  count for the current project only when an applicable JSON or registry record
  (same plugin id and scope, `projectPath` containing the project root)
  corroborates them. An unattributed observation for an uninstalled scope shows
  `CLAUDE_SCOPE_UNATTRIBUTED`. Run `claude plugin list --json` from the inspected
  project and check for a matching `projectPath`. Status preserves the install
  verdict and exit code when the plain-text observation is the only evidence.
- **Standard Agent Plugin user version** reads `~/.cursor/plugins/local/dhpk-agent/plugin.json`
  first and uses `~/.agents/plugins/dhpk-agent/plugin.json` when the Cursor-local
  manifest supplies no version. The JSON `scopes.user.versionSource` identifies
  the manifest that supplied the version and whether it was the fallback. The
  separate `resolvedPath` field continues to describe the installation location.
- **Symlinked Claude settings (supported)**: the user `settings.json`, project
  `.claude/settings.json`, and `.claude/settings.local.json` may be symlinks, for
  example to a shared settings file. Status reads through the link when the target is
  a regular file within the 4 MiB limit and applies its `enabledPlugins` like a
  regular file. A broken link, a link loop, a non-regular target, an oversized
  target, or invalid JSON reports `INVALID_CLAUDE_SETTINGS` with the cause in the
  message. Receipts, `installed_plugins.json`, and `known_marketplaces.json` are not
  followed: a symlink there stays refused.
- **`--offline` vs live probes**: `--offline` skips live Host CLI probes and
  keeps their status as `NOT_RUN` (`reason: 'offline'`). Missing CLIs report
  `CLI_NOT_INSTALLED`; failing or unparseable probes report `PROBE_FAILED` /
  `CLAUDE_TEXT_PROBE_FAILED` / `CLAUDE_JSON_PROBE_FAILED` / `CODEX_PROBE_FAILED`
  without turning failures into `PASS`.
- **Codex probe timeout**: the `codex plugin list --json --marketplace dhpk` probe of `codex-native`
  status has a budget of 30 s by default.
  `--marketplace dhpk` keeps Codex from downloading its remote plugin catalog first,
  which can take minutes when the catalog cache is over 3 hours old.
  Set `DHPK_CODEX_PROBE_TIMEOUT_MS` (milliseconds) or
  `DHPK_CODEX_PROBE_TIMEOUT_SECONDS` (seconds) to change it; when both are set,
  milliseconds win. Only plain decimal values up to one hour (3600000 ms) are
  accepted; zero, negative, non-numeric, hex, exponent and larger values fall back
  to the default. A probe that exceeds the budget is reported as the non-blocking
  `CODEX_PROBE_TIMEOUT` warning. Registry records still determine the state.
  Without a record, `codex-native` is `UNAVAILABLE`. It counts toward
  `summary.counts.unavailable`. Consumer probes skip it. This warning alone
  leaves both `status --strict` and `verify` at exit `0`.
- **Broken Codex marketplace snapshot**: an interrupted refresh can leave the
  `dhpk` snapshot without a manifest (openai/codex#58095). Status reports
  `CODEX_MARKETPLACE_SNAPSHOT_INVALID`. It is a warning, and `codex-native` is
  `UNAVAILABLE`, when no `dhpk@dhpk` record exists. It blocks when the user or
  project `config.toml` or `installed_plugins.json` names `dhpk@dhpk`, or when
  one of these files cannot be read. Run `codex plugin marketplace upgrade dhpk`.
- Claude `VERSION_DRIFT` lists versions and paths in `versionSources`.
  When Claude reads the current folder and only the registry or cache lags,
  `verify` lists `REGISTRY_BEHIND_FOLDER` under `pendingConsumerActions`.
  This alone exits `0`. `STALE_CACHE` still exits `1`. Both need the manual
  `/plugin marketplace update dhpk` step. `status --strict` still reports drift.
  `NEWER_THAN_SOURCE` means Claude loaded a newer version.
  `verify` exits `1`. Update the dhpk source checkout.
- **Leftover project sync**: a receipt `.codex/.dhpk-installed.json` is reported
  on `codex-native` and `.cursor/.dhpk-installed.json` on `cursor`, each as one
  drift diagnostic `RETIRED_ROUTE`. Status does not read the receipt, runs no
  installer and copies no project.
- **Exit codes**: default runs exit `0` (`64` on invalid arguments such as bare
  `codex`). A default run also exits `2` when the command itself fails. With
  `--strict`, exit `0` means `CURRENT`/`ABSENT` with no
  diagnostics, exit `1` means drift diagnostics exist (`VERSION_DRIFT`,
  `SOURCE_MISMATCH`, `ENABLED_STATE_MISMATCH`, `CACHE_DRIFT` (`claude`),
  `DUPLICATE_DISCOVERY`, `BROKEN_LINK`, `LEGACY_MIGRATED_LINK`,
  `ASSET_RECEIPT_STALE`, `VERSION_PIN_MISMATCH`,
  `PROJECTION_BESIDE_NATIVE`, `CODEX_ROLE_FILE_MISSING`), and exit `2` means blocked
  diagnostics exist (boundary blockers, failed probes, invalid registries or
  receipts, `AMBIGUOUS_TARGETS`). `CACHE_DRIFT` on `cursor` is a notice: alone
  it keeps exit `0`, and the text output prints its step.
- **Claude duplicate remediation**: a Claude `DUPLICATE_DISCOVERY` names the
  affected identities by class and adds structured `remediation[]` entries to
  the Claude surface and to the aggregated `--all` result. A receipt-owned
  project binding beside an enabled plugin skill gets a read-only preview
  command and an apply command for the package-local
  `scripts/claude-duplicate-remediation.js` executable. Preview is
  `node <package-root>/scripts/claude-duplicate-remediation.js
  --project-root <dir> --preview --json`; apply adds `--apply` instead.
  The plugin entry stays, only receipt-owned Claude links are withdrawn, and
  shared content plus Codex, Cursor and AGY bindings are kept. The executable
  and its local require closure ship in the Repository Marketplace Full/core
  package; they are not added to the instruction-only Directory Plugin. When
  the
  plugin catalog is unreadable the summary points to the
  `CLAUDE_PLUGIN_STATE_UNKNOWN` recovery steps below. An entry dhpk does not own
  or two overlapping plugins get a `manual-inspection` entry with `command:
  null`; status never offers a command that deletes user-owned content.

<a id="dhpk-install-status-remediation"></a>

#### Status remediation map

Every `DRIFT`, `STALE` or `BLOCKED` surface in a status result carries at least
one `remediation[]` entry (the shared entry shape: `kind`, `summary`,
`command`). The `--all` result repeats each entry once. A `CURRENT` or `ABSENT`
surface keeps `remediation: []`, except for the `cursor` `CACHE_DRIFT` notice.
An entry names one thing to do next: a command
that works today or a documentation section. It never names a command the
installer rejects as `NOT_IMPLEMENTED`, and it does not say why the state
happened. A guard test fails when a status diagnostic code has no mapping
(`scripts/lib/dhpk-install-status-remediation.js`).

| Diagnostic code | Next step in the entry |
| --- | --- |
| `VERSION_DRIFT`, `CACHE_DRIFT` (`claude`) | For `NEWER_THAN_SOURCE`, update the dhpk source checkout. Otherwise, in Claude Code run `/plugin marketplace update dhpk`, then `/reload-plugins`. If the drift stays, run `claude plugin update <plugin>@dhpk` for each plugin that the diagnostic names and restart Claude Code. Then re-run status. `dhpk-install claude update` is enabled only with `--reset` |
| `CACHE_DRIFT` (`cursor`) | A notice: it changes no state or exit code. dhpk cannot refresh or remove Cursor's marketplace cache (`~/.cursor/plugins/cache/dhpk/`). Update or uninstall the `dhpk` marketplace plugin in Cursor's Plugins/Marketplace UI, then reload or restart Cursor. See the [Cross-Host installation and verification matrix](#cross-host-installation-matrix) and [Unified lifecycle CLI](#unified-lifecycle-cli). Then re-run `dhpk-install cursor status --project-root <dir> --json` |
| `VERSION_DRIFT` (`cursor`, user scope) | Replace the local `dhpk` package by hand ([unverified steps](#native-cursor)) |
| `VERSION_DRIFT` (`agy-plugin`, native package) | Replace the native package ([steps](#native-agy)) |
| `RETIRED_ROUTE` (`agy-plugin`, `agent-plugin`, `cursor` user scope) | AGY: back up the directory and move it away, or use [the last release with the uninstall](#last-release-with-uninstall); then the [native step](#native-agy). Cursor: [remove the retired packages by hand](#cursor-local-package-upgrade); there is no supported native route, see [the unverified local package](#native-cursor) |
| `VERSION_DRIFT` (other surfaces), `CACHE_DRIFT` (surfaces other than `claude` and `cursor`) | The update route for the surface in the "Update / remove" column of the [Cross-Host installation and verification matrix](#cross-host-installation-matrix), then re-run status |
| `SOURCE_MISMATCH`, `ENABLED_STATE_MISMATCH` | Compare the raw evidence in the report (see [status](#dhpk-install-status)), then re-run status |
| `PLUGIN_DISABLED`, `PLUGIN_UNTRUSTED`, `AGENTS_MISSING`, `VERSION_DRIFT` (`grok`) | When Grok Build installed the copy: `grok plugin update dhpk`, `grok plugin enable dhpk` for a disabled plugin, or its `/plugins` interface for an untrusted one. Else `dhpk-install claude status` ([Grok Build](#grok-build)) |
| `SURFACE_STALE` | Not reported: every route that had it is retired |
| `RETIRED_ROUTE` (`codex-native`, `cursor` project scope) | A leftover project sync receipt. This release cannot uninstall it. Use [the last release with the uninstall](#last-release-with-uninstall), then the native steps of the Host (Cursor has none) |
| `PROJECTION_BESIDE_NATIVE` (`codex-native`, `cursor`, `agy-plugin`) | The shared projection and the native package both deliver dhpk to the Host. `node <checkout>/scripts/ci/gen-agents-skills.js --project-root <dir> --uninstall` removes the projection for every Host in the receipt. For unreadable bindings, see [Recover receipt-owned shared skills](#recover-receipt-owned-shared-skills) |
| `DUPLICATE_DISCOVERY` | Claude: the entries described under "Claude duplicate remediation"; Codex (`codex-native`): `check-duplicate-discovery.js --host codex` ([Check for duplicate Codex discovery](#check-for-duplicate-codex-discovery)) and keep one activation path. The Claude entries link [Duplicate Discovery](#duplicate-discovery-diagnostics) |
| `CLAUDE_TEXT_PROBE_FAILED`, `CLAUDE_JSON_PROBE_FAILED`, `CLAUDE_JSON_PROBE_UNPARSEABLE` | First check with `command -v claude` that it is not a file of the project. Then run `claude plugin list` or `claude plugin list --json` from the project directory to see the error; `--offline` skips live probes |
| `CODEX_PROBE_FAILED`, `CODEX_PROBE_UNPARSEABLE` | Run `codex plugin list --json --marketplace dhpk` or `codex debug prompt-input` from the project directory to see the error |
| `CODEX_MARKETPLACE_SNAPSHOT_INVALID` | Run `codex plugin marketplace upgrade dhpk`. If you do not want the native plugin, `codex plugin marketplace remove dhpk` removes the leftover marketplace |
| `CODEX_ROLE_FILE_MISSING` | In the project `.codex/config.toml`, remove each named `[agents.<name>]` table, or restore its role file; then start a new Codex session. dhpk never edits `config.toml` |
| `INVALID_CLAUDE_REGISTRY`, `INVALID_CLAUDE_SETTINGS`, `INVALID_CODEX_PLUGIN_REGISTRY` | Inspect and fix or restore the file named in the diagnostic; status never rewrites it |
| `BROKEN_LINK`, `LEGACY_MIGRATED_LINK` | Inspect the link named in the diagnostic; status never repairs links |
| `INVALID_VERSION_PIN`, `VERSION_PIN_MISMATCH` | Inspect `.claude/dhpk-versions.json` ([Install troubleshooting](basic-operations.md#install-troubleshooting)) |
| `INVALID_ASSET_RECEIPT`, `ASSET_RECEIPT_STALE` | Inspect the receipt; for a stale receipt preview `install-assets.sh ... --plan --json` ([Asset Receipt](#claude-project-asset-installer-and-standalone-asset-receipt)) |
| `AMBIGUOUS_TARGETS`, `FOREIGN_CHECKOUT`, `INVALID_RECEIPT`, `MODIFIED_MANAGED`, `LEGACY_UNBOUND` (`agy-plugin`) | Inspect the target yourself. This release removes no AGY target ([AGY install-path contract](#agy-install-path-contract)) |
| Any other `drift` or `blocked` code | Resolve the reported finding with the help of this map, then re-run status |

<a id="claude-plugin-cache-orphaned"></a>

### Claude plugin cache and orphaned versions

Claude Code owns `~/.claude/plugins/cache`. It keeps previous dhpk versions there
after an update, so `claude.caches` in the status JSON can list many version
directories. Each entry has `package`, `version`, `path`, `orphaned`, and `stale`:

- `orphaned: true` means the directory holds a `.orphaned_at` marker. Claude Code
  writes that marker, not dhpk, when a version is no longer active.
- `stale: true` means the cached version matches no active install and is not the
  source version. An active install is an install in any project.

| `orphaned` | `stale` | Meaning |
|---|---|---|
| `false` | `false` | A version installed in any project, or the current source version. |
| `true` | `true` | An old version Claude Code retired. Reported for information only: it does not raise `CACHE_DRIFT`, does not change the surface state, and is not a `DUPLICATE_DISCOVERY` path. |
| `false` | `true` | A real `CACHE_DRIFT`: a cached version that no project installs and that is not marked retired. |

Removing an orphaned directory is safe when no Claude Code session still uses
that version. `dhpk-install claude update --reset --yes` removes dhpk-owned
Claude cache directories that are not the target version and that no other
installation uses; see
[Unified lifecycle CLI](#unified-lifecycle-cli). Directories whose manifest
does not identify dhpk, and symlink or out-of-root cache paths, are kept.
You can also remove leftover directories through Claude Code, or by hand
after closing every Claude Code session. To move to the current version
without a reset, use the supported update path: `/plugin marketplace update dhpk`,
then `/reload-plugins` (see the [Surface matrix](#surface-matrix)).

<a id="plan-json-boundary-remediation"></a>

### Structured `--plan --json` boundary remediation

<!-- retired-command: names the refusal that uses this envelope -->
The `RETIRED_ROUTE` refusals of the retired `cursor`, `agent-plugin` and
`agy-plugin` actions use one fail-closed boundary envelope
(`scripts/lib/plan-boundary-envelope.js`):

- **Verdicts and exit codes**: `READY` (exit `0`), `CHANGES_PENDING` (exit `1`),
  and `BLOCKED` (exit `2`, project left byte-for-byte unchanged).
- **Envelope fields**: `verdict`, `reasonCode`, `receiptVersion`,
  `journalVersion`, `affectedPaths`, `remediation[]` (each entry carries `kind`,
  `summary`, `command`, `transitionVersion`, `releasesEntries`), and `blockers[]`
  when fail-closed blockers stop the plan.
- **Old shared records**: the shared projection reads only `tree-merkle-v1`
  fingerprints. One install or update with dhpk 0.69.x rewrites an older record.
  A held transaction of a 0.72 or 0.73 installer is recovered only by dhpk
  0.74.x.

<a id="install-history"></a>

### Install History JSONL

Lifecycle entrypoints (`dhpk-install`, `install-assets.sh`, and
`install.sh`) append one de-identified JSONL record (`schema: dhpk.install-history.v1`)
per invocation:

- **Default location**: `$XDG_STATE_HOME/dhpk/install-history.jsonl`, or
  `~/.local/state/dhpk/install-history.jsonl` when `XDG_STATE_HOME` is unset.
- **Environment variables**:
  - `DHPK_INSTALL_HISTORY_FILE`: overrides the JSONL output file path.
  - `DHPK_NO_INSTALL_HISTORY=1` (or `true`): disables Install History logging.
  - `DHPK_INSTALL_HISTORY_DELEGATED=1`: internal deduplication flag. A caller
    that records the run itself sets it, so one call emits one record.
- **De-identification and failure contract**: hashes `projectRoot` to
  `projectId: "sha256:..."`, redacts home prefixes, usernames, credentials, and
  tokens, and never writes raw project paths or secrets. Writing is best-effort
  warning-only on failure (prints a sanitized warning to stderr and never alters
  the command's exit code). Install History owns no project files and never
  replaces the Projection Journal for crash recovery.

### Cutover planning and owned-path recovery

This guide is the installation operating SSOT. The [Host runtime follow-up disposition](contracts/host-runtime-followup-disposition.md)
owns historical T-1–T-4 dispositions and current conditional native-runtime policy. Accepted owners are
[distribution surface governance](../openspec/specs/distribution-surface-governance/spec.md),
[distribution projection contract](../openspec/specs/distribution-projection-contract/spec.md), and
[skill retirement migration](../openspec/specs/skill-retirement-migration/spec.md).

1. **Choose one target.** Before each apply, name the consumer project, target surface and Host,
   predecessor route, and exact successor artifact.
2. **Bind the plan.** Record source commit/tree/version and artifact digest; inventory revision,
   profile, selected stable IDs, Host configuration, receipt schema/current digest, owned roots,
   and each path's previous/current/expected fingerprints plus intended action. Use `null` with
   `UNAVAILABLE` for missing facts; never infer them from package generation or defaults.
3. **Prove destination ownership with its adapter.** Generic
   `dhpk-install <surface> plan` proves selection/request only. Inspect shared
   `.agents/.dhpk-installed.json` and Host bindings. For a leftover project sync or custom AGY
   install, see [the last release with the uninstall](#last-release-with-uninstall). The default `node scripts/ci/gen-agents-skills.js` writes; it is not a plan.
   Generic writes remain `BLOCKED` / `NOT_IMPLEMENTED`; do not invent flags.
4. **Classify each path.**
   - Unchanged receipt-owned: eligible only for a separately approved action.
   - Modified receipt-owned: preserve and report a path conflict.
   - Unowned, foreign, or orphaned: preserve; never adopt.
   - Retargeted symlink, malformed receipt, or ambiguous ownership: fail closed.
   Any source, destination, candidate, receipt, or path identity change invalidates the plan;
   replan. If AGY's canonical and
   legacy targets both match, stop as `BLOCKED` with `AMBIGUOUS_TARGETS`. A collision decision
   covers only its named path.
5. **Record authorized work and recovery.** An installed transition waits for successor
   publication, applicable exact-artifact consumer acceptance, and explicit apply approval
   for named paths. Then back up
   approved receipt-owned content; record receipt/path identities, exact transaction, expected
   actions, and changed paths. On partial failure, use the adapter journal to restore only paths
   proven changed by that transaction; preserve foreign or newly modified content. If ownership
   is unproven, stop for manual recovery.
6. **Close cutover in order.** Produce a deterministic source plan. If it exposes an unowned
   behavior gap, implement only that gap and test path states in disposable fixtures; otherwise
   retain the existing adapter without new code. Publish the successor, then validate its exact
   artifact with each relevant consumer and unique intended discovery. Removing one Host binding
   must preserve shared content and remaining Hosts' discovery. Retire compatibility only after
   named routes and their remaining consumers/references are inventoried, applicable consumers
   pass, a deprecation window/recovery path, and separate approval are recorded.

Active Codex project/native overlap must stop on
duplicate discovery. Cursor native components and the portable Agent Plugin retain separate
owners; one surface's plan cannot authorize another's writes.

Native runtime evidence is conditional on a named integration, affected loader/role/tool mapping,
activation defect, or
explicit native-acceptance request; package results are not native-runtime evidence. This
procedure authorizes no apply, publication, or retirement and claims no cutover execution.

### Standalone and common selection

New installs use the inventory-owned `common` collection. Public publication
`--profile` flags are rejected. A standalone request is a separate boundary:

```bash
dhpk-install codex-native plan --scope project --standalone flow-guide --json
node scripts/ci/gen-claude-profile-bundles.js --standalone flow-guide --plan
```

`--standalone` accepts a stable ID or public skill name and may be repeated;
duplicates are normalized. It cannot be combined with `--profile` or the
additive `--skill` overlay. Standalone plans record requested IDs, emitted
public names, supporting/runtime closure, unavailable capabilities, and a
selection fingerprint. `required_core_ids` applies only to profiles, so a
standalone skill does not silently install the core set. Missing, retired,
conflicting, cyclic, or unresolvable dependencies fail closed. Runtime-only
support is recorded as support metadata and is never published as a public
skill.

## Unified distribution CLI

`bin/dhpk distribution openai-submission <operation>` builds a complete
skills-only candidate from the public catalog. Its operations are `generate`,
`validate`, and `verify`. Each JSON result records structural evidence and
returns `runtime: NOT_RUN` unless you run a separate client probe. The
[OpenAI submission guide](./openai-submission.md) describes the manifest, the
external output directory, the receipt checks, and the submission gates.

Every operation of `agent-plugin`, `cursor-plugin`, `agy-plugin`, and
`codex-native` ends with exit status 64 and names the native route, or says that
Cursor has none (ADR-0045). Use the route of [Codex](#native-codex) or
[AGY](#native-agy); for Cursor, see [the unverified local package](#native-cursor).

The Published Packages are committed: the Full Plugin (`dhpk`) and `dhpk-stacks`
under `dist/claude-marketplace/`, the instruction-only Directory Plugin (`dhpk-lite`)
under `dist/claude-directory/package/`, and the Public Plugin under `dist/plugin/`.
The repository build (`npm run build`) writes `dist/plugin/`. The directory
submission is built outside the checkout and is not tracked here.

## OpenAI skills-only Public Plugin

The target daily-use route is the public Plugins Directory shared by Codex and
ChatGPT Work. The DHPK listing is currently a submission candidate and is
`NOT_PUBLISHED`; it cannot yet be installed from that directory. After the
approved listing appears, open the product's Plugins Directory, select DHPK,
and install it through the product plugin manager. Remove it through the same
manager. Start a fresh conversation before recording workflow evidence.

Codex CLI `codex plugin add` and `codex plugin remove` manage plugins from a
configured marketplace. For this repository, local or repository marketplaces
are development/testing sources; they do not publish or replace the public
listing. The one-time migration/cutover executor for existing installations
has not shipped. See the [OpenAI submission guide](./openai-submission.md) for package
verification and release gates.

## Check for duplicate Codex discovery

A leftover project sync and the native plugin must not be active together.
Otherwise one public skill name can appear twice.

<a id="duplicate-discovery-diagnostics"></a>

### Cross-Host dual-layer Duplicate Discovery (`check-duplicate-discovery.js`)

Run the shared dual-layer Duplicate Discovery diagnostic across Codex and Claude
(`schema: dhpk.duplicate-discovery.v1`):

```bash
node "$DHPK_ROOT/scripts/ci/check-duplicate-discovery.js" \
  --project-root "$PWD" \
  --host all
```

- **Baseline layer**: read-only scan of filesystem skill roots, receipts
  (`.agents/.dhpk-installed.json`, `.agents/skills/.dhpk-projection.json`,
  `.codex/.dhpk-installed.json`, `.claude/.dhpk-installed.json`), and enabled
  plugins, classifying entries by `ownershipClass` (`plugin`, `receipt-owned`,
  `third-party`, `unmanaged`). Still produces `PASS` or `DUPLICATE` under `--offline`.
  The Claude baseline scans only what Claude Code loads: the user
  (`~/.claude/skills`) and project (`.claude/skills`) Claude skill directories
  and enabled plugin skill roots. The shared projection (`.agents/skills`), the
  project sibling artifact tree (`.agents/claude-skills`) and the user-level
  shared tree (`~/.agents/skills`) are not Claude skill locations, so they are
  not scanned; shared content counts for Claude only through a Host Binding
  link in a Claude skill directory. Paths that resolve to the same physical
  directory merge into one entry (the first path in sort order is kept), so a
  symlink alias of one skill is not a duplicate; a plugin entry is never merged
  with a non-plugin entry.
- **Live layer**: runs the Host CLI probe (`codex debug prompt-input` for Codex,
  `claude plugin list --json` for Claude) and reports `PASS`, `DUPLICATE`,
  `NOT_RUN` (`--offline`), or `UNAVAILABLE` (`host-cli-missing`,
  `host-cli-timeout`, `host-cli-failed`, `host-cli-unparseable`). Neither layer
  overwrites the other.
- **Ownership split (both layers)**: a same-name group is dhpk drift
  (`duplicates`, verdict `DUPLICATE`, `DUPLICATE_DISCOVERY` diagnostic) only when
  it involves a dhpk capability: the Skill Identity is in the dhpk distribution
  inventory, or an entry is `plugin`, `receipt-owned`, or an `unmanaged` copy of an
  inventory skill. A group made only of third-party or Host system entries is
  listed under `foreignCollisions` with every path, `ownershipClass`, and scope,
  plus `managedByDhpk: false` and guidance to remove or rename one copy yourself.
  It does not change the verdict, create a diagnostic, change a surface state, or
  change the exit code; dhpk never edits or deletes those entries. Live entries
  take their `ownershipClass` and scope from the baseline entry with the same
  path; entries under the Codex system root (`<codex-home>/skills/.system`) are
  `host-system`, and entries that match nothing stay `null`.
- **Exit codes**: `0` when clean, `1` when any Host `baseline` or `live`
  verdict is `DUPLICATE`, `2` on invalid CLI arguments. `dhpk-install status`
  embeds this same diagnostic.

For the Codex-provider-specific `check-codex-discovery.js` check, run this
read-only command from the consumer project root after setting `DHPK_ROOT` to
the source checkout:

```bash
node "$DHPK_ROOT/scripts/ci/check-codex-discovery.js" \
  --repo-root "$DHPK_ROOT" \
  --project-root "$PWD" \
  --native-root "$DHPK_ROOT/dist/plugin"
```

The report keeps artifact integrity separate from runtime activation.
`--native-root` supplies package/artifact evidence only — a source checkout
or generated artifact found there is not, by itself, an active runtime
provider. Identical fingerprints with valid provenance may produce
`integrityVerdict: PASS`; stale, unowned, or conflicting artifacts follow the
existing integrity rules. The runtime verdict is independently `BLOCKED` with
`reasonCode: DUPLICATE_CODEX_PROVIDER` whenever project and native surfaces
expose the same invokable public name AND `codex plugin list --json --marketplace dhpk` reports
`dhpk@dhpk` as enabled, even when their fingerprints match.
`duplicateInvokableNames` lists the affected names; non-invokable support
packages are excluded. Precedence does not turn an overlapping invokable name
into a runtime `WARN` or `PASS`.

The `activation` field reports how the native plugin's enabled state was
determined: `status` is one of `NOT_INSTALLED`, `UNAVAILABLE`, `AVAILABLE`,
`DISABLED`, `ENABLED`, or `INACTIVE` (the last only from an explicit
`--native-activation inactive` override, never from the live probe), with
`source` naming either `codex-plugin-list` (the
default, live probe) or `override` (an explicit `--native-activation` value).
When an overlapping name exists but the native plugin is not enabled, it is
listed in `inactiveDuplicateInvokableNames` instead and the runtime verdict
stays `PASS`. If activation cannot be determined (`activation.status:
UNAVAILABLE`, e.g. Codex is unreachable or its `plugin list` output could not
be parsed) and an inactive overlapping name exists, the command reports
`verdict: WARN` and `reasonCode: CODEX_ACTIVATION_UNKNOWN` — a non-blocking
signal to confirm activation manually rather than either a false block or a
silent pass. Pass `--native-activation enabled|inactive` to select the
runtime judgment explicitly (for example in CI, without invoking a live
`codex` CLI); `--native-activation auto` (the default) runs the live probe.

If the CLI cannot compute a provider fingerprint, it returns structured JSON
with `verdict: BLOCKED`, `integrityVerdict: BLOCKED`, and
`reasonCode: CODEX_PROVIDER_FINGERPRINT_ERROR`. The affected provider and its
fingerprint error are listed in `invalidProviders`; the report does not invent
a fingerprint. This policy failure exits 1 (status 1); it is not the exit-2
usage/error path. The `nextAction` field says `--update` is only for
receipt-owned entries; unowned entries require manual inspection, repair, or
removal. It does not claim that `--update` prunes unowned links.

The command only reports evidence; it does not delete a projection, cache, or
host registration. Remediation is a human choice. The project sync is removed
(ADR-0045), so keep the native plugin and remove the project-local projection
with [the last release with the uninstall](#last-release-with-uninstall); do not
delete the whole `.codex/` directory.

## Standard Agent Plugin

The local install of `dhpk-agent` is retired (ADR-0045). Do not install it; use
the native route of [AGY](#native-agy); Cursor has none, see
[the unverified local package](#native-cursor). No command
of this release builds the package. See
[the last release with the archives](#last-release-with-archives).

## Project-local `.agents/skills` compatibility projection

Official Cursor guidance documents `.agents/skills/<name>/SKILL.md`; official
Antigravity CLI guidance documents markdown skill files directly under
`.agents/skills/`. dhpk supports both shapes from one canonical `skills/`
source. The generated tree is skills-only and is not a universal agent or rule
configuration root.

Source references: [Cursor Skills](https://cursor.com/cn/docs/skills),
[Antigravity Plugins & skills](https://antigravity.google/docs/cli/plugins/),
and [Codex project guidance](https://learn.chatgpt.com/docs/agent-configuration/agents-md),
[Codex rules](https://learn.chatgpt.com/docs/agent-configuration/rules), and
[Codex subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents).

The no-argument route remains a compatibility wrapper for an in-checkout
`.agents/skills/` tree:

```bash
node scripts/ci/gen-agents-skills.js
node scripts/ci/validate-agents-skills.js
```

If canonical skill bytes changed, the default generator stops on the stale
projection. After reviewing the source diff, explicitly authorize that update:

```bash
node scripts/ci/gen-agents-skills.js --update
```

For a consumer project outside the checkout, use the compiler-owned project
route. One project-level receipt owns the shared artifact and all Host bindings:

```bash
DHPK_ROOT=/absolute/path/to/dhpk
PROJECT_ROOT=/absolute/path/to/consumer
node "$DHPK_ROOT/scripts/ci/gen-agents-skills.js" \
  --source-root "$DHPK_ROOT" \
  --project-root "$PROJECT_ROOT" \
  --profile portable-core \
  --host claude --host codex --host cursor --host agy
node "$DHPK_ROOT/scripts/ci/validate-agents-skills.js" \
  --repo-root "$DHPK_ROOT" \
  --source-root "$DHPK_ROOT" \
  --project-root "$PROJECT_ROOT"
```

This route materializes physical self-contained `<name>/SKILL.md` packages
under `$PROJECT_ROOT/.agents/skills/` for the portable tree and receipt-owned
Claude packages under `$PROJECT_ROOT/.agents/claude-skills/`; AGY receives
`<name>.md` direct files under `$PROJECT_ROOT/.agents/skills/`. One schema-v3
lifecycle receipt at `$PROJECT_ROOT/.agents/.dhpk-installed.json` owns both
trees and every Host binding. Claude discovery uses receipt-owned
`.claude/skills/<name>` symlinks to the structured Claude sibling; Codex
discovers `.agents/skills/` directly ([ADR-0042](adr/0042-codex-direct-shared-projection-discovery.md))
and lists a skill once although the route also keeps one receipt-owned
`.codex/skills/<name>` link to it,
while Cursor retains [ADR-0023](adr/0023-native-installers-delegate-skills-to-the-shared-projection.md)'s
Consumer Evidence gate with symlinks to the physical portable tree. The portable
tree keeps metadata values as strings; the Claude sibling
preserves structured metadata values. The compatibility
`.agents/skills/.dhpk-projection.json`, when present, is only a generated
manifest. AGY consumes the embedded direct-file body. No generated instruction
points back to the source checkout.

If the consumer project exposes the whole managed root
(`$PROJECT_ROOT/.agents/skills/`) through a directory-level symlink (`.claude/skills -> ../.agents/skills`), that alias
already makes every projected skill visible to Claude: omit `--host claude`.
Keeping `--host claude` fails closed with `MANAGED_ROOT_ALIAS`, because
per-skill bindings would be written through the alias into the managed
artifact; replace the alias with a physical `.claude/skills/` directory when
dhpk should own per-skill bindings.

When a source change is intentional, add `--update` after reviewing the diff.
For a receipt-less legacy artifact, use explicit adoption or repair:

```bash
node "$DHPK_ROOT/scripts/ci/gen-agents-skills.js" \
  --source-root "$DHPK_ROOT" --project-root "$PROJECT_ROOT" \
  --profile portable-core --adopt --update
node "$DHPK_ROOT/scripts/ci/gen-agents-skills.js" \
  --project-root "$PROJECT_ROOT" --rollback
node "$DHPK_ROOT/scripts/ci/gen-agents-skills.js" \
  --project-root "$PROJECT_ROOT" --uninstall
```

`legacy-unbound` status leaves the artifact unchanged until `--adopt` or
`--repair` proves ownership. Updates preserve unmanaged entries and refuse
changed receipt-owned files; removing one Host binding removes only its Claude
adapter and retains shared content used by the remaining Hosts. Structural
`PASS` does not establish consumer runtime discovery. Record each configured
Host separately with `PASS`, `NOT_RUN`, `UNAVAILABLE`, `NOT_CONFIGURED`,
`BLOCKED`, or `SKIP_INCOMPATIBLE`; for the exact external artifact, the bounded
project probes are `--platform claude-project` and `--platform agy-project`.

The official Codex locations remain `.codex/agents/*.toml` and
`.codex/rules/*.rules` (with `AGENTS.md`/configured fallback filenames for
project guidance). Cursor agents/rules remain `.cursor/agents/` and
`.cursor/rules/`; AGY plugin agents/rules remain inside the installed AGY
plugin package. Keep those platform-native projections generated from the
canonical `agents/` and `rules/` trees.

### Claude plugin and project bindings

When the official Claude plugin `dhpk@dhpk` is enabled for the project and its
package catalog provides a selected Skill Identity, the project must not
publish a second `.claude/skills/<name>` binding for it
([ADR-0039](adr/0039-claude-plugin-provision-gates-project-bindings.md)).
`gen-agents-skills.js` runs `claude plugin list --json` in the project root,
then compares stable IDs with the catalog (`provenance.json`, plugin 0.69.0 or
later) in the Host-reported install root. The shared `.agents/skills` artifact,
the Claude sibling under `.agents/claude-skills`, the receipt selection, and the
Codex/Cursor/AGY bindings do not change; only the Claude binding is withdrawn,
and its receipt entry is marked `claudePluginProvided`.

| State | Meaning | Claude project bindings |
| --- | --- | --- |
| `ENABLED` | Every applicable plugin record is enabled and the catalog verifies | Withdrawn for identities the plugin provides; the rest are published |
| `DISABLED`, `NOT_APPLICABLE`, `ABSENT`, `INACTIVE` | Plugin off, installed only for another project, not installed, or `--claude-plugin-state inactive` | All published; earlier withdrawals are restored |
| `CLI_NOT_INSTALLED` | No `claude` command | Like `ABSENT`, unless the receipt already records a withdrawal (then like `UNKNOWN`) |
| `UNKNOWN` | CLI failure, timeout, malformed output, conflicting records, load errors, or a missing or drifted catalog | Nothing is deleted or restored; a run that would add a new Claude binding stops with `CLAUDE_PLUGIN_STATE_UNKNOWN` |

Withdrawal removes only the receipt-owned symlink, and only while it still
points where the receipt says. A retargeted or replaced link stops the run with
`MANAGED_CONTENT_CHANGED`; an unowned entry at that path is left in place and
reported as `UNOWNED_ENTRY_PRESERVED`. Restoring a binding over an unowned
entry stops with `GENERATED_PATH_COLLISION`. A plugin name that matches a
selected skill under a different stable ID is published and reported as
`SAME_NAME_DIFFERENT_IDENTITY`.

The run prints `Claude plugin dhpk@dhpk: <state>; withdrew N, restored M
project bindings`. Skip the check with `--claude-plugin-state inactive` (or
`DHPK_CLAUDE_PLUGIN_STATE=inactive`; the flag wins). The default is `auto`.
`DHPK_CLAUDE_PROBE_TIMEOUT_MS` changes the 30 second probe limit. The `claude`
command is resolved from absolute `PATH` entries only and never from inside the
project root; if none qualifies the state is `CLI_NOT_INSTALLED`. A `claude`
found only inside the project root gives `UNKNOWN` with reason
`CLAUDE_CLI_INSIDE_PROJECT` (use `--claude-plugin-state inactive` if the plugin
is not enabled there). A project-local link to a global `claude` is also
refused; the fix is a `PATH` entry outside the project. A `claude` that is a
shim of a version manager gives `UNKNOWN` with reason
`CLAUDE_CLI_VERSION_MANAGER_SHIM`; the fix is the directory of the real `claude`
on `PATH` before the shims. Plugin roots that disagree on version or identities give
`UNKNOWN` (`PLUGIN_ROOTS_DISAGREE`); a differing catalog digest alone does not,
and the root the Host reads (`readFromFolder`, else `installPath`) supplies the
recorded digest. The Host's
`enabled` value was observed (Claude Code 2.1.326) to be computed for the
working directory; the Host does not document that.

`--rollback` restores the snapshot exactly, so rolling back to a state from
before a withdrawal rebuilds the duplicate link while the plugin stays
enabled; the next Claude-targeted run withdraws it again.

If a run stops with `CLAUDE_PLUGIN_STATE_UNKNOWN`:

1. Make `claude plugin list --json` run in the project.
2. If `dhpk@dhpk` is not enabled for the project, rerun with
   `--claude-plugin-state inactive`.
3. Update the plugin to 0.69.0 or later, which ships the catalog.

### Interrupted installs and explicit recovery

A change of the shared projection is one transaction, recorded in
`.agents/.dhpk-installed.transaction.json`. Recover an interrupted one with:

```bash
node "$DHPK_ROOT/scripts/ci/install-native-shared-skills.js" recover \
  --project-root "$PROJECT_ROOT"
```

A held transaction of a 0.72 or 0.73 installer needs `--recover` of dhpk 0.74.x.
For an interrupted project sync, see
[the last release with the uninstall](#last-release-with-uninstall).

### Recover receipt-owned shared skills

dhpk does not rewrite a receipt-owned file that you changed or removed. Restore
what is damaged first. Recover an interrupted transaction
(`.agents/.dhpk-installed.transaction.json`) before that (see
[Interrupted installs](#interrupted-installs-and-explicit-recovery)). The project
sync is removed (ADR-0045); to uninstall one, see
[the last release with the uninstall](#last-release-with-uninstall), then use the
native route of [Codex](#native-codex) (Cursor has none, see
[the unverified local package](#native-cursor)).

If the shared ledger `.agents/.dhpk-installed.json` is missing, restore it from a
backup before you uninstall. Without a backup, the old uninstall removes what the
Host receipt owns and leaves the shared skills in `.agents/skills`. Move the dhpk
skill directories out of `.agents/skills` by hand, and keep your own skills and a
copy of what you move.

A missing `.claude/skills/<name>` link for an identity the enabled plugin
provides is expected; see [Claude plugin and project bindings](#claude-plugin-and-project-bindings).

A deleted Host directory (`.codex/` or `.cursor/`) needs no repair: the old
uninstall works.

Use this procedure when a previously managed directory under
`.agents/skills/` was replaced by a symlink, or its receipt-owned files are
missing or edited, and you want an uninstall to remove the whole install.
Removing the symlink alone does not restore receipt integrity.

1. Stop all writers in the consumer project. Preserve the
   current `.agents/.dhpk-installed.json`, the conflicting symlink and its
   target, and any available backups outside managed and discovery trees.
   Record the current receipt's SHA-256 before proceeding. If
   `.agents/.dhpk-installed.transaction.json` exists, stop manual recovery:
   resolve the interrupted transaction first (see
   [Interrupted installs](#interrupted-installs-and-explicit-recovery)); if that
   fails, retain its diagnostics and backups for maintainer assistance.
2. Find a physical backup of the affected skill from the installation described
   by the **current** receipt, such as the original directory saved before
   replacement. A rollback directory contains a previous version and is only
   a candidate. Current canonical source may also differ from generated output.
3. Read the current receipt's `managedPaths` and `generatedFingerprints`.
   For every managed path below the affected skill, compare the backup file's
   SHA-256 to that path's `generatedFingerprints` value. Require every file to
   exist as a regular file, with physical parent directories and no symlinks.
   For example, this read-only command prints expected hashes for one skill;
   replace the two arguments with the consumer receipt and public skill name:

   ```bash
   node - /path/to/project/.agents/.dhpk-installed.json git-smart-commit <<'NODE'
   const fs = require('node:fs');
   const receipt = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
   const prefix = `${process.argv[3]}/`;
   const paths = receipt.managedPaths.filter((entry) => entry.startsWith(prefix));
   if (!paths.length) throw new Error('No receipt-owned files for this skill');
   for (const entry of paths) console.log(receipt.generatedFingerprints[entry], entry);
   NODE
   ```

   Use `sha256sum /path/to/backup/git-smart-commit/SKILL.md` (or
   `shasum -a 256` on macOS) for each corresponding backup file, including
   scripts and resources. This inspection does not validate the receipt's
   authenticity; dhpk validates the sealed receipt when it runs.
4. If a file is absent, unsafe, or has a different hash, stop. Keep the current
   receipt and consumer content unchanged and obtain a matching backup or
   maintainer assistance.
5. Once all affected backup files match, move the conflicting symlink itself
   to a separate preserved location without following it. If it was already
   removed, keep the destination absent. If the affected skill is a directory
   with edited files, first move that directory aside to a preserved location.
   Confirm all its parents under the
   project are physical directories and the destination does not exist
   (including a dangling link). Restore the verified skill directory to its
   original location as physical files, retaining the backup. Restore only the
   receipt-listed files; preserve backup-only foreign files externally. Recheck
   restored hashes and the unchanged receipt hash. Preserve unrelated files
   and other Hosts' bindings.
6. Uninstall. For a project sync use
   [the last release with the uninstall](#last-release-with-uninstall), then the
   native steps. For a `gen-agents-skills.js` projection use its `--uninstall`.
   If another affected path is reported, repeat the checks for that path; retain diagnostics if receipt
   validation fails. Never delete receipt entries or use `--force` to work around
   ownership or fingerprint validation.

## Cursor standard Agent Plugin (Retired)

The local package `dhpk-agent` is retired (ADR-0045). Do not install it again;
there is no supported native route, see [the unverified local package](#native-cursor).
Only `dhpk-install agent-plugin status` and
[removal by hand](#cursor-local-package-upgrade) remain.

Cursor desktop GUI, **Customize → Plugins**, the desktop `cursor` binary, and
project-local `.cursor/` files are separate installation paths.

## Cursor Plugin (Retired local package)

The local package `dhpk-cursor` is retired (ADR-0045). Do not install it again;
there is no supported native route, see [the unverified local package](#native-cursor).
Only `dhpk-install cursor status` and
[removal by hand](#cursor-local-package-upgrade) remain. See
[the last release with the archives](#last-release-with-archives).

<a id="cursor-local-package-upgrade"></a>

### Remove the retired Cursor packages

Status names each retired directory it finds: `~/.cursor/plugins/local/dhpk-agent`,
`~/.cursor/plugins/local/dhpk-cursor` and `~/.agents/plugins/dhpk-agent`. dhpk
offers no command that deletes them. Remove each one by hand; for a symbolic
link, remove the link only, not its target. Then run `dhpk-install status --all`
again. This release has no supported native route for Cursor; see
[the unverified local package](#native-cursor).

Do not keep a persistent local copy or link of `dhpk-agent` or `dhpk-cursor`
under `~/.cursor/plugins/local/`: those local packages are retired.

## AGY / Antigravity CLI plugin

<!-- retired-command: explains the refusal of these actions -->
The custom receipt-owned installer is removed (ADR-0045). Use the
[native route](#native-agy). `dhpk-install agy-plugin <plan|verify|install|update>`
(`update --reset` included) ends with `RETIRED_ROUTE` (exit 2), writes nothing
and prints the native step. `update --all` reports a custom install as
`RETIRED` and leaves it in place.

Status reports a custom install, on the canonical or the legacy path, as
`RETIRED_ROUTE`. The native package is `CURRENT`, or `DRIFT` with
`VERSION_DRIFT` when it is older. For a custom install, back up the directory and
move it away before the native install; or see
[the last release with the uninstall](#last-release-with-uninstall).

The package tier is `supported` in `manifests/distribution-inventory.json`; "Experimental" in this heading refers to runtime evidence, which stays separate from package and discovery evidence.

AGY takes the committed package `dist/plugin/` through its
[native route](#native-agy). The repository build writes the AGY files of that
package and does not edit the canonical `agents/` tree. No release builds a
separate AGY archive. See
[the last release with the archives](#last-release-with-archives).

### AGY install-path contract

The path contract is versioned in `manifests/distribution-inventory.json`.
The canonical path, observed on AGY 1.5.32, is
`$HOME/.gemini/config/plugins/dhpk/`; the earlier
`$HOME/.gemini/antigravity-cli/plugins/dhpk/` path, observed on AGY 1.4.12,
is retained as a legacy candidate for read-only detection. A custom install on
either path is reported with `RETIRED_ROUTE`.

Evidence (agy 1.5.32): `agy plugin list` reports the receipt-owned install at
`~/.gemini/config/plugins/dhpk/`, and a new session loads dhpk skills from
that tree. The same files at `~/.gemini/antigravity-cli/plugins/dhpk/` are
not loaded.

Evidence (agy 1.4.12, probed 2026-11-01): `agy agents` listed all 29
agents of the receipt-owned copy installed at that time, which predates
`qa-executor` and `docs-writer`, from `~/.gemini/antigravity-cli/plugins/dhpk/`, while
`agy plugin list` returned `[]`. That empty list describes AGY 1.4.12 agent
discovery, not skill loading on AGY 1.5.32.
An agent declaring `model: flash_lite` ran successfully at runtime even though
the vendor subagent page lists only `inherit`, `flash`, and `pro`. Agents that
declare MCP tools whose server is not registered in agy fail to start, so the
generated package drops every MCP tool whose server it does not declare.

`status` is read-only. A receipt-owned legacy installation is reported as
`LEGACY_OWNED`; if both canonical and legacy candidates exist, the result is
`BLOCKED` with `AMBIGUOUS_TARGETS`. Handle each root on its own.

A target containing a foreign file or a changed owned file is a collision and
is left untouched. A physical Git checkout without a matching AGY receipt is
classified `FOREIGN_CHECKOUT` and returns `BLOCKED`. `status` never migrates,
adopts, overwrites, or removes a foreign target.

CI validates the committed package with the real `agy` client. That check does not prove native runtime, which remains `NOT_RUN`. The `agy-project` platform probe applies to a consumer project root containing a valid shared projection and receipt.

Native discovery, model execution, and Subagent runtime run only for a corresponding integration change or explicit request. Unexecuted observations remain `NOT_RUN`, and missing capabilities remain non-pass. A receipt, static manifest, or discovery listing is not runtime `PASS`. Historical AGY 1.1.13 loader observations retain their recorded evidence state.

## Maintainer evidence

Every generated surface records release version, source commit/tag, inventory
digest, generator version, stable IDs, public names, transforms, and physical
fingerprints. Release evidence also records client versions, installation
route, probe result, and every unexecuted gate. See the versioned normative
specifications under `openspec/specs/` (especially
`agy-cli-subagent-plugin/spec.md` and `platform-installation-documentation/spec.md`) and the
[distribution surface guide](./distribution-surfaces.md).

<a id="cross-version-release-rehearsal"></a>

### Cross-version release rehearsal (`v(N-1)` -> `HEAD`)

Every release candidate exercises cross-version upgrade and rollback via
`scripts/release/release-rehearsal.js` (also invoked by
`scripts/release/release-verify.sh --mode dry-run --rehearse-upgrade`,
`schema: dhpk.release-rehearsal.v1`):

```bash
node scripts/release/release-rehearsal.js \
  --repo-root /path/to/dhpk \
  --offline \
  --json
```

The rehearsal automatically resolves the prior release tag `v(N-1)` from full
Git history (or accepts `--prior-tag <vX.Y.Z>`), materializes a clean baseline
checkout, and exercises `v(N-1)` -> `HEAD` upgrade, idempotent rerun, rollback,
`generated/` -> `dist/` marketplace path migration, and dual-layer Duplicate
Discovery. `--offline` honestly preserves live probe outcomes as `NOT_RUN` /
`UNAVAILABLE` rather than synthesizing `PASS`; pass `--execute-live` only when
live CLI probes are explicitly authorized. Pass `--out-file <path>` to write
the report with `0600` permissions.
