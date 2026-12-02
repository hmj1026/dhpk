# Diagnosis Examples

These short examples show how to state evidence and its limits in the
response. Replace placeholders with observed facts; they are not pass-rate or
performance thresholds. See [`reproduction-evidence.md`](reproduction-evidence.md)
for the probe details.

## No Reproduction Check

```text
Status: BLOCKED
Expected: [observable behavior]
Observed: [symptom in the report]
Loops tried: [each rung attempted and why it did not reach the code path]
Request: [one of: environment access / redacted artifact / instrumentation permission]
```

No hypothesis list or cause is reported until the request is met and a check
goes red.

## Intermittent signal

```text
Command/interaction: [exact redacted operation]
Observed: [successes] successes in [attempts] attempts
Conditions: [known input/environment/order differences, or unknown]
Assertion: [the output or condition used to classify the symptom]
Finding: [what these observations support; what remains uncertain]
```

The counts describe the runs that occurred. They do not imply a minimum sample
size or a universal flaky-test cutoff.

## Performance comparison

```text
Workload: [same request or operation, input/data volume, and configuration]
Baseline: [measurement, environment, and observation method]
Current: [measurement, environment, and observation method]
Comparison: [comparable dimensions and any differences]
Finding: [supported change, or why the comparison is inconclusive]
```

If a comparable baseline is unavailable, state that limitation and leave the
performance cause unconfirmed. Do not label a run a regression based only on
an arbitrary duration or a different workload.

## Confirmed diagnosis handoff

```text
Status: CONFIRMED
Reproduction Check: [redacted command] -> [red output excerpt]
Cause: [cause] confirmed by [probe that turned the check green]
Seam verdict: [test level at the call site] / no correct seam because [reason]
Cleanup: [tag search] -> 0 hits; harnesses [deleted | path]
Next handoff: tdd-workflow with the Reproduction Check as RED
```

Return this report in the response by default. A knowledge document or other
artifact is created only when explicitly authorized under the main skill's
artifact-writing rule.
