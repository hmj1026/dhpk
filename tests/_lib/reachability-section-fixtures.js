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
};

module.exports = { cases };
