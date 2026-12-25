# bash-tool-guidance Specification

## Purpose

Define the repository's canonical Bash working-directory hygiene.

## Requirements

### Requirement: Rules document Bash cwd-reset hygiene

`rules/execution-policy.md` SHALL contain a Bash-hygiene subsection stating that the shell working directory resets between Bash calls and directing use of absolute paths, `npm --prefix <dir>`, and `git -C <dir>` instead of `cd`-dependent command chains.

#### Scenario: Guidance present in rules

- **WHEN** `rules/execution-policy.md` is read
- **THEN** it contains the cwd-reset statement and the absolute-path / `npm --prefix` / `git -C` directives
