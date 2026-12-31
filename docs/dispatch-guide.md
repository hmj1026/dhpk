# Dispatch Guide

> **Languages**: **English** · [繁體中文](./dispatch-guide.zh-TW.md)

Dispatch means that the main session gives a bounded piece of work to a sub-agent with its own context. This guide shows how to use dispatch in dhpk and explains why it works as it does. For every setting and default, see the [configuration reference](./configuration.md#provider-neutral-dispatch-settings).

## The short version

| You want | Do this |
| --- | --- |
| One confirmed task done from start to end | `/dhpk:flow-drive "<task>"`; it picks the roles |
| One specific role | Name it: "Dispatch `dhpk:deep-reasoner` to find why the total is wrong" |
| Another vendor's CLI to write the code | Name the CLI role and the CLI: "Dispatch `dhpk:cli-worker` with codex to …" |
| A second opinion on a code review from the Codex CLI | `/dhpk:change-verdict --mode code --second-opinion=codex-exec` |
| Help to choose | `/dhpk:flow-guide` |

You do not have to choose a model. Each role has a default. The commands are in the form of Claude Code; in Codex, call the skills as `$flow-drive`, `$change-verdict` and `$flow-guide`.

## Two kinds of dispatch

| | Native role | CLI role |
| --- | --- | --- |
| Examples | `fast-worker`, `code-reviewer`, `deep-reasoner` | `cli-worker`, `cli-reasoner`; `cli-reviewer` is internal |
| Who does the work | A sub-agent of the client that you use | A separate program, `codex`, `agy` or `grok`, that a low-effort sub-agent starts |
| Model | A model of your client | A model of the other CLI, with its own account and quota |
| Needs | Nothing more | The CLI installed and signed in |
| Proof of the work | The report and the diff | The same, and a receipt of the CLI run |

Use a native role unless you have a reason for the other. Good reasons are a second opinion from another vendor, a quota that is almost used up, or a model that your client does not offer.

## Choose a role

| Work | Role | Writes files |
| --- | --- | --- |
| Search code, read logs, check state | `Explore` | No |
| Look up library documentation | `docs-lookup` | No |
| Decide a module boundary or contract before the change | `architect` | No |
| Find an unproven root cause during the change | `deep-reasoner` | No |
| Choose the test seam and write the first failing test | `tdd-guide` | Yes |
| Implement a settled specification | `fast-worker` | Yes |
| Replace exact text in named files | `quick-worker` | Yes |
| Write documentation from confirmed sources | `docs-writer` | Yes |
| Review a finished change | `code-reviewer`, and `security-reviewer`, `database-reviewer` and others for their subjects | No |
| Probe a running system with one scenario | `smoke-tester` | No |
| Run a batch of manual test cases | `qa-executor` | Only its results file |

The full roster is in [`agents/INDEX.md`](../agents/INDEX.md). A very small edit needs no dispatch: the main session does it.

Two pairs are easy to confuse:

- **`architect` or `deep-reasoner`:** use `architect` when the structure is not decided. Use `deep-reasoner` when something fails and the cause is not proved.
- **`fast-worker` or `quick-worker`:** `quick-worker` makes one attempt at an edit that needs no judgment. At the first doubt it stops with `RESULT: BLOCKED`, and the work goes to `fast-worker`.

## Write a task that a sub-agent can finish

A sub-agent does not see your conversation. Everything that it needs must be in the task:

```text
Dispatch dhpk:fast-worker.
Goal: the receipt total includes the service charge.
Files: src/receipt.js, tests/receipt.test.js. Change no other file.
Settled: round after the sum, not for each line.
Verification: node tests/receipt.test.js
```

- **Goal:** one outcome.
- **Files:** exact paths. They are the write limit.
- **Settled decisions:** what the worker must not decide again.
- **Verification:** one command. Without it, "done" is only a claim.

If the cause or the design is still open, dispatch a read-only role first and give its conclusion to the writer. The full packet is in the [prompt template](./subagent-prompt-template.md).

## Use a CLI role

### 1. Prepare the CLI

Install `codex`, `agy` or `grok` (Grok Build) and sign in once in your terminal. Check it with `--version`, for example `codex --version`. The transport also needs `/usr/bin/python3`.

- **Sign-in:** the CLI gets only `PATH` and `HOME`, and `grok` gets an empty home with its own sign-in. Use its own login. API keys, `CODEX_HOME` and proxy settings in environment variables do not reach it.
- **Program:** use the real program, not a shim of a version manager. A Codex that npm installed also needs `/usr/bin/node`; without that, use the standalone Codex program.

### 2. Choose the model

Put the target in `.claude/settings.local.json` of the project, or in `~/.claude/settings.json` for all projects:

```json
{
  "pluginConfigs": {
    "dhpk@dhpk": {
      "options": {
        "worker_target": "codex/gpt-6-luna:high",
        "reviewer_target": "codex/gpt-6.1-sol:high",
        "codex_timeout_secs": "900"
      }
    }
  }
}
```

A target has the form `agent/model[:effort]`. A model name alone is refused.

- **Codex without a target** uses the default model of your Codex CLI.
- **AGY or Grok without a target** is `BLOCKED`: it needs a model, in the setting or in the request.
- **Codex effort:** use `low`, `medium`, `high`, `xhigh` or `max`; the model must list it.
- **Grok:** write `grok/grok-4.7:high`. The effort is `low`, `medium`, `high` or `xhigh`. In a report the Target Agent of `grok` is `cursor`.
- **AGY has the effort in the model name.** Write `agy/gemini-4-neon-high`. `:high` is also accepted; another effort is `BLOCKED`.
- **One target for one Role.** `worker_target` holds one agent. With a Codex target there, a `cli-worker` run with `agy` or `grok` needs its model in the request.

A target that names another CLI is your decision to send that kind of work there. Put it in `~/.claude/settings.json` only if that is right for all your projects.

From a dhpk checkout you can check a target without starting a model:

```bash
DHPK_HOST=claude-code node scripts/fast-worker-selector.js --target codex/gpt-6-luna:high
```

`selected_agent` names the role that would do the work. `AVAILABLE` here means that the program was found. It does not prove the sign-in or the access to the model.

### 3. Dispatch it

```text
Dispatch dhpk:cli-worker with codex.
Goal: rename getTotal to getReceiptTotal in src/receipt.js and its test.
Files: src/receipt.js, tests/receipt.test.js.
Verification: node tests/receipt.test.js
```

`cli-worker` runs the CLI that the request names: `codex`, `agy` or `grok`. Without a name it is `BLOCKED`; it does not choose one. The old names `codex-worker` and `agy-worker` are deprecated aliases of it, each fixed to its CLI.

For a hard diagnosis use `dhpk:cli-reasoner` with codex or grok; it runs in a read-only sandbox. `agy` has no option that enforces a read-only run, so this role does not permit it. `codex-reasoner` and `codex-reviewer` are deprecated aliases of `cli-reasoner` and `cli-reviewer`.

### 4. Time limits

A Codex or Grok role gets 360 seconds unless you set `codex_timeout_secs` or `grok_timeout_secs`, or the key of the role, such as `codex_worker_timeout_secs`. `0` turns the limit off. An AGY run gets 300 seconds. A request can shorten that but not extend it, and the two shared keys do not apply. A run that passes the limit ends with the status `TIMEOUT`, and edits that it made before can remain in your files. Look at the diff before you try again.

## Read the result

| Line in the report | Meaning | What to do |
| --- | --- | --- |
| `RESULT: DONE` | The worker says that it finished and that its verification passed | Check the diff and run the verification |
| `RESULT: PARTIAL` | A part is finished | Read which files are confirmed and which remain |
| `RESULT: BLOCKED` | The worker stopped and did not guess | Fix the named cause, or answer the question, and dispatch again |

A report is a claim, not proof. Two checks are independent of it: the diff, and the verification command that you or the main session runs again.

For a CLI role there is a third, the run directory in the work directory:

```text
.claude/artifacts/cli-dispatch/<task-id>-<attempt-id>/
  prompt.txt     what the CLI was asked
  scope.json     the files that it may change
  context.json   the resolved model, effort, time limit and role
  receipt.json   how the run ended
```

A good `receipt.json` has `"status": "SUCCEEDED"` and `"exit_code": 0`. No `receipt.json` means that the run did not end normally.

This message means that a CLI role ended but no receipt was connected to it:

```text
dhpk: dhpk:cli-worker (<id>) ended with no CLI receipt of its own (…); do not take its result as a verified CLI run.
```

The work can still be correct. Treat it as work of unknown origin: read the diff and run the tests.

## Work in parallel

- **Native read-only roles** can run at the same time. Send all reviewers of one change together.
- **Native writers** can run at the same time only when no file belongs to two of them.
- **A read-only CLI run** can share its work directory. A file that changes during the run does not fail it; the receipt lists it in `unattributed_paths`.
- **A CLI writer run** needs a work directory for itself. The transport compares the whole directory before and after the run. Another CLI writer, another agent or your own edit in that directory looks like a write outside the scope, and the run ends as `FAILED`. Only a change below `.claude/artifacts/sessions/`, where hooks write logs, is listed without failing the run. The run still fails when that directory itself is first created during it, so create it before the run in a new worktree. Give each CLI writer its own Git worktree when other work goes on, and do not edit there until it ends.

## How it works

### Why dispatch at all

A long conversation is sent to the model again at each step. A search that reads forty files makes every later step larger. A sub-agent reads those files in its own context and returns a short conclusion. That gives three benefits:

- **Focus:** the main session keeps the goal and the decisions, not the file contents.
- **Cost:** simple work runs on a smaller model.
- **Independence:** a reviewer that did not write the code does not repeat the assumptions of the writer.

It has a price: the sub-agent starts with no knowledge, and details can be lost in both handoffs. So dhpk does not dispatch by the number of files. It dispatches when a separate owner helps.

### Decide, assign, verify

The main session owns the outcome. It decides what is settled, gives each writer a limited scope, and verifies the result. Open questions go to a read-only role before a writer starts, because a writer that must guess produces a change that somebody must undo.

### How the model is chosen

For a native role, the file of the role sets the model and the effort. An explicit `model` or `effort` on the call wins. The rule is to start low and to raise the tier only after a concrete failure. In the `standard` and `strict` hook profiles, a hook refuses to start roles such as `fast-worker` and `qa-executor` on a model that is too small, because a cheap wrong verdict costs more than it saves. The tiers are in [`rules/model-economics.md`](../rules/model-economics.md).

For a CLI role there are two models: the one of the sub-agent that prepares the run and checks it, and the model of the CLI that does the work. `<role>_target` sets the second one.

### What happens in a CLI dispatch

```text
main session
  └─ dhpk:cli-worker            prepares prompt.txt and scope.json
       └─ launcher              reads your settings, checks the paths, writes context.json (0600)
            └─ transport        starts the CLI, limits the time, compares files before and after
                 └─ codex exec  does the work
            receipt.json        written by the transport, not by a model
       └─ runs the verification command and reports
```

- **The context is fixed before the start.** It holds the model, the role, the limit and a hash of the prompt. The wrapper takes nothing from changing environment variables, so the run that you see is the run that was approved.
- **The role limits the CLI.** A reasoner or reviewer gets a read-only sandbox in Codex and Grok. A worker can write in the workspace.
- **The transport finds writes outside the scope.** It reports them and a writer run fails. It does not undo them.
- **Grok has its own limits.** Its sandbox works only on Linux and macOS, so a run on another system is `BLOCKED`. The sandbox always permits writes in `/tmp`, `/var/tmp`, `~/.grok` and, on macOS, your temporary directory, so a read-only run in or around one of them is `BLOCKED` too. A read-only run cannot write, make, move or delete a file elsewhere, but it can change the time stamp or the mode of your files. The receipt lists such a file of the work directory in `unattributed_paths`, but not a file outside it. In a folder that you trust in Grok, the hooks and MCP servers in `.grok/` of the repository also start, inside the sandbox.
- **AGY has a weaker limit.** It runs with its permission prompts off and without a sandbox. The comparison sees only the work directory. A write to another place on your computer is not found, and a separate worktree does not prevent it. Give AGY only tasks for which you accept that.

### Why there is a receipt check

A sub-agent of a CLI role is a model too. In a live test on 2026-12-28 with Grok Build, codex roles looked at small tasks, did them alone and reported `DONE`. The result was correct, but it was not the second model that the user asked for. Text in the role file did not stop this, so a hook now checks it:

1. **At the start** the hook records the agent and tells it to use its own agent id as the task id. This connects one agent to one CLI run.
2. **During the run** the hook refuses the file write tools of the role in a Git work tree. Only `.claude/artifacts/` stays open, for the prompt and the scope.
3. **At the end** the hook looks for a receipt with that task id: a successful one, or any one when the report says `RESULT: PARTIAL`. A receipt counts only when the matching `context.json` of the same run is beside it. Without one, it stops the agent and says what to do, at most once for a missing receipt and once for a CLI that still runs. After that the agent can end, and you see the message above.

The hook does not block forever, because a mistake of the hook must not trap an agent. `RESULT: BLOCKED` always passes: to say "I could not run the CLI" is a correct answer.

The check has limits. It does not see a write through a shell command, and it cannot see an edit that the agent made itself beside a successful CLI run. With `RESULT: DONE` it shows that the CLI ran and succeeded; with `PARTIAL`, only that it ran. It never shows that the change is correct. That is why the diff and the tests stay necessary.

### Why another CLI is never started silently

If the selected CLI is missing or not signed in, the role returns `BLOCKED`. It does not do the task itself and does not guess a different model. Automatic selection of a worker stays with your client unless you set `cross_provider` to `true`, because another CLI sends your code to another vendor and uses another account. A `<role>_target` that names another CLI is such a choice too, and `cross_provider` does not block it.

## Differences between clients

| Client | Native roles | CLI roles | Receipt check |
| --- | --- | --- | --- |
| Claude Code | Yes | `codex`, `agy` and `grok` | Yes |
| Grok Build | Yes; they run on the model of the session | `codex` and `agy`; `grok` is refused, use a native role | Yes |
| Codex | Yes, after `$dhpk-setup` installs the subagents | No; the native roles do the work | Not needed |
| AGY | The roles that the plugin loads | No supported route | No |

Grok Build ends a process that was started with `&` or `nohup` a few seconds after the shell call. The CLI is then killed and writes no receipt. The roles are told to use the background option of the shell tool in place of it.

## Find a problem

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `launch-cli-dispatch: BLOCKED: settings file cannot be used` | A settings file is not valid JSON | Correct the file; dhpk does not skip it |
| `BLOCKED` with the name of a removed key | An old key such as `codex_worker_model` | Use the key in [the replacement table](./configuration.md#removed-in-0690) |
| `AGY model must resolve explicitly` | No model for a run with `agy` | Set `worker_target` to an `agy/…` target, or name the model in the request |
| Receipt status `FAILED`, and `out_of_scope_paths` is empty | The CLI itself failed: signed out, model refused or quota used up. The receipt does not keep its message | Read the redacted end of the CLI's error text in the output of the run |
| Receipt status `TIMEOUT` | The task is too large for the limit | Check the diff, split the task, or raise `codex_timeout_secs` or `grok_timeout_secs` (not for AGY) |
| Receipt status `FAILED`, and `out_of_scope_paths` is not empty | A writer run: a file that is not in the scope changed during it, by the CLI or by something else | Read the listed paths; add the file to the task or use a separate worktree |
| "ended with no CLI receipt of its own" | The agent did not use the CLI, or did not name the receipt | Read the diff and run the tests; dispatch again if you need the other model |
| "changes files only through its CLI launcher" | A CLI role tried to edit a file itself | No action; the role must use the CLI |
| A dispatch used a different model than you expected | An explicit `model` on the call, or the default of the role | See the report below |

From a dhpk checkout, this report lists the model, the effort and the size of past dispatches in Claude Code:

```bash
node scripts/dispatch-telemetry-report.js --since 2026-12-28
```

## Related references

- [Configuration](./configuration.md): every key, default and layer.
- [Hook extension](./hook-extension.md): the hooks that take part in a dispatch.
- [Execution policy](../rules/execution-policy.md): the rules that the main session follows.
- [CLI worker contract](../agent-traps/_common/cli-worker-contract.md): the exact steps of a CLI role.
- [ADR-0043](./adr/0043-flow-drive-dispatches-by-task-kind.md) and [ADR-0020](./adr/0020-provider-is-a-model-vendor-not-a-host-runtime.md): why dispatch goes by kind of task, and what "provider" means.
