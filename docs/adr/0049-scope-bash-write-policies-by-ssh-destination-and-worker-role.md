# Scope Bash write policies by SSH destination and worker role

Status: accepted

## Context

A read-only worker redirected output to a production host in [#1732].
A worker used Bash to edit a source file under an Edit/Write-only brief in
[#1733]. The Bash guard already inspects the command carried by an SSH
Remote Wrapper. The two cases need different information to decide which
write restriction applies.

[#1732]: https://github.com/hmj1026/dhpk/issues/1732
[#1733]: https://github.com/hmj1026/dhpk/issues/1733

## Decision

Both policies use the shared shell inspection and the
[Text Guard Scope in ADR-0037](0037-pre-exec-guards-judge-command-text-only.md).
The SSH policy takes its scope from consumer configuration and the
destination named in the command. The worktree policy takes its scope
from the Claude Code role and the paths named in the command. Both run
alongside the credential and Git verdicts.

### Production SSH

The consumer's global and project production host lists are additive.
An empty effective list disables the policy. Once enabled, it applies to
both the main Claude Code session and its subagents. Match the destination
stated in the SSH command against the configured names. Identifiable hosts
outside the list receive the existing guard checks. A destination that
cannot be identified while the policy is enabled, or malformed host
configuration, produces an SSH refusal with a diagnostic.

On a listed host, permit recognized read-only commands with read-only
options, including log queries and service status queries. Every remote
pipeline stage must qualify. Refuse remote writes, service changes,
interactive shells, and operations the guard cannot classify as read-only.
Track whether a redirect belongs to the remote command or the local shell.
The agent can return the result of a permitted query to authorized local
scratch. Production writes use the consumer's approved operations workflow.

### Worker edits

Scope the initial rule to Bash calls from the `fast-worker` and `tdd-guide`
roles identified by Claude Code's `agent_type` hook field. Refuse directly
visible writes inside the worktree, including writes to tracked, untracked,
ignored, and newly created files. Point the worker to Edit/Write for source
edits. Authorized scratch writes use a location outside the worktree.
The coordinator runs repository-writing generators and formatters when
the assignment authorizes them. This uses the role information the Host
already exposes and avoids relying on a free-text brief to grant exceptions.

For review, the coordinator supplies the tool records and the applicable
write authorization. The reviewer flags shell writes shown to exceed that
authorization. The `Shell-written files` field can also record authorized
exceptions. Record `UNKNOWN` when the write mechanism or authority cannot
be established.

## Verification

- Exercise each policy through the direct guard and the Bash dispatcher
  using command text fixtures on synthetic hosts and temporary paths.
- For SSH, verify that the same query is permitted without a redirect or
  with a local scratch redirect and refused with a remote write. Cover
  listed, unlisted, and unidentifiable destinations, invalid configuration,
  and read-only versus mutating service operations.
- For worker edits, verify refusals for in-place edits and new-file
  redirects, including ignored paths, and verify that authorized scratch
  writes and Bash calls outside the named roles receive existing checks.
  Observe the role field on benign Bash calls from both installed roles.
