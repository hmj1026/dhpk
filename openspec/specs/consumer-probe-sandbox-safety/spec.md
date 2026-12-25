# Consumer Probe Sandbox Safety Specification

## Purpose

Define the bounded OS sandbox of the release consumer probes. The probe of the
retired Cursor CLI that first required it is deleted (#2608); the Codex, AGY,
and Claude probes still run inside this sandbox.

## Requirements

### Requirement: Consumer probes run in a verified bounded sandbox

An executing consumer probe of `consumer-platform-probe.js` SHALL run the client
in a verified bubblewrap namespace with a read-only root, masked host secret
roots, a read-only bind for only the required client runtime root, and writable
paths contained below a private temporary root. The probes SHALL request a
disabled network, and the namespace SHALL die with its parent. A verified
sandbox executable MUST be a non-symlink, root-owned executable under
non-writable ancestors. Writable probe paths MUST be real non-symlink
directories contained below the private temporary root. Normal home
installations SHALL bind only the physical directory containing the resolved
client executable; a trusted Homebrew-style `.linuxbrew` prefix MAY be rebound
only when absolute sibling libraries require that self-contained runtime tree.
Direct home-root and direct `.local` executables SHALL be rejected. If the
sandbox cannot be established or a writable path is unsafe, the probe SHALL
return `BLOCKED` without starting the client outside the sandbox. A timeout or
an output-limit event MUST return `BLOCKED` with bounded, redacted evidence.

#### Scenario: PATH shims cannot become sandbox backends

- **WHEN** a regular user-owned `bwrap` or `unshare` shim appears before the
  system executable on `PATH`
- **THEN** the shim is ignored, the probe uses a verified trusted executable,
  or the requested sandbox remains unavailable; the shim MUST NOT be executed

#### Scenario: Host secrets and caller paths stay outside the namespace

- **WHEN** a probe runs with a client under the host home directory or a
  writable path outside the private temporary root
- **THEN** host secret roots remain masked, only the client runtime subtree is
  rebound read-only, and the probe is `BLOCKED` instead of creating a writable
  bind outside the private temporary root

#### Scenario: A client that does not finish is blocked

- **WHEN** the client does not exit before the finite timeout
- **THEN** the probe returns `BLOCKED` with the timeout evidence and does not
  claim a consumer `PASS`
