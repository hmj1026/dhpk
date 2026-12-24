# Codex skill usage discovery

<!-- GENERATED: inventory-owned Usage Grammar. Do not edit manually. -->

Source inventory revision: `sha256:b93141cd9cd9e40a8571bc9f2d474a5fb72b59237af9f655d8c3e7210bbc5ea3`. Use `$flow-guide help` for read-only progressive usage cards.

## Available skills

### `$change-verdict`

Summary: Review changes or audit dependencies with bounded explicit fixes
Syntax: `$change-verdict [--mode=<mode>] [<target>] | pending [--files=<paths>] | deps [fix] [--level=<severity>]`
Invocation class: `implicit-eligible`
Maximum authority: `workspace-write`

Inputs:
- `target` `<target>` (optional, string) — Change, PR, test, document, or risk target

Actions:
- `code` `$change-verdict --mode=code [<target>]` — Judge code changes
- `pr` `$change-verdict --mode=pr [<target>]` — Judge pull-request evidence
- `security` `$change-verdict --mode=security [<target>]` — Judge security evidence
- `tests` `$change-verdict --mode=tests [--coverage] [<target>]` — Judge test and coverage evidence
- `docs` `$change-verdict --mode=docs [<target>]` — Judge documentation evidence
- `risk` `$change-verdict --mode=risk [<target>]` — Judge change-risk evidence
- `pending` `$change-verdict pending [--files=<paths>]` — Delegate a read-only pending-change review
- `deps` `$change-verdict deps [--level=<severity>]` — Audit dependency risks without mutation
- `deps-fix` `$change-verdict deps fix [--level=<severity>]` — Delegate requested bounded dependency remediation then obtain an independent verdict

Options:
- `mode` `--mode=<mode>` (optional, enum, values=code|pr|security|tests|docs|risk) — Select one verdict mode
- `coverage` `--coverage` (optional, boolean, default=false) — Include coverage evidence in tests mode
- `files` `--files=<paths>` (optional, string) — Comma-separated relative pending paths
- `level` `--level=<severity>` (optional, enum, values=low|moderate|high|critical, default=moderate) — Minimum vulnerability severity
- `fix` `--fix` (optional, boolean, default=false) — Explicitly request bounded dependency remediation

Examples:
- `$change-verdict --mode=tests --coverage` — Use change verdict with its declared interface
- `$change-verdict pending --files=src/a.js` — Delegate pending review
- `$change-verdict deps --level=high` — Audit dependencies without mutation
- `$change-verdict deps fix` — Request bounded dependency remediation

### `$code-trace`

Summary: Trace code paths, causes, history, or navigation tools
Syntax: `$code-trace [--mode=<mode>] <query>`
Invocation class: `implicit-eligible`
Maximum authority: `read-only`

Inputs:
- `query` `<query>` (required, string) — Describe the symbol, failure, or history to trace

Actions:
- `explore` `$code-trace --mode=explore <query>` — Trace an unfamiliar symbol, file, module, or flow
- `history` `$code-trace --mode=history <query>` — Investigate when and why behavior changed
- `select-tool` `$code-trace --mode=select-tool <query>` — Select one code-navigation tool and fallback

Options:
- `mode` `--mode=<mode>` (optional, enum, values=explore|history|select-tool) — Choose the code-trace mode
- `dual` `--dual` (optional, boolean, default=false) — Request an independent read-only perspective
- `explain` `--explain` (optional, boolean, default=false) — Request a bounded explanation of the trace
- `depth` `--depth=<brief|normal|deep>` (optional, enum, values=brief|normal|deep) — Set the requested explanation depth

Examples:
- `$code-trace --mode=explore OrderService` — Trace callers and callees for an unfamiliar symbol

### `$create-pr`

Summary: Create a ticket-aware pull request with a safe dry-run boundary
Syntax: `$create-pr [--head=<branch>] [--base=<branch>] [--title=<text>] [--execute] [--dry-run]`
Invocation class: `implicit-eligible`
Maximum authority: `external-write`

Actions:
- `create` `$create-pr [--execute]` — Create or preview one pull request

Options:
- `head` `--head=<branch>` (optional, string) — Use this source branch
- `base` `--base=<branch>` (optional, string) — Use this target branch
- `title` `--title=<text>` (optional, string) — Override the generated title
- `execute` `--execute` (optional, boolean, default=false) — Perform the explicit remote create
- `dry-run` `--dry-run` (optional, boolean, default=true) — Preview without remote mutation

Examples:
- `$create-pr --dry-run` — Use create pr with its declared interface

### `$diff-review`

Summary: Review a fixed diff against standards and the originating spec
Syntax: `$diff-review <fixed-point> [spec locator]`
Invocation class: `implicit-eligible`
Maximum authority: `read-only`

Inputs:
- `fixed-point` `<fixed-point>` (required, string) — Commit, branch, or merge-base for the review

Examples:
- `$diff-review origin/develop` — Review branch changes against develop

### `$doc-maintain`

