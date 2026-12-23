scope: dhpk-install
note: An `install` or `update` of `codex-sync` or `cursor` that leaves unowned files unchanged now reports `BLOCKED` with `UNOWNED_COLLISION` and the `plan` command. `install` exits with status 2 instead of 0, and `dhpk-install` no longer reports `RECONCILIATION_INCOMPLETE`.
