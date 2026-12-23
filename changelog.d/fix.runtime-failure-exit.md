scope: dhpk-install
note: A failure after argument parsing now exits with status 2 instead of 64, with a `BLOCKED` report whose reason code is the errno code (for example `EACCES`, or `UNEXPECTED_FAILURE` without one); status 64 is only for argument errors.
