# TDD workflow comparison

This comparison covers the complete `skills/tdd-workflow/` directory and the
complete external tdd skill directory. The comparison uses the external skill
for direction. Baseline citations refer to develop at `2fa7c298`. The dhpk skill remains named `tdd-workflow` and continues to route a
separate specialist to `tdd-guide` when its agent contract calls for one.

| Concern | dhpk `tdd-workflow` | External tdd skill | Decision in this change |
| --- | --- | --- | --- |
| Entry-point scope and routing | The frontmatter defines test-first feature, bug, and regression work, the `tdd-guide` dispatch boundary, and exclusions for Playwright, audits, and prose-only work (`skills/tdd-workflow/SKILL.md:1-14`, `skills/tdd-workflow/SKILL.md:28-35`). | The entry point states test-first feature, bug, RED-GREEN-REFACTOR, and integration-test use (`external tdd/SKILL.md:1-3`). | Keep dhpk's narrower routing and agent handoff. Shorten the body without changing the name or the `tdd-guide` route. |
| Seam selection | The baseline identifies a public boundary, describes catches and misses for proposed seams, and reuses approved seams (`2fa7c298:skills/tdd-workflow/SKILL.md:37-49`). The reference defines the catches/misses tradeoff (`skills/tdd-workflow/references/tests.md:3-21`). | A seam is a public boundary and each proposed seam gets a catches/misses note (`external tdd/SKILL.md:18-24`). Before any test is written, the seam is written down and confirmed with the user (`external tdd/SKILL.md:22-24`). | Absorb the explicit user agreement gate in `skills/tdd-workflow/SKILL.md:41-44`. Keep the dhpk reference as the detailed definition. |
| Public-interface and integration bias | The baseline already favors public APIs, real interfaces, and observable outcomes (`2fa7c298:skills/tdd-workflow/SKILL.md:73-77`, `skills/tdd-workflow/references/tests.md:23-44`). | Good tests use public interfaces and integration-style real interfaces (`external tdd/SKILL.md:12-16`, `external tdd/tests.md:3-24`). | Make the entry point state the integration-style preference directly at `skills/tdd-workflow/SKILL.md:70-74`; retain the richer local examples and rejection rules. |
| Loop shape | The workflow runs one vertical slice through RED, setup-failure discrimination, GREEN, REFACTOR, and suite exit (`skills/tdd-workflow/SKILL.md:56-68`). | The external rules require RED before GREEN and one slice at a time (`external tdd/SKILL.md:34-38`), and reject horizontal slicing (`external tdd/SKILL.md:28-32`). | Keep the dhpk loop, which already includes the external vertical-slice strength. |
| Refactoring boundary | REFACTOR is an explicit phase of the dhpk method (`skills/tdd-workflow/SKILL.md:64-68`). | The external skill places refactoring in its review stage rather than the RED-GREEN loop (`external tdd/SKILL.md:34-38`). | Keep the dhpk RED-GREEN-REFACTOR contract. This external difference is not folded in. |
| Test-quality rules | The local references cover public behavior, implementation-detail rejection, independent oracles, discrimination, contract ownership, setup cost, and a rejection checklist (`skills/tdd-workflow/references/tests.md:23-173`). | The external entry point names implementation-coupled, tautological, and horizontal-slicing anti-patterns (`external tdd/SKILL.md:28-32`); its test reference supplies public-interface and tautological examples (`external tdd/tests.md:25-77`). | Keep the local reference because it contains the external strengths plus dhpk-specific evidence rules. |
| Mocking | Mocking is restricted to system boundaries, with dependency-injection and specific-interface guidance (`skills/tdd-workflow/references/mocking.md:1-44`). | Mock only system boundaries and prefer injected, SDK-shaped interfaces (`external tdd/mocking.md:1-59`). | Keep the local reference. It already contains the same boundary rule and fuller examples. |
| Evidence and handback | The entry point defines test-generation, worker handback, report fields, verdict semantics, and completion evidence (`skills/tdd-workflow/SKILL.md:76-126`). | The external skill has no equivalent handback report or completion-evidence contract. | Retain dhpk's caller-facing evidence contract. |
| Host metadata | The local UI metadata keeps the TDD display name, short description, and `$tdd-workflow` prompt (`skills/tdd-workflow/agents/openai.yaml:1-4`). | The external UI metadata supplies the same display name and short description but no prompt (`external tdd/agents/openai.yaml:1-3`). | Keep the local prompt and metadata. |
| Distribution contract | The local manifest records references, usage syntax, invocation class, effect authority, actions, and examples (`skills/tdd-workflow/distribution.yaml:1-70`). | The external tdd directory has no distribution manifest. | Keep the dhpk distribution contract. |
| Brevity | The final dhpk entry point is 126 lines (`skills/tdd-workflow/SKILL.md:1-126`) and points detailed assertions and mocking rules to references (`skills/tdd-workflow/SKILL.md:32-35`). | The external entry point is 38 lines (`external tdd/SKILL.md:1-38`) and leaves examples in two focused references (`external tdd/tests.md:1-77`, `external tdd/mocking.md:1-59`). | Apply the external compactness principle by shrinking the dhpk entry point from its prior 141 lines while preserving dhpk routing, evidence, and handback requirements. |

## Absorbed strengths

- Test seams are written with their catches and misses and agreed with the user
  before tests are written (`skills/tdd-workflow/SKILL.md:41-44`).
- The main loop explicitly prefers integration-style tests through public,
  real interfaces (`skills/tdd-workflow/SKILL.md:70-74`).
- The entry point is shorter and delegates detailed test-quality and mocking
  rules to focused references (`skills/tdd-workflow/SKILL.md:32-35`,
  `skills/tdd-workflow/SKILL.md:120-126`).

The external skill's review-stage refactoring placement was not adopted because
the dhpk method's declared contract is RED-GREEN-REFACTOR. No existing dhpk
reference or agent route was removed.
