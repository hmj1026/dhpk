# credential-read-verdict Specification

## Purpose

Define how the Claude Bash credential-read guard reaches and reports its
decision: Reader adapters describe an invocation as a Read Plan, one policy
judges it, and one Credential Verdict names the outcome, its reason, and the
recovery hint. The terms are defined in `GLOSSARY.md` under Credential Guard;
the Absence Proof bounds come from ADR 0032, and git Readers from ADR 0034.

## Requirements

### Requirement: REQ-1 One Credential Verdict per command

The credential-read guard SHALL decide each agent Bash command with exactly one
Credential Verdict. A Verdict SHALL have a `kind` from the closed set `allow`,
`protected`, `unsupported`, `ambiguous_target`, `recursive_unproven`, and
`inspection_failure`, plus a `detail` and a recovery `hint`. Verdicts SHALL be
built only by the Verdict module. The guard entrypoint SHALL print a blocked
Verdict as `[bash-guard] blocked: <reason>[: <detail>]; <hint>` and SHALL NOT
choose the reason or hint by matching message text.

A Verdict SHALL also state whether it has evidence. Evidence is a Protected Path
that the command names or that a scan, a git listing, or a glob in a known
directory finds, a policy that cannot be read, a recursive read of files on disk
without proof, and an internal guard error. A Verdict without evidence SHALL
block only when a word of the command text names a Protected Path, with or
without a wildcard at the start or end of the word, and SHALL otherwise become
`allow`. It SHALL NOT end the analysis. A blocked Verdict SHALL
exit 2.

#### Scenario: Blocked command prints its Verdict

- **WHEN** an agent runs `cat .env`
- **THEN** the hook exits 2 and stderr reads `[bash-guard] blocked: protected path;` followed by a space and the `protected` hint

#### Scenario: Invalid payload is an inspection failure

- **WHEN** the hook receives a payload that is not JSON, or a policy that is not a JSON array of strings
- **THEN** the hook exits 2 with reason `credential inspection failure`

#### Scenario: Verdict without evidence

- **WHEN** an agent runs `grep -Z needle ordinary`, and then `grep -Z needle .env`
- **THEN** the guard allows the first command and blocks the second with reason `unsupported reader syntax`

### Requirement: REQ-2 Outcomes change only with a deliberate rule change

A change that does not change a rule SHALL keep the allow or block outcome of
every entry in the decision snapshot; only the reason and hint text of a blocked
command MAY differ. A deliberate rule change, such as #2783, SHALL update the
entries that it changes.

#### Scenario: Decision snapshot matches

- **WHEN** the decision snapshot is replayed against the guard
- **THEN** every entry has its recorded allow or block outcome

### Requirement: REQ-3 Reader adapters produce a Read Plan

Each Reader (`cat`, `less`, `head`, `tail`, `sed`, `awk`, `grep`, `rg`) SHALL
have an adapter that parses its arguments with that Reader's own option grammar
into a Read Plan or reports unsupported syntax. A Read Plan SHALL state its
targets, auxiliary inputs, whether it recurses, whether it follows directory
links, the exclusions it states, and whether those exclusions can serve as an
Exclusion Proof. An adapter SHALL NOT decide whether the read is allowed.

#### Scenario: Grep plan records an auxiliary input and recursion

- **WHEN** the `grep` adapter parses `-r -f patterns.txt src`
- **THEN** the Read Plan has target `src`, auxiliary input `patterns.txt`, and is recursive without following links

#### Scenario: Unknown option is unsupported

- **WHEN** the `grep` adapter parses `-Z needle ordinary`
- **THEN** it reports unsupported syntax, and the guard allows `grep -Z needle ordinary` because no word names a Protected Path

#### Scenario: Ambiguous shell syntax is unsupported

- **WHEN** an agent runs `cat <<'EOF' |` followed by `cat .env`, `EOF`, and `bash` on separate lines, which names `.env`
- **THEN** the guard blocks with reason `unsupported reader syntax` and detail `shell syntax: ambiguous heredoc pipeline`, not `credential inspection failure`

### Requirement: REQ-4 One policy judges every Read Plan

