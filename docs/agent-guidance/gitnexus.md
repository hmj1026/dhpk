# GitNexus Recovery & Exploration

Exploration order: `cx` for single-file outlines/definitions → `gitnexus` (`query`/`context`/`impact`) for cross-file call graphs → `Grep`/`Read` for literals, prose, or confirmed unresolved symbols.

## Recovery

When `impact`, `context`, or `detect_changes` returns not found, `UNKNOWN`, `partial: true`, `truncated: true`, or a storage/version error:

1. **Confirm index freshness & CLI version** (bounded to 1 retry):
   - Compare `node .gitnexus/run.cjs --version` against installed package/MCP versions; storage version mismatches require rebuilding with matching version.
   - Pass explicit `--repo .` when multiple repositories exist in the GitNexus registry.
2. **Rebuild stale or corrupted index**:
   - Standard refresh: `node .gitnexus/run.cjs analyze --skip-agents-md --skip-skills`
   - If `@ladybugdb/core` reports DB corruption, rebuild cleanly with `node .gitnexus/run.cjs analyze --force --no-parse-cache --skip-agents-md --skip-skills`, then send one serial MCP request before parallel calls.
   - Never bootstrap via `npx` on npm 11 (#1939); use `bunx` or `pnpm dlx`.
3. **Bounded diagnosis for source-present symbols**:
   - Confirm the symbol exists in source with `cx` or `Grep`.
   - If the index is current and the symbol still returns `UNKNOWN` or empty callers (e.g., plain-object property access, dynamic dispatch, cross-language calls), treat it as unresolved and confirm callers manually with `Grep`.
   - Note: `VECTOR` search may lag or be unavailable; BM25 keyword queries still operate when embeddings are absent.
   - Report compact impact output: target, risk level, direct caller count, affected processes, and whether fallback text confirmation was required.
