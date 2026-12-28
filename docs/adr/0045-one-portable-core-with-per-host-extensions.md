# One Portable Core with per-Host Extensions

Status: accepted (2026-12-02); the fourth native Host amended by [ADR-0057](0057-grok-build-replaces-the-cursor-cli.md); amended by [ADR-0059](0059-retire-the-cursor-app-form.md)

Supersedes the package-topology and install-route parts of
[ADR-0023](0023-native-installers-delegate-skills-to-the-shared-projection.md),
[ADR-0040](0040-two-published-packages.md), and
[ADR-0042](0042-codex-direct-shared-projection-discovery.md). Their ownership,
unique-discovery, and manual-authorization decisions stay in force.

## Context

dhpk served four Hosts (Claude Code, Codex, Cursor, AGY) through about twelve
install routes: per-Host project-local sync scripts, a native package per Host,
a separate standard Agent Plugin, and a reduced Directory Plugin. One skill
edit fanned out to about 1,500 committed generated files across three package
trees, ran an up-to-five-pass generator fixpoint, and needed a second commit of
packages generated outside the checkout. Users had to choose between `dhpk`,
`dhpk-lite`, `dhpk-agent`, `dhpk-cursor`, and sync scripts.

By late 2026 every Host reads the Agent Skills `SKILL.md` format natively, and
the vendor-neutral Agent Plugins 1.0.0 standard (agent-plugins.org: a manifest,
`skills/`, and optional MCP) is read by Codex and Cursor. Subagents, hooks, and
rules remain Host-specific in format, and Codex plugins still cannot ship
subagents (openai/codex#18988, #36855 open).

## Decision

- **Portable Core and Host Extensions.** Skills are the Portable Core, packaged
  as one Agent Plugin. Subagents, hooks, and rules are Host Extensions. Humans
  edit only the Canonical Sources (`skills/`, `agents/*.md` in Claude format,
  `rules/*.md`); every Host form is generated.
- **One committed package.** `dist/plugin/` holds every Host manifest over one
  shared `skills/`; `dist/stacks/` holds `dhpk-stacks`. Both stay committed on
  `develop` because Claude, Codex, and Cursor marketplaces install from a
  relative `source` in the repository. Directory-listing builds (Claude
  directory, OpenAI directory, Cursor and AGY marketplaces) are generated at
  release only and not committed.
- **Layout follows the strictest Host.** AGY has no component path fields for
  agents or rules, so the package root `agents/` and `rules/` carry the AGY
  form. Claude (agent files listed one by one) and Cursor (`com.cursor/`) point
  their manifests at reverse-domain extension directories, which replaces their
  default scans. There is no root `plugin.json`: AGY 1.5.21 strict validation
  rejects one beside `.antigravity-plugin/plugin.json` (it warns that the root
  manifest is ignored). Codex reads its own `.codex-plugin/plugin.json`.
  The package root must not contain `plugin.json`, `hooks/`, `hooks.json`,
  `commands/`, `bin/`, or MCP config files, because at least one Host loads or
  rejects each by default.
- **One native install route per Host**, no universal installer. Project-local
  sync scripts, `dhpk-agent`, `dhpk-cursor`, the custom AGY installer, and
  `plugins/dhpk` are retired after a one-release window in which old installers
  keep only `--uninstall` and print the new command.
- **Codex subagents** are written by a `dhpk-setup` onboarding skill to
  `~/.codex/agents/` (user approval), falling back to project `.codex/agents/`,
  until Codex plugins can ship agents.
- **One model map.** Host model values (Cursor and Codex full IDs, AGY tiers)
  come from one map keyed by the Claude model alias; an unmapped alias emits
  `inherit` with a warning, and a release check fails on IDs the Host no longer
  lists.
- **Hooks ship for Claude only in 1.0**; Cursor hooks are a later change.
  Amended 2026-12-28: the Grok Build manifest names the Claude hooks file, and
  Grok Build runs these hooks, the guards included (seen with 2.0.25). They
  stay, because they protect there too. No hook hands work to a fresh
  context on Codex, AGY, or Grok Build; the user pastes the resume prompt that
  `scripts/batch-ledger.js check` prints. A Codex plugin hook needs a new trust
  review after each plugin update, AGY reads plugin hooks only from the package
  root, and Grok Build does not give SessionStart output to the model.
- **Support is stated in two plain tiers**: Claude Code is fully supported;
  Codex, Cursor, and AGY get skills and subagents. Evidence vocabulary stays in
  maintainer docs. The user-facing names are `dhpk` and optional
  `dhpk-stacks`; `dhpk-lite` is a directory listing only.

The migration ships as dhpk 1.0.0.

## Considered Options

- Keep one independent generated package per Host: rejected; three skill sets
  and three package trees are the drift source this decision removes.
- Publish built packages from a separate repository or a `dist` branch:
  rejected; the user chose to keep committed output on `develop`, and AGY's
  branch and subdirectory install support is unverified.
- Lowest-common-denominator subagents: rejected; it would drop Claude-only
  capability. Fields a Host cannot express are dropped by the generator
  instead, and Codex read-only roles are enforced by instruction text only.
- Inherit the parent model on Cursor and Codex to avoid a model map: rejected
  in favour of explicit per-role cost control, accepting map maintenance.

## Consequences

Unverified Host behaviour gates the marketplace moves of the first
implementation change: the Cursor plugin `agents` component, duplicate
discovery with `.claude/agents/`, and that no Host scans another Host's
extension directory. AGY install from a GitHub subdirectory URL passed on
AGY 1.5.21. The root-manifest question was settled by the AGY strict
validator rather than by Cursor precedence: the root `plugin.json` was dropped
and Codex reads `.codex-plugin/plugin.json`.

Claude hook scripts move under `com.anthropic.claude-code/`, so the
owning-package root from
[ADR-0038](0038-resolve-runtime-resources-from-the-owning-package.md) is that
directory, not the package root. Hooks that read a skill resolve `skills/`
through a separate skills-root helper that steps out of the extension
directory.

CI runs `agy plugin validate --strict` with the CLI from the official
installer, which serves only the latest release and checks a digest from the
same origin. The resulting supply-chain risk is accepted: the job has a
read-only token and no secrets, and the binary is called by absolute path
instead of being added to `PATH`.
