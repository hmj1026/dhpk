# Each dhpk entry point filters PATH once

Status: accepted (2026-12-26)

## Context

A project that a user points dhpk at can hold untrusted files, so no dhpk
command may start a program that the project supplies. Filtering `PATH` at each
call that starts a program needs every new call to remember the rule, and a
structural check can only see the call forms that it knows.

## Decision

- **Each entry point filters `PATH` once.** The three launchers in `bin/` export
  the filtered `PATH` before they start a program. An entry script is each script
  that a user is told to start for a consumer project: one that a launcher
  starts, one that the platform guide or a dhpk message shows as a `node`
  command, and one that starts directly and takes `--project-root` or
  `--workspace`. Each does the same in its first statement, so a direct `node`
  start is covered. Commands that work only on a dhpk checkout and take no
  consumer project are outside. The asset installers filter at their start, with the directory of
  `--target`.
- **The projects** are those of the working directory and of each directory
  that `--project-root` or `--workspace` names: the outermost repository around
  it, or the directory itself. For a named path, and for the working directory
  as `PWD` spells it while `PWD` still names that directory, the outermost
  repository around the path as written counts too, without that fallback,
  because a link of the path can leave it. The home directory and above are not
  a project here. The
  lookup of a Host CLI keeps its stricter rule for a root that the start names
  with one of these options. A root that the start did not name, and that is
  the home directory or above it, is no project for the lookup either. The entry
  script records what the start named; a lookup without that record, or with a
  root that is not the working directory, treats its root as named.
- **Shims of version managers.** A shim of Volta, mise or asdf selects the
  program that it runs from files in the working directory, so a filtered
  `PATH` does not decide what it starts. Each lookup of a Host CLI (`claude`,
  `codex`, `grok`, `agy`) refuses such a shim with the reason
  `CLI_VERSION_MANAGER_SHIM`, under any name, and uses a later `PATH` entry
  that holds the real CLI. The shell lookups of
  `scripts/install.sh` and `review-cli.sh` refuse it too and do not try a later
  entry, and neither does the CLI dispatch, whose `runtime_path` is attested.
  Recognized: a link whose way or target is named `volta-shim`, `mise`,
  `mise-*` or `mise.*`; a `#!` script with a line that asdf, mise or Volta
  writes among the 64 lines after the first, within the first 16 KiB; and on
  Windows the launcher that mise copies for each tool. Not recognized: a hard link to `mise.exe`, a copy of
  the shim program of Volta under the name of the tool, a script that
  calls `mise x -- <tool>` without `exec` and has no line `# mise generated shim`,
  and the shim of any
  other version manager, such as nodenv or proto. A user of such a manager puts
  the directory of the real CLI first on `PATH`.
- **The PATH of the caller** goes from a launcher to Node in one variable, which
  the entry script reads and deletes. It only selects the reason code of a
  refused lookup; nothing is started from it. `dhpk check <module>` uses it for
  the tools of the project.
- **Boundary.** A program name that a dhpk entry point selects after its first
  statement comes from the filtered `PATH`. Accepted: names that were resolved
  before dhpk could filter (`env bash`, a `node` that the user types, scripts
  that a Host or an agent starts), a `node` that a launcher finds through a
  shim of a version manager, so that a project can select the Node version
  that runs dhpk, tools of the project that the user asks for
  (`dhpk check <module>`, the command of `verify-handoff`), maintainer scripts
  of a dhpk checkout, and a link that the user made in a `PATH` directory
  outside the project, which only the lookups of the Host CLIs and of `node`
  refuse. When such a link leads into the repository around a path as written,
  no lookup refuses it for a named path, and only the Node lookup of a Host CLI
  refuses it for the working directory.

## Consequences

- A new start of a program is covered without further code. Literal checks hold
  the first statement of each entry script and the readers of the variable.
- The sandbox of `dhpk run` loses the `PATH` entries of a repository around the
  workspace.
- A user whose Host CLI is on `PATH` only as a shim of a version manager puts
  the directory of the real CLI on `PATH`; the commands name that reason.
- A start whose `PWD` is absent, relative, or names another directory is judged
  by its physical working directory alone.
- When the named or working directory is the home directory, programs other than
  the Host CLIs can come from a `PATH` entry below it. A Host CLI can come from
  there too when the start named no root.

## Considered Options

- Keep a filter at each call with a stronger structural check: rejected. It does
  not see a hand-written walk of `PATH`, a child script, or shell code.
- One wrapper for all process starts: rejected. It changes many call sites and
  still misses walks of `PATH` and the programs that a child starts.
- Filter only in the launchers: rejected. A direct start of a Node script stays
  unfiltered.
- Filter only in Node: rejected. A shim of the version manager of `node` runs
  before Node does.
- Start a shim of a version manager under the name of the tool, or by its
  physical file: rejected. Both select the program by the working directory.
- Keep the PATH of the caller in the environment: rejected. Every child would
  get it, and a value that is left over could not be trusted.
