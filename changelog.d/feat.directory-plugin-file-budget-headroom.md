scope: ci
note: Report the file count against the 512-file limit in `validate-directory-plugin` and in the core package result of `verify-platform-packages` (`fileCount`, `fileLimit`, `warnings`), emit a `file-budget-headroom` warning when 8 or fewer files remain, and name the ADR-0051 reference-sharing remedy when the limit is exceeded.
