# Squash-merge hygiene — worked example

SSOT: the repository's Project Convention (per `${CLAUDE_PLUGIN_ROOT}/rules/execution-policy-kernel.md` `## Planning and composition`).

## Example — Unrelated Changes section

PR titled "Add CSV export to admin panel", squash-merged from 6 commits. The description includes:

```
## Unrelated Changes

- `src/services/AuthService.php` (private → protected, +3/-3 lines): needed a protected
  hook for an unrelated spike, left in by accident. Reviewer: @alice
- `.github/workflows/ci.yml` (+1/-1): bumped a Node version, not part of this feature.
  (Reformat/CI micro-tweak — included for transparency, doesn't require separate review.)
```

The visibility refactor counts as unrelated and gets its own line with a reviewer; the CI tweak does not count as unrelated but is still called out for transparency.

See the repository's Project Convention for the full squash-merge `Unrelated Changes` rule.
