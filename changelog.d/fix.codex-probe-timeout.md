scope: status
note: Give the codex-native `codex plugin list --json` status probe the same 30 s budget and `DHPK_CODEX_PROBE_TIMEOUT_MS` / `DHPK_CODEX_PROBE_TIMEOUT_SECONDS` overrides as the codex-sync plan provider check (milliseconds win), and report a timeout as the non-blocking `CODEX_PROBE_TIMEOUT` warning instead of a BLOCKED `CODEX_PROBE_FAILED`.
