scope: dispatch
note: A CLI dispatch no longer waits without a limit when the CLI ends and leaves a process that holds its output: after 10 seconds the processes that the CLI left behind are ended, and the result of the CLI stays (#2809).
