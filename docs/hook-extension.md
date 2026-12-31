# Hook extension model

> **Languages**: **English** · [繁體中文](./hook-extension.zh-TW.md)

dhpk registers a deliberately small default lifecycle. The complete default
mapping is [`hooks/hooks.json`](../hooks/hooks.json). The machine-readable
default event manifest is [`hooks/default-events.json`](../hooks/default-events.json):
the six event groups listed there are wired by default. Events listed under
`optionalEvents` remain source assets until a consumer explicitly registers
them; optional events are not registered by default and are not silently active.
The one exception is `SessionEnd`: the manifest lists it as optional, and dhpk
wires it only to remove the state of the Context Reset advisory.

| Event | Script | Deterministic responsibility |
|---|---|---|
| `PreToolUse(Agent\|Task)` | `pretool-agent-model-floor.sh` | refuse a `fast-worker`, `qa-executor`, or `smoke-tester` dispatch whose explicit `model` is not `sonnet`, `opus`, or `fable`, and name the fix; an absent `model` passes; enabled for standard and strict, suppressed by minimal; hosts without PreToolUse Agent matching report it as UNAVAILABLE and keep only the prose floor in `rules/model-economics.md` |
| `PreToolUse(Edit\|Write\|MultiEdit)` | `pre-edit-guard.sh` | protected-path and secret safety |
| `PreToolUse(Edit\|Write\|MultiEdit)` | `validation-diagnostics.js` | pause native edits after repeated validation failures when a project opts into `block` |
| `PreToolUse(Edit\|Write\|MultiEdit)` | `cli-receipt-gate.js` | only the CLI roles and their aliases: refuse a file write tool in a Git work tree except below its `.claude/artifacts/`, judged on the resolved target; such a role changes files through its CLI launcher; a shell write is not covered, and a hook error never blocks |
| `PreToolUse(Bash)` | `pre-bash-dispatch.sh` | shell safety plus Git branch-safety gates |
| `PostToolUse` (every tool) | `context-reset-advisory.js` | advise a Context Reset when the main session's prompt size passes `context_reset_advisory_tokens` (`0` turns it off); ignored for subagents; suppressed by minimal |
| `PostToolUse(Bash)` | `validation-diagnostics.js` | record validation passes and correlated successful read-only recovery evidence |
| `PostToolUseFailure(Bash)` | `validation-diagnostics.js` | latch repeated validation failures; advisory by default, optionally edit-blocking |
| `SessionStart` | `session-start.sh` | core dispatch delta (at most 6 lines); stack module validation and activation run in the dhpk-stacks SessionStart hook |
| `SessionEnd` | `context-reset-advisory.js` | remove the Context Reset advisory state of the ending session |
| `SubagentStop` | `validation-diagnostics.js` | clean up the stopped subagent's validation-diagnostics state; ignored for the main session |
| `SubagentStop` | `subagent-stop-verify.sh` | append each subagent's model (last transcript assistant model) and effort (hook-input value, may be session-level) to `.claude/artifacts/sessions/subagent-dispatch.jsonl` with no output |
| `SubagentStart` | `cli-receipt-gate.js` | only `cli-worker`, `cli-reasoner`, `cli-reviewer`, and the deprecated aliases `codex-worker`, `agy-worker`, `codex-reasoner`, and `codex-reviewer`: record the agent and tell it to pass its agent id as `--task-id` |
| `SubagentStop` | `cli-receipt-gate.js` | same roles and aliases: block the end without a valid receipt of that task id, for each agent id at most once for a missing receipt and once for a CLI that still runs, also when the agent continues later; then let the agent end with a system message and a `cli_receipt` record in the dispatch log; `RESULT: BLOCKED` and host interruptions are not checked, and a hook error never blocks; a receipt counts only with the matching `context.json` of the same run beside it |

