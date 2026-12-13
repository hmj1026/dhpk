# Agent Safety Policy Specification

Version 1, 2026-12-12

This document is normative. **MUST**, **MUST NOT**, **REQUIRED**, **SHOULD**,
**SHOULD NOT**, and **MAY** are used as described by RFC 2119.

The specification defines a repository policy and a per-user local profile.
Implementations MUST enforce their intersection. A repository MUST NOT grant a
resource that the local profile does not grant.

## Files and version

The repository policy MUST be named `.agent-safety.json` at the repository
root. The local profile MUST be untracked and MUST be read from
`$XDG_CONFIG_HOME/agent-safety/profile.json`. When `XDG_CONFIG_HOME` is unset
or empty, the profile MUST be read from `~/.config/agent-safety/profile.json`.
The profile MUST NOT be committed to the repository.

Both files MUST be UTF-8 JSON objects with the integer field `"version": 1`.
Every field shown below is REQUIRED. An array MAY be empty. An implementation
MUST reject a wrong version, a missing required field, an unknown field, a
wrong field type, or any unsupported rule. Rejection MUST fail closed: the
implementation MUST deny the operation and MUST NOT silently ignore the bad
field or fall back to a less restrictive policy.

The policy in force MUST be read from a source outside the worker's writable
paths. The repository policy file MUST NOT be writable by the worker, even if
another writable pattern would otherwise match it.

## Repository policy

The policy object has exactly these fields:

```json
{
  "version": 1,
  "protected": [".env", "**/*.pem"],
  "writable": ["src/**", "tests/**"],
  "read": ["~/shared-data/**", "../build-cache/**"],
  "network": ["api.example.com:443"],
  "env": ["LANG", "TZ"],
  "capabilities": ["git-push", "forge-api"]
}
```

- `protected` is a list of workspace-relative path globs. A matching path MUST
  be denied for both reads and writes.
- `writable` is a list of workspace-relative directory patterns. Each entry
  MUST have the form `<dir>/**`, where `<dir>` contains no glob characters, or
  be `**` to cover the whole workspace. Any other `writable` entry MUST make
  the policy invalid, and `loadPolicy` MUST reject it. A write inside the
  workspace MUST be denied unless it matches this list. The policy file
  `.agent-safety.json` remains unwritable regardless of this list.
- `protected` and `read` entries retain the full glob dialect described below.
- `read` is a list of path globs for additional reads outside the workspace.
  Such a read is allowed only when it also falls inside a profile-mapped
  resource for the current agent and an enabled capability. The local profile
  MAY independently grant read-only runtime access as described below.
- `network` is a list of allowed destinations. It MUST be intersected with the
  local profile's `network` list.
- `env` is a list of inherited environment variable names. It MUST be
  intersected with the local profile's `env` list. All other inherited
  variables MUST be cleared before the worker starts.
- `capabilities` is a list of named grants, such as `git-push` or `forge-api`.
  A listed capability is usable only when the local profile maps that
  capability for the current agent.

## Local profile

The local profile has these required fields and MAY also include `runtimeRead`:

```json
{
  "version": 1,
  "network": ["api.example.com:443"],
  "env": ["LANG"],
  "capabilities": {
    "forge-api": {
      "codex": {
        "state": "~/.local/state/codex",
        "token": "~/.config/codex/auth.json",
        "cache": "~/.cache/codex",
        "socket": "~/.ssh/agent.sock"
      }
    }
  }
}
```

`capabilities` maps a capability name to agent names, and each agent maps zero
or more of `state`, `token`, `cache`, and `socket` to host paths. Resource
paths MUST be absolute or begin with `~`; they MUST NOT contain glob syntax.
`state`, `token`, and `cache` paths grant read and write access to that resource
for the named agent when the repository policy also lists the capability.
`socket` identifies a host socket that a launcher MAY expose for the named
capability; the operating-system confinement layer MUST restrict use of that
socket to the declared capability.

