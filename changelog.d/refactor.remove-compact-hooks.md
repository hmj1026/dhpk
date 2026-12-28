scope: hooks
note: Removed `precompact-archive.sh` and `postcompact-restore.sh`, which no default registration used since 0.35.0; if you registered them yourself, delete that registration, and `.claude/artifacts/checkpoints/handoff-latest.md` is no longer written or read.
