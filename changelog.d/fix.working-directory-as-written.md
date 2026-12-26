scope: dhpk-install
note: A working directory that is reached through a link inside a project counts as that project: the launchers in `bin/`, the Node entry scripts, `scripts/install.sh`, the asset installers and the `change-verdict` Codex review script also leave out the `PATH` entries of the outermost Git repository around the working directory as `PWD` spells it.