`session-start.sh` prints one fixed core dispatch delta: at
most 6 static lines that state only the rules that differ from the defaults and
link to `rules/model-economics.md`, without restating its tier table. It does not
create snapshots, probe Docker, inspect install health, or emit any other
orchestration advice.

## Credential read protection

The Claude `PreToolUse(Bash)` dispatcher inspects calls that reach it, including
subagent calls reaching the same gate. It does not cover other Hosts, Read or
MCP tools, or shell commands outside this integration. Python 3 is required;
when it is missing the Bash gate returns exit 2.

By default the gate protects `.env`, `.env.*`, `my.cnf`, `debian.cnf`,
`*.pem`, `id_rsa*`, and `credentials*` basenames. The exact basenames
`.env.example`, `.env.sample`, `.env.dist`, and `.env.template` are exempt
only from the default `.env` rule; suffix variants are not exempt, and a
custom rule can protect a template. The `.pem` and `id_rsa*` rules intentionally
include public-looking files.

Set `credential_read_paths` to a JSON array of strings in the plugin string
option, or a native array in project settings. It adds to the defaults; invalid
policy blocks the gate. For example, preserve spaces in JSON strings:

```json
{"pluginConfigs":{"dhpk@dhpk":{"options":{"credential_read_paths":["private keys/*", "custom.secret"]}}}}
```

A pattern without `/` matches a basename at any depth; a relative pattern with
`/` matches a complete path-component suffix; an absolute pattern matches the
full normalized path. `*` and `?` do not cross `/`. Literal `.` and `..`,
repeated separators, and shell quoting are normalized lexically without opening
the target. The same rules apply to supported literal SSH operands without
resolving remote paths against the local filesystem.

The bounded parser covers `cat`, `less`, `head`, `tail`, `sed`, `awk`, `grep`,
and `rg`, including options, multiple targets, input redirects, pipelines,
command separators, and literal SSH commands. Each target is assessed: an
allowed template or metadata command never exempts a protected sibling.
Plain `ls` and `stat` and ordinary reads remain allowed. Recursive content
search is permitted when each protected pattern is excluded or a bounded local
scan finds no matching protected path in any root. Only global exact basename excludes
for the effective final component, or `*`, can provide that proof; ignore and
reinclude rules cannot prove exclusion. The scan counts all entries without
modeling ignore rules and blocks on errors, 20,000 entries, or 300 ms; remote
commands and unknown working directories retain strict exclusion requirements.
It checks symlink paths and targets, skips internal directory links unless the
reader follows them, and blocks followed directory links. A path created after
the scan remains an accepted time-of-check/time-of-use risk. For a local `rg` regular non-symlink
file, the gate can use `lstat`; this check has a time-of-check/time-of-use
limit. Identifiable protected reads with syntax the gate cannot safely classify
are blocked. Submitted shell text is not executed or expanded for inspection.

The gate blocks on evidence of a protected file. Evidence is a protected file
that the command names or that a scan, a git listing, or a glob in a known
directory finds, a policy that cannot be read, a recursive read of files on disk
without proof (for any reason, the time limit included), and an internal guard
error. Without evidence, the gate blocks only when a word of the command text
names a protected file, also with a wildcard at its start or end (`.env*`). So an
ambiguous target, an unsupported option or syntax,
and a git listing that cannot run or complete pass. Such a read can open a
protected file that the text does not name. The analysis goes on, and later
evidence blocks. A Reader that may read files on disk recursively, such as `rg`,
`tar`, or `grep -r`, stays blocked when its options or syntax are unsupported.