A single Reader-independent policy SHALL judge every Read Plan for Protected
Paths, Exclusion Proof coverage, and the ADR-0032 Absence Proof. A Protected Path
target or auxiliary input SHALL yield `protected`. A recursive plan with neither
an Exclusion Proof nor an Absence Proof SHALL yield `recursive_unproven` with the
scan findings as detail.

#### Scenario: Protected auxiliary input

- **WHEN** an agent runs `grep -f .env needle ordinary`
- **THEN** the guard blocks with reason `protected path`

#### Scenario: Recursive read over a tree with a Protected Path

- **WHEN** an agent runs `rg foo .` in a directory that contains `.env`
- **THEN** the guard blocks with reason `recursive read without credential exclusions` and the detail names `.env`

### Requirement: REQ-5 Ambiguous targets are reported as such

A read target whose path cannot be known statically SHALL yield
`ambiguous_target` with reason `ambiguous read target`. This SHALL cover a glob
positional target, a glob input-redirect target, a glob or dynamic auxiliary
input, and a glob or dynamic operand of the command carried by `ssh`. Its hint
SHALL ask for explicit literal paths. It has evidence when a glob in a known
directory matches a Protected Path, or when it is a root of a recursive read;
otherwise REQ-1 decides. A glob whose every match in a known directory is a
regular file that is not protected SHALL give no Verdict.

#### Scenario: Glob positional target

- **WHEN** an agent runs `cat *.pem`, where the word `*.pem` itself names a protected pattern
- **THEN** the guard blocks with reason `ambiguous read target`, not `protected path`

#### Scenario: Glob in an unknown directory that names a Protected Path

- **WHEN** an agent runs `cd src && grep -n KEY ../.env*`
- **THEN** the guard blocks with reason `ambiguous read target`

#### Scenario: Glob input redirect

- **WHEN** an agent runs `cat < *.txt` in a directory with no protected `.txt` file
- **THEN** the guard allows the command

#### Scenario: Glob input redirect that matches a Protected Path

- **WHEN** an agent runs `cat < *.pem` in a directory that contains `server.pem`
- **THEN** the guard blocks with reason `ambiguous read target`

#### Scenario: Dynamic auxiliary input

- **WHEN** an agent runs `rg --ignore-file "$VAR" foo ordinary.js`, where `ordinary.js` is a regular file
- **THEN** the guard allows the command, and blocks it with reason `ambiguous read target` when `; echo .env` follows

#### Scenario: Dynamic ssh operand

- **WHEN** an agent runs `ssh example cat "$FILE"`
- **THEN** the guard allows the command, and blocks it with reason `ambiguous read target`, not `unsupported reader syntax`, when `; echo .env` follows

### Requirement: REQ-6 Remote Wrapper is not a Reader

`ssh` SHALL be treated as a Remote Wrapper: the command it carries SHALL be
analyzed with no local working directory, so no Absence Proof applies to it.

#### Scenario: Remote recursive read needs an Exclusion Proof

- **WHEN** an agent runs `ssh example "rg foo ."` in a directory with no Protected Path
- **THEN** the guard blocks with reason `recursive read without credential exclusions`

### Requirement: REQ-7 Recovery hint names the Reader's own syntax

The hint for `unsupported` and `recursive_unproven` SHALL describe exclusion
syntax only for the Reader that was used: `--glob "!pattern"` for `rg` and
`--exclude="pattern"` for `grep`. Readers that do not recurse SHALL get no
exclusion syntax. Every such hint SHALL mention default and custom credential
patterns where exclusion syntax is given, and SHALL say Grep/Read may be used if
available. A `recursive_unproven` hint for `rg` or `grep` SHALL also list the
pasteable exclusion arguments for the default and configured patterns (each by
its normalized final path segment, matching the path matcher) when the list fits
within 1200 characters. The whole list SHALL be omitted when any pattern's
normalized final segment is empty, `.`, `..`, wildcard-only, or contains control
characters; the hint SHALL then name such patterns as not expressible as an
exclusion argument, and dot or empty exclusions SHALL NOT satisfy coverage for
such patterns. The accompanying `git grep`
advice SHALL state that it covers tracked files only, and SHALL say untracked
directories need an exclusion for every default and custom pattern when the list
is omitted; the verdict itself is unchanged.

#### Scenario: rg hint

