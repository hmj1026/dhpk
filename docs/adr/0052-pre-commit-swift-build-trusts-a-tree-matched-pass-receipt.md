# Pre-commit Swift build trusts a tree-matched Pass Receipt

Status: accepted

## Context

`modules/xcode-tooling/hooks/pre-commit-swift-build.sh` builds and tests the
whole configured scheme on every `git commit` that stages a `.swift` file. In a
consumer whose scheme includes UI test journeys, the test phase reaches its
480 s ceiling, so the `[skip-swift-build]` emergency marker became the routine
path for every Swift commit (#1878). In each case the consumer's own full check
had already passed on the identical source tree. The hook repeated strictly
more work than that check and then timed out.

## Decision

The hook trusts a **Pass Receipt** that the consumer's own check writes, and
compares it with the staged tree before building.

- The consumer sets `swift_build_receipt` to a path, relative to each commit
  root or absolute. With no path set, the hook's behavior and output are
  unchanged.
- The receipt is JSON with three required fields:
  `{"schema": "dhpk.swift-build-receipt.v1", "tree": "<tree id>", "verdict": "PASS"}`.
  Other fields are ignored.
- The hook computes the staged tree with `git write-tree` and compares it to
  `tree` as a string. It binds nothing else: not the scheme, the destination,
  nor `HEAD`. A receipt has no age limit.
- The hook trusts a match only for a plain commit: the command is one literal
  `git commit`, optionally with `-C <dir>`, whose options change only the
  message, the metadata, or the output. A command that selects content (`-a`,
  `-i`, `-o`, a pathspec, `--patch`), names another index or repository, holds
  an expansion, or runs a second command is not plain. The hook also requires
  that no tracked file has an unstaged change.
- On a match the hook prints `SKIPPED (receipt <path>)` and allows the commit.
  It never reports `OK` or `PASS`, because it ran nothing.
- On no match the hook prints one line naming the reason (`missing`,
  `malformed`, `verdict`, `tree-mismatch`, `unmerged`, `not-plain-commit`,
  `unstaged`) and runs the normal build.
- The hook only reads receipts. It never writes, signs, or generates one.
- The `[skip-swift-build]` marker stays an emergency path and is read only from
  `-m` / `--message`. The hook messages and the Swift build reference state
  that limit; the shared parser reads commit messages as before and gains one
  query that reports whether the command is a plain commit.

## Alternatives rejected

- **Hash of `git diff --cached`**: depends on the base, so identical content can
  hash differently. The tree id identifies the content alone.
- **Bind scheme, destination, or `HEAD`**: the receipt attests the consumer's
  check, not this hook's scheme. Binding `HEAD` would make a merge commit with
  identical content unable to use a receipt.
- **Maximum receipt age**: the tree id already fixes the content. A toolchain
  change is rare, and the consumer re-runs its check to produce a new receipt.
  An age limit would add a timestamp field, a setting, a default, and a rule to
  test.
- **Read the consumer's existing summary format**: this would tie dhpk to one
  consumer's private format. The consumer writes the dhpk schema instead.
- **Read `-F` / `--file` messages for the marker**: changes the parser shared by
  the Swift, JS, PHP, and Python hooks, and reading a message file at
  pre-execution time is a time-of-check risk.

## Consequences

- A consumer whose check already passed on the staged tree commits without a
  redundant rebuild, and the hook output says the build was skipped and why.
- A wrong or forged receipt skips the build. The receipt is a trust input from
  the consumer's own tooling, in the same trust domain as its config.
- `git write-tree` writes a tree object to the object database but does not
  change the index or the work tree. With unmerged paths it fails, and the hook
  falls back to the build.
- `git write-tree` reads the index before the command runs. A commit form that
  builds its tree from anything else falls back to the build. A message from a
  command substitution, such as a here-document, is not plain; use a quoted
  `-m` value or `-F <file>`.
- A repository's own Git `pre-commit` hook that changes the index during the
  commit is outside the comparison.
- Test-target scoping and `git merge` interception remain separate work.
