# Grok Build replaces the Cursor CLI, and status asks the Host

Status: accepted (#2528); amended by [ADR-0059](0059-retire-the-cursor-app-form.md)

Amends [ADR-0045](0045-one-portable-core-with-per-host-extensions.md): the
fourth Host with a native install route is Grok Build, not Cursor. The Portable
Core, the package layout and the rule of one route per Host stay in force.

## Context

The Cursor CLI is retired. On the maintainer's machine, `cursor-agent` and
`grok` on `PATH` are the same Grok Build binary. The `cursor` record of the
native route evidence dates from 2026-12-24 and cannot be renewed, and the
release gate refuses a record that is older than 30 days.

The Grok Build CLI 2.0.25 does not discover `~/.cursor/plugins/local/dhpk`, the
directory that the Cursor route fills. It loads a plugin from its own install
registry or from an enabled Claude Code plugin. When both hold `dhpk`, the Grok
Build install wins, the skills are listed once, and the other copy is not
reported. The desktop app differs; see the `com.cursor/` item under the
decision.

The closed defects of the Cursor surface share four causes:

- Status rebuilt the discovery of the Host from a directory layout (#1609,
  #1611, #2395, #2412).
- A copy that the Host owns had no command that refreshes it (#2062, #2241,
  #2289).
- The guide, the remediation text and the probe each held their own copy of one
  route (#2289, #2417, #479, #481).
- A probe identified the client by its name on `PATH` (#1877, #2198) and needed a
  model session that could hang or time out (#186, #211).

## Decision

- **Grok Build replaces Cursor** in the native route evidence, the release gate
  and the probe. There is no window with both: the Cursor route is a directory
  copy without installer state.
- **One supported route**: `grok plugin marketplace add hmj1026/dhpk`, then
  `grok plugin install dhpk --trust`. It reads the existing
  `.claude-plugin/marketplace.json` and the generated `.grok-plugin/plugin.json`.
  Discovery through an enabled Claude Code plugin works, but is not a second
  supported route.
- **Cursor drift is a notice.** `dhpk-install cursor status` stays and reports
  leftover packages. Drift of that surface does not fail `status --strict` or
  `update --all`.
- **The `cursor/` project projection and its `cursor-sync` surface are deleted.**
  Nothing has installed them since the project sync was removed.
- **`com.cursor/` and `.cursor-plugin/` stay**, because the Cursor desktop app
  3.36.4 loads `com.cursor/` through `.cursor-plugin/plugin.json`. A check on
  2026-12-25 used a probe copy and listed the skills, subagents and rules
  (#2549). No release gate verifies them.
- **Status asks the Host.** The `grok` surface reads `grok inspect --json` and
  the manifests at the path that Grok Build reports. dhpk holds no path of a
  Grok Build directory. A missing or foreign client is `UNAVAILABLE`, never
  `CURRENT` or `ABSENT`.
- **Evidence needs no model.** The Grok Build check installs into a disposable
  home and compares `grok inspect --json` with the package. It sends no prompt
  and needs no login.
- **One registry.** Each native Host is one row in `scripts/lib/native-hosts.js`:
  client, version pattern, and the install, update and remove commands. The
  gate, the evidence schema, the probe and the remediation text read it, and a
  test compares the guides with it. A row without one of these fields is
  rejected.
- **No model map for Grok Build.** It loads the Claude form of the agents, which
  run on the model of the session.
- **The dispatch Host id `cursor` keeps its name.** It is an identifier in saved
  user configuration.

## Delivery

| Part | Issue | State |
| --- | --- | --- |
| Host registry | #2541 | delivered |
| Cursor out of the evidence, the gate and the probe | #2542 | delivered |
| `grok` status surface | #2543 | delivered |
| Cursor drift as a notice | #2545 | delivered |
| Removal of `cursor/` and `cursor-sync` | #2546 | delivered |
| Grok Build registry row, evidence record and guide | #2544 | delivered |
| Removal of the probe scripts of the retired CLI | #2547 | delivered |
| Host signal of a Grok Build session | #2548 | closed, no change needed |
| Check in the Cursor desktop app | #2549 | delivered |

The evidence record of Grok Build comes from the probe, which installs from a
checkout. Checks by hand on 2026-12-25 with Grok Build 2.0.25, in disposable
homes, cover what the probe does not: the GitHub form of the marketplace command and the
install both succeed, a package from `develop` registers 21 skills and 30
agents, and a session dispatched one of those agents. Release 0.107.0 has no
`.grok-plugin/plugin.json` and registers no agent, so the route needs a later
release.

## Considered Options

- Add Grok Build and keep Cursor for one release: rejected. The evidence cannot
  be renewed, so the gate would block the release that ends the window.
- Support only the discovery through the Claude Code plugin: rejected. It
  depends on the registry format of Claude Code and on a compatibility switch of
  Grok Build, and it gives a user without Claude Code no route.
- Read the install directory of Grok Build for status: rejected. It repeats the
  cause of the Cursor status defects.
- Rename the dispatch Host id to `grok`: rejected. It changes user configuration
  and no behavior.

## Consequences

- A user with a Grok Build install and a Claude Code plugin has two copies.
  Status reports the one that Grok Build loads and its version;
  `grok plugin update dhpk` refreshes that copy.
- An installer from 0.105.0 or earlier that points `--source` at a newer
  checkout fails, because the `cursor/` tree is gone.
- The dispatch selector needs no change: one `grok -p` session, started from an
  almost empty environment, set `CURSOR_AGENT`, the signal of the Host id
  `cursor` (#2548). An interactive session was not observed.
