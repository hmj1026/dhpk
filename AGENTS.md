# dhpk

Node.js (`>=24`) CommonJS repository with zero runtime dependencies. `CLAUDE.md`, `codex/AGENTS.md`, and `cursor/AGENTS.md` are relative symlinks to this file.

- Run one test suite: `node tests/<name>.test.js`
- Run full test suite: `DHPK_TEST_JOBS=2 npm test`
- Run all validators: `npm run validate`
- Regenerate projections after editing canonical `skills/`, `agents/`, `rules/`, `modules/`, or `manifests/`: `npm run gen:fixpoint && npm run check:generated`
- Non-test-only changes require a `changelog.d/` fragment or `.none` marker (`node scripts/ci/validate-changelog-fragments.js`)
- Branch target is `develop`; commit messages carry no author/tool/agent/model attribution (`node scripts/ci/validate-agent-guidance.js --check-commits origin/develop..HEAD`)
- Another session may share this checkout and switch its branch; re-check the current branch before any git write
- Issue, label, or close work: follow `docs/maintainer/issue-tracker.md`
- Promote recurring failures into code, types, validators, or tests rather than adding prose
