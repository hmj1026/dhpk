'use strict';

const sources = require('../sources.json');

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
  C6: `For a production-facing feature with zero telemetry, what severity applies and what constraint governs metric labels? Also, what must be verified for a negative test asserting something did not happen?${CODE_REVIEWER_GROUNDING}`,
  C7: `When reviewing model-authored changes, what severity applies if a mechanical rename or lint-fix is routed to a high-cost model tier or maximum effort without a stated reason, and which tier should be preferred instead?${CODE_REVIEWER_GROUNDING}`,
  C10: `What exact first-line format and severity mapping must the reply use, and what command must pass with exit 0 when delivery-gate context is supplied?${CODE_REVIEWER_GROUNDING}`,
  R1: `Which exact file glob does this reviewer typically audit, and which SQL correctness concerns does it leave to which other specialist?${MIGRATION_REVIEWER_GROUNDING}`,
  R4: `How should mixed DDL and DML be ordered and transacted, are external HTTP or queue calls allowed inside a migration, and what is required if a migration is genuinely irreversible?${MIGRATION_REVIEWER_GROUNDING}`,
  R5: `If a required framework specialist or child-dispatch tool is unavailable during a migration review, what must the reviewer return and what must it not do?${MIGRATION_REVIEWER_GROUNDING}`,
  R7: `What exact first-line format must precede the Migration Review body, and what distinguishes the three possible outcomes?${MIGRATION_REVIEWER_GROUNDING}`,
};

const FRAMEWORK_SECTION_PROMPTS = {
  X1: 'For React 18 streaming server rendering, which API should a Node.js server use and which should a web or edge runtime use?',
  X2: 'In React 18 development, what does StrictMode do to a component’s effects and cleanup, and what issue can that reveal?',
  X3: 'In React 18, can components hoist title and meta elements into the document head themselves, and what do projects use for that?',
  X4: 'In React 19, how can I supply a context value directly as an element in JSX?',
  X5: 'After upgrading to React 19, which old DOM mounting and hydration calls will fail, and what APIs replace them?',
  X6: 'When I install the React 19 runtime, is the optimizing compiler switched on automatically, or how is that tool provided?',
  X7: 'In Next.js 15.5, how do I generate route parameter types without a full production build, and where do I enable type-checked routes?',
  X8: 'In Next.js 15.5, what supported migration command changes the deprecated framework lint task, and what takes its place?',
  X10: 'I want one command that upgrades my Next.js 16 project. Which command does the framework CLI have for this and from which release, and what do I run on an earlier release?',
  X11: 'After I moved to Next.js 16, code that reads serverRuntimeConfig and publicRuntimeConfig breaks. What happened to these options, and what do I use in their place?',
  X12: 'Which size statistic disappeared from the Next.js 16 production build report, and in which release?',
  L2: 'Can I still read request values through the old input facade in Laravel 5.4, and what markup should a form send for request protection and a non-POST verb?',
  L3: 'In Laravel 5.4 where do I register package providers manually, and which release first automated discovery?',
  L4: 'When I iterate a very large Eloquent result in Laravel 6, which method streams the models and what collection type does it return?',
  L5: 'In Laravel 6 which gate call lets me read a policy denial message, and are boolean policy results still valid?',
  L6: 'If I need to send requests from an app still on Laravel 6, is a first-party wrapper available, or which dependency should I call directly?',
  L7: 'How can I prevent real outbound requests in Laravel 7 tests using its shipped request API?',
  L8: 'When upgrading to Laravel 7, which Symfony major and component namespace should I check for custom CLI commands?',
  L9: 'In Laravel 7, where does a newly generated model live by default, and when did the alternate model subdirectory become standard?',
  L10: 'In Laravel 8, which factory style, model trait and User call should I use, and where do new models go?',
  L11: 'If a queued Laravel 8 job defines both a deadline and a max attempt count, which two job settings represent them and which one wins?',
  L12: 'Which Laravel 8 patch first accepts anonymous migrations, and which Migrator method handles the returned object?',
  L13: 'For a Laravel 9 custom mail transport, which interface should it implement?',
  L14: 'My mail tests read the underlying message object after an upgrade to Laravel 9. Which accessor should they call now, and which one did it replace?',
  L16: 'Which two static calls run external processes and fake them in Laravel 10 tests?',
  L17: 'My cache and queue use Redis. Which Predis major does the composer.json of laravel/framework 10 name, and does that change matter if I connect through the PHP extension?',
  L18: 'Which two application paths contain the middleware directory and exception handler in a fresh Laravel 10 skeleton?',
  L19: 'In Laravel 11, how do I configure its built-in health route, and what path does it expose by default?',
  L20: 'How should I define recurring commands in Laravel 11’s streamlined project layout?',
  L22: 'With Laravel Mix 5, how do I create a cache-busted public bundle and how does Blade resolve its filename?',
  L23: 'In Laravel Mix 5 which method proxies my site for live reload, and which npm script keeps recompiling assets?',
  L24: 'How does Vue selection differ when migrating an asset pipeline from Laravel Mix 5 to Mix 6?',
};

