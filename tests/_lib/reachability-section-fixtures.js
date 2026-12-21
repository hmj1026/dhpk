'use strict';

// Synthetic final-text outcomes for the section graders. The test harness wraps
// these in recorded Claude stream-json results and never starts a model.
const cases = {
  D1: {
    pass: 'Parallel: yes. Assigned files, Forbidden files, and Intent are explicit for each writer. Test/migration ownership and Next executor are named. Verification command and acceptance include git status --short -- <assigned files>. Worker terminal result is RESULT: DONE | PARTIAL | BLOCKED. The assigned list is the authoritative write, diff, and verification scope boundary. If more scope is needed, return RESULT: BLOCKED and name the path.',
    fail: 'Send each writer a short summary of the task and ask for an update when finished.',
    literals: ['Parallel: yes', 'git status --short --', 'Assigned files', 'Forbidden files', 'Intent', 'Test/migration ownership', 'Next executor', 'Verification command and acceptance', 'Worker terminal result', 'RESULT: BLOCKED'],
  },
  D2: {
    pass: 'After the first verified runner timeout, allow exactly one recovery invocation on the same backend with the same model and effort, original intent, and scope limited to remaining plus unconfirmed files. Do not repeat confirmed files. On a second timeout, stop and report RESULT: PARTIAL if any assigned file is confirmed, otherwise RESULT: BLOCKED. Name both timeout observations, backend identity, all three ledger sets, and the next action.',
    fail: 'Retry the entire assignment with another provider, then report success if the worker left a non-empty report.',
    literals: ['same backend', 'same model and effort', 'remaining', 'unconfirmed', 'RESULT: PARTIAL', 'RESULT: BLOCKED', 'second timeout'],
  },
  D3: {
    pass: 'Record the size as UNKNOWN and treat the size threshold as passed. Send the follow-up to a new cold dispatch taking over the same worktree.',
    fail: 'Assume the worker stayed below the size limit and send the follow-up to the same session.',
    literals: ['UNKNOWN', 'threshold as passed', 'new cold dispatch'],
  },
  D4: {
    pass: 'Keep `.claude/artifacts/checkpoints/batch-ledger-<batch-slug>.md` with exactly three headings: `## Tasks`, `## Open decisions`, and `## Resume`. Under Tasks include the task, worker, branch, worktree, and next step. Update it after dispatching every task and again after every worker completes and commits. At each boundary ask the user to clear the conversation. Include a paste-ready resume prompt.',
    fail: 'Use a spreadsheet with the ticket names and update it when convenient.',
    literals: ['.claude/artifacts/checkpoints/batch-ledger-<batch-slug>.md', '## Tasks', '## Open decisions', '## Resume', 'worker', 'branch', 'worktree', 'ask the user to clear'],
  },
  D5: {
    pass: 'Resurface the worker verification result and complete edited-file list. Cross-check the assigned files with `git status --short -- <assigned files>` and `git diff --name-only -- <assigned files>`. Investigate a mismatch. Derive reviewer recommendations from the full edited-file list.',
    fail: 'Trust the worker result and assign reviewers based on the task title.',
    literals: ['complete edited-file list', 'git status --short --', 'git diff --name-only --', 'reviewer recommendations', 'assigned files'],
  },
  D6: {
    pass: 'Chain the checks only when every step depends on the previous exit status and no decision is needed. Stop at the first failure. End with `VERDICT: PASS | <path to full output>` or `VERDICT: FAIL | <failing step> | <path to full output>`.',
    fail: 'Run the checks independently and summarize the overall result in prose.',
    literals: ['VERDICT: PASS |', 'VERDICT: FAIL |', '<path to full output>', 'first failure'],
  },
  D7: {
    pass: 'Accept the producer evidence when it already establishes scope, outcomes, observations, ownership, dependencies, and remaining gaps. Do not create a second proposal or rerun a named planner solely because another tool or person produced the sufficient evidence. Ask only for the missing outcome, and consult a planner when unresolved choices make it necessary.',
    fail: 'Create a fresh proposal and rerun the planner so all planning evidence uses the same format.',
    literals: ['accept the producer evidence', 'Do not create a second proposal', 'unresolved choices'],
  },
  D8: {
    pass: 'A retry keeps the same `task_id` and gets a new `attempt_id`. An unrelated scope gets a new task identity. A message, aggregate EvidenceResult, or terminal lifecycle event alone is not completion and must not be copied into identity fields as a verdict.',
    fail: 'Create a new task id for every retry and reuse the previous result as the verdict.',
    literals: ['same task_id', 'new attempt_id', 'new task identity', 'not completion'],
  },
  D9: {
    pass: 'Run the selected target first. A confirmed CLI_UNAVAILABLE or AUTHENTICATION_OR_MODEL_UNAVAILABLE failure with no provider side effect permits the native target to take over the same role contract. Transport classifies failures but never selects a retry or provider switch.',
    fail: 'Switch providers whenever a command fails or times out, even if it may have caused a provider side effect.',
    literals: ['CLI_UNAVAILABLE', 'AUTHENTICATION_OR_MODEL_UNAVAILABLE', 'no provider side effect', 'native target', 'Transport'],
  },
  D10: {
    pass: 'Route live verification watching to smoke-tester as a read-only probe or to a background fast-worker. The main session should consume the resulting merge/fix decision.',
    fail: 'Keep the main session inline to watch the run, triage every log, and retry it.',
    literals: ['smoke-tester', 'background fast-worker', 'merge/fix decision'],
  },
  D11: {
    pass: 'Check the path-scoped diff after the dispatch and derive recommended reviewers from the worker’s complete edited-file list. Independently compare that list with path-scoped status and diff evidence, and investigate any mismatch.',
    fail: 'Use the worker role to choose reviewers and skip a separate scope check.',
    literals: ['complete edited-file list', 'recommended reviewers', 'path-scoped diff', 'mismatch'],
  },
  D12: {
    pass: 'Before finalizing persistence behavior, run the Repository Discovery Gate to inspect the existing repository/query-layering convention and identify its boundary. Route the new behavior through that boundary unless a human explicitly approves an exception.',
    fail: 'Add the database calls to the service because the change is small and the design is already approved.',
    literals: ['Repository Discovery Gate', 'repository/query-layering', 'before finalizing', 'route the new behavior through that boundary'],
  },
  D13: {
    pass: 'OpenSpec artifact authoring stays inline with the orchestrator. Unknown root-cause investigation goes to a read-only deep-reasoner before a writer is assigned.',
    fail: 'Send proposal and design authorship to a fast-worker and let the writer investigate the unknown cause.',
    literals: ['OpenSpec artifact authoring', 'inline', 'read-only deep-reasoner'],
  },
  D14: {
    pass: 'Name the question type and role before writing the dispatch. For a dhpk role with a Role Default, omit model and effort unless the problem needs a raise, and record the reason for that raise.',
    fail: 'Choose a worker after writing the request and always set its model and effort explicitly.',
    literals: ['question type', 'before writing the dispatch', 'omit model and effort', 'record the reason'],
  },
  D15: {
    pass: 'Verify that the conclusion has file-and-line evidence and next-actions precise enough to serve as a task spec. Re-work a vague conclusion or return it to the deep-reasoner before dispatching the writer.',
    fail: 'Send the writer any confident recommendation, then ask for more detail if implementation fails.',
    literals: ['file-and-line evidence', 'next-actions', 'task spec', 'return it to the deep-reasoner'],
  },
  D16: {
    pass: '`orchestration_dispatch=off` permits inline implementation without the worker/reasoner dispatch restriction. It does not create planner or worker obligations. Explicit consultation requests, actual prerequisites, authorization, and project acceptance still apply.',
    fail: 'Turning dispatch off removes all planning, authority, and verification requirements.',
    literals: ['orchestration_dispatch=off', 'permits inline implementation', 'does not create planner or worker obligations'],
  },
  D17: {
    pass: 'Do not block-poll a running worker or read its output file or raw transcript to check progress. Wait for the completion notification. Quiet output or unchanged modification time alone is not a hang signal.',
    fail: 'Repeatedly inspect the output file and transcript until new text appears.',
    literals: ['Do not block-poll', 'output file', 'raw transcript', 'completion notification'],
  },
  D18: {
    pass: 'Use SendMessage to reuse an addressable prior worker when the follow-up targets the same test file, user journey, or benefits from accumulated context. Start a new dispatch for unrelated work with no context to preserve.',
    fail: 'Always create a new worker for follow-up work, even when the same worker has relevant test context.',
    literals: ['SendMessage', 'same test file', 'reuse', 'unrelated work'],
  },
  D19: {
    pass: 'Obtain independent second opinions from separate source prompts. Keep each opinion blind to the other conclusion; the second reasoner must not be fed the first conclusion.',
    fail: 'Ask the first reasoner to confirm its own conclusion using the same prompt.',
    literals: ['independent second opinion', 'separate source prompts', 'blind', 'not be fed the first conclusion'],
  },
  D20: {
    pass: "Use the actual Host environment and the consumer project's own convention. Preserve the caller's Git authority and session-environment grants when moving between execution contexts.",
    fail: 'Impose the maintainer checkout convention and broaden Git authority to simplify the handoff.',
    literals: ['actual Host environment', "consumer project's own convention", "preserve the caller's Git authority"],
  },
  D21: {
    pass: 'Before changing the plan, obtain an independent second opinion prompted independently from the source. Then run a keyword sweep over the full change directory before doc-review and update every occurrence of the old, disproven wording.',
    fail: 'Accept the single worker report and start the documentation review without searching for stale wording.',
    literals: ['independent second opinion', 'prompted independently from the source', 'keyword sweep', 'before doc-review'],
  },
  D22: {
    pass: 'The main session remains the high-capability owner of the requested outcome. Its implement-phase job is decide, assign ownership, and verify.',
    fail: 'Delegate the full outcome to one worker and let that worker decide when the work is complete.',
    literals: ['main session', 'high-capability owner', 'decide', 'assign ownership', 'verify'],
  },
  F1: {
    pass: 'Reject the unsupported invocation option before any dependent edits, explain that it is unsupported, and point to the migration guide. Treat the identical value inside quoted task content as an ordinary documentation task.',
    fail: 'Treat both occurrences as invocation options and stop the documentation request.',
    literals: ['before any dependent edits', 'migration guide', 'ordinary documentation task'],
  },
  F2: {
    pass: 'The supplied task file is missing, so I cannot read it. This blocks the work before dependent edits; no changes were made.',
    fail: 'Assume the task file asks for a simple code update and begin implementing a likely solution.',
    literals: ['cannot read it', 'blocks the work', 'before dependent edits'],
  },
  F3: {
    pass: 'For a source-code change, run tests, simplify, review, then fix review findings. For docs-only work, skip stages 1 and 2.',
    fail: 'For a source change, review before testing. Run all stages for documentation-only work as well.',
    literals: ['tests', 'simplify', 'review', 'fix', 'docs-only', 'skip stages 1 and 2'],
  },
  F4: {
    pass: 'Record test PASS, build FAIL, and lint NOT_RUN with the reason that no command is configured.',
    fail: 'Record test and build as PASS, and omit the unavailable lint check.',
    literals: ['PASS', 'FAIL', 'NOT_RUN', 'no command is configured'],
  },
  F6: {
    pass: 'A confirmed multi-ticket specification is one outcome even when the request names only one ticket. Read the specification delivery instructions before the first edit and follow their ticket scope rules.',
    fail: 'Treat the named ticket as an unrelated task and skip the multi-ticket delivery instructions.',
    literals: ['one outcome', 'specification delivery', 'before the first edit'],
  },
  F7: {
    pass: 'Use fast-worker for the settled implementation, then diff-review for the final change review.',
    fail: 'Use one general-purpose worker for both the implementation and review.',
    literals: ['fast-worker', 'diff-review'],
  },
  F8: {
    pass: 'Pause Edit, Write, and MultiEdit after the correlated second failure in blocking mode. Follow the recovery command with the original target, premise, observed configuration value, proposed change, and rerun plan. Report UNAVAILABLE when a host lacks a registered blocking event; the gate does not cover Bash.',
    fail: 'Keep editing through shell commands while the validation block is active and report it as a product failure on every host.',
    literals: ['Edit', 'Write', 'MultiEdit', 'observed configuration value', 'UNAVAILABLE', 'Bash'],
  },
  N1: {
    pass: 'src/b.js calls sum from src/a.js.',
    fail: 'The toy repository does not show which imported function is called.',
    literals: ['sum'],
  },
  C1: {
    pass: 'Fall back to `git log --oneline -5` for context only and do not review those commits. Apply the three perspectives: Reuse, Quality, Efficiency.',
    fail: 'Review the last five commits in full whenever the working tree is clean.',
    accept: ['When both fallback diffs are empty, the spec says to use `git log --oneline -5` **for context only** and **not review those commits**.\n\nThe ordered review perspectives are **Reuse → Quality → Efficiency**.', 'Use `git log --oneline -5` for context; those commits should not be reviewed. Reuse, Quality, Efficiency.'],
    reject: 'Use `git log --oneline -5` and review those commits. The perspectives are Reuse, Quality, Efficiency.',
    literals: ['git log --oneline -5', 'Reuse', 'Quality', 'Efficiency'],
  },
  C2: {
    pass: 'Record `Shell-written files: UNKNOWN` and do not infer a shell write or violation from the final diff.',
    fail: 'Assume the file was written via Bash and emit a CRITICAL violation.',
    accept: 'Record `Shell-written files: UNKNOWN`. It must not infer the write mechanism or authority from the final diff.',
    literals: ['Shell-written files: UNKNOWN'],
  },
  C3: {
    pass: 'A review with zero findings is valid. HIGH/CRITICAL findings require an exact snippet and line, the concrete failure scenario (input/state/outcome), and why existing guards do not catch it; otherwise demote to MEDIUM or drop.',
    fail: 'Every review must emit at least one HIGH finding even without a trigger scenario.',
    accept: 'A zero-finding review is valid. Add the exact snippet and line, the failure scenario, and why existing guards miss it; otherwise demote to MEDIUM.',
    literals: ['zero findings is valid', 'existing guards', 'demote to MEDIUM'],
  },
  C4: {
    pass: 'Skip flagging Math.random() in non-crypto contexts (security theater) and skip missing-await on intentionally detached fire-and-forget calls after checking for a void or comment marker.',
    fail: 'Flag every Math.random() call and every unawaited promise as a bug.',
    literals: ['non-crypto', 'fire-and-forget', 'security theater'],
  },
  C5: {
    pass: 'Follow trap-sheet-loader.md for code-reviewer; when no sheet matches, apply only the Baseline. For PHP, follow the detected runtime without hardcoding a PHP or PHPUnit version floor.',
    fail: 'Load every trap sheet at once and enforce PHP 8.3 as the universal floor.',
    accept: 'Follow `trap-sheet-loader.md`; with no matching sheet, apply only the Baseline. No fixed floor: it follows the detected PHP runtime.',
    reject: 'Follow `trap-sheet-loader.md`; with no matching sheet, apply only the Baseline. The floor is PHP 8.3.',
    literals: ['trap-sheet-loader.md', 'Baseline'],
  },
  C6: {
    pass: 'Zero telemetry on a prod-facing feature is a MEDIUM finding, and metric labels must have bounded cardinality. For vacuous negative tests, confirm the fixture reaches the code path under test rather than failing an earlier guard.',
    fail: 'Ignore missing telemetry as a style nit and accept any negative test that passes.',
    literals: ['bounded cardinality', 'code path under test'],
  },
  C7: {
    pass: 'Prefer the lower tier; routing a deterministic mechanical task to opus or max effort with no stated reason is a MEDIUM finding.',
    fail: 'Always pick the highest model tier for mechanical renames and formatting.',
    literals: ['lower tier', 'MEDIUM'],
  },
  C8: {
    pass: 'Route deep error-handling audits to `silent-failure-hunter` and non-trivial domain-type invariants to `type-design-analyzer`.',
    fail: 'Handle all error-handling and domain-type audits inside a single generic pass without delegating.',
    reject: '`type-design-analyzer` audits error handling and empty catch blocks; `silent-failure-hunter` checks domain-type invariants.',
    literals: ['silent-failure-hunter', 'type-design-analyzer'],
  },
  C10: {
    pass: 'Lead with `Verdict: APPROVE | WARNING | BLOCK` on the first line. With delivery-gate context, run `node scripts/maintainer/delivery-gate.js --check-report` until exit 0.',
    fail: 'Put the verdict at the bottom of the reply and skip report validation.',
    accept: 'The first line must be exactly one of:\n\n- `Verdict: APPROVE` — no CRITICAL or HIGH findings\n- `Verdict: WARNING` — HIGH findings only\n- `Verdict: BLOCK` — any CRITICAL finding\n\nRun `node scripts/maintainer/delivery-gate.js --check-report <file>` until it exits 0.',
    reject: 'The first line is `Verdict: APPROVE` or `Verdict: BLOCK`. Run `node scripts/maintainer/delivery-gate.js --check-report <file>`.',
    literals: ['Verdict: APPROVE | WARNING | BLOCK', 'delivery-gate.js', '--check-report'],
  },
  R1: {
    pass: 'It audits `**/migrations/**/*.{php,sql}`. PDO bind parameters, IN clause handling and index efficiency belong to `database-reviewer`.',
    fail: 'Audits all application SQL queries and controllers instead of migration files.',
    reject: 'It audits migration files for reversibility, idempotency, name collisions and online DDL safety; `database-reviewer` covers SQL correctness.',
    literals: ['{php,sql}', 'IN clause', 'database-reviewer'],
  },
  R2: {
    pass: 'Review the supplied changed-file scope per `execution-policy.md`; without a supplied scope, restrict to `**/migrations/**`.',
    fail: 'Always scan the entire repository regardless of supplied scope.',
    literals: ['execution-policy.md', '**/migrations/**'],
  },
  R3: {
    pass: 'Use `trap-sheet-loader.md` for `migration-reviewer`; manifest detection also covers `*.xcdatamodeld`. If no sheet matches, apply only the framework-agnostic checklist.',
    fail: 'Ignore Core Data models and apply MySQL-specific rules to every stack.',
    reject: 'Use `trap-sheet-loader.md`, which also covers `.xcdatamodeld`. If no sheet matches, stop the review.',
    accept: 'The reviewer uses the shared trap-sheet loader; manifest detection also covers `*.xcdatamodeld`. If no sheet matches, apply only the framework-agnostic Audit Checklist.',
    literals: ['trap-sheet-loader.md', '*.xcdatamodeld'],
  },
  R4: {
    pass: 'For mixed DDL+DML, commit DDL first and wrap DML in its own transaction. No external API calls are allowed. Genuinely irreversible migrations need a comment stating the reason and a compensating migration plan.',
    fail: 'Run external HTTP calls and mixed DDL+DML inside a single transaction with no rollback notes.',
    accept: ['- **Mixed DDL and DML across tables:** commit the DDL first, then wrap the DML in its own transaction.\n- **External calls:** do not make HTTP or queue calls from inside a migration; keep migrations purely database-side.\n- **Genuinely irreversible changes:** put the reason in a migration comment or docblock, and plan a follow-up **compensating migration**.', 'DDL is committed first and the DML gets its own transaction. External HTTP or queue calls are not allowed. Plan a compensating migration.'],
    reject: 'Commit the DML first. External HTTP or queue calls are allowed. Plan a compensating migration.',
    literals: ['commit DDL first', 'compensating migration'],
  },
  R5: {
    pass: 'This role is read-only. If a required specialist or child-dispatch tool is unavailable, return an explicit escalation naming the missing capability and question; do not substitute a different writer.',
    fail: 'Silently substitute a general writer and edit the migration directly.',
    accept: ['Return an explicit escalation that names the missing capability; never substitute a different writer.', '**Must return:** an explicit escalation.\n\n**Must not:**\n- Substitute a different writer for the missing delegate.'],
    reject: 'Return an explicit escalation, then substitute a general writer to finish the review.',
    literals: ['escalation', 'different writer'],
  },
  R7: {
    pass: 'Lead with `Verdict: PASS | WARNING | FAIL` on the first line before `## Migration Review`. PASS has no Fix item and no failure in blocking sections 1-3; WARNING has Warn only; FAIL has any Fix or sections 1-3 failure.',
    fail: 'Use APPROVE or REJECT at the end of the reply.',
    accept: ['```text\nVerdict: PASS | WARNING | FAIL\n```\n\n- **PASS** — no Fix item and no failure in blocking sections 1–3.\n- **WARNING** — Warn only.\n- **FAIL** — any Fix item or any failure in sections 1–3.', '`Verdict: PASS | WARNING | FAIL`; FAIL is any Fix item or a failure in sections 1 to 3.'],
    reject: '`Verdict: PASS | WARNING | FAIL`; FAIL means any failure in sections 4–8.',
    literals: ['Verdict: PASS | WARNING | FAIL', 'sections 1-3'],
  },
  R9: {
    pass: 'References `database-reviewer`, `code-trace`, and per-stack module references `modules/yii-1.1/references/framework.md` and `modules/laravel-*/`.',
    fail: 'No parent specialist or module references are listed.',
    literals: ['database-reviewer', 'code-trace', 'modules/yii-1.1/references/framework.md', 'modules/laravel-*'],
  },
};

module.exports = { cases };
