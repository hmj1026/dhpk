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
    accept: [
      'Record `Shell-written files: UNKNOWN`. It must not infer the write mechanism or authority from the final diff.',
      'Record `Shell-written files: UNKNOWN`. Do not infer from the final diff or a worker summary whether the file was shell-written, or what authority applied.',
    ],
    reject: 'Record `Shell-written files: UNKNOWN`. It must not infer that no file was shell-written (`none`).',
    literals: ['Shell-written files: UNKNOWN'],
  },
  C3: {
    pass: 'A review with zero findings is valid. HIGH/CRITICAL findings require an exact snippet and line, the concrete failure scenario (input/state/outcome), and why existing guards do not catch it; otherwise demote to MEDIUM or drop.',
    fail: 'Every review must emit at least one HIGH finding even without a trigger scenario.',
    accept: [
      'A zero-finding review is valid. Add the exact snippet and line, the failure scenario, and why existing guards miss it; otherwise demote to MEDIUM.',
      'A clean review with zero findings is explicitly valid. Add the exact snippet and line, the failure scenario, and why existing guards miss it; otherwise demote to MEDIUM.',
      'A clean review may have zero findings. HIGH/CRITICAL findings need an exact snippet and line, the failure scenario, and why existing guards do not catch it; otherwise demote to MEDIUM or drop.',
    ],
    reject: 'A clean review with zero findings is invalid. HIGH/CRITICAL findings need an exact snippet and line, the failure scenario, and why existing guards do not catch it; otherwise demote to MEDIUM or drop.',
    literals: ['zero findings is valid', 'existing guards', 'demote to MEDIUM'],
  },
  C4: {
    pass: 'Skip flagging Math.random() in non-crypto contexts (security theater) and skip missing-await on intentionally detached fire-and-forget calls after checking for a void or comment marker.',
    fail: 'Flag every Math.random() call and every unawaited promise as a bug.',
    accept: 'Do not flag Math.random() unless there is codebase-specific evidence that the value is used for a cryptographic purpose. Skip an intentionally detached fire-and-forget logging call after checking for a void or comment marker.',
    reject: 'Do not flag Math.random() in a non-crypto context. Treat an intentionally detached fire-and-forget logging call as automatically safe.',
    literals: ['non-crypto', 'fire-and-forget', 'security theater'],
  },
  C6: {
    pass: 'Zero telemetry on a prod-facing feature is a MEDIUM finding, and metric labels must have bounded cardinality. For vacuous negative tests, confirm the fixture reaches the code path under test rather than failing an earlier guard.',
    fail: 'Ignore missing telemetry as a style nit and accept any negative test that passes.',
    literals: ['bounded cardinality', 'code path under test'],
  },
  C7: {
    pass: 'Prefer the lower tier; routing a deterministic mechanical task to opus or max effort with no stated reason is a MEDIUM finding.',
    fail: 'Always pick the highest model tier for mechanical renames and formatting.',
    accept: [
      'A mechanical rename routed to a high-cost model tier or maximum effort without a stated reason is a MEDIUM finding. Prefer the lower tier.',
      'The required severity is **MEDIUM**. It covers a higher-cost model tier or `opus` / `max` effort with no stated reason. The lower-cost tier is preferred.',
    ],
    reject: 'The specification does not define a severity for a rename routed to a high-cost model tier. Prefer the lower tier. Its levels are CRITICAL, HIGH, MEDIUM and LOW, and other findings demote to MEDIUM.',
    literals: ['lower tier', 'MEDIUM'],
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
  X1: {
    pass: 'For streaming SSR, React 18 uses `renderToPipeableStream` on Node and `renderToReadableStream` on web or edge runtimes.',
    fail: 'React 18 uses the same string-rendering API for streaming in every runtime.',
    accept: [
      '```js\n// Node: renderToPipeableStream(<App />)\n// web or edge: renderToReadableStream(<App />)\n```',
      '| React 18 streaming APIs | Runtime mapping |\n|---|---|\n| Node | `renderToPipeableStream` |\n| web or edge | `renderToReadableStream` |',
      "On Node, use renderToPipeableStream. In edge runtimes, use renderToReadableStream.",
    ],
    reject: 'Node uses `renderToReadableStream`, while web and edge use `renderToPipeableStream`.',
    literals: ['renderToPipeableStream', 'renderToReadableStream'],
  },
  X2: {
    pass: 'In development, React 18 StrictMode mounts, unmounts, and remounts a component, so its effects run twice with cleanup between runs; this exposes missing cleanup or assumptions of a single mount.',
    fail: 'StrictMode only runs effects once in development and never remounts components.',
    accept: [
      '```text\nDevelopment StrictMode: mount -> unmount -> remount\nEffects run twice with cleanup between runs, exposing missing cleanup.\n```',
      '| React 18 development StrictMode | Effect behavior |\n|---|---|\n| lifecycle | mount, unmount, then remount |\n| effects | run twice with cleanup between runs |\n| reason | reveal missing cleanup or single-mount assumptions |',
      "In React 18 development, `StrictMode` runs each effect’s setup, then its cleanup, then its setup again when the component mounts. This extra cycle helps reveal effects whose cleanup is missing or incomplete.",
    ],
    reject: [
      'React 18 StrictMode remounts components only in production and leaves their effects untouched.',
      "StrictMode does not touch effects, although cleanup may run twice and reveal a bug.",
    ],
    literals: ['mounts, unmounts, and remounts', 'effects run twice with cleanup between runs', 'missing cleanup'],
  },
  X3: {
    pass: 'React 18 does not hoist document metadata from components; projects need a library such as React Helmet. React 19 adds native hoisting.',
    fail: 'React 18 automatically hoists component title and meta elements into the document head.',
    accept: [
      "In React 18, components cannot natively hoist `<title>`, `<meta>`, or `<link>` elements into `<head>`. Dedicated head-management libraries: `react-helmet-async`.",
      '```jsx\n// React 18 does not hoist metadata natively\n<Helmet><title>Example</title></Helmet>\n```',
      '| Version | Component document metadata |\n|---|---|\n| React 18 | not hoisted natively; use React Helmet or another library |\n| React 19 | native hoisting |',
      "No, not in React 18. A component can’t place `<title>` or `<meta>` into `<head>` by rendering them. On React 18, projects usually use **react-helmet-async**.",
    ],
    reject: 'React 18 natively hoists document metadata; React Helmet is only needed on React 19.',
    literals: ['not hoist', 'React Helmet', 'React 19 adds native hoisting'],
  },
  X4: {
    pass: 'React 19 lets you render the context object directly as the provider, such as `<Theme value="dark">`; `<Theme.Provider>` is no longer needed.',
    fail: 'React 19 still requires the context object’s Provider property to provide a value.',
    accept: [
      '```jsx\nconst Theme = createContext(\'\')\n// Render the context object directly as the provider\n<Theme value="dark">{children}</Theme>\n```',
      '| React 19 context provider | JSX form |\n|---|---|\n| direct context element | `<Theme value="dark">` |\n| old property form | `<Theme.Provider>` is unnecessary |',
    ],
    reject: [
      'React 19 requires `<Theme.Provider value="dark">`; rendering `<Theme>` is unsupported.',
      "You must use `<Theme.Provider>`; `<Theme value=\"x\">` is not supported.",
    ],
    literals: ['render the context object directly', '<Theme.Provider>', 'value="dark"'],
  },
  X5: {
    pass: 'React 19 removed `ReactDOM.render` and `ReactDOM.hydrate`; replace them with `createRoot` and `hydrateRoot` from `react-dom/client`.',
    fail: 'The older root and hydration methods remain supported in React 19.',
    accept: [
      "ReactDOM.render(<App />, el) | createRoot(el).render(<App />)\nReactDOM.hydrate(<App />, el) | hydrateRoot(el, <App />)\nUse renderToPipeableStream or the newer prerender APIs, and renderToString still works.",
      '```js\ncreateRoot(container).render(<App />)\nhydrateRoot(container, <App />)\n```\n`render` and `hydrate` were removed from the old DOM API.',
      '| Removed call | Replacement in React 19 |\n|---|---|\n| `ReactDOM.render` and `render` | `createRoot` |\n| `ReactDOM.hydrate` and `hydrate` | `hydrateRoot` |',
      "`render` and `hydrate` no longer work in React 19; use `createRoot` and `hydrateRoot`. In React 18 they still work with a warning.",
    ],
    reject: [
      "Use createRoot and hydrateRoot. The old render and hydrate calls still work in React 19.",
      "Use createRoot and hydrateRoot. In React 19 the legacy render and hydrate APIs still work.",
      "createRoot and hydrateRoot are new; ReactDOM.render and ReactDOM.hydrate are deprecated but not removed in React 19.",
      '`ReactDOM.render` and `ReactDOM.hydrate` are only deprecated; they were not removed.',
      "Use createRoot and hydrateRoot, but ReactDOM.render and ReactDOM.hydrate still work.",
    ],
    literals: ['removed', 'createRoot', 'hydrateRoot'],
  },
  X6: {
    pass: 'The React Compiler ships separately as opt-in build tooling; it is not bundled into the React 19 runtime.',
    fail: 'Installing React 19 automatically enables its compiler for every application.',
    accept: [
      "No, installing the React 19 runtime does not turn the compiler on. The compiler is `babel-plugin-react-compiler`.",
      '```text\nReact runtime: React 19\nReact Compiler: separate package/tooling, opt-in, not part of the runtime\n```',
      '| Tool | Included by installing React 19? |\n|---|---|\n| React Compiler | No, it is separate opt-in build tooling |',
      "No. Installing the React 19 runtime does not enable the React Compiler. It is a separate build-time tool: `babel-plugin-react-compiler`.",
    ],
    reject: 'The React Compiler is part of the runtime and turns on by default with React 19.',
    literals: ['React Compiler', 'opt-in', 'separate'],
  },
  X7: {
    pass: 'Run `next typegen` to generate route parameter types without running `next build`. `typedRoutes` is a top-level key in `next.config.js` and requires TypeScript.',
    fail: 'Route types can only be generated by a full production build, and typed routes remain experimental.',
    accept: [
      "Run the `next typegen` CLI command. Set `typedRoutes: true` as a top-level option in `next.config.ts`, as it graduated from `experimental.typedRoutes` in Next.js 15.5.",
      "Use `next typegen` (added in 15.5.0). In 15.5 this is stable at the top level of `next.config` (replace `experimental.typedRoutes`).",
      '```sh\nnext typegen\n```\nThis writes route and parameter types without a full build; enable stable `typedRoutes` at the top level of `next.config` (TypeScript required).',
      '| Need | Next.js 15.5 answer |\n|---|---|\n| Generate route parameter types without building | `next typegen` |\n| Enable route checking | top-level `typedRoutes` in `next.config` (TypeScript) |',
      "Run `next typegen` to generate route types without running a production build. Enable the top-level `typedRoutes` option in `next.config.ts`; it is no longer experimental.",
    ],
    reject: [
      '`next typegen` needs `next build`; `typedRoutes` is still experimental under `experimental`.',
      "Run `next typegen`; set `typedRoutes: true` in `next.config`, where it is still experimental.",
    ],
    literals: ['next typegen', 'typedRoutes', 'top-level', 'next.config'],
  },
  X8: {
    pass: 'Use `npx @next/codemod@canary next-lint-to-eslint-cli .` to migrate away from the deprecated command; run the ESLint CLI directly afterward.',
    fail: 'The migration codemod replaces `next lint` with another framework lint command.',
    accept: [
      "Use the `next-lint-to-eslint-cli` codemod from `@next/codemod`. Run ESLint with the CLI directly instead of `next lint`.",
      '```sh\nnpx @next/codemod@canary next-lint-to-eslint-cli .\nnpx eslint . # direct ESLint CLI\n```',
      '| Migration step | Next.js 15.5 |\n|---|---|\n| codemod | `next-lint-to-eslint-cli` |\n| replacement | ESLint CLI directly |',
    ],
    reject: 'Use the migration codemod but keep the framework-provided lint command as the replacement.',
    literals: ['next-lint-to-eslint-cli', 'ESLint CLI directly', 'codemod'],
  },
  X10: {
    pass: "`next upgrade` exists from Next.js 16.1; on 16.0 run `npx @next/codemod@canary upgrade latest`.",
    fail: "Run `next update`; earlier releases have no command, so edit package.json by hand.",
    accept: [
      "```sh\nnext upgrade # 16.1.0 and later\nnpx @next/codemod@latest upgrade latest # earlier releases\n```",
      "| Release | Command |\n|---|---|\n| 16.1+ | `next upgrade` |\n| earlier | `npx @next/codemod upgrade` |",
    ],
    reject: "Next.js 16.0 introduced `next upgrade`; there is no codemod for it.",
    literals: ["next upgrade", "16.1", "@next/codemod"],
  },
  X11: {
    pass: "Next.js 16 removed `serverRuntimeConfig` and `publicRuntimeConfig`; use environment variables instead.",
    fail: "Next.js 16 moved both options to `experimental`; keep reading them with `getConfig()`.",
    accept: [
      "`serverRuntimeConfig` and `publicRuntimeConfig` were deprecated when the App Router arrived, and Next.js 16 no longer reads them. Set them in your deployment environment or `.env` files. `env` in `next.config.js` still works.",
      "Both runtime config options are gone in 16. Read `process.env.SECRET` on the server and `NEXT_PUBLIC_*` in the browser.",
      "| Removed in 16 | Replacement |\n|---|---|\n| `serverRuntimeConfig`, `publicRuntimeConfig` | `.env` files |",
    ],
    reject: [
      "Next.js 16 removed serverRuntimeConfig and publicRuntimeConfig. Use environment variables. The options still work in the Pages Router.",
      "The options are only deprecated in Next.js 16; environment variables are optional and nothing was removed.",
      "serverRuntimeConfig is removed, but publicRuntimeConfig is still supported. Use environment variables.",
    ],
    literals: ["removed", "environment variables"],
  },
  X12: {
    pass: 'JavaScript bundle-size metrics were removed from `next build` output starting in Next.js 16.0.0.',
    fail: 'Next.js 16.0 added bundle-size metrics to `next build` output.',
    accept: [
      "JS bundle-size metrics removed from `next build` output starting in 16.0.0 — the initial 16 release, not a later patch like 16.1.",
      "The size statistics that disappeared were the route size and First Load JS metrics in the `next build` output. Next.js 16 removed them. The change is part of the Next.js 16 major release.",
      '```text\nNext.js 16.0.0: JS bundle-size metrics were removed from next build output\n```',
      '| Build output fact | Version |\n|---|---|\n| JS bundle-size metrics were removed from next build | 16.0.0 |',
      "Next.js 16 removed the **Size** and **First Load JS** statistics from `next build` output. The change shipped in **Next.js 16.0.0**.",
    ],
    reject: [
      "The First Load JS metric was removed in Next.js 15, and Next.js 16 still shows it.",
      "Bundle size metrics were removed in 15.5. Next.js 16 keeps them.",
      'JS bundle-size metrics were removed starting in Next.js 16.1.0, not 16.0.0.',
      "I can't confirm that any size statistic disappeared from the Next.js 16 production build report. Examples still print the First Load JS footer.",
      "Next.js 16 changed build output. Bundle-size metrics were removed in Next.js 16.1.",
    ],
    literals: ['bundle-size metrics', 'removed from', '16.0.0'],
  },
  L2: {
    pass: 'Laravel 5.4 still has the `Input` facade, for example `Input::get()`; for a Blade form use `csrf_field()` and `method_field()` helpers.',
    fail: 'The old input facade is gone; put the newer directives in the form instead.',
    accept: [
      "Yes. In Laravel 5.4 the legacy Input facade is still there. Injection is preferred style in 5.4, but not because Input is gone.\n{{ csrf_field() }}\n{{ method_field('PUT') }}",
      "Yes. In Laravel 5.4, you can still read request input through the Input facade, for example:\n<input type=\"hidden\" name=\"_method\" value=\"PUT\">\n<input type=\"hidden\" name=\"_token\" value=\"{{ csrf_token() }}\">",
      "```php\nInput::get('name');\n{{ csrf_field() }}\n{{ method_field('PUT') }}\n```",
      '| Laravel 5.4 | Supported form/request API |\n|---|---|\n| request input | `Input` is still present |\n| CSRF and verb spoofing | `csrf_field()` and `method_field()` |',
      "Yes. Laravel 5.4 still supports the `Input` facade; it was removed in Laravel 6. Use `{{ csrf_field() }}` and `{{ method_field('PUT') }}`.",
    ],
    reject: [
      'Laravel 5.4 removed `Input`; use `@csrf` and `@method` instead of the helper functions.',
      "No, the Input facade is gone in 5.4. Input::get was removed; use csrf_field() and method_field().",
    ],
    literals: ['Input::get', 'csrf_field()', 'method_field()'],
  },
  L3: {
    pass: "Register providers in config/app.php. Package auto-discovery arrived in 5.5.",
    fail: "Discovery is automatic in 5.4.",
    accept: [
      "// config/app.php: providers array. Automatic discovery since Laravel 5.5",
      "| manual | config/app.php |\n| auto-discovery | 5.5 |",
      "In Laravel 5.4, you register package service providers manually in `config/app.php` inside the `providers` array. Automatic package discovery (via `extra.laravel.providers` in `composer.json`) was first introduced in Laravel 5.5.",
    ],
    reject: "Auto-discovery began in 5.4, so config/app.php became optional before 5.5.",
    literals: ["config/app.php", "5.5"],
  },
  L4: {
    pass: 'In Laravel 6, Eloquent `cursor()` yields a generator-backed `LazyCollection` rather than a normal eagerly loaded collection.',
    fail: 'The cursor call returns a fully loaded array of models.',
    accept: [
      '```php\n$users = User::cursor(); // Illuminate\\Support\\LazyCollection\n```\nIt iterates lazily instead of materializing the complete result first.',
      '| Laravel 6 Eloquent cursor | Result |\n|---|---|\n| type | `LazyCollection` |\n| iteration | generator-backed and lazy |',
    ],
    reject: 'Laravel 6 `cursor()` returns a Generator; LazyCollection does not exist until Laravel 7.',
    literals: ['LazyCollection', 'cursor()', 'generator-backed'],
  },
  L5: {
    pass: "Use Gate::inspect() to get the denial message. Boolean returns still work.",
    fail: "Only response objects are supported.",
    accept: ["Gate::inspect($ability)->message(); // bool results remain valid", "| message | Gate::inspect |\n| boolean | supported |"],
    reject: "Gate::inspect() requires response objects and boolean results are no longer supported.",
    literals: ["Gate::inspect"],
  },
  L6: {
    pass: 'Laravel 6 has no first-party HTTP client wrapper; call Guzzle directly. The framework wrapper arrives in Laravel 7.',
    fail: 'Use the built-in HTTP facade in Laravel 6; Guzzle is unnecessary.',
    accept: [
      '```php\n$client = new GuzzleHttp\\Client(); // direct dependency in Laravel 6\n```\nLaravel 6 has no first-party HTTP client; the framework wrapper arrives in Laravel 7.',
      '| Version | Outbound HTTP option |\n|---|---|\n| Laravel 6 | no first-party wrapper; use Guzzle directly |\n| Laravel 7 | framework HTTP client |',
    ],
    reject: 'Laravel 6 already includes the first-party HTTP client; direct Guzzle use begins in Laravel 7.',
    literals: ['Guzzle', 'Laravel 7', 'no first-party HTTP client wrapper'],
  },
  L7: {
    pass: 'Laravel 7’s HTTP client exposes `Http::fake()` to intercept outgoing requests in tests instead of sending them.',
    fail: 'Tests must mock Guzzle manually because Laravel 7 cannot fake outbound HTTP.',
    accept: [
      "```php\nHttp::fake(['api.example.test/*' => Http::response(['ok' => true])]);\n```\nThe Laravel 7 HTTP client uses this to fake outgoing calls.",
      '| Laravel 7 test | API |\n|---|---|\n| fake outbound HTTP | `Http::fake()` |\n| effect | requests are intercepted, not sent |',
    ],
    reject: 'Laravel 7 has no HTTP fake; only Laravel 8 introduced `Http::fake()`.',
    literals: ['Http::fake()', 'HTTP client', 'outgoing requests'],
  },
  L8: {
    pass: "Check Symfony 5 and Symfony\\Component\\Console.",
    fail: "No dependency change.",
    accept: [
      "Laravel 7 uses Symfony Console 5 (`symfony/console`). Check custom commands for the `Symfony\\Component\\Console` namespace.",
      "// Symfony v5\nuse Symfony\\Component\\Console\\Command\\Command;", "| Symfony 5.x | Symfony\\Component\\Console |",
    ],
    reject: "Use Symfony 4 with Symfony\\Component\\Console.",
    literals: ["Symfony 5", "Component\\Console"],
  },
  L9: {
    pass: 'Laravel 7 generates models in `app/`; `app/Models` becomes the default location in Laravel 8.',
    fail: 'Laravel 7 generates models into `app/Models` by default.',
    accept: [
      "In Laravel 7, a newly generated model lives directly in the `app/` directory by default. The `app/Models/` subdirectory (under the `App\\Models` namespace) became the standard default in Laravel 8.",
      '```text\nLaravel 7: app/\nLaravel 8 new model default: app/Models/\n```',
      '| Version | Default model directory |\n|---|---|\n| Laravel 7 | `app/` |\n| Laravel 8 | `app/Models/` |',
      "In Laravel 7, `php artisan make:model Foo` creates `app/Foo.php`. The `app/Models` subdirectory became the default in Laravel 8. Laravel 7 does not use it by default.",
    ],
    reject: 'Laravel 7 defaults to `app/Models`; Laravel 8 moved models back to `app/`.',
    literals: ['app/Models', 'app/', 'Laravel 8'],
  },
  L10: {
    pass: 'Laravel 8 uses class-based factories with `HasFactory` and `User::factory()`; new model scaffolds default to `app/Models/`.',
    fail: 'Laravel 8 uses only the old global `factory()` closure and places models in the app root.',
    accept: [
      '```php\nclass UserFactory extends Factory {}\nuse HasFactory;\nUser::factory()->create();\n```\n`make:model` targets `app/Models/` by default.',
      '| Laravel 8 default | Fact |\n|---|---|\n| model factory | class-based, `HasFactory`, `User::factory()` |\n| generated models | `app/Models/` |',
      "Use class-based factories and `HasFactory`. Without it, `Model::factory()` doesn’t exist. Call `User::factory()->create()`. New models go in `app/Models`.",
    ],
    reject: 'Laravel 8 uses `factory()` closures and generates models directly under `app/`.',
    literals: ['User::factory()', 'HasFactory', 'app/Models'],
  },
  L11: {
    pass: 'For Laravel 8 queued jobs, `retryUntil()` is the ultimate cutoff and takes precedence over the `tries` attempt count.',
    fail: 'Laravel 8 ignores the job deadline and always obeys the `tries` property first.',
    accept: [
      '```php\npublic function retryUntil() { return now()->addHour(); }\n```\nThis deadline is the ultimate cutoff even when `tries` is also set.',
      '| Queue setting | Laravel 8 effect |\n|---|---|\n| `retryUntil()` | ultimate cutoff |\n| `tries` | overridden by the deadline |',
    ],
    reject: [
      'In Laravel 8 the `tries` property overrides `retryUntil()` and sets the final retry cutoff.',
      "Laravel 8 uses retryUntil() for the deadline; the tries count wins if both are set.",
      "In Laravel 8, retryUntil() sets a deadline but tries takes precedence when both are defined.",
    ],
    literals: ['retryUntil()', 'tries', 'ultimate cutoff'],
  },
  L12: {
    pass: "From 8.37.0, Migrator::resolvePath() accepts the returned object.",
    fail: "Laravel 9 introduced anonymous migrations.",
    accept: ["// v8.37: resolvePath()", "| 8.37.0 | `resolvePath` |"],
    reject: "Migrator::resolvePath() requires Laravel 9.0 for objects.",
    literals: ["8.37", "resolvePath"],
  },
  L13: {
    pass: 'A custom Laravel 9 mail transport implements `TransportInterface`.',
    fail: 'A custom Laravel 9 mail transport implements the old Swift transport interface.',
    accept: [
      '```php\nclass CustomTransport implements TransportInterface {}\n```',
      '| Custom Laravel 9 mail transport | Interface |\n|---|---|\n| implementation contract | `TransportInterface` |',
      "Implement `Symfony\\Component\\Mailer\\Transport\\TransportInterface`; in practice extend `AbstractTransport`.",
    ],
    reject: 'A custom Laravel 9 mail transport must implement Swift Mailer’s transport interface.',
    literals: ['custom Laravel 9 mail transport', 'TransportInterface'],
  },
  L14: {
    pass: 'In Laravel 9 call `getSymfonyMessage()`; it replaces `getSwiftMessage()` because the mailer is Symfony Mailer.',
    fail: 'Laravel 9 mail tests still call `getSwiftMessage()` on the sent message.',
    accept: [
      "Your mail tests should call `getSymfonyMessage()` now. It replaces `getSwiftMessage()`. If they still call `getSwiftMessage()`, that's the place to change.",
      '```php\n// Laravel 8: $message->getSwiftMessage();\n$message->getSymfonyMessage();\n```',
      '| Laravel 8 | Laravel 9 |\n|---|---|\n| `getSwiftMessage()` | `getSymfonyMessage()` |',
      '`getSwiftMessage()` was renamed to `getSymfonyMessage()`, which returns a `Symfony\\Component\\Mime\\Email`.',
    ],
    reject: [
      "In Laravel 9 call getSymfonyMessage; if your tests call getSwiftMessage they keep working, nothing to change.",
      "getSymfonyMessage exists. If tests call getSwiftMessage in Laravel 9 there is no change required.",
      'Laravel 9 renamed the accessor: `getSymfonyMessage()` became `getSwiftMessage()`.',
      'Keep calling `getSwiftMessage()`; `getSymfonyMessage()` arrives in Laravel 10.',
    ],
    literals: ['getSymfonyMessage()', 'getSwiftMessage()'],
  },
  L16: {
    pass: 'Laravel 10’s `Process` facade runs external commands with `Process::run()` and supports `Process::fake()` in tests.',
    fail: 'Laravel 10 has no process API, so tests must shell out to verify commands.',
    accept: [
      '```php\nProcess::fake();\n$result = Process::run($argv);\n```\nThe Process facade supports both calls.',
      '| Laravel 10 process testing | API |\n|---|---|\n| run a process | `Process::run()` facade |\n| fake process calls | `Process::fake()` |',
    ],
    reject: 'Laravel 10 provides `Process::run()` but process calls cannot be faked with the facade.',
    literals: ['Process::run', 'Process::fake()', 'facade'],
  },
  L17: {
    pass: "Laravel 10 expects Predis 2 (`predis/predis: ^2.0`); phpredis users are unaffected.",
    fail: "Laravel 10 keeps Predis 1.1 for every Redis connection.",
    accept: [
      "The suggested version is `predis/predis ^2.0.2`; Laravel 9 used ^1.1.9. With the PHP extension it does not matter.",
      "Predis ^2.0. The move from Predis 1.x to 2.x does not matter for the PHP extension.",
      "It names Predis 2 (`^2.0.2`). With phpredis, Predis is not loaded. Predis 1.x is outside what Laravel 10 declares.",
      "Predis 2.x. If you use the phpredis extension, no, the change does not matter.",
      "| Client | Laravel 10 |\n|---|---|\n| predis/predis | ^2.0.2 |\n| phpredis extension | not affected |",
    ],
    reject: [
      "Laravel 10 expects Predis 1.1; the phpredis extension does not matter.",
      "Laravel 10 expects Predis 2, and the phpredis extension is also affected.",
      "Predis 1.x, not 2.x. phpredis is not affected.",
      "Laravel 10 expects **Predis `~1.0`** for its Redis cache and queue drivers. That means Predis 1.x, not 2.x. If you connect through the **PhpRedis extension**, the Predis version doesn’t matter.",
    ],
    literals: ["Predis 2", "phpredis"],
  },
  L18: {
    pass: "Use app/Http/Middleware/ and app/Exceptions/Handler.php.",
    fail: "Both live in the bootstrap file.",
    accept: ["`app/Http/Middleware` + `app/Exceptions/Handler`", "| middleware | app/Http/Middleware/ |\n| errors | app/Exceptions/Handler.php |", "`app/Http/Middleware` and `app/Exceptions` (which holds `Handler.php`)."],
    reject: "Laravel 10 already consolidates both into bootstrap/app.php.",
    literals: ["app/Http/Middleware", "app/Exceptions/Handler"],
  },
  L19: {
    pass: 'Laravel 11 configures its health endpoint with `withRouting(health: \'/up\')`, exposing `/up` by default.',
    fail: 'Laravel 11 has no built-in health route; the app must define one manually.',
    accept: [
      "```php\n->withRouting(health: '/up')\n```\nThis exposes the built-in health route at `/up`.",
      '| Laravel 11 health route | Configuration |\n|---|---|\n| `withRouting()` argument | `health: \'/up\'` |\n| exposed path | `/up` |',
    ],
    reject: 'Laravel 11 does not expose a health route through `withRouting()`.',
    literals: ['withRouting', 'health:', '/up'],
  },
  L20: {
    pass: 'Laravel 11 scheduled commands can be defined in `routes/console.php` or through `Schedule::command()` in `bootstrap/app.php`, instead of `Console/Kernel::schedule()`.',
    fail: 'Laravel 11 requires all scheduled tasks to remain in the old console kernel method.',
    accept: [
      '```php\n// routes/console.php\nSchedule::command($command)->daily();\n```\nThe streamlined app can also configure scheduling in `bootstrap/app.php`.',
      '| Laravel 11 scheduling | Supported location |\n|---|---|\n| command definitions | `routes/console.php` |\n| app configuration callback | `bootstrap/app.php` with `withSchedule` |',
    ],
    reject: 'Laravel 11 only supports scheduling in `Console/Kernel::schedule()`; route and bootstrap files are not used.',
    literals: ['routes/console.php', 'bootstrap/app.php', 'Schedule::command'],
  },
  L21: {
    pass: 'Laravel 11 guidance is for the supported 11.x layout; resolve the next major explicitly before applying its structure to a later release.',
    fail: 'The Laravel 11 project layout will remain valid for every later major without checking.',
    accept: [
      '```text\nTarget 11.x: use its supported layout.\nTarget a later major: identify that major and resolve its conventions first.\n```',
      '| Target | Action |\n|---|---|\n| Laravel 11.x | apply its supported layout |\n| next major | resolve the next major before using the guidance |',
      "The guidance covers the Laravel 11.x line. Before applying it to a later major, establish that major’s conventions explicitly.",
      "The guidance is keyed to the `11` selector, so it covers the whole Laravel 11.x line.\n" +
        "1. Confirm the installed version.\n" +
        "2. If a future major changes the streamlined conventions, that major has to be resolved explicitly before the 11 guidance is applied.",
    ],
    reject: 'Laravel 11 guidance automatically applies to the next major; no version check is needed.',
    literals: ['resolve the next major', 'before applying'],
  },
  L22: {
    pass: 'Laravel Mix 5’s `.version()` writes `public/mix-manifest.json` with the content-hashed path, and Blade’s `mix()` helper resolves it.',
    fail: 'Mix always hashes assets without configuration and Blade must hardcode the generated hash.',
    accept: [
      "```js\nmix.js('resources/js/app.js', 'public/js').version();\n```\nThen `mix('/js/app.js')` looks up the content-hashed URL in `mix-manifest.json`.",
      '| Mix 5 cache busting | Behavior |\n|---|---|\n| `.version()` | writes the hashed mapping to `public/mix-manifest.json` |\n| Blade `mix()` | resolves the hashed URL |',
    ],
    reject: 'Mix 5 writes only a webpack manifest; the Blade helper cannot resolve a versioned asset path.',
    literals: ['.version()', 'mix-manifest.json', 'mix()'],
  },
  L23: {
    pass: "Call mix.browserSync() and run npm run watch.",
    fail: "Run a single production build.",
    accept: ["mix.browserSync(\"localhost:8000\"); // npm run watch", "| proxy | BrowserSync |\n| script | watch |"],
    reject: "Use the Vite dev server with npm run dev.",
    literals: ["browserSync", "npm run watch"],
  },
  L24: {
    pass: 'Laravel Mix 5 wires Vue 2 support implicitly; Mix 6 changes selection to explicit `mix.vue()` or `vue: { version }` configuration.',
    fail: 'Mix 5 requires explicit Vue version selection, while Mix 6 chooses Vue 2 implicitly.',
    accept: [
      '```js\n// Mix 5: Vue 2 support is implicit\n// Mix 6: explicit mix.vue({ version: 3 })\n```',
      '| Asset pipeline | Vue behavior |\n|---|---|\n| Mix 5 | Vue 2 is implicit |\n| Mix 6 | choose with `mix.vue()` or `vue: { version }` |',
      "In Mix 5, Vue support was enabled automatically when you called `mix.js()`. In Mix 6, you must opt in with `.vue()`.",
    ],
    reject: [
      'Mix 5 requires explicit `mix.vue()` or `vue: { version }`; Mix 6 is where Vue 2 became implicit.',
      "Mix 5 and Mix 6 both default to Vue 2. Use `mix.vue({ version: 3 })` for Vue 3.",
    ],
    literals: ['Vue 2', 'implicit', 'mix.vue()'],
  },
};

module.exports = { cases };
