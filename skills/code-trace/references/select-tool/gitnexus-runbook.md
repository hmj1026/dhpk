# GitNexus runbook

Operating rules for GitNexus `impact`, `detect_changes`, and index recovery.

## Gates

- Pass `--repo .` on every CLI query (`impact`, `context`, `cypher`, `detect-changes`). Another name in `gitnexus list` can be a sibling worktree's older index.
- Run `impact` before editing a function, class, or method; run `detect_changes` before commit. Prose, skill, and guidance edits have no call-graph symbol: skip `impact`, still run `detect_changes`.
- Never rename with find-and-replace; use `rename`.
- Warn on `HIGH` or `CRITICAL` risk before editing.
- `UNKNOWN` risk is not low. An empty caller set can mean unresolvable callers; confirm with a text search.
- `partial` or `truncated` results are not clean; re-run.
- `explain` taint findings need an index built with `analyze --pdg`.

## Reading results

- Large `impact`: `--summary-only` returns counts and risk; `--limit` with `--offset` pages details. State what is omitted.
- Ambiguous target (`UNKNOWN` plus a candidate list): narrow by file path or `target_uid`.
- Sibling worktree hides changes: `detect-changes --scope all` or `--scope compare`; inspect the real diff.

## Index refresh

Refresh without rewriting `AGENTS.md` or installing skills: `npm run index:refresh`. Without `.gitnexus/run.cjs`, bootstrap with `bunx gitnexus@latest analyze --skip-agents-md --skip-skills` (`npx` crashes on npm 11).

## Not found, stale, or corrupt

1. Compare `node .gitnexus/run.cjs --version`, `.gitnexus/meta.json` `runnerIdentity.cliVersion`, and `which -a gitnexus`. On mismatch, put the matching install first on `PATH` and restart the MCP session. Do not rebuild.
2. With matching versions, rebuild once: `node .gitnexus/run.cjs analyze --force --no-parse-cache --skip-agents-md --skip-skills`. Then send one serial MCP request before concurrent ones.
3. Still not found: record `UNKNOWN`, cover the boundary with `cx` and source inspection, and do not refresh again without new evidence.

Allow one refresh and one narrowed query per failure. Coordinate refreshes when others share the index.
