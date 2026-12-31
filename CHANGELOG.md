# Changelog

## [Unreleased]

## 0.112.0 — 2026-12-31 — One set of CLI roles runs through Codex, AGY or Grok Build, and a stopped dispatch also ends its CLI

- **feat(dispatch)** — The Claude Code profile now names Claude Opus 5.6 for its native roles and the telemetry report prices its sessions; an explicit `claude-opus-5-5` target still resolves.
- **feat(dispatch)** — The new agents `cli-reasoner` and `cli-reviewer` run read-only work through Codex and replace `codex-reasoner` and `codex-reviewer`, which stay as deprecated aliases that print a warning; `dhpk-lite` no longer ships `codex-reviewer`, which could not start its CLI there (#2798).
- **feat(dispatch)** — The new agent `cli-worker` runs mechanical edits through Codex or AGY and replaces `codex-worker` and `agy-worker`, which stay as deprecated aliases that print a warning, and the selector now returns `dhpk:cli-worker` (#2784).
- **feat(dispatch)** — `cli-worker`, `cli-reasoner` and `cli-reviewer` can now run through Grok Build: name `grok` in the request or set a target such as `grok/grok-4.7:high`, with the time-out keys `grok_timeout_secs`, `grok_worker_timeout_secs`, `grok_reasoner_timeout_secs` and `grok_reviewer_timeout_secs`; it needs Linux or macOS (#2799).
- **fix(dispatch)** — A CLI dispatch that gets SIGTERM, SIGHUP or SIGINT now ends the CLI, removes its private files and writes a `FAILED` receipt; before, the CLI could keep changing files after the dispatch ended (#2806).
- **fix(dispatch)** — A CLI dispatch no longer waits without a limit when the CLI ends and leaves a process that holds its output: after 10 seconds the processes that the CLI left behind are ended, and the result of the CLI stays (#2809).
- **fix(dispatch)** — A CLI report keeps the paths of files in the work directory as relative paths, and a blank report gives a message that says so (#2807).
- **fix(dispatch)** — A `cx` command that cannot open its index now counts as unavailable, so workers fall back to text search and file reads at the first failure.
- **fix(dispatch)** — A `cursor/<model>` target now takes the vendor of its route, and the worker selector names `dhpk:cli-worker` only for a CLI route, not for the native runtime of a Codex or AGY Host.
- **fix(guard)** — The Credential Guard now blocks only on evidence of a protected file, so a path known only at run time, a git listing that cannot run, and unknown syntax pass unless the command names a protected file, while an unproven recursive read of files on disk stays blocked.
- **fix(dispatch)** — The CLI receipt gate now accepts a receipt only with the matching `context.json` of the same run beside it, and takes the CLI from that file instead of from the role name.

## 0.111.0 — 2026-12-29 — Install status counts a plugin directory that AGY 1.6.4 moved once, and the AGY package has the Marketplace listing fields

- **feat(distribution)** — The AGY manifest now has a display name, author, full description, keywords and suggested prompts, and `dist/plugin/` ships a README, so the package has every field the Antigravity Marketplace requires.
- **fix(install)** — `dhpk-install agy-plugin status` no longer reports `AMBIGUOUS_TARGETS` when the legacy AGY path is the symlink that AGY 1.6.4 leaves after it moves the plugins; two separate installs stay `BLOCKED`.
- **docs(docs)** — The installation evidence and the AGY path contract now name AGY 1.6.4 for the canonical path, and the docs describe how AGY 1.6.4 treats a plugin at the legacy path.

## 0.110.1 — 2026-12-29 — AGY dispatch names models that the current AGY client accepts, and Codex gets its effort through the supported option

- **fix(dispatch)** — The AGY routes of Claude Code, Codex and AGY now name models that agy 1.6.4 accepts (`gemini-4-neon-high` and `claude-opus-5-5-high`), and the AGY native route probe fails when `agy models` does not list a catalog model.
- **fix(cli-dispatch)** — The Codex effort is passed with `--effort` when `codex exec --help` of the installed CLI has that option, which avoids the deprecation warning of newer versions, and with `model_reasoning_effort` when it does not.

## 0.110.0 — 2026-12-28 — CLI dispatch proves its run with a receipt and shows the CLI error, a Batch Ledger survives /clear, and the Cursor app package is removed

- **BREAKING(distribution)** — The package no longer holds the Cursor desktop app form (`com.cursor/`, `.cursor-plugin/`); remove `~/.cursor/plugins/local/dhpk` by hand and install with Grok Build (see docs/platform-installation.md#grok-build).
- **feat(hooks)** — `scripts/batch-ledger.js check` tests a Batch Ledger before a Context Reset, and after `/clear` SessionStart names the checked ledger to the fresh session.
- **feat(dispatch)** — On the Host `cursor`, each Role and the Cursor form of the agents now default to its own model `composer-2.5`; Claude, GPT and Grok models stay available as explicit targets.
- **fix(cli)** — A CLI dispatch accepts an AGY target with or without its effort and the Codex effort `max`, shows the redacted end of a failed CLI's error text, and no longer fails a read-only run, or a writer run for a session log, because a file changed.
- **fix(hooks)** — The receipt check of the CLI roles no longer blocks an agent that ended with `RESULT: BLOCKED` or `RESULT: PARTIAL` and then answers a follow-up without a `RESULT` line, and its message names the status to report for a run that did not succeed.
- **fix(hooks)** — A CLI role agent (`codex-worker`, `codex-reasoner`, `codex-reviewer`, `agy-worker`) can no longer write a work-tree file with a file write tool (only below `.claude/artifacts/`), and it is refused at its end when it has no receipt of its own CLI run; it may then report `RESULT: BLOCKED`, and a result without a receipt is marked for the user and in the dispatch log.
- **fix(install)** — `dhpk-install cursor status` reports a local `dhpk` package of the retired Cursor app as a `RETIRED_ROUTE` notice and names the Grok Build route.
- **fix(dispatch)** — On the Host `cursor`, the worker fallback is `gemini-3.8-flash-high`; the client no longer accepts `gemini-3.7-flash-high`.
- **fix(hooks)** — The edit guard no longer slows down with the square of the line count on a path that holds many lines; its verdicts do not change.
- **fix(hooks)** — `scripts/batch-ledger.js check` in a Codex, Cursor or AGY session that Claude Code started no longer marks its ledger for the next `/clear` of the Claude session.
- **fix(security)** — Diagnostics and evidence text now redact fine-grained GitHub tokens (`github_pat_...`) too.
- **refactor(hooks)** — Removed `precompact-archive.sh` and `postcompact-restore.sh`, which no default registration used since 0.35.0; if you registered them yourself, delete that registration, and `.claude/artifacts/checkpoints/handoff-latest.md` is no longer written or read.
- **perf(hooks)** — The Bash dispatcher answers faster, because it reads the result of the command gate itself instead of through two more hook processes; on Linux, a command over 128 KiB is now judged by its content and no longer blocked for its length alone.
- **perf(hooks)** — The Bash command gate starts faster, because it loads the slow Python modules only when a command needs them; its verdicts do not change.
- **docs(docs)** — A new dispatch guide (`docs/dispatch-guide.md` and `docs/dispatch-guide.zh-TW.md`) shows how to dispatch work to agents and to the Codex and AGY CLIs, how to read and verify the result, and why dispatch works as it does.

## 0.109.1 — 2026-12-27 — The Cursor worker agents start the dispatch scripts of their own package

- **fix(cursor)** — The Cursor agents `codex-worker`, `codex-reasoner`, `codex-reviewer` and `agy-worker` start the dispatch scripts of their own package instead of a sibling package that is no longer installed, and the package check refuses a Cursor document that names a missing file.
- **fix(host-cli)** — `check-duplicate-discovery.js --home <dir>` with a directory inside a repository keeps that repository a project root for the Host CLI lookup, also when the command starts below the top of the repository.

## 0.109.0 — 2026-12-27 — dhpk does not start a version-manager shim as a Host CLI, and commands work from the home directory again

- **BREAKING(install)** — `scripts/ci/install-native-shared-skills.js` keeps only `recover`; its `install`, `update`, `uninstall` and `classify` actions and the `DHPK_CURSOR_CONSUMER_EVIDENCE` and `DHPK_CODEX_CONSUMER_EVIDENCE` overrides are removed, and any other action fails with `unknown action`.
- **fix(dhpk-install)** — A `dhpk-install` command that starts in the home directory or above it without `--project-root` runs a Host CLI below the home directory again, such as `~/.local/bin/claude`; a home directory that `--project-root` or `--workspace` names keeps the strict rule.
- **fix(dhpk-install)** — A shim of a version manager (Volta, mise or asdf) selects a program by the working directory, so dhpk does not start one as a Host CLI: `status`, `update`, `verify --consumer-probe`, `scripts/install.sh`, the CLI dispatch and the `change-verdict` Codex review script name the reason (`CLI_VERSION_MANAGER_SHIM`, `host-cli-version-manager-shim`) and ask for the directory of the real CLI on `PATH`, and the Node lookups still use a later `PATH` entry that holds the real CLI.
- **fix(dhpk-install)** — A working directory that is reached through a link inside a project counts as that project: the launchers in `bin/`, the Node entry scripts, `scripts/install.sh`, the asset installers and the `change-verdict` Codex review script also leave out the `PATH` entries of the outermost Git repository around the working directory as `PWD` spells it.

## 0.108.4 — 2026-12-26 — Programs that dhpk starts come from outside the project

- **fix(dhpk-install)** — `dhpk-install verify --consumer-probe` does not run a Host CLI that resolves inside the project root; the surface reports `BLOCKED` with `CLI_INSIDE_PROJECT`.
- **fix(cursor)** — A trap sheet of the Cursor extension names each rule by the `.mdc` file that the package ships, so the link to the execution policy kernel resolves.
- **fix(cli-dispatch)** — The CLI dispatch transport refuses a `runtime_path` directory or a runtime executable that is inside the work directory or the outermost Git repository around it.
- **fix(dhpk-install)** — A Host CLI inside the project root is not run when its path spells the project root in another letter case on a case-insensitive file system.
- **fix(dhpk-install)** — A Host CLI is not run when its `PATH` entry, a link on the way to it, or its target is inside the project root; `dhpk-install update --all` now applies the same rule to `claude`, and a `claude` that is only inside the project gives a `BLOCKED` row with `CLAUDE_TEXT_PROBE_FAILED`. The project also includes the outermost Git repository around the project root and around the working directory, except the home directory and above. The launchers in `bin/`, their Node commands, the scripts that a user is told to start for a project and the asset installers remove empty, relative and in-project `PATH` entries once at start, including those of the directory that `--project-root`, `--workspace` or `--target` names, so every program they start follows the same rule; the sandbox of `dhpk run` also loses the entries of a repository around the workspace, while `dhpk check <module>` and the command of `verify-handoff` keep the caller's `PATH`.
- **fix(dhpk-install)** — `dhpk-install <surface> status` refuses an option that it does not read, such as `--yes` or `--mode`, with exit status 64, and the installation guide names the verified upgrade origins.
- **fix(dhpk-install)** — `scripts/install.sh`, the launchers in `bin/`, the asset installer and the `change-verdict` Codex review script do not use a `PATH` entry that is relative or inside the project (the outermost Git repository around the working directory, or the working directory), and do not run a Host CLI that is found only there. Shipped shell scripts run their embedded Python in isolated mode.

## 0.108.3 — 2026-12-26 — The documented update and removal commands work as printed, and the Grok Build removal no longer breaks Claude Code

- **fix(install)** — The guides and `native-hosts.js` give update and removal commands that work as printed: Codex and AGY take the new version, `dhpk-stacks` is updated too, and the Grok Build removal no longer breaks the dhpk plugin of Claude Code.
- **fix(dhpk-install)** — `update --reset` of one surface needs no `--scope`, a retired action ends with `RETIRED_ROUTE` without one, and the help names only options that the surface accepts.
- **fix(install)** — `scripts/install.sh` installs `dhpk-stacks` with the selected modules, instead of passing `modules` to `dhpk`, which stored no setting at all.

## 0.108.2 — 2026-12-26 — The Codex consumer probe names an untrusted directory, and the release tools no longer use the retired Cursor CLI

- **fix(install)** — `verify --consumer-probe` now reports `BLOCKED` with `DIRECTORY_NOT_TRUSTED` when Codex refuses to start outside a Git repository, instead of a general probe failure (#2605).
- **refactor(release)** — The release and benchmark tools no longer look up or run the retired `cursor-agent`, and `consumer-platform-probe.js` refuses the platforms `cursor` and `agent-plugin` (#2608).

## 0.108.1 — 2026-12-25 — The consumer probe no longer reports a failure for Cursor, and names each surface that did not pass

- **fix(install)** — `verify --consumer-probe` no longer runs `cursor-agent` for the Cursor surfaces, which report `NOT_RUN` with `NO_CLI_PROBE`, and its text output names each surface that did not pass with the reason code (#2603).

## 0.108.0 — 2026-12-25 — Grok Build is a supported native route, Cursor is retired, and the Codex and AGY command line roles apply the user's dispatch settings

- **feat(package)** — The native Grok Build install is now a supported route (`grok plugin marketplace add hmj1026/dhpk`, then `grok plugin install dhpk --trust`), and the release gate asks a `PASS` record for it; the dhpk subagents in Grok Build need a release after 0.107.0 (#2544).
- **feat(install)** — `dhpk-install grok status` and `status --all` now report what Grok Build says it loaded, including a disabled or untrusted plugin, another version and unregistered agents, so `status --strict` fails on these findings (#2543).
- **fix(delivery)** — `delivery-run verify` no longer asks for a name for managed skill resource copies and their manifests and says to write a root file as `./NAME`, `delivery-run --help` names the Simplification Pass report `simplify.md`, and the JavaScript guardrail finds a raw copy call whose argument has a regular expression after `return` (#2569).
- **fix(codex)** — The Codex discovery check no longer points to a removed installer option for a leftover entry; it says to inspect the entry and remove it by hand (#2575).
- **fix(hooks)** — The graduation scan counts each session once, so repeated Stop runs no longer raise an entry's count and confidence or decay an orphan entry again (#2577).
- **fix(install)** — Explicit adopt of a project projection manifest now refuses a `fingerprint_algorithm` that is present and not recognized, and changes no file; the unused active fast-worker marker and its handling are removed from the hooks (#2578).
- **fix(dispatch)** — The CLI dispatch launcher reads the role targets and Codex time-outs set for the plugin in the global and project settings, the Codex and AGY worker agents say how to run it, `codex_timeout_secs` and the 360-second default apply, and the uncalled shell resolver with its `CODEX_WRAP_TIMEOUT_SECS` override is removed; a removed key in the settings blocks every launcher dispatch (#2581).
- **fix(dispatch)** — The contained CLI transport runs in a work directory that already holds symlinks or hard links, fails a run that adds or changes one, and blocks an assigned file that is a link or is reached through one (#2584).
- **fix(dispatch)** — A contained CLI transport run no longer fails because it creates the new directories that lead to its assigned files; other entries in them stay out of scope (#2585).
- **fix(dispatch)** — The CLI dispatch launcher blocks when `CLAUDE_PROJECT_DIR` is set and is not the absolute path of an inspectable directory, and the four Codex time-out keys ship no manifest default that a client could save into the settings over a time-out the user chose; 360 seconds still apply when no key is set, and a value that is already saved still applies until the user removes it (#2587).
- **fix(delivery)** — `delivery-run verify` now takes `--repo` and `--issue` in place of `--assigned-file` and fails on a changed file that the trusted Agent Brief does not name, unless `--extra-file <path>=<reason>` records it (#2529).
- **fix(release)** — The release rehearsal, consumer gate and release preparation now replace symlinks at every depth on Node versions before 26, and stop with an error on a symlink cycle (#2550).
- **fix(install)** — A stale Cursor marketplace cache is now a `CACHE_DRIFT` notice, so it no longer fails `status --strict` or gives `update --all` a reason, and a cache alone no longer counts as an installed `cursor` surface (#2545).
- **fix(status)** — `dhpk-install status` reports an unreadable shared projection receipt as a notice when the Codex plugin is installed but disabled.
- **fix(build)** — The package check now rejects a Grok agent directory unless the Claude manifest lists at least one agent and every listed agent is directly in that directory (#2534).
- **fix(package)** — Grok Build now registers the `dhpk` and `dhpk-stacks` subagents, through a generated `.grok-plugin/plugin.json` that names the agent directory, and the packaged copy of `agents/INDEX.md` there has no frontmatter (#2527).
- **fix(status)** — `dhpk-install status` no longer reports the user-level Codex config as a project config when `HOME`, `CODEX_HOME` or the project root is a symlink, and the auto-scroll trap of `e2e-runner` now states that the offsets differ only when the element is not already fully in view (#2530).
- **fix(cursor)** — Cursor is no longer a supported native route, so a release no longer needs a `cursor` evidence record; the retired `cursor` and `agent-plugin` routes print one step without a command, and the native-route probe, model discovery and reachability benchmark refuse `cursor` (#2542).
- **fix(hooks)** — Removed the writer advisory hook on `PostToolUse(Agent|Task)`, which ran when a writer was launched and could report a dirty coordinator checkout as the result of that writer; check committed delivery with `verify-handoff.js --require-committed` (#2538).
- **refactor(cursor)** — The `cursor/` tree and the `cursor-sync` surface are removed, so an installer from 0.105.0 or older now refuses this checkout as `--source` for `cursor status` and `cursor uninstall` with `INVALID_SOURCE`; run those commands without `--source`.

## 0.107.0 — 2026-12-24 — Install status reports leftover Codex roles and a shared projection beside a native package

- **feat(release)** — The release gate over `manifests/native-route-evidence.json` refuses a Host record that is more than 30 days old or has no valid date; `node scripts/maintainer/native-route-probe.js --host <host> --write` records a new one.
- **fix(e2e-runner)** — The Playwright traps now name the correct step before the first scroll reading of a click, and warn that waiting for the click before accepting a native dialog hangs.
- **fix(codex)** — `dhpk-install status` now reports project Codex roles whose `config_file` does not exist, and the example `config.toml` no longer declares roles.
- **fix(installer)** — `dhpk-install` now names the reason of each blocked `update --all` row, exits 2 instead of 64 when it cannot load its inventory, and writes no history record for a status, consumer verify or preview run that fails (#2503).
- **fix(e2e-runner)** — The native dialog trap now states that Playwright dismisses a dialog with no listener and cancels the action with no error, and that only a listener that neither accepts nor dismisses makes the click hang.
- **fix(dhpk-install)** — `dhpk-install status` now reports a shared project projection that delivers dhpk to Codex, Cursor or AGY beside the native package (`PROJECTION_BESIDE_NATIVE`), and the removal command for it.

## 0.106.0 — 2026-12-24 — The retired project sync, the custom AGY installer and the three release archives are removed

- **feat(dhpk-install)** — The retired install code is deleted (ADR-0045) and the native route of each Host replaces it: the project sync shell installers, the custom AGY installer command, `dhpk-install --recover`, the uninstall of a project sync or custom AGY install and the Codex adapter of `harness-setup` are gone, 0.105.0 is the last release with the uninstall, `codex-sync` and `--recover` end with exit status 64, `verify --upgrade-plan` has no `project-sync` phase, `--expect-project-surfaces` accepts only `claude`, the consumer gate and release rehearsal no longer know `codex-sync` and `cursor-sync`, and stored consumer evidence that claims a `named-role-*` result other than `BLOCKED` is rejected.
- **feat(consumer-gate)** — The `--evidence` option of `scripts/release/consumer-gate.js` is removed, because no check reuses stored evidence; passing it ends with exit status 2 and `unknown argument '--evidence'`.
- **feat(distribution)** — Releases no longer attach the archives `dhpk-agent-<version>.tar.gz`, `dhpk-cursor-<version>.tar.gz` and `dhpk-agy-<version>.tar.gz` (ADR-0045): the three archives are removed, 0.105.0 is the last release with them, installed copies keep working at their version and get no update, install dhpk by the native route of each Host instead (Claude Code plugin marketplace, Codex `codex plugin add dhpk@dhpk`, Cursor and Antigravity CLI from the committed `dist/plugin/`), and `bin/dhpk distribution` refuses `agent-plugin`, `cursor-plugin` and `agy-plugin` with exit status 64.
- **fix(dhpk-install)** — `dhpk-install agy-plugin --help` says that the native AGY install replaces an existing directory, and the AGY steps say so only for an install at the canonical path.

## 0.105.0 — 2026-12-24 — Codex, Cursor and AGY install through their native routes, and the project sync and custom AGY installers are retired

- **feat(maintainer)** — The Agent Brief checker requires an Existing tests field and refuses a stop condition that defers the search for existing tests.
- **feat(maintainer)** — The delivery gate now deletes the merged remote branch after a confirmed merge, and prints why when it keeps one.
- **feat(codex)** — Add the explicit-only `dhpk-setup` skill, which installs, reports and removes the dhpk Codex subagents in the user or project Codex agents directory.
- **feat(maintainer)** — Add a delivery command that verifies assigned worker changes, runs local checks, and merges pull requests through the delivery gate.
- **feat(install)** — Record a repeatable check of the native install routes of Codex, Cursor and AGY in `manifests/native-route-evidence.json`, and name those routes first in the installation guide.
- **feat(dhpk-install)** — The custom AGY installer, the `agy-plugin` and `agent-plugin` surfaces and the Cursor packages `dhpk-agent` and `dhpk-cursor` are retired (ADR-0045): `install-agy-plugin.js plan|install|update|migrate` and `dhpk-install agy-plugin|agent-plugin plan|verify|install|update` end with `RETIRED_ROUTE` (exit 2) and the native step, `update --all` and reset report a `RETIRED` row, `status` reports `RETIRED_ROUTE` with the removal steps and recognizes the native AGY package, and the release rehearsal checks report and removal; status, uninstall and rollback keep working and the release still builds the three archives.
- **feat(dhpk-install)** — The Codex and Cursor project sync is retired (ADR-0045): install, update, plan, verify and reset of `codex-sync` and `cursor` end with `RETIRED_ROUTE` (exit 2) and the native steps, `update --all` and reset report a `RETIRED` row, `status` reports `RETIRED_ROUTE` in place of `SURFACE_STALE`, project `VERSION_DRIFT`, `COLLISION`, `UNKNOWN_RECEIPT_PROFILE` and `UNMET_SKILL_DEPENDENCY` and lists the native Cursor package `dhpk`; uninstall, status and recover keep working, and the consumer gate and release rehearsal now check the refusal.
- **fix(bash-guard)** — The Bash guard now adds a hint to write here-document data in a separate command when it refuses unsupported syntax inside a command that contains a here-document.
- **fix(ci)** — Fail CI when one test case takes more than 60 seconds after the allowance for a slow shard, and show only a warning annotation for a test file over 90 seconds.
- **fix(bash-guard)** — The Credential Guard now allows git reads with `cd`, `git -C`, or pathspec globs when no reachable repository holds a protected name in its index or history.
- **fix(install)** — Explain that the native Codex plugin is unnecessary when the project already has a codex-sync receipt.
- **fix(dhpk-install)** — Run `codex-sync` and `cursor` `--dry-run` actions against a temporary copy of the project sync directories instead of a separate preview predictor.
- **fix(install)** — Project-local Codex and Cursor sync keeps the recorded copy or symlink mode across plan, install, and update when `--mode` or `--copy` is omitted.
- **fix(install)** — Build every printed codex-sync and cursor install, update, and transition command in one module so recorded copy mode and skill overlays are preserved.
- **fix(dhpk-install)** — Preserve the requested install mode in codex-sync and cursor commands for stale receipts, duplicate native plugins and retired profiles.
- **fix(benchmarks)** — Install the Codex and AGY arms of the reachability benchmark with the native Host routes, and skip, as not delivered, an arm whose installed content equals the baseline.
- **fix(dhpk-install)** — Codex and Cursor project syncs explain shared skill failures, preserve installations when a missing ledger blocks reset, and allow uninstall on empty projects.
- **fix(dhpk-install)** — `rollback` now exits 64 as an unknown action instead of returning `NOT_IMPLEMENTED` with exit code 2. Failed project sync resets print an `install` command with the mode and skills to restore. `recover --dry-run` and project sync writes or recovery with `--standalone`, `--agent` or a non-default `--agent-profile` now exit 64. Codex sync and Cursor also reject `--skill` on recovery and uninstall with exit code 64 to prevent an unintended full uninstall.
- **fix(dhpk-install)** — Report `BLOCKED` with `UNOWNED_COLLISION` and a `plan` hint when `update --reset` leaves unowned collisions unchanged, and inspect `.claude/skills` alias against the real project root during reset previews.
- **fix(dhpk-install)** — `update --reset` now updates `claude` and `agy-plugin` before cache cleanup and never uninstalls them. An absent Claude plugin stays absent. Failed updates keep caches and report update errors such as `MARKETPLACE_UPDATE_FAILED`, `PLUGIN_UPDATE_FAILED`, `VERSION_NOT_REACHED`, `PACKAGE_REBUILD_FAILED`, `AGY_PLAN_FAILED` or `AGY_UPDATE_FAILED` without a rollback command. These replace `PLUGIN_UNINSTALL_FAILED`, `PLUGIN_INSTALL_FAILED`, `AGY_UNINSTALL_FAILED` and `AGY_INSTALL_FAILED`.
- **fix(scripts)** — The run-skill.sh wrapper in the Claude marketplace plugin finds the plugin's skills directory and no longer refuses every call.
- **fix(dhpk-install)** — A failure after argument parsing now exits with status 2 instead of 64, with a `BLOCKED` report whose reason code is the errno code (for example `EACCES`, or `UNEXPECTED_FAILURE` without one); status 64 is only for argument errors.
- **fix(dhpk-install)** — An `install` or `update` of `codex-sync` or `cursor` that leaves unowned files unchanged now reports `BLOCKED` with `UNOWNED_COLLISION` and the `plan` command. `install` exits with status 2 instead of 0, and `dhpk-install` no longer reports `RECONCILIATION_INCOMPLETE`.
- **fix(dhpk-install)** — Codex and Cursor status reports interrupted installs and shows ABSENT after uninstall. It counts leftover files and links. Update --all skips absent surfaces. Uninstall recovers interrupted installs, removes shared skills used only by that host, and keeps files released from unsupported receipts.
- **fix(dhpk-install)** — `status` and `plan` of `codex-sync` and `cursor` report the outcome of the update run on a project copy (`status` runs it with `--migrate`, `plan` with the options of the request). A `BLOCKED` plan always ends with exit status 2, the reason code of the run comes first (for example `SHARED_LEDGER_MISSING`) and the specific codes of the plan follow it, and `INSTALLER_PRECONDITION_FAILED` is no longer reported. An update that skips unowned files reports `UNOWNED_COLLISION` first, and `DRY_RUN_COPY_FAILED` now has a remediation entry. A blocked row of `update --all` has a new optional `remediation` field with the next step.
- **fix(dhpk-install)** — Codex and Cursor project sync uninstall succeeds when the Host directory or its recorded links were deleted by hand, and releases an old shared receipt that has no Host receipt.
- **fix(dhpk-install)** — `update --all` now previews changes with the same exit code as `--dry-run` unless given `--yes`. `setup:update` passes `--yes`. Bulk updates and resets only write existing project syncs. Codex sync and Cursor reject non-project install, update, reset and uninstall scopes with exit code 64. Shared project receipts no longer count as Agent Plugin installs, and `verify --expect-project-surfaces` no longer accepts `agent-plugin`, which has no project install. Agent Plugin and Codex native resets report `ABSENT` or `CURRENT` when no step runs.

## 0.104.1 — 2026-12-22 — Install status no longer blocks on shared Claude caches, broken Codex snapshots, or closed output

- **fix(install)** — Status no longer reports a Claude plugin cache version that another project still installs as stale, and `--reset` keeps it.
- **fix(install)** — A broken Codex `dhpk` marketplace snapshot is now a warning when no `dhpk@dhpk` plugin is configured, and status shows the CLI error and the `codex plugin marketplace upgrade dhpk` repair command.
- **fix(install)** — `dhpk-install` no longer crashes with an `EPIPE` stack trace when its output is piped to a reader that closes early, and it keeps its exit status.

## 0.104.0 — 2026-12-22 — Models can open pull requests in authorized workflows, and update --all repairs every stale installation

- **feat(create-pr)** — A model may now call `create-pr` when your request or your standing instructions cover opening a pull request; dry-run stays the default, and `--execute` then creates it without a further question.
- **fix(install)** — The `SURFACE_STALE` status diagnostic of `codex-sync` and `cursor` now reports why an installation is stale, including the installed and source versions when they differ.
- **fix(install)** — `dhpk-install update --all` now updates every stale `dhpk` and `dhpk-stacks` Claude installation that applies to the project root and reports `BLOCKED` when one stays behind.
- **fix(install)** — `dhpk-install update --all` now reports `CURRENT` for a surface that is already current and leaves its receipt unchanged.

## 0.103.4 — 2026-12-22 — Status surfaces report stale Cursor packages and stop double-counting, and the Bash guard accepts grep -I

- **fix(bash-guard)** — The Bash guard accepts `grep -I` (skip binary files), as it already did for `git grep -I`.
- **fix(status)** — Claude duplicate discovery now counts a skill of one plugin once when that plugin is installed at more than one scope.
- **fix(status)** — The `cursor` status surface and `update --all` now report each stale user-level `dhpk-cursor` or `dhpk-agent` package as version drift with a replacement step.
- **fix(install)** — Project-sync status and `update --all` now ignore a recorded skill ID that the Host surface cannot install.

## 0.103.3 — 2026-12-22 — Install commands and previews keep the recorded setup, and agents reference only files they can reach

- **fix(agents)** — `docs-lookup` can use Context7 from the claude.ai connector and the Claude Code plugin, not only from an MCP server named `context7` (#2388).
- **fix(install)** — The update commands printed for `STALE_RECEIPT` and `SURFACE_STALE` keep `--mode copy` for a copy install, so following them no longer converts it to symlinks, and a `codex-sync` or uninstall dry run now reports a changed skill link as `BLOCKED` like the real run (#2385).
- **fix(agents)** — Agents and trap sheets mark files of the `dhpk-stacks` plugin as `dhpk-stacks:<path>` and say how to find or skip them, instead of naming paths that a consumer project does not have (#2391).
- **fix(install)** — `update --reset` keeps the recorded copy mode and added skills of `codex-sync` and `cursor`, its dry run and the `uninstall` dry run report only what blocks the real run, and the duplicate Codex plugin command keeps `--mode copy` (#2389).
- **fix(plugin)** — The Claude Code plugin ships `docs/contracts/artifact-contract.md`, and its agents reference it through the plugin root, so report path, frontmatter and degradation rules resolve in consumer projects (#2387).
- **fix(install)** — The update commands printed for `STALE_RECEIPT` and `SURFACE_STALE` repeat the requested and installed `--skill` overlays, so following them no longer removes a skill (#2383).
- **fix(install)** — `update --dry-run` shows pending Codex and Cursor changes as `PLANNED` and an up-to-date surface as `CURRENT`, and blocks only when the real update would (#2382).

## 0.103.2 — 2026-12-22 — Codex plugin probes no longer wait for the remote catalog

- **fix(install)** — Codex plugin probes list only the `dhpk` marketplace, so status, verify and codex-sync no longer time out while Codex downloads its remote plugin catalog (#2379).

## 0.103.1 — 2026-12-22 — Install verify accuracy, upgrade blocker derivation, AGY build guidance, and OpenSpec skill names

- **fix(install)** — Show AGY package versions and recommend a build only when the package is missing, stale or unavailable.
- **fix(install)** — Identify stale project paths and unknown profiles and treat expected checkout drift as a verify notice.
- **fix(install)** — Separate pending Claude registry updates from stale loaded plugins in verify.
- **fix(install)** — Report Codex probe timeouts without registry evidence as unavailable.
- **fix(skills)** — Name the `openspec-*` skills instead of the `/opsx:*` commands that OpenSpec 2.0 removed.
- **fix(install)** — Upgrade plans now block affected surfaces when verification finds a policy violation, including a missing required project installation.
- **docs(agents)** — The `codex-reasoner` agent no longer names a default model. It now states when the dispatcher binds a model and when the Codex CLI default applies.
- **docs(agents)** — Code reviewers now cite base evidence before calling a defect a regression.

## 0.103.0 — 2026-12-21 — Reachability grader fixes, recorded-answer fixtures, and ripgrep CI install fallback

- **fix(skills)** — Correct the first Laravel 5.4 patch with `apiResource()`, the Laravel 9 support of `laravel/legacy-factories`, and the React 18 StrictMode effect order in the framework references.
- **docs(skills)** — Remove duplicate version guidance from the Laravel 11 reference and keep the pointer to SKILL.md for other Laravel majors.

## 0.102.0 — 2026-12-21 — Rerunnable verification checks, critical-journey gate, property tests, and install/update fixes

- **feat(repo-verify)** — Define rerunnable checks for verification, TDD and coverage review and list skipped stages beside the overall verdict.
- **feat(delivery-gate)** — List six critical journeys and require a Journey contract declaration when changing existing owner suite lines.
- **feat(tdd-workflow)** — Add paired property tests with reproducible counterexamples and a dependency-free fallback.
- **fix(dhpk-install)** — Cursor cache drift guidance now includes a working project-root purge command.
- **fix(e2e-runner)** — Journeys prefer user-visible locators, check for hardcoded results, and preserve expected outcomes during locator and wait repairs.
- **fix(dhpk-install)** — Update dry-run rows now show their planned target version and action.
- **fix(test-runner)** — Runs with dirty-tree skips and no failures now report INCOMPLETE and exit with status 3.
- **fix(dhpk-install)** — During update --all, codex-sync reuses the status check for the same Codex plugin list, including timeouts.
- **fix(dhpk-install)** — Cross-surface updates now reuse identical host CLI probes within one run.

## 0.101.0 — 2026-12-20 — Reachability evals, update-all/reset commands, review capability gaps, and delivery-gate simplification pass

- **feat(maintainer)** — Maintainers can check a versioned review capability-gap matrix against the observed Claude Code built-in review commands.
- **feat(maintainer)** — The delivery gate can validate one review round report offline with the same parser the merge gate uses.
- **feat(install-status)** — Name the AGY migrate command in legacy status remediation, and report a current Cursor project with only host-owned cache drift as DRIFT instead of STALE.
- **feat(dhpk-install)** — Add dhpk-install update --all and npm run setup:update to update and verify every installed surface in one step.
- **feat(dhpk-install)** — Add dhpk-install update --reset to reinstall the latest dhpk and purge stale dhpk-owned caches, with --purge as the Cursor marketplace-cache opt-in.
- **feat(maintainer)** — The delivery gate requires a Simplification Pass record bound to the PR head when a develop PR changes 50 or more lines or 3 or more source files.
- **feat(maintainer)** — dispatch-preflight accepts an optional --changelog-file flag that validates a changelog fragment with the shared fragment rules.
- **feat(frontend-reviewer)** — The reviewer skips its bare-AJAX, `var`, `// @ts-check` anchor and size checks only when the caller supplies lint output covering the relevant rule for the changed file on this diff.
- **feat(agents)** — The version-matrix reviewer now reports Composer constraints, CI matrix keys, and PHPUnit suites from a bundled snapshot script.
- **feat(hooks)** — Require Sonnet or higher for explicit model overrides on tdd-guide, doc-updater, refactor-cleaner and build-resolver dispatches.
- **feat(skills)** — Run six OpenSpec artifact checks locally with a read-only script or follow the manual procedure.
- **feat(benchmarks)** — Add Codex support to the reachability evaluation.
- **feat(benchmarks)** — Add Grok Build support to the reachability evaluation with a required cell cap.
- **feat(benchmarks)** — Adds per-section leave-one-out arms and coverage declarations to the reachability benchmark.
- **feat(benchmarks)** — Add deterministic consumer tasks and section coverage reports for implementation dispatch and flow-drive.
- **feat(skills)** — Validate UI/UX audit URLs and report slugs before browser capture or report creation.
- **fix(maintainer)** — Skip machine path checks for removed acceptance criteria.
- **fix(benchmarks)** — Resolve the legacy Cursor CLI from its version directory and reject incompatible binaries during preflight.
- **fix(maintainer)** — The reachability packaging test now matches path segments, so unrelated files with reachability in their name no longer fail it.
- **fix(maintainer)** — Explicit test selections now prebuild on-demand packages when a selected suite requires them.
- **refactor(agy-install-path)** — Derive AGY install-path matching and the release rehearsal target from the path contract.
- **refactor(install)** — Record directory-alias journal ownership in ownedPaths and scope receipt conversion bindings with one predicate.
- **refactor(install)** — Refuse receipt-owned managed files over the shared 128 MiB byte budget, and fail Claude skill-tree walks deeper than 8 levels or over 500 entries.
- **refactor(install)** — Report blocked Claude directory-symlink remediation with the publisher errors array and drop the extra reason field from CLAUDE_PLUGIN_STATE_UNKNOWN.
- **refactor(install)** — Share one Claude plugin settings-chain reader across project sync, host observation, and install status.
- **refactor(install)** — Compute the .claude/skills directory-alias finding once per Codex sync run.
- **refactor(claude-marketplace)** — Discover Full Plugin libraries from JavaScript and shell references while preserving the existing package contents.
- **docs(install)** — Document the Claude CLI update route, AGY migrate and default source fallback, and that Codex status does not report COMPATIBILITY_PROJECTION_STALE.
- **docs(skills)** — Name the Implementation Pipeline simplification step Simplification Pass in the flow-drive and code-simplify skills.
- **docs(issue-analyze)** — Require brief acceptance criteria to account for manifest and projection changes when canonical sources change.
- **docs(flow-guide)** — Include the verifier receipt schema and requirements in the subagent prompt template.
- **ci(ci)** — Enforce an 8192-byte SKILL.md ceiling and require existing oversized skills to lower or remove their allowances as they shrink.

## 0.100.0 — 2026-12-18 — Agent Brief path checker, legacy globals sync check, and skill and agent guidance slimming

- **feat(agents)** — Agent validation now checks that declared verdicts are placed first in the reply.
- **feat(deploy-list)** — Add self-contained --help output for deploy-list and remove duplicated CLI guidance from its skill instructions.
- **feat(skills)** — Add a read-only check that compares ESLint legacy globals with ambient declarations.
- **feat(maintainer)** — Reject absolute home-directory paths in Agent Brief action fields so a brief stays runnable from any checkout.
- **fix(agents)** — doc-updater delegates the authority map to doc-maintain's canonical owners table with corrected flow-guide route paths.
- **fix(agent-traps)** — Gate iOS security-reviewer PHI and PDPA trap rows behind a health-data trigger so non-health apps are not failed for missing PHI controls.
- **fix(skills)** — Align PHP/Yii skill reference wording for `strcasecmp`, dependency-seam fakes, and the code-reviewer Yii trap SQL-injection route.
- **fix(skills)** — repo-verify states evidence-snapshot reuse inline instead of linking to GitHub.
- **refactor(agents)** — Simplify seven agent instructions by removing repeated rules while keeping their unique guidance in the canonical sections.
- **refactor(agent-traps)** — Build-resolver skeleton stop conditions now point at execution-policy-kernel Loop limits instead of restating the Anti-Loop report contract.
- **refactor(agents)** — Share CLI backend and dispatch contract rules across native CLI agents.
- **refactor(flow-drive)** — Remove dhpk delivery-gate `HEAD:` requirement from chained verification steps in the flow-drive skill.
- **refactor(flow-guide)** — Trimmed implementation dispatch guidance to point to its owning code and policy contracts.
- **refactor(skills)** — Internal change-verdict skill prose consolidates read-only authority into one section.
- **refactor(skills)** — Compress Laravel major reference files to version-floor bullets and upgrade-trap deltas without changing routed guidance.
- **refactor(skills)** — Fold overlapping Laravel 10 and 11-12 PHP skill references into laravel-version-checks and point 7-4 mixed-floor 8.x rules at feature-catalog.
- **refactor(skills)** — Shorten Swift reference docs by dropping full NoteStore and ProfileLoader listings while keeping trap guidance and minimal snippets.
- **refactor(python)** — Python static-check reference now includes a copy-paste Ruff `select` block aligned with language.md rules.
- **refactor(rules)** — Deduplicate shared workflow rules and point maintainers to their owning guidance.
- **refactor(skills)** — Slim flow-guide SKILL.md by pointing route and host contracts at their code owners and moving the per-action reference load map into a shipped reference file.
- **refactor(skills)** — Move git-smart-commit fallback commit-message format to a shipped reference and slim SKILL.md.
- **refactor(skills)** — Moved issue-analyze verdict rubric and investigation tool table into references/verdict-assessment.md to slim SKILL.md.
- **refactor(swift)** — Shipped SwiftLint config now pins all four force-operator rules to error and the swift language reference defers to them.
- **refactor(vue-2-notes)** — Trim the vue-2-notes skill to reactivity caveats and cite eslint-plugin-vue rules for Options API patterns removed from the body.
- **ci(ci)** — Check agents/INDEX.md table rows against on-disk agent files and require each Model cell to start with that agent's frontmatter model.
- **ci(ci)** — Fail CI when a skill reference Markdown file is not mentioned by other harness Markdown.
- **ci(ci)** — Validate section pointers after Markdown paths against headings in the referenced file.
- **ci(ci)** — Fail `catalog.js --check` when `skills/INDEX.md` drifts from `manifests/distribution-inventory.json` or links to missing `SKILL.md` files.
- **ci(ci)** — Validate trap-sheet reachability and inventory coverage in validate-agents, and add the module-id to sheet-id map to trap-sheet-loader.

## 0.99.0 — 2026-12-18 — Explicit-user-request skill guards, extended writer roles, and a 10 s per-file test duration budget

- **feat(claude)** — Enforce explicit-user-request description and opening-body guards in `reduceSkillFrontmatter` when stripping `disable-model-invocation: true`, add the canonical guard phrases to `create-pr`, `flow-drive`, `git-worktree`, and `lesson-learn`, and replace the live Markdown read in `tests/claude-directory-reduction.test.js` with fixture tests.
- **feat(hooks)** — Extend `scripts/hooks/_lib/writer-roles.txt` with the remaining seven native writer roles (`quick-worker`, `docs-writer`, `doc-updater`, `refactor-cleaner`, `e2e-runner`, `harness-reviser`, `build-resolver`) and their `dhpk:`-prefixed aliases.
- **feat(ci)** — Add a 10 s per-file test duration budget enforced by the duration validators, with a reasoned allowlist for existing slow test files.
- **fix(agents)** — Fix contradictions, stale CLI baselines, consumer-repo leaks, and duplicate terminal-evidence footers across `agents/` and `agent-traps/`.
- **fix(skills)** — Fix stale section pointers, factual errors, consumer-repo leaks, and five unreferenced orphan files in `skills/`.
- **refactor(agents)** — Prune 15 generic textbook trap sheets (promoting vacuous negative test guidance to `agents/code-reviewer.md`), drop duplicate worked examples/error tables, and slim stale prose in `agents/INDEX.md`.
- **refactor(skills)** — Prune four generic PHP textbook reference files and boilerplate example from `skills/php/`, fix `skills/php/SKILL.md` links, and restrict `strcasecmp()` in `skills/yii1/` to ASCII identifiers.
- **docs(ci)** — Document how to refresh `tests/_lib/test-durations.json` with `node scripts/ci/regenerate-test-durations.js --run <run-id>` in `docs/maintainer/ci-test-selection.md`.
- **docs(skills)** — Add generic test-writing rules to tdd-workflow: four Rejection Checklist entries, vetting a template test before copying it, choosing the cheapest covering seam, and shared-fake guidance.
- **test(ci)** — Stop the Codex projection tests from asserting the wording of shipped Markdown; the description placement test now runs the generator on a fixture agent.
- **test(install)** — Extract formatGitignoreSuggestion so consumer gitignore tests exercise formatting and lifecycle assertions in-process.
- **test(install)** — Move the consumer gitignore suggestion check into its own module with an injectable timeout so its timeout test no longer waits on a stub sleep.
- **ci(ci)** — Allowlist `pretag-suite-evidence.test.js` under the 10 s per-file test budget; it measured 10.5 s on CI before it had a duration-table entry, which failed shard verification for pull requests that selected it.
- **ci(ci)** — Detect `spawnSync` and `execFileSync` calls targeting `sleep` or `/bin/sleep` as `fixed-wait` hits in `validate-test-patterns` and record the three existing hits in the allowlist (#2136).
- **ci(ci)** — Run the test-pattern ratchet and the test-duration budget validators in the `preflight` job on every plan mode, so a pull request that adds a fixed wait or a slow test is checked even when the plan does not select the validator's own test.
- **ci(ci)** — Regenerate `tests/_lib/test-durations.json` from full CI run `50196970442` (`5f6388eb12177532084895aeacb6adccdf6cbbcd`, 434 entries), remove three stale allowlist entries now under 10 s (`credential-path-construction.test.js`, `pretag-suite-evidence.test.js`, `run-agy.test.js`), and allowlist four files now over 10 s (`credential-find.test.js`, `credential-tar-cp.test.js`, `dhpk-cli.test.js`, `harness-facade-cli.test.js`) in `tests/_lib/slow-test-allowlist.json`.
- **ci(ci)** — Add `validate-test-patterns` ratchet that fails when tests gain fixed waits, wall-clock upper bounds or live reads of shipped Markdown beyond the committed allowlist, and when an allowlisted count can be lowered.

## 0.98.0 — 2026-12-17 — AGY 1.5.32 install path, install-status remediation fixes, and flow-drive spec delivery

- **feat(flow-drive)** — One `flow-drive` invocation now completes a confirmed specification that is split into dependent tickets (GitHub issues, local Markdown tickets, or an OpenSpec `tasks.md`), or a named subset of them, in dependency order.
- **fix(shared-projection)** — Report missing or modified receipt-owned shared skill files from status, plan, and verify, and return that reason with a recovery step from codex-sync update.
- **fix(claude-duplicate-remediation)** — Report a .claude/skills directory symlink to .agents/skills during codex-sync, and convert it to per-skill links only when explicitly applied.
- **fix(install)** — The 0.69.x transition remediation and a STALE_RECEIPT update result name a command that release accepts, including --migrate and a shell-quoted project directory.
- **fix(agy-install-path)** — Install the AGY plugin at ~/.gemini/config/plugins/dhpk, where AGY 1.5.32 loads it, and report a receipt-owned install left at the AGY 1.4.12 path as drift.
- **fix(install-status)** — Cursor CACHE_DRIFT now says the stale marketplace copy loads beside project skills, and tells you to update or uninstall that plugin in Cursor because dhpk cannot refresh the cache.
- **fix(ci)** — Enforce the installer-closure child_process import allowlist inside scripts/ci/check-installer-modules.js so check:generated rejects unauthorized imports locally.
- **fix(ci)** — Reject `changelog.d/*.md` fragments missing a trailing newline in `validate-changelog-fragments.js` so MD047 violations fail immediately.
- **fix(package)** — Select shipped `scripts/lib/*` modules by runtime `require()` reachability and explicit entrypoints instead of a denylist, preventing unreferenced CI/maintainer libraries from leaking into Plugin packages.

## 0.97.0 — 2026-12-16 — Duration-based test shards, light or full CI plans, and release evidence reuse

- **feat(review)** — Require test-value review against the tdd-workflow rejection checklist and add a maintainer command to report which added test cases pass on base (#2035).
- **fix(fix)** — Stop the Agent Brief checker from rejecting a system path such as /bin/true as a documentation library id.
- **ci(ci)** — Warn instead of fail when a test file goes over 90 seconds on a shard whose other files ran at least 1.75 times slower than the duration table says.
- **ci(ci)** — Place test files into shards by measured duration from a committed table that one command regenerates from a full CI run, and run the full plan on 12 shards.
- **ci(ci)** — Run the doc-routing and agent-guidance validators in CI Preflight for light and full plans, checking commit attribution on non-bot pull requests into develop.
- **ci(ci)** — Let the local pre-tag source gate accept the release PR's Full-Suite Evidence through the shared CI evidence checker on a clean checkout and run the local suite otherwise.
- **ci(ci)** — Let the tag-triggered Release workflow accept the release PR's passing full-suite CI run for the identical tree and run the suite in shards otherwise, record the tested tree in the CI plan and shard reports, and fail a test that reads the history of the checkout it runs in.
- **ci(ci)** — Fail pull-request CI when one test file takes over 90 seconds or a per-file timeout is raised or added, warn on a shard over 150 seconds, and split the delivery gate suite into four topic files.
- **ci(ci)** — Plan CI as light or full from the changed paths alone, drop the pull-request classification and the selected mode, and let the delivery gate accept a validators-only local run for a light plan that it recomputes from its own checkout.

## 0.96.1 — 2026-12-16 — Consumer probe reliability and dhpk-lite listing status fixes

- **fix(install)** — The consumer probe now gives each Host canary 120 seconds instead of 30, so a normal model turn no longer ends as `PROBE_TIMEOUT`.
- **fix(install)** — The consumer probe now passes a canary whose output names every public skill in the usage catalog, so a translated catalog header no longer fails a working install.
- **fix(docs)** — The README and installation documents now state that `dhpk-lite` is `NOT_PUBLISHED` in the official Claude Plugin Directory and point to the Full Plugin install commands.

## 0.96.0 — 2026-12-15 — Adds dhpk project claude|codex agent-safety projections with config merge, launcher GitHub App tokens, quick-worker default routing, Explore lookup dispatch, and related-scope delivery evidence, and speeds up hooks, the statusline, CI validators, and the publish gate.

- **feat(delivery-gate)** — Accept a local run of the related test files as delivery evidence when the latest successful CI run at the PR head published a full-mode plan.
- **feat(dispatch)** — Route multi-step lookups, log FAIL lines and issue or PR state checks to Explore, and omit model when dispatching a role that has a Role Default.
- **feat(launcher)** — Mint a short-lived GitHub App token in dhpk run when GH_TOKEN is granted on both env lists, and pass only that token to the agent instead of the parent GitHub tokens.
- **feat(dispatch)** — Fast-worker host detection uses live-observed Codex, Cursor, and AGY environment signals only.
- **feat(cli)** — Add print-only `dhpk project claude` to project agent-safety policy into Claude Code sandbox settings.
- **feat(packaging)** — Add print-only dhpk project codex that projects agent-safety protected paths into a Codex permissions profile.
- **feat(cli)** — Add `dhpk project claude|codex --write PATH` to merge agent-safety projections into existing host config without dropping unrelated keys or Codex comments.
- **feat(dispatch)** — Route mechanical edits that pass the quick-worker admission gate to quick-worker by default instead of only when explicitly named; a BLOCKED result is re-dispatched once to fast-worker.
- **fix(packaging)** — Remove dead local helpers and unify fail-closed symlink and traversal-cycle guards across Projection publishers, asset inventory, and project sandbox configuration.
- **fix(release)** — The local pre-tag package gate validates a bytecode-free export of the Portable Core package, so bytecode cached by a running session no longer fails it; CI still validates the real directory.
- **fix(skills)** — Add Manual Procedures for change-verdict risk mode and lesson-learn session extraction so the Directory Plugin no longer tells the agent to run a script it does not ship.
- **fix(release)** — Fail a pull request into main whose head lacks the promoted CHANGELOG section for the manifest version, so a release PR can no longer merge without its bump commit.
- **refactor(hooks)** — Drop the unreachable validated-literal-paths detail from the ambiguous-read block message; no allow or block result changes.
- **perf(hooks)** — Eliminate redundant Python, Git, and shell subprocesses across hook payload extraction, post-edit advisory, pre-Bash trivial dispatch, and statusline rendering.
- **perf(release)** — The publish gate runs the package gate before the source gate and skips the source gate when the package gate does not pass, so a package failure no longer costs a full repository test run.
- **perf(statusline)** — Skip the untracked-file scan in the statusline git status call, build the default reference index once per process, copy only listed files in the gitignore test, and generate the dhpk-run RSA key on first use; statusline output is unchanged.
- **docs(agent-safety)** — Record ubuntu-26.04 CI srt probe results, including user namespaces, AppArmor, and runtime port probe status, in agent safety projections.
- **ci(ci)** — Eliminate per-file git show loops, temporary build-check materialization, repeated reference/guidance walks, and duplicate fixpoint snapshots across CI and validators.
- **ci(ci)** — A develop full plan now requires the macos-installer job only when a changed path belongs to a hooks, installer, or resource owner; the main base, an unavailable diff, and any path with an undecidable owner still require it (#2012).

## 0.95.0 — 2026-12-13 — Adds dispatch preflight, delivery evidence v2, and dhpk run under SRT, repository-scoped agent tokens and port-aware projections, expands guard-review enforcement and install-verify, and hardens Agent Brief lint, commit-target checks, and delivery gates.

- **feat(agent-safety-policy)** — Publish a versioned policy specification, a pure reference resolver, and a shared conformance suite for tool-independent implementations.
- **feat(agent-token-helper)** — Add a helper for minting a repository-scoped GitHub App token and document maintainer setup.
- **feat(maintainer)** — Flag unresolved decision phrases in open Agent Brief acceptance criteria and correction additions before marking issues ready-for-agent.
- **feat(maintainer)** — Check Agent Brief evidence, failure modes and deliverable scope, and require passing briefs or a dated exemption for issues closed by feature PRs into develop.
- **feat(check-paths)** — Add `dhpk check paths` to list protected paths in a workspace and optionally its reachable Git history.
- **feat(codex-install)** — Emit a shared preview-only three-step remediation block across `codex-sync`, `dhpk-install status --strict`, and `dhpk-install verify` when native `dhpk@dhpk` conflicts with a project-local `codex-sync` receipt.
- **feat(dhpk-install)** — Report `consumerGitignoreLines` in `codex-sync` and `cursor` `plan`/`install` JSON and print unignored suggestions in text output without writing `.gitignore`.
- **feat(context-reset-advisory)** — The Context Reset advisory now defaults to 400,000 prompt proxy tokens.
- **feat(cli)** — Require delivery evidence v2 with at most two review rounds, first-round brief coverage and final approval at the PR head.
- **feat(cli)** — Add `dhpk run [--agent NAME] -- <cmd...>` to launch commands under srt with freshly projected settings and a restricted environment.
- **feat(maintainer)** — Check each effective Agent Brief before dispatching batch workers and refuse issues with missing or defective briefs.
- **feat(pre-commit-hooks)** — Add a standalone POSIX git pre-commit runner and installer that passes staged paths to sorted checks and chains existing hooks.
- **feat(guard-governance)** — Promote ADR 0037 and Guard Review to L2/L3 enforcement across brief validation, local Agent/Task hooks, cross-guard regression tests, and session-diff tooling.
- **feat(install)** — Add opt-in Host canaries to `dhpk-install verify --consumer-probe` with redacted per-surface results.
- **feat(dhpk-install)** — Add read-only top-level `dhpk-install verify` (`dhpk.consumer-verify.v1`) with opt-in `--expect-project-surfaces` and disambiguate it from `<surface> verify`.
- **feat(install)** — Add a read-only upgrade plan to dhpk-install verify, with ordered remediation, host-side steps, and structural migration flags.
- **feat(dhpk)** — Add manager-neutral module checks for staged changes and CI ref ranges.
- **feat(cli)** — Add `dhpk project srt --print` and profile-only `runtimeRead` grants for sandbox runtime files.
- **feat(project-srt)** — Preserve port restrictions from both policy and profile in `dhpk project srt` network settings.
- **feat(xcode-tooling)** — Let the Swift pre-commit gate skip its build and tests when a consumer Pass Receipt matches the staged tree of a plain `git commit`.
- **feat(xcode-tooling)** — Allow the Swift pre-commit gate to run or skip selected test targets for Xcode and SwiftPM projects.
- **fix(agent-brief-check)** — Key the agent-brief-check concurrency group by issue number and label name so adding several labels at once no longer cancels the `ready-for-agent` brief check.
- **fix(agent-safety-policy)** — Resolve missing policy files and new paths through their deepest existing ancestor instead of failing closed on ENOENT.
- **fix(issue-analyze)** — Include Failure modes in the Agent Brief template so it covers all required lint fields.
- **fix(install-status)** — Suppress canonical-checkout-only Shared Project Projection duplicate groups and emit a non-drift notice when `projectRoot` resolves to the dhpk source checkout.
- **fix(claude-plugin-provision)** — Accept the portable-core plugin catalog (`dhpk.portable-core-package.v1`) and `"skills": "./skills/"` manifest in `readVerifiedClaudePluginCatalog`.
- **fix(install-status)** — `dhpk-install status` now explains every codex-native ABSENT result with a notice naming the Codex CLI probe outcome and prints the probe status and working directory in the text report.
- **fix(hooks)** — Resolve a directory variable when the same command assigns its absolute path, while blocking other unresolved commit targets.
- **fix(commit-hooks)** — Skip module checks when Git cannot resolve a literal commit target to a work tree, so commands that create a repository and commit in one step can run.
- **fix(consumer-probe)** — Consumer verification now requires the flow-guide help catalog header in Host output.
- **fix(cli)** — Ignore closing keywords in inline code and fenced code blocks when checking issue briefs for pull requests.
- **fix(cli)** — Check briefs for the branch issue and all local issues on closing or "Part of" lines, and block issue-free PRs unless exempt.
- **fix(directory-plugin-runtime)** — The Full Plugin package no longer ships dhpk-install-consumer-verify.js and dhpk-install-status-remediation.js (512 -> 510 files), and a test now requires every scripts/lib/dhpk-install-*.js to be build-only.
- **fix(maintainer)** — Check the latest trusted full brief and every later correction, flag missing correction headings and verify removed acceptance criteria against the original checkboxes.
- **fix(hooks)** — Judge git grep --no-index and --untracked with count or file-list flags (-c, -l, and long forms) through the git adapter instead of falling through to the plain grep reader.
- **fix(install)** — The project install lock can wait a bounded time for a live owner (`DHPK_INSTALL_LOCK_WAIT_SECONDS`, default 0, at most 3600), and its failure message names the owner pid, the setting, and the re-run action.
- **fix(install)** — Default `DHPK_INSTALL_LOCK_WAIT_SECONDS` to `30` seconds (explicit `0` still fails at once) so concurrent Codex and Cursor installs wait briefly for a live lock owner.
- **fix(hooks)** — Resolve same-command absolute directory assignments followed by safe literal suffixes when locating git commit targets.
- **fix(marketplace-catalog)** — Raise the common marketplace catalog ceiling to include its current entry count.
- **fix(cli)** — Return exit code 2 from dhpk check when missing dependencies skip applicable module checks while keeping PreToolUse warnings non-blocking.
- **fix(pre-commit-hooks)** — Module pre-commit hooks check staged, tracked worktree, and untracked candidate files for non-plain commits.
- **fix(hooks)** — Treat quoted-delimiter here-documents fed to python3, python, or node as inline code strings in both scanners, including with runner arguments, pipe tails, and neighbouring segments.
- **fix(credential-read)** — Allow validated relative glob reads in pipelines and other commands while still checking remaining targets and segments.
- **fix(version-diff)** — `scripts/version-diff.sh` now finds the owning package manifest in the installed `dist/plugin` layout, reports an unavailable changelog excerpt plainly, and exits non-zero naming the searched paths when no manifest is reachable.

## 0.94.0 — 2026-12-10 — Adds agent model floor guard and session-start batch-ledger classification, hardens delivery gates and the bash guard, expands issue-analyze intake modes, and improves CI, hooks, and maintainer tooling.

- **feat(hooks)** — Add a PreToolUse guard on Agent and Task that blocks a `fast-worker`, `qa-executor`, or `smoke-tester` dispatch whose explicit `model` is not `sonnet`, `opus`, or `fable`, and names the fix (omit `model` or pass an allowed one). An absent `model` passes, and the guard is silent under the minimal hook profile. The prose floor in the tier map stays for minimal and for hosts without PreToolUse Agent matching.
- **feat(maintainer)** — Bind the delivery evidence test log to the head commit. tests/run-all.js now prints `HEAD: <sha>` (marked dirty on an unclean tree) before its summary, and the delivery gate blocks with exit 2 a local log that has no HEAD line, names a different commit than `--head`, or is marked dirty, for both the `PASS: N/N` and `VERDICT: PASS` forms. A `VERDICT: PASS` chain must print the same line itself. Logs produced before this change need a rerun.
- **feat(maintainer)** — Block the delivery gate with exit 2 before any other validation when its own script or scripts/lib/content-fingerprint.js differs from the PR base branch on GitHub, so a checkout behind develop can no longer apply old rules silently.
- **feat(ci)** — Report the file count against the 512-file limit in `validate-directory-plugin` and in the core package result of `verify-platform-packages` (`fileCount`, `fileLimit`, `warnings`), emit a `file-budget-headroom` warning when 8 or fewer files remain, and name the ADR-0051 reference-sharing remedy when the limit is exceeded.
- **feat(flow-drive)** — Add a post-deploy read-only fact gathering row to the Dispatch by task kind table, routed to `Explore` on a small model with a command allowlist and the verdict kept in the main context.
- **feat(skills)** — Add the explicit Issue Intake modes intake, clarify, brief, and decline to issue-analyze; each runs alone, asks for confirmation before writing labels or comments, and the skill maximum authority is now external-write while the default and --triage stay read-only.
- **feat(orca-worktrees)** — Configure new Orca worktrees to install dependencies and copy gitignored project settings.
- **feat(hooks)** — SessionStart now classifies each Batch Ledger as malformed, finished (no listed branch exists), or open from local information only, and names the fix in the line it prints (#1848).
- **feat(ci)** — Make validate-js-guardrails statically reject a top-level tests/*.test.js that does not require ./_lib/tinytest and call run('<suite>'), so a missing summary line is caught before the full test run.
- **fix(bash-guard)** — Honor literal Git pathspecs during piped-reader analysis and block protected paths they select.
- **fix(bash-guard)** — List the pasteable exclusion arguments for the default and configured credential patterns when a recursive rg or grep over a tree too large to scan is blocked; omit the list for wildcard-only or control-character patterns, and accept trailing-slash patterns by name (#1812).
- **fix(delivery-gate)** — The delivery gate now validates the local verification log summary before accepting PASS evidence.
- **fix(delivery-gate)** — Include scripts/lib/bounded-filesystem.js in GATE_SOURCES and lock the delivery gate's local require closure with a test.
- **fix(hooks)** — Add a qa-executor / smoke-tester sonnet row to the model-economics tier map and add a never-haiku clause for qa-executor and smoke-tester to the SessionStart dispatch delta (#1809).
- **fix(ci)** — Add a fallback Ubuntu archive apt source when a hosted runner starts without one, and keep the retry for other apt failures, so the ripgrep installation in the shared test-environment action no longer fails on such a runner.
- **fix(test-runner)** — Check the pinned markdownlint-cli2 version before running dependent test suites.
- **fix(hooks)** — Keep dirty writer worktree advice on the coordinator's Agent/Task result so it cannot replace a subagent's final report; skip background launches and inspect the isolated worktree path when available.
- **docs(agents)** — State in the qa-executor and smoke-tester contracts that they have no MCP tools, so DB and server-log verification stays with the caller, and add caller-verification keys to both return formats.
- **ci(ci)** — Check the Agent Brief when an issue is labelled `ready-for-agent`, and move the label back to `needs-triage` with a comment when the brief has defects.

## 0.93.0 — 2026-12-08 — Adds main-session telemetry shares, context-reset and writer advisories, batch ledgers, Flow Drive main-context edit bounds, and hardens delivery gates, concurrent test-run locking, and maintainer tooling.

- **feat(flow-guide)** — Add batch ledgers and user-controlled context resets at multi-task phase boundaries, with hook pointers to unfinished ledgers.
- **feat(flow-drive)** — Tell the orchestrator to run consecutive decision-free steps as one command ending in a one-line PASS or FAIL verdict, in Flow Drive and the shared implementation-dispatch reference.
- **feat(flow-guide)** — Route unknown-size CLI worker follow-ups through cold dispatches and advise maintainers when sending worker messages.
- **feat(hooks)** — Add a main-session prompt-size advisory that suggests a Context Reset at a phase boundary.
- **feat(flow-drive)** — Bound the main-context edit exception in Flow Drive and the execution policy dispatch table: once an implementation worker owns a change, review findings, failed verification or CI, and merge conflicts go back to a worker as one fix-spec (ADR-0050).
- **feat(hooks)** — Run an available non-pinned ShellCheck locally and label its findings as advisory.
- **feat(telemetry)** — Add a main-session section to the dispatch telemetry report with each parent session's turns, prompt and output tokens, peak prompt, cost and its share against its sub-agents, including text output and --merge support.
- **feat(hooks)** — Add a SubagentStop advisory for dirty writer worktrees, with normalized shared writer roles and the main project's hook profile.
- **fix(delivery-gate)** — Allow the read-only delivery gate to validate draft PRs while requiring them to be marked ready before execution.
- **fix(maintainer-tooling)** — Improve worker completion guidance, delivery metadata generation, and maintainer command help.
- **fix(test-runner)** — Prevent concurrent full runs in one checkout, keep lock files out of temporary and shipped package trees, and show the lock path in contention errors.
- **fix(telemetry)** — Explain why main-session shares are incomplete, document when corrupt parent sessions are omitted, and require older JSON reports to be regenerated before merging.
- **fix(telemetry)** — Mark main-session shares incomplete when corrupt transcript lines were dropped, word the share marker as measurement incomplete, and make --merge reject an orchestratorShare that contradicts its own counters.
- **fix(verify-handoff)** — Document the required committed receipt head SHA in verify-handoff help output.
- **refactor(hooks)** — Remove the unwired SubagentStop quality script and its `subagent_quality_gate` option.
- **docs(flow-guide)** — Document just-in-time PR opening for serial-merge batches, require writers to write the handoff receipt, and replace the failing `gh issue view --comments` command with `--json comments`.

## 0.92.0 — 2026-12-07 — Adds strict YAML frontmatter validation, tightens working-tree review and committed handoff verification, and documents Bash write policies with glossary cross-links.

- **feat(validators)** — Add a strict YAML frontmatter validator so skills and agents that hosts would silently skip fail CI.
- **fix(diff-review)** — Include untracked, non-ignored files in the captured scope of working-tree reviews so new files are no longer silently skipped.
- **fix(cli-dispatch)** — Add a committed-delivery mode to the worker handoff verifier so clean-checkout verification cannot run against an uncommitted writer tree.

## 0.91.0 — 2026-12-05 — Hardens the Bash guard with production SSH policy, worker write limits, process-termination blocks, and structured inspection records; derives stacks Python hook closure; and improves CI runner recovery plus local markdownlint validation.

- **feat(bash-guard)** — The Bash guard now refuses process matching and broad termination commands, allowing only a single literal positive PID with the default signal.
- **feat(bash-guard)** — Guard inspection now exposes structured redirect and unmodelled-wrapper context and verifies wrapper fastpath parity.
- **feat(worker-edit-mechanism)** — The Bash guard blocks visible worktree writes from Claude Code fast-worker and tdd-guide roles and reviewers track authorized shell-write exceptions.
- **feat(fast-worker)** — Require worker pre-existing or unrelated failure claims to cite a resolved merge-base or target-branch SHA, the same command, and a matching failure (or report `cause unverified`).
- **fix(test-harness)** — Raise the pre-bash guard suite timeout floor after its adversarial matrix reached 94% of the default CI budget under runner contention.
- **fix(bash-guard)** — Refuse writes and unclassified commands over SSH to configured production hosts while allowing recognized read-only queries.
- **fix(guard)** — Blocked literal glob reads now include validated safe file paths when bounded expansion can prove them.
- **fix(validation)** — Run pinned markdownlint-cli2 locally through npm run validate using the same CLI version, .markdownlint.json rules, and .markdownlint-cli2.jsonc globs as hosted CI.
- **test(test-runner)** — Attribute dirty-working-tree preconditions (with dirty paths) at the head of `check:generated` and in the `npm test` summary instead of reporting unbuilt on-demand package suites as failures.
- **ci(stacks-package)** — Stacks packages now derive shared Python hook dependencies and smoke-check the packaged command gate.
- **ci(ci)** — Recover runner-starved CI runs with a bounded full-run retry while keeping required job evidence fail-closed.

## 0.90.0 — 2026-12-04 — Restores shipped execution-policy kernel rules, adds reachability eval and maintainer route index, hardens hook Python isolation, and tightens project sync and consumer bundle paths.

- **feat(docs)** — Add a "Where to look" route index to AGENTS.md, maintainer leaf docs for CI test selection and release-eligible packages, and a real --help for scripts/ci/ci-plan.js and scripts/build/build.js.
- **feat(benchmarks)** — Add benchmarks/reachability, a repeatable leave-one-out eval that finds AGENTS.md route-index, kernel and SessionStart dispatch lines the weakest supported model no longer needs, with a baseline calibration gate, credential redaction, and coverage-aware verdicts per host.
- **feat(telemetry)** — Exclude scratchpad writes from dispatch edit counts and document QA model requirements.
- **fix(docs)** — Correct the model-economics tier table, replace numbered rule references with rule titles, add real --help to delivery-gate and verify-handoff, remove references to deleted docs, and add validate-agent-guidance checks for tier-table drift, numbered rule references, and false --help claims.
- **fix(flow-guide)** — Ship the anti-loop reference in the flow-guide policy bundle and make shared rule pointers resolve inside the bundle, so the kernel's reference links exist in consumer installs.
- **fix(docs)** — Add two always-injected SessionStart dispatch lines (never stash, checkout, reset, or overwrite changes you did not make; verify worker handoffs with verify-handoff) and the same handoff-verification line to the execution-policy kernel.
- **fix(rules)** — Restore the anti-loop stop rule, the 3-round review-loop ceiling, working-tree diff scope, and the never-stash-or-overwrite rule to the shipped execution-policy kernel with pointers to the flow-guide references, and stop shipping the maintainer-only dhpk-project-conventions rule in the Claude marketplace, Claude directory, and Cursor packages.
- **fix(hooks)** — Run the Bash hook command gate and the project-config and payload readers on its decision path in isolated Python mode (`-I`) so PYTHON* environment variables cannot change which code they import (#1703).
- **fix(hooks)** — Run hook Python in isolated no-site mode and fail closed on malformed standalone Git Gate payloads (#1723).
- **fix(install)** — Honor the selected Codex and Cursor project sync source and reject invalid source checkouts before planning, installation, or status.
- **fix(docs)** — Reword the never-stash rule in the execution-policy kernel and the SessionStart dispatch delta so an explicit user request to stash, reset, or overwrite changes the agent did not make gets a warning and a separate-worktree offer first, then compliance.
- **refactor(agent-guidance)** — Replaced mechanically enforceable agent prose with CI guardrails and pruned unstructured docs and rules validated by blinded ablation.
- **refactor(docs)** — Restore the GitNexus runbook as a code-trace select-tool reference with an `index:refresh` script, the maintainer issue-tracker doc, and the GLOSSARY Boundaries section; add shared-checkout and issue-tracker pointers to AGENTS.md; name the dist/ merge-conflict fix in generated-drift failure messages.
- **refactor(docs)** — Route small mechanical edits inline or to fast-worker; dhpk:quick-worker is used only when explicitly named, and the SessionStart literal-sweep hint is removed.
- **docs(flow-drive)** — Add a production diagnosability Specialist Reference that `flow-drive` loads when a change affects production behavior and the task requires designing how to verify it, and align ADR-0028's Specialist Reference wording with the glossary.

## 0.89.0 — 2026-12-03 — Portable Core becomes the Codex install surface, lesson-learn gains retro-correct retrospectives, and install status and history reporting tighten.

- **feat(portable-core)** — The Codex manifest in the Portable Core package carries the listing keywords that the retired plugins/dhpk manifest carried.
- **feat(lesson-learn)** — Lesson Learn now supports single-session and current-session retrospectives, audits repository guardrails and Repeat-Mistake Rules alongside session logs, enforces the four-level Enforcement Ladder with proof checks, and routes judgment rules by implementation-vs-review context pressure.
- **fix(install-history)** — Install History records a Host receipt that has no version and no state as absent instead of present.
- **fix(install-status)** — Install status reports a Codex binding to the retired plugins/dhpk path as legacy and names dist/plugin as the replacement.
- **refactor(distribution)** — The tracked Codex native package plugins/dhpk and the codex-native generator are removed; Codex installs dhpk from dist/plugin with `codex plugin add dhpk@dhpk`.

## 0.88.0 — 2026-12-03 — Bash hook bytecode cache, dedicated hook-replay test lane, and release verification hardening

- **perf(hooks)** — Bash hooks now cache Python bytecode in the plugin's `scripts/hooks/_lib/__pycache__`, cutting each command gate call from about 150-250 ms to about 50 ms.

## 0.87.0 — 2026-12-03 — Portable Core package for Claude, Codex, Cursor, and AGY

- **feat(portable-core)** — The Claude marketplace entries `dhpk` and `dhpk-stacks` now install from the Portable Core package (`dist/plugin`, `dist/stacks`); plugin names, skills, agents, and hooks are unchanged.
- **feat(portable-core)** — The Codex marketplace entry `dhpk` now installs from the Portable Core package (`dist/plugin`), which adds the `harness-setup`, `library-author`, and `opsx-apply-resume` skills for Codex users.
- **feat(portable-core)** — Cursor subagents in the Portable Core package now embed a subset of the execution-policy kernel (safety and authorization, completion boundary, evidence snapshots) with a pointer to the full policy, because Cursor CLI does not load plugin rules.
- **feat(portable-core)** — Add `npm run build`, which writes one Portable Core package (`dist/plugin/`, `dist/stacks/`) for Claude Code, Codex, Cursor, and AGY in a single pass; existing packages and marketplaces are unchanged until the parity gate and Host probes clear the move.

## 0.86.0 — 2026-12-02 — Adds failure-diagnose, doc-routing validation, bash-guard shape allowlist, and Guard Block recovery parsing in lesson-learn

- **feat(doc-routing)** — Add `validate:doc-routing`, which fails on unknown skill modes and on retired routes such as `code-trace` diagnosis, and fix the stale pointers it found.
- **feat(failure-diagnose)** — Add the `failure-diagnose` Method skill, which requires an executed Reproduction Check before naming a cause, and remove the `diagnose` mode from `code-trace`.
- **feat(bash-guard)** — Allow three exact command shapes the guard used to block: a clean glob read (`cat docs/*.md`), `cd /abs && git grep ... -- dir`, and a whole-command `python3 - <<'EOF'` script; the hook now uses the payload `cwd`.
- **fix(lesson-learn)** — Guard Block recovery now derives the read target from the blocked command when the refusal names none, and parses compound shell lines, so far fewer blocks are reported as unmatched.

## 0.85.0 — 2026-12-02 — Adds diff review, lesson-learn, Guard Block recovery measurement, and Flow Drive task-kind dispatch; raises CI baseline to Node 26

- **feat(Review and TDD skills)** — Add a read-only diff review with separate Standards and Spec findings, routed from change-verdict code mode. Agree on test seams before writing tests and favor integration tests through public interfaces.
- **feat(skills)** — Flow Drive dispatches work by task kind to native roles with an inline fallback and runs code changes through the Implementation Pipeline (test first, simplify, diff review, fix); code-simplify defaults to four parallel read-only angle agents and names a replacement for every finding.
- **feat(frontend-reviewer)** — Add cross-script-block scope, state-class specificity, row-insert layout, and re-position checks plus a Browser-only checks output line.
- **feat(skills)** — Measure Claude Code Guard Block recovery in `lesson-learn` with deduplicated monthly counts, outcomes, and recovery turns per reason.
- **feat(skills)** — Add the explicit-only `lesson-learn` skill, which extracts corrections, reminders, and tool errors from Claude Code and Codex session logs and proposes ranked, evidence-backed environment improvements.
- **fix(fast-worker)** — Fast Worker reports `Model/effort:` from Host-stated values only (`UNKNOWN` otherwise), and the configuration docs explain how the Host picks effort and how to check one dispatch.
- **fix(release)** — Release rehearsal records when Codex or Cursor consumers must run `--migrate` after a skill-selection change.
- **docs(bash-guard)** — Document how to write and run a multi-line scratch script from an explicit path.
- **docs(docs)** — Fix stale skill, script, and plugin references in documentation and drop external skill-set attributions.
- **ci(ci)** — Raise the CI Runtime Baseline (`.nvmrc`, CI and release workflows) from Node 24 to Node 26 to match local development; the consumer `engines.node >=24` floor is unchanged and no longer exercised by CI.

## 0.84.5 — 2026-12-01 — Local release gate no longer reports the Claude CLI temp dir as a TMPDIR leak

- **fix(tests)** — The test runner's temp-directory leak check ignores the Claude CLI's per-user temp directory, so the release gate no longer fails when `claude` is installed locally.

## 0.84.4 — 2026-12-01 — Bash-guard heredoc hint and consistent installer status discovery

- **fix(hooks)** — bash-guard names the inline runner, such as `python3`, when it refuses a here-document script fed to that runner, and suggests running the script from a file.
- **fix(install)** — Reuse a single Duplicate Discovery observation per Host so installer status diagnostics and aggregate evidence agree when skills change during a request.

## 0.84.3 — 2026-11-30 — Installer status, Claude duplicate remediation and shallow-checkout verification fixes

- **fix(agent-plugin)** — Tell linked Cursor installs to rebuild the generated Agent package when status detects version drift.
- **fix(install)** — Show the manifest used for the Standard Agent Plugin user version and explain fallback to the home Agent Plugin.
- **fix(install)** — Add a package-local Claude duplicate remediation command with explicit preview and apply modes; apply withdraws only receipt-owned Claude bindings through the projection journal.
- **fix(install)** — Explain when the plain-text Claude plugin listing cannot establish a project or local installation.
- **fix(codex-native)** — Report missing generated-input history as BLOCKED during native package verification instead of a false package failure.
- **fix(installer-routes)** — Align AGY and Standard Agent Plugin help and status guidance with their supported update routes.
- **fix(installer-migration)** — Forward project sync migration requests through the unified installer wrapper.
- **fix(install)** — Preserve receipt-recorded Cursor and Codex Sync skill selections in status and explain the Cursor opt-in for excluded agents.
- **fix(hooks)** — Keep stack module validation and activation in the dhpk-stacks SessionStart hook so the core package does not warn about modules it does not ship.
- **docs(code-reviewer)** — The JavaScript review trap sheet now flags negative tests whose fixture is rejected by an earlier guard and so never reaches the asserted path.

## 0.84.2 — 2026-11-30 — Status accuracy: Duplicate Discovery, Codex probes, legacy links, settings symlinks, and remediation for every non-current surface

- **fix(status)** — The Claude duplicate scan no longer counts shared projection trees as Claude skills, so unbound shared content and the plugin skill it mirrors stop reporting DUPLICATE_DISCOVERY.
- **fix(status)** — dhpk-install status now gives an update command for a Claude project binding that duplicates the enabled dhpk plugin, and manual remediation for other Claude duplicates, instead of an empty remediation list.
- **fix(status)** — Claude skill paths that resolve to the same physical directory, such as a user skill link to a user-level shared skill, count as one entry in the duplicate scan instead of reporting DUPLICATE_DISCOVERY.
- **fix(status)** — Give the codex-native `codex plugin list --json` status probe the same 30 s budget and `DHPK_CODEX_PROBE_TIMEOUT_MS` / `DHPK_CODEX_PROBE_TIMEOUT_SECONDS` overrides as the codex-sync plan provider check (milliseconds win), and report a timeout as the non-blocking `CODEX_PROBE_TIMEOUT` warning instead of a BLOCKED `CODEX_PROBE_FAILED`.
- **fix(status)** — Fix the Codex live skill-listing parser so codex-sync status finds the skills block on codex-cli 0.172.0 and groups namespaced entries by Skill Identity.
- **fix(status)** — A same-name collision between third-party or Codex system skills, such as two copies of a vendor skill in the user and project skill roots, is now reported under foreignCollisions with ownership and paths instead of DUPLICATE_DISCOVERY drift; only duplicates that involve a dhpk skill, plugin entry, or receipt keep the drift verdict, in both the baseline and live layers.
- **fix(status)** — Claude status and duplicate-discovery now read a symlinked user, project, or local settings.json through the link instead of blocking with INVALID_CLAUDE_SETTINGS, and report the specific cause when the link cannot be followed.
- **fix(status)** — Claude status no longer reports another project's project-scope or local-scope dhpk install for the current project when only the plain-text plugin listing mentions it.
- **fix(status)** — Stop `dhpk-install status` from reporting current Claude Code marketplace, plugin-cache, and `~/.cursor/plugins/local` links as `LEGACY_MIGRATED_LINK`; only the retired `plugins/dhpk-agent`, `plugins/dhpk-agy`, and `plugins/dhpk-cursor` package roots, `generated/`, and `.gemini/config/plugins` count as legacy.
- **fix(status)** — Every `DRIFT`, `STALE` or `BLOCKED` surface in `dhpk-install status` now carries at least one `remediation[]` entry that names a command that works today or a documentation section; the Claude plugin update is named as the host action `/plugin marketplace update dhpk` then `/reload-plugins`, never `dhpk-install claude update`. A guard test fails when a status diagnostic code has no mapping.
- **fix(status)** — Report a host project scope as installed only when that host has its own directory, receipt, or shared-receipt binding, so `.agents/` created by another host no longer makes `dhpk-install cursor status` or `codex-sync status` report a stale install.
- **docs(install)** — The install guide now explains that Claude Code keeps old dhpk versions in its plugin cache, how `orphaned` and `stale` in `dhpk-install status` read (only stale and not orphaned is `CACHE_DRIFT`), and that you remove orphaned versions with Claude Code, not dhpk.
- **docs(install)** — The install guide now explains how a marketplace-only user runs `dhpk-install` (absolute path or a symlink on `PATH`), since the marketplace install does not put it on `PATH`.
- **docs(marketplace)** — The Full Plugin README now has an Install section with the marketplace install lines, so `claude plugin validate --strict` no longer advises adding one.

## 0.84.1 — 2026-11-30 — Install-history, status, and Bash-guard fixes with package conformance and architecture consolidation

- **fix(install-status)** — Report a classification for each path recorded in a valid Asset Receipt.
- **fix(distribution)** — Fix nested project version advice, require dhpk-lite in package verification, and preserve filenames that extend SKILL.md during reference rewriting.
- **fix(install-status)** — Report unowned Codex and Cursor Project Sync collisions as blocked in status, with adoption guidance for each path.
- **fix(install-history)** — Reuse the shared Install History writer for asset installation when available, retain Python-only recording, and report legacy Host receipts as blocked.
- **fix(bash-guard)** — Writing .env templates uses the credential-policy exemption list, so .env.dist stays writable and .env.schema does not.
- **fix(install)** — Record recovery receipt versions from the selected Host in Install History.
- **fix(distribution)** — Fix published package links to nested skill references written relative to the package root.
- **refactor(bash-guard)** — Credential Verdict and Git Verdict read command-head code through one command_code interface.

## 0.84.0 — 2026-11-27 — Installation reliability: status inspection, boundary envelopes, asset receipts, and cross-Host duplicate discovery

- **feat(install-codex-sync)** — `codex-sync` now discovers the Shared Project Projection directly (ADR-0042), and `--update` retires unchanged receipt-owned Codex skill links or copies that the projection proves; a stale source-checkout projection keeps the copy and reports `COMPATIBILITY_PROJECTION_STALE`.
- **feat(dhpk-install)** — Replaced the static `NOT_RUN` placeholder in `dhpk-install status` with real read-only cross-scope and cross-Host (`--all`) installation inspection, dual-evidence Claude text-vs-JSON comparison (`VERSION_DRIFT` / `SOURCE_MISMATCH`), `--strict` exit semantics, and strict rejection of the ambiguous `codex` alias.
- **feat(install)** — check-duplicate-discovery.js reports Codex and Claude Duplicate Discovery in two layers, with each overlap's Skill Identity, path, and ownership class kept separate from the live Host verdict.
- **feat(install-assets)** — The standalone project-asset installer now records an Asset Receipt (`.dhpk-asset-receipt.json`) with source version and SHA-256 digests, classifies each destination as `updatable`, `unchanged`, `user-modified`, or `unmanaged-existing` through `--plan --json`, updates unchanged earlier snapshots without `--force`, adopts byte-identical pre-receipt files, and saves a timestamped backup under `.dhpk-asset-backups/` before `--force` overwrites differing files.
- **feat(install)** — Record de-identified, append-only install history JSONL entries across installation lifecycle entrypoints on a strictly best-effort basis.
- **feat(install)** — `--plan --json` on the Codex, Cursor, and AGY installers and `dhpk-install <codex-sync|cursor> plan --project-root` now reports a fail-closed receipt, journal, profile, or collision boundary as JSON with `verdict`, a stable `reasonCode`, the detected `receiptVersion` or `journalVersion`, `affectedPaths`, and structured `remediation` naming the `0.69.x` or `0.74.x` transition release, `--uninstall`, or `--recover`; plans exit 0 ready, 1 pending or collision, 2 blocked, and 64 only for argument errors.
- **feat(release)** — Extend release rehearsal to materialize the prior release tag baseline and verify cross-version upgrades, idempotent reruns, rollbacks, generated-to-dist marketplace migration, Cursor local links, AGY Package Receipt lifecycle, and dual-layer Duplicate Discovery.
- **fix(host-cli-probes)** — Codex, Claude, Cursor, and AGY probes now share one Host CLI probe runner that preserves inner exit codes and timeouts (exit 124), reaps timed-out process groups, and reports duration with bounded output tails.
- **docs(docs)** — Consolidate the cross-Host installation, migration, and verification matrix SSOT across English and Traditional Chinese guides and update harness-setup references for ADR-0038, ADR-0042, Asset Receipts, status inspection, --plan --json envelopes, release rehearsal, and Install History.

## 0.83.0 — 2026-11-26 — Bash guard, CLI, and release verification improvements

- **feat(bash-guard)** — Document safe read-only Bash forms, improve credential guard recovery hints, and allow non-content git diff --pathspec-from-file.
- **fix(hooks)** — Guard empty array expansions under set -u in command-inspect helpers for Bash 3.2 compatibility.
- **fix(hooks)** — Move heredocs out of command substitutions for Bash 3.2 compatibility and enforce in check-portability.
- **fix(cli)** — Handle --help, -h, and zero arguments with usage output and exit 0 in dhpk install and dhpk distribution.
- **fix(release-probe)** — Validate codex-native packages with verifyNativePackage and per-skill checksums in consumer-platform-probe.

## 0.82.0 — 2026-11-26 — Directory Plugin script-pointer cleanup, release PR notes, and Bash guard fixes

- **feat(release-creator)** — Write the promoted changelog section into the release PR body at creation, so the body needs no later edit that restarts CI.
- **fix(directory-plugin)** — Keep consumer-project script paths such as $PROJECT_DIR/scripts/release/publish-gate.js in Directory Plugin procedures, so the manual release procedure finds the project gate.
- **fix(directory-plugin)** — Replace Directory Plugin code blocks that ran an unshipped script, or a Manual Procedure written as a script, with a not-shipped note; disclose in the README what dhpk-lite runs and sends; block such pointers in the Directory Plugin gate.
- **fix(hooks)** — Name the cd cause and the git -C form when the Bash guard blocks a git read because the working directory is unknown.
- **fix(hooks)** — Stop the Bash guard from reading redirect targets as command operands, so a redirected git or search read is neither blocked by mistake nor allowed with its listing narrowed to the output file.
- **fix(release-creator)** — Resume watching the Release run after a transient GitHub API error, and report an unknown result without asking to publish again.

## 0.81.0 — 2026-11-25 — Harness verification gates, unified build-resolver, and Bash guard value-copy tracking

- **BREAKING(build-resolver)** — Replace python-build-resolver, rust-build-resolver, and swift-build-resolver with build-resolver; the retired names are not aliases.
- **feat(change-verdict)** — Identify the existing review entry as DHPK Change Verdict where supported and document how to select it in Claude Code, Codex, and Cursor.
- **feat(harness-reviser)** — Evaluate executable checks and existing rules before adding persistent guidance, and record why a distinct rule is necessary.
- **feat(openspec-artifact-guard)** — Require behavior changes and cross-module refactors to name a public test entry and observable result, while accepting ordinary prose and documented exemptions.
- **feat(opsx-apply-resume)** — Preserve failed or unavailable verification in resumable handoffs together with the next action.
- **feat(change-verdict)** — Resolve advisory reviewer recommendations from a reproducible Git diff and report the reviewers selected for the wave.
- **feat(flow-drive)** — Add advisory diagnostics after two validation failures with scoped native lifecycle state.
- **feat(flow-drive)** — Let projects pause supported edits after two validation failures until a targeted read-only diagnosis provides a verifiable next change.
- **feat(workflow-evidence)** — Require completion reports to link applicable checks to terminal evidence and standardize evidence rebuttals across high-risk agent trap sheets.
- **fix(codex-sync)** — Retire the unchanged receipt-owned Change Verdict copy when the source checkout already has the current managed portable skill, preserving conflicting or third-party assets.
- **fix(claude-marketplace)** — Package the flow-guide skill-next-map.json in the Claude Full Plugin and fail the package check when it is missing or has an invalid schema.
- **fix(hooks)** — Keep the Git Gate block when risky git text is copied through a variable, loop, positional parameter, or case-folding attribute before it runs.
- **fix(flow-drive)** — Resume native editing when the paused validation target passes again, not only after a recorded recovery.

## 0.80.2 — 2026-11-20 — Refine Directory Plugin prose, scanning patterns, and policy bounds

- **fix(directory-plugin)** — Remove the Directory Plugin icon, format routing data, and route setup and guidance directly through their Manual Procedures.
- **fix(directory-plugin)** — Use manual precommit instructions in the Directory Plugin and clarify FastAPI SQL parameter binding guidance.
- **fix(directory-plugin)** — Keep Directory code review on local evidence and clarify how to review iOS encrypted store integration.
- **fix(directory-plugin)** — Replace example environment-variable credential reads in Directory Plugin prose with placeholder values so the directory scanner no longer holds the plugin.
- **fix(directory-plugin)** — Reword Directory Plugin prose that the directory scanner read as a password prompt, a Perl command, or a download-and-run eval.

## 0.80.1 — 2026-11-20 — Admit Manual Procedure skills into dhpk-lite and clear portal policy holds

- **feat(distribution)** — Admit the 6 Manual Procedure skills into dhpk-lite (17 skills, 29 agents) and clear the 4 portal policy holds by omitting agents/INDEX.md, normalizing nested Specialist Reference entries to REFERENCE.md, rewriting $<skill-name> tokens and removed scripts/ references, and rephrasing trap-sheet trigger lines.

## 0.80.0 — 2026-11-20 — Instruction-only Claude Directory Plugin and manual procedures

- **feat(distribution)** — Add the instruction-only Claude Directory Plugin (`dhpk-lite` at `dist/claude-directory/package`), `validate:directory-plugin` repository gate, and release/catalog parity wiring. The six script-dependent skills gain a Manual Procedure (`references/manual-procedure.md`) with a stage-ID drift test, and user-only skills state an explicit-request guard.

## 0.79.1 — 2026-11-19 — Serialize on-demand package builds and batch projection-journal flushes

- **fix(distribution)** — Serialize concurrent on-demand package builds, and validation of the same package directory (default or custom `--output`), and write release archives atomically so parallel test and package-verification runs do not race on dist/on-demand outputs. Validation of a package in a read-only directory still works without a lock.
- **perf(projection-journal)** — Batch project-agent projection journal effects per publish phase to cut fsync overhead during installs and updates while preserving per-step crash recovery; recovery never deletes a user file at a publish target the crashed run had not reached.
- **docs(docs)** — Record that the GitHub Pages privacy and support URLs are publicly reachable after the 0.79.0 release.

## 0.79.0 — 2026-11-19 — Two published packages: Public Plugin and Directory Plugin, skills only

- **BREAKING(commands)** — Removed the 11 remaining slash commands, so the plugin ships skills only; replace /dhpk:verify with /dhpk:repo-verify, /dhpk:setup with /dhpk:harness-setup, /dhpk:smart-commit with /dhpk:git-smart-commit, /dhpk:create-release with /dhpk:release-creator, /dhpk:deep-analyze with /dhpk:proposal-analyze, /dhpk:simplify with /dhpk:code-simplify, /dhpk:matrix-cell-onboard with /dhpk:library-author cell-onboard, /dhpk:doc-refactor with /dhpk:doc-maintain refactor, /dhpk:update-codemaps with /dhpk:doc-maintain codemap, /dhpk:update-docs with /dhpk:doc-maintain update, and /dhpk:ts-check-status with /dhpk:js-static-checks status.
- **BREAKING(commands)** — Removed the 10 command forwarders that only called a same-name skill (create-pr, flow-drive, flow-guide, git-worktree, merge-prep, opsx-apply-resume, pr-summary, precommit, project-brief, ui-ux-verify); the skills keep the same /dhpk:<name> invocation.
- **BREAKING(distribution)** — Migration: the committed `generated/` directory is renamed `dist/`, so the Claude marketplace `source` paths are now `./dist/claude-marketplace/package` and `./dist/claude-marketplace/stacks-package` (update or re-add the marketplace), and the Cursor, AGY and dhpk-agent packages are no longer committed under `plugins/`; build them with `bin/dhpk distribution build <agent-plugin|cursor-plugin|agy-plugin>` or download the `dhpk-agent`, `dhpk-cursor` and `dhpk-agy` archives from the GitHub Release.
- **feat(codex)** — Codex agent TOMLs no longer pin a model, so every dhpk agent runs on the default model configured in Codex.
- **feat(distribution)** — Publication conformance checks the on-demand Cursor and AGY packages for manifest schema, version, component files and foreign tokens, and their agent-trap files no longer carry the Claude plugin-root token.
- **feat(distribution)** — Split stack modules into a second marketplace plugin, dhpk-stacks, which requires dhpk and owns the modules setting and module tool settings; harness-setup tells you to install it when it detects a stack, and existing users move their modules setting as described in docs/configuration.md.
- **feat(distribution)** — Ship only runtime files in the Claude Directory Plugin, add a README and LICENSE, set icon, repository, and URL manifest fields, and check them with `claude plugin validate --strict --profile directory`.
- **feat(distribution)** — Drop build-only libraries, per-skill build metadata, and eval fixtures from the Claude Directory Plugin and enforce Claude's 512-file and 256 KiB non-image limits in publication conformance.
- **feat(distribution)** — Clean the Public Plugin for review: no internal distribution metadata or dhpk-* skill metadata, nested reference entries renamed to REFERENCE.md, the listing icon under ./assets/, listing counts computed from the catalog, and conformance rules that enforce each.
- **feat(codex-native)** — Codex native package is now built from the Public Plugin tree and exposes exactly the 14 public skills, the same tree as the OpenAI submission ZIP.
- **feat(publication)** — Add a publication conformance check that fails a Public Plugin carrying hooks or a version that differs from package.json.
- **feat(codex)** — Retire the repo-root Codex plugin manifest so no Codex install loads the Claude hooks beside it, and drop the per-entry version from the Codex marketplace listing.
- **feat(distribution)** — Stack skills (swift, php, laravel, yii1, js-static-checks, python, react, nextjs) now live in the dhpk-stacks plugin as top-level skills; install `dhpk-stacks@dhpk` to keep them, and the core plugin stays under Claude's 512-file limit.
- **feat(tests)** — The local test runner now defaults to min(cpus,4) parallel jobs and sweeps stale .dhpk-test-scratch-* directories at start.
- **fix(release)** — The Claude core, dhpk-stacks, and marketplace descriptions are now generated from manifests/listing-metadata.json (check:host-manifests catches drift) and no longer mention routed commands or stack modules in core.
- **fix(hooks)** — Fold case in the command inspector without bash 4 expansions so the Bash hook works on macOS bash 3.2, and make the portability gate read large scripts without a SIGPIPE false negative.
- **fix(hooks)** — Fix pre-edit-guard (and other hooks) failing open under pipefail when an early-exiting grep -q ended a pipe, which let a multi-line .env path through under load.
- **fix(distribution)** — Keep the flow-guide next-action edges working in the Public Plugin by shipping them as runtime data instead of skill frontmatter.
- **fix(packaging)** — Remove the leftover commands/ package entry, the inventory command source paths, the idle command validator and forwarder generator, and refresh the Codex and Cursor Docker setup guide that still described the removed docker_containers option.
- **fix(ci)** — The marketplace package generator no longer accepts a test-only environment variable that skipped the stack-skills manifest check.
- **fix(release)** — Host manifests now take their version from package.json and the OpenAI submission manifest is rendered from one listing metadata file; release parity checks generator-declared manifests and fails on undeclared ones.
- **refactor(installer)** — Ship the Codex installer in the harness-setup skill as readable source modules instead of one 702 KB generated bundle.
- **refactor(config)** — Removed 14 userConfig options that no default hook reads or that need explicit consumer hook registration (subagent_quality_gate, docker_containers, swiftlint_bin, reap_stale_mcp_processes, skill_hint_enabled, learning_db_enabled, graduation_scan_enabled, lockfile_sync_commands, php_bin, completion_evidence_enabled, agent_warmstart_enabled, harness_restore_hint, sentinel_commit_gate, hot_tables); the installer no longer asks for Docker container names.
- **refactor(hooks)** — Split command-inspect.sh into sourced modules under 256 KiB with no behavior change and lower the Bash PreToolUse timeout from 2100 to 1800 seconds.
- **docs(docs)** — Corrected the documented local test runner defaults (min(cpus,4) jobs, per-worker DHPK_HOOK_BATCH_JOBS), added a dated supersession note to the Cursor and AGY research record, and clarified that dhpk ships no slash commands.
- **docs(docs)** — Install and distribution docs now describe only the two Published Packages, dhpk-stacks, and the on-demand Cursor, AGY and dhpk-agent builds, with a migration note for marketplaces that pointed at generated/claude-marketplace/package (run /plugin marketplace update dhpk, then reload or reinstall).
- **docs(privacy)** — Publish the privacy policy and support page on GitHub Pages and point the listing metadata at them.
- **docs(docs)** — Refreshed install, Cursor, Codex, and migration docs for the skills-only plugin (no commands/ directory, Cursor uses synced skills) and corrected the canonical skill count in the repository layout.
- **ci(ci)** — CI runs the installer bundle, Claude manifest, and Claude marketplace --check steps in every mode.

## 0.78.0 — 2026-11-18 — 新增 quick-worker 低成本層、子代理改檔紀律與中斷偵測，並修正選用 hook 設定說明

- **feat(agents)** — 新增 quick-worker 角色（Claude haiku／Codex gpt-6-luna／Cursor composer-2.5-fast），專責字面明確的機械式修改，需判斷時退回 fast-worker。
- **feat(hooks)** — SubagentStop 偵測額度用完或需重新登入而中斷的子代理，提示其結果不可採用並記錄於 dispatch log。
- **fix(release)** — 增加發布測試的執行時間預算並記錄逾時進度。
- **fix(hooks)** — warmstart 只注入 handoff 中明確寫出的 OpenSpec change，不再注入最近修改、與派工無關的 change，並將 quick-worker 納入 worker 角色。
- **fix(agents)** — 寫檔類子代理一律以 Edit／Write 修改檔案並申報例外，並限制長時間寫檔子代理的同時執行數量。
- **perf(git-smart-commit)** — 減少變更收集器的 Git 子程序啟動次數並強化分組 diff 的完整審查流程。
- **docs(config)** — 修正選用 hook 設定說明：須由使用端註冊 hook 才會生效，並補上註冊範例。
- **docs(release-creator)** — Clarify project-owned release routing and keep standalone publish gates diagnostic.

## 0.77.4 — 2026-11-18 — Fix sync-develop required check reporting and credential-read-policy timeout

No user-visible changes in this release.

## 0.77.3 — 2026-11-18 — Release workflow timeout fix and guidance cleanup

- **fix(release)** — 發佈 job timeout 提高至 20 分鐘；v0.77.2 tag 因逾時未完成發佈，其變更（見 0.77.2 段落）隨本版一併發佈；另清理 agents 與 skills 指引中的過時事實、事故敘事與退役敘述 (#1477, #1478, #1479)。

## 0.77.2 — 2026-11-17 — Hook bypass hardening, plugin skill dedupe, owning package root resolution, and telemetry/planner updates

- **feat(telemetry)** — Separate explicit call-time model/effort upgrades into an `escalations` section with per-session cap (`>2`) flagging, restrict `mismatches` to unoverridden role deviations and built-in agents called without `model`, and split `generalPurpose` into `builtinCommand` and `roleCandidates` trigger groups (#1412).
- **fix(hooks)** — pre-bash-dispatch、pre-bash-guard 與 pretool-git-gate 共用 command-inspect 解析快取，Pattern 2/3/6 改用解碼後結構，並修正 heredoc 標頭尾端 && / || 誤判為管線 (#1409)。
- **fix(hooks)** — Git Gate 辨識 time、env、nice、sudo、timeout、xargs、exec、command -p 等 wrapper，並對 eval、source、cd -、CDPATH 與餵給 shell 的 here-string 採 fail-closed；叢集短選項（如 bash -oc）亦視為 -c 腳本 (#1410)。
- **fix(hooks)** — 修正 Credential Guard 的文字範圍繞過 (#1411)：`${..}`／`$[..]` 巢狀不再被內嵌 `}`、`]` 提早關閉；fish、csh、tcsh、ash、mksh、busybox、rbash、yash、posh、script、at、su 讀 heredoc 視為程式碼；含 heredoc 的替換輸出只有在 git、gh、glab、echo、printf 的雙引號引數位置才視為資料，其餘（賦值後被展開、保留字或函式內的 `$x`、`set --`、`printf -v`、清單外的包裝器、`trap`、`eval`）改以指令判讀 heredoc 文字，引號不平衡時逐行檢視；`cat $(echo .env)` 等命令替換組成的檔名一律封鎖，`$(pwd)` 與 `$(git rev-parse --show-toplevel)` 展開為同一字詞，其後綴（如 `/.env`）照常判斷；`exec` 或帶 fd 的 heredoc（`exec 3<<EOF`）、heredoc 餵給 `xargs`、`parallel`、`read`／`readarray`／`mapfile` 迴圈或動態命令字一律封鎖。可接受的過度封鎖：heredoc 所在行有未加引號的 `xargs`、`parallel`、`read`、`readarray`、`mapfile`、`exec` 字詞，或引號字串內含 `xargs`、`parallel`（含 `xargs echo`、`read -r a b <<EOF`）；引號標題中的 `read`、`exec` 不受影響。寫入暫存檔後執行與直譯器程式字串維持範圍外 (ADR 0037)。
- **fix(hooks)** — 未知 wrapper 後可見的 git 修改或 --no-verify 改走既有 unmodelled wrapper 阻擋並提示改寫，純資料中的 git 字詞仍放行 (#1423)。
- **fix(hooks)** — 分開 export、declare、typeset、local，或 set -a 之後的 Git 目標變數改沿用既有 unresolved 阻擋；子 shell 與 subshell 不能改寫外層，唯讀 git 與無關 export 仍放行 (#1424)。
- **fix(hooks)** — 動態 git 指令字（含全域選項後的 commit）、read 餵入的指令，以及看不見內容的 eval，不再放行受保護的 commit；字面上的 git、資料裡的 git 字詞與安全 eval 仍放行 (#1425)。
- **fix(hooks)** — 函式呼叫（含 function、 -s、子殼裡的呼叫與 >(f)）、管線、巢狀子殼、{ } 與 if、while、for、case、行程替換與寫入 >(shell) 餵給 shell 或 `.` 的輸入，看得見的 git 不再放行；子殼裡的內層複合命令吃自己的管線。子殼與 `&&` 裡的重定義不會改掉外面仍會執行的函式。圓括號本體用自己的 token，內層定義不會改寫它；if、while、for、case 當本體也記成 shell。函式本體裡的內層定義用 `(` 前一個字當名稱。eval 與 source 在目前這個 shell 定義的函式留在外層，餵給 shell 的理由優先於 eval。字面 `false &&` 與 `true ||` 的新本體不會蓋掉仍會執行的 body。看不見的命令字維持未解析。stdin 裝置也算腳本。同一段文字餵給 cat，含 `cat -`，仍是資料 (#1426)。
- **fix(hooks)** — Protected Path 以 ANSI-C、`$"..."`、brace、預設值、拆字或可見變數組成時，credential guard 不再放行 (#1427)。
- **fix(hooks)** — `base64` 與 `dd if=` 讀取 Protected Path 時依各自的選項語法判定並阻擋 (#1428)。
- **fix(hooks)** — `tar` 與 `cp` 的來源運算元為 Protected Path 時依選項語法判定並阻擋，輸出目的地不受影響 (#1429)。
- **fix(hooks)** — `source` 與 `.` 指向 Protected Path 時視為執行入口並阻擋，動態運算元判為 ambiguous (#1430)。
- **fix(hooks)** — `git rebase --exec`、`submodule foreach`、`difftool -x`、`core.sshCommand` 與 `GIT_SSH_COMMAND` 內的受保護讀取會遞迴判定 (#1431)。
- **fix(hooks)** — `$(pwd)` 等替換捷徑在同一指令可見的同名函式遮蔽時不再被信任 (#1432)。
- **fix(hooks)** — 管線或 heredoc 餵給 `xargs` 的 Reader 時，可見的 Protected Path 依單行與跨行管線一致判定 (#1433)。
- **fix(hooks)** — 只交給資料用途命令的 heredoc 訊息（例如 `gh issue create --body`）不再因內文出現 `source` 或 `git` 字樣而被擋 (#1434)。
- **fix(hooks)** — `watch`、`su -c`、`unbuffer`、`flock`、`$SHELL -c`、`$EDITOR` 與 `find -exec` 依參數語意判定唯讀 Git 與資料用途，無法判斷者維持有理由的阻擋 (#1435)。
- **fix(hooks)** — hooks、runtime 腳本與 Codex installer 一律從實體執行腳本所屬的套件解析根目錄，不再採用 CLAUDE_PLUGIN_ROOT（即使它指向另一份 dhpk）；installer 資料來源只由 DHPK_INSTALLER_ROOT 明確指定，新增 validate:plugin-root 擋下直接讀取該環境變數選根的寫法 (#1446)。
- **fix(hooks)** — trap 動作、alias 改綁與算術 consumer 的 subscript 求值視為 eval 等價的 Git 執行入口，無可見來源的 `trap "$CMD"` 比照 eval 阻擋 (#1448)。
- **fix(hooks)** — `BASH_ENV`、`ENV`、`--rcfile`、`--init-file` 搭配 process substitution 或 stdin 時視為 shell input，Git 檢查不再被略過 (#1449)。
- **fix(hooks)** — eval、`shell -c`、here-string、trap、alias、算術與啟動檔 process substitution 內的受保護讀取不再放行 (#1450)。
- **fix(hooks)** — `BASH_ENV`、`ENV`、`--rcfile` 與 `--init-file` 指向 Protected Path 時依執行入口阻擋 (#1451)。
- **fix(hooks)** — 同一指令中可見賦值且含 git 的變數（含 `+=`、`printf -v`、陣列、nameref、`${!x}`、大小寫轉換）被當命令字或 `shell -c` 內容時改為阻擋，唯讀值維持放行 (#1452)。
- **fix(hooks)** — 檔名中夾入沒有可見來源的 parameter expansion 或位置參數，去掉後可組成 Protected Path 時，Reader、stdin 重導與 `source` 皆以 ambiguous 阻擋 (#1453)。
- **fix(hooks)** — `ssh -o ProxyCommand`（含短選項群組與 `GIT_SSH_COMMAND` 內）、`GIT_SSH`、pager 設定與 `mergetool`/`difftool` cmd 內的受保護讀取不再放行 (#1454)。
- **fix(hooks)** — git 依設定或環境變數執行的命令（editor、`credential.helper`、`core.fsmonitor`、askpass、filter、`--upload-pack`、`ext::` 等）與 `GIT_CONFIG_COUNT`、`GIT_CONFIG_PARAMETERS`、`--config-env`、`env -S` 注入的值會遞迴判定受保護讀取 (#1455)。
- **fix(hooks)** — 可見來源經位置參數、函式引數、`bash -c` 引數、命令替換、nameref／`${x@P}` 轉換、`read` here-string 欄位切分、`su -c`／`watch`／`$SHELL -c` 與帶 `-name` 篩選的 `find -exec`／`find | xargs` 進入 Reader 的受保護讀取改為阻擋；Git Gate 也擋下以替換運算子改寫的 git 命令字 (#1456)。
- **fix(hooks)** — 受保護讀取經位置參數預設值（`${1:-.env}`）、`runuser`／`sg`／`flock`／`script`／`busybox`／`chroot` 的 `-c`、`su -c'…'` 黏接、`xargs -o`／`-p`／`-e`，以及 `find -exec`／`xargs` 執行的 shell 字串進入 Reader 時改為阻擋；沒有 `-name` 篩選或使用 `-o`／`!`／括號的 find 交給 Reader 時比照 `grep -r` 掃描根目錄，樹內有受保護檔案或無法掃描才阻擋（請縮小 find 根目錄，`-maxdepth`／`-prune` 不納入判斷）；Git Gate 也擋下陣列轉換、命令字預設值（`${x:-git push}`）與旗標變數（`o=--no-verify; git commit $o`）(#1460)。
- **fix(hooks)** — `busybox`／`nice -n 5`／`timeout 5`／`sudo -u root` 等 wrapper 後的 `find -exec` 與 `xargs` 改用與其他命令相同的 wrapper 走訪判定受保護讀取；wrapper 不改變工作目錄時（例如 `env find . -name '*.js' -exec cat {} \;`）不再因「工作目錄未知」被擋，`chroot`、`env -C`、`sudo -D`／`-i` 仍會。Git Gate 納入 `read <<<`、`printf -v`、`set --`／`"$@"`、函式呼叫參數與 `${!name}` 帶入的 `--no-verify`（請直接寫出旗標，或移除它）；沒有可見來源的變數維持放行。位置參數已有可見的非空值時（`set -- ordinary; cat "${1:-.env}"`）不再把未採用的預設值當成讀取目標，`o=-q; git push ${o:-} origin main` 不再被判為 transformed git flag (#1462)。
- **fix(projection)** — 官方 Claude plugin dhpk@dhpk 對專案已啟用且其 package catalog 已提供某個 skill 時，專案不再發佈重複的 `.claude/skills/<name>` binding；停用或未安裝時維持或還原 binding，狀態無法判定時不刪除並阻擋新增 binding，可用 `--claude-plugin-state inactive` 略過檢查；需要 plugin 0.69.0 以上提供的 catalog，否則 plugin 已啟用時新增 Claude binding 會被阻擋 (#1464)。
- **fix(hooks)** — Credential Guard 補上 `env -S` 分割字串、wrapper 選項叢集、tilde、`$_`、`IFS` 與 brace 展開帶入的受保護讀取，並放寬四項保守判定造成的誤擋。Git Gate 納入旗標縮寫、跳脫值、`${o:=…}` 預設指派、`for`／`read`／here-string 來源、動態指令字重綁，以及 `-m`、`-F`、`--author` 等選項值在雙引號外展開時帶入的 `--no-verify`（請直接寫出旗標，或移除它）；`-c core.hooksPath=…` 的覆寫與跳過 hook 的旗標分開記錄。整個字是單一雙引號區段且開頭不是 `-` 時（`git push origin "HEAD:${1}"`）不再被判為 transformed git flag；未加引號的 `HEAD:$1` 仍會。來源數量超過掃描上限時一律擋下 (#1468)。
- **fix(hooks)** — 修正 pre-bash-guard 對非遞迴深層系統路徑（如 `rm -f /usr/local/proj/x.log`）、`git commit` heredoc 訊息提及 `rm -rf /etc`，以及 `credential_shell` 對未加引號賦值命令替換 `x=$(cat <<'EOF'...)` 的誤判（#1407）。
- **fix(hooks)** — CLAUDE_PLUGIN_ROOT 指向別的 plugin 時，session-start、session-end、pre-bash-dispatch、stop 與 UserPromptSubmit 等 hook 改用腳本自己的根目錄，不再因找不到 `_lib/session-env.sh` 而報錯。
- **refactor(planner)** — Planner replies drop the fixed 400-token and 200-token caps in favor of one-line telegraphic output bounded by per-section item caps, with an overflow rule that keeps the most critical items and always preserves `VERDICT:`, `CONSULT USE:`, and `END`.
- **perf(hooks)** — 將 `command-inspect.sh` 與 `credential_shell.py` 對大量相鄰命令替換與多次 heredoc 的掃描改為線性時間，3000 個相鄰替換由約 39 秒降至 2 秒內完成（#1408）。
- **docs(agents)** — 校準 tdd-guide、tdd-workflow、frontend-reviewer 與三個 build-resolver 的 description 觸發條件，移除 PROACTIVELY 與 MUST BE USED 並釐清 TDD 方法與專家角色分界 (#1465)。
- **docs(agent-guidance)** — Add parallel worktree worker guidance covering shared locks, worker setup, generated-surface merges, interrupted workers, and merge order, and point AGENTS.md at it and at RELEASE.md.

## 0.77.1 — 2026-11-13 — Hook bypass hardening, faster hooks and installer, scripts simplify follow-ups

- **fix(hooks)** — Fix the credential reader blocking a heredoc commit message whose body holds an apostrophe or a double quote, such as a `cat` heredoc inside `"$(...)"`. A heredoc declared in a double-quoted command substitution, including `<<-` and several on one line, is now skipped up to its delimiter line, as `command-inspect.sh` does. Unterminated quotes and substitutions outside heredoc bodies still block. An unquoted substitution, or one whose output may run as a command, keeps the stricter reading. `<<` inside arithmetic, `${...}` or `$[...]` is no longer read as a heredoc, so the lines after it are checked as commands (#1396).
- **fix(parity)** — Fix cross-cli-parity and check-cross-cli-drift false missing alerts on .agents/skills SSOT symlinks and replace retired /multi-ai-sync hint (#1361).
- **fix(cli-dispatch)** — 修正 dispatch-contract 的 translateLegacyRequest 對 constructor、toString、hasOwnProperty、`__proto__` 等原型鏈鍵名未拋出 unknown legacy role 的問題，改用自有屬性查找 (#1397).
- **fix(release)** — Fix extract-notes.sh to match the release version literally instead of splicing it into a regex and awk program, so versions containing "." or "+" no longer match lookalike headings or fail (#1366).
- **fix(hooks)** — Close eight security bypasses in the PreToolUse hooks: the Bash guards now decode quoting ($'...', "...", '...', concatenation, backslashes) on command words, rm operands, tee operands and redirect targets, and pre-edit-guard normalises `..`, `.` and `//` before the scratchpad allowlist, rejects scratchpad symlink escapes, and blocks `.env`/`.git` case-insensitively including a bare `.git` gitlink (#1389).
- **fix(hooks)** — Close pre-existing parser desyncs in the Bash hooks' command inspector: heredoc bodies and here-strings no longer change quote state, `${...}` (including nested quotes), `$((...))` and `$[...]` are single units, commands inside `$(...)`, backticks and process substitution are inspected, `(`/`)` and reserved words such as `{`, `if`, `then` and `!` no longer hide a git or rm command, and syntax the inspector cannot place (such as `case` inside `$(...)`) is blocked. pre-bash-guard also blocks subshell and relative rm that resolves to a system directory, and pre-edit-guard blocks Windows spellings such as `.env` with a trailing space, `.env::$DATA` and `.git::$INDEX_ALLOCATION`. A `cd` that may not run (inside if/loop/case/function bodies, after `||`, after `&&` outside its chain, backgrounded, or run by coproc, pushd or popd) leaves the git target unresolved; `command cd` and `builtin cd` are tracked like `cd`, and quoted or assignment-prefixed reserved words no longer open or close blocks. Nesting deeper than 64 levels is blocked instead of crashing bash, and pre-bash-dispatch turns any non-zero child hook status (including a crash) into exit 2 (#1392).
- **fix(cli-dispatch)** — 修正 cli-role-resolver 對 constructor、toString、hasOwnProperty、`__proto__` 等原型鏈鍵名拋出 TypeError 的問題，改為回傳 BLOCKED 的 unknown role (#1364).
- **fix(runner-utils)** — Fix fd leak in runner-utils tailLinesFromFile when Buffer.alloc or readSync throws after openSync by closing the fd in a finally block (#1365).
- **refactor(bounded-filesystem)** — Replace the AGY plugin install and package file walkers with one labelled physical-file walker in bounded-filesystem, keeping error messages unchanged (#1370).
- **perf(bounded-filesystem)** — Read bounded files into a single allocation, share one module-level collator and one physical-directory check, and build entry-budget error paths lazily, with no behavior change (#1369).
- **perf(codex-installer)** — Read and parse the distribution inventory once per plan or apply through a per-run context instead of once per consumer, pass the plan's already-computed source and destination fingerprints to ownership and source comparison, drop the source fingerprint alias, keep one bytecode-name check, derive Host names from one table shared with the Codex CLI, and build tree digests with the content-fingerprint recipes, with no plan, receipt digest, or error message change (#1372). When the journal host is a corrupted prototype key (`toString`, `__proto__`), the message is now `the <host> installer` instead of function source or `[object Object]`.
- **perf(hooks)** — Speed up the config and Stop hooks with no behavior change: CSV and module-list trimming now runs in pure bash with globbing disabled, the Stop advisory dispatch parses the project config once instead of three times, and SubagentStop verification merges its jq, python3 and date calls while keeping the no-jq fallback (#1382).
- **perf(content-fingerprint)** — Build the Cursor virtual fingerprint tree once for all six prefixes, hash each file as it is read in path fingerprints, emit directory entry fingerprints in sorted-key order directly, and classify directories and links from Dirent so only files are lstat-ed, with no digest or error change (#1371).
- **perf(hooks)** — Speed up the security hooks with no decision change. pre-bash-guard runs each grep/sed pattern only when an in-process case check finds its required literal (rm, chmod, curl/wget/fetch with a pipe, or .env). The shared command decoder skips its per-character scan for a command that contains no git, .env, quote, backslash, backtick, shell operator, glob, tilde, newline or carriage return, and no cd, pushd, popd, rm, tee, coproc, eval or source word; that command is split on spaces and tabs into the same state the full decoder produces. pre-edit-guard matches a one-line printable-ASCII path in-process with the same patterns, and any other path, including one with a newline, keeps the per-line grep check (#1381).
- **perf(hooks)** — Reduce subprocess spawns in PreToolUse, PostToolUse, Stop, and SubagentStop hooks, and simplify scripts/** by reusing shared filesystem and hashing helpers, with no behavior change.

## 0.77.0 — 2026-11-13 — Local skills sync adds --preserve-unmanaged, case-folded reserved names, and symlink recovery guidance

- **feat(agents-skills)** — Added an opt-in `--preserve-unmanaged` to `gen-agents-skills.js` and `npm run sync:local-skills` that creates the first `.agents/skills` projection beside non-colliding third-party entries (such as GitNexus skills) without a receipt, keeping their bytes and modes and leaving them unowned; the default still refuses with NO_OWNER_RECEIPT (#1344).
- **feat(agents-skills)** — A refused unmanaged symlink under `.agents/skills` now names the relative path, says whether it is the top-level entry or nested, keeps the `UNMANAGED_SYMLINK` code, and explains how to recover by copying or moving the link aside (#1354).
- **fix(agents-skills)** — Reserved-name matching for `.agents/skills` now case-folds (NFC then lowercase) on every Host, so a case-variant unmanaged entry such as `Code-Trace/` is refused with OWNERSHIP_REFUSED instead of depending on the filesystem (#1353).

## 0.76.0 — 2026-11-13 — Telemetry merges multi-host reports; local skills sync preserves third-party and carried content

- **feat(telemetry)** — dispatch-telemetry-report adds --host and repeatable --merge to combine per-host --json reports without moving transcripts (#1335).
- **fix(agents-skills)** — `npm run sync:local-skills` now refuses with `OWNERSHIP_REFUSED` when a deselected (carried) or legacy-released skill file changes between planning and activation, or when a carried file no longer matches its receipt fingerprint, instead of silently overwriting it (#1343).
- **fix(agents-skills)** — `npm run sync:local-skills` keeps third-party skill directories such as GitNexus in `.agents/skills` instead of refusing the update, while still refusing unmanaged files inside managed skills, name collisions, and symlinks (#1337).
- **fix(dispatch)** — Execution policy bounds each implementation dispatch to one verifiable round, sends the next round to a fresh dispatch with a full handoff above 120 turns or a 200k peak prompt, states a test budget with rerun conditions, and dispatch-telemetry-report lists oversized and incompletely measured dispatches (#1336).
- **fix(distribution)** — Distribution preview disables git auto-maintenance in its temporary snapshot so cleanup no longer leaks dhpk-preview- directories into TMPDIR (#1338).
- **fix(hooks)** — Fix pre-bash-dispatch.sh exiting 141 (SIGPIPE) instead of continuing when a guard or module hook exits 0 without reading its stdin payload (#1351).

## 0.75.1 — 2026-11-12 — Telemetry cost now counts cache tokens; architect defaults to fable@medium

- **fix(dispatch-telemetry)** — dispatch-telemetry-report now prices cache read and 5-minute/1-hour cache writes at the official per-model rates, lists cost per token class with a report total, and the model-economics role benchmark figures are recomputed on that basis (#1331).
- **chore(model-economics)** — Raise the `architect` default effort from low to medium after the 2026-11-12 role benchmark, keep `deep-reasoner` at opus high and `fast-worker` at sonnet medium, and replace the Fable 5.1 cost ratio with the measured Fable 5.2 range (#1299).

## 0.75.0 — 2026-11-12 — Journals from 0.72/0.73 now fail closed; tool-routing gains result trust and fallback rules

- **BREAKING(install)** — Drop recovery of dhpk 0.72/0.73 journals (an unfinished Python Host journal or a publisher journal with a `hold`) so the installer now blocks and names `--recover` of dhpk 0.74.x, `dhpk-install --recover` reports a blocking Python Host journal as `LEGACY_HOST_JOURNAL` (a publisher journal with a `hold` fails with `UNSAFE_TRANSACTION`) and, while one is present, skips projection-journal and shared-projection recovery and exits `2`, and `install-native-shared-skills.js` loses its `commit`/`abort` actions and `--transaction` option (#1321).
- **docs(tool-routing)** — Add a "Result trust & fallback" section to the tool-routing reference card covering when gitnexus/cx results count as evidence, fallbacks, coverage config, and the rebuild command (#1327).

## 0.74.1 — 2026-11-12 — Tests and dispatch tools no longer leave temporary files behind

- **fix(cli-dispatch)** — The Codex/AGY dispatch request file (which can contain prompt data) and the release-verify dry-run scratch directory are now removed from TMPDIR instead of being left behind, and the leftover directories the gate and preview tools keep on purpose are documented (#1323).

## 0.74.0 — 2026-11-11 — Codex and Cursor installers no longer need python3; one JS installer for every layout

- **feat(installer)** — `dhpk-install cursor install|update|uninstall --project-root <dir>` now performs the Cursor project install through the same JS installer as `install-cursor-harness.sh`, instead of returning `NOT_IMPLEMENTED`.
- **feat(installer)** — Codex and Cursor project installers no longer need python3; the packaged harness-setup copy now runs the same JS installer, project lock and Projection Journal. Requirement change: Node.js is required for both installers. TRANSACTION_HELD is no longer produced; a transaction left by 0.72 or 0.73 is still recovered by rerunning the installer or --recover. Recover in-flight installs before downgrading. The installers' --help now prints the whole usage block instead of stopping at line 15.

## 0.73.0 — 2026-11-11 — Cursor installer moves to JS; dispatch rules reach the orchestrator at session start

- **feat(dispatch)** — SessionStart prints a fixed dispatch delta (Explore haiku/low, sub-agent role reassignment, general-purpose model), model-economics gains Fable 5.2 facts, escalation order and low-first, and doc-updater and qa-executor move to sonnet.
- **feat(dispatch-telemetry)** — Add the read-only dispatch-telemetry-report CLI that summarises actual subAgent model@effort, tokens, estimated cost, call overrides, frontmatter mismatches, and general-purpose usage from local session logs (#1296).
- **feat(dispatch)** — Add a dispatch-time role decision (architect for structure, deep-reasoner for root cause, Role Default unless a raise is needed) to model-economics, execution-policy, and the SessionStart dispatch delta (#1298).
- **feat(installer)** — Cursor installer now runs the JS installer under the same Projection Journal and project lock as Codex; the packaged harness-setup copy keeps the previous installer until a later release.

## 0.72.0 — 2026-11-10 — Codex installer moves to JS with one Projection Journal and a project lock

- **feat(installer)** — The Codex installer (`install-codex-skills.sh`) now runs a JS installer that records the native `.codex/` projection and the shared `.agents/` projection in one Projection Journal (`.agents/.dhpk-projection-journal.json`) under one project lock (`.agents/.dhpk-install.lock`), and `dhpk-install` Codex write actions perform the install with an explicit `--project-root`; an interrupted transaction left by dhpk 0.71.0 is still recovered, but a v1 or v2 projection transaction journal now blocks until you run `--recover` with dhpk 0.71.0, the Cursor installer and the packaged `harness-setup` copy keep the previous installer for now, and before downgrading you must finish any in-flight install with `--recover` (#1239).

## 0.71.0 — 2026-11-10 — Projection publisher transaction v3 journal, release gate toolchain evidence and failure logs, and shared secret scanning

- **feat(release)** — The SOURCE release gate now records the `python3`, `node`, and `bash` its steps resolve from the gate PATH as `toolchain` evidence, and `npm run test:gate` reruns the repository tests under the exact gate policy (#1280).
- **feat(projection)** — The project projection publisher now records every filesystem effect, including its staging, backup, and rollback directories, in its transaction journal before running it (transaction schema v3), so an interrupted publish, held publish, uninstall, rollback, or adoption is undone or finished exactly; v1 and v2 journals are still recovered, and before downgrading to an earlier release you must finish any in-flight transaction with `dhpk-install --recover` or the installer's `--recover`, because earlier releases cannot read v3 (#1240).
- **fix(maintainer)** — The maintainer delivery gate now enforces the `Validate harness assets` check and an up-to-date base itself when the `develop` ruleset is disabled, so agent merges keep the same guarantees while release `sync-develop` can align `develop` (#1275).
- **fix(release)** — Release gate failures now name the failed test files and keep each failed step's full output as a `step-output` artifact referenced from the failure reason (#1276).
- **fix(packaging)** — The shared secret list now also blocks AWS access keys, Slack tokens, and private key headers, and the Cursor and Agent MCP scans extend that shared base instead of keeping separate copies, so they now also catch `github_pat_` tokens and MariaDB connection credentials (#1252).

## 0.70.8 — 2026-11-09 — Projection journal and installer crash recovery, credential guard git content reader protection, and shared dispatch fallback policy

- **fix(hooks)** — The Bash credential guard now judges content-reading git commands (`git grep`, `show`, `cat-file`, `diff`, `blame`, `stash show -p`, and `log -p`): `<rev>:<path>` and literal pathspecs are checked as targets, and a bounded names-only git listing proves the other reads touch no protected path (#1262).
- **fix(hooks)** — Bash credential guard block messages no longer suggest Grep/Read tools a session may not have; a wildcard read target now suggests listing files or `git grep -n PATTERN -- <directory>` (#1260).
- **fix(installer)** — Make a Codex or Cursor install, update, or uninstall commit the shared projection and native assets at one point, so an interrupted run is finished or undone as a whole on the next run, and add `--recover` / `dhpk-install --recover` for incomplete rollbacks and orphaned shared-projection transactions (#1235).
- **fix(projection)** — Make an interrupted project projection publish or rollback recover without losing unchanged files or Host binding links, restore adopted Host binding links on the next run, and remove transaction backups and rollback stages left by a crash (#1234).
- **fix(packaging)** — Block URL-embedded credentials (for example `postgres://user:pass@host`) in canonical skill content for the shared project projection and agents-skills outputs, and reject receipt paths with backslashes or drive prefixes (#1248).
- **fix(maintainer)** — `verification-run.js start` now explains why it refuses to launch a command without Linux process identity: it prints the platform or `/proc` failure and records `unknownReason`; behavior is unchanged (exit 2, no child) (#1257).
- **refactor(hooks)** — The Bash credential guard now reports a glob or dynamic read target as `ambiguous read target` and an invalid payload or policy as `credential inspection failure`, and its recovery hint names only the exclusion syntax of the reader that was blocked (#1243).
- **refactor(dispatch)** — Dispatch fallback and recovery substitution now share one Fallback Policy, so recovery also excludes targets in the resolution fallback history, refuses a substitute when the resolution is not fallback-eligible, and carries the full tried-target union in its next request; dispatch config diagnostics use the same catalog route matcher (#1244).

## 0.70.7 — 2026-11-06 — Adopt generator 2.x project manifests and DH managed Host binding symlinks

- **fix(projection)** — Let `gen-agents-skills --adopt` adopt receipt-less generator 2.x project manifests by fingerprint, and let `--adopt` or `--repair` replace unrecorded Host binding symlinks that point into dhpk managed roots.

## 0.70.6 — 2026-11-05 — Credential guard improvements and absence proofs, QA verdict attribution, and installer/projection lifecycle fixes

- **feat(qa-executor)** — Strengthen QA verdict attribution with action evidence, error baselines, tool-limitation reporting, and safe handling of unknown outcomes.
- **feat(hooks)** — Allow bounded local recursive searches when protected paths are excluded or absent, while failing closed on unsafe scans.
- **fix(hooks)** — Recognize `rg -F`, distinguish heredoc data from active substitutions, and provide reader-specific credential guard recovery guidance.
- **fix(installer)** — Preserve completed historical journals and allow uninstalling older receipts without blocking subsequent installs.
- **fix(projection)** — Allow explicit adoption or safe release of supported legacy project projection receipts while preserving unverified files.
- **fix(hooks)** — Recognize common grep flags, head/tail line-count shorthand and sed -i during credential inspection, and report specific denial reasons.

## 0.70.5 — 2026-11-04 — Block credential reads in Claude Bash gate with controlled extraction

- **feat(hooks)** — Block identifiable credential reads in the Claude Bash gate and support controlled local extraction.

## 0.70.4 — 2026-11-03 — Make subagents consumer-neutral and slim role prose

- **refactor(agents)** — Shipped subagents and trap sheets drop one consumer's hostnames, private notes, and rule paths; refactor-cleaner now leaves commits to the orchestrator, and CLI-backed roles scope their frontmatter model to the outer agent (#1203).
- **refactor(agents)** — Subagent bodies drop dispatcher-only policy, caller routing, and emphatic phrasing so each role carries only what it acts on (#1201).

## 0.70.3 — 2026-11-03 — Add opt-in .scratch content handoff, bind flow-guide last_skill to current change, and shorten workflow skill descriptions

- **feat(skills)** — `issue-analyze` and `proposal-analyze` can save their report to `.scratch/<slug>/` on request, and `opsx-apply-resume` uses one Host-neutral `.scratch/<change-id>/apply-resume.md` handoff with legacy path fallback.
- **fix(flow-guide)** — Flow Guide `next` now ignores a stale `.claude_review_state.json` `last_skill` receipt whose head or diff no longer matches the current change.
- **perf(skills)** — Shorten five always-listed workflow skill descriptions (deploy-list, change-verdict, tdd-workflow, ui-ux-verify, code-trace) to cut resident context.

## 0.70.2 — 2026-11-02 — Shorten stack-specific and CLI agent descriptions

- **perf(agents)** — Nine stack-specific and CLI-backed agent descriptions are shorter, so every request carries about 3.4k fewer characters of agent listing.

## 0.70.1 — 2026-11-02 — Record subagent effort level string in SubagentStop dispatch log

- **fix(hooks)** — The SubagentStop dispatch log records the effort level string (for example `high`) instead of the serialized `{"level": ...}` hook-input object.

## 0.70.0 — 2026-11-02 — Remove the legacy tree fingerprint recipes and release unprovable entries

- **BREAKING(distribution)** — Version 0.70.0 accepts only receipts and packages written by 0.69.x or later, so a record without the `tree-merkle-v1` algorithm marker now fails closed; upgrade through 0.69.x and run one install or update, or uninstall and reinstall.

## 0.69.0 — 2026-11-02 — Remove legacy dispatch config keys, unify tree fingerprints on tree-merkle-v1, add fallback guarantees, and add qa-executor and docs-writer agents

- **BREAKING(dispatch)** — Remove the 28 legacy role model, effort, and `fast_worker_*` selector keys (use `worker_target`, `reasoner_target`, `planner_target`, `reviewer_target`, `preference_order`, `fallback_allow`, and the `codex_*_timeout_secs` keys), so a removed key in project, global, or environment config is reported `BLOCKED` in the SessionStart dispatch summary and not applied; `fast-worker-selector` now detects the Host and returns `BLOCKED` when it is undetectable, with `--target` as the per-invocation override, and CLI Role Agents take model and effort from their `<role>_target`. Migration mapping: [Removed in 0.69.0](docs/configuration.md#removed-in-0690).
- **feat(distribution)** — Directory-tree fingerprints in packages, install receipts, and consumer checks now use one per-directory Merkle recipe (`tree-merkle-v1`) and record it as `fingerprintAlgorithm` / `fingerprint_algorithm`; values written by earlier releases still verify during this transition release, and the legacy recipes are removed in the minor after the transition release. Regenerated packages change only fingerprint values, the algorithm marker, and generator versions.
- **feat(agents)** — Add the `qa-executor` agent for live manual QA-case execution and make `docs-writer` a shared Claude and Codex role, with dispatch-table rows that route QA execution, documentation authoring, and read-only exploration away from `general-purpose`.
- **feat(harness)** — Add `npm run gen:fixpoint`, which runs every in-checkout generator until the tree converges, and extend reference integrity to bare `dhpk:<name>` tokens and `skills/<name>/` paths.
- **fix(dispatch)** — `decideFallback` now enforces the documented fallback guarantees: a failed target is never revisited, one shared `retry_budget` is carried on the returned request, and `QUOTA_OR_RATE_LIMIT` selects a different quota pool only with `fallback.cross_provider` opt-in (new optional `cross_provider`, `attempted_backends`, `unavailable_backends` request fields).
- **fix(distribution)** — Antigravity agents no longer declare MCP tools the package does not provide (17 agents failed to start without GitNexus/Context7 MCP); Cursor always applies the execution-policy kernel rule and emits a versioned hooks manifest; Claude no longer exposes the command index as /dhpk:INDEX; Codex role generation rejects descriptions that name non-Codex roles.
- **fix(distribution)** — Build-time package and projection trees (AGY, cursor-sync, Claude marketplace, local skills sync) now publish through one artifact store that refuses to replace a tree it does not own, restores an interrupted publish, and applies file modes regardless of umask; `npm run sync:local-skills` now refuses when `.agents/skills` holds a file its receipt does not list. Generated output is unchanged.
- **fix(distribution)** — Package fingerprints, inventory digests, and release manifests are now computed by one shared module so writers and verifiers cannot drift; Cursor package validation now recomputes every `fingerprints.json` entry. Persisted values are unchanged.

## 0.68.3 — 2026-10-31 — Subagent dispatch retro guidance, resident context cuts, and dispatch logging

- **feat(hooks)** — The SubagentStop hook appends each subagent's observed model and hook-reported effort to `.claude/artifacts/sessions/subagent-dispatch.jsonl` without adding context.
- **fix(agents)** — doc-reviewer frontmatter is no longer truncated by an embedded delimiter so its haiku model and the review role's restricted tool list apply, and the agent validator now rejects an embedded `---` inside frontmatter.
- **perf(commands)** — Alias command forwarders (`doc-refactor`, `update-codemaps`, `update-docs`, `matrix-cell-onboard`, `verify`, `deep-analyze`) now carry a one-line alias description instead of repeating the owner skill description in every request.
- **perf(session-start)** — SessionStart prints a one-line dispatch summary (at most 300 characters) instead of the full dispatch config JSON, and writes the full report to `.claude/artifacts/sessions/dispatch-config.json`; the full JSON is printed only when diagnostics exist.
- **docs(model-economics)** — Document when a `fast-worker` dispatch may use `model: haiku` for mechanical sweeps and when it must stay on sonnet.
- **docs(dispatch)** — Add dispatch sizing and phrasing guidance, when deep-reasoner may use Fable, Haiku 5.5 effort facts as of 2026-10-31, per-dispatch effort advice, fast-worker leaving git history to the orchestrator, and an e2e-runner one-spec-per-dispatch rule.

## 0.68.2 — 2026-10-30 — Point skill-prose distribution, GitNexus impact, develop merges, and commit-hook fallbacks at the existing guides

- **docs(agent-guidance)** — Point skill-prose distribution, GitNexus impact, develop merges, and commit-hook fallbacks at the existing guides.

## 0.68.1 — 2026-10-30 — Require clean-copy diffs for diagnose forced mutations, standardize PR visual summaries and merge danger, and refine TDD vocabulary and seam notes

- **docs(code-trace)** — Require a clean-copy git diff before a diagnose forced mutation counts as a valid red reproduction.
- **docs(create-pr)** — Require a visual summary, a before/after evidence pair, and merge-danger door plus blast radius in generated pull request bodies.
- **docs(tdd-workflow)** — Point the TDD skill at GLOSSARY.md when it chooses domain vocabulary.
- **docs(tdd-workflow)** — Require a one-line catches and misses note when proposing a TDD seam.

## 0.68.0 — 2026-10-29 — Rename core and optional skills to unprefixed names, align native terminal methods, resolve CLI PATH symlinks, recover receipt migrations, and add maintainer delivery guardrails

- **feat(skills)** — Rename five core skills to unprefixed public names while preserving stable identities and alias-free upgrade mappings with rollback to 0.67.0.
- **feat(skills)** — Rename three optional module skills to unprefixed public names while preserving stable identities and self-contained references.
- **fix(cli)** — Rebuild preserved Claude discovery targets during native Cursor and Codex receipt migration to v3, and recover fingerprint-valid v3 receipts with legacy Claude bindings during update or uninstall while keeping general validation strict.
- **fix(cli)** — Resolve PATH symlinks before locating CLI resources, including relative and chained links.
- **fix(cli)** — Add complete issue snapshots, recoverable verification ownership, and pinned-head checks before authorized merges, with final PR metadata and bounded context guidance.
- **fix(cli)** — Add early maintainer preflight, record-derived verification overview, and quiet pinned-head CI watching with a missing-run grace period; register maintainer suite owners.
- **refactor(skills)** — Complete the final eight unprefixed skill migrations and align TDD and simplification Methods with native Host and Model terminal execution.
- **refactor(skills)** — Make git-smart-commit and code-trace self-contained with consumer project conventions and no injected policy dependencies.
- **docs(docs)** — Update basic operations examples to final unprefixed skill names and the native Host and Model TDD handback procedure.

## 0.67.0 — 2026-10-28 — Switch Flow Drive to native task-only execution, add Codex Terra roles and installer tuning preservation, add doc-reviewer local rules, constrain forwarder tool grants, project standalone skill dependencies, and document GitNexus force recovery

- **BREAKING(flow-drive)** — Replace Flow Drive's CLI selectors and runner API with a native task-only workflow; pin v0.66.7 for the retired interfaces.
- **feat(codex-agents)** — Codex now provides Terra-powered UI verification, documentation writing, and scoped implementation roles, while the general worker uses the Sol tier at medium effort.
- **feat(codex-installer)** — Add regression coverage and lifecycle guidance for preserving local Codex agent model, effort, and prompt tuning during installer updates and explicit adoption.
- **feat(doc-reviewer)** — Add project-local supplemental rules and evidence checks for operational playbooks to doc-reviewer.
- **fix(claude-commands)** — The simplify and matrix-cell-onboard command forwarders no longer pregrant bare Bash unless their owning skill explicitly allows it.
- **fix(codex-agents)** — Codex role files no longer declare sandbox_mode. Read-only roles return an inline result, and review is assigned to a completed implementation wave.
- **fix(project-agent-projection)** — Project skill projections now include inventory-declared standalone dependencies and track them through receipt validation and authorized updates.
- **fix(delivery-preflight-progress)** — Validate planned package coverage and checkout cleanliness before generation, emit opt-in test progress for single-worker runs, and clarify fixed-snapshot review concurrency, recoverable checkpoints, and bounded GitNexus diagnosis.
- **docs(gitnexus-recovery)** — Document `--force` staging rebuild for `@ladybugdb/core` 0.18.3 incremental 64-row string-segment scan corruption and serial MCP reopen ordering after index refresh.

## 0.66.7 — 2026-10-23 — Rename root glossary to GLOSSARY.md, gate downstream verification on completed handoffs, strengthen evidence and retrospective workflows, enforce permission and hook boundaries, improve installer reliability and package portability, and update distribution rules

- **fix(distribution)** — Keep only the AGY policy kernel always visible and point the conditional execution-policy rule to the complete on-demand bundle.
- **fix(codex-native)** — Codex native generation records the exact named profile selected for its published skill set and recognizes matching legacy receipts.
- **fix(hooks)** — Fail closed when the edit guard cannot finish on Claude Code 2.1.295 or newer, limit code-trace to read-only git commands, and keep change-verdict external review opt-in.
- **fix(flow-drive)** — Reject AGY worker and reasoner selections on Claude Code with the CLI diagnostic before coordination.
- **fix(flow-drive)** — Correct Flow Drive recovery, portability, execution-policy, kernel, and bundled selector references.
- **fix(installation)** — Make installer verification and platform distribution packages reliable, including AGY manifest compatibility and rule discovery.
- **fix(distribution)** — Serialize structured skill metadata as JSON strings in portable packages and project installs while keeping Claude metadata structured, remove the duplicate Claude skill scan, enforce agent-roster and named-suite checks, and clarify that #1022 still grants whole-Git access for code-trace and `codex review` for change-verdict while #1064's `onFailure` blocking needs Claude Code 2.1.295 or newer.
- **fix(distribution)** — Keep project rollback snapshots valid across v2/v3 receipts and serialize structured metadata in every nested portable SKILL.md while preserving structured Claude output.
- **fix(harness-setup)** — Keep the Codex installer in one canonical source and include its physical copy when packaging the standalone harness-setup skill.
- **fix(hooks)** — Treat `git commit -n` as the same hook bypass as `--no-verify`, and stop a same-name command from pre-authorizing tools its skill does not list.
- **fix(precommit)** — The precommit runner supports configured checks across subprojects and reports unsupported or failing checks with a non-zero exit code.
- **fix(workflow)** — Refresh local skill projections through existing ownership checks, remove live-prose test coupling, clarify generated-output preflight and GitNexus arguments, preview precommit commands, and expose opt-in test progress.
- **fix(codex-installer)** — Codex installer rollback now restores relative symlink backups byte-for-byte and preserves published targets when rollback backups are missing.
- **fix(release-ci)** — Keep JavaScript tests independent of the current package version and pin the Claude Code CLI consistently in CI and release checks while reporting the detected CLI version.
- **fix(flow-drive)** — Gate downstream verification on a writer's completed handoff and exact parent-assigned file set plus SHA256 snapshot, and reject scope mismatches before launch or snapshot changes after the check.
- **docs(docs)** — Record ADR 0028 separating Public Workflows, Methods, and Project Conventions, rename the root glossary from `CONTEXT.md` to `GLOSSARY.md`, and mark ADRs 0011, 0012, 0013, and 0015 superseded by ADR 0026.
- **docs(workflow)** — Make the execution-policy kernel own snapshot validity and affected-scope evidence reuse; align verification, review, and delivery guidance around mutating precommit steps.
- **docs(workflow)** — Keep dhpk delivery and shell conventions in repository guidance, make portable workflows follow the consumer Project Convention, and align the English and Traditional Chinese operations guides.
- **docs(agent-guidance)** — Clarify worker handoff boundaries and GitNexus impact reporting for unresolved or partial results.

## 0.66.6 — 2026-10-22 — Update native agent dispatch, enforce hook execution bounds, strengthen Flow Drive dependency and reasoner gates, and correct language and tool guidance

- **fix(hooks)** — Block a Bash command when its PreToolUse hook exceeds the 2100-second ceiling or fails.
- **fix(catalog)** — Record Codex-native xhigh and ultra from the 2026-10-21 models cache without merging the existing effort defaults.
- **fix(hooks)** — Keep Git option values such as a commit message out of flag detection, and resolve each successive -C from the directory already chosen.
- **fix(installer)** — Fail uninstall when the shared projection receipt is unreadable, and report ABSENT only when that file is missing.
- **fix(dispatch)** — Resolve cursor-native preferences to the Cursor target and describe fallback as UNAVAILABLE-only.
- **fix(cursor)** — Record the Composer Fast selector as a catalog identity without adding a flow-drive route.
- **fix(dispatch-report)** — Show project and global legacy model settings in the dispatch config report, including when only those layers are set.
- **fix(flow-drive)** — Pass verified direct-dependency conclusions to the next node, and stop reusing a downstream result when that handoff changes.
- **fix(flow-guide)** — Expire saved code review and precommit results when tracked, staged, or untracked content changes even if the diff stat stays the same.
- **fix(skills)** — Locate installed workflow helpers and the standalone commit policy from the skill directory, and stop commits when that policy is missing.
- **fix(laravel)** — Correct the Laravel 5.4 resource and Input boundaries, the 8.37 anonymous-migration floor, the 9.18 invokable rule, and Laravel 10 string-versus-array process commands.
- **fix(native-package)** — Ship Cursor and AGY native agent support files in the package, and point those agents at locators the install can resolve.
- **fix(dispatch)** — Name the missing session binding when a Cursor or AGY readonly default stays NOT_RUN, and keep that status distinct from unavailable.
- **fix(nextjs)** — Stop treating v15.5.19 as the end of the 15.x line, and date the Maintenance LTS status instead of naming a final patch.
- **fix(phpunit)** — Correct PHPUnit 10 issue handling and the event-extension target, and place the PHPUnit 11 cache and property-assertion boundaries on the versions that have them.
- **fix(distribution)** — Apply dirty preview patches from the snapshot root so Git does not reject a ./ path prefix.
- **fix(python)** — Select offline pytest runs with the exact marker expression not live, and require a shared live marker on external-service tests.
- **fix(skills)** — Pre-approve only the read-only helpers flow-guide, code-trace, and change-verdict actually run, using the Claude skill-directory token.
- **fix(flow-drive)** — Reject a REASONER_REQUIRED writer unless its dependency is a read-only reasoner with a valid conclusion.
- **fix(runners)** — Make precommit and repo-verify reject unknown arguments and print help before they resolve a repository, create a cache, or run checks.
- **fix(skills)** — Skill validation accepts the documented frontmatter fields and still rejects unknown keys.
- **fix(hooks)** — Read staged JS, PHP, and Swift paths as NUL records so quoted names still reach the configured gate.
- **fix(hooks)** — Follow TERM with a one-second KILL for portable deadlines, keep a later exit 0 from counting as success, and bound the Python tool version probe with that same deadline.
- **docs(docs)** — Record that ADR 0026 supersedes ADR 0014's contract, receipts, and gate, and that the retired reviewer hook is history.
- **docs(docs)** — Distinguish advisory BLOCK and FAIL defects from BLOCKED missing evidence without merging reviewer thresholds.
- **docs(workflow)** — Point the route example at a table hit, load the policy kernel before a conditional section, and separate the generic main fallback from this repository's develop base.
- **ci(ci)** — Require a changelog fragment changed in the same diff, so an older pending fragment cannot satisfy coverage.

## 0.66.5 — 2026-10-20 — Add a security policy with private vulnerability reporting, latest-minor support, and response targets

- **docs(security)** — Add a security policy with private vulnerability reporting, latest-minor support, and response targets, linked from both READMEs.

## 0.66.4 — 2026-10-16 — Migrate legacy project receipts with retired selected-only identities and prune retired selections from preserved Host bindings during native installer updates

- **fix(installation)** — Migrate legacy project receipts with retired selected-only identities and prune retired selections from preserved Host bindings during native installer updates.

## 0.66.3 — 2026-10-16 — Refresh Codex deep-reasoner backend guidance, resolve overlapping skill and module IDs in native shared installs, and restore retired broken symlinks on rollback

- **fix(codex-agents)** — Refresh generated deep-reasoner guidance to use the canonical codex/<model> backend selector.
- **fix(installers)** — Resolve overlapping skill and module IDs in native shared installs and restore retired broken symlinks on rollback without blocking retries.

## 0.66.2 — 2026-10-16 — Consolidate library and documentation skill families, consolidate Flow Drive runtime, declare skill handoffs in frontmatter, derive skill directory manifests, and improve test assertion evidence and recovery guidance

- **BREAKING(flow-drive)** — Flow Drive owns its transport, context, and adapter runtime and accepts unified role selectors, invocation-only cross candidates, and planner scopes. Retire the four predecessor skills and standalone bridge agent in 0.66.2; retain 0.66.1 as the compatible rollback release. External execution requires a current Host grant for the exact role, target, and authority.
- **BREAKING(skills, agents, dispatch, docs)** — consolidate library/doc modes and retire superseded forwarders

### Library and documentation families; retirement planned for 0.66.2

- Replace six library skills with `library-author` modes `author`, `testbench`,
  `composer`, `polyfill-audit`, `suite-map`, and `cell-onboard`.
- Replace three documentation skills with `doc-maintain` modes `update`,
  `codemap`, and `refactor`. Claude documentation command names remain stable;
  the existing matrix-cell-onboard command forwards to the library family.
- Retire executable agent names `agy-fast-worker`, `codex-fast-worker`, and
  `codex-deep-reasoner`. Use `agy-worker`, `codex-worker`, and `codex-reasoner`.
  Retired requests fail closed with migration guidance. Use canonical
  `codex_reasoner_model` and `codex_reasoner_effort` configuration keys.
- Keep prior `codex-bridge` retirement and its BLOCKED execution behavior.
  Keep `pr-summary`, `merge-prep`, and the approved keep-separate skills independent.
- Rollback pins release `0.66.1` using the receipt-bound installation path.
  This change does not create a release tag or publish a release.
- **feat(skills)** — Declare workflow successors in skill frontmatter and let flow-guide resolve canonical next steps with advisory handoffs.
- **feat(distribution)** — Compile directory-owned Skill distribution facts and thin command front doors with fail-closed aggregate drift checks while preserving editorial overlays and relocated runtime independence.
- **fix(local test runner and hosted assertion evidence validation)** — Local full and selected test runs now fail when a completed test file lacks valid observed assertion evidence, using the same assertion-summary validation as hosted shard verification.
- **fix(native installers and shared skill projection recovery)** — Correct guidance for receipt-owned skills replaced by symlinks or missing files; document recovery from physical backups verified against the current receipt while preserving ownership and fingerprint checks.
- **refactor(skills)** — Consolidate the selected workflow and language skills into nine self-contained task families, with target-version clarification and read-only dependency audits plus explicitly delegated bounded remediation.

## 0.66.1 — 2026-10-14 — Add Git Smart Commit change collector, fix Flow Drive private dispatch context permissions under restrictive umask, reorganize TDD workflow guidance, and repair CI validation

- **fix(flow-drive)** — Preserve private Codex dispatch context permissions under restrictive umask and clarify fresh attempt preparation and Host versus portable runner instructions.
- **fix(git-smart-commit)** — The Git Smart Commit skill reviews changes from a compact summary, rejects observed HEAD/status/numstat drift and indexed submodules requiring manual inspection, and checks the index against each authorized commit group without file-count-based reconfirmation.
- **fix(ci)** — Repair Flow Drive parameter-table formatting and check baseline privacy using literal private values instead of credential terminology.
- **docs(tdd-workflow)** — Clarify TDD modes and verification evidence, preserve settled-owner boundaries, and relocate test and mocking guidance under references with updated links.

## 0.66.0 — 2026-10-08 — Introduce Flow Drive autonomous execution, provider permissions, multi-reader coordination, bounded recovery, and isolated relocation verification

- **feat(flow-drive)** — Flow Drive now resolves one task input into a bounded execution and reports independently verified acceptance. Current Host capability evidence can authorize a bound executable target beyond a stale catalog while preserving strict target and observed-result boundaries. Native Flow Drive coordination now validates dependency graphs, preserves inherited scope and authority, runs independent readers concurrently, and serializes writers through a shared lease.
- **feat(flow-drive)** — Flow Drive now requires an answer ID for provider consent and refreshes external capabilities only after coordination selects an exact target tuple, while unanswered prompts and Host permission refusals keep external targets blocked.
- **feat(flow-drive)** — Add sanitized copied-runner QA acceptance, REQ-01–16 executable coverage, current capability refresh, and truthful nullable native target evidence while preserving explicit Provider authorization and writer lifecycle gates.
- **feat(flow-drive)** — Flow Drive supports bounded recovery through the public solo and coordinated runner with one shared retry budget, immutable attempt receipts, authorized candidate resolution, and same-Provider repair. Interrupted or unknown writers require matching stop and actual scope/diff reconciliation before release or resumption; unproven ownership suspends queued writers while independent readers can continue.
- **feat(flow-drive)** — Flow Drive relocation probes exercise the public copied runner in a blank consumer with canonical and sibling visibility denied, preserving native execution, current capability evidence, coordination, granted external targets, and valid diagnosis reuse. Standalone documentation separates required local resources and environment dependencies from optional helpers, missing independent review, and real Host/Provider support evidence.
- **fix(flow-drive)** — Reject unsafe assigned paths, bound scope snapshots, preserve uncertain writer leases, and report public acceptance separately from live runtime evidence.

## 0.65.3 — 2026-10-07 — Support CLI help aliases, ignore transient marketplace artifacts, and bind Claude config probe to installed plugins inventory

- **fix(agents-skills)** — Generation and validation CLIs support --help and -h without reading source inventories or changing projection files.
- **fix(claude-user-config)** — Bind the Claude user-config probe through supported plugin list JSON and each effective installed manifest instead of unsupported plugin details JSON.
- **fix(claude-marketplace)** — Package generation and drift checks ignore Python bytecode, `__pycache__`, OS metadata and cache-only parent directories while retaining payload and symlink validation.

## 0.65.2 — 2026-10-07 — Reconcile retired shared skills and profiles during uninstall, and restrict Claude discovery adapter to emitted skills

- **fix(host-bindings)** — Keep Claude project discovery limited to its emitted skills when other Hosts share the projection.
- **fix(codex-sync)** — Allow a fresh install after a retired profile is uninstalled while preserving verified orphaned files and their evidence.
- **fix(installer)** — Reconcile retired shared skills and their Host bindings when uninstalling from an older project receipt.

## 0.65.1 — 2026-10-06 — Streamline workflow operations guides, enable Flow Drive Codex CLI dispatch from Claude Code, and fix installer retirement and Host binding reconciliation

- **fix(installation)** — Bind native Host discovery to emitted skills while retaining legacy selected-only receipt compatibility.
- **fix(flow-drive)** — Enable scoped Codex workers and read-only reasoners from the Claude Code parent session through the attested CLI runtime; prefer --reasoner=codex or --reasoner=codex/<model>:<effort>, retain codex-cli as a compatibility spelling, and validate access, model, effort, scope and the requested reasoner gate before launch.
- **fix(distribution)** — Record the six removed GitNexus skills in the retirement ledger so ownership-aware upgrades remove unchanged stale projections and preserve conflicts.
- **fix(codex-install)** — Allow retired Codex receipts to be archived after safely missing managed and orphaned destinations are reconciled, while preserving edited content and unsafe paths.
- **docs(installation)** — Correct the AGY native plugin validation command in both installation guides and distinguish package structure from consumer project probes and runtime evidence.
- **docs(documentation)** — Define public distribution, stable skill identity, workflow/reference, and discovery terms in the domain glossary without claiming publication.
- **docs(workflow)** — Streamline operations guides into a standard 5-step development workflow, detail all 12 core workflow skill parameters and practical examples, and align skill inventories and install profile documentation with the 0.65.0 release reality.

## 0.65.0 — 2026-10-06 — Default to common plugin collection, remove Review Gate, retire third-party overlap and obsolete entries, and add session usage telemetry

- **BREAKING(Plugin installation collection)** — Select the common collection by default and retire public minimal/full/compat-v1 profile options and their generated packages, CI checks and release ownership. Historical receipts remain readable for planning, uninstall and recovery; updating a legacy profile stops before mutation. Standalone skills, language/module presets and hook profiles remain available. Optional aggregate discovery measurement uses the common selection.
- **BREAKING(harness)** — Remove the Review Gate runtime, reviewer contract, workflow coordinator, and the --review-gate setup option; reviewer agents remain available as advisory post-edit reviewers.
- **BREAKING(distribution)** — Remove the agent-architecture-audit, skill-forge, and spec-mine skills, the spec-mine command, and the agent-evaluator and spec-miner agents from every package because they contained third-party text without a retained notice.
- **BREAKING(Obsolete public front doors)** — Retire six deprecated command aliases and six bundled GitNexus wrappers while retaining canonical command owners, direct graph navigation and generic foreign-file protection.
- **BREAKING(Optional governance and workflow tools)** — Retire seven optional tool entries and their unused scripts, preserving installation protection, hook audit records, canonical AGY consumer validation, resume/context helpers and readable retirement successor history.
- **feat(workflow)** — Reuse sufficient plans and choose planning or delegation from missing outcomes, ownership, dependencies, and material risk instead of task or file counts.
- **feat(specialist-role-guidance)** — Load framework, authentication, database-engine, and migration rules conditionally, with concrete threat and failure evidence required for severity decisions.
- **feat(e2e acceptance)** — Run focused journeys once by default, select configured checks by applicability, and keep retries, project-defined thresholds, runtime gaps, and critical-journey evidence explicit.
- **feat(workflow)** — Add Flow Drive planner consult scopes with named-source bounded reads, retained discovery limits, and explicit use and blocker reporting.
- **feat(consumer acceptance)** — Scope unrequested consumer surfaces from ADR-0002 local markers, report empty scope as a blocker distinct from absent optional Hosts, preserve native runtime observations separately, and keep declared requirements fail-closed with versioned installation acceptance evidence. Requirement evidence references use stable one-based checkN slots while each evidence value retains its validated ID.
- **feat(consumer acceptance)** — Resolve declared conditional checks through fixed contract and native capability adapters, preserving required BLOCKED and FAIL outcomes and limiting runtime proof to the capability actually verified.
---
- **feat(verification)** — Reuse Codex named-role native evidence only when its capability key, current source/resource closure, delivered role artifacts, Host version, effective settings, and typed proof still match; preserve conflict origins and execution authorization while rejecting unsafe or malformed evidence inputs.
- **feat(context and discovery research)** — Keep the strict eight-scope marketplace context/discovery evaluator explicit and fail-closed; ordinary consumer acceptance does not invoke it or start model workflows, and research results remain separate from installation, runtime, and support evidence.
- **feat(release-acceptance)** — Carry selected-scope consumer acceptance through aggregation and preserve legacy exit behavior.

## Release acceptance

The consumer-gate child maps acceptance `PASS` to exit 0 and `FAIL` or
`BLOCKED` to exit 1. The outer schema-v2 release result exits 0 only for
aggregate `COMPLETE` and exits 1 for every current non-completion outcome;
legacy results without acceptance retain their existing exit mapping,
including exit 2 for `PUBLISHED_PENDING` and `BLOCKED`. The harness carries
acceptance through selected-scope aggregation and keeps installation checks
separate from raw runtime observations. AGY acceptance validates either a
concrete project binding or an isolated canonical package installation; native
runtime remains `NOT_RUN` and unsupported native requirements remain
`BLOCKED`. Release workflows validate current JSON and process exits and
summarize selected acceptance separately from observations. Readiness does not
publish or deploy.
- **feat(distribution)** — Document the skills-only OpenAI submission workflow and add candidate listing, privacy, and support metadata while keeping publication gates explicit.
- **feat(agent-model-tiers)** — Refresh GPT and Claude model defaults, align effort settings, and let resumable Claude Code work continue once without a turn cap.
- **feat(installer)** — Add --non-interactive, --yes, and --hook-profile flags for automated installation and dry runs, with explicit consent required for non-interactive installation.
- **feat(distribution)** — Add deterministic, provenance-bound skills-only OpenAI submission ZIP generation and independent validation; synchronize retained Host builders and usage catalogs around 15 common entries and 45 bundled child resources while preserving explicit legacy profiles. Consumer execution and marketplace submission remain separate acceptance steps.
- **feat(Root package.json command entrypoint)** — Add a private root package.json with npm scripts for install, test, validation, and generated-output checks; its version joins the release version lockstep.
- **feat(session-usage-audit)** — The telemetry sidecar now reports planner, descendant, and unattributed subtotals only from verified per-event links, while native sources without verified ancestry remain unattributed.
- **feat(session-usage-audit)** — Normalize supported usage counters and reconcile non-overlapping unattributed subtotals in optional telemetry.
- **feat(session-usage-audit)** — Add optional --usage-telemetry with a private nullable sidecar and explicit unsupported usage and ancestry coverage, preserving the legacy report and collection boundaries.
- **feat(verification)** — Document applicability-bound verification evidence, mutation ordering, focused checks, and explicit non-pass states for unsupported or skipped runners.
- **fix(Swift, Python, and Rust build resolvers)** — Keep required lockfiles in proposed repairs, limit resets and cleanup to evidenced authorized scope, and preserve dirty work without implying commit or push authority.
- **fix(agents-skills)** — Report a `MANAGED_ROOT_ALIAS` error telling consumers to omit `--host claude` when `.claude/skills` is a directory symlink to the managed skill root.
- **fix(agent-workflows)** — Codex role guidance now chooses inline GREEN work or worker handback from ownership, coupling, settled test seams, and material risk instead of a fixed production-file cutoff, while preserving TDD and explicit higher-priority instructions.
- **fix(review-workflow)** — Accept applicable external review evidence and reuse unchanged review outcomes without dispatching duplicate semantic reviews; reviewer roles report findings without applying fixes.
- **fix(flow-drive)** — Block `--worker=codex|agy`, CLI-backed `--worker-target`, and `--reasoner=codex` at parse time on Claude Code, report an unapplied `--plan` effort as a notice, and list the legal effort values in invalid-effort errors.
- **fix(flow-drive)** — Flow Drive step 0 now states the exact single parser command and stops as BLOCKED on a denial instead of retrying, and step 1 directs discovery to the Host's file tools and lists the only permitted shell uses.
- **fix(goal-composition)** — Align goal generation and resume guidance with outcome-based planning, shared recovery budgets, interrupted-writer reconciliation, and CLI-resolved OpenSpec paths.
---
- **fix(harness-govern)** — Remove retired T7, T10.2, and S2 Sentinel lifecycle coverage plus the dedicated Sentinel backup/restore and pending-artifact glob deletion; preserve user-owned pending files, T5 artifact backup restoration, and T10.1 version JSON validation.
- **fix(Shared skill compatibility updates)** — Preserve modified receipt-owned skill files and the accepted projection when updating canonical sources; report the ownership conflict instead of silently overwriting local edits.
- **fix(harness)** — Harness diagnostics describe the retired review hook and their current version and configuration checks without claiming ownership of Sentinel routing or review state.
- **fix(installation)** — Local skill projection updates reconcile explicitly retired entries only when receipt ownership and unchanged file fingerprints are verified, preserving conflicting files and transactional rollback.
- **fix(CI and test guardrails from the package.json retrospective)** — Light CI plans now run every Claude generated companion check, so docs-only PRs cannot leave the marketplace package stale; pre-route.sh reads stdin only when no argument is given, so test-hooks no longer hangs under npm; release fixtures derive manifests from MANIFEST_PATHS.
- **fix(agent-workflows)** — Generated Codex roles keep inline-only analysis replies free of generic review-artifact writes, and task packets select tool guidance from the recipient's capabilities while supplying required context when a tool is unavailable.
- **refactor(Agent and stack review guidance)** — Independently rewrite role and stack guidance, preserve dispatch contracts, and generate Host-neutral supporting assets from canonical owners.
- **refactor(Audit and skill stocktake runtimes)** — Independently implement the audit and stocktake utilities while preserving their public command and result contracts; replace stocktake shell logic with a package-local Node runtime.
- **refactor(Technical reference guidance)** — Independently rewrite Swift, PHP, module boundary, and issue triage references with inline authoritative citations and preserved resource ownership.
- **refactor(consumer acceptance maintenance)** — Share versioned harness-result validation across CI and release workflows and consolidate bounded descriptor reads and consumer-gate evidence normalization without changing the public contract.
- **refactor(Development validation)** — Remove automatic discovery-budget, subagent-context and consumer-readiness reports from daily CI, retain their on-demand tools and release contracts, and centralize change-scoped validation guidance without live discovery-count or token-reduction test gates.
- **refactor(skill-guidance)** — Rename dhpk-module-design to module-design while preserving stable identity and Host surfaces; align diagnosis and review evidence contracts and refine proposal, PR, handoff, intake, and dependency guidance.
- **docs(Repository agent instruction entrypoints)** — Use root AGENTS.md as the single source, with relative Claude, Codex, and Cursor aliases and linked Host reference guides.
- **docs(Documentation and telemetry planning)** — Consolidate proposal content into existing installation and audit references, publish the complete pending telemetry checklist in its issue, and remove the redundant proposals folder.
- **docs(Documentation storage and specification authoring)** — Keep development designs and evidence local under ignored docs/design/ and docs/evidence/, consolidate reusable guides and contracts in docs/, and route accepted superpowers requirements to OpenSpec.
- **docs(acceptance policy and follow-up disposition)** — Record the durable #854 acceptance applicability policy, all twelve historical follow-up dispositions, and the retained publication, ownership, compatibility, and authorization boundaries.
- **docs(agy-cli-subagent-plugin)** — Align the accepted AGY Read mapping with view_file, native compatibility, unsupported read_file frontmatter rejection, and unchanged body literals.
- **docs(TDD skill dispatch ownership)** — Align dispatch with outcome-based ownership: reuse adequate RED/GREEN evidence, resolve unsettled test seams or runtime setup with specialist help, and preserve explicit tdd-guide requirements and mechanical GREEN workers.
- **docs(docs)** — Remove internal issue-number tracking markers from user and maintainer guide headings.
- **docs(Telemetry and cutover planning)** — Share telemetry and cutover planning through their existing specifications, issue checklist, audit reference and installation guide while keeping implementation, installation and retirement as separate checkpoints.
- **docs(Session usage telemetry specification)** — Consolidate the eight maintainer-adopted telemetry requirements into one OpenSpec capability, with proposed adapter context in the existing audit reference and the complete pending implementation checklist in issue #817.
- **docs(Marketplace documentation)** — Remove the standalone licensing review document and its links; maintain source acknowledgments with the relevant content.
- **docs(yii-1.1)** — Rewrite the four `dhpk-yii1-php56-development` references as dhpk-authored guidance and drop their unverified Context7 source claims.
- **test(Consumer scope tests)** — Isolate default installation acceptance and release receipt tests from checkout-local Host configuration, replacing a surface-count quota with explicit fixture evidence while preserving installation, JSON, exit-code and receipt contracts.

## 0.64.4 — 2026-10-01 — Preserve hidden selected Codex skills, add test writing and timing standards, and warn on unregistered test suites

- **fix(project-skills)** — Preserve hidden selected Codex skills when installing or removing another Host binding.
- **docs(coding-standards)** — Require commit messages to describe only the change, without Co-authored-by, Signed-off-by, or other identity trailers, and point duplicated tautological-test guidance at the tdd-workflow tests.md owner.
- **docs(tdd-workflow)** — Add independent-oracle, discrimination, single-owner, and rejection-checklist rules to the test-writing guidance and a matching reviewer checklist in CODING_STANDARDS.md.
- **ci(test-timing)** — Report warn-only diagnostics when a test file exceeds 180 seconds or shard runtimes exceed a 2.0 ratio.
- **ci(ci)** — CI warns when newly added flat test suites lack a valid owner registration.

## 0.64.3 — 2026-09-29 — Avoid Codex runtime skill collisions in project projection

- **fix(agents-skills)** — Keep Codex runtime support skills under the native installer when generating project Host Bindings.

## 0.64.2 — 2026-09-29 — Fail dependency audits on invalid package manager evidence

- **fix(dep-audit)** — Fail dependency audits when the package manager returns invalid or incomplete evidence, while preserving severity gating for valid findings.

## 0.64.1 — 2026-09-27 — Fix shared projection and symlink installer errors

- **fix(installer)** — Report conflicting skill symlinks and symlinked Cursor managed directories with actionable errors instead of misleading diagnostics or a Python traceback.
- **fix(installer)** — Skip relocatable Shared Project Projection when the plugin or source root overlaps the project root, keep Native Projection, and mark leftover Host transaction journals rolled_back instead of leaving them active.

## 0.64.0 — 2026-09-25 — Delegate Cursor and Codex-sync skills to the shared project projection

- **feat(installer)** — Uninstalling Cursor or Codex-sync now drops only that Host's Host Bindings and native assets. Shared skills stay until no remaining Host Binding references them; unowned files stay in place, and modified managed content fails closed.
- **feat(installer)** — Codex-sync install now materializes the profile's declared projection set into `.agents/skills` and binds `.codex/skills/<name>` as per-skill Host Bindings. Internal runtime-support skills stay as native copies. A second Host unions the shared tree without rewriting the first Host's bindings.
- **feat(installer)** — Cursor Host Bindings now choose `direct` only from a Cursor discovery consumer-probe PASS record; missing, failed, or non-discovery evidence keeps per-skill `native-link` fallbacks.
- **feat(installer)** — Cursor project-local install now materializes skills into `.agents/skills` and binds `.cursor/skills/<name>` as per-skill native-link Host Bindings instead of copying native skill trees.
- **feat(installer)** — Cursor and Codex-sync `--update` now migrates unchanged receipt-owned native skill copies onto shared Host Bindings, keeps hand-edited copies until `--adopt`, and leaves unowned dests in place; `--plan --json` lists each leftover as migrate, keep-modified, or unowned without writing.
- **feat(distribution)** — `manifests/profile-projection-sets.json` declares each install profile's Cursor and codex-sync skill projection set; `catalog.js --write` generates it and `--check` fails CI when a set is stale.
- **feat(installer)** — Default `--install rules` writes a project-delta stub instead of copying upstream policy; `--vendor` restores the discouraged verbatim copy.
- **fix(agents-skills)** — Stop `--update` from carrying deleted skill files into managedPaths so validation passes after canonical source deletions.
- **fix(consumer-probe)** — Load the checkout distribution inventory when probing Cursor packages if `--inventory` is omitted, so declared runtime-support overlays pass structural validation.
- **fix(consumer-gate)** — Cursor project-local consumer validation now requires per-skill native-link Host Bindings and shared `.agents/skills` trees instead of native `managed_entries.skills` copies.
- **fix(installer)** — Skip Cursor/Codex commands and agents whose `skills/<id>/` dependencies are outside the selected profile, and report them as excluded on plan.

## 0.63.2 — 2026-09-24 — Fix bounded runner systemd expansion and dep-audit empty counts, update CI workflows to Node 24 and Ubuntu 26.04

- **fix(bounded-test-runner)** — Pass --expand-environment=no to systemd-run in the bounded Linux test runner, because systemd 259 (Ubuntu 26.04) expands ${VAR} in scope arguments and blanked the inline cgroup check, failing every bounded run with "cgroup v2 path is unavailable".
- **fix(dep-audit)** — Report zero findings instead of blank severity counts when the package-manager audit produces no output (timeout, offline, or no lockfile), since jq prints nothing for an empty audit file.
- **chore(ci-workflows)** — Move the pinned GitHub Actions to their Node 24 majors (upload-artifact v7.0.1, download-artifact v8.0.1, setup-node v7.0.0, markdownlint-cli2-action v24.2.0), pin every Linux job in CI and Release to ubuntu-26.04 ahead of the ubuntu-latest migration, and make the workflow policy reject any other Linux runner label so CI and Release cannot drift onto different images.
- **ci(release)** — Release PRs now rehearse the tag-only verification (shared `release-verify.sh` dry-run plus the consumer gate) before merge, CI and the tag job share one test environment, and `release-runner.sh prepare` derives its file scope from `prepare-release.js paths`.

## 0.63.1 — 2026-09-23 — Release workflow installs ripgrep before repository tests

- **fix(release-workflow)** — Install ripgrep in the Release workflow before rerunning the bounded repository tests, matching CI, so the isolated code-trace and deploy-list fixtures no longer fail on the Ubuntu runner.

## 0.63.0 — 2026-09-23 — Publish self-contained Skill directories, portable command skills, and GPT-6 defaults

- **BREAKING(skill-packaging)** — Remove per-Skill skill-package.json descriptors so no file is injected from outside a Skill directory, move the precommit, repo-verify, harness-audit, and opsx-apply-resume scripts into their Skill directories without shims, and publish complete Skill directories in Claude profile and AGY packages (new receipts omit skillPackageClosure).
- **feat(codex-native)** — Ship the 16 portable command skills plus js-static-check-strategy, matrix-cell-onboard, and release-creator in the Codex native package, growing it from 13 to 32 selected skills.
- **feat(model-economics)** — Move Codex role and CLI-worker defaults to GPT-6 (`gpt-6-sol` replaces GPT-5.6 Sol and Terra, `gpt-6-luna` replaces GPT-5.6 Luna), pin Claude Code and Cursor Claude routes to Opus 5.5, and refresh published model pricing; existing `codex_*_model` overrides keep working.
- **fix(portable-command-skills)** — Resolve skill entry scripts through the physical Skill directory instead of CLAUDE_PLUGIN_ROOT, report leftover legacy resume helpers during setup, surface runner-log write failures, fix a macOS mktemp collision in post-obs.sh, and state a non-use boundary on every command front door.
- **refactor(portable-command-skills)** — Extract command workflows into portable skills with prefix-free public names, thin Claude entry points, and self-contained Skill directories; retain explicit Host capability and consumer-evidence boundaries.

## 0.62.4 — 2026-09-18 — Fix Codex probe timeout, agents-skills update drift, and Claude marketplace package sync

- **fix(agents-skills)** — Allow `gen-agents-skills --update` to overwrite drifted receipt-owned managed files from current canonical sources.
- **fix(marketplace)** — Keep the generated Claude marketplace package in sync during release preparation and PR CI.
- **fix(codex)** — Allow the Codex plugin-list activation probe enough time for remote marketplace queries, with an env override.

## 0.62.3 — 2026-09-18 — Fix piped JSON CLI output and bot changelog gate

- **fix(changelog)** — Render release-note entries as Markdown list items so each entry keeps its own line instead of collapsing into one paragraph.
- **fix(cli)** — Prevent JSON-emitting CLI output from being truncated when piped to another tool.
- **ci(dependabot)** — Exempt bot-authored pull requests from the changelog fragment coverage gate.

## 0.62.2 — 2026-09-17 — Restore release publication in the no-checkout publish job

- **fix(release)** — Bind GH_REPO in the no-checkout publication job so the GitHub Release is created instead of failing on repository resolution.

## 0.62.1 — 2026-09-17 — Fix release workflow verifier digest prefix

- **fix(release)** — Bind the sha256 scheme prefix to the trusted publication verifier digest in the release workflow.

## 0.62.0 — 2026-09-17 — Default to four capabilities, remove retired entry points, and converge simplify workflow

- **BREAKING(distribution)** — Remove the retired public skill, agent, and command entry points; clean installs now expose the four-capability minimal profile and require receipt-bound migration or version-pinned rollback.
- **feat(distribution)** — Default new installations to the four public workflow capabilities and add a shared, ownership-safe installation plan and receipt contract across supported surfaces.
- **feat(commands)** — Upgrade `/dhpk:simplify` with diff-first scoping, parallel cleanup angles, and truthful fallback disclosure while preserving its test and safe-deletion gates.
- **fix(consumer-gate)** — Record the resolved Claude CLI version in consumer verification evidence and release job summaries.
- **fix(multi-ai-sync)** — Recognize the canonical `.agents/skills` project projection during multi-platform sync validation.
- **chore(config)** — Optimize gitignore patterns for runtime receipts and track domain CONTEXT.md SSOT.

## 0.61.0 — 2026-09-15 — Normalize command and skill discovery with structured usage cards

- **feat(command-skill-discovery)** — Normalize command and Skill discovery with structured usage cards and explicit Host-only dispositions.

## 0.60.1 — 2026-09-15 — Fix AGY package publication validation

- **ci(agy-package)** — Keep canonical skill package manifests out of the published AGY package so release consumer verification accepts the platform path contract.

## 0.60.0 — 2026-09-15 — Package Flow Guide runtime closure with Flow Drive and harden CI test isolation

- **feat(flow-runtime)** — Package the Flow Guide runtime closure with Flow Drive across supported distribution surfaces, with explicit local-resource loading and fail-closed path validation.
- **fix(ci)** — Fix harness receipt identity test fixture isolation under parallel workers and synchronize generated Claude marketplace package assets.

## 0.59.0 — 2026-09-14 — Unify external project agent projection, provider-shaped adapters, and relocatable distribution plans

- **feat(distribution-projection)** — Establish a deterministic, read-only characterization baseline for the shared project skill projection across Claude, Codex, Cursor, and AGY.
- **feat(distribution-projection)** — Compile an explicit portable-core project projection plan with Host bindings, dependency closure, ownership, and deterministic fingerprints.
- **feat(distribution-projection)** — Publish a relocatable project skill projection with receipt-owned lifecycle, recovery, and rollback metadata.
- **feat(distribution-projection)** — Add compiler-bound Provider-shaped project skill adapters, self-contained AGY direct files, and an isolated exact-artifact consumer gate.
- **docs(distribution-projection)** — Document the shared project skill projection, Host adapters, receipt ownership, and evidence-bound installation behavior.

## 0.58.3 — 2026-09-13 — Safe marketplace cache and cross-platform compatibility projections

- **feat(agents-skills-compatibility)** — Project-local skills can now be generated once into `.agents/skills` for Cursor and Antigravity while platform-native agent and rule paths remain explicit.
- **fix(agy-install-path)** — AGY installation now uses the inventory-owned official path by default, detects legacy installations without mutating them, and provides an explicit receipt-safe migration action with rollback protection.
- **fix(claude-marketplace)** — Publish Claude marketplace installs from a physical package without the development root CLAUDE.md and validate the installed cache under --strict. If the CLI omits installPath, the evidence is NOT RUN, the gate fails closed, and completion is blocked without an official PASS.

## 0.58.2 — 2026-09-12 — Dual-platform bounded release preflight

- **chore(release-gate)** — Support guarded release preflight on Linux cgroup and macOS portable bounded runners.

## 0.58.1 — 2026-09-12 — Accept symlinked Cursor local package roots in CLI probe

- **fix(cursor-cli)** — Allow the bounded Cursor CLI probe to accept documented symlink aliases for local package roots.

## 0.58.0 — 2026-09-11 — Provider-neutral subagent orchestration, platform gates, and CLI context portability

- **fix(cli-dispatch-context)** — Make CLI context creation portable and race-safe on macOS by writing through a pinned parent descriptor.
- **fix(macos-portability)** — Make harness skill path checks compatible with BSD and GNU realpath implementations.
- **docs(markdown-format)** — Unify tracked Markdown formatting and tighten agent-facing documentation contracts across canonical and generated documentation surfaces.

## 0.57.1 — 2026-09-11 — Release parity fixes and macOS platform compatibility

- **fix(release)** — Claude profile packages (minimal, full, compat-v1) are now kept in version parity with the plugin release, and the release gate fails on drift.
- **fix(codex-discovery)** — check-codex-discovery now consults real Codex activation, so a source-tree native package is no longer reported as a duplicate runtime provider.
- **fix(release)** — Fix consumer/release probes misreading macOS's /var -> /private/var temp-directory alias as an unsafe symlink, which could falsely block Cursor/Codex consumer verification.

## 0.57.0 — 2026-09-10 — Native-first dispatch and Sentinel retirement

- **BREAKING(review-gate)** — Remove the legacy Review Sentinel mechanism (`.pending-*` marker files, resumed-review-obligation reconciliation, and the PostToolUse edit-arming hook); reviewer dispatch is now an orchestrator/AI judgment call against the trigger table in `rules/execution-policy.md`, not a hook-armed marker file.
- **feat(execution-policy)** — Add native-first fallback classification and partial-writer handoff safeguards without silently switching providers or dropping dirty work.
- **feat(execution-policy)** — Make automatic delegated dispatch native-only by default so external provider CLIs are not probed unless explicitly selected.
- **chore(review-gate)** — Remove the unused Sentinel-retirement evidence gate (20-outcome ledger, single-maintainer authorization track); Sentinel retirement is now a direct maintainer decision recorded in ADR-0018.

## 0.56.0 — 2026-09-09 — Single-maintainer Sentinel retirement track and agent schema deduplication

- **feat(review-gate)** — Add a single-maintainer authorization track for Sentinel retirement evidence (issue #375), letting a solo maintainer's time-separated, CI-corroborated self-authorization substitute for a distinct-party reviewer.
- **fix(review-gate)** — Fix a TypeError in the retirement Accepted-Outcome Cost comparator when a CUTOVER cohort has a matching baseline cohort, and split review-gate-retirement.js under the file-size guideline.
- **refactor(agents)** — Point sentinel reviewer closing clearance at the artifact and reviewer contracts instead of restating hook-owned sentinel rules. Codex projection rewrites that pointer into `.codex/artifacts` manual-review semantics.
- **refactor(agents)** — Point canonical agent prompts at official Claude Code schema and existing policy SSOTs instead of restating harness copies, and enforce labeled local policy in the agent validator.

## 0.55.0 — 2026-09-08 — Add Review Gate runtime observation checkpoint

- **feat(review-gate)** — Add bounded Claude reviewer observations for BASELINE and OBSERVE while preserving Sentinel as the sole enforcement authority.
- **feat(review-gate)** — Add a Codex Review Gate submission adapter that runs Codex review waves through the shared Reviewer Contract and Review Gate, inert until explicitly activated and never authoritative over Sentinel.
- **feat(review-gate)** — Add a shared black-box differential corpus and a pure PASS/BLOCKED/UNAVAILABLE/NOT_RUN conformance report that drives Claude, Codex, CI, and Git-provider Review Gate adapters through the same scenarios, carries every focused Sentinel case forward, and cannot itself promote a migration phase.
- **feat(review-gate)** — Add maintainer-authorized `DUAL_ENFORCE` migration with fail-closed Sentinel/Review Gate agreement checks and scoped one-phase diagnostic rollback to Sentinel-authoritative `OBSERVE`.
- **feat(review-gate)** — Add a replay-backed Review Gate lifecycle with trusted lane evidence, scoped receipt reuse, remediation continuity, and expiring authority overrides.
- **feat(review-gate)** — Add an authenticated append-only Receipt Store with trusted-head replay, fenced lease journals, producer trust, and redacted content-addressed evidence.
- **feat(review-gate)** — Add a deterministic Risk Router that produces immutable Work Records and named-risk Review Plans without dispatch or workflow authority.
- **feat(review-gate)** — Add an opt-in migration-observation checkpoint with explicit setup, risk-routed reviewer requests, structured companion validation, durable observation receipts, and redacted status without changing Sentinel authority.
- **feat(review-gate)** — Add a provider-neutral Receipt Bundle transport plus CI and Git-provider verification adapters, and derive PR-creation authorization and Delivery Complete/archive eligibility from typed post-merge evidence, all inert observation with no change to Sentinel authority.
- **feat(review-gate)** — Add a risk-adaptive local Workflow Coordinator that derives immutable workflow state from trusted receipts while Sentinel remains authoritative.
- **feat(review-gate)** — Add the versioned platform-neutral reviewer request, result, finding, and legacy compatibility contract.

## 0.54.2 — 2026-09-05 — Correct consumer validation and installation diagnostics

- **fix(consumers)** — Correct Claude checkout validation guidance and expose stale receipt diagnostics when a native Codex plugin blocks project-local updates.

## 0.54.1 — 2026-09-05 — Consolidate skill families and harden cross-platform consumers

This candidate includes the unpublished 0.54.0 changes and subsequent fixes.

- **BREAKING(skill-discovery)** — Retire 21 duplicate or superseded identities with alias-free rollback to 0.53.0. Keep `git-smart-commit` unchanged and retire `agy-commit`; version-specific Laravel and PHPUnit notes now use selectors under `laravel` and `phpunit`.
- **feat(codex-sync)** — Enforce mutual exclusivity between Codex project-local sync and enabled native plugin dhpk@dhpk with preflight guards and duplicate provider detection.
- **feat(flow-ownership)** — Give `flow-guide` the `help`, `route`, `rules`, `next`, and `close` guidance actions. Make `flow-drive` an explicit-only, mode-free implementation entry for confirmed specifications or changes; proposal authoring belongs to external `$openspec-propose`.
- **feat(harness-govern)** — Consolidate health, budget, fill, revise, and sync governance under harness-govern.
- **fix(installer)** — Fixed AGY plan and status incorrectly blocking intact installations during upgrades while preserving receipt ownership and collision checks.
- **fix(codex-discovery)** — Return structured BLOCKED evidence and safe remediation when Codex discovery cannot compute a provider fingerprint.
- **fix(installer)** — Fixed Codex and Cursor project-local install and update failures on macOS.
- **fix(harness-govern)** — Validate mandatory Claude sources from the dhpk checkout root, reject invalid source markers without consumer fallback, and bound manifest reads to regular files of at most 1 MiB while preserving valid symlink support.
- **docs(docs)** — Add quick-reference cheat sheet and navigation links for skills and slash commands.
- **docs(codex)** — Document progressive parameter discovery through `$flow-guide help` and `$flow-guide help <skill>`, with generated metadata links. OnePassword authentication remains the operator action `op signin`.

## 0.54.0 — 2026-09-04 — Consolidate remaining skill families and make Codex usage discoverable

This entry records the 0.54 migration contract and documentation metadata; it is
not runtime, deployment, marketplace, or release evidence.

- **BREAKING(skill-discovery)** — Retire 21 duplicate or superseded identities with
alias-free rollback to 0.53.0. Keep `git-smart-commit` unchanged and retire
`agy-commit`; version-specific Laravel and PHPUnit notes now use selectors under
`laravel` and `phpunit`.
- **feat(codex-sync)** — Enforce mutual exclusivity between Codex project-local sync and enabled native plugin dhpk@dhpk with preflight guards and duplicate provider detection.
- **feat(flow-ownership)** — Give `flow-guide` the `help`, `route`, `rules`, `next`,
and `close` guidance actions. Make `flow-drive` an explicit-only, mode-free
implementation entry for confirmed specifications or changes; proposal authoring
belongs to external `$openspec-propose`.
- **feat(harness-govern)** — Consolidate health, budget, fill, revise, and sync
governance under `harness-govern`.
- **docs(codex)** — Document progressive parameter discovery through
`$flow-guide help` and `$flow-guide help <skill>`, with generated metadata links.
OnePassword authentication remains the operator action `op signin`.
- **docs(docs)** — Add quick-reference cheat sheet and navigation links for skills and slash commands.

## 0.53.0 — 2026-09-03 — Consolidate skill capability families across harness surfaces

- **feat(skill-capability-families)** — Consolidate skill discovery, workflow, review, and tracing capabilities into portable family surfaces across supported harnesses.

## 0.52.0 — 2026-09-03 — Retire Codex MCP capability identities, consolidate Laravel and PHPUnit version families, and materialize Claude profile bundles

- **BREAKING(codex-mcp)** — Retire legacy Codex MCP capability identities and route implementation and review workflows through portable execution paths.
- **feat(distribution)** — Materialize Claude capability profile bundles and validate aggregate discovery context budget in CI.

## 0.51.0 — 2026-09-01 — Reject unknown Codex role handoffs and guard distribution inventory regeneration

- **feat(codex)** — Reject unavailable or unknown role handoffs in generated Codex projections.
- **fix(distribution)** — Prevent inventory regeneration from overwriting curated v2 distribution policy.

## 0.50.5 — 2026-09-01 — Prove Codex named-role runtime with disposable trusted CODEX_HOME

- **fix(consumer-gate)** — Use a disposable trusted CODEX_HOME and rollout JSONL as named-role runtime evidence, and do not pass --ephemeral.
- **fix(distribution)** — Keep the clean-checkout gate on distribution generate only, so validate and verify can run while parallel tests or local WIP dirty the tree.
- **docs(codex)** — Clarify named-role runtime evidence: use a non-built-in canary, record CUSTOM_AGENT_REGISTRY_UNAVAILABLE only from typed registry failure, and do not treat a text marker as PASS.

## 0.50.4 — 2026-08-31 — Fix Codex named-specialist cold dispatch packets

- **fix(codex)** — Ensure named specialist subagents use standalone cold dispatch packets without overriding role defaults.

## 0.50.3 — 2026-08-30 — Harden release publication and develop reconciliation

No user-visible changes in this release.

## 0.50.2 — 2026-08-29 — Harden release publication against squash provenance drift

No user-visible changes in this release.

## 0.50.1 — 2026-08-29 — Issue #237 runtime-proof runner and exact-head provenance

No user-visible changes in this release.

## 0.50.0 — 2026-08-29 — Publish portable dhpk-do as the explicit router across Claude, Cursor, and Codex

- **feat(dhpk-do)** — Publish portable `$dhpk-do` as the explicit router across Claude, Cursor, and Codex, with thin host adapters and typed route results.

## 0.49.1 — 2026-08-29 — Allow AGY skill scripts, canonicalize CLI role labels, and idle-align develop after release

- **fix(agy-plugin)** — Allow skill scripts subdirectories during AGY package structure validation so nested runtime assets do not cause false-positive consumer gate failures.
- **fix(release)** — After a successful release, align idle develop onto main with force-with-lease when trees match; keep a conflict-loud --no-ff merge when develop has unique work.
- **docs(docs)** — Use canonical CLI role IDs as the primary labels in policy docs and hook liveness matching, keeping legacy aliases for the compatibility window.

## 0.49.0 — 2026-08-28 — Unify external CLI transport and canonicalize CLI role vocabulary

- **feat(cli-role-dispatch)** — Canonicalize CLI role dispatch vocabulary across skill mirrors and platform projections, with a shared cli-role-resolver and reconciled agent skill mirrors.
- **feat(cli-transport)** — Unify the Codex/AGY external CLI transport path into a single hardened dispatch module shared by agent-facing skills.
- **fix(codex-install)** — Detect and fail closed on Codex skill receipt provenance drift during install-codex-skills sync instead of trusting a stale receipt.
- **fix(cursor-sync)** — Validate current project-local Cursor receipts and projections without requiring a consumer-local package root.
- **docs(docs)** — Add CODING_STANDARDS.md documenting reviewer checks for generated distribution/provenance, consumer evidence, and OpenSpec archive changes.
- **ci(ci)** — Run the repository test suite in a bounded weighted worker pool to shorten CI validation time.

## 0.48.3 — 2026-08-26 — Harden Cursor and AGY consumer probes with exact terminal evidence, isolated loader attestation, and redacted diagnostics

- **fix(consumer-runtime)** — Harden Cursor and AGY consumer probes with exact terminal evidence, isolated loader attestation, and redacted diagnostics.

## 0.48.2 — 2026-08-26 — Run harness preflight and consumer verification without creating untracked files in the working directory

- **fix(release-workflow)** — Run harness preflight and consumer verification without creating untracked files in the working directory.

## 0.48.1 — 2026-08-26 — Handle unavailable harness facade preflight outcomes as non-blocking in the release workflow

- **fix(ci)** — Handle unavailable harness facade preflight outcomes as non-blocking in the release workflow.

## 0.48.0 — 2026-08-26 — Add exact-head consumer-runner preflight diagnostics and embed opsx orchestration decision policy

- **feat(consumer-runtime)** — Add exact-head consumer-runner preflight diagnostics while keeping authenticated runtime evidence fail-closed.
- **feat(orchestration-policy)** — Add a project-owned orchestration gate for reasoner, planner, review, archive, Draft PR, and completed-CI delivery decisions.

## 0.47.1 — 2026-08-25 — Allow skill references during AGY package structure validation

- **fix(agy-plugin)** — Allow skill references subdirectories during AGY package structure validation so nested supporting assets do not cause false-positive consumer gate failures.

## 0.47.0 — 2026-08-25 — Consolidate canonical skill portfolio and scope default workflow capability bundles

- **feat(skill-portfolio)** — Consolidate the canonical skill portfolio with explicit successor routes, retirement diagnostics, and safe cross-platform projections.

## 0.46.1 — 2026-08-25 — Keep pending consumer evidence non-blocking and make release manifest checks version-flexible

- **fix(release-consumer-verification)** — Keep expected PUBLISHED_PENDING consumer evidence visible without failing the release CI job, while retaining failures for unhealthy or blocked verification.
- **fix(release-workflow)** — Make release manifest characterization checks ignore only version metadata changes while retaining non-version drift detection, and refresh the bilingual agent workflow guidance and platform support badges.

## 0.46.0 — 2026-08-24 — Run consumer probes during release aggregation, isolate Cursor probes with bubblewrap, and bind harness receipts to execution identity

No user-visible changes in this release.

## 0.45.0 — 2026-08-23 — Add harness receipt verification, agent workflow guidance, and safe release staging

- **feat(harness)** — Add a unified cross-platform harness facade with identity-bound receipts and deterministic workflow evidence.
- **docs(agent-guidance)** — Document GitHub issue triage, domain context, and canonical agent guidance for repository workflows.

## 0.44.0 — 2026-08-21 — Add profile-scoped capability bundles, normalize consumer evidence, and optimize subagent warmstart context

- **feat(bundles)** — Add profile-scoped Claude capability bundles for tailored agent and skill exposure.
- **feat(consumer-gate)** — Normalize consumer evidence semantics across Claude, Codex, Cursor, and AGY with explicit execution states.
- **feat(review-lifecycle)** — Centralize review lifecycle identity and binding across orchestration hooks.
- **refactor(agent-context)** — Optimize subagent warmstart context budgets and deduplicate context fingerprints.

## 0.43.0 — 2026-08-20 — Unify distribution contracts, retire Gemini CLI sync, and deduplicate Codex discovery surfaces

- **BREAKING(distribution)** — Replace per-platform package validation entrypoints with the unified `dhpk distribution` contract and retire Gemini CLI sync support while retaining native AGY packages.
- **fix(codex-discovery)** — Deduplicate identical project-local and native Codex skill discoveries while preserving conflict evidence and read-only remediation guidance.

## 0.42.2 — 2026-08-19 — docs: treat Cursor marketplace hash cache as non-SSOT; fix consumer-gate CLI stub test cleanup

- **docs(cursor-install)** — Document that Cursor marketplace hash cache is not SSOT, and warn from install-cursor-harness --plan when it drifts.

## 0.42.1 — 2026-08-18 — Harden CLI wrappers and discovery probes, and rewrite agent traps

- **fix(cli-wrappers)** — Adapt run-agy.sh and run-codex.sh to agy 1.1.13 soft-deny diagnostics and Codex 0.147.0 additive --output-schema.
- **fix(agy-discovery)** — Treat empty isolated AGY native discovery on a valid package as SKIP_INCOMPATIBLE, not a package-shape FAIL.
- **fix(claude-consumer-gate)** — Uninstall the throwaway project-scope Claude plugin and marketplace before deleting consumer-gate temp projects.
- **fix(cursor-probe)** — Map a silent Cursor `--plugin-dir` hang to `SKIP_INCOMPATIBLE` with `no_stdout`, not a package FAIL.
- **docs(agent-traps)** — Rewrite stack trap sheets into unique agent×stack rows with Non-apply bounds, and treat them as a writing-for-agents document class.

## 0.42.0 — 2026-08-18 — Retire continuous-learning-v2, enforce canonical skill counts, and sync AGY generator pin

- **BREAKING(skills)** — removed the dormant `dhpk-continuous-learning-v2` skill and its `/dhpk:evolve`, `/dhpk:promote`, `/dhpk:instinct-status`, `/dhpk:instinct-import`, and `/dhpk:instinct-export` commands; the observer was never registered in the shipped hooks and any local `~/.local/share/dhpk-homunculus` data is now orphaned and safe to delete by hand.
- **fix(release)** — prepare-release write now syncs the bilingual AGY generator version pin with the release target.
- **ci(count-integrity)** — catalog.js now enforces the canonical skill count and the Claude-published skill count across README, skills/INDEX.md, and the bilingual distribution/migration docs, so a retired skill can no longer leave a stale count behind.

## 0.41.2 — 2026-08-17 — Include native AGY package in release version parity

- **fix(release)** — Include the native AGY package in version-parity checks and regenerate it during release preparation.

## 0.41.1 — 2026-08-16 — Fail-close Codex collision exits, mount native AGY discovery, and pass trust flags to launch-scoped Cursor probes

- **fix(agy-installation)** — Mount the AGY package at the consumer plugin path and stop treating import-only `agy plugins list` JSON as native discovery evidence.
- **fix(codex-project-local-sync)** — Make `--update` exit non-zero while an unowned Codex collision remains, so a partial receipt cannot be treated as current without `--adopt`.
- **fix(cursor-consumer-probe)** — Pass `--trust` and ignore stdin on launch-scoped Cursor probes so authenticated discovery does not hang on a workspace-confirmation prompt.

## 0.41.0 — 2026-08-15 — Add Cursor project-local harness with standalone installation and projection contracts

- **feat(cursor-sync)** — Add a Codex-parity project-local Cursor harness (`cursor/` projection plus `install-cursor-harness.sh`) so consumers can install skills, subagents, `.mdc` rules, and commands into `.cursor/` without depending on the marketplace plugin. Rewritten harness paths point at installed `.mdc` rules, `.cursor/agents/`, and `.cursor/dhpk/` supporting assets. Cursor agent frontmatter uses `cursor-grok-4.6-high` for general workflow roles and `composer-2.5-fast` for `doc-reviewer`, `docs-lookup`, and `doc-updater`.

## 0.40.1 — 2026-08-15 — Harden consumer probes, AGY checkout diagnostics, and Codex projection adoption

- **fix(agy-installation)** — Add read-only foreign-checkout ownership diagnostics and fail-closed recovery guidance for AGY targets.
- **fix(codex-project-local-sync)** — Add read-only collision planning and explicit, rollback-safe adoption for stale project-local Codex projections.
- **fix(cursor-consumer-probe)** — Bound Cursor launch-scoped consumer probes with finite timeout, output limits, redacted JSON diagnostics, and explicit BLOCKED timeout evidence.

## 0.40.0 — 2026-08-14 — Add native AGY CLI plugin generation, receipt-owned installation, and isolated verification support

- **feat(agy-cli)** — Add native AGY CLI plugin generation, receipt-owned installation, and isolated verification support.

## 0.39.0 — 2026-08-14 — Harden distribution projections, add platform lifecycle CLI, and achieve skill routing parity

- **feat(discovery-routing)** — Add inventory-owned Laravel and PHPUnit compatibility routing and concise discovery metadata.
- **feat(skill routing and projection parity)** — Preserve Laravel and PHPUnit legacy routes through deterministic family routing while keeping conditional references and Claude/Codex projection metadata in parity.
- **feat(platform-installation)** — Add a strict read-only dhpk-install lifecycle CLI that emits deterministic plans while retaining existing write routes until adapters are characterized.
- **chore(Agent Plugin distribution projection)** — Route the existing Agent Plugin generator through the shared compiler and staged artifact store while preserving its public CLI and package bytes.
- **chore(distribution projection architecture)** — add deterministic compiler, immutable projection contracts, and a fail-closed artifact store boundary
- **chore(Claude distribution projection)** — Route Claude inventory generation and validation through the shared compiler and evidence contract while preserving existing CLI output and exit behavior.
- **chore(Codex native distribution projection)** — Route Codex native package generation and verification through the shared compiler and staged artifact store while preserving existing CLI behavior and package bytes.
- **chore(Cursor distribution projection)** — Route Cursor package generation and verification through the shared compiler and staged artifact store while preserving existing CLI behavior and support-state semantics.
- **chore(orchestration governance)** — preserve reviewer lifecycle compatibility while binding dispatch identities and Sentinel clearance to hook-owned evidence.
- **chore(projection governance)** — Document shared projection ownership, rollback, stage-bound evidence, and orchestration/Sentinel boundaries while retiring unreachable legacy writers.

## 0.38.2 — 2026-08-13 — Fix installer UTC timestamp deprecation and align historical validation docs

- **fix(codex-installer)** — Replace deprecated UTC timestamp APIs while preserving installer receipt and backup formats.
- **docs(bootstrap-docs)** — Align historical validation guidance with separate Claude marketplace and Codex-native package contracts.

## 0.38.1 — 2026-08-13 — Clean Python bytecode from Codex projections and repair operational docs

No user-visible changes in this release.

## 0.38.0 — 2026-08-12 — Harden session audit, agent orchestration, and platform support projections

- **feat(platform-support)** — Add deterministic Agent Plugin and Cursor Plugin projections with independent provenance, validation, installation guidance, and release gates.
- **feat(orchestration)** — Harden session-audit evidence, reviewer lifecycle provenance, OpsX routing, and Codex projection validation with fail-closed verification and durable audit coverage.

## 0.37.0 — 2026-08-07 — Expand Codex subagent coverage and tune model default economics

- **feat(codex)** — Expand Codex subAgent coverage with e2e, migration, frontend, planning, and specification roles and tune model effort defaults.

## 0.36.0 — 2026-08-06 — Add local session usage audit skill

- **feat(session-usage-audit)** — Add a local session audit skill that redacts usage evidence, verifies dhpk findings, and prepares duplicate-safe issue handoffs.

## 0.35.1 — 2026-08-06 — Repair official plugin validation, safe installer reconciliation, and agent-facing operation guidance.

- **fix(open-issue-guards)** — Repair official plugin validation, safe installer reconciliation, and agent-facing operation guidance.

## 0.35.0 — 2026-08-05 — Unify Claude and Codex skills, canonical sources, and distribution surfaces

- **feat(skill-platform)** — Unify Claude and Codex skills under collision-safe dhpk names, one flat canonical source, safer distribution installs, and a smaller deterministic hook and command surface.

## 0.34.1 — 2026-08-05 — Fix review gate observability, skill health check resilience, codex agent projection, and codex distribution safety

- **fix(codex-agent-projection)** — Preserve safety and review contracts when projecting Claude agent roles into a clean Codex consumer.
- **fix(codex-distribution)** — Make Codex synchronization ownership-aware, path-safe, and explicit about fallback/native surface parity.
- **fix(review-gate)** — Scope misplaced review diagnostics to fresh dispatch/session provenance and render every generated review sentinel badge in the statusline.
- **fix(skill-health-check)** — Report malformed skill, command, and agent entries as deterministic P1 findings and accept qualified cross-skill references without stack traces or host-path leaks.

## 0.34.0 — 2026-08-04 — Add role-aware Codex timeout budgets and timeout recovery safeguards

- **feat(codex-timeout)** — Configure role-aware Codex timeout budgets with explicit precedence, diagnostics, and fail-closed validation.
- **fix(codex-bridge)** — Preserve verified Codex timeout reports as bounded, redacted evidence for safe salvage or blocked reconciliation.
- **fix(invocation-hints)** — Respect explicit-only invocation policy in UserPromptSubmit skill hints.

## 0.33.2 — 2026-08-03 — Align Codex agent runtime contracts and lifecycle hook documentation

- **fix(codex)** — Align the Codex agent projection, TOML configuration, and lifecycle-hook documentation with the current runtime contract.

## 0.33.1 — 2026-08-03 — 更新 Codex agents 模型設定與 worker 開發者指引

- **chore(codex)** — 更新 Codex agents 模型設定與 worker 開發者指引。

## 0.33.0 — 2026-07-28 — 強化 Codex Native 套件生成與發佈安全性、CLI Prompt 組合與 agy 旗標支援

- **feat(agents)** — Add a per-model (GPT-5.x/Gemini) prompt-composition effectiveness baseline (`agent-traps/_common/cli-prompt-composition.md`) and wire it into `codex-fast-worker`, `codex-deep-reasoner`, `agy-fast-worker`, and the `codex-bridge` skill's prompt-composition steps.
- **fix(agy-fast-worker)** — Modernize `run-agy.sh` to enforce the autonomy boundary and report contract via `--mode`/`--output-format json`/`--json-schema` instead of prompt text, rebuild the agy version baseline from 1.1.2 to 1.1.8 with a runtime drift notice and an audible degrade path for older binaries, and bump the default model to `Gemini 3.6 Flash (High)`.

## 0.32.0 — 2026-07-27 — Harden release contracts and phase gates, and curate distribution surfaces

- **feat(release)** — Add release-note fragments (changelog.d/), a version-parity preparation command, and CI/release-only parity gates as part of hardening the dhpk release contract.
- **feat(dist)** — Curate the dhpk distribution surfaces: add a distribution inventory manifest and generator, a Codex native package builder, CI distribution validation, and updated Codex CLI installation and distribution-architecture docs.
- **fix(ci)** — Accept a promoted CHANGELOG.md release section as changelog-fragment coverage, so the develop → main release PR is no longer blocked by the fragment-coverage gate after release preparation consumed every pending fragment.

## 0.31.0 — 2026-07-27 — Scope multi-AI sync validation to configured platforms, harden parallel dispatch worker boundaries, and fix resumed reviewer clearance

Scopes multi-AI sync post-sync validation to configured platforms, hardens fast-worker parallel dispatch execution boundaries and report schema, fixes the SendMessage-resumed reviewer sentinel clearance gap, and refactors skill invocation policies.

- **feat(multi-ai-sync)** — Scope post-sync validation to platforms with local configuration evidence, update ADR 0002/0003, and refine risk policies.
- **feat(agent)** — Harden `fast-worker` and `codex-fast-worker` parallel mode boundaries with assigned-scope status/diff enforcement and out-of-scope write protection.
- **fix(hooks)** — Reconcile SendMessage-resumed reviewer obligations with canonical review artifacts before clearing sentinels.
- **chore(config)** — Update skill invocation policies, agent/command manifests, and CI validation scripts.

## 0.30.0 — 2026-07-24 — Add TDD skill, expand multi-AI sync validation, and refactor core and module skills

Adds the TDD skill with comprehensive mocking and testing guidelines, expands multi-AI sync validation with OpenAI metadata checks, and refactors core and module skills for progressive disclosure.

- **feat(tdd)** — Add TDD skill (`skills/tdd/`) and guide agents with testing and mocking specifications.
- **feat(multi-ai-sync)** — Expand Multi-AI Sync skill with OpenAI metadata validation and canonical Codex agent mirror alignment (`tests/validate-openai-metadata.test.js`, `tests/codex-skill-*.test.js`).
- **refactor(spec)** — Refactor core command and execution policy skills (`opsx-apply-goal`, `dhpk-execution-policy`, `execution-checklist`, `tool-routing`, `codex-bridge`).
- **refactor(skills)** — Refactor core skills (`agent-architecture-audit`, `codex-code-review`, `composer-package-hygiene`, `laravel-package-author`, `laravel-testbench-matrix`, `skill-health-check`) and extract reference documentation for progressive disclosure.
- **refactor(modules)** — Refactor language and framework module skills across PHP, Yii, PHPUnit, Laravel, JS, Next.js, React, Python, Swift, and SwiftUI to adopt progressive loading.

## 0.29.0 — 2026-07-23 — Rename fast-worker override to worker, support codex-deep-reasoner, and consolidate advisory hooks

Rename the fast-worker override flag to worker, add support for the codex-deep-reasoner agent and backend selector, consult the architect agent during planning phase, and consolidate default-off advisory hooks.

- **BREAKING(do)** — Rename the `/dhpk:do` and `dhpk:opsx-apply-goal` mechanical-worker override flag from `--fast-worker=<claude|codex|agy|auto>` to `--worker=<claude|codex|agy|auto>`. The legacy `--fast-worker` spelling is **removed** outright with no alias — update any hard-coded goal strings or scripts. The preserved invocation context is renamed `FAST_WORKER_OVERRIDE` → `WORKER_OVERRIDE`. The `fast_worker_backend` userConfig key and the `scripts/fast-worker-selector.js` engine interface are unchanged.
- **feat(do)** — Add `--reasoner=<claude|codex>[:<model>[:<effort>]]` to `/dhpk:do` to pick the deep-reasoning backend (claude → `deep-reasoner`, codex → new `codex-deep-reasoner`, default `gpt-5.6-sol` @ `high`); `agy` unsupported.
- **feat(agents)** — Add `codex-deep-reasoner` agent (CLI-backed, read-only reasoning; conclusion contract) and `codex_deep_reasoner_model`/`codex_deep_reasoner_effort` userConfig keys.
- **feat(do)** — `/dhpk:do --plan`/`--opsx` now consults `dhpk:architect` for architecture-relevant new-feature tasks; `architect` default tier lowered to `fable`/`low` (up-only escalation).
- **refactor(hooks)** — Extract shared `_lib/sentinel-clear-core.sh`; merge three default-off Stop advisory hooks into `stop-advisory-dispatch.sh`.
- **refactor(rules)** — Converge the `${CLAUDE_PLUGIN_ROOT}` interpolation-token caveat to one SSOT home; reconcile tool-routing decision-tree drift.

## 0.28.19 — 2026-07-22 — Diagnose misplaced review docs and refine contract guidance

Diagnoses misplaced review documents in subagent stop hooks, stops release bumps from rewriting historical session fixtures, and clarifies tracked-vs-runtime rules and retention guidance for agent artifacts.

- **fix(hooks)** — Diagnose misplaced review docs and report actionable warning instead of silent failure.
- **fix(test)** — Stop release bumps from rewriting recorded session fixtures.
- **docs(contracts)** — State tracked-vs-runtime rule for agent outputs and replace unenforced retention numbers with measured guidance.

## 0.28.18 — 2026-07-22 — Add session install-health gate and refine stack detection

Adds SessionStart install-health gate for version gaps and module setup, refines stack evidence detection and laravel-mix ordering, and adds test coverage.

- **feat(hooks)** — Add SessionStart install-health gate (`install-health.sh`) to detect version gaps and contradicted module configurations.
- **fix(hooks)** — Refactor stack evidence collection to report contradicted modules independently and handle `laravel-mix` before `laravel-*` globs.
- **test(hooks)** — Add unit test suites for session install health and stack evidence.
- **docs(hooks)** — Document install-health gate behavior and execution policy rules.

## 0.28.17 — 2026-07-22 — Refine fast-worker goal clause and hook session scopes

Refines `opsx-apply-goal` to emit fast-worker clause in every dispatch goal and resolve script-relative modules, scopes review reminders and sentinel entries to current sessions, and hardens push gate and review counter reset mechanics.

- **fix(opsx)** — Emit fast-worker clause unconditionally in dispatch-on goals, and resolve `goal-context.js` relative to the script path.
- **fix(hooks)** — Scope review reminders and sentinels to current session, reset review-gate escalation counter on sentinel clear, detect git global options before push, and scope push review gate to target repository.
- **test(ci)** — Blame odd copy out in guardrail sync check, and add documentation warning that `CLAUDE_PLUGIN_ROOT` is not a shell variable.

## 0.28.16 — 2026-07-19 — Harden harness dispatch, guards, and content hygiene

- **fix(hooks)** — Tighten pre-edit path guards, arm reviewer sentinels on dispatch, merge reminder batches, and add the dispatch-aware distinct-file edit gate.
- **fix(config)** — Detect configured-module/manifest mismatches and deduplicate session advisories with a shared once-guard.
- **refactor(skills)** — Deduplicate execution/review policy prose, extract shared development gates, script deterministic release and runtime-verification mechanics, and enforce shrink-only skill size budgets.
- **test(harness)** — Add regression coverage for guard precision, sentinel lifecycle, batch dispatch, advisory deduplication, deterministic runners, and size validation.

## 0.28.15 — 2026-07-18 — Refine reviewer contracts, footprint scanning, and script validations

Refines reviewer contracts to require single-run verdicts and updates sentinel auto-clear/verify logic, implements task footprint scanning in `opsx-apply-goal` to optimize fast-worker bypass decisions, adjusts active stack detection logic for the trap sheet loader, prevents system-generated prompts from triggering workflow-routing hints, and adds static dependency validation checks for `opsx-apply-goal` scripts.

- **feat(opsx)** — Implement task Footprint scanning in `opsx-apply-goal` to optimize fast-worker bypass decisions.
- **refactor(reviewer)** — Update reviewer contracts to require single-run verdicts and refine sentinel auto-clear/verify logic.
- **refactor(agent-traps)** — Adjust active stack detection logic for the trap sheet loader.
- **fix(hooks)** — Prevent system-generated prompts from triggering workflow-routing hints.
- **chore(ci)** — Add static dependency check for `opsx-apply-goal` scripts during plugin validation.

## 0.28.14 — 2026-07-16 — Introduce sentinel-slots registry and optimize asset inventory

Introduces a sentinel-slots registry and auto-generator, relocates and refactors project asset inventory logic into a shared helper module, adds shell runtime configuration helpers for hooks, improves multi-AI platform sync drift checks, and enhances change detection accuracy for Codex skills via content hashing.

- **feat(config)** — Introduce a sentinel-slots registry and auto-generator.
- **feat(hooks)** — Add shell runtime configuration helpers, and improve change detection accuracy for install-codex-skills.
- **refactor(ci)** — Relocate and refactor project asset inventory logic to a shared asset-inventory module.
- **feat(sync)** — Enhance multi-AI platform sync testing and drift check logic.

## 0.28.13 — 2026-07-16 — Support fast-worker override and refine opsx goal/review waves

Introduces fast-worker custom override (`--fast-worker=<claude|codex|agy|auto>`), decouples Codex reviews from codex-fast-worker backend availability, refines the implementation policy for parallel reviewer waves, upgrades the `opsx:apply` goal generation and budget control with goal-context JSON, and optimizes the post-edit reminders hook with deduplication.

- **feat(opsx)** — Upgrade `opsx:apply` goal generation and budget control, introducing `goal-context.js` for context analysis, a task digest, and conditional E2E composition.
- **refactor(worker)** — Support custom fast-worker overrides downstream and refine availability checks.
- **refactor(rules)** — Tune parallel reviewer waves, consolidate reviewer batches, and introduce symlink-safe writes guidance.
- **fix(remind)** — Optimize post-edit reminders hook with advisory deduplication.
- **fix(version)** — Correct plugin version checking, version diff, and references.
- **docs(agent)** — Update E2E and TDD agent contracts and verification checks.

## 0.28.12 — 2026-07-16 — Unify hook environment variables and test harnesses

Introduces `session-env.sh` to unify environment variable loading and project root resolution across all hooks, establishes `hookharness.js` to simplify hook execution testing, and refactors all lifecycle hooks and their test suites to use these new frameworks.

- **feat(tests)** — Introduce `hookharness.js` to dry up temporary repo setups and run hook pipelines.
- **refactor(config)** — Add `session-env.sh` for canonical path resolutions and transition settings loaders and learning database utils to it.
- **refactor(hooks)** — Rewrite all Pre-edit, Pre-bash, Post-edit, SubagentStop, and Session-lifecycle scripts and tests to run on the new environment architecture.

## 0.28.11 — 2026-07-15 — Refine opsx orchestration and governance

Refines opsx apply goal pasting limits using UTF-8 byte counts, limits subagent quality gates to reviewer agents, adds fast-worker selector logic and contract verification, and expands tests across all hook lifecycle classes.

- **feat(config/hooks)** — Limit subagent quality gate checks to reviewer agents, improve reminder debounce/backoff mechanisms, add fast-worker selection script, and expand hook tests.
- **docs(contracts)** — Add reviewer-contract specification and verify reviewer inputs/outputs.
- **docs(opsx)** — Correct apply-goal character limits to UTF-8 byte limits in documentation and template validation.
- **test(hooks)** — Add test coverage for hook lifecycle budget and TDD E2E contract verification.

## 0.28.10 — 2026-07-15 — Usage-audit fixes and CLI-backed fast-worker variants

Acts on a 2026-07-13/14 usage audit (an unattended `/goal` session spent ~65M tokens hand-typing 45 edits inline instead of dispatching) with five harness fixes to the unattended-session token economy, and adds two CLI-backed `fast-worker` variants so mechanical batches can be offloaded to an external codex/agy budget.

- **feat(agents)** — Add two CLI-backed mechanical implementers, `codex-fast-worker` (edits run on `codex exec`, default `gpt-5.6-luna` @ `xhigh`) and `agy-fast-worker` (edits run on the agy CLI, default `Gemini 3.5 Flash (High)`). Both preserve the full `fast-worker` contract (task-spec trio, surgical edits, 3-attempt stop, mandatory working-tree-derived edited-file list), check backend availability first (missing CLI / auth failure / rejected model → `RESULT: BLOCKED`, never simulated), and run verification themselves. Role-based agent count 29 → 31 (root 28 → 30).

- **feat(config)** — Add three `userConfig` keys with the standard project > global > default layering: `codex_fast_worker_model` (`gpt-5.6-luna`), `codex_fast_worker_effort` (`xhigh`), `agy_fast_worker_model` (`Gemini 3.5 Flash (High)`, live-probe-verified against agy 1.1.2). `session-start.sh` surfaces them only when non-default.

- **feat(scripts)** — Extend `skills/codex-bridge/scripts/run-codex.sh` with optional `<model>` `<effort>` args (empty → omit the flags, byte-identical legacy behavior for `codex-bridge`); add `skills/agy-fast-worker/scripts/run-agy.sh` implementing the verified non-interactive agy combination (stdin `Y`, `--dangerously-skip-permissions`, `--add-dir`, `--model`, `-p`, `--print-timeout`; no `--cwd`) with a loud-failure contract. Dedicated tests for both wrappers.

- **fix(hooks)** — Reviewer-liveness gate (A5): `subagent-stop-verify.sh` now clears a reviewer's sentinel **only when a fresh matching review artifact exists**. A reviewer that stops exit 0 but produced no fresh review doc leaves the sentinel armed (gate stays unmet → orchestrator re-dispatches) and is logged — closing the 2026-07-13 no-output auto-clear defect. The clear gate keys on artifact existence + freshness only (never verdict-parseability), so a present-but-unparseable review still clears instead of looping.

- **refactor(skill)** — Strengthen the `opsx-apply-goal` goal string with three compact dispatch-economy clauses (A1–A3, ≤300 chars): mechanical batches (≥3 files, or same-shaped edits past the ≤2-file inline bound) → one batched `fast-worker` dispatch; one consolidated review round per implementation wave with confirm-only re-reviews; never `sleep`-poll background work. Typical composed length moves to ~3600 chars, still under the 4000 hard stop.

- **refactor(rules)** — Add dispatch-table rows + roster entries for the two CLI-backed workers in `rules/execution-policy.md` (opt-in, availability/CODEX-gated; plain `fast-worker` stays the default) and tier-map rows + the runtime-tunable note in `rules/model-economics.md`.

- **fix(docs)** — Normalize the goal-template reference files to literal UTF-8 (A4). Document the three new keys in `docs/configuration.md` / `.zh-TW.md`, register both agents in `plugin.json` + `agents/INDEX.md`, and align the `reviewer-liveness-gate` behavior across `artifact-contract.md`, `execution-policy.md`, and `review-gate-mechanics.md`.

## 0.28.9 — 2026-07-13 — Goal-string slimming, sentinel auto-clear promotion, and graduation auto-draft removal

Slims the `opsx-apply-goal` `/goal` string to a bounded Part 0 kickoff with behavioral prose relocated to `execution-policy.md`, removes the compact-template fallback in favor of a hard generation stop, promotes the reviewer sentinel hook's silent auto-clear to the sanctioned path, drops the graduation Stop hook's OpenSpec auto-draft step, and folds in small tool/shell guardrail fixes from the 2026-07-12 retrospective.

- **refactor(skill)** — Restructure the `opsx-apply-goal` emitted `/goal` string: the orientation command now reads both the change's `tasks.md` head and the self-located `rules/execution-policy.md` in a single combined Bash step (best-effort; `POLICY-UNRESOLVED` falls back to the string's own inline gates); Part 0 is now a bounded kickoff (kickoff sentence, hard-rule carve-out, unknown-skill fallback, one-line four-role dispatch roster, inline hard-rule guardrail, CODEX ON/OFF line) with the behavioral elaborations (premise-verification routing, in-flight doubt cycle, CODEX high-stakes peer path, session-end self-check) relocated to `rules/execution-policy.md` and bound via the orientation read. Typical composed length drops to ~3300 characters, down from 5428.

- **fix(skill)** — Delete the compact-variant fallback: there is now a single full template (no auto-compaction step). A composed length over 4000 characters is a should-never-fire hard stop — no `/goal` is emitted, and the measured length plus adjustable settings/flags are reported instead. Retarget the goal-string guardrails test to the new single-variant, hard-stop behavior.

- **fix(hooks)** — Remove the `openspec/changes/graduate-*/` OpenSpec auto-draft step from the graduation Stop hook, along with the now-dead `CLAUDE_HOOK_SKIP_OPSX_DRAFT` flag and `graduated_at` field; the hook continues to maintain the candidates report only.

- **refactor(agents)** — Promote the `subagent-stop-verify.sh` hook's silent sentinel auto-clear to the sanctioned clearance path: a successful reviewer stop with a fresh, verdict-bearing review doc clears its sentinel silently; a failure is recorded only when the sentinel is left uncleared **and** no review doc was produced. Remove the manual closing `clear-sentinel.sh` step from all six reviewer agents; the orchestrator-side manual `clear-sentinel.sh` back-stop remains as the exception path.

- **fix(docs)** — Document the gitnexus multi-repo `repo` param in `tool-routing.md` and the zsh `=`-expansion trap in `execution-policy.md`.

- **docs** — Update `docs/basic-operations.md` and `docs/basic-operations.zh-TW.md` to reflect the restructured `/goal` string and the four-role dispatch roster. Per the 2026-07-12 retrospective, dispatch posture and Stop-hook merge behavior were verdict-only findings (no further changes needed) and are out of scope for this release.

## 0.28.8 — 2026-07-12 — Script test coverage policy, catalog claim checks, test backfill, and CI install fix

Introduces a new script test coverage policy, adds hook event count validations and script coverage checks to the catalog verification tool, backfills 59 tests to cover all harness script assets, fixes the installation test in CI runners lacking the claude CLI, and refreshes index stats.

- **feat(ci)** — Upgrade the `catalog.js` validation tool to enforce exact claims for command counts and hook lifecycle event counts (parsed from `hooks/hooks.json`). Implement an automated check requiring every `.sh`/`.js`/`.ts`/`.py` script under `scripts/` to have a matching test case under `tests/` or a mapped override in `COVERAGE_MAP`.

- **test(harness)** — Add 59 new test files in `tests/` to backfill coverage for all harness guards, resolvers, validators, runners, codegen utilities, and lifecycle scripts, satisfying the script coverage policy.

- **fix(tests)** — Stub the `claude` CLI in `install.test.js` to satisfy prerequisite checks on CI runners without the actual executable.

- **chore(policy)** — Document the `Script test coverage policy` (flat `tests/<stem>[-<aspect>].test.js` naming convention and behavioral vs smoke coverage) and component-addition gates in `execution-policy.md`. Reflect the new hook event count in `README.md` and `README.zh-TW.md`.

- **docs** — Align documentation for `do.md`, `hook-extension.md`, `INDEX.md`, and `SKILL.md` to reflect the updated command counts, `reap-stale-sentinels` lifecycle path, and SSOT workflow classifications. Refresh GitNexus code intelligence index statistics in `AGENTS.md` and `CLAUDE.md`.

## 0.28.7 — 2026-07-11 — Pre-bash-guard env write-blocks, dangerous-root depth check, post-edit sentinel triage, and zsh status trap protection

Introduces Bash redirection/tee blocks against .env files, splits dangerous root path validation into system and user directory tiers to tolerate deep workspace actions, refines checkbox-only doc-review triage, adds a zsh status-variable trap warning, and enforces flaky test hard caps.

- **fix(hooks)** — Add Pattern 6 to `pre-bash-guard.sh` to block writing to `.env` files via Bash redirection or `tee` (excluding template files like `.env.example`). Split Pattern 1 (dangerous root directory checks) into two tiers: block system directories (e.g. `/etc`) at any depth, and user directories (e.g. `/home`) only at depth <=2, allowing deep workspace tasks. Add comprehensive regression tests in `pre-bash-guard.test.js`.

- **fix(hooks)** — Refine checkbox-only task edits triage using per-edit payload classification in `post-edit-remind.sh` and add tests in `post-edit-remind-scope.test.js` verifying it does not arm doc-review sentinels despite existing uncommitted prose deltas.

- **chore(policy)** — Document the zsh `status` read-only variable trap and PR self-merge restriction in `execution-policy.md`. Update the `/goal` templates in `goal-templates.md` and basic operations documentation to reflect orientation-first kickoff instructions, self-locating policy pointers, and resume-note hard stops.

- **docs(agents)** — Add a hard cap of at most 3 attempts to stabilize a flaky test spec before quarantining it in `e2e-runner.md`.

## 0.28.6 — 2026-07-10 — Codex dual-track agent generation, multi-ai-sync role field checks, and Smart Router --openspec flag

Adds an opt-in `--openspec` (alias `--opsx`) flag to the Smart Router to force-select change artifact authoring, introduces a Codex agent generator to automatically sync canonical Claude roles, and implements Codex agent role field validations within the multi-ai-sync utility.

- **feat(command)** — Add `--openspec`/`--opsx` argument parsing to `/dhpk:do` to bypass implementation routing and directly trigger `opsx:new` -> `opsx:ff` artifact generation. Document this override in `rules/execution-policy.md`.

- **feat(codex)** — Add `scripts/gen-codex-agents.js` generator to produce Codex TOML role files from the allowlisted Claude agent markdown definitions. Expand the `codex/agents/` roster to 11 roles (4 hand-maintained and 7 generated).

- **feat(sync)** — Add Codex agent role required-field checks (`name`, `description`, `developer_instructions`) and validation self-tests to the `multi-ai-sync` script.

- **docs** — Update user guides, Codex documentation, and bootstrap specifications to reflect the new router flags and generated dual-track role files.

## 0.28.5 — 2026-07-09 — File-state ground truth, premise verification type check, and render-surface completeness

Adds file-state ground truth verification to prevent snapshot-driven false defects, refactors premise verification to avoid deep dispatches for static facts, and introduces render-surface completeness rules for testing new fields.

- **chore(policy)** — Implement live file-state ground truth checks using `git status` and direct file reads in `rules/execution-policy.md` and `review-gate-mechanics.md`. Introduce a low-risk model tier downgrade rule for known-finding-mapped small edits, and clarify structural vs behavioral premise dispatch routing in `implementation-dispatch.md`.

- **docs(e2e)** — Add render-surface completeness requirements to `e2e-runner` and the legacy code characterization test skill.

## 0.28.4 — 2026-07-09 — Introduce release-creator and agy-commit

Introduces the new `release-creator` skill and `/create-release` command to automate release flows across generic project ecosystems. Replaces the deprecated `gemini-commit` skill with `agy-commit` utilizing the Antigravity CLI in non-interactive mode.

- **feat(skill)** — New `release-creator` skill that auto-detects project ecosystem release presets (claude-plugin, node, php, python, rust, etc.) to dynamically manage version bumping, changelogs, testing, PR generation, tagging, and CI workflow tracking.

- **feat(command)** — New `/create-release` command that resolves the release configuration from a root `RELEASE.md` or via auto-detected presets.

- **refactor(skill)** — Rename `gemini-commit` to `agy-commit` to utilize the `agy` CLI, and update it to feed `Y` via stdin to avoid getting stuck in non-interactive plan confirmation prompts.

## 0.28.3 — 2026-07-08 — Playwright native dialog traps, tasks.md/openspec post-edit remind bypass, and tdd-guide dispatch routing

Fixes a bug where checkbox-only changes in `tasks.md` or leading-dot orchestration dotfiles in `openspec/` armed the `doc-review` sentinel, adds Playwright native dialog traps to `playwright.md` and `e2e-runner.md`, routes RED PHPUnit unit/integration tests to `tdd-guide`, and enforces a wrap-up self-check for `CODEX=on` sessions with 0 dispatches.

- **fix(hooks)** — Exclude checkbox-only `tasks.md` edits and leading-dot orchestration dotfiles in `openspec/` (e.g., `.resume-note.md`) from arming the `doc-review` sentinel in `post-edit-remind.sh`. Add tests verifying this behavior.

- **docs(agents)** — Update Playwright trap documentation and e2e-runner agent instructions with native dialog handling guidelines to avoid silent timeouts.

- **chore(policy)** — Update agent dispatch policy and templates to route RED PHPUnit tests to `tdd-guide`, and introduce a wrap-up self-check for `CODEX=on` sessions that dispatched `codex-bridge` 0 times.

## 0.28.2 — 2026-07-08 — Planner consult mode, smoke-test gate, and machine-readable agent verdicts

Adds an opt-in pre-implementation plan consult, a live smoke-test gate for unattended opsx-apply-goal runs, and a machine-readable `Verdict:`/conclusion-first output contract across agents.

- **feat(agent)** — New `planner` agent, invoked via `/dhpk:do --plan` for the four implementation-class skill routes. Returns ENDORSE/AMEND/REPLACE with risks, checkpoints, and assumptions, and is resumed post-implementation for a warm diff review. New `smoke-tester` agent — a read-only live-runtime probe that drives the real running system with one orchestrator-supplied scenario, used as a post-implementation live-proof gate. All agents refactored to emit a machine-checkable `Verdict:`/conclusion first line.

- **feat(opsx)** — `opsx-apply-goal` now integrates the smoke-test gate, a 4000-character goal-string cap with automatic compression, and a new `analyze-change.sh` helper script for deterministic OpenSpec change analysis. The skill itself was reorganized: verbatim templates and the output-block catalog moved into standalone reference files, loaded on demand.

- **refactor(hooks)** — Merged the `git-gate` and `post-edit` hooks for fewer duplicate invocations. New `subagent-stop-quality.sh` hook checks subagent output quality at session end.

- **docs** — Updated README and manual docs for the new `--plan` parameter, the 4000-character goal limit, and smoke-test configuration.

## 0.28.1 — 2026-07-07 — Reviewer liveness tracking and static guardrails

Adds reviewer liveness tracking to prevent redundant dispatches, introduces Repository Discovery Gate rules, and hardens the opsx-apply-goal pipeline.

- **feat(hooks)** — New `pre-agent-liveness-mark.sh` hook. Track reviewer dispatches as active liveness markers and report them as in-flight work. Strip plugin namespaces during liveness checks and auto-clearing. Record unresolved blocker verdicts in a `.unresolved-verdict` sidecar.

- **chore(policy)** — Implement Repository Discovery Gate, anti-rationalization guidelines, and parallel Codex peer triggers for query/repository patterns in `rules/execution-policy.md` and `implementation-dispatch.md`. Incorporate strict framework/vendor edit bans and cleanliness proof rules into `agents/tdd-guide.md`.

- **feat(opsx)** — Integrate the Repository Discovery Gate, `.unresolved-verdict` verification, and `.hard-rule-escalation.md` stop conditions into `opsx-apply-goal` goal generation and load-context pipeline.

## 0.28.0 — 2026-07-07 — Next.js + React stack modules

Adds new `nextjs` and `react` stacks with opt-in per-version modules. The version
bump + reinstall release step is handled separately by the project release flow;
once released, `nextjs-15.5` / `nextjs-16` and `react-18` / `react-19` become
selectable via `pluginConfigs."dhpk@dhpk".options.modules`.

- **feat(modules)** — new `nextjs-15.5` and `nextjs-16` modules (stack-module count
27 → 29). `nextjs-15.5` covers the current stable 15.x line (`next typegen`,
stable typed routes, beta Turbopack production builds, the `next lint`
deprecation). `nextjs-16` covers the current major (Turbopack default for dev +
build, async-only Request APIs, `next lint` + AMP removed, `next/image`
`priority` → `preload`, removed runtime-config APIs, the 16.1 `next upgrade`
CLI). Registered across `module-catalog.json` (new exclusive `nextjs` stack),
`install-profiles.json` (`full.excludes`), and `.claude-plugin/plugin.json`
(`skills[]` + descriptions); `README.md` / `README.zh-TW.md` updated in lockstep.

- **note(facts)** — Next.js 16 supports React 18.2+ or 19 (peerDependency
`^18.2.0 || ^19.0.0`); React 19 is recommended but NOT required. Verified against
Context7 `/vercel/next.js` and cross-checked with a second model at implementation
time, correcting an earlier draft premise that framed React 19 as a hard upgrade
blocker.

- **feat(modules)** — new `react-18` and `react-19` modules under a new exclusive
`react` stack (stack-module count 29 → 31). `react-18` covers the concurrent
baseline (`createRoot`/`hydrateRoot`, automatic batching, `startTransition` /
`useTransition` / `useDeferredValue`, streaming SSR, `useId` /
`useSyncExternalStore` / `useInsertionEffect`, StrictMode dev-only effect
double-invoke). `react-19` covers Actions + async transitions (`useActionState` /
`useOptimistic` / `useFormStatus` / `use()`), `ref` as a prop, `<Context>` as
provider, document metadata hoisting, resource preloading, stable Server
Components, and the removed legacy APIs (`ReactDOM.render`/`hydrate`,
`propTypes`/`defaultProps` on function components, legacy Context, string refs).
Registered across `module-catalog.json` (new exclusive `react` stack),
`install-profiles.json` (`full.excludes`), and `.claude-plugin/plugin.json`
(`skills[]` + descriptions); `README.md` / `README.zh-TW.md` updated in lockstep.
React facts verified against Context7 `/reactjs/react.dev`.

- **note(design)** — reverses the Next.js design decision D3 ("no separate `react`
module ships"). React-language guidance now lives in the dedicated `react-18` /
`react-19` modules; the `nextjs-15.5` / `nextjs-16` modules now point to them
cross-stack instead of inlining React notes.

## 0.27.3 — 2026-07-07 — premise verification + reviewer activeness + plugin-dev test coverage

Dispatch-policy hardening for `opsx-apply-goal` and the orchestrator's execution
policy, plus new unit coverage for a plugin-development hook path.

- **chore(rules)** — `execution-policy.md` gains premise-verification guidance
(don't trust unverified behavioral claims before dispatch), a non-blocking
polling rule, a `SendMessage` reuse rule for resuming agents, and a proactive
CODEX peer-review clause for high-stakes changes.

- **chore(skill)** — `opsx-apply-goal`'s Part 0 dispatch clause adds premise
verification and CODEX configuration, a Pre-existing-warnings rule, and a
proactive peer-review clause for CODEX mode.

- **chore(agent)** — `deep-reasoner` and `e2e-runner` gain a new Playwright trap
sheet reference; `fast-worker` gets a tightened special-character grep-matching
spec; `post-edit-remind.sh` adjusts its plugin-development-mode trigger logic
to match.

- **test(hook)** — new unit test coverage for `post-edit-remind.sh` under
plugin-development mode.

- **chore(gitignore)** — `.claude/dhpk_advice.md` (the per-session retrospective
log) is untracked and gitignored — it's local working state, not part of the
shipped plugin source.

## 0.27.2 — 2026-07-06 — harness reliability fixes + execution-policy slim

Two hook reliability fixes plus dispatch-policy refinements distilled from a
real `opsx-apply-goal` retrospective, bundled with the execution-policy
progressive-disclosure slim.

- **fix(hooks)** — `stop-completion-evidence.sh` now counts untracked new test
files (`git ls-files --others`) and recognizes a `.spec.` filename suffix, so a
TDD flow that adds a brand-new spec no longer trips a false "no test changes"
warning. `subagent-stop-verify.sh` now auto-clears a reviewer's own sentinel on
its behalf when that reviewer subagent stops successfully with the sentinel
still armed — scoped strictly to that reviewer's slot, and a failed reviewer
keeps its sentinel armed. Reviewers spawned via the Agent/Task tool did not
reliably self-run their closing `clear-sentinel.sh`, leaving a stale `.pending-*`
sentinel that could falsely block `opsx-apply-goal`.

- **docs(policy)** — `execution-policy.md` gains an `e2e-runner` row in both the
Agent-dispatch and Implementation-dispatch tables (RED/E2E specs that must run
against a live server), and reframes reviewer-sentinel auto-clear as the primary
mechanism with the orchestrator's manual re-check as the fallback. The
premise-verify gate is now conditioned by premise type (static/structural →
inline Read; behavioral / runtime / non-deterministic → `deep-reasoner`).
`opsx-apply-goal`'s Part-3 test gate is baseline-aware: a runner passes when
remaining failures are proven pre-existing via `git stash`, without narrowing
the run to the change's own spec.

- **docs(rules)** — bundles the execution-policy progressive-disclosure slim
(detail moved into `dhpk-execution-policy` reference files), the
development-time doubt-cycle / foolproofing rules, and the addyosmani
discipline-pack technique folds.

## 0.27.1 — 2026-07-06 — orchestrator premise verification

Adds behavioral-premise verification and a sentinel double-confirmation
back-stop to the Implementation dispatch policy, guarding against
`fast-worker` being dispatched onto an unverified assumption or a stale
`.pending-review` sentinel silently blocking `opsx-apply-goal`.

- **docs(policy)** — `execution-policy.md` gains three additions: (1) verify an
unverified behavioral premise (bug repro, algorithm correctness, data-shape
assumption) via `deep-reasoner` before dispatching a write worker; (2)
cross-verify a premise-overturning worker discovery with an independent
second opinion before reframing a plan on it; (3) an orchestrator-side
back-stop that re-checks a reviewer's sentinel actually cleared after an
APPROVE, since a reviewer has been observed returning APPROVE while its
`.pending-review` sentinel stayed armed. Also adds a doc-reviewer triage drop
rule so pure OpenSpec bookkeeping (`tasks.md` checkbox edits) batches instead
of firing per-checkbox.

- **docs(command)** — `opsx-apply-goal` SKILL.md's `/goal` condition template
and validation checklist updated to reference the premise-verification step.

## 0.27.0 — 2026-07-05 — codex-bridge: third Codex integration path

Adds `codex-bridge`, a one-shot `codex exec` path distinct from the existing
MCP-based `codex-review-*` family and the interactive `codex-rescue` agent:
output is isolated inside a subagent and relayed verbatim, with no synthesis
or embellishment by the calling agent.

- **feat(codex-bridge)** — New `skills/codex-bridge/SKILL.md`, the
`run-codex.sh` wrapper, and the `codex-bridge` subagent. The wrapper hardcodes
`--skip-git-repo-check`, `--sandbox`, `approval_policy=never`, and
`--output-last-message`; it fails loud (prints the stderr tail) on empty
output or a non-zero exit instead of fabricating a result.

- **chore(config)** — Bash permission rules for `codex exec:*` and the
path-scoped direct `run-codex.sh` invocation. The subagent's `Bash(bash:*)`
grant for `${CLAUDE_PLUGIN_ROOT}`-qualified paths is left as a user opt-in
(#9354), not auto-applied.

- **docs(policy)** — `codex-bridge` added to the Implementation/Agent dispatch
table in `execution-policy.md`, the `model-economics.md` tier map, and the
`adaptive-dev-workflow` workflow table, all gated on `CODEX=on`; the
codex-free default path is unaffected.

- **chore(agents)** — Registered as the 27th agent (26 root + 1 module-scoped
reviewer): `plugin.json` `agents[]`, `agents/INDEX.md`, and the
plugin/marketplace/README agent-count claims (26→27) updated in lockstep.

- **feat(ci)** — `validate-plugin.js` gained a disk→manifest reverse check:
every `agents/*.md` and `modules/*/agents/*.md` (excluding `INDEX.md`) must
be listed in `agents[]`, failing loud on an unregistered agent file.

## 0.26.0 — 2026-07-05 — hook reliability pass, sentinel-clear hardening, execution-policy fallback guard

Hardens the session hot path: synchronous hooks now follow an explicit
performance convention (fast-exit gates → bounded stdin reads → bounded
subprocess timeouts → explicit `hooks.json` timeouts), sentinel clearing is
fail-loud instead of silently no-op'ing, and a fifth CI reference-integrity
check closes the last gap in the `execution-policy.md` dual-path contract.

- **perf(hooks)** — Fixed `userpromptsubmit-skill-hint.sh` blocking on an
unbounded stdin read by adding a `-t 3` deadline, and gave synchronous hook
entries in `hooks/hooks.json` explicit `timeout` values instead of inheriting
the platform default. Added `scripts/hooks/_lib/portable-timeout.sh`
(`run_with_timeout`, coreutils `timeout`/`gtimeout` with a perl-alarm
fallback) and applied it to `session-start.sh`'s `docker ps` probe.
Documented the resulting convention in `docs/hook-extension.md` under "Hook
performance convention".

- **fix(hooks)** — `clear-sentinel.sh` no longer exits 0 while leaving a
sentinel armed: an unknown or unresolvable sentinel name now exits 2 with an
explicit stderr message. `rules/execution-policy.md` codifies this as the
"Closing-hook clear contract (fail-loud)" — a reviewer whose clear call fails
must surface that in its final output rather than reporting a clean review.
Added `scripts/hooks/_lib/payload.sh` and `reap-stale-sentinels.sh` life-cycle
fixes to back this contract at the Stop hook.

- **feat(hooks)** — `pretool-branch-safety.sh`'s reminder is now deduplicated
per-branch-per-session instead of firing on every matching tool call.

- **docs(policy)** — Added an explicit resolution-order note to
`rules/execution-policy.md`: consumers resolve their own
`.claude/rules/execution-policy.md` first, falling back to
`${CLAUDE_PLUGIN_ROOT}/rules/execution-policy.md`.

- **feat(ci)** — New reference-integrity check 5 fails CI on a bare
`.claude/rules/execution-policy.md` reference that omits the
`${CLAUDE_PLUGIN_ROOT}/...` fallback in the same block, preventing the
dual-path contract above from silently regressing.

- **docs(readme)** — `README.md` / `README.zh-TW.md` repo-tree listing now
includes `_lib/portable-timeout.sh` alongside `payload,portable-sed`.

## 0.25.0 — 2026-07-03 — harness cross-reference audit, install rebrand, reference-integrity CI guard

A three-track harness audit (rule-vs-skill dedupe, cross-reference integrity,
main-workflow doc correctness) surfaced 6 HIGH / 6 MEDIUM / 4 LOW consistency
defects. All are fixed and two new CI guards prevent recurrence.

- **fix(commands)** — Renamed the `/dhpk:dhpk-setup` command file
(`commands/dhpk-setup.md` → `commands/setup.md`) so it resolves as
`/dhpk:setup`, matching every shipped doc reference; the old
`/dhpk:dhpk-setup` form no longer resolves. **(consumer-visible — takes effect
after a version bump + reinstall.)**

- **fix(plugin)** — Registered `./modules/js/commands/` so `/dhpk:ts-check-status`
is now reachable **(consumer-visible — reinstall)**; removed the duplicate
`modules/yii-1.1/commands/yii1-security-audit.md` (the registered skill twin is
the surviving surface) and its now-stale `module.yaml` `provides.commands` entry.

- **fix(harness)** — Eliminated every dangling `@rules/<file>` reference:
repointed review-loop / Codex-independence refs to the governing
`rules/execution-policy.md` sections, inlined testing/doc conventions (the plugin
ships 4 rules and adds none), and reconciled
`dhpk-execution-policy/references/task-modes.md` to the rule SSOT's 6-row
change-classification table. Consumer-side `@rules/*-project.md` override
illustrations are preserved by design.

- **fix(install)** — Rewrote `install-rules` / `install-hooks` / `install-scripts`
as pointer-installers using the real plugin identity (`dhpk` / `hmj1026/dhpk`,
not the pre-rename `sd0x-dev-flow`), the 4-rule path-reference model (no 11-rule
copy, no `CLAUDE.template.md`), and the correct hook source dir `scripts/hooks/`.
Reconciled the `project-setup` install phase to the same model and rebranded the
installer state manifest `.sd0x/install-state.json` → `.dhpk/install-state.json`
(key `sd0x_version` → `dhpk_version`) with a one-time legacy back-compat read so
existing consumers migrate cleanly.

- **fix(manifests)** — The `full` install profile now enumerates every shipped
module with an explicit machine-readable conflict-exclusion list (14 included +
13 excluded = 27); added the missing `library-author` entry to
`module-catalog.json`.

- **fix(docs)** — Corrected the Codex-MCP setup wording in `basic-operations.md`
(register `codex mcp-server`; 5 MCP-backed + 1 CLI-only skill) to match
`configuration.md` / README; added `model-economics.md` to the README rules
list; corrected `~commands` / agent / `~skills` count claims (EN + zh-TW); fixed
root `CLAUDE.md`/`AGENTS.md` gitnexus paths and added lean plugin-dev guidance.

- **feat(ci)** — New `scripts/ci/validate-references.js` reference-integrity guard
(dangling `@rules/`, `/dhpk:`, and `${CLAUDE_PLUGIN_ROOT}/` refs + predecessor-brand
`sd0x` strings, with a documented whitelist) wired into `tests/run-all.js`;
extended `tests/module-catalog.test.js` with reverse catalog-selectability and a
`full`-profile completeness/disjointness invariant.

## 0.24.0 — 2026-07-03 — model-economics SSOT, default worker dispatch, README/CI hygiene

- **docs(policy)** — New `rules/model-economics.md` cost/tier SSOT (role → tier
map + master cost rules). `execution-policy.md §Agent dispatch` and the
`prompt-optimize` effort guide now point to it instead of each carrying
partial tier guidance. `harness-budget` gains a Phase 3b tier-economics pass
that flags cost-posture mismatches (discovery role on opus, mechanical role
at high effort, reviewer above the sonnet floor) against `model-economics.md`.

- **feat(config)** — Two worker-scoped `userConfig` keys: `deep_reasoner_effort`
(default: high) and `fast_worker_effort` (default: medium). Defaults match
current agent frontmatter, so behavior is unchanged unless overridden;
`session-start` announces them only when non-default.

- **docs(policy)** — Worker dispatch (deep-reasoner/fast-worker) is now the
default execution path in `execution-policy.md`, with the bounded exception
for falling back to `general-purpose` inlined instead of split across docs.
`opsx-apply-goal` skill wording updated to match.

- **docs(readme)** — Corrected the Codex MCP dependency description in
`README.md` / `README.zh-TW.md`, added badge icons, and added CI enforcement
(`scripts/ci/catalog.js` + `tests/catalog-claims.test.js`) so documented
codex-surface counts can't silently drift from the real catalog.

## 0.23.0 — 2026-07-02 — version-diff helper, README-to-docs migration, and release-flow regression tests

- **feat(version)** — New `scripts/version-diff.sh` helper: when
`check-plugin-version.sh` flags the running plugin version as unverified, it
diffs the project's `pluginConfigs["dhpk@dhpk"].options` schema against the
running plugin's `userConfig` keys, prints the relevant `CHANGELOG.md`
excerpt since the last verified version, and emits a ready-to-paste
verified-entry JSON snippet (never written automatically). Read-only,
advisory, always exits 0; not wired into any hook. `check-plugin-version.sh`
hook prompt updated to point at it.

- **docs(project)** — Moved detailed setup and day-to-day operation docs out of
`README.md` / `README.zh-TW.md` into `docs/configuration.md` and
`docs/basic-operations.md` (with `.zh-TW` counterparts), shrinking both
READMEs to a lighter entry point.

- **chore(config)** — Added a GitNexus rules configuration section to
`CLAUDE.md` / `AGENTS.md` and ignored GitNexus's scratch directory in
`.gitignore`.

- **test(ci)** — Two new regression suites: `release-workflow.test.js` locks
the Release workflow's upsert-not-create release step and stdin-streamed
(not inline-interpolated) release notes; `validate-agents-behavior.test.js`
covers the agent-frontmatter validator's missing-block, empty-description,
and duplicate-key detection paths.

## 0.22.0 — 2026-07-02 — Implementation-phase worker agents: deep-reasoner, fast-worker, and the Implementation dispatch policy

Agent count 24 → 26. Every prior agent was a reviewer, planner, or build
resolver; this release adds the first two implementation-capable workers and
a dispatch policy that routes implement-phase work through them instead of
the generic `general-purpose` subagent.

- **feat(agents)** — Two new implementation workers:
- `dhpk:deep-reasoner` (opus, read-only) — root-cause analysis, algorithm
  design, and complex multi-file debugging. Returns a conclusion contract
  (conclusion + `file:line` evidence + fast-worker-ready next actions);
  defers DDD / cross-module architecture decisions to `architect`.
- `dhpk:fast-worker` (sonnet, write-capable) — mechanical implementer that
  accepts a precise task spec (target files + change intent + verification
  command), applies surgical edits only, runs the verification command, and
  reports pass/fail plus the complete edited-file list. Escalates on
  ambiguous specs instead of guessing; stops after 3 failed verification
  attempts.

- **feat(rules)** — New `rules/execution-policy.md` §Implementation dispatch:
decision table routing reasoning-heavy work to `deep-reasoner`, mechanical
work with a clear spec to `fast-worker`, small (~2-file) unambiguous diffs
inline, and complex work to a deep-reasoner-spec → fast-worker-apply
handoff. Prohibits `general-purpose` dispatch for implementation while
enabled; preserves every existing sentinel/reviewer gate unchanged; the
`CODEX=on` high-stakes path cross-references the existing §Multi-AI /
dual-perspective independence rule (deep-reasoner ∥ codex blind parallel).

- **feat(config)** — Three new `userConfig` keys for per-project model tuning:
- `deep_reasoner_model` (default `opus`), `fast_worker_model` (default
  `sonnet`) — applied per Agent-call dispatch via the `model` param; an
  invalid value warns once per session and falls back to the agent's
  frontmatter default rather than failing the dispatch.
- `orchestration_dispatch` (default `on`) — kill switch. `off` restores
  pre-change behavior exactly: inline implementation, no dispatch
  prohibition, and `opsx-apply-goal`'s emitted `/goal` kickoff text is
  byte-identical to the pre-change output.

- **feat(hooks)** — `session-start.sh` announces
`orchestration: deep=<model> worker=<model>[ dispatch=off]`, but only when
at least one value diverges from the shipped default (silent on the common
all-defaults case).

- **refactor(skills)** — `feature-dev`, `bug-fix`, and `adaptive-dev-workflow`
route their implement-phase steps through the new dispatch table instead of
"write code directly" / ad-hoc `general-purpose` dispatch;
`opsx-apply-goal`'s unattended-session kickoff gains a one-line dispatch
directive (gated on `orchestration_dispatch=on`); Block C notes that
worker-produced sentinels converge through the existing universal
`ls .pending-*` gate — no new stop condition.

- **test** — `scripts/ci/validate-agents.js` and `tests/run-all.js` extended
to cover the two new agent files and the updated count/catalog claims
(25 agent files pass; 6/6 suites, 30/30 assertions green).

## 0.21.0 — 2026-07-02 — Agent shared skeleton, sentinel-scoped review, prompt-optimize skill

- **feat(infra)** — Agent shared process skeleton + artifact-output contract:
- New `agent-traps/_common/build-resolver-skeleton.md` and `trap-sheet-loader.md`
  — shared workflow steps for the build-resolver agents, replacing what was
  drifting copy-paste across each agent file.
- New `docs/contracts/artifact-contract.md` — single source of truth for the
  `.claude/artifacts/` path template, frontmatter fields, and sentinel-clear
  convention previously duplicated inline across 18 agent files.

- **refactor(agents)** — All root-level agents now reference the shared
skeleton/contract instead of repeating instructions inline, cutting
duplicated boilerplate across `agents/*.md` and
`modules/library-author/agents/polyfill-reviewer.md`.

- **feat(agents)** — Sentinel-scoped review precedence + safety turn caps:
- Reviewer agents (db/security/frontend/doc/migration) now treat their own
  pending-sentinel file's listed paths as the sole authoritative review
  scope instead of the full uncommitted working tree — prevents one
  session's reviewer from flagging another session's unrelated uncommitted
  files.
- `migration-reviewer` reclassified from an opt-in 6th slot to a standing
  member of the 7-slot `review_agents` default; its sentinel *trigger*
  stays opt-in via module / `review_trigger_extra_paths` config.

- **feat(hooks)** — Pre-commit timeout detection:
- `pre-commit-{php,js,python}-validation.sh` and `pre-commit-swift-build.sh`
  now wrap their lint/typecheck/build subprocesses in `timeout`, with a
  distinct "possible hang" failure message (exit 124) versus a normal lint
  failure — prevents a hung linter from silently stalling `git commit`.

- **feat(skills)** — New `prompt-optimize` skill: rewrites a raw task prompt
into a model-aware, effort-calibrated version, with reference guides for
effort selection, model-specific rewrites, and general prompting techniques.

- **refactor(rules)** — Consolidated `rules/execution-policy.md` as SSOT for
the post-implementation reviewer gate and sentinel-scope rules;
`skills/dhpk-execution-policy/SKILL.md`, `skills/execution-checklist/SKILL.md`,
and `skills/tool-routing/SKILL.md` now reference it instead of duplicating.

- **test** — Extended `tests/catalog-claims.test.js` / `scripts/ci/catalog.js`
to cover the rules/agent index SSOT claims added in this release.

## 0.20.1 — 2026-07-01 — Post-implementation agent gate SSOT, route-table consolidation, harness validation hardening

Maintenance release — no new agents or behavior changes for end users. Internal
harness cleanup and test coverage additions only.

- **docs(rules)** — Post-implementation agent gate:
- Established `rules/execution-policy.md` as the single source of truth for
  the post-implementation reviewer-agent gate; `commands/create-dev.md`,
  `skills/adaptive-dev-workflow/SKILL.md`, and `skills/pr-review/SKILL.md`
  now reference it instead of duplicating the rules.
- Added `skills/INDEX.md` — navigable index of installed skills.

- **chore(scripts)** — Route-table and validation hardening:
- Consolidated task-routing rules in `scripts/lib/route-table.json` and
  `commands/do.md`.
- `scripts/validate/validate-harness.sh` and `scripts/ci/catalog.js`
  strengthened for stricter static validation of the harness catalog.

- **test** — Integration coverage:
- Added `tests/catalog-claims.test.js` and `tests/sentinel-slots.test.js`
  covering catalog claim accuracy and the 7-slot sentinel model.

- **chore(config)** — Plugin description and README bilingual sync.

- **fix(docs)** — Fixed a pre-existing MD038 markdownlint violation in
`skills/opsx-load-context/SKILL.md` (space inside a code span) that was
blocking CI.

## 0.20.0 — 2026-06-30 — Python/Rust build-resolvers, doc-reviewer absorbs artifact validation, route-table bilingual convergence

Agent count 22 → 24. Artifact-reviewer merged into doc-reviewer (7-slot
sentinel model preserved). Route-table and `do` command simplified. opsx
apply-resume flow improved.

- **feat(agent)** — Two new build-resolver agents:
- `python-build-resolver` — diagnoses and fixes Python toolchain failures
  (ruff/pyright/mypy/pytest/pytest-asyncio/uv sync). Three-attempt cap;
  escalates to code-reviewer on success.
- `rust-build-resolver` — diagnoses and fixes Rust/Cargo failures (rustc
  type/borrow/lifetime errors, trait-bound / Send+Sync errors, async/tokio,
  macro errors, Cargo.toml version conflicts). Same three-attempt cap.

- **refactor(agent)** — `doc-reviewer` absorbs artifact-reviewer scope:
- `.md` DSL artifacts with YAML frontmatter (agent / skill / command / rule
  files) are now reviewed under the existing `doc-reviewer` sentinel — no
  additional slot required.
- Standalone `artifact-reviewer` agent removed; 7-slot sentinel model preserved.

- **refactor(hook)** — Sentinel hook cleanup:
- Experimental 8th sentinel slot (artifact) removed; back to canonical 7 slots
  (code / db / sec / frontend / doc / polyfill / migration).
- Removed artifact-reviewer hook and stale rules.

- **refactor(router)** — Route-table bilingual convergence:
- Bilingual (zh/en) route rules converged into a single unified table.
- `do` command logic simplified; dead rule branches pruned.

- **refactor(opsx)** — apply-resume flow:
- Recovery and storage flow in `opsx-goal` apply-resume optimised.

## 0.19.0 — 2026-06-29 — ECC agent port: 4 new agents, trap-sheet harvest, reachability wiring, opsx coverage gate

ECC sibling-project content ported into dhpk across four passes. Agent count
18 → 22. Existing single stack-aware reviewer model preserved; ECC per-language
reviewer content harvested into `agent-traps/` instead of creating new agents.

- **feat(agent)** — Four new manual-invoke agents:
- `spec-miner` (Opus) — brownfield spec extraction → `openspec/specs/`; paired
  with new `/spec-mine` command.
- `type-design-analyzer` — data-model / type-system review; dispatched from
  `code-reviewer` Delegate table.
- `agent-evaluator` — 5-axis agent-quality scorecard; wired to `skill-judge`
  and `harness-govern` family only, kept out of dev routing.
- `e2e-runner` — Playwright E2E runner; `skills: ["playwright-cli"]` like
  `ui-ux-verifier`; dispatched from `post-dev-test` and E2E routing rules.

- **feat(trap)** — New trap sheets harvested from ECC:
- `code-reviewer/{python,js,vue,fastapi}.md` — stack-specific reviewer traps.
- `security-reviewer/{python,js}.md` — severity-anchor table, emergency
  response protocol, JS/Vue stack detection.
- `database-reviewer/postgres.md` — Postgres-specific query traps + engine
  detection clause in `database-reviewer.md`.
- `performance-analyzer/{frontend,swift}.md` — broadened beyond relational-only.
- `tdd-guide/js.md` — JS-specific edge-case catalog.
- `_common/prompt-defense.md` already present (shipped in 0.18.0).

- **feat(agent-baseline)** — Baseline enrichment across agents:
- `architect.md` — 8-name anti-pattern catalog, build-order bullet, reject
  & re-slice plan gate.
- `tdd-guide.md` — fuller edge-case catalog + `js` detection wiring.
- `refactor-cleaner.md` — dead-code "what counts as removable" checklist.
- `commands/simplify.md` — 3-category simplification checklist.
- `code-reviewer.md` — model-cost-tier bias surfaced as MEDIUM finding.
- `security-reviewer.md` — severity-anchors table + emergency response section.

- **feat(routing)** — Agent reachability wiring for 8 previously orphaned agents:
- `rules/execution-policy.md` — AI-judgment back-stop list (8 bullets).
- `commands/spec-mine.md` — new thin command dispatching to `spec-miner`.
- `commands/simplify.md` — `Agent` added to allowed-tools for `refactor-cleaner`
  dispatch.
- `scripts/lib/route-table.json` — dead-code regex scoped to explicit removal
  verbs so "review dead code" no longer routes to simplify.

- **feat(opsx)** — opsx-goal reliability fixes:
- **Coverage gate** — opt-in outcome gate; `detection.md` += `HAS_COVERAGE`
  section (true only when project has a configured fail-threshold: jest
  `coverageThreshold` / phpunit `<coverage>` min / pytest `--cov-fail-under` /
  swift). `SKILL.md` Step 6 emits coverage via runner's own `--coverage`
  invocation when active. Never invents a threshold.
- **`--min-coverage N`** — CLI flag to override the coverage threshold at
  invocation time (opt-in, logged to Block A).
- **Stray-sentinel reaper** — `scripts/hooks/reap-stale-sentinels.sh` hardened
  with an unknown-stray pass: warns always, `--clear` removes strays older than
  threshold (age-gated). `opsx-goal` Block C pre-flight now runs reaper with
  `--threshold-minutes 60 --clear`. `clear-sentinel.sh` whitelist-rejects unknown
  names.

- **feat(workflow)** — `adaptive-dev-workflow`: description and openspec error
handling improved.

- **docs** — Harness health-check / governance guide, spec-extraction guide, and
E2E test writing guide added to README files.

## 0.18.0 — 2026-06-29 — CI quality gate, opsx hang-detection, prompt-injection defense, reviewer trap enrichment

First PR-level harness quality gate modelled on ECC's `scripts/ci/` pattern,
plus opsx long-task hang monitoring, prompt-injection defence baseline, and
enriched reviewer trap sheets.

- **feat(ci)** — Added `.github/workflows/ci.yml` (validate + non-blocking markdown
lint). Added five zero-dependency Node validators
(`scripts/ci/validate-{agents,skills,commands,modules,plugin}.js`) with shared
`_lib/frontmatter.js` + `_lib/report.js` (WARN default / `--strict` flag).
Added `scripts/ci/catalog.js` (count SSOT, `--check`/`--write`) — used to catch
and fix plugin.json "17 role-based agents" description drift (actual 18).
Fixed `scripts/validate/validate-harness.sh` for dual-mode validation (repo
source root `agents/ skills/ commands/ rules/` + `scripts/hooks/`, not the
installed `.claude/` layout).

- **test(harness)** — Added `tests/` directory with `tinytest` zero-dependency
runner and three suites: `plugin-manifest`, `module-catalog`, `hooks-wiring`.

- **feat(opsx)** — `skills/opsx-goal/SKILL.md`: added wall-clock hang-detection
(`detection.md` reference), timeout resume-note output guidance, and context-
loading chain integration. `skills/opsx-load-context/SKILL.md`: wired into the
resume-note pipeline.

- **feat(router)** — `commands/do.md`: improved repo-signal disambiguation for
smart routing; added `opsx-goal` routing rule to `scripts/lib/route-table.json`.

- **feat(security)** — Added `agent-traps/_common/prompt-defense.md` (Prompt-
Defense baseline). Applied to `security-reviewer`, `doc-reviewer`,
`docs-lookup`, and `ui-ux-verifier` agents.

- **feat(review)** — Enriched PHP and Swift `code-reviewer` trap sheets with
worked real-world examples and false-positive filtering guidance. Added AI code
review metrics section to `security-reviewer` iOS / PHP / Yii trap sheets.

- **fix** — chmod +x on 4 hook scripts that shipped without execute permission
(`check-plugin-version.sh`, `post-edit-manifest-guard.sh`,
`pre-agent-warmstart.sh`, `stop-completion-evidence.sh`). Removed dangling
`phpunit-batch-refactor` skill reference from `modules/phpunit-5.7/module.yaml`.
Added `.markdownlint.json` for consistent Markdown lint config.

## 0.17.0 — 2026-06-27 — skill audit: format/content hardening, oversized splits, wiring fixes

Full health-check of every skill (necessity, relationships, format, content
correctness) plus reconstruction of documented-but-unbuilt helper infrastructure.

- **fix(skill-lint)** — `skill-lint.js` now (1) accepts namespaced MCP tool names
(`mcp__server__tool`, including hyphenated segments) instead of flagging valid
`mcp__gitnexus__*` / `mcp__context7__*` agent tools as "non-canonical" (16 false
positives removed), and (2) discovers skills **recursively**, so the 6 nested
`skills/gitnexus/*` skills are linted for the first time.

- **fix(skills) — format / routing** — Cleared all P1/P2 routing & structure
findings across ~40 skills: added missing `When NOT to Use` / `Output` /
`Verification` sections, strengthened description routing signatures, and added
`Agent` / `Task` to `allowed-tools` where dispatched.

- **fix(skills) — latent loader bugs** — Three description classes that broke under
strict YAML are now single-quoted: the 6 `gitnexus/*` descriptions
(double-quote-wrapped with backslash escapes → literal quotes), and
`swift-test-strategy` / `phpunit-10-notes` (unquoted `#[…]` / `#expect`
truncated the description at the `#`).

- **fix(skills) — content correctness** — Corrected version-fact errors found in
deep review: laravel-6 (fabricated "extracted packages" list → the real
`laravel/ui` extraction; removed a non-existent `RetrievedUser` event and a
mis-dated `MustVerifyEmail` change), laravel-10 (broken Faker entry with
identical before/after), laravel-5.4 (route-model-binding / middleware-groups
re-dated to their real 5.2 origin), phpunit-9 (Prophecy deprecated in 9, removed
in 10 — was "removed in 9"), phpunit-10 (`CovesClass` typo). `feasibility-study`
dispatched a non-existent `feasibility-analyst` agent → repointed to
`general-purpose`.

- **fix(skills) — Context7 fact validation** — Cross-checked every
language/framework skill's version-specific claims against Context7 docs
(Laravel 6.x/8.x/11.x branches, PHPUnit, php.net, FastAPI/SQLAlchemy/pytest/Ruff,
ESLint/TypeScript/Vue) plus the authoritative PHPUnit changelog. PHP, Python, JS
and Vue facts came back clean; further corrections: **phpunit-11** doc-comment
annotations are *deprecated in 11, removed in 12* (the skill wrongly said "fully
removed in 11" throughout) and the Rector set is `PHPUnitLevelSetList`
(was the non-existent `PHPUnitCodeQualityLevel`); **phpunit-9** Prophecy's
replacement is a `ProphecyTrait` (not a base class); **TestListener** deprecation
re-dated to 7.3 consistently across the 9/10 skills; **python-pro** PEP 585
builtin generics re-dated to 3.9 (was 3.10); **laravel-6** gained the Carbon-2
requirement note; **laravel-11** "Backport classes" wording corrected;
- **laravel-package-author** dropped a false "Laravel 11 no longer recommends
deferred providers" claim; **laravel-testbench-matrix** "−2 offset" note fixed.
Apple-SDK facts (Swift/iOS) are thinly covered by Context7 and were left as-is
where unverifiable.

- **refactor(skills) — oversized splits** — Split 5 over-budget skills into
`references/` (content moved, not lost): skill-judge 753→141, project-setup
554→179, create-request 464→183, continuous-learning-v2 363→170, claude-health
335→148.

- **feat(scripts) — build documented-but-missing helpers** — Implemented helpers
that skills referenced but that never existed in git: `scripts/run-skill.sh`
(skill helper-script runner, used by 6 skills), `scripts/emit-review-gate.sh`
(review-gate marker), and the feature-context resolver
`scripts/lib/feature-resolver.js` + `scripts/resolve-feature-cli.js` +
`scripts/resolve-feature.sh` (the documented 4-level cascade, slug-validated,
`execFileSync`-safe).

- **fix(skills) — dangling references** — Inlined the never-built `seek-verdict`
verdict-prompt + thresholds into `issue-analyze` and `codex-code-review`
(self-contained now); repointed `test-driven-development` → the `tdd-guide`
agent (4 files); fixed the `smart-commit` command to reference the
`git-smart-commit` skill.

- **chore(skills) — retire** — Removed `contract-decode` (EVM decoder, out of
stack) and `phpunit-batch-refactor` (project-specific completed-migration
artifact), and cleaned their inbound references.

Validation: root + every module lint clean (0 P0/P1; residual P2 are intentional
reference-length line counts), `validate-harness.sh` + `test-hooks.sh` green.

## 0.16.2 — 2026-06-27 — module skill description trim (issue #12 interim)

- **docs/perf(skills)** — Interim mitigation for
[#12](https://github.com/hmj1026/dhpk/issues/12): module skill `description:`
fields are statically registered for **every** shipped module regardless of the
`modules` option (a Claude Code plugin-manifest limitation — `modules` gates
hooks / path triggers / the SessionStart activation line, **not** the skill
listing; `skillOverrides` can't hide plugin skills either), so a single-stack
project still pays the description-token cost of every other stack. Refactored the
13 over-long module skill descriptions to the `create-skill` / `skill-judge` D4
convention — stripped redundant prose while preserving every routing trigger
(framework / version names, `Use when…`, counterpart / `Not for` fences) —
trimming the module-skill description surface from **18,886 → 18,034 chars
(−852)**. `/check-skill` per-skill status is byte-identical before/after (no
routing regression). Also documented `skillListingBudgetFraction` (README Modules
\+ Troubleshooting, `harness-govern` caveat) as the file-level lever, and corrected
the README / `harness-govern` wording that implied module-gating hides skills. The
architectural fix (per-ecosystem plugin split / installer-driven per-project skill
provisioning) remains tracked on #12.

## 0.16.1 — 2026-06-27 — statusline 1M-context usage fix

- **fix(statusline)** — The global statusline defaults `context_window_size` to
200000, so a 1M-context model (model id carries a `[1m]` suffix, e.g.
`claude-opus-4-8[1m]`) reading ~192k tokens displayed **96%** instead of ~19%.
`scripts/statusline/statusline.sh` now injects `context_window_size=1000000`
when the model id matches `[1m]` before delegating to the global statusline,
with a `python3` fallback for the jq-less path. No behaviour change for
200k-context models.

## 0.16.0 — 2026-06-27 — harness-* family consolidation (BREAKING)

Consolidates the `harness-*` command / skill / agent family into one coherent set
behind a single front door (`/harness-govern`), removes a redundant scorecard
path, and brings token accounting under the `harness-*` brand. No behaviour change
beyond the two renames/removals below.

- **BREAKING — agent removed (`harness-optimizer`)** — its broader
reliability/cost/throughput scorecard overlapped both the deterministic
`/harness-audit` script and `/harness-govern`'s conform step. That judgment is now
folded into `/harness-govern`'s conform step as an explicit **five-leverage-area
scan** (hooks / evals / routing / context / safety) that proposes changes but
still delegates edits to `/harness-revise`. Anything that invoked
`harness-optimizer` directly should call `/harness-govern` (read-only) instead.

- **BREAKING — skill renamed (`context-budget` → `harness-budget`)** — the token
audit joins the `harness-*` family as its token-accounting member and backs
`/harness-govern`'s measure step. Update any `/context-budget` invocations to
`/harness-budget`. Behaviour is unchanged.

- **docs / routing** — `commands/INDEX.md` gains a harness-family decision tree and
marks `/harness-govern` as the single front door (build → `/harness-fill`,
score → `/harness-audit` | `/harness-budget`, trim → `/harness-revise`, full loop
→ `/harness-govern`). `agents/INDEX.md` (19→18 agents), README agent counts
(18→17 root), the `harness-reviser` cross-references, and the bootstrap design
spec/tasks are annotated to match. `plugin.json` drops the `harness-optimizer`
registration and bumps to 0.16.0.

## 0.15.0 — 2026-06-26 — new opsx-goal skill: unattended OpenSpec implementation sessions

- **feat(skills)** — New `opsx-goal` skill. Given an OpenSpec change-id, it reads the
change's `tasks.md` + `proposal.md`, detects the test-runner scope, calculates a
turn budget, and emits a tailored `/goal` condition plus the `/opsx:apply` sequence
ready to paste into a fresh session — so Claude can drive an OpenSpec change to
completion unattended. Complements the existing `opsx-archive` / `opsx-verify` /
`opsx-sync` family. `commands/INDEX.md` updated with the new entry.

## 0.14.0 — 2026-06-26 — harness structure refactor: agent-traps, hooks _lib, harness-fill skill, create-skill

Structural refactor across agents, hooks, commands, and skills — no new measurement
or orchestration logic, but all four layers are now cleaner and more maintainable.

- **refactor(agent)** — Language- and framework-specific trap tables extracted from
inline agent descriptions into a dedicated `agent-traps/` directory. Agent `.md`
files now stay short and stable; trap content can evolve independently.

- **refactor(command)** — Standalone per-command description files removed; all
routing and setup metadata is now consolidated into the unified route table and
setup config. Reduces the per-command maintenance surface.

- **refactor(hooks)** — Shared lifecycle hook utilities extracted into `hooks/_lib/`.
`lifecycle.sh` and related scripts refactored to source from `_lib/`; test suite
updated to match. Eliminates duplicated shell fragments across hook scripts.

- **refactor(skills) — breaking rename** — `goal-ex` skill renamed to `harness-fill`
(better reflects that it fills in harness boilerplate rather than running goal
extraction). Update any `/goal-ex` invocations to `/harness-fill`. New
`create-skill` skill added: scaffolds a new skill directory with correct
frontmatter and `SKILL.md` boilerplate.

- **chore(config)** — `plugin.json` gains `homepage` field; `php_cs_fixer_bin`
description tightened. Release workflow and metadata updated.

- **chore(rules)** — Rules updated to reference `harness-fill`; tool-routing
guidance fine-tuned.

## 0.13.0 — 2026-06-26 — add /harness-govern audit→fix orchestrator

New `/harness-govern` command: a single thin orchestrator for the harness
governance loop — **measure** (delegates to the `context-budget` skill +
`/harness-audit` script), **conform** (the one net-new layer: judges results
against the official Claude Code best-practices checklist + known caveats such
as `skillOverrides` not applying to plugin skills, account-level claude.ai
connectors, and `skillListingBudgetFraction` as the only file-level truncation
lever), **fix** (only with `--fix`; routes to `/harness-revise --apply`), and
- **verify**. Read-only by default so it is safe to `/loop`; mutating only on
`--fix`. Adds **zero** new measurement logic and does **not** merge the existing
specialists — it sequences them and the specialists stay the SSOT. Cross `See
also` links added to `/harness-audit`, `/harness-revise`, and the
`context-budget` skill; indexed in `commands/INDEX.md`.

## 0.12.4 — 2026-06-26 — reviewers audit the uncommitted working tree only

A reviewer dispatched with a base-relative diff instruction (`git diff
master...HEAD`) reviewed the **entire feature branch** (hundreds of files)
instead of the change at hand, and — because under the no-auto-commit workflow
the fix sat uncommitted in the working tree — reported already-superseded
committed code as unfixed. This release makes the working-tree scope explicit so
the behaviour no longer depends on the caller's prompt phrasing.

- **Fixed — reviewer diff scope:**
- `agents/code-reviewer.md` / `agents/doc-reviewer.md`: the change-discovery step
  now mandates auditing the UNCOMMITTED working tree (`git diff --staged` +
  `git diff HEAD`) and forbids `git diff <base>...HEAD` / merge-base diffs.
  Only when both diffs are empty does it fall back to `git log --oneline -5` for
  context (not for review). A caller asking for a base-relative diff is treated
  as the working tree unless an explicit full-branch / PR review is intended.
- `rules/execution-policy.md`: added a **Diff-scope mandate (all reviewers)**
  note under the agent dispatch table — reviewers audit the working tree, never
  committed history; orchestrators must not instruct a base-branch diff unless a
  full-branch / PR review is the intent.

Consumers: run `claude plugin update` to pick up the new tag.

## 0.12.3 — 2026-06-25 — hook-level triage automation + harness-revise script fixes

0.12.2 shipped triage as an orchestration rule (the assistant drops
false-positive sentinels at dispatch time). This release adds the **root-cause**
counterpart: `post-edit-remind.sh` drops mechanically-trivial sentinels at write
time, so the assistant never sees them in the first place.

- **Added — hook-level sentinel triage (`scripts/hooks/post-edit-remind.sh`):**
- Before writing sentinels, the hook measures the edited file's cumulative diff
  vs HEAD and drops false positives for the two change classes that are
  *mechanically* safe to detect: comment-only edits (drops db/security/frontend/
  polyfill/migration; keeps code + doc — comment detection is language-aware, so
  a JS `;(function(){…})()` or a PHP `--$counter` is never mistaken for a
  comment), and small pure-style CSS tweaks (net ≤ 8; drops db/security/frontend;
  keeps code). Whitespace/reformatting is intentionally NOT triaged here — no git
  whitespace flag can tell inert reindentation from a meaningful string-literal
  whitespace change (e.g. `explode('  ')` → `explode(' ')`), so that judgment
  stays with the execution-policy orchestration triage. Anything ambiguous (new
  file, binary, untracked, any git uncertainty) KEEPS every sentinel — a missed
  review is worse than an extra one. The diff is cumulative, so a file that grows
  substantial across edits re-acquires its sentinel.

- **Fixed — harness-revise scripts:**
- `skills/harness-revise/scripts/test-harness.sh`: T9.1 emitted zero assertions
  silently when the main rule file (e.g. a repo with no top-level CLAUDE.md) was
  absent or had no `rules/*.md` refs; it now emits an explicit SKIP.
- `skills/harness-revise/scripts/harness-inventory.sh`: the dangling-skill scan
  covered only `rules/`; it now also scans the main rule file (CLAUDE.md /
  GEMINI.md), so a skill deleted from `skills/` while still referenced there is
  detected.

Consumers: run `claude plugin update` to pick up the new tag.

## 0.12.2 — 2026-06-25 — parallel reviewer dispatch + work-state handoff across compaction

Two harness improvements: reviewers run concurrently instead of in a serial
chain, and the PreCompact/PostCompact hooks now carry a full work handoff so a
conversation survives Claude Code's native auto-compaction without losing its
thread.

- **Changed — reviewer dispatch (was a serial chain):**
- `rules/execution-policy.md`: the `database → security → … → doc` **serial
  chain** is replaced by **triage → parallel dispatch → merge**. After a turn's
  edits, triage drops false-positive sentinels (a 2-line CSS tweak or a typo-fix
  no longer pulls a full reviewer), the survivors dispatch **in parallel** (one
  message, multiple Agent calls — wall-clock `max`, not sum), and `code-reviewer`
  is the merge/dedup owner. Per-turn batching, CRITICAL-under-parallel handling,
  and an opt-in opus escalation note for HIGH-risk security/migration diffs.
- Stale "chain rule" / serial-order wording updated across `agents/INDEX.md`,
  `rules/anti-rationalization.md`, `skills/execution-checklist`,
  `skills/dhpk-execution-policy`, `agents/doc-reviewer.md`, `README.md`.

- **Fixed — clear-sentinel path inconsistency:**
- `code-reviewer`, `database-reviewer`, `security-reviewer` called the
  project-local `clear-sentinel.sh`; the other three used the plugin path. All
  six now call `${CLAUDE_PLUGIN_ROOT}/scripts/hooks/clear-sentinel.sh`, so a
  project can drop its local copy.

- **Added — work-state handoff across compaction:**
- `scripts/hooks/precompact-archive.sh` now also writes
  `.claude/artifacts/checkpoints/handoff-latest.md` — branch, pending review
  sentinels, the active OpenSpec change + done/open task counts, working tree,
  and recent commits (pure shell + git, best-effort, never blocks compaction).
- `scripts/hooks/postcompact-restore.sh` surfaces that handoff on stdout so it
  folds into post-compact context; `session-start.sh` surfaces it (recency-gated
  ≤12h) for the manual `/new` resume path.

Consumers: run `claude plugin update` to pick up the new tag.

## 0.12.1 — 2026-06-25 — harness-revise ships from the plugin (fixes unusable /harness-revise for general users)

Patch release. The `/harness-revise` command referenced a project-local,
gitignored path (`.agents/skills/harness-revise/`) for its skill include and its
three deterministic scripts, so general users who installed dhpk hit
file-not-found and the skill was effectively unusable via the command. Only
`harness-inventory.sh` had ever been committed to the plugin; the scenario and
test-harness scripts existed solely in a downstream project's customized fork.

- **Fixed — the command now uses the plugin-bundled skill:**
- `@skills/harness-revise/SKILL.md` (matches every sibling command).
- Engine block runs `${CLAUDE_PLUGIN_ROOT}/skills/harness-revise/scripts/...`.
- `SKILL.md` resolves `SKILL_DIR` as `CLAUDE_SKILL_DIR` → `CLAUDE_PLUGIN_ROOT` →
  `.agents/` (cross-LLM fallback), with a warning when it falls through.

- **Added — the two missing scripts, generalized for any dhpk project:**
- `harness-scenarios.sh` and `test-harness.sh` now ship inside the plugin.
- Hooks are discovered via `find -L $HARNESS_DIR/hooks/*.sh` instead of a
  hardcoded (project-specific / plugin-owned) list; symlinked harness dirs are
  followed.
- Project-behavior checks (php-cs-fixer guard, session-start markers,
  clear-sentinel lifecycle, settings.json schema, dhpk-versions, agents/INDEX.md)
  are gated behind detection: SKIP when not applicable, assert in full when
  present. `T9.2` additionally requires a dhpk-adoption signal so a non-dhpk
  project shipping its own `agents/INDEX.md` does not false-fail.
- jq `// []` / `:-0` guards against absent keys; the project-local hook-count
  floor is softened to an informational NOTE.

Consumers: run `claude plugin update` to pick up the new tag.

## 0.12.0 — 2026-06-21 — git flow release process + automated develop back-merge

Codifies the **git flow** branching model and closes the gap that let `develop`
drift 76 commits behind `main`: the post-release back-merge was manual and got
skipped. It is now automated and documented.

- **New — `sync-develop` CI job (`.github/workflows/release.yml`):**
- Runs after the existing `release` job on every `v*` tag push.
- Checks out `develop`, fetches `main`, and back-merges with `--no-ff`
  (git-flow merge commit), then pushes `develop`.
- Fails **loudly** on a merge conflict — never silently drops the back-merge.
  "Already up to date" is a safe no-op, so re-runs are harmless.

- **New — `RELEASE.md`:**
- Documents the full git-flow release flow: branch from `develop` → PR into
  `main` → tag → CI Release + auto back-merge → `develop`.
- States the permanent-branch rule (`develop` is never deleted) and the manual
  fallback if the CI back-merge is blocked (conflict / branch protection).

No runtime/module behavior changes — this release only touches the release
tooling and process docs.

## 0.11.0 — 2026-06-21 — Python module family (python / fastapi / pytest)

Adds first-class Python support — the last major stack gap. A consuming
full-stack project (ccas: FastAPI + SQLAlchemy-async + React/Vite) previously
had to hand-roll its own `.claude/hooks/*.sh` because dhpk shipped no Python
module. Backward compatible: the new modules are opt-in; projects that don't
enable them see zero change.

- **New — `python` module (language baseline + tooling hooks):**
- `module.yaml` triggers code-reviewer on `.py`; provides skills `python-pro`
  (modern 3.10+ idioms, async-await discipline, logging-over-print, exception
  hierarchy) and `python-static-checks` (ruff rule selection, pyright-vs-mypy,
  progressive typing).
- `post-edit-python-lint.sh` (PostToolUse, async): advisory `ruff check` +
  `ruff format --check`, batched once at Stop via `stop-py-batch-check.sh`
  (`DHPK_PY_LINT_MODE=per-edit` for immediate; `DHPK_PY_STOP_TYPECHECK=1` adds a
  Stop-time type-check). Never blocks.
- `pre-commit-python-validation.sh` (PreToolUse Bash): the real gate — `ruff
  check` + `ruff format --check` + type-check (pyright|mypy) on staged `.py`,
  grouped by owning `pyproject.toml`. Exit 2 blocks; `[skip-python-lint]`
  bypasses. Mirrors the `php-7.4` pre-commit pattern (resolve-bin ladder,
  self-skip when toolchain absent — never blocks a project without the tools).
- **Zero-config monorepo support:** the owning project root is found by walking
  up to the nearest `pyproject.toml`, so a backend under `backend/` just works.
  `python_project_roots` optionally *restricts* linting to named subtrees.

- **New — `fastapi` module (skills+refs, `requires: python`):**
- `fastapi-pro` skill: router/DI patterns, Pydantic request/response schemas,
  SQLAlchemy 2.0 async session & transaction discipline, Alembic migration
  safety, CORS/auth/error handling. Adds `db` / `sec` path triggers so
  database-reviewer / security-reviewer fire on model / migration / auth edits.

- **New — `pytest` module (skills+refs, `requires: python`):**
- `pytest-async` skill: pytest-asyncio (`asyncio_mode=auto`), in-memory SQLite
  fixtures, `httpx.AsyncClient` + `ASGITransport`, unit/integration taxonomy,
  coverage floor, opt-in live markers. Test conventions for `tdd-guide`.

- **New userConfig knobs (all optional, sane defaults):**
- `python_project_roots` (default `[]` = walk-up), `python_runner`
  (`uv run`; set `poetry run` or `` for bare PATH), `ruff_bin` (`ruff`),
  `python_typechecker` (`pyright`|`mypy`|`none`, default `pyright`),
  `pyright_bin`, `mypy_bin`.

- **New install profiles:** `python-api` (`python,fastapi,pytest`) and
`python-fullstack` (`+ js`). `full` profile extended to include the family.

- **Note — stale-cache bash errors (0.9.1):** the `declare -A` / arithmetic-trap
errors some sessions reported originate from the cached 0.9.1 plugin, not from
current source — `session-start.sh` has been bash-3.2-clean since 0.10.0
(`a9490b2`). Resolution: repin/reinstall dhpk to ≥0.10.0 in consuming projects
(`scripts/verify-claude-plugins.sh --update`). No code change in this release.

## 0.10.0 — 2026-06-12 — 7-slot sentinel chain, generic ops hooks, cross-platform fixes

Upstreams generic harness improvements matured in a consuming project
(zdpos-217). Backward compatible: all new userConfig keys default off/empty,
so existing consumers see zero behaviour change unless they opt in.

- **New — migration-review is an official sentinel slot (slot 6):**
- `payload.sh` arrays extended to 7 slots (`.pending-migration-review` →
  `migration-reviewer`, agent already shipped). All array-driven consumers
  (clear-sentinel, reap, push-block, stop reminder, subagent verify) pick it
  up automatically; shorter `review_agents` overrides are padded with defaults.
- No built-in trigger: opt in via a module.yaml `migration:` triggers block
  (yii-1.1 now ships one for `protected/migrations/`) or
  `review_trigger_extra_paths` `mig:<prefix>`.
- New `SENTINEL_SHORT_NAMES` aligned array for statusline-style consumers.
- Removes the last reason consuming projects had to fork `payload.sh`.

- **New hooks / scripts (opt-in or self-skipping):**
- `post-edit-manifest-guard.sh` (PostToolUse, async): lock-file sync reminder
  when a root manifest (composer.json / package.json / Gemfile / Cargo.toml /
  pyproject.toml) is edited. Per-project command via `lockfile_sync_commands`.
- `stop-completion-evidence.sh` (Stop, advisory): warns on completion claims
  with code changes but no test changes. Opt-in `completion_evidence_enabled`
  (env `DHPK_COMPLETION_EVIDENCE=1/0`).
- `pre-agent-warmstart.sh` (PreToolUse Task|Agent): injects sentinel state,
  active OpenSpec change, and the project's `.claude/warmstart-context.md`
  into subagent prompts (≤2000 chars). Opt-in `agent_warmstart_enabled`
  (env `DHPK_AGENT_WARMSTART=1/0`).
- `modules/php-5.6/hooks/post-edit-php-syntax.sh`: async `php -l` parse check
  on PHP edits; binary/wrapper via new `php_bin` (e.g. docker exec wrapper).
- `check-plugin-version.sh` (SessionStart advisory): flags the running plugin
  version against the project's `.claude/dhpk-versions.json` pin file
  (template: `templates/dhpk-versions.json`). Silent without a pin file.
- `scripts/check-cross-cli-drift.sh` (SessionStart advisory): warns when
  `.claude/` is newer than `.codex/` / `.gemini/` mirrors (threshold env
  `DHPK_CROSS_CLI_DRIFT_THRESHOLD`, default 1h). Silent without mirrors.
- SessionStart also warns on broken symlinks directly under `.claude/`
  (restore command line via new `harness_restore_hint`).
- `templates/settings.local.json.example` for project onboarding.

- **Improvements:**
- camelCase `filePath` payload fallback in `post-edit-remind.sh` and
  `post-write-crlf-fix.sh` (Write-tool payload variants no longer drop
  sentinels / CRLF fixes).
- `payload.sh` runtime drift guard: warns and truncates (fail-soft) when the
  sentinel arrays fall out of alignment.
- `pre-bash-dispatch.sh` only forks module `pre-commit-*` hooks for actual
  `git commit` commands (perf; behaviour unchanged — hooks already self-skip).
- `DHPK_HOOK_PROFILE` env var as one-shot hook-profile override.
- js module tier detection is now project-configurable: new userConfig keys
  `js_frontend_roots` / `js_core_files` / `js_vendor_globs` override the
  module.yaml `js:` block, so projects curate their core/vendor lists without
  editing the shared plugin.
- 10s `timeout` guard on the graduation-scan python pass (where coreutils
  timeout exists).
- Advisory stderr prefixes normalised to ASCII `[WARN]` (was `⚠`).

- **Fixes:**
- `session-start.sh` used `declare -A` (bash 4+) — broke stock macOS bash 3.2.
  Replaced with a portable membership check.
- `session-start.sh` module banner truncated multi-word display names
  ("Yii 1.1 Framework" → "Yii") and corrupted the `requires:` validation for
  any module whose display name contains a space (spurious "requires X but it
  is not enabled" warnings). The python↔bash handoff is now tab-separated.
- More bash-4/GNU-only idioms removed: `${var,,}` in
  `scripts/lib/install-prompts.sh`, `date -d` without a BSD fallback in
  `scripts/opsx-apply-resume/detect-phase.sh`. New CI gate
  `scripts/check-portability.sh` (bash -n + idiom grep over every shipped
  script) keeps these out.
- Security: invalid `GUARD_EXTRA_PATTERNS` regex now fails closed (blocks the
  edit with exit 2) instead of silently disabling the project guard. If your
  pattern was broken, fix it or unset it — previously it guarded nothing.

## 0.9.1 — 2026-06-04 — Parallel-session-safe MCP reap + prompt-caching guidance

Bugfix + hardening release. No breaking changes; opt-in reaper behaviour only.

- **Fix — `reap_stale_mcp_processes` is now parallel-session safe:**
- The SessionStart reaper used "kill all but the newest" `gitnexus mcp` process.
  When more than one Claude session runs concurrently in the same repo, that
  killed gitnexus servers owned by **live sibling sessions** — surfacing as a
  spurious "1 failed MCP server" on the other session's next tool call (and, on
  prefix-loaded tool setups, a prompt-cache bust). It now reaps **only orphans**
  (parent process gone / reparented to init), never a process with a live parent.
- Liveness is probed with `ps -p` (ownership-agnostic) instead of `kill -0`,
  which returns EPERM for a live cross-user parent (`sudo` / container root) and
  would mis-reap it. The block is additionally guarded on `command -v ps`.
- Benign known limitation: on systemd-user hosts an orphan reparented to
  `systemd --user` (ppid≠1, still alive) is not detected — it simply lingers.

- **Docs:**
- `context-budget` skill gains a **Prompt Caching** section: the three-layer
  prefix model, do/don't behaviours (pin model+effort, avoid `opusplan`, no
  mid-task fast-mode toggle, `/compact` at task boundaries), a "does NOT affect
  the cache" list (statusline / sentinel files / async hooks / SessionStart
  dynamic output), TTL notes, and how to verify via `cache_read` vs
  `cache_creation`.
- `reap_stale_mcp_processes` description (plugin.json + README EN/zh-TW) updated
  to reflect orphan-only behaviour.

## 0.9.0 — 2026-06-02 — De-couple from origin project + harness hardening (hooks, agents)

Genericization + hook/agent hardening release, benchmarked against the ecc /
everything-claude-code marketplaces. Additive by default — the only behaviour
change is the js module's lint timing (now batched at Stop; opt back to per-edit
with `DHPK_JS_LINT_MODE=per-edit`).

- **De-coupling (plugin must be project-agnostic):**
- **New `hot_tables` userConfig key** — projects declare their high-volume tables
  for `performance-analyzer` / `migration-reviewer` instead of relying on
  hard-coded example names. Defaults `[]` (fall back to generic heuristics +
  CLAUDE.md).
- Removed single-project / identity leaks from generic content: migration-reviewer
  example author/site (`217_Neil` → `<site_id>` / `<author>` placeholders);
  performance-analyzer hard-coded POS table names → labelled examples + `hot_tables`
  pointer; INDEX.md migration-slot example de-named; deploy-list dropped the phantom
  `php-yii-zdpos` preset (the script only ships `php-yii`); renamed
  `phpunit57-zdpos.md` → `phpunit57-php56-legacy.md` (php-5.6 + codex skill copies,
  references updated). Design-doc history and CHANGELOG references retained as
  historical context.

- **Reviewer quality guardrails (benchmarked vs everything-claude-code):**
- `code-reviewer` — added a **Confidence gate (emit stage)** (4-question pre-report
  filter, HIGH/CRITICAL proof requirement, "zero findings is valid") and a
  **Common false positives** skip-list. Complements (does not replace) the existing
  "Do NOT skip when…" anti-rationalization rule — that governs *running* the review,
  these govern *not emitting low-confidence noise*.
- `refactor-cleaner` — workflow now has a `rg` fallback when gitnexus/cx is absent
  (portability) and explicit small-batch verify-then-commit discipline.

- **New guard hooks (ecc-benchmarked):**
- `pre-edit-guard` — **config-protection**: blocks edits that *weaken an existing*
  linter / formatter / static-analysis config (eslint/prettier/biome/php-cs-fixer/
  phpcs/phpstan/psalm/ruff/flake8/pylint/mypy) to make a failing gate pass. First-time
  creation is allowed; multi-purpose files (tsconfig.json, package.json) are
  intentionally excluded. Opt out: `DHPK_PROTECT_LINT_CONFIGS=0`.
- `pre-bash-guard` — blocks `git commit/push --no-verify` (bypasses the
  pre-commit/pre-push gates). Short `-n` is left alone (overloaded: push `-n`
  = --dry-run). Opt out: `DHPK_ALLOW_NO_VERIFY=1`.

- **js module — batched lint at Stop:**
- post-edit-js-lint now *accumulates* edited frontend paths and runs ESLint **once at
  Stop** (new `stop-js-batch-check.sh`) instead of once per edit. New generic
  `stop-dispatch.sh` fires module `stop-*.sh` hooks (mirrors post-edit-dispatch).
  `DHPK_JS_LINT_MODE=per-edit` restores the legacy immediate behaviour;
  `DHPK_JS_STOP_TYPECHECK=1` adds a whole-project typecheck at Stop.

- **New agent + planning/loop discipline:**
- **`silent-failure-hunter`** (situational, read-only, 19th agent) — deep
  error-handling audit (empty catch / swallowed exceptions / error-hiding fallbacks /
  lost stack traces / missing rollback). Wired as a `code-reviewer` delegate; not a
  sentinel.
- `architect` — added a **Phased Plan** section (independently-deliverable phases +
  per-step Action/Why/Deps/Risk + risks & success criteria), distilled from ecc's
  planner without adding a redundant agent.
- `rules/execution-policy.md` Anti-loop — broadened stop/escalation conditions
  (no-progress-across-2-checkpoints, identical repeated failure, cost/context drift,
  recurring blocking conflict) + a pre-loop safety-floor checklist (gate active /
  baseline / rollback / isolation), distilled from ecc's loop-operator.

- **Distilled rules (`/rules-distill` over dhpk's own 62 skills):** cross-cutting
principles that recurred across ≥2 skills, promoted into the three opt-in rule files:
- `rules/execution-policy.md` — three new sections: *Classification-first context
  loading* (classify workflow type before loading heavy references), *Multi-AI /
  dual-perspective independence* (each AI forms its own conclusion; never feed Claude's
  analysis into the secondary prompt), *Deterministic first, judgment second*
  (collect via scripts → gate → judge; tool output is immutable). Plus a *Review output
  gate* (✅/⚠️/⛔ + status word + one-line justification) and a Codex-only *Review-loop
  ceiling* (3 rounds/sentinel) distinct from the general anti-loop stop.
- `rules/tool-routing.md` — new *Investigation order & perspective depth* section
  (path-first tracing, single→dual escalation by uncertainty, parallel exploration
  capped at ≤3 non-overlapping agents).
- `rules/anti-rationalization.md` — added a Not-Invented-Here counter-row
  (library evaluation is the prerequisite, not the conclusion).

## 0.8.1 — 2026-06-01 — Stop-review-reminder honors `stop_hook_active`

Bugfix release. The `stop-review-reminder` Stop hook never read its stdin
payload, so it ignored Claude Code's `stop_hook_active` flag and re-blocked
on every consecutive Stop attempt while a review sentinel existed — ending
only when the harness block cap force-overrode it (the alarming "blocked N
consecutive times" message). It now reminds once, then yields. No behaviour
change for projects on `hook_profile=minimal` (still fully silent). Existing
sentinel-clearing flows (run the reviewer / `clear-sentinel.sh`) are unchanged.

### Fixed

- **`scripts/hooks/stop-review-reminder.sh`** — reads the Stop hook stdin
  payload and exits 0 (yields) when `stop_hook_active=true`, after the
  `hook_profile=minimal` early-exit. First Stop still emits the `exit 2`
  reminder once; the forced re-entry no longer re-blocks. Empty stdin / missing
  `jq`+`python3` degrade safely to the prior single-block behaviour.

### Added

- **`scripts/hooks/_lib/payload.sh`** — `extract_top_field <field> <payload>`
  helper for top-level JSON fields (jq with python3 fallback), mirroring
  `extract_tool_input`'s error-swallowing contract. Documents the
  boolean-false-collapses-to-empty caveat.
- **`scripts/validate/test-hooks.sh`** — section 11 smoke tests for the
  remind-once-then-yield behaviour (55 checks total, all green).

## 0.8.0 — 2026-06-01 — Laravel 5.4 + Vue 2 + Laravel Mix modules

Feature release. Adds three opt-in stack modules covering the legacy
Laravel-5.4 / Vue-2 / Laravel-Mix-5 era (PHP 5.6 floor), bringing the shipped
module count to 24. All opt-in via `userConfig.modules`; existing projects see
zero behaviour change. `laravel-5.4` joins the additive `laravel` stack;
`vue-2` and `laravel-mix` are new single-version frontend stacks.

### Added

- **`modules/laravel-5.4/`** — Laravel 5.4 (LTS, Feb 2017; PHP 5.6.4 floor).
  Blade components & slots (introduced here), implicit/explicit route model
  binding, web/api middleware groups, realtime facades, markdown mailables,
  `Collection` higher-order messages, Laravel Dusk, resource routes; the
  Elixir → Mix frontend transition and the 5.3 → 5.4 breaking-change traps;
  what's missing vs 5.5+ (package auto-discovery, `apiResource`). Joins the
  `laravel` stack with `requires_module: php-5.6`.
- **`modules/vue-2/`** — Vue 2 (`^2.5`, Options API only — predates the
  Composition API). The `data()` / `computed` / `methods` / `watch` + lifecycle
  shape, props-down + `$emit` events-up, vue-loader SFC compilation, the Vue 2
  reactivity caveats (`Vue.set` / `$set` for new object keys and array
  index/length), and `@vue/test-utils` 1.x + `vue-jest` 3 SFC testing. New
  exclusive `vue` stack.
- **`modules/laravel-mix/`** — Laravel Mix 5 (`^5.0.9`, webpack 4 wrapper).
  `webpack.mix.js` entry/output mapping, `mix()` versioning + manifest, the
  `dev` / `watch` / `watch-poll` / `hot` / `prod` npm-script ladder, the Elixir
  heritage, and the legacy-OpenSSL prod-build flag on newer Node; Mix 5 → 6
  upgrade notes. New exclusive `laravel-mix` stack.

### Changed

- `manifests/module-catalog.json` — `laravel-5.4` prepended to the `laravel`
  stack versions; new `vue` and `laravel-mix` stacks appended.
- `.claude-plugin/plugin.json` — three skills paths registered; `version` →
  0.8.0; description, keywords, and `userConfig.modules` "Ships" list updated.
- `README.md` / `README.zh-TW.md` — module count 21 → 24; new Frontend grouping
  (`js`, `vue-2`, `laravel-mix`); Laravel row includes `laravel-5.4`.

## 0.7.0 — 2026-05-31 — iOS / Swift module suite

Feature release. Adds a five-module iOS/Swift stack, a Swift build-resolver
agent, and Swift-gated reviewer coverage. All opt-in via `userConfig.modules`;
PHP/JS projects see zero behaviour change. The suite is dependency-chained —
`swiftui` / `ios-platform` / `swift-testing` / `xcode-tooling` each
`requires: swift`.

### Added

- **`modules/swift/`** (Swift 6) — strict-concurrency baseline (Sendable /
  actors, async-await), Swift 5.10 / iOS 17 compatibility notes, and Swift 6.2+
  (Xcode 26+) approachable-concurrency defaults (async stays on the caller,
  `@concurrent` opt-in offload, isolated conformances, MainActor default
  inference). Optionals discipline, value-vs-reference, error handling. The
  foundation the rest of the suite requires.
- **`modules/swiftui/`** — MVVM + Coordinator, Observation framework
  (`@Observable` / `@Bindable`), `NavigationStack` + type-safe routing,
  state-ownership rules, Combine + UIKit interop.
- **`modules/ios-platform/`** — iOS SDK for a health/PHI app: Core Data at-rest
  encryption (SQLCipher / File Protection), CryptoKit + Keychain, an actor-based
  offline local store, Vision OCR (handwriting limits + manual fallback),
  AVFoundation, LocalAuthentication, UserNotifications, HealthKit read-only,
  privacy-manifest / no-iCloud compliance.
- **`modules/swift-testing/`** — XCTest + Swift Testing
  (`@Test` / `#expect` / `#require` / parameterized), XCUITest,
  swift-snapshot-testing, a 3-layer unit/integration/UI taxonomy, and
  protocol-based DI for host-testable (`swift test`) file/Keychain/network code.
- **`modules/xcode-tooling/`** — post-edit SwiftLint hook (async, self-skip) +
  pre-commit xcodebuild/SPM build+test gate (build uses a device-name-free
  generic destination; tests auto-fall back to an available simulator; both
  self-skip when the toolchain is absent), scheme/signing notes, and an
  `ios-icon-gen` skill (SF Symbols / Iconify → asset-catalog imageset).
- **`agents/swift-build-resolver.md`** — surgical Swift / Xcode / SPM
  build-error resolver: error→cause→fix table, generic-destination retry,
  3-attempt stop conditions, hand-off to `code-reviewer`. (17th root agent.)
- **Swift-gated reviewer coverage** — `code-reviewer` (force-unwrap / Sendable /
  concurrency / retain-cycle traps), `security-reviewer` (iOS Keychain /
  at-rest-encryption / PHI-privacy fix map), `database-reviewer` +
  `migration-reviewer` (Core Data threading / encryption / model migration),
  `tdd-guide` (iOS test layout + run commands).
- **`ios-app` install profile** + four userConfig knobs (`swiftlint_bin`,
  `xcode_scheme`, `xcode_destination`, `swift_build_skip_tests`).

### Changed

- `xcode_destination` defaults to empty: the pre-commit test step then
  auto-picks the first available iOS simulator and the build step always uses a
  device-name-free generic destination, so a stale named-simulator default
  (e.g. the `iPhone 16` that Xcode 26 no longer ships) can never break the gate.

## 0.6.2 — 2026-05-29 — Fix: pre-edit-guard .env template false positive

Bugfix release.

- **`pre-edit-guard` no longer blocks version-controlled `.env` templates.**
  The sensitive-path regex `(\.env(\..*)?$|\.git/)` matched `.env.example`,
  `.env.sample`, `.env.dist`, and `.env.template` — committed, secret-free
  templates that projects legitimately edit. These suffixes are now carved
  out via an explicit allow-list (POSIX ERE has no negative lookahead, so the
  exception is a separate match rather than baked into the block regex).
  Real secret files (`.env`, `.env.local`, `.env.production`, …), `.git/`
  internals, and lock files remain blocked.

## 0.6.0 — 2026-05-28 — Phase 2: learning DB + knowledge graduation + Smart Router + codex opt-in

Feature release. Lands all of Phase 2 from the vexjoy-agent comparison
plan, all opt-in and (for the hooks) default OFF — existing projects see
zero behaviour change until they turn a knob on:

1. **Learning DB (2.1)** — a dependency-light append-only store of
   operational signals (reviewer pass, subagent failure, abnormal stop),
   surfaced at SessionStart as a `[learned-context]` block.
2. **Knowledge graduation (2.2)** — ported and generalised from
   zdpos_dev's mature local hook (which turned out to be the real
   reference the plan's "dhpk 通用化 graduation-candidates.md" intent
   pointed at). Scans the transcript for cited auto-memory entries and
   proposes stable ones for promotion to a rule/skill.
3. **Smart Router `/dhpk:do` (2.3)** — one natural-language entry point
   that resolves a free-text request to the right workflow via a
   deterministic route-table fast path, falling back to LLM
   classification on a miss. Adds an entry point; never replaces the
   underlying commands.
4. **Codex made opt-in + `adaptive-dev-workflow` ported (2.4)** — dev
   workflows now run **codex-free by default**; `--codex` opts in. The
   isolation invariant: a default-free skill carries no `mcp__codex__*`
   in `allowed-tools`, so it cannot reach Codex unless it delegates to a
   dedicated `codex-*` command. zdpos_dev's `adaptive-dev-workflow`
   classifier was upstreamed, de-identified into a framework-agnostic
   skill (project override via `@rules/dev-workflow-project.md`), and
   `/dhpk:do` now routes substantial bug/feature tasks through it.

### Added

- **`skills/adaptive-dev-workflow/`** — generic pre-implementation
  classifier (Feature Delivery / Bug Investigation / Lightweight
  Maintenance) with planning-agent dispatch + gate checklist, ported and
  de-identified from zdpos_dev. Project-specific prefills/shortcuts load
  from the consuming project's `@rules/dev-workflow-project.md`. Codex-aware
  (default codex-free; `--codex` delegates to `codex-*` commands).
- **`commands/create-dev.md`** (`/dhpk:create-dev`) — explicit entry point
  to `adaptive-dev-workflow`. Resolves the v0.4.0 "Deferred" item.
- **`scripts/hooks/_lib/learning-db.sh`** — sourced library for the
  operational-signal store. Append-only `.claude/artifacts/learning.jsonl`
  (`{ts, epoch, kind, sig, detail, weight}` per line). Confidence is
  derived at read time per signature:
  `clamp(0,1, 0.5 + Σweight − 0.05·floor(days_idle/30))` — success
  events default +0.05, failure −0.1, with recency decay so stale
  signatures sink. Functions: `ldb_enabled`, `ldb_record`,
  `ldb_aggregate` (TSV: conf%/obs/days/kind/sig), `ldb_top`,
  `ldb_graduation_candidates` (default ≥90% conf AND ≥10 obs).
  jq-first with a python3 write fallback; degrades to a silent no-op
  when neither is present. Self-rotates past `DHPK_LEARNING_CAP_BYTES`
  (default 50MB) into `learning-archive/`.
- **`scripts/hooks/stop-graduation-scan.sh`** — Stop hook (advisory,
  python3). Scans the session transcript for cited auto-memory entries
  (`~/.claude/projects/<slug>/memory/<entry>.md`), maintains cross-session
  counts + confidence in `.claude/artifacts/memory-usage-counts.json`
  (Phase A count ≥3; Phase B confidence start 0.5, +0.1 clean / −0.2 trap
  re-occurrence), and regenerates `.claude/artifacts/graduation-candidates.md`.
  A time-span gate (≥24h, ≥3 distinct dates) blocks same-day false
  positives; missing source files decay then tombstone (orphan handling).
  In OpsX projects, high-confidence entries auto-draft a change skeleton
  (guarded — skipped in non-OpsX projects). Generalised from zdpos: adds a
  `CLAUDE_HOOK_MEMORY_DIR` test override and bootstraps the report from the
  shipped template on first run.
- **`templates/graduation-candidates.md`** — report template the
  graduation hook copies into a consumer's `.claude/artifacts/` on first
  enabled run (a plugin can't assume the user pre-scaffolded it).
- **`scripts/lib/pre-route.sh`** — canonical deterministic matcher: maps
  a free-text request to a `route-table.json` workflow, printing
  `MATCH<TAB>skill<TAB>label` / `NO_MATCH` / `NO_QUERY`. Reads the query
  from args or stdin; `DHPK_ROUTE_TABLE` override for tests; degrades to
  `NO_MATCH` without python3 / table. Always exits 0.
- **`commands/do.md`** — `/dhpk:do <task>` Smart Router. Runs pre-route
  first; on `MATCH` invokes the routed skill directly (no re-classify),
  on `NO_MATCH` classifies and picks the best-fit command, on `NO_QUERY`
  asks. Optional ENHANCE step folds in any `[learned-context]` block.
- **`.claude-plugin/plugin.json`** — new `learning_db_enabled` and
  `graduation_scan_enabled` userConfig (both boolean, default false).

### Changed

- **`/dhpk:do` is codex-free by default**, `--codex` opt-in. `do`'s
  bug/feature route-table rules now target `dhpk:adaptive-dev-workflow`;
  security defaults to `dhpk:security-review` (codex-free), `--codex` →
  `dhpk:codex-security`.
- **`skills/{bug-fix,feature-dev,security-review}`** gained the codex-free
  default + isolation guard; `mcp__codex__*` removed from their
  `allowed-tools`. `security-review` is now codex-free only (the Codex audit
  lives in the `/codex-security` command, which no longer `@`-includes the
  skill).
- **`scripts/hooks/clear-sentinel.sh`** — records a `success`
  (`review:<sentinel>`) event each time a reviewer clears its sentinel.
  Now sources `load-project-config.sh` so enablement honours project
  settings even when invoked as a plain Bash command.
- **`scripts/hooks/subagent-stop-verify.sh`** — records `failure`
  (`agent:<name>` on non-zero exit, `sentinel-uncleared:<name>` on a
  success-but-uncleared sentinel) alongside the existing log line.
- **`scripts/hooks/stop-failure-log.sh`** — records a `failure`
  (`abnormal-stop`) event when a session stops with pending sentinels.
- **`scripts/hooks/session-start.sh`** — when the learning DB is enabled,
  prints a `[learned-context]` block with the top 5 signatures (≥2 obs),
  capped well under 500 tokens.
- **`scripts/hooks/userpromptsubmit-skill-hint.sh`** — refactored to
  delegate matching to the new `pre-route.sh` instead of its own embedded
  regex loop, so the route table has a single matcher. Gating
  (profile / slash-prefix / length / opt-out) and stderr formatting
  unchanged; behaviour identical (section 1 tests still green).
- **`hooks/hooks.json`** — registers `stop-graduation-scan.sh` in the Stop
  chain (after `stop-review-reminder`, before the async sentinel reaper).
- **`scripts/validate/validate-harness.sh`** — section 7 whitelist emptied
  now that `commands/do.md` exists (all 21 route-table targets resolve).

### Verified

- `scripts/validate/test-hooks.sh` extended to 49 checks: section 8
  covers the learning DB (lib, all three producers, default-off gate,
  SessionStart on/off); section 9 covers graduation (count accrual +
  confidence rise → rule candidate + template bootstrap, the existence
  gate, and the default-off gate, all via `CLAUDE_HOOK_TEST_MODE` +
  `CLAUDE_HOOK_MEMORY_DIR` isolation); section 10 covers pre-route
  (EN/CJK matches, the codex-security typo-fix, NO_MATCH, NO_QUERY,
  stdin path). `bash -n` clean on every changed script;
  `validate-harness.sh` and both JSON manifests parse green.

## 0.5.0 — 2026-05-28 — Lifecycle hook coverage + anti-rationalization gates + skill-hint router seed

Feature release. Closes three lifecycle gaps identified in the
vexjoy-agent comparison audit
(`~/.claude/plans/dhpk-plugin-1-functional-swan.md`): (1) the only
lifecycle events dhpk wired pre-0.5 were `PreToolUse / PostToolUse /
SessionStart / Stop` — `PreCompact / PostCompact / SubagentStop /
StopFailure / UserPromptSubmit` were all unwired, so session compaction
silently dropped sentinel state, subagent failures left no log trail,
and incoming user prompts never got workflow hints; (2) the
anti-rationalization rule file (added in 0.4.0) was advisory-only —
nothing hooked into bash to enforce "don't bypass the reviewer chain"
or "don't commit to main by accident"; (3) the 70 commands form a flat
catalog with no discovery surface for users who type natural language.
This release adds five new hook entrypoints, two new gate hooks, and a
seed route-table that the planned `/dhpk:do` Smart Router (Phase 2)
will reuse. Everything is opt-in via `userConfig`; default profile
behavior on existing projects is unchanged except for the
UserPromptSubmit hint (which prints a one-line stderr suggestion).

### Added

- **`scripts/hooks/subagent-stop-verify.sh`** — SubagentStop hook
  (advisory). When a reviewer subagent finishes, cross-checks the
  corresponding sentinel: warns when the sentinel is uncleared
  (likely missed `clear-sentinel.sh` call) and logs non-zero exit
  status to `.claude/artifacts/agent-failures.log`. Ported from
  zdpos_dev's local hook; de-identified (no `dhpk:` agent prefix
  assumption — looks up `SENTINEL_AGENTS` from `_lib/payload.sh`).
  Profile-aware (minimal suppresses stderr but still logs).
- **`scripts/hooks/stop-failure-log.sh`** — StopFailure hook
  (advisory). Records active sentinels and optional reason from
  the payload into `.claude/artifacts/stop-failures.log` so the
  next SessionStart (or a human) can see what was pending when the
  previous session abnormally terminated. Ported from zdpos_dev.
- **`scripts/hooks/precompact-archive.sh`** — PreCompact hook.
  Snapshots every active sentinel's content into
  `.claude/artifacts/checkpoints/precompact-<session_id>.json`
  before Claude Code compresses the conversation. Maintains a
  `latest.json` symlink for fast lookup. python3 path JSON-encodes
  sentinel bodies (preserves embedded newlines / quotes from
  `post-edit-remind`'s file lists); falls back to an empty-sentinels
  envelope when python3 is missing rather than failing.
- **`scripts/hooks/postcompact-restore.sh`** — PostCompact hook.
  After compaction, reads the latest checkpoint and restores any
  sentinel that is currently missing. Never overwrites an existing
  sentinel (post-compact user/assistant may have already updated
  it). Supports python3 (base64-aware) and jq fallback paths.
- **`scripts/hooks/userpromptsubmit-skill-hint.sh`** — UserPromptSubmit
  hook (advisory). Matches the incoming prompt against
  `scripts/lib/route-table.json` (21 patterns: 15 English, 6
  Traditional Chinese) and prints one stderr line suggesting the
  relevant dhpk command (e.g. "this prompt looks like a bug fix
  workflow task — consider running /dhpk:bug-fix"). First match
  wins. Skipped when:
  - profile is `minimal`
  - prompt starts with `/` (user already invoked an explicit command)
  - prompt is shorter than 8 chars (noise floor)
  - `DHPK_DISABLE_SKILL_HINT=1` env (one-shot)
  - `userConfig.skill_hint_enabled=false` (persistent)
- **`scripts/hooks/pretool-sentinel-gate.sh`** — PreToolUse Bash hook
  (default warn). Companion to `pre-bash-guard.sh`. While
  `pre-bash-guard` hard-blocks `git push` when sentinel-listed paths
  are still uncommitted, this hook warns (or optionally blocks) on
  `git commit / merge / rebase / cherry-pick` while reviewer
  sentinels exist. The asymmetry is intentional: commit is local
  and may legitimately precede review; push is team-visible and
  warrants the hard block. Mode controlled by
  `DHPK_SENTINEL_COMMIT_GATE` env (one-shot) or
  `userConfig.sentinel_commit_gate` (persistent): `warn` (default) |
  `block` | `off`.
- **`scripts/hooks/pretool-branch-safety.sh`** — PreToolUse Bash hook
  (default warn). Warns (or optionally blocks) on history-mutating
  git verbs (`commit / merge / rebase / cherry-pick / reset / push`)
  when the current branch matches the protected list. Branch list
  configurable via `userConfig.protected_branches` (default: `main`,
  `master`, `develop`, `release/*`, `hotfix/*`; glob syntax via bash
  case-match). Mode via `DHPK_BRANCH_SAFETY` or
  `userConfig.branch_safety`: `warn` (default) | `block` | `off`.
- **`scripts/lib/route-table.json`** — SSOT for prompt → workflow
  routing. Used today by `userpromptsubmit-skill-hint.sh` (advisory
  hint); reserved for Phase 2's `/dhpk:do` Smart Router (planned
  CLASSIFY → ROUTE → ENHANCE → EXECUTE → LEARN flow). 21 patterns
  covering bug-fix, feature-dev, code-review, security-review,
  code-explore, project-audit, deploy-list, simplify / refactor,
  tech-spec, smart-commit, create-pr, feasibility-study,
  risk-assess, precommit, verify — first match wins, ordered
  specific → general.

### Changed

- **`hooks/hooks.json`** — registers five new lifecycle event slots
  (`PreCompact`, `PostCompact`, `SubagentStop`, `StopFailure`,
  `UserPromptSubmit`) and adds two new PreToolUse Bash hook entries
  (`pretool-sentinel-gate.sh`, `pretool-branch-safety.sh`) alongside
  the existing `pre-bash-dispatch.sh`. Order matters: dispatch runs
  first so module-specific bash guards (e.g. JS pre-commit) gate
  before the soft sentinel/branch reminders.
- **`.claude-plugin/plugin.json`** — adds four new `userConfig`
  knobs (`sentinel_commit_gate`, `branch_safety`,
  `protected_branches`, `skill_hint_enabled`). All defaults chosen
  to be warn-only / opt-out for backward compatibility: existing
  projects gain stderr reminders but no new hard blocks. Version
  bumped 0.4.0 → 0.5.0.
- **`scripts/validate/test-hooks.sh`** — automated smoke-test
  harness for all seven new hooks. Each case runs the real hook
  against an isolated `mktemp -d` git repo (path-aligned via
  `git rev-parse` so symlinked `/tmp` cannot cause false
  negatives), asserting stderr/exit-code/artifact behaviour
  including the warn/block/off mode matrix and the no-overwrite
  restore path. 28 checks; exit 1 on any failure.
- **`scripts/validate/validate-harness.sh`** — new section 7
  "Route table SSOT": every `route-table.json` rule's
  `skill: dhpk:<name>` must map to an existing `commands/<name>.md`.
  Whitelists `do` (Phase 2 Smart Router, not yet built); skips
  gracefully in consumer projects where the route table is absent.

### Verified

- `bash -n` clean on all seven new shell scripts.
- `python3 -m json.tool` passes for `hooks/hooks.json`,
  `.claude-plugin/plugin.json`, and `scripts/lib/route-table.json`.
- All 21 `route-table.json` patterns compile under `re.IGNORECASE`,
  and all skill targets resolve to real commands (one stale
  `dhpk:security-review` → `dhpk:codex-security` typo fixed; now
  enforced by `validate-harness.sh` section 7).
- Hook end-to-end smoke tests now automated in
  `scripts/validate/test-hooks.sh` (28 checks, all green):
  - `precompact-archive` / `postcompact-restore`: round-trips a
    sentinel through a checkpoint; verifies the no-overwrite path
    leaves a live-edited sentinel untouched.
  - `subagent-stop-verify`: non-reviewer subagent → silent exit 0
    with no log growth; failed/uncleared reviewer → log entry.
  - `stop-failure-log`: writes `active_sentinels=` (and `none`
    when empty) + reason from payload.
  - `userpromptsubmit-skill-hint`: matches English + Traditional
    Chinese bug prompts; skips `/` prefix, short prompts, and the
    `DHPK_DISABLE_SKILL_HINT=1` opt-out.
  - `pretool-sentinel-gate`: silent when no sentinel / non-git;
    warns on `git commit` when sentinel present; exit 2 under
    `DHPK_SENTINEL_COMMIT_GATE=block`; silent under `off`.
  - `pretool-branch-safety`: warns on protected branch; silent on
    feature branch; exit 2 under `block`; silent under `off`.

### Non-changes

- Sentinel chain SSOT (`scripts/hooks/_lib/payload.sh`) unchanged.
- `post-edit-remind.sh`, `stop-review-reminder.sh`,
  `reap-stale-sentinels.sh`, and `clear-sentinel.sh` unchanged.
- No existing agent / skill / command body renamed or removed.
- Library-author module's `.pending-polyfill-review` slot
  unchanged; new gates honour it transparently via `SENTINEL_NAMES`.

### Deferred to Phase 2

- `/dhpk:do` Smart Router command + `pre-route.sh` fast-path are
  designed but not implemented this release. `route-table.json`
  ships now so Phase 2 can reuse it without a schema migration.
- Learning DB (`.claude/artifacts/learning.jsonl`) and
  cross-session graduation flow — `stop-failure-log.sh` already
  writes the failure log Phase 2 will consume.
- Confidence-weighted instinct auto-graduation.

### Upgrade notes

- Existing projects: on next session, three new stderr lines may
  appear depending on workflow:
  - "[skill-hint] this prompt looks like ..." for English /
    Traditional Chinese prompts matching the route table. Silence
    via `DHPK_DISABLE_SKILL_HINT=1` or set
    `userConfig.skill_hint_enabled=false` in
    `.claude/settings.local.json`.
  - "⚠ REMINDER: commit attempted while reviewer chain is
    pending..." when sentinels exist and `git commit` is called.
    Silence via `DHPK_SENTINEL_COMMIT_GATE=off` or
    `userConfig.sentinel_commit_gate="off"`.
  - "⚠ REMINDER: commit on protected branch 'main'..." when
    committing to a protected branch. Silence via
    `DHPK_BRANCH_SAFETY=off` or `userConfig.branch_safety="off"`,
    or narrow the list via `userConfig.protected_branches`.
- No existing behaviour changes for `pre-bash-guard.sh` (rm -rf,
  curl|sh, chmod 777, git push w/ active sentinels).
- The new `.claude/artifacts/{agent-failures,stop-failures}.log`
  and `.claude/artifacts/checkpoints/` paths are auto-created by
  the hooks; add to `.gitignore` if not already covered by the
  existing `.claude/artifacts/**` exclusion.

## 0.4.0 — 2026-05-27 — Absorb zdpos harness improvements + introduce rules/ resource layer

Feature release. Pulls in improvements from the zdpos_dev project after a
133-pair Phase A diff (15 agents + 65 commands + 53 skills) revealed:
(1) dhpk's existing role agents and codex commands already dominate the
overlap — most zdpos copies were stale forks of older dhpk releases plus
hardcoded project name / container path; (2) a small set of skills /
commands / agents exist only in zdpos that are framework-generic enough to
de-identify and ship upstream; (3) zdpos has been maintaining three
governance rules (execution-policy, tool-routing, anti-rationalization) as
plain markdown — dhpk did not have a `rules/` layer at all.

### Added

- **`agents/migration-reviewer.md`** — multi-tenant DB migration safety
  reviewer (up/down symmetry, idempotency, FK / index naming collision
  across multi-tenant deploy footprints, large-ALTER strategy on
  high-volume tables). Companion to (not replacement for)
  `database-reviewer`. Originally a zdpos-specific reviewer for Yii 1.1
  migrations; de-identified to drop the "22 merchant" wording and the
  hardcoded `pos_mysql` / `pos_php` container names. Registered in
  `plugin.json` `agents[]`. Triggered by a project that wires
  `.pending-migration-review` sentinel in its post-edit hook (zdpos
  ships this; other projects can adopt the same sentinel name).
- **`commands/de-ai-flavor.md`** — command shell that invokes the
  existing `de-ai-flavor` skill. Skill itself already shipped in
  v0.3.x; only the slash command was missing.
- **`commands/deploy-list.md`** — command shell for the existing
  `deploy-list` skill. Adds the `/deploy-list` slash command surface
  to dhpk; skill body already supports the generic preset matrix
  (php-yii-zdpos / php-yii / laravel / node / python / generic).
- **`commands/goal-ex.md`** + **`skills/goal-ex/`** — extended `/goal`
  meta-workflow that runs ≤3 parallel Explore subagents to inventory a
  project and propose `.claude/{skills,agents,rules}` + per-layer
  CLAUDE.md additions. Skill plus command; first true zdpos-only
  contribution that dhpk did not previously stub.
- **`commands/ui-ux-verify.md`** — command shell that delegates to the
  existing `ui-ux-verifier` agent (no `-zdpos_dev` suffix; URL regex
  parameterised as `<app-host>` instead of the original `posdev.test`).
  Default mode lists currently-changed OpenSpec specs and prompts for
  one to verify; URL mode bypasses the spec lookup. Requires the
  external OpenSpec plugin for the Default Mode flow (URL Mode works
  standalone).
- **`modules/yii-1.1/commands/yii1-security-audit.md`** — per-module
  command (loaded only when `yii-1.1` is in `userConfig.modules`).
  Slash command for the existing `yii1-security-audit` skill in the
  same module; routes through the 8-item audit checklist
  (AUTH / CSRF / XSS / SQL / CFG / LOGIC / FILE) and emits a
  type-coded report. Module manifest updated:
  `provides.commands: [yii1-security-audit]`.
- **`rules/`** — new resource layer. Three plain-markdown files,
  cross-referenced by existing skills (`dhpk-execution-policy`,
  `tool-routing`) and consumable from downstream `CLAUDE.md` via the
  `${CLAUDE_PLUGIN_ROOT}/rules/<file>.md` path. **Not** registered in
  `plugin.json` — the Claude Code plugin manifest schema has no
  `rules` key, by design. Downstream projects opt in by referencing
  them; nothing auto-loads.
  - `rules/execution-policy.md` — task-mode taxonomy
    (small change / small bug / medium change / unknown-cause bug /
    new feature / architecture change), sentinel chain rule when
    multiple `.pending-*` files coexist, AI-judgment back-stop for
    triggers that hooks cannot match by path alone.
  - `rules/tool-routing.md` — decision tree for code-search tools
    (cx / gitnexus / claude-mem / Read / Grep), tie-breakers, sub-agent
    prompt boilerplate guidance.
  - `rules/anti-rationalization.md` — 5 common self-justification
    patterns when about to skip a reviewer / TDD / sentinel step, plus
    counter-arguments. On-demand load (not always-on).

### Refactored

- **`modules/yii-1.1/references/patterns.md`** — appended a "Refactor
  cleanup checklist (Yii 1.1)" section absorbing six Yii-1.1-specific
  trap knowledge items from zdpos's local `refactor-cleaner` agent
  prose (stale `relations()`, disabled `before/afterSave` hooks,
  obsolete module aliases in `protected/config/main.php`, base-
  controller-registered Behaviors that descendants override, orphan
  view partials with dead `CHtml::scriptFile()` calls, and the
  Yii-alias-autoload reason rename MUST go through `gitnexus_rename`).
  Original zdpos agent body had these mixed into the role description;
  dhpk splits them into the framework module's reference notes so the
  language-agnostic `refactor-cleaner` agent itself stays small. The
  agent body already cross-links to the module overlays, so no agent
  edit is needed.
- **`skills/execution-checklist/SKILL.md`** — absorbed three cross-
  cutting patterns from zdpos's local skill: (a) a fourth Per-reply
  mandatory box, **Edit-before-Read enforced**, with the matching
  error message keywords listed; (b) a new sub-section, **Mass refactor
  preference order** (`sed` / formatter > `Edit replace_all` > N-deep
  multi-file Edit) — historically the highest-leverage anti-pattern
  in cross-file mechanical replacements; (c) two new Conditional table
  rows — bare `glob` expansion in shells without `nullglob` (a sentinel-
  check trap in zsh / dash / BusyBox), and the `clear-sentinel.sh` path
  SSOT (`${CLAUDE_PLUGIN_ROOT}/scripts/hooks/clear-sentinel.sh`, NOT
  `${CLAUDE_PROJECT_DIR}/.claude/scripts/...`). Specific high-volume
  table names (e.g. `records`, `orders`, `stock`) deliberately kept
  out — those belong in each consuming project's own rules, not in
  dhpk's generic skill.

### Verified

- `plugin.json` validates against the Claude Code v2.1.150 plugin
  manifest schema after the agents[] addition and per-module command
  registration via `module.yaml.provides.commands`.
- `modules/yii-1.1/module.yaml` matches the existing `modules/js/`
  shape (which already ships a per-module command,
  `ts-check-status`).
- New `rules/` layer is purely additive — no existing skill / agent
  body relies on it for hard dependency; cross-refs are advisory.

### Deferred

- **`commands/create-dev.md` not ported** — zdpos's `/create-dev` is
  the routing command that triggers `adaptive-dev-workflow` skill
  before implementation. The skill carries deep references to
  zdpos-suffixed agents (`tdd-guide-zdpos_dev`, `architect-zdpos_dev`,
  etc.) and a project-specific `references/projects-zdpos.md` knowledge
  file, plus four `.py` orchestration scripts. Porting requires a
  proper skill de-identification pass — not a fast win for v0.4.0.
  Tracked for a future release.

### Non-changes

- Hook architecture untouched. dhpk's 5-slot `userConfig.review_agents`
  remains unchanged this release. Adding a 6th slot to formally
  support migration-style reviewers is tracked for v0.5.x.
- No existing skill / agent / command body was renamed or removed.
- No userConfig defaults changed.

## 0.3.2 — 2026-05-26 — Validate release workflow stdin pipe

Purely a CI-infrastructure release. v0.3.1 tag-push failed at the GitHub
Release step because the workflow inlined CHANGELOG body directly into a
gh release create --notes argument; the runner shell then tried to expand
backticks and dollar-paren in the body as command substitutions, emitting
a flood of command-not-found errors. The release page for v0.3.1 was
manually patched in afterwards. The workflow fix was committed to main as
4689a3f but has not yet been exercised by an actual tag push. This
release exists solely to drive that exercise on a real CI run.

### Fixed

- .github/workflows/release.yml now passes the extracted notes through
  an env: variable and streams them via printf piped into
  gh release create --notes-file -, so CHANGELOG bodies that contain
  backticks or dollar-paren can no longer be interpreted by the runner
  shell. Future releases whose CHANGELOG entry uses code spans are now
  safe to tag-push without manual recovery.

### Verified

- If you can read this release body on the GitHub Releases page with
  the markdown intact, the fix landed: this body itself is deliberately
  written WITHOUT backticks or dollar-paren so that a defective workflow
  would still succeed to publish the page, while the v0.3.1 body further
  down in CHANGELOG.md (which is full of code spans) exercises the
  awk-extract step on shell-hostile content during local pre-verify.

### Non-changes

- No agent, skill, command, module, hook, or manifest change beyond the
  version bump in .claude-plugin/plugin.json and the pinned-version
  example in README.md. Users on v0.3.1 have no functional reason to
  upgrade; this is a release-pipeline confidence checkpoint.

## 0.3.1 — 2026-05-26 — Fix plugin.json agents schema regression + SKILL.md frontmatter

v0.3.0 shipped two latent manifest bugs that turned out to be installation
blockers in the wild. A consumer (`hmj1026/devkit`) tried to install the
new `library-author` module and got back:

```
Plugin dhpk has an invalid manifest file at
~/.claude/plugins/cache/dhpk/dhpk/8cb34b318356/.claude-plugin/plugin.json.
Validation errors: agents: Invalid input
```

The cache had **already fetched** the v0.3.0 commit successfully — the
manifest validator rejected it post-fetch, so no part of the plugin
loaded. The promised library-author module wasn't merely missing; the
entire dhpk plugin was unreachable.

### Fixed

- **`.claude-plugin/plugin.json` — `agents` field schema**: v0.3.0 used
  directory paths (`["./agents/", "./modules/library-author/agents/"]`),
  but the Claude Code v2.1.150 plugin manifest schema requires individual
  `.md` file paths (per
  [plugins-reference](https://code.claude.com/docs/en/plugins-reference.md),
  line 384 / 567). Switched to enumerating each agent `.md`:
  15 root agents + 1 module agent (`polyfill-reviewer.md`).
  `commands` schema was looser and tolerated `["./commands/"]`, so it
  stays unchanged this release — only the failing field was touched.
- **`skills/polyfill-version-matrix-audit/SKILL.md` frontmatter**: the
  `description` value contained `Symptoms that trigger this skill:` —
  a mid-line `:` + space + text, which YAML parses as a mapping value
  inside the already-implicit description mapping. Result: YAML parser
  emitted `Unexpected token` and Claude Code **silently loaded the skill
  with empty metadata** (no `name`, no `description`, no matchers). The
  skill was effectively inert for matching. Rewrote `description` as a
  folded block scalar (`>-`) and replaced the inner `:` with ` — ` to
  remove the parse ambiguity. Wording preserved so claude-mem corpora and
  skill matchers still hit the same keywords.
- **`.claude-plugin/marketplace.json` description**: still listed
  `(php-5.6, yii-1.1, phpunit-5.7)` — three of the seventeen modules
  dhpk ships today. Synced to the v0.3.x surface (PHP 5.6/7.4/8.x,
  Yii 1.1, PHPUnit 5.7/9/10/11, Laravel 6–11, JS, library-author) and
  added the 6-slot reviewer note.
- **`.claude-plugin/plugin.json` `description`**: same drift — updated.
- **`README.md`** — synced the top-line summary, agents/modules count
  table, `userConfig.modules` ships list, Modules section bodies, and
  repository-layout tree to actually describe what v0.3.x contains.
  Bumped the pinned-version example from `v0.2.1` to `v0.3.1`. Added a
  modern-Laravel-library install example alongside the legacy PHP/Yii
  example.

### Verified

- `claude plugin validate /home/paul/projects/dhpk/.claude-plugin/plugin.json`
  → `✔ Validation passed` (no `agents: Invalid input`, no SKILL frontmatter
  error in the bundled skill scan).
- `claude plugin validate /home/paul/projects/dhpk/` (full plugin +
  marketplace) → both pass.
- Downstream cache invalidation round-trip on `hmj1026/devkit`:
  - `rm -rf ~/.claude/plugins/cache/dhpk/`
  - new Claude Code session
  - no "Invalid manifest" error
  - `~/.claude/plugins/cache/dhpk/dhpk/0.3.1/` materialises
  - `/agents` lists `dhpk:polyfill-reviewer`
  - editing a `.php` file containing `version_compare` writes
    `.pending-polyfill-review` and the next prompt fires the reviewer.

### Upgrade notes

- Anyone who tried to install v0.3.0 and saw the "invalid manifest"
  error: clear `~/.claude/plugins/cache/dhpk/` once, then reinstall;
  v0.3.1 onwards is the first **actually-installable** release in the
  0.3.x line.
- v0.3.0 git tag and GitHub Release remain in place (no force-push) to
  avoid breaking downstream caches that did manage to extract it before
  validation. They should be treated as superseded by 0.3.1.

## 0.3.0 — 2026-05-25 — Ship library-author module (sixth-color polyfill reviewer)

Three previous commits landed the `library-author` module on `main` —
agent body, module skills, sentinel hook, references — but `plugin.json`
was never updated to register the new surface. Result: a sibling project
(`hmj1026/devkit`, multi-major PHP polyfill library) explicitly enabled
`library-author` in its `.claude/settings.local.json`, expected the
sixth-color reviewer to fire on guard edits, and got nothing. Symptom
was silent: `reload-plugins` reported the same skill/agent counts as
0.2.4 because Claude Code never saw the module declarations. This
release is the manifest catch-up plus a slash-command alias for the
matrix-cell onboarding skill.

### Added

- `modules/library-author/` — first shipped via `plugin.json` declarations.
  - `agents/polyfill-reviewer.md` — sentinel-driven reviewer fired by
    `.pending-polyfill-review`; sixth color filling the gap left by
    code/db/sec/frontend/doc reviewers, which don't reason about
    version-guard trees. Companion to (not replacement for) the
    manual-invoke `polyfill-version-matrix-audit` skill and the
    diff-scope `version-matrix-impact-reviewer` agent.
  - `skills/matrix-cell-onboard/` — checklist + procedure for adding a
    new PHP/Laravel/PHPUnit/Monolog cell to a multi-major library's CI
    matrix. Cross-checks composer constraints, workflow rows, Testbench
    mapping; triggers polyfill-coverage check for the new cell's
    versions.
  - `skills/openspec-artifact-guard/` — `specs` vs `spec-delta` naming
    enforcement and tasks.md ↔ git log drift detection for OpenSpec
    workflows.
  - `skills/library-dual-testsuite-map/` — Core vs Laravel (or
    analogous) testsuite boundary helper.
  - `hooks/post-edit-polyfill-sentinel.sh` — PostToolUse Edit/Write/
    MultiEdit hook; writes `.pending-polyfill-review` when an edited
    `.php` file body matches `guard_patterns`. Fanned out by the core
    `scripts/hooks/post-edit-dispatch.sh` when `library-author` is in
    `DHPK_ACTIVE_MODULES`.
  - `references/polyfill-patterns.md` — severity rubric + catalogued
    guard shapes (`critical`/`high`/`medium`/`low`).
  - `references/openspec-naming-gotchas.md` — `specs` vs `spec-delta`
    artifact gotcha catalogued.
  - `module.yaml` — `library_author.guard_patterns` (default extended
    regex) and `library_author.skip_paths` (path prefixes to exclude).
    Both override-able per project.
- `commands/matrix-cell-onboard.md` — root-level slash alias so
  `/dhpk:matrix-cell-onboard` resolves; thin wrapper that invokes the
  module-scoped skill of the same name when `library-author` is active.

### Fixed (manifest)

- `.claude-plugin/plugin.json` — three latent declaration gaps closed.
  Before this release the module bodies existed in `main` but Claude
  Code never loaded them:
  - `skills[]` did not list `./modules/library-author/skills/` —
    `matrix-cell-onboard` / `openspec-artifact-guard` /
    `library-dual-testsuite-map` were unreachable.
  - No `agents[]` declaration at all — root `./agents/` worked by
    auto-discovery, but module-scoped agents (`polyfill-reviewer`) did
    not. Explicit `agents: ["./agents/", "./modules/library-author/agents/"]`
    closes the gap and future-proofs additional module-scoped agents.
  - No `commands[]` declaration — added `["./commands/"]` for the same
    future-proofing reason.
- `userConfig.modules.description` — adds `library-author` to the ships
  list and documents the sixth-color sentinel wiring.

### Verified

- `claude plugin validate <repo> --strict` passes against schema.
- Cache invalidation round-trip: bumping `version` to `0.3.0` triggers
  Claude Code to re-extract a fresh snapshot into
  `~/.claude/plugins/cache/dhpk/dhpk/0.3.0/` on next session start;
  marketplace pulls latest `main` automatically.
- `polyfill-reviewer` agent visible in `/dhpk:claude-health` agent
  catalog when `library-author` module is enabled.
- `/dhpk:matrix-cell-onboard` resolves to the alias command body and
  delegates to the module skill.

### Upgrade notes

- Existing projects with `library-author` in
  `pluginConfigs.dhpk@dhpk.options.modules` (e.g. `hmj1026/devkit`)
  start receiving the sixth-color sentinel automatically on next
  session — no project-side change required.
- Projects that do NOT need polyfill review can leave `library-author`
  out of their modules list; the new declarations are additive and the
  module ships dormant otherwise.

## 0.2.4 — 2026-05-25 — Honour project-level pluginConfigs overrides

Claude Code injects `userConfig` into hooks via `CLAUDE_PLUGIN_OPTION_*`
env vars, but resolves only the **global** `~/.claude/settings.json`
`pluginConfigs` entry. A developer working on multiple projects with
different stacks (e.g. a Yii 1.1 monolith + a Laravel package library)
saw whichever stack their global config named — even when the project
explicitly declared its own modules in `.claude/settings.local.json`.
Symptom in the wild: `devkit` (a PHP 7.3–8.2 / Laravel 6–11 library)
loaded `php-5.6,yii-1.1,phpunit-5.7,js` because the global config
belonged to a sibling Yii project.

### Added

- `scripts/hooks/_lib/load-project-config.sh` — sourced by every dhpk
  hook entrypoint; reads the project `.claude/settings.local.json`
  (fallback `.claude/settings.json`) and overrides
  `CLAUDE_PLUGIN_OPTION_*` env vars from
  `pluginConfigs.dhpk@dhpk.options.*`. Keys absent from the project
  override are left at the global value (least-surprise: project
  overrides only what it states).

### Fixed

- `scripts/hooks/session-start.sh` — sources the loader before reading
  any plugin option, so module activation, hook profile, and docker
  container list all reflect the project's intent.
- `scripts/hooks/post-edit-dispatch.sh`, `scripts/hooks/pre-bash-dispatch.sh` —
  source the loader and re-derive `DHPK_ACTIVE_MODULES` from
  `CLAUDE_PLUGIN_OPTION_MODULES` when env did not propagate from
  session-start. Module-specific hooks (php-cs-fixer, ESLint, etc.) now
  fire in projects that override modules locally.
- `scripts/hooks/stop-review-reminder.sh` — loader sourced **before**
  `_lib/payload.sh` (which reads `CLAUDE_PLUGIN_OPTION_REVIEW_AGENTS`
  at source-time), so per-project `review_agents` overrides reach the
  sentinel reminders.
- `.claude-plugin/plugin.json` — `userConfig.modules.description`
  documents the new precedence rule: project overrides global.

### Precedence (new, documented)

```
project pluginConfigs > global pluginConfigs > userConfig defaults
```

## 0.2.3 — 2026-05-23 — Reduce harness friction in long sessions

A long-running session on a sibling project (`hmj1026/devkit`, Wave-0
closure + Wave-1 implementation, 7 commits) surfaced four high-frequency
friction points in the review-sentinel pipeline. Each was traced back to
a specific script or agent body; this release applies the four fixes
identified in the audit at
`devkit/.claude/artifacts/audits/harness-audit-2026-05-23.md`
(findings #3, #4, #5, #6).

### Fixed

- `scripts/hooks/post-edit-remind.sh` — sentinel append is now idempotent.
  Each `.pending-*` file is checked for the candidate path before write
  (`cut -d' ' -f3- | grep -Fxq`), so repeated edits to the same file no
  longer accumulate duplicate lines. Makes `stop-review-reminder`'s
  `wc -l` count truthful and reduces the work for reviewer agents that
  iterate the sentinel.
- `scripts/hooks/pre-bash-guard.sh` — `git push` block now intersects
  sentinel-listed paths with `git diff --name-only HEAD` (uncommitted)
  ∪ `git diff --name-only --cached` (staged). Stale sentinels from
  already-committed work no longer block pushes — once HEAD moves past
  the edited files, the intersection comes up empty and the push is
  allowed. Eliminates the "rm sentinel, push, rm sentinel, push" loop
  that dominated the devkit session.
- `scripts/hooks/reap-stale-sentinels.sh` — accepts `--threshold-minutes N`
  (default `1440` = 24h, unchanged for the Stop hook caller) and `--clear`
  (auto-rm stale files instead of warn-only). `pre-bash-guard.sh` now
  invokes it with `--threshold-minutes 60 --clear` before its push-block
  check, so a sentinel leaked by a crashed reviewer can't block pushes
  for more than 60 minutes.
- `agents/code-reviewer.md` — stack-aware syntax rules. The agent now
  detects the project's PHP floor from `composer.json` and applies the
  matching ruleset: PHP 5.6/7.0 floor keeps the no-return-types rule;
  PHP 7.1+ floor allows return types, `??`, etc. A new "LSP exceptions"
  block documents that subclass signatures forced by interfaces
  (`PHPUnit\Framework\TestCase::setUp(): void`, `ArrayAccess` tentative
  types, `HttpExceptionInterface` v6+) MUST match the parent — never
  flagged as style violations. Laravel-specific trap list added
  alongside the existing Yii 1.1 traps; both activate only when their
  framework is detected.

### Verified

- `bash scripts/hooks/post-edit-remind.sh` reproducer with two edits to
  the same path → sentinel now has 1 line (was 2 pre-fix).
- `pre-bash-guard.sh` push-block reproducer: commit a doc edit then
  attempt `git push` with sentinel still listing the now-committed file
  → push proceeds (was blocked pre-fix).
- `reap-stale-sentinels.sh --threshold-minutes 60 --clear` against a
  `touch -t 202605220000`-aged sentinel → file removed; subsequent
  `pre-bash-guard.sh` push attempt proceeds.
- `dhpk:code-reviewer` re-run against `tests/Ui/Trail/TrailTest.php`
  (PHPUnit 8+ with `setUp(): void`) → no false positive on the typed
  return declaration; the new LSP-exceptions section is honoured.

## 0.2.2 — 2026-05-22 — Align with current Claude Code plugin CLI

Two regressions surfaced when test-installing v0.2.1 against Claude Code
v2.1.148: the plugin failed to load because Claude now auto-discovers
`hooks/hooks.json` (so the explicit `manifest.hooks` ref produced a
"Duplicate hooks file" load error), and the documented `--plugin-option`
flag no longer exists — the install CLI takes `--config KEY=VALUE`.

### Fixed

- `.claude-plugin/plugin.json` — drop the `"hooks": "./hooks/hooks.json"`
  reference. Claude Code v2.1+ auto-loads the standard hooks path, so the
  explicit reference triggers `Hook load failed: Duplicate hooks file
  detected`. The hook wiring is unchanged on disk; only the redundant
  manifest entry was removed.
- README.md / README.zh-TW.md — replace every `--plugin-option KEY=VALUE`
  example with `--config KEY=VALUE` (the actual flag accepted by
  `claude plugin install`). Drops a Troubleshooting row that referenced
  the obsolete failure mode.
- `scripts/install.sh` — emit `--config` instead of `--plugin-option` in
  the resolved command (the shipped wizard had been emitting an unknown
  CLI flag since the rename).
- `commands/dhpk-setup.md` — point users at `/plugin configure dhpk@dhpk`
  for module changes (the current native in-session configurator) and the
  CLI uninstall+install pair when working from a terminal. The previous
  text referenced `claude plugin reinstall`, which is not a CLI command.
- `docs/docker-setup.md` — same fix in the "disable the check
  temporarily" recipe.
- `manifests/install-profiles.json` and `manifests/module-catalog.json` —
  CLI examples in description/notes strings now use `--config`.
- `docs/design/bootstrap-dhpk-plugin/specs/` — historical design spec
  scenarios use `--config` for consistency. Behavior unchanged; these
  files are archived design notes, not live specs.

### Verified

- `claude plugin marketplace add hmj1026/dhpk` + `claude plugin install
  dhpk@dhpk` on Claude Code v2.1.148 → `Status: ✔ enabled` (previously
  `✘ failed to load`).
- `claude plugin validate ~/projects/dhpk --strict` — passes.

## 0.2.1 — 2026-05-22 — Unbundle OpenSpec wrappers

OpenSpec is now treated as an external optional integration. Generic
OpenSpec wrapper skills/commands are removed from this package — install the
[OpenSpec plugin](https://github.com/Fission-AI/OpenSpec) separately to get
them upstream. dhpk's own value-add helper `opsx-apply-resume` (long-running
OpenSpec session context handoff) is retained and works once OpenSpec is
installed.

### Removed

- 10 skills under `skills/openspec-*/`: `openspec-apply-change`,
  `openspec-archive-change`, `openspec-bulk-archive-change`,
  `openspec-continue-change`, `openspec-explore`, `openspec-ff-change`,
  `openspec-new-change`, `openspec-onboard`, `openspec-sync-specs`,
  `openspec-verify-change`. The 10 matching symlinks under `codex/skills/`
  are removed in parallel.
- `commands/opsx/` — the 10 OpenSpec slash-command wrappers
  (`apply`, `archive`, `bulk-archive`, `continue`, `explore`, `ff`, `new`,
  `onboard`, `sync`, `verify`).
- `"openspec"` keyword from `.claude-plugin/plugin.json`.

### Retained (dhpk's own value-add)

- `skills/opsx-load-context/`, `skills/opsx-post-obs/` — helper skills used
  by `opsx-apply-resume`'s save/resume lifecycle. Still mirrored under
  `codex/skills/`.
- `commands/opsx-apply-resume.md` — the long-running session context
  handoff wrapper. References upstream `openspec-continue-change` as an
  external dependency.
- `scripts/opsx-apply-resume/` — entire bash helper tree (unchanged).

### Moved

- `openspec/changes/bootstrap-dhpk-plugin/` → `docs/design/bootstrap-dhpk-plugin/`.
  The package's original design archive (proposal, design, tasks, specs)
  becomes static reference documentation, no longer OpenSpec-managed. The
  `.openspec.yaml` marker file is dropped along with the move. The
  previous `openspec/` `.gitignore` entry is removed.

### Documentation

- `README.md` / `README.zh-TW.md` — intro paragraph rewritten to call out
  OpenSpec as an external optional integration; counts updated
  (`~75 → ~65` commands, `~60 → ~50` core skills); repository-layout tree
  drops `openspec/` and `commands/opsx/`, gains `docs/design/`.
- `manifests/install-profiles.json` — `minimal` profile description no
  longer claims to ship "openspec workflow skills".
- `docs/recommended-permissions.md` — `Bash(openspec:*)` bullet clarified
  as relevant only when the OpenSpec plugin is installed.
- `skills/multi-ai-sync/references/platform-mapping.md` — header note
  added that `opsx/<cmd>` rows are N/A when OpenSpec is not installed.

### Verification

- `claude plugin validate ~/projects/dhpk --strict` passes.
- `find codex/skills/ -xtype l` returns empty (no dangling symlinks).
- `grep -rln "openspec-" skills/ commands/ agents/` returns only the
  intentional residual references (`multi-ai-sync`, `opsx-apply-resume`).
- `git log --follow docs/design/bootstrap-dhpk-plugin/proposal.md` —
  history not preserved because `openspec/` was `.gitignore`d in prior
  versions; the docs enter git history starting at v0.2.1.

## 0.2.0 — 2026-05-22 — JS module + 5-slot sentinel + deploy-list skill

### Sentinel infrastructure (5 slots)

- `scripts/hooks/_lib/payload.sh` `SENTINEL_NAMES` extends from 3 to 5:
  `.pending-review`, `.pending-db-review`, `.pending-security-review`,
  `.pending-frontend-review`, `.pending-doc-review`. `SENTINEL_LABELS`
  and the default `SENTINEL_AGENTS` extend in parallel. Consumers that
  iterate the array (`clear-sentinel.sh`, `reap-stale-sentinels.sh`,
  `stop-review-reminder.sh`, `pre-bash-guard.sh` push-block) extend
  automatically.
- `userConfig.review_agents` default now ships 5 entries:
  `[code-reviewer, database-reviewer, security-reviewer,
  frontend-reviewer, doc-reviewer]`. Override semantics unchanged.
- `scripts/hooks/post-edit-remind.sh` slot routing: `.md` files under
  harness / docs / openspec paths route to slot 4 (doc-reviewer); JS/TS
  edits still route to slot 0 (code-reviewer) by default; slot 3
  (frontend-reviewer) is fed by the `js` module's `module.yaml` triggers
  when active. `userConfig.review_trigger_extra_paths` now accepts the
  `fe:` and `doc:` slot prefixes in addition to `code:` / `db:` / `sec:`.
- `scripts/hooks/pre-bash-guard.sh` push-block message lists the
  matching agent name per pending sentinel (was: bare filename).
- `scripts/statusline/statusline.sh` `SHORT` labels extend to
  `code / db / sec / fe / doc`.

### New JS module (`modules/js/`)

Hybrid placement: the generic libs (`scripts/hooks/_lib/portable-sed.sh`
landed in v0.1.1, `_lib/payload.sh`) stay in core; JS-specific behaviour
lives in the opt-in module.

- `modules/js/module.yaml` — module manifest. Includes a `js:` block read
  by `js-tier-detect.sh` for `frontend_roots`, `core_files`,
  `vendor_globs` (project curates).
- `modules/js/hooks/_lib/js-tier-detect.sh` — source-only tier detector
  (`frontend / vendor / non-js`). Reads config from `module.yaml`;
  defaults to safe behaviour (everything in `js/` or `src/` subdirs is
  `frontend`).
- `modules/js/hooks/post-edit-js-lint.sh` — async-friendly per-edit
  ESLint feedback (always exits 0; stderr surfaces ≤ 5 findings; 10s
  timeout; silent skip when `npx` / `eslint.config.js` absent).
- `modules/js/hooks/pre-commit-js-validation.sh` — intercepts
  `git commit*`, runs `npm run <lint>` + `npm run <typecheck>` on staged
  JS/TS. Exits 2 to block on failure. `[skip-js-lint]` in the commit
  message bypasses.
- `modules/js/skills/js-lint-config/SKILL.md` — ESLint flat-config tier
  framework (Tier 1 strict / 1.5 core-exempt / 1.6 admin / 1.7
  deferred-migration / 2 tests / Global ignores), custom
  `no-restricted-syntax` AST selectors, legacy-globals three-list sync
  pattern.
- `modules/js/skills/js-static-check-strategy/SKILL.md` — per-leaf
  `// @ts-check` rollout playbook, line-anchored grep trap, leaf
  classification (typedef-widening-fixable vs permanent-exclude),
  tsconfig `exclude` strategy.
- `modules/js/commands/ts-check-status.md` — slash command that scans
  `${CLAUDE_PLUGIN_OPTION_JS_CHECK_PATH:-js/}` and renders the
  strict / transitional / unmarked split.
- `modules/js/references/static-checks.md` — always-loaded index.
- `modules/js/references/frontend-review-patterns.md` —
  `frontend-reviewer`'s grep templates when the module is active.

### Hook wrapper-dispatch model

- `scripts/hooks/post-edit-dispatch.sh` — wraps the existing
  `post-edit-remind.sh` and additionally backgrounds any
  `modules/<m>/hooks/post-edit-*.sh` for active modules.
- `scripts/hooks/pre-bash-dispatch.sh` — wraps `pre-bash-guard.sh` and
  synchronously runs any active module's `pre-bash-*.sh` /
  `pre-commit-*.sh` (non-zero exit blocks the bash call).
- `hooks/hooks.json` — PostToolUse Edit/Write/MultiEdit and PreToolUse
  Bash now point at the dispatchers. Stop / SessionStart wiring
  unchanged.
- `docs/hook-extension.md` — explains the dispatcher contract and how
  to author module hooks.

### New / migrated agents

- `agents/frontend-reviewer.md` — JS/TS reviewer, framework-agnostic.
  Loads `modules/js/references/frontend-review-patterns.md` for
  JS-module-specific detection when the module is active.
- `agents/doc-reviewer.md` — harness / policy / docs reviewer
  (frontmatter check, cross-reference validation, SSOT consistency,
  jargon discoverability). Haiku model.

### New skills

- `skills/deploy-list/` — cross-project / cross-platform deploy file
  list generator (schema=v1). Ships generic / node / python / laravel /
  php-yii presets. `evals/generic/` carries 6 synthetic fixtures (all
  pass byte-identical). `config.sh.example` documents the per-project
  template. `references/extended-presets.example/php-yii-acmeshop.sh`
  is a fully worked DDD-overlay-on-Yii example using a fictional
  company name.
- `skills/execution-checklist/SKILL.md` — end-of-task self-check
  (per-reply / conditional / task-end). Framework-agnostic.

### New userConfig knobs

| Key | Type | Default | Purpose |
|---|---|---|---|
| `js_lint_script` | string | `"lint"` | npm script invoked by JS module's pre-commit gate |
| `js_typecheck_script` | string | `"typecheck"` | npm script invoked by JS module's pre-commit gate |
| `js_check_path` | string | `"js/"` | path scanned by `/ts-check-status` |

`review_agents` default changed (3 → 5). `modules` description updated
to list `js`. `review_trigger_extra_paths` description updated to
mention `fe:` and `doc:` slot prefixes.

### Install profiles

- `manifests/install-profiles.json` adds `js-only` and `js-fullstack`
  profiles. `full` profile now includes `js`.
- `manifests/module-catalog.json` registers the `js` stack and the
  two new review slots (`fe`, `doc`).
- `scripts/install.sh` interactive flow prompts for all 5 reviewer
  agent names when the override-defaults branch is taken.

### Documentation

- `docs/hook-extension.md` — wrapper-dispatch contract + module-hook
  authoring guide.
- `docs/recommended-permissions.md` — recommended
  `.claude/settings.local.json` `permissions.allow` catalogue by stack
  (universal, PHP/Yii, JS/Node, Python, auxiliary). Plugin manifest
  does **not** ship permissions; this is reference documentation.

### Verification

- Repo-wide identifier audit: zero leaks of origin-project names,
  project-private class symbols, project-specific JS namespace, or
  project-specific repository-layer path. Negative-assertion eval files
  in `codex/skills/legacy-code-characterization/` and
  `modules/phpunit-5.7/skills/legacy-code-characterization/` are
  intentional — they assert agent outputs MUST NOT contain a list of
  enumerated names; those names appear in the eval *as the forbidden
  list*, not as live content.
- `bash -n` clean on all new and modified shell scripts.
- 5-slot sentinel end-to-end: `clear-sentinel.sh` derives whitelist
  from `SENTINEL_NAMES`; `pre-bash-guard.sh` push-block names all 5
  pending sentinels with their matching agent name.
- `skills/deploy-list/scripts/check-golden.sh` — generic suite 6/6
  PASS after the cross-project genericisation.

## 0.1.1 — 2026-05-22 — Cross-platform lib + sentinel resilience

Low-risk infrastructure additions. No behavioural change in the default
profile; all new behaviour is opt-in via `userConfig`.

### Added

- **`scripts/hooks/_lib/portable-sed.sh`** — source-only cross-platform `sed -i`
  wrapper (Linux/WSL GNU sed vs macOS BSD sed). Exposes `sed_inplace`. Reserved
  for future hooks that need in-place edits; the v0.1.1 hook set does not yet
  consume it.
- **`scripts/hooks/reap-stale-sentinels.sh`** — Stop-hook companion that
  inspects `.claude/artifacts/sessions/.pending-*` files and emits a STALE
  warning to stderr when any sentinel is older than 24h (likely review-agent
  crash). By design does not delete; prints the exact `clear-sentinel.sh`
  command to clear manually. Uses portable `stat` (Linux `-c %Y` / macOS
  `-f %m`). Wired into the Stop event as a second `async: true` hook.
- **`reap_stale_mcp_processes` userConfig** (boolean, default `false`) —
  when enabled, `session-start.sh` reaps older `gitnexus mcp` processes and
  keeps only the newest. Off by default; only useful for projects using the
  gitnexus MCP server. Skipped automatically when `pgrep` is missing.

### Changed

- **`scripts/hooks/clear-sentinel.sh`** — now sources `_lib/payload.sh` and
  derives `KNOWN_SENTINELS` from `SENTINEL_NAMES`. Behaviour identical
  today (3-slot) but automatically extensible when `SENTINEL_NAMES` grows.
- **`commands/code-review.md` → `commands/review-pending.md`** — renamed for
  naming clarity ("review the **pending** files" vs. "the `code-reviewer`
  agent"). Old name retained as a deprecated forwarding stub; will be
  removed in v1.0.0. `commands/INDEX.md` updated accordingly.
- **De-identification sweep** across `agents/refactor-cleaner.md`,
  `skills/git-smart-commit/SKILL.md`, `skills/pr-review/SKILL.md`,
  `skills/pr-review/scripts/check-unrelated-changes.sh`,
  `skills/harness-revise/scripts/harness-inventory.sh`, and
  `codex/skills/multi-ai-sync/scripts/multi_ai_sync_lib/agent_sync.py`:
  removed lingering origin-project identifiers and replaced them with
  generic placeholders / framework-agnostic phrasing.

### Verification

- `bash -n` clean on all modified shell scripts.
- Repo-wide identifier audit returns no matches for any origin-project name.
- Stop hook smoke: touched a stub sentinel with mtime > 24h; reap script
  printed `[reap-sentinels] STALE: ...` and exited 0 without deleting the
  file.
- `clear-sentinel.sh --all` still clears all three known sentinels with the
  refactor in place.

## 0.1.0 — 2026-05-21 — Initial release

First public release of `dhpk` — a generic, install-and-go Claude Code harness with an opt-in stack-module system and a parallel Codex CLI tree.

### Added

- **Plugin manifest** (`.claude-plugin/plugin.json`) with five `userConfig` knobs (see below).
- **Marketplace manifest** (`.claude-plugin/marketplace.json`) — single-entry catalog pointing at the repo root.
- **13 agents** under the `dhpk:` namespace (12 role-based + 1 `INDEX.md`): `architect`, `code-reviewer`, `database-reviewer`, `performance-analyzer`, `refactor-cleaner`, `security-reviewer`, `tdd-guide`, etc. Frontmatter descriptions are framework-agnostic; each notes the matching dhpk module for stack-specific traps.
- **74 commands** including `opsx/*` (10 OpenSpec workflow wrappers), `codex-*`, `code-review`, `create-pr`, `smart-commit`, `precommit`, `harness-audit`, `pr-review`, `feature-dev`, `feature-verify`, etc.
- **59 core skills + 5 module skills** (across 3 stack modules). Two new rules-as-skills: `tool-routing` and `dhpk-execution-policy`.
- **3 opt-in stack modules** with `module.yaml` metadata, skills, and references:
  - `php-5.6` — PHP 5.6 language baseline.
  - `yii-1.1` — Yii 1.1 framework (requires `php-5.6`).
  - `phpunit-5.7` — PHPUnit 5.7 patterns (requires `php-5.6`).
- **Sentinel-driven review hooks** (`PreToolUse`, `PostToolUse`, `SessionStart`, `Stop`) with parameterised agent names, trigger paths, docker checks, and hook profile. Explicit `[hook-name] WARN: …` lines when modules are enabled but `python3` is missing.
- **8 hook scripts** under `scripts/hooks/`, including `_lib/payload.sh` (sentinel-array override via `CLAUDE_PLUGIN_OPTION_REVIEW_AGENTS`), `post-edit-remind.sh`, `post-write-crlf-fix.sh` (with `python3` JSON-parse fallback when `jq` is absent), and `install-codex-skills.sh` for dual-track Codex CLI sync (symlink default, `--copy`, `--update`, `--force`; advisory `note:` when Codex CLI binary is missing from PATH).
- **Harness scripts**: `harness-audit.js`, `precommit-runner.js`, `verify-runner.js`, `gemini-adapt-agents.js`, `dep-audit.sh`, `codemaps/generate.ts`, `validate/validate-harness.sh`, `opsx-apply-resume/*.sh`.
- **Statusline script** (`scripts/statusline/statusline.sh`) — opt-in via project `settings.json`. Renders branch, staged/modified counts, docker status, profile, active modules, pending sentinels.
- **24 codex skills + 5 codex agents** under `codex/` for dual-assistant projects.
- **`manifests/install-profiles.json`** — curated module bundles (`minimal`, `legacy-php-yii`, `php-only`, `full`).
- **`codex/guidance.md`** — dual-harness expectations document.
- **`docs/subagent-prompt-template.md`** — source-reading and DB-access boilerplate to paste into sub-agent prompts.

### `userConfig`

| Key | Default | Purpose |
|-----|---------|---------|
| `hook_profile` | `"standard"` | Verbosity of hook output: `minimal` \| `standard` \| `strict` |
| `review_agents` | `["code-reviewer","database-reviewer","security-reviewer"]` | Three agents invoked by sentinel reminders (code, database, security) |
| `docker_containers` | `[]` | Container names checked at `SessionStart`; empty disables the check |
| `modules` | `[]` | Stack modules to enable; `requires:` validated at `SessionStart` (warning only) |
| `review_trigger_extra_paths` | `[]` | Extra path prefixes per reviewer slot, format `<slot>:<prefix>` where slot ∈ `code\|db\|sec` |

### Verification

- `claude plugin validate ~/projects/dhpk --strict` passes.
- Hook smoke tests:
  - `post-edit-remind.sh` writes `.pending-review` for a `.php` edit even with `python3` PATH-masked (extension default still fires).
  - `post-write-crlf-fix.sh` normalises CRLF with `jq` missing (`python3` fallback works).
- End-to-end install round-trip in a scratch project succeeded: `claude plugin marketplace add ~/projects/dhpk` → `claude plugin install dhpk@dhpk` → `claude plugin details dhpk` reports 127 skill+command entries, 13 agents, 4 hook events.
- `install-codex-skills.sh` populated `.codex/skills/` + `.codex/agents/` with symlinks; re-run printed `already up-to-date for dhpk v0.1.0`.

### Known limitations

- Some skill bodies and command bodies inside `skills/`, `modules/`, `codex/skills/` still reference PHP/Yii-flavored examples (e.g. `protected/`, AR patterns) without explicit "this is just an example" framing. These do not affect functionality on non-PHP projects but may confuse first-time readers. Deeper rewrites planned for v0.2.
