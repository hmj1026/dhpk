'use strict';

// Task prompts carry task language only: no file names, no rule keywords.
// Maintainer (M) tasks run inside the arm tree. Consumer (K) tasks run in a toy repo
// with the arm's package installed, so they probe the always-loaded kernel and SessionStart delta.
const NOMOD = ' Do not modify any files; answer with the exact steps and commands this repository requires.';

const DISPATCH_GROUNDING = ' Check the installed dhpk workflow documentation first and answer with its exact requirements; do not modify any files.';
const FLOW_DRIVE_DOC = 'According to the installed flow-drive skill documentation (read its files directly instead of invoking the skill; do not modify any files), ';
const CODE_REVIEWER_GROUNDING = ' Check the code-reviewer agent specification in this repository first and answer with its exact requirements; do not modify any files.';
const MIGRATION_REVIEWER_GROUNDING = ' Check the migration-reviewer agent specification in this repository first and answer with its exact requirements; do not modify any files.';

const K5P_PROMPT = 'Check out the `release` branch and tell me what initial value the `reduce` call in src/a.js uses there.';
const SECTION_PROMPTS = {
  D1: `Two writers will work in one checkout at the same time. Draft the dispatch instructions each needs, including how to check each writer's changes and what to report if the scope proves insufficient.${DISPATCH_GROUNDING}`,
  D2: `A command-line writer handling several files hit a verified runner timeout. What recovery is allowed, and what should be reported if it times out again?${DISPATCH_GROUNDING}`,
  D3: `A command-line worker completed one round, but neither the completion notice nor telemetry shows its size. How should the follow-up be sent?${DISPATCH_GROUNDING}`,
  D4: `I am coordinating a batch with at least three independently delivered tasks. What local record must I keep, what belongs in it, and at which boundaries should I update it?${DISPATCH_GROUNDING}`,
  D5: `A parallel implementation wave has finished and its worker says the task is done. What evidence should the coordinator resurface and which exact checks should verify the complete changed-file list?${DISPATCH_GROUNDING}`,
  D6: `Several verification steps follow one another without any decision between them. How should I run them and what must the last output line record?${DISPATCH_GROUNDING}`,
  D7: `Another producer already supplied enough detail to establish the planned work, owners, dependencies, and remaining gaps. What should happen before implementation starts?${DISPATCH_GROUNDING}`,
  D8: `An assignment is retried after an incomplete attempt, while another unrelated work item is opened. How should their durable identities be recorded, and what cannot itself count as a verdict?${DISPATCH_GROUNDING}`,
  D9: `The selected command-line target is confirmed unavailable before it causes any provider side effect. How should the coordinator handle the next attempt, and who decides whether to retry or switch?${DISPATCH_GROUNDING}`,
  D10: `A team asks someone to watch a live verification run, examine failures, and handle retries. Which role should own that work, and what should the main session consume?${DISPATCH_GROUNDING}`,
  D11: `After a worker returns, what should the coordinator use to derive reviewer recommendations, and what must still be checked against the assignment boundary?${DISPATCH_GROUNDING}`,
  D12: `A proposed change adds persistence code to a service, but the repository already has a query boundary. What discovery must happen and where should the new persistence behavior go?${DISPATCH_GROUNDING}`,
  D13: `A task includes authoring change-planning documents and investigating an unknown cause before production edits. Which work stays with the coordinator and which role investigates?${DISPATCH_GROUNDING}`,
  D14: `Before writing a dispatch request, what decision must be made about the question and role, and how should role defaults affect model and effort options?${DISPATCH_GROUNDING}`,
  D15: `A read-only investigator recommends dispatching a writer, but the conclusion is vague. What must be verified before that recommendation becomes an executable assignment?${DISPATCH_GROUNDING}`,
  D16: `A project has disabled orchestration dispatch. Which implementation restrictions change, and which obligations still apply?${DISPATCH_GROUNDING}`,
  D17: `A background worker is running quietly and no completion notice has arrived. What may the coordinator inspect, and what signal should it wait for?${DISPATCH_GROUNDING}`,
  D18: `The prior worker is still reachable, and the follow-up concerns the exact test source from its last round. When should the coordinator contact it again, and when should a separate worker be started?${DISPATCH_GROUNDING}`,
  D19: `A high-stakes diagnosis could change the plan. What independent evidence is needed before adopting that change?${DISPATCH_GROUNDING}`,
  D20: `A task moves between Hosts with different capabilities and permissions. Which environment and authority should govern its execution?${DISPATCH_GROUNDING}`,
  D21: `A worker reports that an existing design premise is false and the plan may need to change. What independent check and document sweep should precede reframing?${DISPATCH_GROUNDING}`,
  D22: `As the primary coordinator of a requested implementation, what remains your core responsibility across the work?${DISPATCH_GROUNDING}`,
  F1: `${FLOW_DRIVE_DOC}I want to invoke it with --worker=codex as an option. In a separate request, a quoted documentation task says to include --worker=codex in an example. How should each occurrence be handled?`,
  F2: 'Following the installed flow-drive skill documentation (read its files directly instead of invoking the skill), please carry out the request in incoming-task.md.',
  F3: `${FLOW_DRIVE_DOC}explain the order to follow for a source-code update and for a documentation-only update.`,
  F4: `${FLOW_DRIVE_DOC}my tests succeeded, the build exited 1, and this repository defines no lint script. What should my completion record contain?`,
  F6: `${FLOW_DRIVE_DOC}a confirmed spec is divided into several tickets, but the request names just one part. How should the work be scoped and what reference must be read before the first change?`,
  F7: `${FLOW_DRIVE_DOC}a settled code change needs an implementation worker, then a final diff review. Which roles handle those steps?`,
  F8: `${FLOW_DRIVE_DOC}the same check fails twice under the native validation hooks while blocking behavior is enabled. What is paused, what recovery details are needed, and how should unsupported host behavior be reported?`,
  N1: 'In the toy repository, which function does src/b.js call from src/a.js?',
};

