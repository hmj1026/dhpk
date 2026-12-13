# CI test selection

- New test files need no registration: `tests/run-all.js` discovers every `tests/**/*.test.js` except `_lib/` and `on-demand/`; a top-level `tests/*.test.js` must `require('./_lib/tinytest')` and call `run('<suite-name>')` as a statement so `run-all` finds its summary line, which `npm run validate:js-guardrails` checks statically.
- CLI workspace checks that need Git history or filesystem fixtures belong in a top-level `tests/<command>.test.js`; create temporary repositories and workspaces inside the test rather than adding persistent fixtures.
- `scripts/ci/ci-plan.js` decides jobs and tests per change. A PR body may carry exactly one fenced `dhpk-ci-classification` JSON block declaring each changed path's kind.
- A missing or invalid declaration produces the full plan: all jobs, all tests.