Summary: Mode-specific doc-maintain workflows
Syntax: `$doc-maintain <task | mode> <target>`
Invocation class: `implicit-eligible`
Maximum authority: `workspace-write`

Inputs:
- `task` `<task | mode>` (required, string) — Natural-language task or explicit mode

Actions:
- `update` `$doc-maintain update <target>` — update workflow
- `codemap` `$doc-maintain codemap <target>` — codemap workflow
- `refactor` `$doc-maintain refactor <target>` — refactor workflow

Examples:
- `$doc-maintain update docs/guide.md` — Run the selected mode

### `$failure-diagnose`

Summary: Confirm the cause of a failure with a Reproduction Check
Syntax: `$failure-diagnose <symptom>`
Invocation class: `implicit-eligible`
Maximum authority: `workspace-write`

Inputs:
- `symptom` `<symptom>` (required, string) — Describe the failure, regression, flaky test, or inconsistency to diagnose

Actions:
- `failure-diagnose` `$failure-diagnose <symptom>` — Confirm the cause of a failure or regression

Examples:
- `$failure-diagnose checkout total is off by one after coupon` — Build a Reproduction Check and confirm the cause

### `$flow-drive`

Summary: Complete one bounded task with the current Host and Model
Syntax: `$flow-drive <task-text|task-file|confirmed-spec-or-change-id> | --help`
Invocation class: `explicit-only`
Maximum authority: `workspace-write`

Inputs:
- `task-input` `<task-text|task-file|confirmed-spec-or-change-id>` (required, string) — Provide one bounded task, task-file path, or confirmed specification/change ID

Actions:
- `apply` `$flow-drive <task-text|task-file|confirmed-spec-or-change-id>` — Use the current Host and Model to complete the bounded task, verify its acceptance criteria, and report evidence or a blocker
- `help` `$flow-drive --help` — Describe the task-only entry and migration path without changing the project

Options:
- `help` `--help` (optional, boolean, default=false) — Show current usage and the legacy-interface migration guide

Examples:
- `$flow-drive "Fix the receipt total and verify it matches the receipt lines."` — Complete one bounded task and report observed verification
- `$flow-drive "Deliver tickets 45, 46 and 47 of the reports specification."` — Complete the named tickets of one confirmed specification in dependency order
- `$flow-drive --help` — Show the current task-only entry

### `$flow-guide`

Summary: Guide routes, rules, next steps, closeout, and usage help
Syntax: `$flow-guide <help|route|rules|next|close> [--go] [--host <host>] [<query>]`
Invocation class: `implicit-eligible`
Maximum authority: `delegate`

Inputs:
- `action` `<help|route|rules|next|close>` (required, enum, values=help|route|rules|next|close) — Choose one read-only guide action
- `query` `<query>` (optional, string) — Provide the action-specific skill or workflow text

Actions:
- `help` `$flow-guide help [<skill>]` — Show available Codex usage or one usage card
- `route` `$flow-guide route [--go] [<query>]` — Select the smallest workflow owner for a task
- `rules` `$flow-guide rules [<query>]` — Look up the governing workflow rules
- `next` `$flow-guide next [--host <host>] [<query>]` — Identify the next bounded workflow action
- `close` `$flow-guide close [<query>]` — Check closeout evidence and remaining gates

Options:
- `go` `--go` (optional, boolean, default=false) — Request one bounded handoff when the route is eligible
- `host` `--host` (optional, enum, values=claude-code|codex-cli|agy|cursor|claude|codex, default=claude-code) — Select next-action invocation formatting and handoff Host; Codex passes codex-cli

Examples:
- `$flow-guide help` — List the available Codex skill usage contracts
- `$flow-guide next --host codex-cli` — Resolve declared next steps using Codex invocation formatting

### `$git-smart-commit`

Summary: Group related changes into reviewable commits safely
Syntax: `$git-smart-commit [--scope=<path>] [--type=<type>] [--ai-co-author]`
Invocation class: `explicit-only`
Maximum authority: `git-write`

Actions:
- `group` `$git-smart-commit [--scope=<path>] [--type=<type>] [--ai-co-author]` — Analyze changes and produce grouped commit steps

Options:
- `scope` `--scope=<path>` (optional, string) — Limit status and diff collection
- `type` `--type=<type>` (optional, enum, values=feat|fix|docs|refactor|style|chore|test) — Force a conventional commit type
- `ai-co-author` `--ai-co-author` (optional, boolean, default=false) — Opt into the project-approved AI trailer

Examples:
- `$git-smart-commit --scope=src/` — Use git smart commit with its declared interface

### `$git-worktree`

Summary: Manage native Git worktrees with confirmation boundaries
Syntax: `$git-worktree [<operation>] [--branch=<name>] [--base=<ref>]`
Invocation class: `explicit-only`
Maximum authority: `git-write`

Inputs:
- `operation` `<operation>` (optional, enum, values=add|list|remove|prune, default=list) — Worktree operation

Actions:
- `manage` `$git-worktree [<operation>]` — Add, list, remove, or prune a worktree

