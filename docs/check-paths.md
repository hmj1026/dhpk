# Check protected paths

Run `dhpk check paths --json` to list protected paths without reading the
contents of scanned files. The command uses the repository root policy from
`HEAD`, or the defaults if the policy is absent. A literal name such as
`secret.txt` matches at any depth. Use `--workspace sub` to limit the scan
to a directory and `--history` to include historical paths.

The JSON object has one field, `paths`, a sorted array of unique
repository-relative strings. For example, `{"paths":["sub/secret.txt"]}`
means the scan found a match (exit 1). An empty result is `{"paths":[]}`
(exit 0). Directory links can lead outside the workspace. Matches appear
under the link name. An incomplete or invalid scan, including a link cycle,
exits 2 with a diagnostic on stderr and no JSON output.
