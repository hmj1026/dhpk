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
- **The PATH of the caller** goes from a launcher to Node in one variable, which
  the entry script reads and deletes. It only selects the reason code of a
  refused lookup; nothing is started from it. `dhpk check <module>` uses it for
  the tools of the project.
- **Boundary.** A program name that a dhpk entry point selects after its first
  statement comes from the filtered `PATH`. Accepted: names that were resolved
  before dhpk could filter (`env bash`, a `node` that the user types, scripts
  that a Host or an agent starts), tools of the project that the user asks for
  (`dhpk check <module>`, the command of `verify-handoff`), maintainer scripts
  of a dhpk checkout, and a link that the user made in a `PATH` directory
  outside the project, which only the lookups of the Host CLIs and of `node`
  refuse.

## Consequences

- A new start of a program is covered without further code. Literal checks hold
  the first statement of each entry script and the readers of the variable.
- The sandbox of `dhpk run` loses the `PATH` entries of a repository around the
  workspace.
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
- Keep the PATH of the caller in the environment: rejected. Every child would
  get it, and a value that is left over could not be trusted.