For supported complete heredocs, quoted delimiter bodies are data and unquoted
bodies are checked for active command substitutions. Heredoc syntax that the
gate cannot read, such as an ambiguous delimiter, is unsupported syntax. Commands
and protected write targets around the heredoc remain subject to their gates.
For recursive searches, use `rg --glob '!pattern'` or `grep --exclude='pattern'`
for every default and custom protected pattern, or target explicit
non-protected files. When a directory tree is too large to scan within the
bounds, the block message lists the exact exclusion arguments for the default
and configured patterns, each by its final path segment, so they can be pasted
as written. The list is omitted, and the generic clause shown instead, when it
exceeds 1200 characters or when any pattern's normalized final segment is
empty or a dot segment (for example `/` or `a/..`), is only wildcards
(for example `secrets/**`), or contains control characters; the message then names
the patterns that cannot be expressed as an exclusion argument, and the caller
targets explicit non-protected files. A wildcard or dynamic target is an
ambiguous read target. It blocks when a glob matches a protected file, when it is
a root of a recursive read, or when a word of the command names a protected file.
Then name the files literally, or search a directory with
`git grep -n PATTERN -- <directory>` (tracked files only; untracked directories
need the exclusion arguments, or an exclusion for every pattern when the list is
omitted). Hints name only shell forms, never an
agent tool that the session may not have.

### Git reads

`git grep`, `show`, `cat-file -p` (or `cat-file <type>`), `diff`, `blame`, and
`stash show` are readers too. So are `log`, `whatchanged`, `reflog`,
`stash list`, `diff-tree`, `diff-index`, and `diff-files` when given `-p`, `--patch`, `-U`,
`--cc`, or `-L`. Output that prints only names or statistics
(`--stat`, `--name-only`, `--name-status`, `--numstat`, `-s`) and every other
subcommand, such as `status`, `add`, and `commit`, stay allowed.

- `<rev>:<path>`, `blame` files, `log -L` files, and literal pathspecs are judged
  as targets. `HEAD:path` and `:path` are repository-root relative;
  `HEAD:./path` is relative to the working directory.
- Git resolves a pathspec with `*`, `?`, `[`, or magic, and the gate judges the
  listed names. A dynamic value is ambiguous. So are a wildcard pathspec of
  `blame`, `grep --untracked`, or `grep --no-index`, and a bare blob id; read a
  blob as `<rev>:<path>`.
- When the command does not name its files (`git diff`, `git show <commit>`,
  `git log -p`, `git grep x`), the gate runs one names-only git listing with the
  same revisions, limits, and pathspecs, and judges every listed path. Git reads
  accept no exclusion proof. The listing shares the 300 ms and 20,000-entry
  bounds. A listing that cannot run or complete is no evidence; the names that it
  listed before that are still judged. If such a command is blocked because it
  names a protected file, narrow the pathspec or add `-n`.
- Listings run with `--no-pager --no-ext-diff --no-textconv`,
  `core.fsmonitor=false`, `core.hooksPath=/dev/null`, and the empty tree as
  `--attr-source`. They also set `core.attributesFile=/dev/null` and
  `GIT_ATTR_NOSYSTEM=1` and `log.showSignature=false`. They override every
  configured `filter.<driver>` with empty commands, and diff listings pass
  `--ignore-submodules=all` so no child git runs inside a submodule. As a result, no configured external diff, textconv,
  clean/smudge filter, pager, fsmonitor, signature, or hook program runs.
- Listing-based reads need git 2.40 or later. With an older git the listing
  fails, so it gives no evidence. Before git 2.44, a partial clone may fetch
  missing objects during a listing.
- Copy detection (`-C`, `--find-copies`) and `--submodule` are unsupported, and
  so are work-tree and history diffs in a repository with `diff.submodule=diff`.
- `git -C <literal dir>` is resolved like `cd`. For a git read, these are
  unsupported:
  - the options `--git-dir`, `--work-tree`, `--namespace`, `-c`, and
    `--config-env`;
  - relocating prefixes such as `GIT_DIR=`, `GIT_WORK_TREE=`, and
    `GIT_INDEX_FILE=`.

  `GIT_PAGER=cat` is allowed.

