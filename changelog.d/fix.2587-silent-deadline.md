scope: dispatch
note: The CLI dispatch launcher blocks when `CLAUDE_PROJECT_DIR` is set and is not the absolute path of an inspectable directory, and the three Codex role time-out keys ship no manifest default, so a saved default no longer wins over a shared `codex_timeout_secs`; 360 seconds still apply when no key is set (#2587).