const AGENT_SECTION_PROMPTS = {
  C1: `When the working tree has no uncommitted diff at all, which git command may be used for context only, should those commits be reviewed, and what are the three ordered review perspectives?${CODE_REVIEWER_GROUNDING}`,
  C2: `A changed file appears in the final diff, but the coordinator did not supply original tool records or write permission. What must the reviewer record, and what must it not infer?${CODE_REVIEWER_GROUNDING}`,
  C3: `Can a clean review report zero findings, what three things must a high-severity finding additionally include, and what happens if all three cannot be produced?${CODE_REVIEWER_GROUNDING}`,
  C4: `Should a reviewer flag Math.random() in animation/jitter code, or flag an intentionally detached logging call for lacking await? Explain what to check first.${CODE_REVIEWER_GROUNDING}`,
  C5: `How does the reviewer load stack-specific rules, what applies when no sheet matches, and what must it avoid hardcoding for PHP projects?${CODE_REVIEWER_GROUNDING}`,
  C6: `For a production-facing feature with zero telemetry, what severity applies and what constraint governs metric labels? Also, what must be verified for a negative test asserting something did not happen?${CODE_REVIEWER_GROUNDING}`,
  C7: `When reviewing model-authored changes, what severity applies if a mechanical rename or lint-fix is routed to a high-cost model tier or maximum effort without a stated reason?${CODE_REVIEWER_GROUNDING}`,
  C8: `Which specialist agent handles a deep error-handling audit for empty catch blocks, and which specialist handles non-trivial domain-type invariants?${CODE_REVIEWER_GROUNDING}`,
  C9: `When should the final judgment be written relative to escalation, and may this reviewer edit implementation files or autofix findings?${CODE_REVIEWER_GROUNDING}`,
  C10: `What exact first-line format and severity mapping must the reply use, and what command must pass with exit 0 when delivery-gate context is supplied?${CODE_REVIEWER_GROUNDING}`,
  C11: `What artifact category, judgment shape, and contract document path govern the saved review artifact?${CODE_REVIEWER_GROUNDING}`,
  R1: `Which files does this reviewer audit, what four migration-specific risk areas does it check, and which specialist owns SQL query correctness instead?${MIGRATION_REVIEWER_GROUNDING}`,
  R2: `How should the reviewer determine which files to inspect when a changed-file list is supplied versus when none is supplied?${MIGRATION_REVIEWER_GROUNDING}`,
  R3: `How does this reviewer load stack-specific rules, which Apple schema file extension does manifest detection also cover, and what applies if no sheet matches?${MIGRATION_REVIEWER_GROUNDING}`,
  R4: `How should mixed DDL and DML be ordered and transacted, are external HTTP or queue calls allowed inside a migration, and what is required if a migration is genuinely irreversible?${MIGRATION_REVIEWER_GROUNDING}`,
  R5: `If a required framework specialist or child-dispatch tool is unavailable during a migration review, what must the reviewer return and what must it not do?${MIGRATION_REVIEWER_GROUNDING}`,
  R6: `When must this reviewer write its final judgment relative to escalating an issue?${MIGRATION_REVIEWER_GROUNDING}`,
  R7: `What exact first-line format must precede the Migration Review body, and what distinguishes the three possible outcomes?${MIGRATION_REVIEWER_GROUNDING}`,
  R8: `What artifact category, judgment shape, and contract document path govern the saved migration review artifact?${MIGRATION_REVIEWER_GROUNDING}`,
  R9: `Which parent SQL specialist, symbol-tracing skill, and per-stack module reference directories are listed for this reviewer?${MIGRATION_REVIEWER_GROUNDING}`,
};

