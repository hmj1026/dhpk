# Retire the Cursor app form

Status: accepted (2026-12-28)

Amends [ADR-0045](0045-one-portable-core-with-per-host-extensions.md) and
[ADR-0057](0057-grok-build-replaces-the-cursor-cli.md): the item that keeps
`com.cursor/` and `.cursor-plugin/` for the Cursor desktop app no longer holds.

## Context

The maintainer retired the Cursor desktop app on 2026-12-28. Grok Build is a
native Host with its own route. It reads the Claude form of the package and
nothing of `com.cursor/`: a check of 2026-12-28 with `grok inspect --json` lists
no path of it. The dhpk guards of the Claude hooks file run in Grok Build (proved
2026-12-28 with Grok Build 2.0.25: a read of a `.pem` file was refused by
`bash-guard`).

## Decision

- Status reports the local packages of the app as retired, the `dhpk` copy
  included. dhpk deletes no file of a user.
- The `dhpk` copy alone is a notice on the `cursor` surface, so a user of the app
  gets no new failure of `status --strict` or `update --all`. The
  surface `agent-plugin` does not report this directory. `dhpk-agent` and
  `dhpk-cursor` stay drift, which fails both.
- The package files, the build code and the root marketplace file of the app form
  are removed. The package check refuses them as root entries.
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
