# Documentation Storage Policy

Classify documents by content, not filename. Versioned guides, validators, and tests must work cleanly when local/gitignored directories are absent (`npm run validate:agent-guidance` enforces this boundary).

| Location | Tracked | Owns |
|---|---|---|
| `openspec/specs/` | Yes | Accepted behavior specifications |
| `docs/adr/` | Yes | Architectural decision records (read on demand; check `Status:` before citing) |
| `docs/contracts/` | Yes | Active cross-component contracts |
| `docs/agent-guidance/` | Yes | Maintainer guidance behind `AGENTS.md` |
| `docs/*.md` | Yes | Maintained operator, installation, and governance guides |
| `openspec/changes/` | No (ignored) | Active OpenSpec proposals, deltas, and tasks |
| `docs/design/` | No (ignored) | Local working plans and drafts |
| `docs/evidence/` | No (ignored) | Local verification logs, receipts, and benchmark outputs |
| `docs/knowledge/` | No (ignored) | Local research notes |

## Maintenance rules

- Keep `docs/superpowers/` out of git (`validate-agent-guidance` fails on tracked files there); store accepted specs in `openspec/specs/` and local plans in `docs/design/`.
- Use GitHub Issues for tracking work items, not versioned Markdown checklists; unresolved follow-up governance lives in [docs/contracts/host-runtime-followup-disposition.md](contracts/host-runtime-followup-disposition.md).
- Keep `*.zh-TW.md` companion guides synchronized when editing their English source.
- For OpenSpec workflow authoring, see [docs/agent-guidance/openspec-authoring.md](agent-guidance/openspec-authoring.md).