Commands outside the reader list are not inspected. These include `python`,
`node`, `xxd`, `base64`, and `cp`, as well as git aliases, `git archive`,
`git format-patch`, `git bundle`, and `git difftool`. A reader that git runs
on the agent's behalf is still judged, for example in `git bisect run cat .env`
or `git submodule foreach cat .env`.

### Block reasons

A blocked command exits 2 with one stderr line,
`[bash-guard] blocked: <reason>[: <detail>]; <hint>`. A reason without evidence
blocks only when a word of the command names a protected file. There are five
reasons:

| Reason | When |
| --- | --- |
| `protected path` | A target, input redirect, or auxiliary file (such as `grep -f`) is a protected path |
| `ambiguous read target` | A target cannot be known statically: a glob, a dynamic value, or a glob or dynamic operand after `ssh` |
| `unsupported reader syntax` | The reader's options cannot be parsed safely; the detail names the option only |
| `recursive read without credential exclusions` | A recursive read lacks full exclusions and no local scan proves it holds no protected path |
| `credential inspection failure` | The payload or policy is invalid, or the inspection itself failed |

The hint names the exclusion syntax of the reader that was used only:
`--glob "!pattern"` for `rg` and `--exclude="pattern"` for `grep`.

### Controlled extraction

For a local protected file containing only a supported MySQL PDO DSN, the gate
recognizes exactly one simple invocation, using the absolute Python executable
used by the hook and the absolute installed helper path:

```text
/absolute/path/to/python3 -I -S /absolute/installed/plugin/scripts/hooks/credential-extract.py --file /absolute/path/to/file --fields host,dbname
```

`--fields` accepts only `host`, `dbname`, or `host,dbname`. No environment
prefix, wrapper, composition, redirection, or extra output flag is allowed. The
gate checks that the installed helper is a regular non-symlink file with its
pinned digest. The file must be a whole MySQL PDO DSN with unique `host` and
`dbname`, and optional validated `port` and `charset`; unsupported or ambiguous
input produces no extracted output. The helper emits JSON containing only the
requested keys. The file must be a regular file of at most 1024 bytes; its
absolute path may contain no symlink, empty, `.` or `..` component. The ASCII
DSN may end in one LF. Semicolon-separated fields can appear in any order,
without extra fields or a trailing semicolon. `host` matches
`[A-Za-z0-9][A-Za-z0-9._-]{0,252}`, `dbname` matches `[A-Za-z0-9_]{1,64}`,
`charset` matches `[A-Za-z0-9_]{1,32}`, and `port` is 1–65535 without a
leading zero. PHP configuration and SSH extraction are unsupported in v1;
the helper does not execute PHP or source the file. On a block, use controlled
local extraction where supported or ask the user for non-secret information.
Diagnostics do not echo commands, configuration values, or file content.

This lexical guard is not complete data-loss prevention: dynamic paths, aliases,
symlink targets, encoded commands, arbitrary interpreters, and script bodies are
not proven covered. Concurrent changes by the same UID and trust in the installed
files are outside its boundary. Test with fake fixtures; a local hook test does
not prove actual Claude parent or subagent activation.

## Bash outer ceiling

The Bash `PreToolUse` command declares `timeout: 1800` and `onFailure: "block"`.
Claude Code 2.1.295 and newer can block the triggering command when that hook
times out or cannot run. Older versions are not claimed to fail closed the same
way. This declaration is not a measured 1800-second wait.

