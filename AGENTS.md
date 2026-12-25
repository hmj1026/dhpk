# dhpk

Node.js (`>=24`) CommonJS repository whose root `package.json` declares no dependencies or devDependencies; dev tooling lives in `tools/*` workspaces. `CLAUDE.md` and `codex/AGENTS.md` are relative symlinks to this file.

In a fresh worktree, run `npm ci --workspace=tools/typecheck --workspace=tools/markdown-lint --ignore-scripts` once before verification.

1. While editing, run `node tests/<name>.test.js`.
2. Before handoff, run `node tests/run-all.js $(node scripts/maintainer/related-tests.js --base origin/develop)` and `npm run validate`. Selection is heuristic. An empty selection runs the full suite.
3. Use the CI full suite on the PR head (plan mode `full`) as merge evidence. A `light` plan runs no tests.

- Run the full suite locally with `DHPK_TEST_JOBS=2 npm test`.
- Regenerate projections after editing canonical `skills/`, `agents/`, `rules/`, `modules/`, or `manifests/`: `npm run gen:fixpoint && npm run check:generated`
- Non-test-only changes require a `changelog.d/` fragment or `.none` marker (`node scripts/ci/validate-changelog-fragments.js`)
- Branch target is `develop`; commit messages carry no author/tool/agent/model attribution (`node scripts/ci/validate-agent-guidance.js --check-commits origin/develop..HEAD`)
- Another session may share this checkout and switch its branch; re-check the current branch before any git write
- Issue, label, or close work: follow `docs/maintainer/issue-tracker.md`
- Promote recurring failures into code, types, validators, or tests rather than adding prose

## Repeat-mistake rules

| Rule | Enforcement |
| --- | --- |
| Back Current behavior with commands or files beyond docs; keep one deliverable per brief | `scripts/maintainer/check-agent-brief.js` |
| Cover absent, invalid, unavailable and untrusted inputs in Failure modes, and name existing tests with the search that found them | `scripts/maintainer/check-agent-brief.js` |
| For PRs into develop except release, sync and Dependabot, require at least one issue and a passing trusted brief for the branch issue and every issue a closing keyword names unless a dated exemption applies | `scripts/maintainer/delivery-gate.js` |
| Run the Simplification Pass (`skills/code-simplify`) and record it for the PR head when a develop PR changes 50 or more lines or 3 or more source files | `scripts/maintainer/delivery-gate.js` |
| Delete an export or a shell function with its last production caller; a test is not a user | `npm run validate:unused-exports` |
| Name only present scripts in code comments, and cite only present headings of another file | `npm run validate:comment-scripts`; `scripts/ci/validate-agent-guidance.js` (section pointers) |
| Record human-read correct answers of two hosts for each new reachability task | `tests/reachability-recorded-answers.test.js` |
| Open the release PR into main only after its bump commit is on develop | `scripts/ci/validate-changelog-fragments.js` (missing release bump) |
| Verify committed writer delivery against a clean, pinned HEAD | `verify-handoff.js --require-committed` |
| Writer roles change files with the edit tools, not the shell | `scripts/maintainer/delivery-run.js` (`verify`) judges the effect: changed files against the Agent Brief scope. The worktree write guard is early feedback for visible targets only |
| Complete the verification setup above | `tests/run-all.js` checks prerequisites for dependent suites. The Markdown validator prints the install command. |
| Merge to develop only through the delivery gate, which also deletes the merged remote branch | `.claude/hooks/block-raw-gh-pr-merge.js`; `scripts/maintainer/delivery-gate.js` |
| Keep Pre-Exec Guard work inside ADR-0037 / Guard Review scope (no Constructed Bypass hunting) | `scripts/maintainer/check-agent-brief.js`; `.claude/hooks/block-guard-security-reviewer.js` |
| Add a non-empty `Journey contract:` line to the PR body whenever editing or deleting existing lines in a `scripts/maintainer/journeys.json` owner suite | `scripts/maintainer/delivery-run.js` (`verify`), `scripts/maintainer/delivery-gate.js` |
| Update the matching EN or `.zh-TW.md` bilingual twin whenever editing either file | `scripts/ci/validate-bilingual-docs.js` (`npm run validate:bilingual-docs`) |

## Where to look

- Renaming or editing a symbol, or the code-intelligence index: `skills/code-trace/references/select-tool/gitnexus-runbook.md`
- Delivering a branch to develop: `node scripts/maintainer/delivery-gate.js --help`
- Verifying a worker handoff: `node scripts/cli-dispatch/verify-handoff.js --help`
- CI test selection and new test files: `docs/maintainer/ci-test-selection.md`
- Delivering several issues as one batch: `docs/maintainer/batch-issue-delivery.md`
- Release-eligible packages: `docs/maintainer/release-packages.md`
- Domain terms and hard-to-reverse decisions: `GLOSSARY.md`, `docs/adr/`
- Pre-Exec Guard scope and Guard Review boundary: `docs/adr/0037-pre-exec-guards-judge-command-text-only.md`
- Dispatch roles and model tiers: `rules/model-economics.md`, `rules/execution-policy.md`
- Distribution surfaces: `docs/distribution-surfaces.md`
