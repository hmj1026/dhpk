# Agent safety projections

This document records how the version 1 agent-safety policy maps to host
sandbox settings and the evidence available for each host. A projection is
usable only within the limits and status recorded here. `NOT_RUN` means the
check has not been observed.

## Host status

| Host | Version and environment | Status | Evidence and limits |
|---|---|---|---|
| Anthropic sandbox-runtime (`srt`) | 0.0.83 on WSL2, Linux 6.18.33.2 x86_64, uid 1000, Node 26.15.0; CI job `ubuntu-26.04` | WSL2 runtime probes completed. CI: srt did not start. | WSL2: see below. CI: [run 49258858425](https://github.com/hmj1026/dhpk/actions/runs/49258858425) (`runs-on: ubuntu-26.04`). User namespaces available (`unshare --user` exited 0). `kernel.apparmor_restrict_unprivileged_userns=1`. `bwrap-userns-restrict` not loaded. Start error quoted below. Runtime port probe `NOT_RUN`. |
| Claude Code | 2.1.346 on WSL2, Linux 6.18.33.2 x86_64, Node 26.15.0 | Projector and `failIfUnavailable` observed; canary read `NOT_RUN` | Run `dhpk project claude --print [--agent NAME]` at the workspace root. The command reads `.agent-safety.json` and `$XDG_CONFIG_HOME/agent-safety/profile.json`. Runtime probe: `NOT_RUN` — `claude -p <prompt> --settings <projected-json> --allowedTools Read` exited 1 with `sandbox required but unavailable: sandbox is enabled but dependencies are missing: socat not installed` and `Refusing to start without a working sandbox (see sandbox.failIfUnavailable).` The denied-path canary, `sandbox.credentials.files`, and `Read(/abs)` directory matching were not exercised because the CLI did not start. |
| Codex | Codex CLI 0.177.4 on WSL2, Linux 6.18.33.2 x86_64 | Sandbox canary completed | See the Codex section below. |
| Cursor | The real CLI was unavailable during the earlier investigation | Not projected yet | The available brief records write and network configuration only, with no read-deny control. Read masking would need `srt` or a container. |
| AGY | AGY 1.5.30 was used for an earlier canary observation | Not projected yet; projection held | The canary read passed with `--sandbox`. The earlier brief held projection pending review of the permission documentation. |

The ubuntu-26.04 CI observation is in the section below. These probes do not
establish behavior on macOS, native Linux, or other srt versions.

## Codex translation and limits

Run `dhpk project codex --print [--agent NAME]` at the workspace root. Print is the
default. The command reads the current `.agent-safety.json` and the trusted
profile at `$XDG_CONFIG_HOME/agent-safety/profile.json`, falling back to
`~/.config/agent-safety/profile.json` when the variable is empty or unset.

The projector sets `default_permissions` to `dhpk-agent-safety`,
`permissions.dhpk-agent-safety.filesystem.":minimal"` to `"read"`, each srt-style
`allowRead` root to `"read"`, the workspace to `"write"` only when `writable`
contains `**`, to `"read"` when `writable` is empty, and refuses narrowed
writable patterns by name otherwise. When the workspace is writable it also maps
`"<workspace>/.agent-safety.json"` to `"read"`. Literal protected paths map to
`"deny"`. Workspace-root globs use
`permissions.dhpk-agent-safety.filesystem.":workspace_roots"` with `"none"`.
It refuses projection when the Codex `packages` install directory is not covered
by the effective `allowRead` roots. It does not emit `deny_read`.

A WSL2 sandbox canary at Codex CLI 0.177.4 used a worktree `CODEX_HOME`
(`.scratchpad/codex-canary/codex-home`) whose `config.toml` is the
`dhpk project codex --print` output and whose `packages` entry symlinks the
host install. With `profile.runtimeRead` granting `/usr`, `/bin`, and the host
`packages` root, against `.scratchpad/codex-canary/repo` where policy protects
`locked`:

`CODEX_HOME=<worktree-codex-home> codex sandbox -P dhpk-agent-safety -C <workspace> -- cat locked`

printed `cat: locked: Permission denied` and exited 1. The control
`... -- cat allowed.txt` printed `allowed` and exited 0. With the same profile,
`... -- cat .agent-safety.json` exited 0 and
`... -- sh -c 'echo x >> .agent-safety.json'` printed
`cannot create .agent-safety.json: Read-only file system` and exited 2, so the
policy file uses a nested `"read"` grant under the writable workspace root.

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
| Network | `allowedDomains` contains the intersection of policy and profile destinations, including port restrictions |

For each policy and profile pair with the same host, the projector emits
`host` if neither specifies a port, or `host:port` if only one specifies a
port or both specify the same port. Different ports yield no entry.
The projector lowercases DNS names and keeps IPv6 brackets, as in `[::1]:443`.
It removes duplicates but keeps both `host` and `host:port` when separate
pairs allow them. srt allows the union of these entries.

Port enforcement was verified only in the srt 0.0.83 source.
See `dist/sandbox/domain-pattern.js` lines 38-69 and 133-136 for parsing and
validation, lines 186-191 for matching, and `dist/sandbox/sandbox-manager.js`
lines 546-550 for the allow check. On ubuntu-26.04 CI ([run 49258858425](https://github.com/hmj1026/dhpk/actions/runs/49258858425)) the runtime port probe is `NOT_RUN` because srt did not start: `apply-seccomp: write /proc/self/setgroups (nested userns is capability-restricted; caller must provide CAP_SYS_ADMIN): Permission denied`.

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
rendered. The launcher checks both paths again immediately before starting
srt and refuses if either exists. The relevant upstream default is in
`dist/sandbox/sandbox-utils.js`
around lines 506–517 and 548–556. The settings cannot disable this default.

## Run a command under srt

Install the beta `@anthropic-ai/sandbox-runtime@0.0.83` separately on a
trusted PATH. From the root of an independent clone, use
`dhpk run [--agent NAME] -- <cmd...>`. Linked worktrees share Git metadata
and are refused. For example, run `dhpk run -- claude` with the host's own
sandbox off. Nesting another sandbox may require `allowNestedUserNamespaces`,
which weakens isolation and is never enabled by this launcher. Use a
devcontainer or Docker sbx for stronger isolation. Host nesting remains
`NOT_RUN`. CI port enforcement is recorded in the ubuntu-26.04 section.

The launcher requires `dhpk check paths` to return zero. Both protected
matches (1) and incomplete scans (2) prevent launch. HEAD supplies inventory
only. Each launch projects the working policy and trusted profile with the
selected agent, writes a fresh mode 0600 file in a private directory under
`~/.local/state/agent-safety/` outside the workspace and all write grants,
then verifies that the file is regular and its bytes match the buffer written.
Even one extra newline stops the launch, as do missing srt, projection errors
and missing or empty settings. The launcher removes the directory after srt exits.
There is no settings override or fallback.

srt passes inherited variables through. The launcher keeps names that both
`env` lists grant, plus `HOME` so srt resolves the same home-relative defaults
as the projector and `PATH` to find Node, shell and sandbox helpers. Before
spawn, the launcher removes ungranted `NODE_V8_COVERAGE` from its own environment
because Node copies it even with an explicit child environment. The same rule
applies to the extra variables Node copies on z/OS. The launcher drops
relative, missing and worker-writable PATH directories. Keep the launcher,
toolchain, profile and state directories under trusted control.

On WSL2, `srt --settings FILE -- bash -c SCRIPT test -- 'two words' ''`
preserved the child `-c`, literal `--`, space and empty argument and returned
37 when the script exited 37. dhpk passes an argument array directly to srt.

## Recorded ubuntu-26.04 CI observations

GitHub Actions [run 49258858425](https://github.com/hmj1026/dhpk/actions/runs/49258858425), job `srt probe on ubuntu-26.04`, `runs-on: ubuntu-26.04`, head `6db79e7c`, 2026-12-14.

```
PROBE runner: PASS Ubuntu 26.04.1 LTS 7.0.0-1020-azure ImageVersion=20261129.15.1
PROBE install: PASS /usr/local/bin/srt
PROBE srt-version: PASS 0.0.83
PROBE userns-unshare: PASS unshare --user true exited 0
PROBE userns-clone-sysctl: PASS unprivileged_userns_clone=1
PROBE userns-apparmor-restrict: PASS kernel.apparmor_restrict_unprivileged_userns=1
PROBE apparmor-bwrap-profile: PASS bwrap-userns-restrict not loaded
PROBE srt-start: FAIL apply-seccomp: write /proc/self/setgroups (nested userns is capability-restricted; caller must provide CAP_SYS_ADMIN): Permission denied
PROBE port-listeners: PASS local listeners on 18081 and 18082 reachable outside srt
PROBE port-allowed: NOT_RUN srt did not start
PROBE port-other: NOT_RUN srt did not start
PROBE port-malformed: NOT_RUN srt did not start
```

srt did not start on this image. The runtime port probe is `NOT_RUN` with the
`srt-start` error above.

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
