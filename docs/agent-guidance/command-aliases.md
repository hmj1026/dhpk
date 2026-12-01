# Deprecated Command Alias Contract

dhpk no longer ships a `commands/` directory (removed in #1491), so no
dhpk-shipped aliases remain. This page is the contract for a consumer project
that keeps its own legacy explicit-only aliases; new routes use the canonical
command or skill named by the alias body.

- Preserve the exact target, flags, and `$ARGUMENTS` forwarding.
- Do not add new routing through an alias or silently broaden its scope.
- Completion is the canonical target's PASS/FAIL/verdict and exit status,
  reported with the target evidence; a non-zero target result stops the alias.
