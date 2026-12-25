# dhpk

Node.js (`>=24`) CommonJS repository whose root `package.json` declares no dependencies or devDependencies; dev tooling lives in `tools/*` workspaces. `CLAUDE.md` and `codex/AGENTS.md` are relative symlinks to this file.

In a fresh worktree, run `npm ci --workspace=tools/typecheck --workspace=tools/markdown-lint --ignore-scripts` once before verification.

1. While editing, run `node tests/<name>.test.js`.
2. Before handoff, run `node tests/run-all.js $(node scripts/maintainer/related-tests.js --base origin/develop)` and `npm run validate`. Selection is heuristic. An empty selection runs the full suite.
3. Use the CI full suite on the PR head (plan mode `full`) as merge evidence. A `light` plan runs no tests.

- Run the full suite locally with `DHPK_TEST_JOBS=2 npm test`.
- Regenerate projections after editing canonical `skills/`, `agents/`, `rules/`, `modules/`, or `manifests/`: `npm run gen:fixpoint && npm run check:generated`
- Branch target is `develop`
- Another session may share this checkout and switch its branch; re-check the current branch before any git write
- Issue, label, or close work: follow `docs/maintainer/issue-tracker.md`
- Promote recurring failures into code, types, validators, or tests rather than adding prose

## Where to look

- Renaming or editing a symbol, or the code-intelligence index: `skills/code-trace/references/select-tool/gitnexus-runbook.md`
- Delivering a branch to develop: `node scripts/maintainer/delivery-run.js --help`, `node scripts/maintainer/delivery-gate.js --help`
- Verifying a worker handoff: `node scripts/cli-dispatch/verify-handoff.js --help`
- CI test selection and new test files: `docs/maintainer/ci-test-selection.md`
- Delivering several issues as one batch: `docs/maintainer/batch-issue-delivery.md`
- Release-eligible packages: `docs/maintainer/release-packages.md`
- Domain terms and hard-to-reverse decisions: `GLOSSARY.md`, `docs/adr/`
- Pre-Exec Guard scope and Guard Review boundary: `docs/adr/0037-pre-exec-guards-judge-command-text-only.md`
- Dispatch roles and model tiers: `rules/model-economics.md`, `rules/execution-policy.md`
- Distribution surfaces: `docs/distribution-surfaces.md`
