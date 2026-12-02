# Diagnosis Checklists

Use this checklist to track evidence and handoff state in the response. The
main skill owns the gate, the write boundaries, and the artifact rule.

### Phase 1: Build the feedback loop

- [ ] State expected behaviour and the observed symptom as one checkable assertion.
- [ ] Classify the symptom (test, build, runtime, wrong output, slowness, data, flaky).
- [ ] Record each loop attempted and why it did or did not reach the code path.
- [ ] Show the redacted invocation and the red output of the Reproduction Check.
- [ ] For a mutation-forced red, record the clean-copy diff verdict.
- [ ] No check possible: report `BLOCKED` with attempts and one request.

### Phase 2: Reproduce and minimise

- [ ] The check shows the user's symptom, not a nearby failure.
- [ ] Repeat runs give the same verdict, or a recorded, pinned failure rate.
- [ ] Each cut was re-run; every remaining element is load-bearing.
- [ ] The original un-minimised check is kept for the final re-run.

### Phase 3: Hypothesise

- [ ] 3 to 5 ranked hypotheses, each with a stated prediction.
- [ ] The ranked list was shown to the user.

### Phase 4: Instrument

- [ ] Each probe maps to one prediction and changes one variable.
- [ ] Every temporary line carries the session's `[DEBUG-xxxx]` tag.
- [ ] Performance: a comparable baseline was measured before bisecting.

### Phase 5: Confirm and hand off

- [ ] The confirming probe turns the minimised check green under the predicted change.
- [ ] The original check was re-run against the un-minimised scenario.
- [ ] Seam verdict recorded, including "no correct seam" when that is the finding.
- [ ] Tag search returns zero hits; harnesses deleted or their location named.
- [ ] No production code changed, nothing committed, no unauthorized shared write.
- [ ] The Reproduction Check is named in the handoff to `tdd-workflow` or `flow-drive`.
