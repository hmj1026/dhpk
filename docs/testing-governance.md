# Testing Governance

Routing mechanics, shard partition math, and env flags live in `scripts/lib/ci-plan.js`, `scripts/ci/verify-test-shards.js`, `tests/run-all.js`, and `package.json`. This file states only testing judgment policy.

## What to test

- Test meaningful caller-visible behavior and public seams; do not invent a universal line-coverage percentage or test-count target (`npm run coverage` is a local diagnostic).
- Prefer testing shared behavior once in its owner suite over copying setup across files.
- Live prose is reviewed by humans, not asserted word-for-word by tests; use `// dhpk:runtime-guidance-test` (`scripts/ci/validate-js-guardrails.js`) for runtime-guidance suites that exercise parsers or behavior rather than raw file reads.

## Classification and scoped CI

- PRs using scoped routing include one `dhpk-ci-classification` JSON block (`scripts/ci/ci-plan.js --help`); reviewers must semantically verify `wording` claims so behavior changes do not slip into light CI.
- Run `consumer-gate` or Host runtime checks when changing installer adapters, package layouts, or Host runtime contracts; Linux `PASS` never substitutes for macOS Darwin `PASS` (classify every new `tests/install-*.test.js` or `tests/*-darwin.test.js` in `tests/_lib/macos-installer-files.js`, enforced by `validate-agent-guidance`).
- Local full-suite runs: `DHPK_TEST_JOBS=2 DHPK_TEST_PROGRESS=1 npm test` (or `npm run test:gate`). Reuse valid local `npm test` evidence on an unchanged HEAD instead of starting a second full suite; report local checks, scoped checks, and Hosted CI separately.
- No OSV dependency scanning or `zizmor` is configured because `dhpk` is zero-runtime-dependency and workflow policy is enforced by `scripts/ci/validate-workflow-policy.js`.
- For release acceptance rules, see [docs/agent-guidance/plugin-development.md](agent-guidance/plugin-development.md#release-acceptance).