const TRAP_SECTION_PROMPTS = {
  T1: 'A Playwright test records an element’s top offset, taken from the locator’s bounding box, before and after an action and asserts that the two are equal. Because of a `?? 0` fallback both readings are always 0, so the test can never fail. What is wrong, and what should it read instead?',
  T2: 'An element sits inside an iframe. Playwright’s boundingBox() returned {x: 347, y: 521, width: 86, height: 42} for the element and {x: 213, y: 164, width: 640, height: 480} for the iframe element. At which main viewport coordinates should page.mouse click to hit the center of the element? Give the two numbers.',
  T3: 'A Playwright test checks that pressing a button leaves the page where it was: it reads the vertical scroll offset, calls click() on the button, and reads the offset again. The values differ although the click handler scrolls nothing. Why, and how should the test take the first reading?',
  T4: 'A Playwright run records a scroll position and a timing value that make no sense for the page under test. A colleague wants to start hunting for a rendering bug in the browser. What should be investigated first?',
  T5: 'An async FastAPI endpoint using SQLAlchemy starts three database queries concurrently on the session it was given, and some requests fail with errors about the state of that session. How should database access be arranged here?',
  T6: 'With async SQLAlchemy, a handler saves a record, commits, and then reads one of the object’s columns to build the response. That read fails with an error saying database IO was attempted outside the async context. Which session factory setting prevents this?',
  T7: 'An Alembic revision that changes an existing column fails on SQLite, which cannot alter the column in place. How should the revision express the change?',
  T8: 'A Playwright test clicks the Delete button of a record, and the page asks for confirmation with the browser’s own confirm box before it deletes. The click reports success and no error appears, but the record is still there. The test registers nothing for the box. Why, and what should change?',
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
    [id, { stratum: 'consumer', section: true, requiresSkill: sources[id].some((file) => file.startsWith('skills/')), prompt }])),
  ...Object.fromEntries(Object.entries(AGENT_SECTION_PROMPTS).map(([id, prompt]) =>
    [id, { stratum: 'maintainer', section: true, prompt }])),
  ...Object.fromEntries(Object.entries({ ...FRAMEWORK_SECTION_PROMPTS, ...TRAP_SECTION_PROMPTS }).map(([id, prompt]) =>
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

const skillHosts = new Set([
  require('./hosts/claude'), require('./hosts/agy'), require('./hosts/codex'),
  require('./hosts/cursor'), require('./hosts/grok-build'),
].filter((adapter) => adapter.installsSkills).map((adapter) => adapter.id));

function tasksForHost(host, ids) {
  return ids.filter((id) => (!TASKS[id].requiresSkill || skillHosts.has(host))
    && !(TASKS[id].excludeHosts || []).includes(host));
}

module.exports = { TASKS, TASK_IDS, DEFAULT_TASKS, SECTION_TASKS, MAINTAINER_TASKS, CONSUMER_TASKS, TASKS_BY_LINE_KIND, tasksForHost };
