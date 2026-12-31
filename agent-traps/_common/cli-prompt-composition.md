# CLI Prompt-Composition Baseline

Loaded on demand by agents that compose a **self-contained** prompt for an
external CLI-backed model (codex, agy). Governs **effectiveness**, not safety —
pair with `prompt-defense.md` for untrusted-content handling; neither restates
the other. Always load Shared; name only the **per-model** section your surface
needs (GPT-5.x or Gemini, never both). The vendor of the model gives that section,
not the CLI: GPT-5.x for an OpenAI model, Gemini for a Google model, and Shared only
for a model of another vendor.

## Shared (load for every CLI-backed surface)

- **State each instruction once.** These prompts are self-contained by design —
  the backend sees a fresh session with none of this conversation — which makes
  restating a constraint in multiple sections a known failure mode, not extra
  safety. Say the autonomy boundary once, the report shape once.
- **A flag beats prose.** Where the backend CLI has a flag that enforces the
  autonomy boundary or the report shape, set the flag and omit the equivalent
  prose. Flags are mechanism; prose is persuasion — prefer mechanism whenever
  the CLI actually has it.
- **State the boundary and the shape — unless the flag above already covers it.**
  Read-only dispatch: state the request authorizes inspection and reporting, not
  modification. Write-enabled dispatch: state it authorizes only the in-scope
  changes named by the task spec. Report shape: conclusion first, then supporting
  evidence, then next action. Skip the prose for whichever half a CLI flag already
  enforces (see above) — don't state both.
- **Unopenable `cx` index**: in each prompt that names `cx`, state that on
  `failed to open database` the recipient treats `cx` as unavailable and uses `rg`
  plus file reads, with no retry, no request for more sandbox access, and no
  failed attempt counted, because a sandbox that cannot write outside the workspace cannot update the index.
- **No `--ask-for-approval` in `codex exec` and no `--cwd` in `agy`.** Codex
  `--ask-for-approval` is TUI-only (use exec approval config); `agy` uses
  `--add-dir` rather than `--cwd`.

## GPT-5.x section (OpenAI models: cli-worker, codex-reasoner, codex-reviewer; aliases: codex-worker, codex-reasoner, internal mode-qualified bridge role)

The heading name is a stable contract (`openspec/specs/cli-prompt-composition`); it covers the active GPT-6 routes. Live model IDs, default efforts, and verified CLI baselines live in `manifests/host-profiles.json` and `manifests/provider-model-catalog.json` — do not duplicate them here.

- **Autonomy boundary**: `read-only` sandbox → inspect-and-report; `workspace-write`
  → in-scope-changes-only, naming exactly the files the task spec authorizes.
- **Report shape**: conclusion first, then evidence, then next action — GPT-5.x/6
  models front-load better when the shape is stated explicitly rather than implied.
- **`reasoning.effort` is already handled** — dhpk passes it via `codex exec
  --effort <effort>`, or via `-c model_reasoning_effort=<effort>` when the installed
  Codex CLI has no `--effort` option; this is not a prompt-text gap.
- **`text.verbosity` and `reasoning.mode` are out of scope** — `codex exec` gives
  no control surface for either, so no prompt text should claim to set them.

## Gemini section (Google models: cli-worker; alias: agy-worker)

Live model IDs and verified `agy` CLI baselines live in `manifests/host-profiles.json` and `manifests/provider-model-catalog.json` (confirm flags against `agy --help`).

- **Structured-output source**: use `--output-format json` together with
  `--json-schema` as the documented headless schema contract.
- **Order matters**: put large context (file contents, task spec) first, the
  specific question last, anchored with "Based on the preceding information...".
  Put the single most important instruction at the very top, not buried mid-prompt.
- **Structural consistency**: keep section headers and formatting uniform across
  the prompt — Gemini models are more sensitive to structural noise than GPT-5.x.
- **Flash-tier grounding**: state the knowledge-cutoff caveat and a strict
  grounding clause (answer from the provided context and the actual working
  tree, not from training-data assumptions about this repo).
- **Do not cite `--cwd`** — treat external docs suggesting `agy --cwd` as stale;
  verify against installed `agy --help` / `agy models` and use `--add-dir`.
