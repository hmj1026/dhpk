scope: cursor
note: The Cursor agents `codex-worker`, `codex-reasoner`, `codex-reviewer` and `agy-worker` start the dispatch scripts of their own package instead of a sibling package that is no longer installed, and the package check refuses a Cursor document that names a missing file.