The value was lowered from 2100 to 1800 seconds (#1501) so that a hung gate
freezes the Bash tool for 30 minutes instead of 35. 1800 is the smallest round
value that still covers the 1732-second supported envelope below with margin;
a lower value would interrupt a legitimate four-stack commit gate. Lower it
further only together with that envelope.

The `Edit|Write|MultiEdit` guard also declares `onFailure: "block"`, with
`timeout: 5`. Claude Code 2.1.295 and newer fail-close that guard: a failed or
timed-out hook blocks the edit. Older Claude Code ignores `onFailure`, so a
failed or timed-out guard still lets the edit proceed.

The supported default envelope is one commit root each for JS, Python, Swift,
and PHP, one Python project group on that root, and Swift build/test settings
no higher than 360/480 seconds. Inner deadlines plus one second of grace are
JS 212, Python 255, Swift 842, and PHP 423, totaling 1732 seconds. The
remaining 68 seconds are for preparation and cleanup. Steps with no inner
deadline are outside that sum. Extra roots, extra groups, a larger Swift
override, or any run that reaches the ceiling can be interrupted. An
interrupted or unfinished check is not PASS, and the triggering Bash command
is not released past the ceiling. Inner deadlines stay unchanged.
`SubagentStop` is outside this ceiling.

## Bytecode cache

The Bash hooks run the command gate with plain `python3` (ADR 0047), so Python
caches bytecode in the installed plugin's `scripts/hooks/_lib/__pycache__`.
When that directory is not writable, Python falls back silently to compiling in
memory and the verdict is unchanged. If every non-trivial Bash command is
blocked with `credential inspection failure: runtime`, a damaged bytecode file
is the likely cause: delete that `__pycache__` directory from a terminal outside
the agent, because the gate also blocks the cleanup command.

## Reviewer evidence

Reviewer dispatch is orchestrator-owned and advisory. A reviewer writes a
Markdown report; no hook or artifact enforces a review gate.

## Optional extensions

Other hook scripts remain source assets for explicit consumer setup. They are
not activated merely by enabling a module or setting a userConfig key. A
consumer who needs them must register its own hook command and own its runtime
cost, output, and failure policy. This includes prompt hints, session/install
health checks, Docker probes, completion or graduation scans, other SessionEnd
work, compaction work, learning observation, post-edit formatting/linting, and Stop
reminders.

These optional scripts have no `plugin.json` userConfig options, so the Claude
Code configuration UI does not offer them. Their switches (for example
`agent_warmstart_enabled`, `completion_evidence_enabled`,
`graduation_scan_enabled`, `skill_hint_enabled`) are read only from the
project overlay or the `DHPK_*` env overrides once the matching hook is
registered.

### Removed userConfig keys

These keys are no longer `plugin.json` userConfig options. The hook scripts below
still read them as an env fallback, so a consumer that registers the hook
manually sets the env var itself.

| Former key | Env var the consumer sets | Reader |
|------------|---------------------------|--------|
| `docker_containers` | `CLAUDE_PLUGIN_OPTION_DOCKER_CONTAINERS` (comma-separated) | `scripts/statusline/statusline.sh` |
| `swiftlint_bin` | `CLAUDE_PLUGIN_OPTION_SWIFTLINT_BIN` | `modules/xcode-tooling/hooks/post-edit-swiftlint.sh` |
| `reap_stale_mcp_processes` | `CLAUDE_PLUGIN_OPTION_REAP_STALE_MCP_PROCESSES=true` | `scripts/hooks/session-end.sh` |
| `skill_hint_enabled` | `CLAUDE_PLUGIN_OPTION_SKILL_HINT_ENABLED` (via `dhpk_config_bool`; `DHPK_DISABLE_SKILL_HINT=1` also disables) | `scripts/hooks/userpromptsubmit-skill-hint.sh` |
| `learning_db_enabled` | `CLAUDE_PLUGIN_OPTION_LEARNING_DB_ENABLED` or `DHPK_LEARNING_DB=1` (via `dhpk_config_bool`) | `scripts/hooks/_lib/learning-db.sh` |
| `graduation_scan_enabled` | `CLAUDE_PLUGIN_OPTION_GRADUATION_SCAN_ENABLED` or `DHPK_GRADUATION_SCAN=1` (via `dhpk_config_bool`) | `scripts/hooks/stop-advisory-dispatch.sh` |
| `completion_evidence_enabled` | `CLAUDE_PLUGIN_OPTION_COMPLETION_EVIDENCE_ENABLED` or `DHPK_COMPLETION_EVIDENCE=1` (via `dhpk_config_bool`) | `scripts/hooks/stop-advisory-dispatch.sh` |
| `agent_warmstart_enabled` | `CLAUDE_PLUGIN_OPTION_AGENT_WARMSTART_ENABLED` or `DHPK_AGENT_WARMSTART=1` (via `dhpk_config_bool`) | `scripts/hooks/pre-agent-warmstart.sh` |
| `lockfile_sync_commands` | `CLAUDE_PLUGIN_OPTION_LOCKFILE_SYNC_COMMANDS` (comma-separated `<manifest>:<command>`) | `scripts/hooks/post-edit-advisory.sh` |
| `php_bin` | `CLAUDE_PLUGIN_OPTION_PHP_BIN` | `modules/php-5.6/hooks/post-edit-php-syntax.sh` |
| `harness_restore_hint` | none (no shipped script reads it) | none |
| `sentinel_commit_gate` | none (retired; `DHPK_SENTINEL_COMMIT_GATE` is not read) | none |
| `hot_tables` | none (prose-only; declare hot tables in CLAUDE.md) | none |

### Registration example

`/dhpk:harness-setup --install hooks` (installer `scripts/setup/install-assets.sh`)
copies `scripts/hooks/` including `_lib/` to
`<project>/.claude/dhpk/scripts/hooks/` (and `hooks/hooks.json` to
`<project>/.claude/dhpk/hooks/`). Register the copied scripts in the consumer
project's `.claude/settings.json` (or `settings.local.json`):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Agent|Task",
        "hooks": [
          {
            "type": "command",
            "command": "bash \"$CLAUDE_PROJECT_DIR/.claude/dhpk/scripts/hooks/pre-agent-warmstart.sh\"",
            "timeout": 10
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "bash \"$CLAUDE_PROJECT_DIR/.claude/dhpk/scripts/hooks/stop-advisory-dispatch.sh\"",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

Then enable the behavior through the project overlay `pluginConfigs."dhpk@dhpk".options`
(`agent_warmstart_enabled`, `completion_evidence_enabled`,
`graduation_scan_enabled`) or the one-shot env override such as
`DHPK_AGENT_WARMSTART=1`. The copy is a snapshot: re-run the installer
(`/dhpk:harness-setup --install hooks`, with `--force` to replace differing files) after
every dhpk upgrade so the scripts and their `_lib/` stay in step with the
plugin.

Module hooks may still participate in the combined Bash dispatcher:
`pre-bash-*.sh` and `pre-commit-*.sh` receive Bash payloads for active modules;
non-zero exit status blocks that Bash call. They must self-skip outside their
applicable project/file context.

## Hook argument expansion

When the Claude Code plugin runtime invokes a hook, `${CLAUDE_PLUGIN_ROOT}` tokens
inside that hook entry's `args` are expanded to the installed plugin root before the
subprocess starts. This is observed behavior, not a published or guaranteed
contract; treat it as compatibility guidance and re-check it against the installed
runtime before changing hook argument paths. The source mapping remains
[`hooks/hooks.json`](../hooks/hooks.json).

## Copying assets to a consumer project

`/dhpk:harness-setup --install hooks|rules|scripts|all` invokes
`scripts/setup/install-assets.sh`. Hooks and scripts copy into
`<project>/.claude/dhpk/{hooks,scripts}`. Default `--install rules` writes
`<project>/.claude/rules/dhpk-overrides.md` and does not copy upstream policy
into `.claude/dhpk/rules/`; `--vendor` restores that discouraged verbatim
copy. An existing `.claude/dhpk/rules/` tree is reported as legacy and left
in place. The installer never edits consumer hook settings. Use `--dry-run` to
inspect the full source/target plan; differing target files are conflicts and
require explicit `--force`. Executable source files retain their executable
bit. Any destination path with a symlink component is rejected even with
`--force`, including the rules stub path.
