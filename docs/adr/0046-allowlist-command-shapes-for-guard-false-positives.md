# Allowlist exact command shapes for Bash guard false positives

Status: accepted

## Context

The 2026-11-25..12-02 lesson-learn run found three recurring Bash guard false
positives (#1682):

- Glob reads such as `cat docs/*.md` are blocked as ambiguous read targets;
  agents abandoned the read in 25 of 30 cases.
- A `cd ABS && git grep ... -- PATHSPEC` listing is blocked about 50 times,
  although the same listing with `git -C ABS` is allowed under
  [ADR-0032](0032-allow-recursive-reads-when-roots-hold-no-protected-paths.md)
  and [ADR-0034](0034-credential-guard-runs-read-only-git-listings.md).
- A quoted here-document fed to `python3` is read as shell, so Python code such
  as `rows.append((i, 'USER'))` is blocked as shell arithmetic.

## Decision

The guard keeps its general analysis unchanged and allows three exact command
shapes, implemented in `scripts/hooks/_lib/command_shapes.py`:

- **Glob read**: `[cd ABS &&] READER FLAGS [PATTERN] OPERANDS [| TAIL]` with a
  fixed reader, flag, and tail list. Each glob is expanded as a superset of
  bash and zsh matching (case-insensitive, dotfiles included, one directory
  level, 256 matches, 300 ms). Every match must be a regular file inside the
  working directory that is not a Protected Path. The expanded literal command
  must also pass the existing credential analysis.
- **Cd listing**: `cd ABS && git grep FLAGS PATTERN -- PATHSPEC...` or
  `cd ABS && git ls-files -- PATHSPEC...`. It is allowed only when the
  equivalent `git -C ABS ...` command passes the existing listing judge.
- **Runner here-document**: the whole command is
  `RUNNER [-] <<'DELIM'`, a body, and `DELIM`, with RUNNER `python3`, `python`,
  or `node`. The body is interpreter code and is not parsed as shell, but it
  receives the same code-string checks as a `-c`/`-e` payload: `curl|sh`,
  `rm -rf` of root or home, `chmod 777`, `--no-verify`, and `.env` writes. The
  `.env` redirect check scans every redirect in any inline payload.

The whole command text must match a shape. A word splitter that keeps quoting
and the existing credential lexer must agree on every word. Any other text,
including the same command with one extra token, goes through the unchanged
analysis. The working directory is the hook payload `cwd` when it is an
absolute directory, and the hook process directory otherwise. The destructive
and branch gates still judge glob reads and cd listings in full.

## Considered Options

- Relax the general parser (expand globs anywhere, trust a leading `cd`, skip
  quoted runner bodies) and add deny rules for the bypasses this opens.
  Rejected: two security reviews each found new bypasses, and the deny rules
  could not be shown to be complete.

## Consequences

Coverage is narrow by design. A small change, such as a flag outside the list,
an extra pipe stage, or `;` instead of `&&`, returns to the general analysis
and is blocked as before. A new shape needs its own grammar, its own safety
proof, and its own blocked-case tests. ADR-0032, ADR-0034, and ADR-0037 are
unchanged: the shapes are a separate allow path, not an amendment of those
rules.
