# One CLI registry and one CLI worker role

Status: accepted (2026-12-31)

## Context

`codex-worker` and `agy-worker` are two agent files with one contract. The role
name is also the key of tables in nine places and two languages: the role
resolver, the config reader, the receipt gate, the hook matchers, the Python
transport, the legacy request table, the selector, the settings keys and a
test. No test compares them, and they already disagree: the legacy request
table has three of the four names, and the resolver accepts the bare role
`worker` that the transport refuses.

The role name is a trust anchor. The hook matcher decides from it whether the
receipt gate runs. The gate takes the CLI from it and compares the receipt
with that. The gate also uses it to select the agents whose file writes it
refuses, and that check has no matcher. A new name that one of these places
does not know skips a check without a message.

Issue #2784 decided the direction: first one registry with no change of
behavior, then one role `cli-worker`, with the old names as deprecated
aliases. `codex-reasoner` and `codex-reviewer` kept their roles until #2798.

## Decision

- **One registry.** `manifests/cli-registry.json`, schema
  `dhpk.cli.registry.v1`, holds one entry for each dispatch CLI. The key is the
  name of the executable and the value of `--execution-provider`. In the
  glossary a Provider is a model vendor (ADR 0020), so the file is the CLI
  registry and an entry is a CLI.
- **Fields.** For a CLI: `target_agent`, `transport`, `stdin_mode`,
  `model_required`, and for a CLI with a shared deadline `shared_timeout_key`
  and `default_timeout_secs`. For each role of a CLI: `role` (the canonical
  Role), `authority` and `timeout_key`. A field needs a reader in code. The
  registry has no executable field, no adapter path and no prompt section.
- **One reader for Node.** `scripts/lib/cli-registry.js` loads the file from
  its own package (ADR 0038), checks it, and gives frozen views. The resolver,
  the context builder, the launcher, the config reader, the selector and the
  receipt gate take their tables from it. A file that is absent or fails the
  check stops the load with an error. No project file, setting or environment
  variable replaces it.
- **Copies that stay as text.** `hooks/hooks.json` is read by the Host, so the two
  matchers stay as text. The reader module builds the text from the role
  names, and a test requires the file to equal it. The Python transport keeps
  its own tables of role authority and of the roles of each CLI. A test reads
  them with `python3 -I` and compares them with the registry. The transport
  reads no registry file at run time: it stays the second check of the
  launcher, and a changed registry alone cannot widen what it accepts.
- **One comparison.** One test function compares the registry with each copy:
  the matchers, the two Python tables, the adapter keys of the launcher, the
  time-out keys of the settings reader and the legacy request table. The test
  also calls it with a changed registry and requires a difference, so the
  check itself is tested.
- **One role.** `cli-worker` is a role of each CLI that can write. The
  dispatcher names the CLI, and the agent passes it as `--execution-provider`.
  The time-out key is the key of that CLI. `worker_target` does not change.
- **The gate reads the context.** For each receipt the gate reads
  `context.json` in the directory of the receipt. The file must be a regular
  file of the user with mode `0600` and schema `dhpk.cli.context.v1`, and must
  equal the receipt in `task_id`, `attempt_id`, `provider`, `requested_role`
  and `effective_role`. The CLI is the `provider` of that context. The gate
  then asks the registry three things: the agent type is the requested role,
  the requested role resolves to the effective role, and the CLI permits that
  role. The role name no longer gives the CLI. This lands before the name
  `cli-worker` does.
- **Aliases.** `codex-worker` and `agy-worker` stay as short agent files that
  pin one CLI and follow `cli-worker`. The registry lists each as an alias
  with its CLI. The resolver gives the effective role `cli-worker`, refuses
  another CLI, and the launcher prints one warning. The matchers, the gate and
  the transport accept the alias names.
- **The end of the aliases.** The aliases stay for at least one release after
  the release that adds `cli-worker`. Their removal is a separate issue. It
  deletes the two files and the alias entries and adds the names to the
  retired roles, so a call is `BLOCKED` with the successor and the rollback
  version, as in 0.66.2.
- **What stays code.** The adapter scripts and their arguments, the command
  that the request builder makes, the command check of the transport,
  redaction and receipts. A new CLI needs this code, a registry entry, its
  catalog routes and its Target Agent rows.

