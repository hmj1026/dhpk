scope: install
note: The update commands printed for `STALE_RECEIPT` and `SURFACE_STALE` keep `--mode copy` for a copy install, so following them no longer converts it to symlinks, and a `codex-sync` or uninstall dry run now reports a changed skill link as `BLOCKED` like the real run (#2385).
