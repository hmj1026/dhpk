scope: guard
note: The Credential Guard now blocks only on evidence of a protected file, so a path known only at run time, a git listing that cannot run, and unknown syntax pass unless the command names a protected file, while an unproven recursive read of files on disk stays blocked.
