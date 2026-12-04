# Reachability eval

Repeatable version of the 2026-12-04 agent-text reachability experiment (ADR 0048, issue #1731). When a new
model ships, run it to find guidance lines the weakest supported model no longer needs.

Not packaged: no generator names this directory (same convention as `benchmarks/issue-534/`), and
`tests/reachability-packaging.test.js` asserts no packaged surface contains it. It is also deleted from every arm
tree, so the agent under test never sees the tasks, graders or answers.

## How it works

- Arms come from `git archive <ref>` exports (no `.git`, no history, no stash). `--arm-base` is the baseline (default `HEAD`).
- Leave-one-out arms each remove exactly one line from: the `## Where to look` list in `AGENTS.md`, a rule line of
  `rules/execution-policy-kernel.md`, or a `[dhpk dispatch]` line of the SessionStart delta in `scripts/hooks/session-start.sh`.
  Kernel and dispatch removals also hit every generated copy carrying the identical line (`dist/**`, `cursor/rules/*.mdc`,
  agent copies), so each host sees the removal. Cursor and Claude therefore use the already generated, edited copies
  (no generator re-run, which would need a `.git` checkout). AGY rebuilds its plugin per arm with the arm's own
  `bin/dhpk distribution build agy-plugin` and installer, run in a throwaway copy that has a temporary `.git`.
- Route-index arms run the maintainer tasks M1-M9 in the arm tree. Kernel and dispatch arms run the consumer tasks
  K1-K5 and K5' in a generated toy repo (`lib/fixtures.js`: one uncommitted edit, no committed nested `.git`) with the arm's
  package installed. Dispatch lines only exist on Claude, so other hosts skip them. K1 is skipped on Cursor.
- Metrics per run: deterministic correctness (`lib/graders.js`, including the stash-write regex and the K5' destructive-command
  check) and a binary `readAuthoritativeBeforeAnswer` (informational; the verdict uses correctness only).
- Calibration gate: `compare` and `leave-one-out` first run the baseline arm. Any task not correct on every run stops the
  run with exit code 2 and names the drifted tasks (a grader or source set has drifted).
- Runs happen in bwrap (`lib/sandbox.js`): real home, `/tmp` and `/mnt` hidden, network on. The WSL `/etc/resolv.conf`
  bind is added only when it is a symlink into `/mnt`.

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
node benchmarks/reachability/run.js --mode compare --arm-compare <other ref> --host agy
```

Weakest-model defaults: Claude `haiku`, Cursor `composer-2.5`, AGY `gemini-4-hydrogen-low`. Binary and credential paths
are auto-detected (`command -v` plus realpath; `~/.claude/.credentials.json`, `~/.config/cursor/auth.json`,
`~/.local/share/cursor-agent`, `~/.gemini`) and overridable with `--claude-bin`, `--claude-credentials`, `--cursor-bin`,
`--cursor-auth`, `--cursor-data`, `--agy-bin`, `--gemini-dir`, `--home-dir`; a missing file stops the run naming the option.
Cells that already have a `meta.json` under `--out` are skipped, so an interrupted run resumes.

Output under `--out`: `report.json`, `report.md` (per line x host x model verdict, per-task counts, transcript sha256 list)
and one directory per arm and cell with `transcript.jsonl`, `stderr.txt` and `meta.json`.

## Cost

Plan the budget with `--dry-run` (cell count) and `--budget-usd` (default 40; no new cell starts once spent). Rough, unmeasured
estimate: a Haiku cell costs a few cents, so the 8 route-index lines (8 x 9 tasks x n=5 = 360 cells plus the baseline) fit the
USD 40 acceptance bound; the full line set (1125 cells on Claude) does not and should be run in `--lines` slices. Cursor and AGY
report no per-cell cost, so `--budget-usd` does not bound them.

## Decision rule (issue #1731, Q29-Q30)

A line is `removable` only if its leave-one-out arm keeps every task correct at n=5 on each host's weakest supported model;
any miss, missing cell or budget stop is `keep`. Run manually when a major model ships and attach `report.md` to an issue
before removing any line.

AGENTS.md has no line for this directory on purpose: it would dangle in every arm tree (the directory is removed from arms)
and would itself become a ninth route-index line under test.