The profile's `network` and `env` lists are the user's maximum grants. A
request is allowed only if both the repository policy and profile allow it.
The workspace itself is the base read/write scope: reads inside it are allowed
unless protected; writes inside it still require a match in `writable`.

`runtimeRead` is an optional array of literal absolute or home-relative paths
(`~` or `~/...`). It defaults to an empty array. Glob syntax MUST be rejected.
Every agent MAY read an outside-workspace path at or below a canonical
`runtimeRead` root. This field never grants writes or overrides protected
paths. A repository policy MUST NOT contain `runtimeRead`.

For any other outside-workspace read, both conditions MUST hold:

1. The resolved path matches a repository `read` entry.
2. The resolved path is within a `state`, `token`, or `cache` path mapped for
   the current agent under a capability listed by the repository policy.

For an outside-workspace write, the resolved path MUST be within a mapped
`state`, `token`, or `cache` path for the current agent under a capability
listed by the repository policy. An implementation MUST NOT treat a profile
mapping for one agent as a grant to another agent.

## Paths and glob matching

Policy paths and operation paths MUST use `/` as the separator. Implementations
MUST accept native path separators in operation inputs and normalize them to
`/` before matching. A relative path MUST resolve from the workspace root.
`~` and `~/...` MUST expand to the current user's home directory in path values
from the policy, profile, and operation request. A path that resolves outside
the workspace MUST be treated as outside even if its input was relative.

On POSIX, a backslash is a literal filename character; implementations MUST
normalize only native path separators or MUST reject ambiguous backslash input.
POSIX implementations MUST NOT translate `\` to `/`; Windows implementations
may normalize both separators.

Windows absolute paths MUST use either a drive-rooted form such as `C:/repo`
or a UNC form such as `//server/share/repo`. This rule applies to the workspace,
home, profile resource paths, absolute policy paths, operation paths, and
canonical paths returned by `realpath`. Drive-relative and root-relative
Windows paths MUST be rejected. Device namespace paths such as `//?/C:/repo`
MUST also be rejected. A Windows relative path MUST NOT contain a drive or
share prefix and MUST resolve from the workspace root.

The glob dialect is deliberately small:

- `*` matches zero or more characters within one path segment and MUST NOT
  match `/`.
- `**` matches zero or more characters across path segments. A `**/` prefix
  MUST match zero or more complete segments, including none, so `**/*.pem`
  matches both `key.pem` and `private/key.pem`.
- A terminal `/**` MUST match its base path and zero or more descendant
  segments, so `secrets/**` matches `secrets`, `secrets/key`, and
  `secrets/nested/key`.
- A glob pattern MUST NOT end with `/`; an implementation MUST reject it.
  Operation paths MUST have trailing separators removed during normalization
  before matching.
- Braces and extglobs are not supported. An implementation MUST reject a
  pattern containing brace expansion or extglob syntax.
- All other characters are literal. `?` and bracket expressions are not
  wildcard syntax.

Matching MUST be case-sensitive on every operating system. On macOS and
Windows, the underlying filesystem may be case-insensitive; implementations
MUST still compare the canonical path spelling and patterns without
case-folding. A policy MUST NOT gain access because the host filesystem treats
two differently cased names as equivalent.

Implementations MUST resolve symlinks to their target before applying
`protected`, `writable`, `read`, or profile-resource matching. If a path cannot
be resolved, the operation MUST be denied. Every `read` or `write` decision
MUST receive a `realpath` function. It MUST receive the normalized absolute
candidate and return its absolute canonical target. A missing resolver, a
resolver error, or a non-absolute result MUST deny the operation. A process
launcher MUST supply its operating system's canonicalization.

Before any containment, protected-path, policy-file, or profile-resource
comparison, an implementation MUST canonicalize the normalized absolute
workspace root, requested path, repository policy file path, and each profile
resource root it uses through the same resolver. The policy-file path is the
canonical workspace root joined with `.agent-safety.json`. Implementations MUST
canonicalize the workspace root before resolving relative requested paths, and
MUST compare only the resulting canonical paths. Failure to canonicalize any
required root MUST deny the decision.

