# nextjs-stack-modules Specification

## Purpose

Define the identity, trigger, and registration contracts for the supported
Next.js opt-in modules.

## Requirements

### Requirement: Each Next.js version module has a consistent name/skill/frontmatter triple

Each `modules/nextjs-<version>/module.yaml` SHALL declare a `name` equal to its own directory name, and each entry in its `provides.skills` list SHALL resolve to a `SKILL.md`, module-local or under `skills/`, whose skill directory name and frontmatter `name` equal that entry. `scripts/ci/validate-modules.js` SHALL fail on a module name mismatch and warn on a missing skill, which its `--strict` run treats as a failure.

#### Scenario: module.yaml name matches its directory

- **WHEN** `modules/nextjs-15.5/module.yaml` declares `name: nextjs-15.5`
- **THEN** `scripts/ci/validate-modules.js` reports no name-mismatch error for `nextjs-15.5`

#### Scenario: provides.skills resolves to a real skill directory

- **WHEN** `modules/nextjs-16/module.yaml` declares `provides.skills: [nextjs]`
- **THEN** `skills/nextjs/SKILL.md` exists and its frontmatter `name` is `nextjs`

### Requirement: Frontend triggers use the existing frontend trigger contract

Both `nextjs-15.5` and `nextjs-16` module.yaml triggers blocks SHALL use the same trigger slot key that `modules/js/module.yaml` already uses for frontend file triggers (not an invented or PHP-oriented slot name), with `extensions` covering at minimum `.tsx`, `.ts`, `.jsx`, `.js`.

#### Scenario: Trigger key matches the shipped frontend contract

- **WHEN** `modules/js/module.yaml` defines its frontend trigger block under a given key (e.g. `frontend:`)
- **THEN** `modules/nextjs-15.5/module.yaml` and `modules/nextjs-16/module.yaml` define their trigger blocks under that same key, not a different or invented key

### Requirement: Both modules are registered at all machine-readable points

Shipping `nextjs-15.5` and `nextjs-16` SHALL include registering both module ids in `manifests/module-catalog.json` (satisfying the existing install-manifest-integrity "catalog-selectable" requirement), classifying both in `manifests/install-profiles.json`'s `full` profile (satisfying the existing "full profile is complete" requirement), and shipping their skill under the `skills` directory that `.claude-plugin/plugin.json` `skills[]` registers. Documentation may report computed inventory counts, but prose count synchronization is not a catalog gate.

#### Scenario: A module ships without full registration

- **WHEN** a shipped module lacks a selectable catalog entry, full-profile classification, or plugin skill path
- **THEN** the module-catalog and plugin validators report the missing machine-readable registration; documentation count wording remains informational

#### Scenario: Both modules are fully registered

- **WHEN** both modules have `module-catalog.json` entries, `install-profiles.json` classification (in `full.modules` or `full.excludes`), and a skill under a registered `skills[]` directory
- **THEN** `node scripts/ci/validate-modules.js`, `node scripts/ci/validate-plugin.js`, `node scripts/ci/catalog.js --check`, and `node tests/run-all.js` all pass
