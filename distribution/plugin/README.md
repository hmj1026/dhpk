# dhpk

dhpk is a development harness for coding agents. It adds workflow skills and role-based agents that take a software change through planning, implementation, review, and verification. One package serves Claude Code, Codex, Antigravity CLI (AGY), and Grok Build.

## Prerequisites

- A signed-in client of one of the four hosts.
- `git`, `bash`, and Node.js 24 or newer for the skills and agents that run scripts.
- Optional: the `codex` CLI for `cli-worker`, `cli-reasoner`, `cli-reviewer` and their `codex-*` aliases, the `grok` CLI for the same three roles, and the `agy` CLI for `cli-worker` and its alias `agy-worker`. Each reports `BLOCKED` when its CLI is missing.

## What each host loads

| Host | Skills | Agents | Hooks |
| --- | --- | --- | --- |
| Claude Code | yes | yes | yes |
| Codex | yes | after you run `$dhpk-setup` | no |
| Antigravity CLI | yes | yes | no |
| Grok Build | yes | yes | yes |

Antigravity CLI also loads the rules under `rules/`. The package ships no MCP server.

## Main skills

| Skill | Use it to |
| --- | --- |
| `flow-guide` | Choose a workflow or the next action. Read-only. |
| `flow-drive` | Complete one bounded task and report the evidence. Runs only when you ask for it. |
| `tdd-workflow` | Build a feature or a fix test first. |
| `failure-diagnose` | Reproduce a failure and find its cause. |
| `code-trace` | Follow symbols, callers, and data flow in unfamiliar code. |
| `diff-review`, `change-verdict` | Review a branch, a pull request, or pending changes. |
| `repo-verify`, `precommit` | Run the checks of a repository. |
| `git-smart-commit`, `create-pr` | Split changes into commits and open a pull request. |

Some skills serve one host only: `dhpk-setup` installs the Codex agents and does nothing on another host.

## Example workflow

1. "Plan a software change in this repository."
2. "Implement the plan test first."
3. "Review this code change for risks."
4. "Run the repository checks and report the result."

## Files and network

Skills and agents run through the model, tools, and permissions of your host. An agent that calls the `codex`, `agy` or `grok` CLI sends its task to that provider.

## Install, update, and remove

See the [installation guide](https://github.com/hmj1026/dhpk/blob/main/docs/platform-installation.md).

## Support and license

Source and issues: <https://github.com/hmj1026/dhpk>. Licensed under [MIT](https://github.com/hmj1026/dhpk/blob/main/LICENSE).