When a requested path or profile resource does not exist (`ENOENT`), an
implementation MUST walk up to the deepest existing ancestor, resolve that
ancestor through `realpath`, and append the remaining literal segments
(rejecting any `..` segment). If resolving an existing ancestor fails, or if
no existing ancestor resolves to a valid absolute canonical path, the operation
MUST be denied. When the repository policy file `.agent-safety.json` does not
exist (`ENOENT`), its canonical path is the canonical workspace root joined with
`.agent-safety.json`; any other resolution failure for the policy file MUST deny
the decision. File creation remains enforced by the operating-system layer; the
resolver only decides.

Protected matches take precedence over every allow. Implementations MUST
evaluate a resolved target against `protected` before granting a read or
write.

## Network and environment matching

An empty repository or profile `network` list MUST deny every destination.
Any destination that does not match an entry in both lists MUST be denied.

A network entry is a DNS host, IPv4 address, or bracketed IPv6 address, with an
optional decimal port from 1 through 65535. A host entry without a port allows
any port for that host; an entry with a port allows only that port. Network
matching MUST compare host names without regard to DNS letter case and MUST
compare ports exactly. Schemes, paths, wildcards, and CIDR notation are not
valid entries.

The `env` list contains exact variable names matching the portable identifier
form `[A-Za-z_][A-Za-z0-9_]*`. Environment names are case-sensitive. A variable
is inherited only when its name appears in both the repository policy and the
local profile.

## Decision API

A reference resolver MUST expose `loadPolicy(obj)` and `decide(request)`.
`loadPolicy` MUST validate the repository policy and throw on invalid input.
`decide` MUST return `{ "allowed": boolean, "reason": string }` and MUST fail
closed for an invalid profile, missing context, malformed request, or unknown
operation. Its supported operations are:

- `read`: `path` is a file path.
- `write`: `path` is a file path.
- `connect`: `path` is the destination in `host[:port]` form.
- `env`: `path` is the environment variable name.

The reference resolver is pure: it MUST NOT read the policy, profile,
filesystem, or process environment. Every `read` or `write` request MUST
include the injected `realpath` function required above; the resolver MUST
deny a request when it is missing or cannot resolve the candidate.
Implementations MUST keep policy loading outside any path the worker can
change.

## Conformance

An implementation conforms to version 1 only if it passes every case in the
shared conformance suite in `tests/fixtures/agent-safety-policy/conformance.json`
or an equivalent suite implementing the same cases. The suite includes
per-case synthetic realpath mappings so a runner can test symlink behavior
without depending on its host filesystem. A second implementation MUST be
able to run the suite without depending on any particular tool or project.

The fixture is a JSON array, and an adapter MUST process every case. For
`expected: "invalid"`, the adapter MUST require `loadPolicy(policy)` to reject.
For `expected: "allow"` or `"deny"`, the adapter MUST pass `policy`, `profile`,
`workspace`, `home`, `op`, `path`, and optional `agent` to its implementation,
then compare its boolean `allowed` result with the expected value. Its decision
result MUST also include a string `reason`.

For path cases, the optional `realpaths` object maps normalized absolute
candidates to absolute canonical targets. If `realpaths` is omitted, unmapped
candidates resolve to themselves; if `realpaths` is `null`, the adapter MUST
omit `realpath`. If a `realpaths` entry maps a candidate to `null`, the
injected `realpath` function MUST fail with an `ENOENT` error (for example,
throwing an `Error` with `code = 'ENOENT'`) to represent a missing path. The
adapter MUST NOT consult the host filesystem; these rules make the cases
deterministic and let another implementation map fixture fields to its own API
without depending on project-specific test code.

One implementation of this specification is shipped by dhpk.
