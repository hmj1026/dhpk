scope: dhpk-install
note: A Host CLI is not run when its `PATH` entry, a link on the way to it, or its target is inside the project root; `dhpk-install update --all` now applies the same rule to `claude` and reports `UNAVAILABLE` with `CLI_INSIDE_PROJECT`. The started CLI gets a `PATH` without empty, relative or in-project entries.
