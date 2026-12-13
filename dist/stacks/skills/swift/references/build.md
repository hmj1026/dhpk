
# Xcode build & lint tooling

Load references on demand:

- `swiftlint-config.md` — SwiftLint rule tiers, per-package config.
- `xcodebuild-spm.md` — `xcodebuild` vs `swift build/test`, destinations.
- `scheme-signing.md` — schemes, capabilities, signing for no-iCloud.

---

## What the `xcode-tooling` module wires (hooks)

- **`modules/xcode-tooling/hooks/post-edit-swiftlint.sh`** — PostToolUse (Edit/Write). On a `.swift`
  edit, runs SwiftLint on that file and surfaces warnings to stderr. Backgrounded
  by the dispatcher, always exits 0, **self-skips when `swiftlint` is absent** —
  no noise on machines without it.
- **`modules/xcode-tooling/hooks/pre-commit-swift-build.sh`** — PreToolUse (Bash). On `git commit*` with
  staged `.swift`, runs a build (and tests unless skipped). **Exit 2 blocks the
  commit** on failure; **self-skips when `xcodebuild`/`swift` is absent**; honors a
  `[skip-swift-build]` commit-message sentinel for emergencies. Only `-m` /
  `--message` values are read for this marker; `-F` / `--file` messages are not
  inspected. When `swift_build_receipt` points to a consumer-written Pass Receipt
  for the staged tree and the command is a plain `git commit` (one literal
  command, no `-a`, pathspec, or expansion) with no unstaged tracked change, the
  hook skips both build and tests and reports that it skipped them.

## userConfig (overridable)

| Key | Default | Used by |
|-----|---------|---------|
| `xcode_scheme` | `""` (auto-detect / skip test gate) | pre-commit hook |
| `xcode_destination` | `""` (test step auto-picks first available simulator; build always uses generic) | pre-commit hook |
| `swift_build_skip_tests` | `false` | pre-commit hook (build only, no tests) |
| `swift_test_only` | `""` | pre-commit hook (comma-separated test identifiers to run) |
| `swift_test_skip` | `""` | pre-commit hook (comma-separated test identifiers to skip) |
| `swift_build_receipt` | `""` | Optional consumer-written Pass Receipt JSON path; relative to each commit root or absolute |

Test identifiers may contain letters, digits, `_`, `.`, `/`, and `-`, and may
not start with `-`. The hook passes these filters to either `xcodebuild test`
or `swift test` and rejects invalid entries before building.

## Core rules

1. **Lint locally is advisory, commit gate is blocking.** The post-edit hook
   informs; the pre-commit hook is the gate. Both fail-soft when tools are absent
   so the harness never breaks a machine that hasn't installed them.
2. **Build the right unit.** App target → `xcodebuild -scheme`. Pure SPM package
   → `swift build`/`swift test` (faster, no simulator). See `xcodebuild-spm.md`.
3. **Keep SwiftLint config close to the code** — a root `.swiftlint.yml` plus
   per-package overrides; treat new violations as a work list, not a flag day.
4. **Trust only the staged tree in a Pass Receipt.** The hook requires schema
   `dhpk.swift-build-receipt.v1`, verdict `PASS`, and a `tree` equal to
   `git write-tree` in the commit root. It does not write receipts or apply an
   age limit. A commit form that can record another tree always builds; pass a
   multi-line message as a quoted `-m` value or with `-F <file>`.

## When NOT to Use

- Swift language / concurrency questions → swift module.
- Test strategy, framework choice, target layout → testing.md.
- SwiftUI architecture or iOS SDK framework code → swiftui / ios-platform.

## Output

The right CLI invocation for the unit under test (`xcodebuild -scheme … -destination …`
for an app target, `swift build` / `swift test` for an SPM package), a SwiftLint
config placement, or the hook / `userConfig` setting that drives the gate.

## Verification

- [ ] App targets build via `xcodebuild -scheme`; pure SPM packages via `swift build` / `swift test`.
- [ ] SwiftLint config lives close to the code (root `.swiftlint.yml` + per-package overrides).
- [ ] Hooks fail-soft when `swiftlint` / `xcodebuild` / `swift` is absent.
- [ ] `xcode_scheme` / `xcode_destination` `userConfig` set correctly for the pre-commit gate.
- [ ] `swift_build_receipt` points only to a consumer-written receipt for the staged tree.

## babylon

`xcode_scheme: babylon`, simulator destination iPhone 17 (Xcode 26.5 ships only
the iPhone 17 family). Once SPM packages
(`RxScan*`) exist, package tests run via `swift test` for speed; the app builds
via `xcodebuild`.
