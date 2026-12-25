# graduation-scan-scope Specification

## Purpose

TBD - created by archiving change harvest-advice-20260712. Update Purpose after archive.

## Requirements

### Requirement: The graduation Stop hook only scans and regenerates the candidates report

The graduation-scan advisory of `scripts/hooks/stop-advisory-dispatch.sh` SHALL limit its writes to its two artifacts — `.claude/artifacts/memory-usage-counts.json` (cross-session count/confidence accrual) and `.claude/artifacts/graduation-candidates.md`, which it creates from `templates/graduation-candidates.md` when absent and afterwards rewrites only in its auto-generated region — and SHALL NOT create directories or files under `openspec/changes/`. Turning a graduation candidate into an OpenSpec change remains a human decision driven by the candidates report.

#### Scenario: A high-confidence candidate produces no change directory

- **WHEN** the hook processes a transcript citing a memory entry whose accrued confidence and count exceed the former auto-draft thresholds (confidence ≥ 0.7, count ≥ 3)
- **THEN** the candidates report lists the entry as a graduation candidate, and no `openspec/changes/graduate-<entry>/` directory is created

#### Scenario: Candidates report regeneration stays idempotent

- **WHEN** the hook runs twice over the same transcript state
- **THEN** only the `<!-- AUTO-GENERATED -->` region of `graduation-candidates.md` differs from the template baseline, and repeated runs produce identical output

### Requirement: A session counts once in the graduation scan

A session SHALL add at most one to the count of each memory entry it cites, SHALL apply at most one confidence change to that entry, and SHALL decay each orphan entry at most once, however many times the Stop event runs for it and whether or not other sessions run in between. When a later run of the same session finds a repeated trap, the confidence change of that session SHALL become the negative one in place of the positive one. A run on a later day of the same session MAY record that date for the time-span gate. The scan SHALL keep a record of counted sessions of bounded size that holds no transcript path in clear text; the least recently used sessions leave the record first, and a session that left it can be counted again.

#### Scenario: A repeated run changes nothing

- **WHEN** the hook runs twice on the same day over the same transcript
- **THEN** the second run changes neither the counts and confidence state nor the candidates report

#### Scenario: A trap appears later in a counted session

- **WHEN** a session already counted as clean for an entry shows a repeated trap for it in a later run
- **THEN** the entry keeps its count, the positive confidence change that was applied for the session is removed, and the negative one is applied

#### Scenario: An orphan entry survives repeated runs of one session

- **WHEN** the hook runs twice for one session while a recorded entry has no source memory file
- **THEN** the entry decays once

### Requirement: The auto-draft removal leaves no dead references

Removing the OpsX auto-draft path SHALL also remove the `CLAUDE_HOOK_SKIP_OPSX_DRAFT` escape hatch and the never-consumed `graduated_at` field, and SHALL leave no reference to the auto-draft behavior in tests, templates, or docs. The hook's test SHALL assert the no-draft behavior as a regression case instead of skipping the path.

#### Scenario: No skip-variable or dead-field residue

- **WHEN** the repository is grepped for `CLAUDE_HOOK_SKIP_OPSX_DRAFT` and `graduated_at` after the change
- **THEN** no occurrence remains under `scripts/`, `tests/`, `templates/`, or `docs/`

#### Scenario: Test exercises the no-draft path directly

- **WHEN** `tests/stop-advisory-dispatch-graduation.test.js` runs against a fixture whose entry meets the former auto-draft thresholds
- **THEN** the test asserts that no `openspec/changes/` path is created, without relying on a test-mode skip variable
