# Check protected paths

Run `dhpk check paths --json` to list protected paths without reading the
contents of scanned files. By default, the command walks the full repository
once, including ignored and untracked entries, even when started in a
subdirectory. Other layers should rely only on this full scan.

Use `--workspace DIR` for a diagnostic subtree scan. It limits both the
working tree walk and the names included by `--history`. Both scans use
the repository root policy from `HEAD`, or the defaults if the policy is
absent. A literal name such as
`secret.txt` matches only at the repository root. Use `**/secret.txt` for
any depth. The defaults use any-depth patterns and exempt template names.

## Directories and links

The scan reports protected directories even when empty and continues
checking their children. It resolves a symlink only to match its canonical
target against the policy. If the target is protected, the scan reports
the link path. It never descends into a directory link. Children appear
only under their real paths within the scan. Git metadata is skipped even
through links inside the repository.

A broken or cyclic link, or a link whose canonical target is outside the
repository, makes the scan incomplete. The command names the link on
stderr and exits 2.

## Known limits of `--history`

In a full clone, `--history` adds protected file names reachable from local
refs and `HEAD`, including deleted names. It evaluates them under today's
policy. It ignores replacement refs and skips historical symlinks (mode
`120000`). A target committed as a file is checked under its own path.

The scan makes no claims about file contents, unfetched or unreachable
objects, or files created later. Shallow history, nonempty graft files or
resource limits cause exit 2. For a shallow clone, run `git fetch --unshallow`.

## Output and exit codes

The JSON object has one field, `paths`, a sorted array of unique
repository-relative strings in both modes. Even with `--workspace sub`,
`{"paths":["sub/secret.txt"]}` means the scan found a match (exit 1).
An empty result is `{"paths":[]}` (exit 0). An incomplete or invalid scan
exits 2 with a diagnostic on stderr and no JSON output.