- **WHEN** `rg needle .` is blocked as a recursive read
- **THEN** the hint contains `--glob` and does not contain `--exclude`

#### Scenario: grep hint

- **WHEN** `grep -r needle .` is blocked as a recursive read
- **THEN** the hint contains `--exclude` and does not contain `--glob`

### Requirement: REQ-8 Existing reason strings are kept

The guard SHALL keep the exact text of the reasons `protected path`,
`unsupported reader syntax`, and `recursive read without credential exclusions`.
A command with several segments SHALL be decided by the first Verdict with
evidence. Without one, the first Verdict without evidence is the candidate that
REQ-1 decides.

#### Scenario: Later evidence decides

- **WHEN** an agent runs `cat ordinary; grep -Z x ordinary; cat .env`
- **THEN** the guard blocks with reason `protected path`

#### Scenario: Earlier Verdict without evidence

- **WHEN** an agent runs `grep -Z x ordinary; echo .env`
- **THEN** the guard blocks with reason `unsupported reader syntax`

### Requirement: REQ-9 Bash fallback only for an unavailable analyzer

`pre-bash-guard.sh` SHALL print its own block text only when Python or the
analyzer is unavailable, or the analyzer exits without a recognizable Verdict
line. It SHALL NOT carry any other decision text.

#### Scenario: Missing analyzer module

- **WHEN** a credential analyzer module is missing
- **THEN** the hook exits 2 with the Bash fallback text and no Python traceback

### Requirement: REQ-10 Content-reading git subcommands are Readers

The guard SHALL judge `git grep`, `git show`, `git cat-file`, `git diff`,
`git blame`, and `git stash show` as Readers. It SHALL also judge `git log`,
`git whatchanged`, `git reflog`, `git stash list`, `git diff-tree`,
`git diff-index`, and `git diff-files` as Readers when they have a patch or
`-L` option. Output that prints only names or statistics, and every
other git subcommand, SHALL stay allowed. An unknown option of a judged
subcommand SHALL be `unsupported`, without evidence (REQ-1).

#### Scenario: Unknown git option

- **WHEN** an agent runs `git diff --no-such-option`, and then `git diff --no-such-option -- .env`
- **THEN** the guard allows the first command and blocks the second with reason `unsupported reader syntax`

#### Scenario: Revision path read is protected

- **WHEN** an agent runs `git show HEAD:.env`
- **THEN** the guard blocks with reason `protected path`

#### Scenario: Statistics output is not a read

- **WHEN** an agent runs `git diff --stat` or `git log --name-only`
- **THEN** the guard allows the command without running a listing

#### Scenario: Other subcommands stay allowed

- **WHEN** an agent runs `git status`, `git add .`, or `git commit -m x`
- **THEN** the guard allows the command

### Requirement: REQ-11 Git pathspecs and objects

The guard SHALL judge `<rev>:<path>`, `blame` files, and `log -L` files as
literal targets resolved against the repository root, or against the working
directory for `rev:./path`. A wildcard or non-exclude magic pathspec of a git
read with a listing SHALL be resolved by git, and the listed names SHALL be
judged (REQ-12). A wildcard pathspec of `blame`, `git grep --untracked`, or
`git grep --no-index`, a dynamic value, and a wildcard in a revision or revision
path SHALL be `ambiguous_target`. A bare blob object SHALL be `ambiguous_target`.
REQ-1 and REQ-5 state when such a Verdict blocks. A tree object, and
`cat-file -p` of a commit, tag, or tree, SHALL be allowed.

#### Scenario: Wildcard pathspec that lists a Protected Path

- **WHEN** a repository tracks `.env` and an agent runs `git grep -n x -- '*.env'`
- **THEN** the guard blocks with reason `recursive read without credential exclusions` naming `.env`

#### Scenario: Wildcard pathspec that lists no Protected Path

- **WHEN** a repository tracks no Protected Path and an agent runs `git grep -n x -- '*.env'`
- **THEN** the guard allows the command

#### Scenario: Blob object

- **WHEN** an agent runs `git cat-file -p <blob id>`
- **THEN** the guard allows the command, and when `; echo .env` follows it blocks with reason `ambiguous read target` and a hint that suggests `<rev>:<path>`