Options:
- `branch` `--branch=<name>` (optional, string) — Branch used by add or remove
- `base` `--base=<ref>` (optional, string) — Base ref used when adding

Examples:
- `$git-worktree list` — Use git worktree with its declared interface

### `$lesson-learn`

Summary: Review sessions and repo guardrails with Enforcement Ladder
Syntax: `$lesson-learn [--since=<YYYY-MM-DD> --until=<YYYY-MM-DD> [--project=<dir>]] | [--session=<id|current>] [--write]`
Invocation class: `explicit-only`
Maximum authority: `workspace-write`

Options:
- `since` `--since=<YYYY-MM-DD>` (optional, string) — First day of the session window (pairs with --until)
- `until` `--until=<YYYY-MM-DD>` (optional, string) — Last day of the session window, inclusive (pairs with --since)
- `project` `--project=<dir>` (optional, string) — Limit window mode to one session project directory
- `session` `--session=<id|current>` (optional, string) — Inspect one historical session id or the current session
- `write` `--write` (optional, boolean, default=false) — Write report files and propose issues in single-session mode

Examples:
- `$lesson-learn` — Review the current session and repo guardrails in chat
- `$lesson-learn --since=2026-11-01 --until=2026-11-30` — Review one month of sessions and propose Enforcement Ladder fixes

### `$precommit`

Summary: Run the packaged deterministic pre-commit pipeline
Syntax: `$precommit [--fast] [--dry-run]`
Invocation class: `implicit-eligible`
Maximum authority: `workspace-write`

Actions:
- `run` `$precommit [--fast] [--dry-run]` — Run fast or full pre-commit stages

Options:
- `fast` `--fast` (optional, boolean, default=false) — Run the fast stage set
- `dry-run` `--dry-run` (optional, boolean, default=false) — Preview selected commands without running checks or writing cache files

Examples:
- `$precommit --fast` — Use precommit with its declared interface

### `$proposal-analyze`

Summary: Turn a proposal into an evidence-backed implementation roadmap
Syntax: `$proposal-analyze <proposal>`
Invocation class: `implicit-eligible`
Maximum authority: `workspace-write`

Inputs:
- `proposal` `<proposal>` (required, string) — Proposal text or file path

Actions:
- `analyze` `$proposal-analyze <proposal>` — Research a proposal and produce a roadmap

Examples:
- `$proposal-analyze openspec/changes/example/proposal.md` — Use proposal analyze with its declared interface

### `$release-creator`

Summary: Prepare or publish a validated release with a human gate
Syntax: `$release-creator <version> [--execute]`
Invocation class: `explicit-only`
Maximum authority: `external-write`

Inputs:
- `version` `<version>` (required, string) — Release version

Actions:
- `release` `$release-creator <version> [--execute]` — Prepare or publish one release

Options:
- `execute` `--execute` (optional, boolean, default=false) — Proceed past the human release gate

Examples:
- `$release-creator 0.62.4 --execute` — Use release creator with its declared interface

### `$repo-verify`

Summary: Run runner-first repository verification with explicit evidence
Syntax: `$repo-verify [<mode>] [--integration=<path>] [--e2e=<path>]`
Invocation class: `implicit-eligible`
Maximum authority: `read-only`

Inputs:
- `mode` `<mode>` (optional, enum, values=fast|full, default=full) — Verification depth

Actions:
- `verify` `$repo-verify [<mode>]` — Run fast or full repository verification

Options:
- `integration` `--integration=<path>` (optional, string) — Run the named integration stage
- `e2e` `--e2e=<path>` (optional, string) — Run the named end-to-end stage

Examples:
- `$repo-verify fast` — Use repo verify with its declared interface

### `$tdd-workflow`

Summary: Drive behavior-first tests through a minimal red-green loop
Syntax: `$tdd-workflow [test-generation] <task>`
Invocation class: `implicit-eligible`
Maximum authority: `workspace-write`

Inputs:
- `mode` `<test-generation>` (optional, enum, values=test-generation) — Optionally request test scaffold generation
- `task` `<task>` (required, string) — Describe the behavior-first development task

Actions:
- `tdd` `$tdd-workflow <task>` — Guide a behavior-first test and implementation loop
- `test-generation` `$tdd-workflow test-generation <target>` — Generate a focused failing-test scaffold

Examples:
- `$tdd-workflow test-generation tests/OrderTest.php` — Use tdd with its declared interface

### `$ui-ux-verify`

Summary: Audit one rendered page against one UI specification
Syntax: `$ui-ux-verify [<url>] [spec:<spec-path>]`
Invocation class: `implicit-eligible`
Maximum authority: `workspace-write`

Inputs:
- `url` `<url>` (optional, string) — Page URL
- `spec-path` `<spec-path>` (optional, string) — OpenSpec UI specification

Actions:
- `verify` `$ui-ux-verify [<url>] [spec:<spec-path>]` — Capture and report one read-only UI audit

Examples:
- `$ui-ux-verify spec:openspec/changes/example/spec.md` — Use ui ux verify with its declared interface
