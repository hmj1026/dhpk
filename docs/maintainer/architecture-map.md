# Maintainer Architecture Map

One-page overview of how canonical sources become published Host surfaces in `dhpk`.
For domain definitions see [GLOSSARY.md](../../GLOSSARY.md); for surface contracts see [distribution-surfaces.md](../distribution-surfaces.md); for installation routes see [platform-installation.md](../platform-installation.md).

## 1. Flow: Canonical → Generate → Surfaces

```mermaid
flowchart LR
  subgraph Canonical["Canonical Edit Surfaces"]
    S["skills/"]
    A["agents/"]
    R["rules/"]
    M["modules/"]
    F["manifests/"]
  end

  G["npm run gen:fixpoint\n(scripts/ci/gen-fixpoint.js)"]

  subgraph Surfaces["Generated / Published Surfaces"]
    CU["cursor/"]
    CO["codex/"]
    DP["dist/plugin\ndist/stacks"]
    CM["dist/claude-marketplace"]
    CD["dist/claude-directory"]
  end

  Canonical --> G --> Surfaces
```

- Edit **canonical** sources only. Do not hand-edit generated files under `dist/`, `cursor/`, or generated `codex/agents/*.toml` role files.
- Regenerate all projections with:

  ```bash
  npm run gen:fixpoint
  ```

- Verify projections against a **clean, committed** tree with:

  ```bash
  npm run check:generated
  ```

## 2. Guardrails When Editing Canonical Files

| Guardrail | Location | What fails if missed |
| --- | --- | --- |
| Skill byte-size ratchet | `scripts/ci/skill-size-allowlist.json` | `node scripts/ci/validate-skills.js --strict` fails if a grandfathered `SKILL.md` grows (or shrinks without lowering its recorded value). |
| Reachability section anchors | `benchmarks/reachability/section-coverage.json` | `node tests/reachability-sections.test.js` fails if a tracked heading or anchor sentence is removed or reworded. |
| Projection parity | `npm run check:generated` | Fails on stale `dist/`, `cursor/`, `codex/`, or provenance digests; requires a clean checkout. |
| Reference & guidance links | `npm run validate:references`, `npm run validate:agent-guidance` | Fails on broken paths, invalid links, or tracking gitignored directories. |
| Markdown lint | `npm run validate:markdown` | Runs `markdownlint-cli2` over tracked Markdown files. |
| Changelog marker | `changelog.d/` | `node scripts/ci/validate-changelog-fragments.js` requires a fragment or `.none` marker for non-test-only PRs. |

## 3. Where to Go Next

- Repository verification and test commands: [AGENTS.md](../../AGENTS.md) and [ci-test-selection.md](ci-test-selection.md)
- Delivery gate and PR merging: `node scripts/maintainer/delivery-gate.js --help`
- Issue and Agent Brief rules: [issue-tracker.md](issue-tracker.md)
- Reachability benchmarks: [benchmarks/reachability/README.md](../../benchmarks/reachability/README.md)
- Documentation storage policy: [docs/README.md](../README.md)
