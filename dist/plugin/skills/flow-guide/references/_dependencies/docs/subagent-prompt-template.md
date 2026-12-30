# Subagent prompt template

Cold sub-agents do not inherit the spawning agent's rules or skills. When you spawn a cold sub-agent that will do code exploration or database work, paste the relevant block(s) below into the sub-agent's prompt so it follows the same conventions.

## Standalone task packet (always include for a cold or named-specialist handoff)

The execution policy owns the dispatch parameters. Put the complete task in the
`message` field using this shape; no instruction may depend on parent history.

```text
Working directory: <absolute project or worktree path>

Goal and non-goals:
- Goal: <one concrete outcome>
- Non-goals: <explicit exclusions>

Scope:
- Target role and available tools: <exact role and only tools exposed to this
  recipient for this task>
- Read scope: <paths or systems the agent may inspect>
- Write scope: <exact repo-relative files, or "read-only">
- Supplied context for unavailable tools: <required symbol/caller/graph evidence,
  command output, or source excerpts the recipient cannot obtain; or "none">

Constraints and settled decisions:
- <interfaces, invariants, compatibility limits, and user decisions>

Verification and acceptance:
- <commands or observable pass conditions>

Task identity and evidence:
- Task/attempt id: <stable task id and attempt-specific id>
- Evidence pointers: <required files, artifacts, or prior conclusions>

Output contract:
- <required headings, evidence shape, edited-file report, and terminal status>
- <any pre-existing or unrelated failure claim must cite the resolved merge-base or target-branch SHA, the same command, and a matching failure; otherwise report "cause unverified">
- A handoff receipt uses this JSON object schema:
  {"status": "DONE", "headSha": "<40-character commit SHA>", "files": {"<relative/path>": "<sha256 hex, 64 chars>" | null}}
  `status` must be `"DONE"`; `files` must be a non-empty object; `null` means the file is deleted.
```

## Dispatch sizing and phrasing

Observed in a 7-day dispatch retrospective (2026-10-31, 278 subagent runs; local evidence, unavailable in a fresh checkout):

- One package, spec, or test file per dispatch; split a packet that grows past about 2,500 characters (prompts of 4,000+ characters ran a median 40 turns vs 14).
- Include one runnable verification command for a writer; give a read-only role an observable pass condition. (Dispatches without a command ran nearly twice the turns.)
- Inside the standalone packet, a reviewer dispatch puts the diff and base ref under Scope and the question under Goal; leave verdict vocabulary and artifact writing to the reviewer's agent contract. Prompt-level length caps were exceeded in nearly every observed run, so put a length need in the reviewer contract instead.
- Name the shell when commands will run (for zsh, quote arguments containing globs or `?`); half of exploration tool errors were zsh quoting.
- State rules positively ("edit only the listed files"); back hard bans with hooks or the agent definition rather than repeating them in every prompt.
- For a Fable recipient (tier map: `rules/model-economics.md`), give the goal, constraints, and done criterion rather than a step list; Anthropic's Fable 5.1 migration guidance (as of 2026-10-31) notes that prompts written for earlier models are often too prescriptive and can reduce output quality.
- Send read-only discovery to a read-only discovery role and a live probe to the live-probe role; send writes and command execution to a named writer role rather than a general-purpose agent.

## Pre-existing or unrelated failure claims

Do not attribute a failed verification command to pre-existing or unrelated
behavior using the worker's starting branch `HEAD` as the baseline. A
pre-existing or unrelated failure claim in a worker handoff must cite:

- the resolved merge-base or target-branch SHA (for example,
  `git merge-base origin/develop HEAD` or the resolved target-branch SHA);
- the exact same verification command; and
- a matching failure observed on that baseline.

If comparable evidence on that fixed baseline is missing (for example, the
baseline was not run, ran a different command, or failed differently), report
`cause unverified` instead of calling the failure pre-existing or unrelated.

Example handoff with fixed base-branch evidence:

```text
Verify: node tests/example.test.js → FAIL (1 attempt) — exit 1: AssertionError in test "rejects expired token"
Baseline evidence: merge-base origin/develop (a1b2c3d4e5f6) — `node tests/example.test.js` → FAIL (exit 1: AssertionError in test "rejects expired token"); matches working-tree failure (pre-existing)
```

Example handoff without comparable baseline evidence:

```text
Verify: node tests/example.test.js → FAIL (1 attempt) — exit 1: AssertionError in test "rejects expired token"
Baseline evidence: cause unverified (no comparable run on merge-base or target branch; starting branch HEAD is not a valid baseline)
```

## Recoverable run checkpoint

For dhpk maintainer delivery with an exclusive, recoverable verification run,
run the maintainer `verification-run.js` helper with `--help` for the run subcommands and flags.

For a long verification, update one run-specific record under the ignored
`docs/evidence/` directory when the command starts, when its status changes,
after a source commit, and after PR creation. Keep the same record for the
task/attempt so a resumed agent can recover the exact work state.

