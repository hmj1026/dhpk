# OpenSpec Authoring

Storage destinations are owned by [docs/README.md](../README.md) (`openspec/specs/` tracked; `openspec/changes/`, `docs/design/`, `docs/evidence/` gitignored; `docs/superpowers/` forbidden by `validate-agent-guidance`). Formatting and strict checks are enforced by `openspec validate --strict --no-interactive`, `npm run gen:fixpoint`, and `tests/format-openspec-specs.test.js`.

## Authoring rules

- External `$openspec-propose` owns proposal authoring; do not require an OpenSpec change for a known-cause bug fix or an already-confirmed spec.
- Define caller-visible behavior, explicit non-goals, and public test seams before implementation; split oversized changes when independent contracts can ship separately.
- Keep `MODIFIED` delta requirements complete (exact heading + every retained scenario); never drop existing scenarios silently.
- Update task progress in place (`tasks.md` / checkpoint); record historical verdicts in local evidence files rather than appending dated paragraphs.
- Archive is a source change: run strict OpenSpec validation, `npm run gen:fixpoint`, and affected contract tests before opening or updating a PR.
