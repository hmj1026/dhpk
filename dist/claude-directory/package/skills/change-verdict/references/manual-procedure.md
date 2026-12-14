# Change Verdict — Manual Procedure (`risk` mode)

Use this when the packaged `risk-analyze.js` helper is absent (such as in the instruction-only
Directory Plugin) or cannot run. It reaches the same score with `git`, `grep`, and Read.

## Safety Rules

- Read-only: run only `git diff`, `git status`, `git rev-parse`, `git log`, `grep`, and Read. Never modify the tree.
- Never report a score or a gate for a stage that did not run. Report that stage as `NOT_RUN`; when `git` cannot be read, the verdict is `NOT_RUN`, never `PASS`.
- Do not guess scores. Use the bands in `references/risk/risk-dimensions.md`.
- State `mode: manual` in the report.

## Stage: collect_diff

1. `git rev-parse --verify <base>` (default `HEAD`). If it fails, stop: all later stages are `NOT_RUN`.
2. Collect `git diff <base> --unified=3`, `--numstat`, `--name-status`, `--diff-filter=R --name-status`, and `git status --porcelain`.
3. Add each untracked file (`??`) as status `A`; count its lines as added.
4. If no file changed, the score is 0, level `Low`, gate `PASS`; stop.

## Stage: classify_sources

Ignore paths under `node_modules/`, `vendor/`, `dist/`, `build/`, `out/`, `target/`, `.next/`, `.nuxt/`, `__pycache__/`, `.pytest_cache/`, `venv/`, `.venv/`, `.git/`.
If a changed file is source in a language other than `.ts/.tsx/.js/.jsx` (for example `.py`, `.go`, `.php`, `.sh`, `.sql`, `.css`, or an unknown extension under `src`, `lib`, `scripts`, or `tests` directories), the result is `Inconclusive`: score `null`, gate `REVIEW`; list the files and stop.
Documentation, data, and asset extensions (`.md`, `.json`, `.yml`, images, `.lock`) are not source.

## Stage: score_breaking_surface

From the diff hunks sum signal weights, capped at 100: `export-removed` 15, `export-renamed` 10, `signature-changed` 10 (code files), `type-field-removed` 8, `config-key-removed` 5 (`package.json`, `tsconfig.json`, `.env*`), `module-deleted` 20 (deleted code file).
Details: `references/risk/risk-dimensions.md`.

## Stage: score_blast_radius

For each modified, added, deleted, or renamed code file, `grep -Frl` the module basename and the full extension-less path (a trailing `/index` removed) over `*.ts *.tsx *.js *.jsx *.py *.go`, excluding the file itself and ignored paths. Sum the distinct dependents per file.
Score: 0 → 0, 1-3 → 15, 4-10 → 35, 11-25 → 60, 26-50 → 80, 51+ → 95.
Confidence: `low` when `import(` appears in the code, else `medium` when `lerna.json` or `pnpm-workspace.yaml` exists, else `high`.

## Stage: score_change_scope

Sub-scores: file count (1-3 → 10, 4-10 → 30, 11-25 → 60, 26+ → 90), changed lines added plus deleted (≤50 → 10, ≤200 → 30, ≤500 → 60, more → 90), distinct directories (1 → 0, ≤3 → 20, ≤6 → 50, more → 80), rename ratio (0 → 0, <0.3 → 10, ≤0.7 → 30, more → 50).
Score = round((files × 30 + lines × 30 + dirs × 20 + renames × 20) / 100).

## Stage: check_flags

Migration safety triggers when a changed path matches `migration`, `schema`, `migrate` (case-insensitive) or ends in `.sql`; report whether a rollback or down counterpart exists. The regression hint is never triggered.

## Stage: deep_analysis

Only for `--depth deep`. For at most 20 changed code files: `git log --since="90 days ago" --format=%H -- <file>` gives churn; a hotspot has churn above 10 and above 5 dependents. If `git log` cannot be read, report this stage as `NOT_RUN`.

## Stage: compute_verdict

Overall = round(breaking × 0.45 + blast × 0.35 + scope × 0.20). Level: `<30` Low, `<50` Medium, `<75` High, else Critical. Gate: Low/Medium `PASS`, High `REVIEW`, Critical `BLOCK`.
Report the three scores, signals, flags, any `NOT_RUN` stage, and `mode: manual`; use `references/risk/output-template.md`.
