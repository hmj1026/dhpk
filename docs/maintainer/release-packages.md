# Release-eligible packages

- Formal build and generation need a clean checkout at the exact release commit (`git status --porcelain=v1 --untracked-files=all` prints nothing).
- A dirty tree produces preview output marked `publicationMode: preview` and `releaseEligible: false`; formal validation and release gates reject it.
- Verify generated outputs with `node scripts/build/build.js --check`; release flow is in `RELEASE.md`.

<!-- light plan probe for #2037; this PR is closed without a merge -->
