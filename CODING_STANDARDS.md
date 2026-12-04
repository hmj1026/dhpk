# Coding Standards

Reviewer judgment checks that automated validators (`npm run validate`, `npm run check:generated`) cannot decide mechanically. Apply only to the changed surface.

## Distribution & consumer evidence

- Reject undeclared physical-source overlap across packages, but do not classify an inventory-attested runtime-support overlay as a collision.
- Consumer adapters must receive authoritative inventory context and fail closed when it is missing, without turning declared runtime support into a structural failure.
- Keep structural package validation and consumer-runtime evidence strictly separate: an unavailable runtime is never static `PASS`.

## Read-only planners over untrusted disk state

Mark modules observing consumer-owned disk state with `// dhpk:read-only-planner` (`scripts/ci/validate-js-guardrails.js` enforces no `readFileSync`, no writes/spawns, and `openSync` paired with `O_NOFOLLOW` + `fstatSync`). Reviewers verify the semantic invariants:

- Every failure path returns a `BLOCKED` result with a stable error code instead of throwing; free-text detail excludes absolute paths and raw filesystem errors.
- Incomplete inspection reports an explicit unknown state (e.g., `RECOVERY_UNKNOWN`), never clean.
- Non-`READY` results carry preserve-only actions; no path carries both removal and preserve.
- Bound per-call work with named byte, entry, file-count, and per-file caps.
- Treat on-disk receipt ownership as an unverified claim that the executor re-checks before mutating.

## Tests & specs

- Apply the rejection checklist in `skills/tdd-workflow/references/tests.md` to every added or rewritten assertion; passing tautological tests are not coverage.
- Add tests to the existing contract-owner suite unless isolation or shard balance justifies a new `tests/*.test.js` file; share expensive setup via `tests/_lib/`.
- Delete a test only when another `tests/run-all.js` test owns its contract and before/after line and branch coverage shows no decrease on affected files.
- OpenSpec `MODIFIED` deltas replace the full requirement; reject deltas that silently drop retained scenarios or headings.
- Update OpenSpec progress records in place (one current-status entry per task; superseded history stays in evidence files).
- Commit messages describe only the change with zero author/tool/agent/model attribution (`node scripts/ci/validate-agent-guidance.js --check-commits origin/develop..HEAD`).
