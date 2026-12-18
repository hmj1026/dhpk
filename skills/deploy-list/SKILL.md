---
name: deploy-list
description: 'Generate a deterministic deploy file-list (schema=v1) from git history. Use when: building a deploy/release checklist, 部署清單, or listing files to ship via --anchor, --deploy-commits, or base..head. Not for: commit lookup, raw diffs, or running the deploy. Output: a deploy checklist.'
metadata:
  dhpk-name-style: portable-skill
  dhpk-capability-id: dhpk.skill.deploy-list
  dhpk-invocation-class: implicit-eligible
---

# deploy-list

Generates a deploy file list from git history. **All logic lives in the
script** — the current Host and Model parse arguments, invokes the script, and emits stdout
verbatim. No post-processing.

Run `bash scripts/deploy-list.sh --help` for flags, defaults, preset probe order, scope modes and output markers.

## Package surfaces

The package keeps the immutable generator in `scripts/deploy-list.sh`, its golden
runner in `scripts/check-golden.sh`, ecosystem rules in `presets/`, structural labels
in `i18n/`, and preset guidance in `references/`. Copy `config.sh.example` to a
project-local `config.sh` when defaults need to be pinned. The `evals/` fixtures are
the regression surface for schema changes.

## Presets

For DDD layering on top of Yii, use a custom preset and pin it with
`config.sh`'s `DEFAULT_PRESET` (see `references/presets.md`). The generic fallback
note goes to stderr; fixture scripts suppress it with `2>/dev/null`, so omit that
redirection to see the note or pass `--preset` explicitly. Full catalog →
`references/presets.md`.

## Output contract

Schema v1 locks the `# deploy-list schema=v1` header, `# end deploy-list schema=v1`
footer, section order and emoji prefixes (`⚠️ 📊 🚫 🔁`). A change to a locked marker
requires a schema bump, an ADR and a golden refresh.

## When NOT to Use

- Pure commit history lookup → `git log --oneline`.
- Diff outside base..head → plain `git diff`.
- Full commit message → `git log --grep`.
- Actually executing deploy → this skill only generates a checklist.

## NEVER

- Do not hand-construct schema=v1 output with Write/Edit. schema=v1
  is the script contract — the only allowed path is "invoke
  `deploy-list.sh`, forward stdout verbatim". If `rg` probe or the
  script fails (zero hits, timeout, encoding), stop and report; do not
  simulate the output (token cost ~5× and schema-contract drift risk).
- Do not derive deploy scope from `git log --grep="[tag]"` — the tag
  is operational metadata, not stored in commit messages.
- Forward the script's stdout unchanged — schema=v1 is the contract,
  every byte matters.
- Pass `--description` text through as given, typos included —
  it is input data.
- deploy-list is read-only: no `git add`, `commit`, or `push`.
- Omitting `--deploy-commits` produces one main group over the full
  base..head by design; it does not auto-group commits.
- Do not translate the schema markers (`# deploy-list schema=v1`,
  section emoji prefixes) — they are byte-stable identifiers, not
  human-facing labels.
- Keep project-specific paths out of generic presets — project
  rules belong in a named preset (e.g. `presets/<your-project>.sh`) or
  in `config.sh`.

## Verification

```bash
# Run the bundled fixture suite
bash skills/deploy-list/scripts/check-golden.sh

# Update goldens after an intentional schema change
bash skills/deploy-list/scripts/check-golden.sh --update
```

Manual checks after running deploy-list:

- [ ] Line 1 = `# deploy-list schema=v1`.
- [ ] Last line = `# end deploy-list schema=v1`.
- [ ] Main group ≥ 1 file (else "no deploy files" note present).
- [ ] Stats filter counts ≈ git diff total (rename rows may differ by ±2).
- [ ] Rollback hint present iff the preset's `PRESET_ROLLBACK_TRIGGER`
      actually matched a file in the main group.

## Why these decisions

Detailed history → `references/why-this-grouping.md`.
Preset catalog + custom-preset guide → `references/presets.md`.

Headlines:

- **`--deploy-commits` (not `--tag`-driven)**: tag is ops metadata
  (store-code, version, batch); commit is dev artifact. Coupling them
  via `git log --grep` becomes a dead path in practice — fallback rate
  approaches 100%.
- **Per-preset category sort**: deploy order should reflect dependency
  direction (domain → infra → presentation → assets → entry bundle) so
  partial deploys don't break loading.
- **Per-ecosystem filter sets**: `protected/tests/` only makes sense in
  Yii; `dist/` only in Node; `__pycache__/` only in Python. A universal
  filter would either over- or under-filter.
- **i18n only for structural headers**: per-preset stat bodies vary in
  vocabulary (PHP/JS vs TS/JS/CSS vs Python/templates), so they're
  owned by presets, not i18n.