```text
Task id:
Attempt id:
Branch:
Source snapshot:
  HEAD:
  Working tree: clean | dirty (<owned changed paths or diff reference>)
Completed:
Pending:
Verification:
  Command:
  Session/process id:
  Log location:
  Status: not started | running | passed | failed | stopped | unknown
Review snapshot:
  Scope and source identity (branch, HEAD, dirty state):
  Reviewer(s), outcomes, and remaining gaps:
PR / CI:
  PR id or status:
  CI run id or status:
Delivery identity (optional; include only when applicable):
  Source S commit:
  Frozen plan path:
  Plan digest/fingerprint:
  Selected surfaces:
  Resolved surfaces:
  Generated commit G:
Next action:
```

For dhpk maintainer runs, store record paths in the ledger and use
`verification-run.js overview --ledger <absolute-file>` from the maintainer
guide to derive verification state. Keep the manual status fields above for
projects without that runner; they are not a second maintainer status store.

On resume, verify the current branch, HEAD, dirty state, and command
session/process identity against the record. If the session cannot be
identified, leave its status `unknown` and do not rerun that command
automatically. The checkpoint reduces recovery cost; it does not diagnose a
backend failure.

## Source-reading guidance (select by capability)

When a task needs source inspection, include only instructions for tools the
recipient can call. The packet author supplies any required inspection results
or source context the recipient cannot obtain. Never ask the recipient to run a
shell command, CX or GitNexus query, repository search, database probe, or
child-agent dispatch unless that capability is available and the task scope
authorizes it. If required evidence is missing and no available tool can obtain
it, the recipient reports that gap.

```
Use only the repository-inspection tools listed for this dispatch and allowed by your role.

- When `cx` is available, prefer `cx overview <file>`,
  `cx definition --name X --from <file>`, and `cx references --name X` for
  symbol-level source inspection.
- When `cx` reports `failed to open database`, treat it as unavailable for the
  rest of the task and use `rg` plus file reads at the first failure. Do not
  retry, ask for more sandbox access, or count it as a failed attempt.
- When GitNexus is available and project policy requires graph analysis, run
  `impact({target, direction: "upstream"})` before editing an existing symbol.
  The packet supplies the result when the recipient cannot run it; preserve an
  `UNKNOWN` result and its text-search confirmation as unresolved evidence.
- Use repository search and file-reading tools only when they are exposed to
  this recipient. Supply definitions, callers, relevant paths, or excerpts when
  the recipient cannot inspect them directly.
- Run shell commands only through a declared command tool. Dispatch children
  only when a child-agent tool is exposed and delegation is authorized.

Avoid reading a large file to find one function or searching for a symbol
definition in plain text when `cx` is available. Do not require unavailable
tools; report missing evidence instead.

Report results in the standard shape:
  Conclusion → Changed files → Verification → Risks/Open questions
```

## Progressive references (select, do not preload)

The packet is a context boundary, not a copy of the parent session or the
entire skill body. Add only the references required by the requested phase:

```text
Phase: <explore | red | green | review | verify>
References:
- <repo-relative reference path or selector>
Load rule: <one sentence describing why each reference is needed>
```

For a GREEN implementation (the implementation phase after a failing RED
test) or a test scaffold, select the matching TDD (test-driven development)
reference and omit the full TDD teaching body. For a review, select the
relevant standards and evidence references only. A worker must report
`DISPATCH_PACKET_INCOMPLETE` when the packet has no phase, reference selector,
or verification contract; it must not infer missing context from parent
history.

## DB-access boilerplate (database scope + available recipient capability)

```
You are working with a relational database via the project's Repository layer.

Conventions:
- All SQL lives in Repositories. Controller / Service / trait MUST NOT call
  `Yii::app()->db->createCommand()` or build SQL strings directly.
- Prefer `$repo->queryBuilder()` chains over raw `createCommand()`.
- `queryRow()` returns `false` on miss (not null) — check with `!$result`.
- IN clauses: `CDbCriteria::addInCondition('col', $ids)` — never string
  interpolation.
- Bind parameters: `$cmd->bindParam(':id', $id, PDO::PARAM_INT)`.

Before designing any new query, use an available command/search tool to locate
existing table usage:
  grep -rl "<target_table>" <repository-dir>   # adjust path to your project's repository layer

If you do not have a command/search tool, the packet author must provide the
matching repository references and search results so you can inspect existing
usage first.

If the project enables a different framework module (not yii-1.1), substitute
the project's repository convention. The above is the dhpk yii-1.1 baseline.
```

## GitNexus append-only exemption (when required and available)

```
You may skip `gitnexus_impact` only when ALL of these hold:
- Adding a new function/method/class without touching existing symbols
- Not changing any existing signature, body, PHPDoc, or typehint
- Not changing any module-level state (imports, top-level constants)

State "append-only — gitnexus_impact skipped" in your plan or commit message.
```
