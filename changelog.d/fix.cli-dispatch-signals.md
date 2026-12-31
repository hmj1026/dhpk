scope: dispatch
note: A CLI dispatch that gets SIGTERM, SIGHUP or SIGINT now ends the CLI, removes its private files and writes a `FAILED` receipt; before, the CLI could keep changing files after the dispatch ended (#2806).
