scope: tests
note: The test runner's temp-directory leak check ignores the Claude CLI's per-user temp directory, so the release gate no longer fails when `claude` is installed locally.
