# Agent safety projections

This document records how the version 1 agent-safety policy maps to host
sandbox settings and the evidence available for each host. A projection is
usable only within the limits and status recorded here. `NOT_RUN` means the
check has not been observed.

## Host status

| Host | Version and environment | Status | Evidence and limits |
|---|---|---|---|
| Anthropic sandbox-runtime (`srt`) | 0.0.83 on WSL2, Linux 6.18.33.2 x86_64, uid 1000, Node 26.15.0 | Runtime probes completed. CI is `NOT_RUN`. | See the r1 and r2 observations below. |
| Claude Code | Not tested for this projection | Not projected yet | Its documented settings include `sandbox.filesystem.denyRead`, `denyWrite`, `sandbox.credentials.files` deny entries, `permissions.deny` `Read(...)` rules, and `sandbox.failIfUnavailable`. No projected configuration or runtime result is claimed here. |
| Codex | Codex 0.177.3 was used for an earlier canary observation | Not projected yet | The canary read was denied under a permissions profile. This does not verify a dhpk-generated projection. |
| Cursor | The real CLI was unavailable during the earlier investigation | Not projected yet | The available brief records write and network configuration only, with no read-deny control. Read masking would need `srt` or a container. |
| AGY | AGY 1.5.30 was used for an earlier canary observation | Not projected yet; projection held | The canary read passed with `--sandbox`. The earlier brief held projection pending review of the permission documentation. |

The srt CI result remains `NOT_RUN` for every probe row. The probes do not
establish behavior on macOS, native Linux, or other srt versions.

## srt translation and limits

Run `dhpk project srt --print [--agent NAME]` at the workspace root. Print is
the default. Omitting the agent leaves agent-specific resources unavailable.
The command reads the current `.agent-safety.json` and the local profile at
`$XDG_CONFIG_HOME/agent-safety/profile.json`, falling back to
`~/.config/agent-safety/profile.json` when the variable is empty or unset.
HEAD is for inventory only. The trusted launcher must verify the policy
before granting worker access and keep the effective policy, profile and
rendered settings outside worker-writable paths.

| srt setting | Source |
|---|---|
| `denyRead` | `/` and the protected paths enumerated by `dhpk check paths`, represented as literal paths |
| `allowRead` | The workspace, profile `runtimeRead` paths, and outside paths granted by both policy `read` and the current agent's profile resource mappings |
| `allowWrite` | Policy writable directories and the current agent's profile `state`, `token`, and `cache` paths for capabilities listed by policy |
| `denyWrite` | Protected paths, `.agent-safety.json`, `/tmp/claude`, and `/private/tmp/claude`, represented as literal paths where applicable |
| Network | Only destinations present in both policy and profile |

The projector refuses port-qualified destinations in the intersection.
srt 0.0.83 can match ports, but port projection is a follow-up.
A writable outside mount also exposes its
contents, so the entire mount must be readable under the effective policy.
Use a devcontainer or Docker sbx when stronger isolation is required.

The `runtimeRead` field is an optional profile list of absolute or `~`-prefixed
paths. Entries are literal paths and cannot contain globs. It grants read access
outside the workspace for every agent. It grants no write access, does not add
an outside path to repository policy `read`, and does not override protected
paths. The policy cannot add entries to `runtimeRead`.

The WSL2 Bash and Node canary needed these runtime read roots in addition to
the workspace: `/usr`, `/lib`, `/lib64`, `/bin`, `/sbin`, and
`/home/linuxbrew/.linuxbrew`. This is an example from that host and toolchain,
not a portable default. Add only runtime paths needed on the machine running
the agent. The probe also included absolute paths to the scratch `srt` and
`deps` directories for its package and libraries. It needed no `/etc` entry.

The srt 0.0.83 probes observed that a deny rule for a glob such as
`**/*.pem` does not cover matching files created after the sandbox starts.
Because the policy requires those paths to stay protected, projection refuses
that rule by name rather than emitting an incomplete snapshot. The same
fail-closed rule applies to other policies that srt cannot enforce for files
created after launch.

The probe also found an upstream default for `/tmp/claude`. When that directory
exists at launch it remains readable despite literal `denyRead` entries.
Literal `denyWrite` entries for both `/tmp/claude` and `/private/tmp/claude`
are always emitted. Since write denial does not remove the readable default,
projection fails and names `/tmp/claude` if it exists when settings are
rendered. The launcher in issue #1927 must check `/tmp/claude` again at launch
and fail closed if it exists then. The relevant upstream default is in
`dist/sandbox/sandbox-utils.js`
around lines 506–517 and 548–556. The settings cannot disable this default.

Environment passthrough is handled by the launcher work in issue #1927. A
rendered srt configuration alone does not prove that inherited environment
variables are restricted.

## Recorded WSL2 observations

The r1 and r2 probes used synthetic data and an isolated home directory. In
r2, Bash and Node started with `denyRead: ["/"]` and the declared runtime
roots. The undeclared outside read failed, a protected read failed, and a read
under the simulated granted profile path succeeded. Writes in the tested
undeclared temporary and profile convenience directories failed. A
`/tmp/claude` write failed when the directory was absent and when the literal
write deny applied, but a read succeeded when the directory existed.

In r1, the child could read an unrelated sibling and a host marker in
`/tmp`. It could write to existing `~/.npm/_logs`, `~/.claude/debug` and
`/tmp/claude`, while `/tmp` itself was read-only. The PID namespace was
separate. An environment marker passed through. HTTPS returned 200 for the
allowed domain and CONNECT returned 403 for the denied domain. Literal
denies covered existing and absent files. A
protected `new.pem` created after launch remained accessible under a
`**/*.pem` rule in the first launch and was denied on the next launch. These
results support the stated refusal and launcher limits. They do not establish
CI or cross-host behavior.