- **Read-only roles (#2798).** `cli-reasoner` and `cli-reviewer` follow the same
  form, and `codex-reasoner` and `codex-reviewer` become aliases of them. They
  stay two roles beside `cli-worker`, because the role name gives the highest
  authority. Codex was their only CLI until #2799. In a probe of AGY 1.6.6 on 2026-12-31 no
  option enforced a read-only run: `--mode plan` wrote files, and `--sandbox`
  stopped a shell write outside the work directory only.
- **Grok Build (#2799).** `grok` is the third CLI, for all three roles. Its
  Target Agent is `cursor`: the glossary has one Target Agent for this program,
  and `grok` is a spelling of it. The model is required, because the default of
  Grok is account state. The launcher refuses it when the detected Host is
  `cursor`, because Grok does not send work to itself.
- **The prompt of Grok is a file.** With a sandbox, Grok 2.0.31 reads no prompt
  from standard input. The transport writes the bytes that it checked to its
  own private file and passes that path.
- **Grok gets an empty home.** It loads the plugins of Claude Code from the home
  directory, and their hooks run in the sandbox of the run. In a live writer run
  one of them wrote in `.git/objects`, which failed the run as a write outside the
  scope. The transport gives it an empty
  `HOME` and `GROK_HOME` for the sign-in, and turns off the Claude and Cursor
  hooks and MCP servers with fixed variables.
- **A folder that the user trusts in Grok.** There Grok also starts the hooks and
  MCP servers that the repository has in `.grok/`; in a folder without that trust
  it starts none. In a probe of both cases they ran, in the trusted folder only,
  and the read-only sandbox refused their write in the work directory. We accept
  this: the trust is a decision of the user in Grok. A private Grok home would
  remove it, but a renewed sign-in could then not be saved.
- **What the read-only sandbox of Grok enforces.** In a probe on Linux on
  2026-12-31 a write, a removal and a move were refused, and `touch` and `chmod`
  worked, because Landlock does not limit them. The content and the names of
  files are protected; time stamps and modes are not, for each file of the user,
  also outside the work directory. We accept this: the receipt records such a
  change in the work directory, and nothing records one outside it.
  The sandbox also permits writes in the temporary directories and the Grok
  home, so the transport blocks a read-only run there, and it blocks each run
  on a system without the sandbox.

## Consequences

- A new role name or CLI starts in the registry. Each copy that stays as text
  must follow it by hand. A copy that was not changed fails a test and does not
  skip a check.
- The two matchers change their text once, to the built form. They accept the
  same agent types.
- Each package and each test fixture that holds a reader holds two more files.
- A new CLI still needs Python code. The registry does not remove that.
- With one role, the gate cannot tell that the CLI that ran is the CLI that
  the dispatcher selected. The Host gives the hook the agent type and the
  agent id, not the request. The report and the receipt name the CLI.
- The gate needs `context.json` beside a receipt. A run that wrote its context
  under another name gets no valid receipt.
- A receipt of an alias run has the effective role `cli-worker`.
- The prompt section does not come from the CLI. It follows the vendor of the
  model, which the catalog gives.

## Considered Options

- Merge the agent files and keep the tables: rejected. Each table needs the
  new name by hand, and a missed one skips a check without a message.
- Let the Python transport read the registry at run time: rejected. One file
  would then decide for the launcher and for its second check, and the test
  fixtures and packages that hold only the transport would need the file too.
- Generate the Python tables and the matchers from the registry: rejected for
  now. A test with the expected text gives the same safety with no generator.
- Keep the role name as the source of the CLI in the gate, with a list of
  permitted CLIs for `cli-worker`: rejected. The gate would accept a receipt
  with no context to compare it with.
- Put the registry in the model catalog: rejected. The catalog is one row for
  each Host, Target Agent and Model. A CLI entry has no Host and no Model.
- Use the bare role `worker` as the one role: rejected. It is a canonical Role
  that a Host resolves, and a Role Alias never pins a Target Agent.
- A registry field for the executable, the adapter path or the prompt section:
  rejected. The key is the executable, the adapter is code, and the prompt
  section belongs to the model vendor.
