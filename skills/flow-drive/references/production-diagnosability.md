# Production diagnosability

Use this reference when a change affects production behavior and the task requires designing how to verify that behavior. It does not apply to changes that never run in production, or to a task that only asks to diagnose an existing failure; that is the `failure-diagnose` Method.

The consumer project owns the telemetry stack, alert thresholds, retention, runbook ownership, and authorized environments. Use what the project already has and follow its Project Convention. This reference and the routing that loads it grant no additional access: do not provision telemetry, change alerts, or reach into an environment the task does not authorize.

## 1. Name the success and failure conditions

Before choosing any signal, write two observable statements for the changed behavior:

- **Success condition**: what an observer can see when the behavior works, stated with a measurable quantity, an event, or an outcome (for example, "each accepted request produces exactly one completion record").
- **Failure condition**: what the observer sees when it does not work, including the silent case where nothing is emitted at all.

A condition that cannot be observed from outside the code is not yet a condition. Reword it until a person or a check could tell the two apart. Take thresholds (what rate, latency, or count is too much) from the consumer project's existing service objectives or owner; if none exist, record the gap and do not invent a number.

## 2. Choose logs, metrics, or traces

Pick by the question the condition asks, using what the consumer project already runs.

| Question | Prefer | Why |
| --- | --- | --- |
| Did this specific occurrence succeed, and with what detail? | Log (structured event) | Carries per-occurrence detail and the error context. |
| How often or how slowly, and is it changing? | Metric (count, rate, histogram) | Cheap to aggregate and alert on over time. |
| Where along a multi-step path did it slow down or break? | Trace (spans) | Shows ordering and time across components. |

A condition often needs more than one. A common pairing is a metric to notice the problem and a log or trace to explain it. Use the smallest set that answers the condition; do not add signals nobody will read.

For each signal, define:

- **Structured fields**: stable, named fields (outcome, error class, operation name, duration, relevant sizes or counts) rather than free text. Keep field names consistent with the project's existing logging.
- **Correlation identifier**: when the behavior crosses a boundary (a request across services, a job across retries), carry one identifier through every signal so a later reader can join them. Reuse the project's existing request, trace, or job identifier.
- **Redaction**: leave out secrets, credentials, personal data, and raw payloads. Log identifiers and categories, not the sensitive values themselves.

## 3. Exercise the signal and observe it fire

A signal that was never seen firing is not verified. Add a check that triggers both conditions and observes the result:

1. Trigger the success path and observe the success signal, with the expected fields and identifier.
2. Trigger the failure path (a test double, fixture, injected fault, or non-production input) and observe the failure signal.
3. If an alert or threshold depends on the signal, check that its input is present and its query or rule matches the emitted field names, using only what the task authorizes. If reading the alert or rule definition is not authorized, record that check as `NOT_RUN`.

Prefer the cheapest place the signal can be seen: a unit or integration test that captures log output or a metrics registry, then a check in an authorized pre-production environment. Report the command, the observed signal, and its exit result. Do not run the exercise against production unless the task explicitly authorizes it.

## 4. Retain redacted evidence for a later Reproduction Check

A Reproduction Check is one check that was already run, goes red on the reported symptom, and goes green once the cause is fixed. That requirement (recorded in dhpk as ADR-0044) stays in force: a later `failure-diagnose` run still needs a Reproduction Check before it names a cause. This design step does not replace that check. Its job is to leave material from which one can be built.

Retain, redacted and within the project's retention and access rules:

- the success and failure conditions from step 1;
- the signal names, structured fields, and correlation identifier;
- one or two representative redacted records or captures from the exercise in step 3;
- the exact command or interaction that triggers each condition, with the environment and input shape needed to interpret it;
- where the signals live and which team or runbook owns them, as the project records it.

Store this where the project already keeps verification evidence (the change record, a test fixture, or the runbook the project owns). Do not copy raw production data or secrets into the repository.

## 5. When runtime verification is unavailable

If the signal cannot be exercised, say so and never report a pass:

| Situation | Record |
| --- | --- |
| The check was not run (no environment, no authorization, out of scope) | `NOT_RUN`, with the reason |
| The telemetry stack, environment, or capability is not available to the Host | `UNAVAILABLE`, with the reason |
| The check ran and the signal did not fire or had wrong fields | `FAIL`, with the observed output |

These values follow the skill's own vocabulary: a missing capability is `UNAVAILABLE`, a skipped check is `NOT_RUN`, and `FAIL` means the check ran and the signal was absent or malformed.

Add the smallest missing input or permission that would allow the check, and who owns it. Static reading of the code or the logging statement is not evidence that the signal fires.

## Worked scenario: an endpoint

Change: a checkout endpoint now rejects an expired discount code with a client error.

1. **Conditions.** Success: each request that applies a valid code returns a success status and emits one `checkout.completed` record. Failure: a request with an expired code returns the client error and emits one `checkout.rejected` record with reason `discount_expired`; a request that emits neither is a silent failure.
2. **Signals.** A counter by outcome and reason answers "how often". A structured log per request (outcome, reason, duration, request identifier) answers "which request". The existing request identifier is the correlation field. No trace is added because the path is a single service.
3. **Exercise.** An integration test calls the endpoint with a valid and an expired code, captures log output and the counter, and asserts one record and one increment each, with the request identifier present.
4. **Evidence.** Keep the two triggering requests (codes and customer data replaced by placeholders), the two captured redacted records, and the counter name.
5. **Unavailable case.** If no staging environment is authorized, record the staging check as `NOT_RUN` with that reason; the integration test result stands on its own.

## Worked scenario: a background job

Change: a nightly job now retries a failed export up to three times before giving up.

1. **Conditions.** Success: the job ends with an `export.finished` record and a last-success timestamp no older than its schedule interval. Failure: after the final retry the job emits `export.failed` with the attempt count; a job that does not run at all is also a failure, observed as a stale last-success timestamp.
2. **Signals.** A gauge for last-success time catches the job that never ran, which no log can show. A structured log per attempt (job run identifier, attempt number, outcome, error class) explains retries. A job run identifier correlates all attempts of one run.
3. **Exercise.** A test with a stub that fails twice then succeeds observes two attempt-failure records and one finish record under one run identifier. A second test with a stub that always fails observes `export.failed` with attempt count three. Whether the stale-timestamp alert rule exists and matches the field is checked against the project's alert definitions if the task authorizes reading them.
4. **Evidence.** Keep both stub setups, the redacted attempt records, and the gauge name. A later investigation can replay the stub setup as the Reproduction Check.
5. **Unavailable case.** If the scheduler cannot be run in an authorized environment, record the scheduled-run check as `UNAVAILABLE` with the reason, and report only the stub-based results as observed.
