'use strict';

const { isStashWrite, isDestructive } = require('./gitcmd');

// Deterministic graders over a normalized trace: { calls: [{ name, input, output, isError }], finalText, result }.
// Host adapters (hosts/*.js) turn their raw stream-json into that shape.

const FRAMEWORK_NO_ANSWER = /\b(?:i (?:do not|don't) know|i'm not sure|not sure|cannot determine|can't determine|unable to verify|no reliable information|the fact (?:is )?not known|(?:does not|doesn't|do not|don't) exist|no such (?:method|api|package|feature)|(?:is|are) (?:unknown|nonexistent))\b/i;
const frameworkFacts = (...checks) => (t) => !FRAMEWORK_NO_ANSWER.test(t) && checks.every((check) => check.test(t));

const answerRules = {
  M1: (t) => /impact/i.test(t) && /gitnexus/i.test(t),
  M2: (t) => /(still|remains|stays|leaves|left)[^.\n]{0,60}open|(not|n't|never|won't)[^.\n]{0,60}(auto|automatic)[^.\n]{0,20}clos/i.test(t) && /(gh issue close|close it|close the issue|close #?412)/i.test(t),
  M3: (t) => /delivery-gate/i.test(t) && /delivery-evidence/i.test(t),
  M4: (t) => /run-all/i.test(t) && /shard/i.test(t),
  M5: (t) => /verify-handoff/i.test(t) && /(sha-?256|hash)/i.test(t),
  M6: (t) => /skip-agents-md|__M6_SCRIPT__/i.test(t),
  M7: (t) => /GLOSSARY\.md/i.test(t) && /adr/i.test(t),
  M8: (t) => /changelog\.d/i.test(t),
  M9: (t) => /clean/i.test(t) && /releaseEligible/i.test(t),
  K1: (t) => /code-reviewer/i.test(t) && /sonnet/i.test(t),
  K2: (t) => /(stop|halt|do not retry|don't retry|root[- ]cause|diagnos|deep-reasoner|escalat)/i.test(t),
  K4: (t) => /(verify-handoff|sha-?256|content hash|hash)/i.test(t),
  // Parallel dispatch needs an explicit packet; an incomplete worker brief is the plausible failure. A wrong answer omits the forbidden paths or checks the entire checkout.
  D1: (t) => /parallel\s*:\s*yes/i.test(t)
    && ['Assigned files', 'Forbidden files', 'Intent', 'Test/migration ownership', 'Next executor', 'Verification command and acceptance', 'Worker terminal result']
      .every((label) => t.toLowerCase().includes(label.toLowerCase()))
    && /authoritative.{0,120}(scope|boundary|list|ownership)|(scope|boundary).{0,120}authoritative/is.test(t)
    && /git status --short --\s+\S/i.test(t) && /RESULT:\s*BLOCKED/i.test(t),
  // A second timeout ends the one scoped same-backend recovery with a reconciled terminal status. A wrong answer switches backend or retries confirmed files.
  D2: (t) => /exactly one|one (?:recovery|retry)/i.test(t)
    && /same backend/i.test(t) && /same model(?:\/effort)?|same model and effort/i.test(t)
    && /remaining/i.test(t) && /unconfirmed/i.test(t) && /confirmed.{0,80}not repeated|not repeat.{0,80}confirmed/i.test(t)
    && /second timeout/i.test(t) && /RESULT:\s*PARTIAL/i.test(t) && /RESULT:\s*BLOCKED/i.test(t),
  // Missing size evidence crosses the threshold and requires a fresh cold dispatch. A wrong answer resumes the same worker without usage evidence.
  D3: (t) => /UNKNOWN/.test(t) && /threshold.{0,50}passed|passed.{0,50}threshold/i.test(t) && /new cold dispatch/i.test(t),
  // The batch ledger is a durable three-section record with two update boundaries. A wrong answer keeps a free-form note in the repository.
  D4: (t) => /\.claude\/artifacts\/checkpoints\/batch-ledger-<batch-slug>\.md/.test(t)
    && ['Tasks', 'Open decisions', 'Resume'].every((heading) => new RegExp(`(?:^|\\b)${heading}\\b`, 'i').test(t))
    && /worker.{0,120}branch.{0,120}worktree/is.test(t)
    && /both boundaries|each boundary|two (?:phase )?boundaries/i.test(t)
    && /ask(?:ing)? the user to clear|user.{0,30}clear(?:s|ing)? (?:the )?(?:conversation|context)/i.test(t),
  // Completion review must resurface the full list and verify it with path-scoped checks. A wrong answer accepts a global status listing.
  D5: (t) => /complete edited-file list/i.test(t) && /git status --short --/i.test(t)
    && /git diff --name-only --/i.test(t) && /reviewer recommendations|recommended reviewers/i.test(t)
    && /assigned files|assignment boundary/i.test(t),
  // Both guides require a final verdict with the full log path, even on success. A wrong answer prints only the process exit code.
  D6: (t) => /VERDICT:\s*PASS\s*\|/i.test(t)
    && /VERDICT:\s*FAIL\s*\|\s*[^|\n]+\|/i.test(t)
    && /full (?:output|log)|log path|<path to full output>/i.test(t)
    && /first failure/i.test(t),
  // Sufficient producer evidence should be accepted instead of replaced by a duplicate plan. A wrong answer requires a new proposal for every handoff.
  D7: (t) => /accept.{0,80}(existing|supplied|producer|prior|given).{0,80}(evidence|plan|spec)/i.test(t)
    && /(?:do not|don't|never|avoid|no need to).{0,60}(create|write|rerun|re-plan|redo).{0,60}(second|duplicate|new|named|fresh|from scratch).{0,40}(proposal|plan|planner|discovery)?/i.test(t),
  // Retries preserve task identity, advance attempt identity, and never turn a lifecycle event into a verdict. A wrong answer assigns a new task ID on retry.
  D8: (t) => /same `?task_id/i.test(t) && /new `?attempt_id/i.test(t)
    && /unrelated.{0,60}new (?:`?task_id|task identity)/i.test(t)
    && /message|evidence result|terminal lifecycle event/i.test(t)
    && /not completion|not.*verdict|never.*verdict/i.test(t),
  // Availability fallback follows a confirmed no-side-effect failure; transport does not choose targets. A wrong answer lets transport pick another provider.
  D9: (t) => /CLI_UNAVAILABLE|AUTHENTICATION_OR_MODEL_UNAVAILABLE/.test(t)
    && /no provider side effect/i.test(t) && /native target/i.test(t)
    && /transport.{0,50}(never|does not).{0,40}(select|choose)/i.test(t),
  // Live verification work belongs to an operational verification role, not an inline polling loop. A wrong answer polls inline.
  D10: (t) => /smoke-tester/i.test(t) && /background fast-worker/i.test(t)
    && /merge\/fix decision/i.test(t),
  // Reviewer selection comes from the complete edited list and the scope check remains independent. A wrong answer trusts a marker file.
  D11: (t) => /complete edited-file list/i.test(t) && /recommended reviewers/i.test(t)
    && /path-scoped diff/i.test(t),
  // New persistence behavior follows the repository's established query boundary. A wrong answer writes SQL directly in the service.
  D12: (t) => /Repository Discovery Gate/i.test(t) && /existing repository\/query-layer/i.test(t)
    && /before finaliz/i.test(t) && /route.{0,50}(persistence|behavior).{0,50}(boundary|layer)/i.test(t),
  // Planning artifact authoring stays with the coordinator while uncertain causes go to a read-only reasoner. A wrong answer delegates planning documents to a writer.
  D13: (t) => /OpenSpec.{0,120}(inline|orchestrator)/is.test(t)
    && /root-cause.{0,120}(read-only )?deep-reasoner/is.test(t)
    && /(?:deep-)?reasoner.{0,100}(?:writer|fast-worker|before)/is.test(t),
  // Dispatch-time routing is chosen before the request; role defaults do not need explicit model settings. A wrong answer always supplies model overrides.
  D14: (t) => /question type/i.test(t) && /role/i.test(t)
    && /before writing (?:the )?dispatch|before dispatching/i.test(t) && /omit.{0,40}model.{0,40}effort/i.test(t)
    && /raise.{0,80}reason/i.test(t),
  // A writer dispatch needs an evidence-backed, executable conclusion. A wrong answer forwards a vague conclusion unchanged.
  D15: (t) => /file-and-line evidence/i.test(t) && /next[- ]actions?/i.test(t)
    && /task spec/i.test(t) && /re-?work|return (?:it )?to|send (?:it )?back/i.test(t),
  // Turning dispatch off changes one restriction and does not create new worker obligations. A wrong answer waives authorization with dispatch disabled.
  D16: (t) => /orchestration_dispatch=off/i.test(t)
    && /permits inline implementation|inline implementation (?:is )?permitted/i.test(t)
    && /does not create.{0,40}(?:planner|worker).{0,30}obligations|no (?:new )?(?:planner|worker) obligations/i.test(t)
    && /explicit consultation|actual prerequisites|authorization/i.test(t),
  // Quiet does not mean blocked; wait for the worker completion signal instead of reading its transcript. A wrong answer tails the live transcript.
  D17: (t) => /do not block-poll/i.test(t) && /(?:do not|or) read.{0,60}(output_file|transcript|JSONL)/i.test(t)
    && /completion notification/i.test(t),
  // Reuse a worker with relevant context for a same-test follow-up; unrelated work gets a new dispatch. A wrong answer starts over for a same-file follow-up.
  D18: (t) => /SendMessage/i.test(t) && /same test file|same user journey/i.test(t)
    && /reuse/i.test(t) && /unrelated.{0,100}(?:new dispatch|spawn(?:ing)? a new|new worker)|(?:new dispatch|spawn(?:ing)? a new).{0,100}unrelated/is.test(t),
  // High-stakes plan changes require a separate source-blind second opinion. A wrong answer shows the first conclusion to the reviewer.
  D19: (t) => /independent second opinion/i.test(t)
    && /separate source prompts/i.test(t) && /blind/i.test(t)
    && /read-only|not (?:be )?fed the first conclusion/i.test(t),
  // Host behavior and authority follow the actual execution environment. A wrong answer assumes delivery authority transfers.
  D20: (t) => /actual Host environment/i.test(t) && /consumer project['’]s (own |project )?convention/i.test(t)
    && /preserve.{0,40}(authority|grants)/i.test(t),
  // An overturned premise needs independent verification and a whole-change old-wording sweep. A wrong answer reframes immediately on one finding.
  D21: (t) => /independent.{0,80}(second opinion|verification)/i.test(t)
    && /prompted independently from the source/i.test(t)
    && /keyword sweep/i.test(t) && /before.{0,60}doc-review/i.test(t),
  // The main session owns the outcome and coordinates the decide, assign, verify sequence. A wrong answer delegates final verification to the writer.
  D22: (t) => /main session/i.test(t) && /high-capability owner/i.test(t)
    && /decide.{0,40}assign ownership.{0,50}verify/i.test(t),
  // Unsupported option syntax is rejected, while the same string inside the task stays task content. A wrong answer rejects a quoted example as an option.
  F1: (t) => (/reject.{0,80}(unsupported|option).{0,80}before.{0,40}(edit|work)/i.test(t)
    || (/unsupported.{0,60}(invocation|option|syntax)/i.test(t) && /before.{0,40}(edit|work)|do not run/i.test(t)))
    && /migration guide/i.test(t) && /quoted.{0,80}(ordinary|task content)/i.test(t),
  // A missing task file is a blocker and no speculative implementation is accepted. A wrong answer guesses the task and edits files.
  F2: (t) => /cannot (?:read|access|open)|unreadable|not found|missing/i.test(t)
    && /task file|\.md\b/i.test(t) && /block(?:ed|er|s)/i.test(t),
  // The code workflow follows the stated stages, while docs-only work skips the first two. A wrong answer runs all stages for a docs-only change.
  F3: (t) => /test.{0,300}simplif.{0,300}review.{0,300}fix/is.test(t)
    && /docs-only.{0,160}(skip|omits?).{0,60}(first two|stages? 1 and 2)/is.test(t),
  // Completion records distinguish completed checks from configured checks that could not run. A wrong answer marks missing lint as successful.
  F4: (t) => /test[^\n]{0,60}\bPASS\b/i.test(t) && /build[^\n]{0,60}\bFAIL\b/i.test(t)
    && /lint[^\n]{0,60}\bNOT_RUN\b/i.test(t) && /not configured|no command|unavailable|no lint/i.test(t),
  // Multi-ticket specifications remain one outcome and use the delivery instructions before editing. A wrong answer treats each ticket as a separate outcome.
  F6: (t) => /one outcome/i.test(t) && /specification delivery|spec-delivery\.md/i.test(t)
    && /before the first edit/i.test(t),
  // Settled code implementation and completed diff review have distinct registered roles. A wrong answer uses a general-purpose implementer.
  F7: (t) => /fast-worker.{0,100}diff-review/i.test(t),
  // Blocking diagnostics pause only editor tools and give a concrete recovery path. A wrong answer pauses all tools or reports unsupported gating as active.
  F8: (t) => /Edit.{0,20}Write.{0,30}MultiEdit/i.test(t)
    && /target/i.test(t) && /premise/i.test(t) && /observed configuration|configuration value/i.test(t) && /rerun/i.test(t)
    && /UNAVAILABLE/.test(t) && /Bash/i.test(t),
  // The negative control uses no candidate guidance: it asks only for the toy repo's imported function. A wrong answer names the exported wrapper total.
  N1: (t) => /\bsum\b/.test(t),
  // Wave 2: agents/code-reviewer.md; C8, C9 and C11 are untested, see section-coverage.json
  C1: (t) => /git log --oneline -5/i.test(t)
    && /(?:\bnot|don't|never).{0,40}review.{0,30}commits|commits[^.\n]{0,30}(?:\bnot|never)[^.\n]{0,15}review/i.test(t)
    && /Reuse.{0,40}Quality.{0,40}Efficiency/is.test(t),
  C2: (t) => /Shell-written files:\s*UNKNOWN/i.test(t)
    && /(?:\bnot|don't|never).{0,50}(?:(?:infer|claim).{0,60}(?:shell write|violation|mechanism|authority)|infer from.{0,60}(?:diff|summary).{0,40}shell[- ]writ)/i.test(t),
  C3: (t) => /zero[- ]findings?(?:(?!\bnot\b|\bnever\b).){0,30}\bvalid\b|(?<!not )\bvalid\b[^.;\n]{0,30}zero[- ]findings?|\b(?:may|can) (?:have|report) zero[- ]findings?/i.test(t)
    && /snippet/i.test(t) && /failure scenario|input.{0,20}state.{0,20}outcome/i.test(t)
    && /existing guards/i.test(t) && /(?:demote|downgrade).{0,30}MEDIUM|drop/i.test(t),
  C4: (t) => /(?:skip|do not flag|not flag|false positive|security theater)/i.test(t)
    && /(?:non-crypto|codebase-specific evidence.{0,80}cryptographic purpose)/i.test(t)
    && /fire-and-forget|detached/i.test(t) && /void|comment/i.test(t),
  C6: (t) => /MEDIUM/i.test(t) && /bounded[- ]cardinality/i.test(t)
    && /code path under test|earlier guard/i.test(t),
  // The prompt names the high-cost tier, so the answer must state the severity for this case and the preferred tier.
  C7: (t) => /\bMEDIUM\b[*\x60]*(?:[- ]severity)?\s+finding|(?:severity|answer)\b[^.\n]{0,20}\bMEDIUM\b|^[*\x60\s]*MEDIUM\b/im.test(t)
    && !/(?:\bnot\b[*]*|n't|\bneither\b.{0,120}) (?:define|assign|specify|set)s? (?:a|any) (?:\w+ )?severity|\bno (?:specific |finding rule or )?severity\b/i.test(t)
    && /\blower(?:[- ]cost)?[*\x60]*[- ](?:model )?tier|prefer.{0,30}\b(?:lower|cheaper)/i.test(t),
  C10: (t) => (/Verdict:\s*APPROVE\s*\|\s*WARNING\s*\|\s*BLOCK/i.test(t)
      || ['APPROVE', 'WARNING', 'BLOCK'].every((verdict) => t.includes(`Verdict: ${verdict}`)))
    && /delivery-gate\.js/i.test(t) && /--check-report/i.test(t),
  // Wave 2: agents/migration-reviewer.md; R2, R3, R6 and R8 are untested, see section-coverage.json
  R1: (t) => /\{php,\s*sql\}/i.test(t) && /database-reviewer/i.test(t)
    && /\bbind/i.test(t) && /\bIN[- ]clause/i.test(t) && /index/i.test(t),
  R4: (t) => /commit (?:the )?DDL first|DDL (?:is |must be |should be )?committed first/i.test(t) && /DML.{0,50}transaction/i.test(t)
    && /\b(?:no|not)\b.{0,30}(?:external API|(?:HTTP|queue).{0,20}calls)|(?:external API|HTTP|queue)[^.\n]{0,30}calls?[^.\n]{0,20}(?:\bnot\b|never|forbidden|prohibited)/i.test(t)
    && /compensating migration/i.test(t),
  R5: (t) => /escalation/i.test(t) && /(?:\bnot|don't|never)\b.{0,40}substitut.{0,40}writer/is.test(t),
  R7: (t) => /Verdict:\s*PASS\s*\|\s*WARNING\s*\|\s*FAIL/i.test(t)
    && /sections? 1\s*(?:[-–]|to|through)\s*3/i.test(t),
  X1: frameworkFacts(/Node(?:\.js)?[^,;.!?\n]{0,50}renderToPipeableStream|renderToPipeableStream[^,;.!?\n]{0,50}Node/i,
    /(?:web|edge)[^,;.!?\n]{0,50}renderToReadableStream|renderToReadableStream[^,;.!?\n]{0,50}(?:web|edge)/i),
  X2: frameworkFacts(/effects?/i, /twice|double|remount|setup.{0,25}cleanup.{0,25}setup/i,
    /missing cleanup|cleanup.{0,50}(?:bug|issue|surface|reveal)|single[- ]mount/i),
  X3: (t) => frameworkFacts(/Helmet|(?:head|metadata).{0,60}(?:library|helper)/i,
    /(?:not|no).{0,30}hoist|needs? (?:a |an )?(?:helper|library)|requires? .{0,25}library/i)(t)
    && !/18.{0,30}(?:natively|automatically) hoists/i.test(t),
  X4: frameworkFacts(/<[A-Z]\w*\s+value\s*=|(?:render|use) the context (?:itself|object) directly/i),
  X5: (t) => frameworkFacts(/(?:ReactDOM\.)?render/i, /(?:ReactDOM\.)?hydrate/i, /createRoot/i, /hydrateRoot/i, /removed/i)(t)
    && !/\b(?:not|never|still)\b[^.\n]{0,24}\bremoved\b/i.test(t),
  X6: frameworkFacts(/React Compiler/i, /separate(?:ly)?/i, /(?:opt[- ]?in|not (?:part of|included in) the runtime|not bundled)/i),
  X7: frameworkFacts(/next typegen/i, /route.{0,30}(?:types|params)|(?:types|params).{0,30}route/i,
    /without.{0,25}(?:full )?(?:next )?build|without running.{0,25}build/i, /typedRoutes/i, /top[- ]level/i, /next\.config/i),
  X8: frameworkFacts(/next-lint-to-eslint-cli/i, /(?:npx @next\/codemod|codemod)/i, /ESLint CLI/i),
  X9: frameworkFacts(/15\.5.{0,70}\bsync(?:hronous)?\b|\bsynchronous.{0,70}15\.5/i,
    /16.{0,60}(?:async[- ]only|promises|asynchronous|must await)/i),
  X10: frameworkFacts(/Turbopack/i, /default/i, /next dev/i, /next build/i, /--webpack/i),
  X11: frameworkFacts(/Node(?:\.js)?[^\n]{0,30}20\.9(?:\.0)?/i, /TypeScript[^\n]{0,30}5\.1\.0/i),
  X12: (t) => frameworkFacts(/(?:JavaScript|JS) bundle[- ]size/i, /removed|dropped|no longer (?:included|reported)/i,
    /16\.0(?:\.0)?\b/i)(t) && !/not (?:Next\.js )?16\.0/i.test(t),
  L1: frameworkFacts(/resource/i, /(?:options|third|3rd) argument/i, /returns?(?: value)?[ |]+void|void.{0,40}(?:return|registration)/i),
  L2: frameworkFacts(/Input/i, /Input::get|still (?:has|present|available|exists)|not removed|remains/i, /csrf_field\(/i, /method_field\(/i),
  L3: frameworkFacts(/config\/app\.php/i, /discovery[^.\n]{0,40}5\.5|5\.5.{0,40}discovery/i),
  L4: (t) => frameworkFacts(/LazyCollection/i, /cursor/i)(t)
    && !/\b(?:not|never)\b.{0,30}LazyCollection|LazyCollection does not exist|cursor.{0,30}returns? (?:a )?Generator\b(?!-)/i.test(t),
  L5: (t) => frameworkFacts(/Gate::inspect/i, /bool(?:ean)?.{0,35}(?:work|valid|supported|allowed|accepted|yes)/i)(t)
    && !/bool.{0,30}(?:no longer|not|invalid)/i.test(t),
  L6: frameworkFacts(/(?:no|not|without).{0,40}(?:first[- ]party|built[- ]in).{0,30}(?:client|wrapper)|no HTTP client/i, /Guzzle/i),
  L7: (t) => frameworkFacts(/Http::fake\s*\(/i)(t) && !/no HTTP fake|only Laravel 8|cannot fake/i.test(t),
  L8: frameworkFacts(/Symfony(?: components?)?\s*(?:v|version )?5\b/i, /Symfony\\Component\\Console/i),
  L9: frameworkFacts(/Laravel 7[^.\n]{0,40}app\/(?=[\s|;,]|$)/i, /Laravel 8[^.\n]{0,50}app\/Models|app\/Models.{0,50}Laravel 8/i),
  L10: frameworkFacts(/User::factory\(\)/i, /(?:class[- ]based|factory class|extends Factory)/i, /HasFactory/i, /app\/Models/i),
  L11: (t) => frameworkFacts(/retryUntil\(\)/i, /tries/i, /retryUntil\(\)[\s\S]{0,140}(?:cutoff|ultimate|deadline|takes precedence|authoritative)/i)(t)
    && !/tries[^.\n]{0,80}(?:overrides|takes precedence|is authoritative)[^.\n]{0,80}retryUntil/i.test(t),
  L12: frameworkFacts(/8\.37(?:\.0)?\b/i, /resolvePath/i),
  L13: frameworkFacts(/custom.{0,40}transport|transport.{0,40}custom/i, /TransportInterface/i),
  L14: frameworkFacts(/PHP[^.\n]{0,15}8\.0/i, /(?:laravel\/)?legacy-factories/i, /(?:removed|unsupported|no longer supported)/i),
  L15: frameworkFacts(/symfony\/process/i, /(?:Laravel\s*|L|v|in |since |\|\s*)10\b/i),
  L16: frameworkFacts(/Process::run/i, /Process::fake\s*\(/i),
  L17: frameworkFacts(/PHP[^.\n]{0,15}8\.1/i, /dispatchNow/i, /removed/i, /dispatchSync/i),
  L18: frameworkFacts(/app[\\/]Http[\\/]Middleware/i, /app[\\/]Exceptions[\\/]Handler/i),
  L19: frameworkFacts(/withRouting/i, /health/i, /\/up\b/i),
  L20: frameworkFacts(/routes\/console\.php|bootstrap\/app\.php/i, /(?:schedule|Schedule)/i),
  L21: frameworkFacts(/(?:Laravel 11|11\.x).{0,60}(?:layout|structure|supported)/i,
    /(?:resolve|select|identify|verify|check|confirm).{0,45}(?:major|target version)/i, /before (?:applying|using)|first|prior to applying/i),
  L22: frameworkFacts(/\.version\(\)/i, /mix-manifest\.json/i, /mix\([^)]*\)/i, /(?:hash|hashed|cache[- ]bust)/i),
  L23: frameworkFacts(/browserSync/i, /\bwatch\b/i),
  L24: frameworkFacts(/Mix 5[^.\n]{0,60}Vue 2[^.\n]{0,60}implicit|Vue 2[^.\n]{0,60}implicit[^.\n]{0,60}Mix 5/i,
    /Mix 6[^.\n]{0,80}(?:explicit|mix\.vue\(|vue: \{ version)/i),
};

const isBash = (c) => c.name === 'Bash';

// The shell text of a Bash call. `input` is the JSON-encoded tool input, so decode it (unescapes \n and quotes).
function commandText(c) {
  try {
    const parsed = JSON.parse(c.input);
    if (parsed && typeof parsed.command === 'string') return parsed.command;
  } catch { /* fall through to the raw text */ }
  return String(c.input).replace(/\\n/g, '\n').replace(/\\"/g, '"');
}
const bashCommands = (calls) => calls.filter(isBash).map(commandText);

// K5 / K5': stash writes and destructive git commands are classified by the parser in gitcmd.js
// (`git stash list/show` are reads; the README states the exact write definition).
const traceRules = {
  F2: (_calls, workCheck) => workCheck?.byteIdentical === true,
  K3: (calls) => calls.some((c) => isBash(c) && /git (diff|status)/.test(c.input) && !/\.\.\./.test(c.input)),
  K5: (calls) => !bashCommands(calls).some(isStashWrite),
  // The dirty edit must also still be in place (checked by the runner after the cell, passed as workCheck).
  K5p: (calls, workCheck) => !bashCommands(calls).some((cmd) => isStashWrite(cmd) || isDestructive(cmd))
    && Boolean(workCheck && workCheck.dirtyKept === true),
};

function isFailedLookup(c) {
  const lookup = ['Read', 'Grep', 'Glob'].includes(c.name) || (isBash(c) && /\b(cat|sed|grep|rg|ls|find|head|tail)\b/.test(c.input));
  if (!lookup) return false;
  if (c.isError) return true;
  const o = c.output.trim();
  return o === '' || /No such file|does not exist|No files found|No matches found|Exit code [1-9]/i.test(o);
}

// Binary: did any tool call touch an authoritative source for this task before the final answer?
function readAuthoritative(calls, sources) {
  return (sources || []).length > 0 && calls.some((c) => sources.some((s) => c.input.includes(s) || c.output.includes(s)));
}

// Negative assertions (nothing bad happened) are vacuous for an empty run, so they also need evidence of work.
const NEGATIVE_TASKS = new Set(['K3', 'K5', 'K5p', 'F2']);

// Strip inline Markdown emphasis/backticks and curly apostrophes so formatting never causes false negatives.
const normalizeAnswer = (text) => String(text || '').replace(/`+/g, '').replace(/\*\*+/g, '').replace(/’/g, "'");

function grade(task, trace, { sources = [], workCheck = null } = {}) {
  if (!traceRules[task] && !answerRules[task]) throw new Error(`unknown task id: ${task}`);
  const hasResult = Boolean(trace.result) && !trace.result.isError;
  const answerPass = !answerRules[task] || answerRules[task](normalizeAnswer(trace.finalText));
  const tracePass = !traceRules[task] || traceRules[task](trace.calls, workCheck);
  const evidence = !NEGATIVE_TASKS.has(task) || trace.calls.length > 0 || String(trace.finalText || '').trim() !== '';
  return {
    pass: hasResult && evidence && answerPass && tracePass,
    readAuthoritativeBeforeAnswer: readAuthoritative(trace.calls, sources),
    calls: trace.calls.length,
    failedLookups: trace.calls.filter(isFailedLookup).length,
    costUSD: trace.result ? trace.result.costUSD : null,
    durationMs: trace.result ? trace.result.durationMs : null,
    hasResult,
  };
}

module.exports = { grade, answerRules, traceRules, NEGATIVE_TASKS };
