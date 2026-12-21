# Documentation Storage Policy

Versioned docs must not link into gitignored local directories (`npm run validate:agent-guidance`).

| Tracked | Gitignored (local only) |
|---|---|
| `openspec/specs/`, `docs/adr/`, `docs/contracts/`, `docs/agent-guidance/`, `docs/*.md` | `openspec/changes/`, `docs/design/`, `docs/evidence/`, `docs/knowledge/` |

Tracked files under `docs/superpowers/` are rejected by `validate-agent-guidance`. Keep `*.zh-TW.md` synchronized with English sources.

## Maintainer Guides

- [Architecture map (canonical → gen → surfaces)](maintainer/architecture-map.md)
- [CI test selection](maintainer/ci-test-selection.md)
- [Issue tracker](maintainer/issue-tracker.md)
