# Codex Guidance

Codex installation and surface details live in [docs/platform-installation.md](../docs/platform-installation.md). The project sync is retired (ADR-0045); `scripts/hooks/install-codex-skills.sh --help` lists its uninstall and recovery commands. Role ownership and mappings live in `codex/agent-projection-manifest.json`, `codex/agent-role-map.json`, and `scripts/gen-codex-agents.js` (validated by `npm run validate:agents`).

## Runtime evidence boundary

- Structural sync/discovery (`codex plugin list`, `install-codex-skills.sh`, `.codex/agents/*.toml`) proves installation structure only, never runtime `PASS`.
- Built-in `explorer` succeeding does not prove the custom-agent registry loaded; report unavailable custom roles or CLI runtimes as `NOT_RUN`, `BLOCKED`, or `UNAVAILABLE`.

## Authoring dual-harness skills

- Keep skills projected to Codex free of Claude-only constructs (`${user_config.*}`, `TaskCreate`, Claude-only hook names).
- State explicit trigger/non-use boundaries so `$<skill>` discovery remains deterministic.

## Codex handoff boundary

- Never name an absent or retired agent role in Codex instructions; `scripts/gen-codex-agents.js` rewrites mapped roles and `validate-agents.js` enforces coverage.
- Advisory review runs per **completed implementation wave** (not on every edit).
- Parent session owns sandbox and approval settings; custom agent TOMLs must never declare `sandbox_mode` (enforced by `scripts/ci/_lib/codex-runtime.js`).
- `[agents.<name>]` metadata in `.codex/config.toml` is optional; per-agent `model_reasoning_effort` overrides global defaults, and `max_concurrent_threads_per_session` bounds fan-out.
