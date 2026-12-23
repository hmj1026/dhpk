# CI test selection

- Each new default test file needs a duration entry in `tests/_lib/test-durations.json`. Enter a positive locally measured duration in seconds if CI results are unavailable. `tests/run-all.js` discovers every `tests/**/*.test.js` except `_lib/` and `on-demand/`; a top-level `tests/*.test.js` must `require('./_lib/tinytest')` and call `run('<suite-name>')` as a statement so `run-all` finds its summary line, which `npm run validate:js-guardrails` checks statically.
- CLI workspace checks that need Git history or filesystem fixtures belong in a top-level `tests/<command>.test.js`; create temporary repositories and workspaces inside the test rather than adding persistent fixtures.
- Each test file has a 10 s duration budget (`BUDGET_SECONDS` in `scripts/lib/test-schedule.js`); `npm run validate:test-durations` and shard verification report `over-budget` for a slower file.
- A file that must exceed the budget needs an entry with a non-empty reason in `tests/_lib/slow-test-allowlist.json`; delete the entry once the file is back under 10 s.
- Shard verification (`scripts/ci/verify-test-shards.js`) fails a pull request when one test case takes more than 60 s after division by the slow ratio of the other files in its shard (at least 1), and only warns when a whole file takes more than 90 s; a release run only warns for both. Time spent in a shared hook batch counts for the file, not for a case.
- Refresh `tests/_lib/test-durations.json` with `node scripts/ci/regenerate-test-durations.js --run <run-id>`, using a completed full `CI` run on `hmj1026/dhpk` whose shard evidence is complete and whose test files all passed; a failing duration-table check on that run does not disqualify it.
- Put logic assertions behind an in-process seam (an exported function) and keep subprocess or git use for entry contracts, so most test files stay fast.
- A test file that reads the real `dist/on-demand` packages needs the header line `// dhpk:requires-on-demand-packages`, so that a partial `run-all` builds them first.
- Seeded property checks with shrinking use `check` from `tests/_lib/property.js`.
