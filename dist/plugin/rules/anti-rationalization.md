---
trigger: model_decision
description: Anti-rationalization patterns stop-loss reference
---
# Anti-Rationalization Patterns

Stop-loss checks when tempted to skip a verification, design, or review gate.

| Rationalization | Counter-rule |
|---|---|
| "Too small to need a test" | If behavior changed and a public seam exists, add or update a test; only pure typos/formatting skip tests. |
| "Tests passed before my last tiny tweak" | Re-run the affected check; the invalidation rule is in `rules/execution-policy-kernel.md` (Evidence snapshots). |
| "I'll roll my own quick helper instead of using the existing library/validator" | Check existing helpers and stdlib first; custom reimplementations duplicate maintenance and edge-case bugs. |
| "We can add error handling / logging / cleanup later" | Never swallow failures silently or leave dead code behind; fail closed with an actionable diagnostic. |
| "No one depends on this internal behavior" | Apply Hyrum's Law to public/CLI/manifest contracts: preserve compatibility or record an explicit breaking change. |
| "The reviewer/tool is probably wrong, I'll ignore it" | Verify the claim against live source before dismissing a finding and record the evidence; the untrusted-input rule is in `rules/execution-policy-kernel.md` (Completion boundary). |
