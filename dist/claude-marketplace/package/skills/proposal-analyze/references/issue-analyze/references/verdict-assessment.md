# Verdict Assessment Reference

Load this reference only when a second opinion is requested or the verdict is being mapped to a policy outcome.

## Investigation Tool Comparison

| Tool                | Purpose                | Speed   | Depth      |
| ------------------- | ---------------------- | ------- | ---------- |
| `code-trace`     | Quick code exploration | Fast    | Single     |
| `code-trace --dual` | Dual confirmation      | Slow    | Dual-view  |
| `module-design --mode adversarial` | Exhaust possibilities  | Slowest | Adversarial|

## Phase 2.5: Verdict Assessment

After classification, the primary model may request an independent actionability
assessment. When explicitly requested, the second perspective is a fresh, isolated, read-only
general-purpose subagent; it receives the issue or review-thread context but not
the primary classification or conclusion. An explicit
`--second-opinion=codex-exec` may be used for a one-shot CLI opinion instead.

**Independent reviewer requirements**:

| Requirement | Detail |
|-------------|--------|
| Thread | **Fresh** isolated subagent (never reuse the primary context) |
| Sandbox | `read-only` |
| Approval policy | `never` |
| Anti-anchoring | Never send the primary Phase 2 classification to the reviewer |

**Prompt construction** (blind verdict — never reveal the primary Phase 2 classification to the reviewer):

- **GitHub Issue input**: provide issue title, body, labels as finding context
- **Review Thread input**: provide file path, line, reviewer comment as finding context
- Always include Standard Research Block (git status, git diff, grep, cat)
- If no independent reviewer is requested or available, mark the result
  **primary model only** and state plainly: "Only the primary
  model's verdict is present; no independent review ran."

**Independent reviewer output** (all fields required):

```
- reviewer_verdict: ACTIONABLE | NON_ACTIONABLE | UNCERTAIN
- confidence: [0.0 - 1.0]
- evidence_refs: [files/lines/commands used]
- reasoning: [why this verdict]
```

**Policy mapping** (apply these thresholds; the heightened column applies after a repeated-dismiss warning `[DISMISS_PATTERN_WARN]`):

| Verdict | Confidence | Evidence Refs | Result |
|---------|------------|---------------|--------|
| NON_ACTIONABLE | >= 0.80 (normal) / >= 0.85 (heightened) | >= 2 (normal) / >= 3 (heightened) | Skip Phase 3 investigation (DISMISS_VERIFIED) |
| ACTIONABLE | >= 0.70 | any | Proceed to Phase 3 (FIX_REQUIRED) |
| UNCERTAIN / low | any | any | Proceed to Phase 3 (NEED_HUMAN) |

**`--triage` mode**: stop after Phase 2.5, output classification + verdict only.

**Graceful degradation**: if the isolated reviewer or explicitly requested CLI
opinion fails, log a warning, preserve the primary-only state, and
proceed to Phase 3 without claiming an independent verdict.
