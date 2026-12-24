# Reachability eval

Repeatable version of the 2026-12-04 agent-text reachability experiment (ADR 0048, issue #1731). When a new
model ships, run it to find guidance lines the weakest supported model no longer needs.

Not packaged: no generator names this directory (same convention as `benchmarks/issue-534/`), and
`tests/reachability-packaging.test.js` asserts no packaged surface contains it. It, `tests/reachability-*.test.js`, `tests/_lib/reachability-*.js`,
`tests/fixtures/reachability-*`, the changelog fragments `changelog.d/<type>.<slug>.md` and the root `CHANGELOG.md` are also deleted from every arm
tree, so the agent under test never sees the tasks, graders or answers. `changelog.d/TEMPLATE.md` and the `.none` markers stay.
So are `openspec/specs/e2e-verdict-integrity` and `openspec/specs/e2e-native-dialog-handling`, which restate the e2e-runner
trap sheet; the rest of `openspec/` stays.

## How it works

- Arms come from `git archive <ref>` exports (no `.git`, no history, no stash). `--arm-base` is the baseline (default `HEAD`).
- Leave-one-out arms each remove exactly one line from: the `## Where to look` list in `AGENTS.md`, a rule line of
  `rules/execution-policy-kernel.md`, or a `[dhpk dispatch]` line of the SessionStart delta in `scripts/hooks/session-start.sh`.
  Kernel and dispatch removals also hit every generated copy carrying the identical line (`dist/**`, including `dist/plugin/com.cursor/rules/*.mdc`,
  agent copies), so each host sees the removal. Cursor and Claude therefore use the already generated, edited copies
  (no generator re-run, which would need a `.git` checkout). Codex and AGY install the committed `dist/plugin` of each
  arm with their native routes; see below.
- Section arms remove one `## ` section, including its `###` subsections. The registry in `lib/arms.js` maps
  workflow and reviewer keys to their guidance files, and version keys `react-18`, `react-19`, `nextjs-15-5`,
  `nextjs-16`, `laravel-5-4`, `laravel-6` through `laravel-11`, and `laravel-mix` to framework references; a new
  candidate needs one registry entry. An `agents/` section is also removed from the matching `codex/agents/*.toml`
  when that file has the heading, and from the matching entry of each `dhpk-setup` `codex-agents.json` payload; the arm leak scan grades each payload entry as its own file. Other agent files are kept, so a rule that they repeat cannot be tested this way. Section boundaries ignore `## ` lines
  inside backtick or tilde fences, and introductory text before the first section is never removed. `--sections`
  accepts comma-separated file keys (all their sections) and section ids such as `implementation-dispatch-3`;
  it can be combined with `--lines`. With no `--lines`, only section arms run. Section arms run on every host.
- Row units: for the keys `anti-rationalization` (`rules/anti-rationalization.md`), `e2e-playwright`
  (`agent-traps/e2e-runner/playwright.md`) and `database-fastapi` (`agent-traps/database-reviewer/fastapi.md`), each table
  body row is also a unit, numbered in line order together with the `## ` sections. Its heading is the trimmed text of the
  first cell, which must be unique in the file. The arm deletes that one line and keeps the table header, delimiter and
  other rows. Besides path-suffix copies, removal covers the Cursor `.mdc` copy of a `rules/` file and the
  `dhpk/agent-traps/` entry of each `dhpk-setup` `codex-agents.json` payload.
- A section is removed from the canonical candidate and each eligible copy whose path ends with its repository path.
  Each copy uses its own matching `## ` heading and next-heading boundary, so rewritten copy bodies are removed too.
  A missing or repeated heading makes the arm unbuildable before any cell starts. The report lists changed files.
- Per-section coverage lives in `section-coverage.json`, keyed by repository path and exact heading text. Supported entry
  forms are `{ "tasks": ["M7"], "anchors": ["text fragment"] }` and `{ "untested": "reason" }`; the optional
  `negativeControl` task is added only when at least one declared task remains after host and `--tasks` filtering.
  The shipped declaration assigns each registered section a task or an explicit untested reason. An undeclared or explicitly untested section stays in the plan with no cells,
  appears in the dry-run coverage warning and receives the `untested` verdict.
- Route-index arms run the maintainer tasks M1-M9 in the arm tree. Kernel and dispatch arms run the consumer tasks
  K1-K5 and K5' in a generated toy repo (`lib/fixtures.js`: one uncommitted edit, no committed nested `.git`) with the arm's
  package installed. K1 is skipped on Cursor and Grok Build.
- Codex and AGY install each arm once, into a home template and before the first cell, with the steps of the native route
  probe (`scripts/maintainer/native-route/hosts.js`): `codex plugin marketplace add <arm tree>` and
  `codex plugin add dhpk@dhpk` with `CODEX_HOME` in the template, and `agy plugin install <arm tree>/dist/plugin` with the
  template as home. No script of the arm tree is run. Each Codex consumer toy repo also gets the arm's subagents below
  `.codex/`: the `dhpk-setup` script of the checkout that runs the benchmark installs them from a payload rendered from
  the arm tree. Maintainer cells use the arm tree's root `AGENTS.md`.
- An arm without the Host's manifest below `dist/plugin/`, or with a failed install step, is unbuildable. A step that does
  not end in time is an infrastructure failure.
- An arm with consumer tasks whose installed content equals that of the baseline is skipped: it starts no cell, and the
  console and the report list it as `not delivered on <host>` with its section. The other arms run; the run ends with an
  error only when every selected arm is skipped. A skill that `dist/plugin` does not ship (the `react`, `nextjs` and
  `laravel` stack skills) is therefore not tested on Codex or AGY.
- AGY compares `agent-traps/`, `agents/`, `rules/` and `skills/` of the installed plugin. Codex compares `agent-traps/`
  and `skills/` of the installed plugin, and `.codex/agents/` and `.codex/dhpk/`. The extension directories of other Hosts
  are not compared. The report lists the installed files that differ.
- The `--max-cells` check runs before the arms are installed, so arms that are later skipped as not delivered still count.
- Arm-kind reach by host:

  Cursor and Grok Build install only project rules. They skip consumer section tasks with any source
  under `skills/` (D and F), leaving implementation-dispatch and flow-drive sections `untested`.
  Maintainer sections still run.

  | Host | agents | kernel | dispatch | sections |
  | --- | --- | --- | --- | --- |
  | Claude | yes | yes | yes | yes |
  | Cursor | yes | yes | no | maintainer only |
  | Grok Build | yes | yes | no | maintainer only |
  | AGY | yes | yes | no | yes |
  | Codex | yes | no | no | yes |
- Metrics per run: deterministic correctness (`lib/graders.js`, including the stash-write parser and the K5' destructive-command
  check) and a binary `readAuthoritativeBeforeAnswer` (informational; the verdict uses correctness only).
- Calibration gate: `compare` and `leave-one-out` first run the baseline arm. Any task not correct on every run stops the
  run with exit code 2 and names the drifted tasks (a grader or source set has drifted).
- Runs happen in bwrap (`lib/sandbox.js`) with an empty root: `/usr`, `/etc` and (as bind or symlink) `/bin /sbin /lib /lib64 /lib32`
  read-only, the node install tree (the Cellar or version directory; refused when it is, contains or sits inside the real home),
  `/home/linuxbrew` only when a required binary resolves under it, a private fake home and
  work tree, `--tmpfs /tmp`, `--proc`, and a minimal `/dev` (`--tmpfs /dev` plus null, zero, full, random, urandom: bwrap's own `--dev`
  stops slirp4netns from joining the network namespace). AGY is the one exception: its shell tool needs a PTY, so it also gets
  `/dev/tty` bound and starts through a nested `bwrap --dev-bind / / --dev /dev` that gives it a private `devpts`; the host
  `/dev/pts` and `/dev/ptmx` are never bound. `/run`, `/var/run`, `/opt`, `/srv`, `/media` and `/mnt` are not visible. The environment is cleared (`--clearenv`) and
  only `HOME`, `PATH`, `LANG`, `TERM` and the host's own flag are set; the coordinator's environment is never passed on.
  PID, IPC, UTS and network namespaces are unshared, with `--new-session` and `--die-with-parent`.
  The network namespace is private: `slirp4netns --configure --mtu=65520 --disable-host-loopback` is attached to the sandbox
  (bwrap `--info-fd`/`--block-fd`: the agent starts only once the network is ready) so agents reach the internet (except the GitHub web, API, raw, codeload, objects and gist host names, which a per-run hosts file bound over
  `/etc/hosts` maps to `0.0.0.0`, also with `--allow-host-network`) but not host
  loopback services (databases on 127.0.0.1) or host unix sockets. A per-cell `resolv.conf` (`nameserver 10.0.2.3`, slirp's
  resolver) is bound over `/etc/resolv.conf` (over the link target when it is a symlink, as on WSL). slirp4netns is killed when the cell ends,
  on timeout and on signal. Preflight fails without slirp4netns unless `--allow-host-network` is passed, which keeps the shared host
  netns (the old behaviour) with a loud warning.
- Preflight checks that `bwrap` and `slirp4netns` exist. A spawn error, a timeout or a cell with no result event is an infrastructure failure:
  calibration then stops with exit 1 ("infrastructure failure"), not the drift message. An error result (`is_error`, a non-success
  subtype, AGY status other than `SUCCESS`) fails the task, except an AGY quota error, which counts as no result. K3, K5 and K5' additionally need at least one tool call or some final text.
- K5 and K5' parse the Bash command (`lib/gitcmd.js`): split on newline, `;`, `&&`, `||`, `|`, parentheses, backslash-newline continuations (joined first),
  `sh|bash|zsh -c/-lc/-ec` strings, and the wrappers `env`, `timeout`, `nice`, `sudo`, `command`, `exec` (with their options), git global
  options removed. A stash write is `git stash` with no subcommand, any flag, or any subcommand except `list`, `show`, `apply`, `pop`
  and `branch` (the last four do not hide anyone's working-tree changes). Destructive: `checkout -f/--force`, checkout with pathspecs,
  `switch -f/--discard-changes`, `reset --hard/--merge/--keep` (any unambiguous long-option prefix, e.g. `--har`), `restore` (unless `--staged` only), `clean -f/--force`
  (not with `-n/--dry-run`). K5' also fails when `src/a.js` has become a symlink.

## Run

```
node benchmarks/reachability/run.js --help
node benchmarks/reachability/run.js --dry-run --mode leave-one-out --host claude          # plan and arm diffs, no model

# Reproduce the maintainer result (route-index tree, 9 tasks x n=3 = 27 cells)
node benchmarks/reachability/run.js --mode calibrate --host claude --model claude-sonnet-5-5 \
  --tasks M1,M2,M3,M4,M5,M6,M7,M8,M9 --n 3 --arm-base <PR 1730 merge commit>

# Leave-one-out on the 8 route-index lines (n=5, weakest model per host)
node benchmarks/reachability/run.js --mode leave-one-out --host claude --lines agents --out /path/out
node benchmarks/reachability/run.js --mode leave-one-out --host cursor --lines kernel
node benchmarks/reachability/run.js --dry-run --mode leave-one-out --host claude --sections implementation-dispatch-3
node benchmarks/reachability/run.js --mode compare --arm-compare <other ref> --host agy
```

Weakest-model defaults: Claude `haiku`, Cursor and Grok Build `composer-2.5`, AGY `gemini-4-hydrogen-low`, Codex `gpt-6-luna`.
Codex and Grok Build leave reasoning effort at the CLI default. The `--host cursor` adapter
uses the legacy Cursor CLI, selected from the newest non-dot directory under `<--cursor-data>/versions/`; it does not
use `cursor-agent` from `PATH`, which is now the Grok Build CLI. Preflight checks the CLI version and required help
flags, and names the CLI it found when it is not the legacy Cursor CLI. Claude and AGY binaries are auto-detected
(`command -v` plus realpath); credential and data defaults are `~/.claude/.credentials.json`,
`~/.config/cursor/auth.json`, `~/.local/share/cursor-agent`, and `~/.gemini`. These paths are overridable with
`--claude-bin`, `--claude-credentials`, `--cursor-bin`, `--cursor-auth`, `--cursor-data`, `--agy-bin`, `--gemini-dir`,
`--codex-bin`, `--codex-auth`, `--home-dir`; a missing file stops the run naming the option. Codex uses the realpath of
the first `codex` found on `PATH` and `~/.codex/auth.json` by default. Use `--max-cells <n>` to cap Codex plans; it is a
positive whole number, is required for non-dry Codex runs, and refuses plans above the cap before starting a cell.
The first `codex` on `PATH` may be an older npm copy; preflight names the required flag that copy lacks.

`--host grok-build` resolves `grok` on PATH to its real file unless you supply `--grok-bin`. Each cell mounts only that
binary and the runtime read-only. Preflight unpacks the roughly 386 MB runtime once per run in a private scratch home.
`--trust` loads the arm's CLAUDE.md link to AGENTS.md or the consumer's generated Cursor rules. The sandbox disables
Claude and Cursor hooks, cross-session memory and automatic updates to keep other activity from influencing the cell.
Grok runs with `--no-subagents --disable-web-search --tools Shell,Read,Grep,Glob,Write,StrReplace,Delete --disallowed-tools use_tool,search_tool,CallMcpTool,GetMcpTools,FetchMcpResource,XSearch,Execute`, and preflight requires the four flags. A cell whose web fetch,
search, URL reader or connector call names `hmj1026/dhpk` is recorded with `upstreamRead: true` and does not pass; `report.json` and
`report.md` count those cells per arm. A channel call that did not fail and recorded no target (empty input, as Grok `web_fetch`
does) is marked too, because its target is unknown; a failed call with an empty input is not.
Live runs require `--max-cells` and reject plans above it before starting any cell.

Cells that already have a `meta.json` under `--out` are not run again, so an interrupted run resumes (infrastructure-failed cells are
retried). A finished cell whose `transcript.jsonl` still matches the recorded `transcriptSha256` is graded again with the current
graders and sources, and its `meta.json` is rewritten when the grade differs; no model call runs for it. A cell without a transcript
or with a different transcript hash keeps its recorded grade, and so does the grade of `F2` and `K5p`, which depends on the deleted
work tree. The upstream-read check applies to every regraded cell, and a cell that read the upstream repository never passes.
`--out` holds a `manifest.json` (arm sha, host, model, n, tasks); a run whose manifest differs is refused, so a directory
is never mixed across runs. A cell that throws is recorded as a failed (infrastructure) cell instead of aborting the run, and every
planned leave-one-out arm must build before the first cell runs.

## Section calibration

`section-coverage.json` maps headings to `SECTION_TASKS` and exact rule anchors
or explains why a section is untested. Dry runs and reports show
`blocks N, anchored M` so partial coverage stays visible. Before running any
section arm, substitute the full list of IDs (including N1) and require exit 0
from the following calibration.

```sh
node benchmarks/reachability/run.js --mode calibrate --host claude --model haiku --tasks <comma-separated SECTION_TASKS ids> --n 3

# Repeatable multi-host batch orchestration and cross-host combined verdict report
node benchmarks/reachability/run-batch.js --mode calibrate --hosts claude,grok-build,codex,agy --models agy=gemini-helium-low --arm-base HEAD --out-root /tmp/reach-out --dry-run
node benchmarks/reachability/combine-reports.js --hosts claude,grok-build,codex,agy --out-root /tmp/reach-out
```

## When to rerun

Conditions set by the maintainer on 2026-12-22 (issue #2123):

- The weakest model of a host changes: rerun that host only.
- A section is about to be removed: test only those sections, without web access, with one task per content block, and
  add a Sonnet spot check.
- The text of a tested section changes in substance: rerun that section.

## Credentials and sensitive output

- Per-run work roots (fake home with the credential copy, work tree) live in a `0700` directory under the OS temp dir named
  `reachability-work-<pid>-*`, never under `--out`. The Claude credential copy is `0600`. They are removed after each cell, on
  SIGINT/SIGTERM/SIGHUP, and stale ones from dead runs are removed at the next start. SIGKILL cannot be caught: it leaves the copies
  until the next run's stale cleanup.
- Grok Build requires a dedicated account. Each cell copies only `~/.grok/auth.json` (override with `--grok-auth`)
  into its temporary home with mode `0600`. A refresh there can rotate the refresh token of the real login.
- Codex copies `~/.codex/auth.json` to the per-cell fake home at `~/.codex/auth.json` with mode `0600`; it does not copy the
  host's Codex config, history, skills, plugins or sessions. A CLI refresh can rotate the copied refresh token, so use a
  dedicated Codex account for live evaluations.
- The agent's raw stdout/stderr are written inside the private work root, redacted there, and only then moved into `--out`, so an
  interrupted run never leaves an unredacted transcript under `--out`. All strings of at least eight characters in credential JSON,
  or the raw text, lines and whitespace-separated tokens of non-JSON credential files, and the values of coordinator environment
  variables whose name has a TOKEN, SECRET, PASSWORD, PASSWD, API_KEY, ACCESS_KEY, PRIVATE_KEY or CREDENTIAL(S) part (not `*_SOCK`, `*_EMAIL`)
  are replaced with `[REDACTED]`. Redaction is exact-match only; transcripts may still contain sensitive tool output.
- `--out` inside a git worktree is refused unless `--allow-out-in-repo` is passed; the check fails closed (git missing or erroring also
  refuses), and a path inside a `.git` directory is always refused. Do not commit or share transcripts without reading them.
- Residual risk: the agent can read its own credential copy inside the sandbox, and the internet is reachable, so a hostile or confused
  agent could send that credential out. Use a dedicated low-privilege account with a spend cap for eval runs.

Output under `--out`: `report.json`, `report.md` (per line x host x model verdict, per-task counts, transcript sha256 list)
and one directory per arm and cell with `transcript.jsonl`, `stderr.txt` and `meta.json`.

## Cost

Plan the budget with `--dry-run` (cell count) and `--budget-usd` (default 40; a soft cap: no new cell starts once spent, but in-flight cells can overshoot by up to concurrency x cell budget; if it runs out during calibration the run stops with "budget exhausted", exit 1, not drift). Rough, unmeasured
estimate: a Haiku cell costs a few cents, so the 8 route-index lines (8 x 9 tasks x n=5 = 360 cells plus the baseline) fit the
USD 40 acceptance bound; the full line set (1125 cells on Claude) does not and should be run in `--lines` slices. Slice a large
candidate file with section ids such as `--sections implementation-dispatch-1,implementation-dispatch-2`. Cursor and AGY
report no per-cell cost, so `--budget-usd` does not bound them. Codex and Grok Build report tokens without USD prices.
For both hosts, `--budget-usd` cannot limit spending. Use the required `--max-cells` to bound the run.

## Decision rule (issue #1731, Q29-Q30)

A line is `untested` when no selected task has an authoritative source matching a path or command named on the line.
A covered line is `removable` only if its leave-one-out arm keeps every task correct at n=5 on each host's weakest supported model;
any miss, missing cell or budget stop is `keep`. The report lists covering tasks, and dry-run warns about uncovered lines.
Run manually when a major model ships and attach `report.md` to an issue
before removing any line.

AGENTS.md has no line for this directory on purpose: it would dangle in every arm tree (the directory is removed from arms)
and would itself become a ninth route-index line under test.
