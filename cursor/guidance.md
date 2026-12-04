# Cursor Guidance

Installation routes, receipts, and sync flags live in [docs/platform-installation.md](../docs/platform-installation.md), [docs/distribution-surfaces.md](../docs/distribution-surfaces.md), and `scripts/hooks/install-cursor-harness.sh --help`. Model adaptation lives in `scripts/lib/cursor-harness-adapt.js`; regeneration is owned by `npm run gen:fixpoint` and verified by `npm run validate:cursor-sync`.

## Cursor-specific boundaries

- `.cursor/hooks.json` is intentionally not generated; Cursor hook wiring remains deferred.
- When `.cursor/` coexists with `.codex/skills/`, `.cursor/` owns collision resolution for Cursor-loaded projections.
- Cursor agent model selectors target native Cursor subagents (host worker default `composer-2.5`), not `flow-drive` routes; discovered projections are structural evidence only, not runtime `PASS`.
