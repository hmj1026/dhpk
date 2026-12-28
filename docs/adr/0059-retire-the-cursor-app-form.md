# Retire the Cursor app form

Status: accepted (2026-12-28)

Amends [ADR-0045](0045-one-portable-core-with-per-host-extensions.md) and
[ADR-0057](0057-grok-build-replaces-the-cursor-cli.md): the item that keeps
`com.cursor/` and `.cursor-plugin/` for the Cursor desktop app no longer holds.

## Context

The maintainer retired the Cursor desktop app on 2026-12-28. Grok Build is a
native Host with its own route. It reads the Claude form of the package and
nothing of `com.cursor/`: a check of 2026-12-28 with `grok inspect --json` lists
no path of it.

## Decision

- Status reports the local packages of the app as retired, the `dhpk` copy
  included. dhpk deletes no file of a user.
- The `dhpk` copy alone is a notice on the `cursor` surface, so a user of the app
  gets no new failure of `status --strict` or `update --all`. ADR-0057 already
  says that drift of this surface does not fail. The surface `agent-plugin` does
  not report this directory. `dhpk-agent` and `dhpk-cursor` stay drift.
- The package files and the build code of the app form go in a second change.
- The dispatch Host id `cursor` stays.

## Considered options

- **Drift for the `dhpk` copy, as for `dhpk-cursor`.** Rejected: a user with a
  current copy would go from success to failure.
- **A notice for all retired Cursor packages.** Rejected: it changes the
  behaviour of packages that this decision does not concern.
- **Keep the local package as an unverified route.** Rejected: nobody checks it,
  and the app is retired.

## Consequences

- The Cursor app has no route. A copy that a user keeps stays at its version and
  gets no update.
- `verify --upgrade-plan` lists the removal of the copy by hand.
