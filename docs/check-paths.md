# Check protected paths

Run `dhpk check paths --json` to list protected paths without reading the
contents of scanned files. The command uses the repository root policy from
`HEAD`, or the defaults if the policy is absent. A literal name such as
`secret.txt` matches only at the repository root. Use `**/secret.txt` for
any depth. The defaults use any-depth patterns and exempt template names.
`--workspace sub` only limits the subtree walked and the historical paths
included by `--history`. Both modes evaluate policy at the repository root.

The JSON object has one field, `paths`, a sorted array of unique
repository-relative strings in both modes. Even with `--workspace sub`,
`{"paths":["sub/secret.txt"]}`
means the scan found a match (exit 1). An empty result is `{"paths":[]}`
(exit 0). Directory links can lead outside the workspace. Matches appear
under the link name only when the canonical target matches. Git metadata
is skipped even through links. An incomplete or invalid scan, including a link cycle,
exits 2 with a diagnostic on stderr and no JSON output.
