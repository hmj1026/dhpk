# Pre-execution guards judge only the command text

Status: accepted

## Context

The **Pre-Exec Guards** (Credential Guard, **Git Gate**, Destructive Gate, Worker Write Guard, and module pre-commit hooks; see
[GLOSSARY](../../GLOSSARY.md)) inspect an agent
command before it runs. Reviews for #1389, #1392, and #1396 found bypasses
that no text inspection can see: a script written and then executed in the
same command (`cat <<'EOF' > s.sh ... EOF; sh s.sh`), and an interpreter's
code string (`python3 -c 'open(".env")'`, and the node, ruby, and perl
equivalents). Closing them would mean blocking every write-then-execute and
every interpreter code argument, which would block many legitimate commands.

## Decision

Pre-execution guards defend against habitual or accidental bypasses, not
against an agent that deliberately searches for one. Their Text Guard Scope
is what the command text itself states, the same boundary that
[ADR 0034](0034-credential-guard-runs-read-only-git-listings.md) keeps when it
runs read-only git listings only for what the text names. Content produced or written at run
time is out of scope and is accepted, not fixed. Permission mode and review
cover that content.

Inside the scope, a guard that meets a construct it cannot resolve still
fails closed. The Credential Verdict and the Git Verdict both block when a
sensitive token (a Protected Path, or the word `git` in command position) appears next to `eval`,
`source`, `cd -`, `CDPATH`, or a here-string fed to a shell. Since 2026-12-31 (#2783) the
Credential Guard does so only on evidence of a Protected Path; the
[Freeze section of ADR 0054](0054-enforce-agent-safety-below-the-host-not-by-parsing-commands.md#freeze)
gives the rule.

## Consequences

- A bypass report is triaged with a two-track intake rule:
  - **Accepted track:** a real-session miss or false block, or a fail-open defect on an already-marked `unresolved` state whose fix stays fail-closed without expanding parser syntax.
  - **Rejected track:** any **Constructed Bypass** (a shape crafted to defeat a **Pre-Exec Guard** rather than observed in a real session), write-then-execute, interpreter code strings, or removing `.git/hooks/pre-commit`. Close these as accepted with a pointer to this ADR (#1473). From #1380 to #1468 such reports grew the shared parser from about 500 to 8,251 lines and added false blocks.
- When guards disagree about one command, the result follows how bash parses
  that command. The guard layers share one parser so they cannot disagree.
- One exception, decided by the maintainer (#1515): risky git text that the
  command states stays risky through a copy into another variable, a loop
  variable, the positional parameters, or a case-folding attribute. The rule
  is narrow instead of a ban on every dynamic command word: on 9,142 related
  commands from real sessions it added no block. A value that is built at run
  time (a decoder, a command's own output) stays accepted.
- A false block of a legitimate command is always accepted as a bug.
- Changes to any **Pre-Exec Guard** undergo **Guard Review**: verify cross-guard regressions against the base branch and check real-session false-block counts, never adversarial bypass hunting.
- Verification that must hold against a deliberate bypass belongs on the
  server: a required status check on the protected branch.
