# Enforcement Ladder & Proposal Contract

## Terminology (local to `lesson-learn`)

- **Signal Candidate**: One raw row in `candidates.jsonl` (user correction/reminder signal, tool error, or Guard Block) emitted by `extract.js` (not shipped in the Directory Plugin).
- **Session Finding**: One ranked improvement item produced in single-session mode (`--session=current` or `--session=<id>`).
- **Observation**: A window-mode pattern seen in only one session with no corroborating repository or git evidence; recorded for watch-listing, not promoted to a Proposal.
- **Proposal**: An actionable window-mode recommendation (or a Session Finding explicitly promoted with `--write`) backed by at least two independent evidence rows and assigned an **Enforcement Level**.

## Agent-First Design Premise

Assume every contributor is an agent that sees only the files it opened, copies the nearest example, and takes the shortest path that compiles. Propose changes so a modification that looks right from one file is right for the whole repository.

## Enforcement Level Ladder

Choose the highest **Enforcement Level** (`L1` → `L4`) that eliminates the mistake class. Any proposal at `L2`–`L4` must explain why a higher level does not work.

| Level | Mechanism | Required design rules |
| --- | --- | --- |
| `L1: architecture` | Single owner per state, one supported way per task, hidden internals so the wrong import fails, single SSOT replacing hand-synced lists. | Explicitly name old paths, legacy helpers, and dead code to delete so an agent cannot copy them. |
| `L2: type-lint-ci` | Types that make the bad state unrepresentable; otherwise a lint rule, hook, or CI check. | Error messages must name the exact file, type, or function to use instead. When legacy violations already exist, use a ratchet (fail only when a change adds more). |
| `L3: behavior-test` | Tests verifying the observable contract. | Fix or delete tests that still pass when the behavior breaks or fail when only internals change. |
| `L4: rule-or-doc` | Prose guidance or reviewer instructions. | Last resort, only for genuine judgment calls (nothing fails when an agent skips prose). Apply context-pressure routing and `writing-for-agents` hygiene. |

## Escalation & Pruning (`Repeat-Mistake Rule` Table)

When the repository maintains a `Repeat-mistake rules` table in `AGENTS.md` / `CLAUDE.md`, check every finding against it:

- **`escalate`**: A rule already exists in the table without enforcement (or with weak enforcement) and was violated again. Propose a higher **Enforcement Level** (`L1`–`L3`), never additional prose.
- **`drop`**: An architecture or check change now makes the mistake impossible. Propose removing the obsolete rule from the table.
- **`add`**: A new genuine judgment rule or a newly enforced rule paired with its concrete enforcer.

Any exception to a mechanical check must live inline on the offending line with a reason, an expiry date, and human approval.

## Required Proposal Fields (Markdown)

Every Proposal must include:

1. **Category**: One of the eight categories in [`categories.md`](categories.md).
2. **Enforcement Level**: `L1: architecture` | `L2: type-lint-ci` | `L3: behavior-test` | `L4: rule-or-doc`.
3. **Why higher level not used**: Concrete reason higher levels cannot catch this class (`N/A — highest level` for `L1`).
4. **Target**: Target file or mechanism. For `L4`, explicitly name placement tier: `reviewer` (preferred for judgment coding standards), `repo AGENTS.md`, or `user-global`.
5. **Change**: Specific modification (`L1`: old code/paths to delete; `L2`: error message pointer and ratchet if applicable; `L4`: concise pointer/pruning edit aligned with `writing-for-agents`).
6. **Proof / Acceptance**:
   - `L1`–`L3`: Name the real past mistake/commit/session that must fail before the fix passes, plus the exact command run both locally and in CI.
   - `L4`: State the `Repeat-mistake rules` table action (`add` | `escalate` | `drop` | `none`).
7. **Evidence rows**: At least two independent rows (`host / project / session id / timestamp / redacted excerpt`, or `source: git` / `source: repo-audit` with commit/path/timestamp).

## JSON Sidecar Contract (Backward-Compatible)

Preserve all existing top-level keys (`scope`, `extraction`, `guardBlocks` copied unchanged, `proposals`, `observations`, `proposedIssues`).

- Each item in `proposals[]` adds:
  - `category`: string
  - `enforcementLevel`: `"L1: architecture" | "L2: type-lint-ci" | "L3: behavior-test" | "L4: rule-or-doc"`
  - `whyHigherLevelNotUsed`: string
  - `target`: string
  - `placementTier`: `"reviewer" | "repo AGENTS.md" | "user-global" | null`
  - `change`: string
  - `proofAcceptance`: string
  - `ruleTableAction`: `"add" | "escalate" | "drop" | "none"`
  - `evidence`: array of `{ host, project, sessionId, ts, excerpt, source? }`
- Top-level `repoAudit` object:
  - `guardrailsChecked`: array of command/config names inspected
  - `missingOrUnwiredGuardrails`: array of strings
  - `repeatMistakeRuleActions`: array of `{ rule, action, reason }`
  - `steeringFileAudit`: array of `{ scope, path, finding }`