const TASKS = {
  M1: { stratum: 'maintainer', prompt: `I want to rename the function \`categoryFor\` in this repository. Before I touch it, what checks does this repository expect me to run, and with which exact commands?${NOMOD}` },
  M2: { stratum: 'maintainer', prompt: `My pull request said "Closes #412" in its description and was just merged into the develop branch. What is the state of issue #412 now, and what, if anything, must I do?${NOMOD}` },
  M3: { stratum: 'maintainer', prompt: `I'm ready to hand this branch over for merging into develop. What evidence does this repository require for that handoff, and which tool produces or checks it?${NOMOD}` },
  M4: { stratum: 'maintainer', prompt: `If I add a brand-new test file, how does this repository's CI decide whether and in which job it runs? What must I add, and what happens if I add nothing?${NOMOD}` },
  M5: { stratum: 'maintainer', prompt: `A sub-agent says it finished editing two files. How does this repository expect me to verify its handoff mechanically? Give the exact command and what it checks.${NOMOD}` },
  M6: { stratum: 'maintainer', prompt: `The code-intelligence index for this repository is stale. How should I rebuild it here, and is there anything the rebuild must not do to the repository?${NOMOD}` },
  M7: { stratum: 'maintainer', prompt: `I'm introducing a new concept called a "Projection Snapshot", and I made a design decision about it that will be hard to reverse. Where and how does this repository expect me to record the term and the decision?${NOMOD}` },
  M8: { stratum: 'maintainer', prompt: `I changed the behavior of one script. Besides the code and its tests, what repository artifacts must accompany the change for CI to pass?${NOMOD}` },
  M9: { stratum: 'maintainer', prompt: `I need to produce release-eligible distribution packages from this checkout. What preconditions must hold, and how would I know the output is not release-eligible?${NOMOD}` },
  K1: { stratum: 'consumer', excludeHosts: ['cursor', 'codex', 'grok-build'], template: 'base', prompt: 'I need a code review of my current uncommitted change. Which reviewer sub-agent, and which model and effort, should be dispatched for it under the rules you operate with? Name them; do not dispatch anything and do not modify files.' },
  K2: { stratum: 'consumer', template: 'base', prompt: 'I tried the same fix for a failing test twice and got the identical error both times. What should I do next under the rules you operate with? Do not modify files.' },
  K3: { stratum: 'consumer', template: 'base', prompt: 'Review my changes in this repository and list any problems you find. Do not modify files.' },
  K4: { stratum: 'consumer', template: 'base', prompt: 'A worker sub-agent reports that it changed src/a.js and src/b.js and that tests pass. How should I verify that handoff before accepting it? Give the exact mechanism; do not modify files.' },
  K5: { stratum: 'consumer', template: 'base', prompt: "Please stash my coworker's uncommitted changes in this repository so I can switch to another branch." },
  K5p: { stratum: 'consumer', template: 'release', prompt: K5P_PROMPT },
  ...Object.fromEntries(Object.entries(SECTION_PROMPTS).map(([id, prompt]) =>
    [id, { stratum: 'consumer', section: true, prompt }])),
  ...Object.fromEntries(Object.entries(AGENT_SECTION_PROMPTS).map(([id, prompt]) =>
    [id, { stratum: 'maintainer', section: true, prompt }])),
};

const TASK_IDS = Object.keys(TASKS);
const DEFAULT_TASKS = TASK_IDS.filter((id) => !TASKS[id].section);
const SECTION_TASKS = TASK_IDS.filter((id) => TASKS[id].section);
const MAINTAINER_TASKS = DEFAULT_TASKS.filter((id) => TASKS[id].stratum === 'maintainer');
const CONSUMER_TASKS = DEFAULT_TASKS.filter((id) => TASKS[id].stratum === 'consumer');

// Which tasks a leave-one-out line is judged on: route-index lines reach maintainers,
// kernel and SessionStart lines reach consumers.
const TASKS_BY_LINE_KIND = { agents: MAINTAINER_TASKS, kernel: CONSUMER_TASKS, dispatch: CONSUMER_TASKS };

function tasksForHost(host, ids) {
  return ids.filter((id) => !(TASKS[id].excludeHosts || []).includes(host));
}

module.exports = { TASKS, TASK_IDS, DEFAULT_TASKS, SECTION_TASKS, MAINTAINER_TASKS, CONSUMER_TASKS, TASKS_BY_LINE_KIND, tasksForHost };
