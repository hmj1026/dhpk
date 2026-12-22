scope: install
note: `dhpk-install` no longer crashes with an `EPIPE` stack trace when its output is piped to a reader that closes early, and it keeps its exit status.
