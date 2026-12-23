---
name: dhpk-setup
argument-hint: '[plan|install|status|uninstall] [--scope user|project] [--project-root <dir>]'
description: 'Install, report, or remove the dhpk Codex subagents in the user or project Codex agents directory. Not for: other Hosts, harness configuration, or config.toml changes. Output: the plan or result with each changed and kept file. Explicit user request only; stop and ask before any side effect if selected by the model.'
disable-model-invocation: true
metadata:
  dhpk-capability-id: dhpk.skill.dhpk-setup
  dhpk-name-style: portable-skill
  dhpk-invocation-class: explicit-only
---

# dhpk Setup

Run this skill only on an explicit user request; otherwise stop and ask before any stage or side effect.

The Codex plugin ships skills but no subagents. This skill writes the dhpk
subagents and their supporting files where Codex reads them.

## Host

On a Host other than Codex, say that this Host gets its subagents from the
plugin, and stop. Run no script and write nothing.

## Workflow

`scripts/codex-agents.js` is in this skill's directory. Run it with `node`.

1. Show the plan first. It writes nothing:
   `node <skill-dir>/scripts/codex-agents.js plan`
2. Report the Codex directory, the files to create, update and remove, and every
   kept file. Ask the user to approve.
3. Only after approval, apply it:
   `node <skill-dir>/scripts/codex-agents.js install --yes`
4. Report the result and the exit status. Tell the user to start a new Codex
   session so that it reads the agents.

`status` reports what is installed. `uninstall` shows what would be removed;
`uninstall --yes`, after approval, removes it.

## Scope

- `--scope user` (default): `$CODEX_HOME/agents/` and `$CODEX_HOME/dhpk/`, where
  `CODEX_HOME` defaults to `~/.codex`.
- `--scope project --project-root <dir>`: below `<dir>/.codex/`.

Never change the scope on your own. When the run reports `TARGET_NOT_WRITABLE`,
show the project-scope command and let the user decide.

## Results

- Exit status 0: success.
- Exit status 2: a refusal. Report its reason code and its next step as printed.
- Exit status 64: wrong usage.

Only files that the receipt `.dhpk-agents.json` lists, and that are unchanged,
are updated or removed. Never move, delete or overwrite a kept file for the
user. `config.toml` is never read or changed.

## Verification

- [ ] The plan was shown and approved before `--yes`.
- [ ] Every kept file and every reason code was reported.
