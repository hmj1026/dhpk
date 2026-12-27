scope: hooks
note: The Bash dispatcher answers faster, because it reads the result of the command gate itself instead of through two more hook processes; a command over 128 KiB is now judged by its content instead of always blocked on Linux.
