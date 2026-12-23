scope: dhpk-install
note: `rollback` now exits 64 as an unknown action instead of returning `NOT_IMPLEMENTED` with exit code 2. Failed project sync resets print an `install` command with the mode and skills to restore. `recover --dry-run` and project sync writes with `--standalone`, `--agent` or a non-default `--agent-profile` now exit 64.