#### Scenario: Tree object

- **WHEN** an agent runs `git cat-file -p <tree id>` or `git show HEAD:src`
- **THEN** the guard allows the command

### Requirement: REQ-12 A git listing is the Absence Proof

The guard SHALL run one names-only git listing, when the command text does not
determine the files a git read opens, with the same revisions, limits, and
pathspecs, and SHALL judge every listed path with the credential policy. A listed
Protected Path SHALL yield `recursive_unproven` with the matching patterns and
paths as detail. Git reads SHALL NOT accept an Exclusion Proof.

#### Scenario: Clean repository

- **WHEN** a repository tracks no Protected Path and an agent runs `git diff`, `git diff --cached`, `git show HEAD`, `git log -p -3`, or `git grep -n x`
- **THEN** the guard allows each command

#### Scenario: Tracked custom protected file

- **WHEN** a repository tracks `protected/config/db.php`, the policy protects `config/db.php`, and an agent runs `git grep -n password`
- **THEN** the guard blocks with reason `recursive read without credential exclusions` naming `config/db.php`

#### Scenario: Pathspec excludes the protected file

- **WHEN** in that repository an agent runs `git grep -n x -- src`
- **THEN** the guard allows the command

### Requirement: REQ-13 Listings are bounded and run no external program

A listing SHALL share one 300 ms deadline per command and SHALL stop at 20,000
names. Exceeding either, or an unknown working directory, SHALL be
`recursive_unproven` with a hint. A git error, an unknown revision, or a
directory outside a repository SHALL be `inspection_failure`. None of these has
evidence (REQ-1). A Protected Path among the names listed before the failure
SHALL still be judged. A listing SHALL pass `--no-pager`,
`--no-ext-diff`, `--no-textconv`, `core.fsmonitor=false`,
`core.hooksPath=/dev/null`, and an empty-tree `--attr-source`. It SHALL NOT run
an external diff, textconv, clean or smudge filter, pager, fsmonitor, or hook
program configured in the repository.

#### Scenario: Long history

- **WHEN** a listing of `git log -p` exceeds 20,000 names, none of them protected
- **THEN** the guard allows the command, and when `; echo .env` follows it blocks with reason `recursive read without credential exclusions` and a hint that mentions `-n`

#### Scenario: Listing that cannot complete

- **WHEN** an agent runs `git show no-such-rev` in a repository
- **THEN** the guard allows the command, and when `; echo .env` follows it blocks with reason `credential inspection failure`

#### Scenario: Configured textconv driver

- **WHEN** a repository configures a textconv or external diff driver that writes a marker file, and an agent runs `git diff` or `git show HEAD`
- **THEN** the marker file is not created by the guard

### Requirement: REQ-14 Repository relocation is unsupported

`git -C <literal dir>` SHALL change the working directory for the judgment. The
global options `--git-dir`, `--work-tree`, `--namespace`, `-c`, `--config-env`,
and `--bare`, and a `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`,
`GIT_OBJECT_DIRECTORY`, `GIT_CONFIG*`, or other relocating `GIT_*=` prefix before
`git`, SHALL be `unsupported`, without evidence (REQ-1).

#### Scenario: Relocated repository

- **WHEN** an agent runs `git --git-dir=/elsewhere/.git show HEAD` or `GIT_DIR=/elsewhere git diff`
- **THEN** the guard allows each command

#### Scenario: Relocated repository with a named Protected Path

- **WHEN** an agent runs `git --git-dir=/elsewhere/.git show HEAD:.env`
- **THEN** the guard blocks with reason `unsupported reader syntax`

#### Scenario: Pager prefix is allowed

- **WHEN** an agent runs `GIT_PAGER=cat git log --oneline`
- **THEN** the guard allows the command

### Requirement: REQ-15 Git hints recommend git-accepted narrowing

The hint for a blocked git read SHALL recommend only narrowing a pathspec,
adding `-n`, or reading an explicit `<rev>:<path>`. It SHALL NOT recommend
`--glob` or `--exclude` syntax.

#### Scenario: Git recursive hint

- **WHEN** `git grep -n password` is blocked as a recursive read
- **THEN** the hint mentions a pathspec and does not contain `--glob` or `--exclude`
