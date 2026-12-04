# CI test selection

- New test files need no registration: `tests/run-all.js` discovers every `tests/**/*.test.js` except `_lib/` and `on-demand/`.
- `scripts/ci/ci-plan.js` decides jobs and tests per change. A PR body may carry exactly one fenced `dhpk-ci-classification` JSON block declaring each changed path's kind.
- A missing or invalid declaration produces the full plan: all jobs, all tests.
