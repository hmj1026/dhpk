# Issue Tracker (`gh`)

GitHub Issues is this repository's issue tracker. Use `gh label list` for the authoritative triage label set; labels never grant write, merge, or release authority, and PRs are not a triage surface.

## Rules

- Always pass multi-line or Markdown bodies via stdin (`gh issue create --body-file - <<'ISSUE_BODY'`), never inline `--body`/`--comment` strings that shells can expand.
- Merging a PR into `develop` does **not** auto-close `Closes #N` issues (only the default branch `main` does); close issues manually only when the task explicitly authorizes it.
- Capture issue snapshots via `node scripts/maintainer/issue-snapshot.js --help`.

## Wayfinder operations

When using `/wayfinder` on this repo: anchor maps on the `wayfinder:map` issue, wire hierarchy via sub-issues and `blocked_by` relationships, query the unblocked frontier before claiming work, and update issue state explicitly upon resolution.
