# Codex project setup adapter

This reference is the Codex branch of `harness-setup`. It delegates to the
receipt-aware canonical project installer in the source checkout or to the
physical copy emitted beside a packaged Skill; it does not translate Claude
hooks, rules, settings, or prompts into a guessed Codex equivalent.

The adapter requires an explicitly supplied dhpk distribution source artifact,
not the Skill directory or an ambient checkout. The adapter itself is a
physical Skill-local executable. A standalone package also contains a physical
copy of the shell entry and one generated JS bundle of the
same installer a checkout runs, in the Skill's script tree. Node.js is required; python3 is not.
For the full cross-Host installation and verification matrix, see the
[platform installation SSOT](https://github.com/hmj1026/dhpk/blob/main/docs/platform-installation.md).

Under ADR-0038, `DHPK_INSTALLER_ROOT` selects the artifact data source passed by
the Skill wrapper (`--source-artifact` -> `DHPK_INSTALLER_ROOT`), while
executable code comes from the Skill's own physical tree; `CLAUDE_PLUGIN_ROOT`
is never used to select Codex/Cursor installer data or code. Under ADR-0042,
Codex discovers project skills directly from `.agents/skills/`, and `--update`
retires unchanged receipt-owned `.codex/skills/<name>` links or copies once
their Skill Identity is proven present in `.agents/skills/` (reporting
`COMPATIBILITY_PROJECTION_STALE` if a source-checkout `.agents/skills` tree is
stale).

In a checkout, the wrapper may use
`$REPO/scripts/hooks/install-codex-skills.sh` only when its resolved Skill root
is exactly `$REPO/skills/harness-setup` according to Git. A similarly named
Skill under another directory cannot use that fallback. The checkout does not
store a second writer under the Skill.

The declared artifact then supplies data only:

- <source-artifact>/codex/ — the source projection selected by that writer.
- <source-artifact>/codex/config.toml.example — copied next to, never over, a
  user config.
- <source-artifact>/manifests/distribution-inventory.json and any selected
  profile or package metadata required by the writer.

The consumer owns `<project>/.codex/.dhpk-installed.json` as its schema-v3
ownership receipt. If the approved writer or declared artifact payload is
absent, return `BLOCKED_RESOURCE_MISSING`; do not search outside the explicit
artifact for payload files. The current Host supplies the Codex context; there
is no new `--host` option. A fixture or static check does not prove Codex
runtime availability; an unprobed runtime remains `NOT_RUN`.

## Retired project sync: uninstall and recovery only

The Codex project sync is retired (ADR-0045). The installer refuses an install,
update or plan with `RETIRED_ROUTE` and exit status 2. Do not copy files by hand.

To install or update dhpk for Codex, use the native route:

1. `codex plugin marketplace add hmj1026/dhpk`
2. `codex plugin add dhpk@dhpk`
3. Start a new Codex session and run the skill `$dhpk-setup`.

For an existing project sync, resolve the consumer project root, inspect its
receipt, and after an explicit operator confirmation run the Skill-local wrapper:

```bash
bash scripts/install-codex-project.sh \
  --source-artifact <distribution-root> --uninstall
bash scripts/install-codex-project.sh \
  --source-artifact <distribution-root> --recover
```

`--show` and `--dry-run` only read the receipt and print the native steps.

The installer records managed skills, agents, and supporting assets in the
schema-v3 receipt. Existing user files, edited or retargeted entries,
unowned paths, malformed receipts, and collisions are preserved and reported.
`--uninstall` is ownership-aware and is not implied by setup. Never delete the
whole `.codex` directory or overwrite `.codex/config.toml`.

## Claude-only options

The public argument grammar remains shared so the command and Skill keep their
stable interface. On Codex, these options have no safe equivalent:

- `--install hooks|rules|scripts|all` — Claude asset groups; do not copy them
  into `.codex` or reinterpret them as a skill profile.

Report each as `UNAVAILABLE` with the unsupported option and the Skill-local
Codex installer command as the next action. An unsupported Claude option is
not a successful no-op. Do not ask for Claude `userConfig`; Codex has no
equivalent. Project `config.toml` remains user-owned and is changed only by
the documented Codex configuration workflow.

## Output and verification

Return one receipt-bound report:

```text
Codex → plan/update/unsupported → created/updated/preserved/collision paths
Receipt → .codex/.dhpk-installed.json (schema-v3 or NOT_CONFIGURED)
Evidence → PASS | BLOCKED | UNAVAILABLE | NOT_CONFIGURED | NOT_RUN
Next action → one explicit installer or manual configuration step
```

Do not call the Codex CLI's plugin-management commands as proof that a
project-local skill is callable. A current receipt proves installation shape;
fresh Codex runtime discovery remains `NOT_RUN` until a consumer probe.

- [ ] Plan ran before any approved update.
- [ ] Receipt ownership and preserved conflicts were reported.
- [ ] No Claude hook/rule behavior was silently translated.
- [ ] User config and unrelated `.codex` files were preserved.
- [ ] Runtime availability was not inferred from static receipt evidence.
