scope: dispatch
note: The contained CLI transport runs in a work directory that already holds symlinks or hard links, fails a run that adds or changes one, and blocks an assigned file that is a link or is reached through one (#2584).
