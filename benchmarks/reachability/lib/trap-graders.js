'use strict';

// Graders for the table-row and trap-sheet section tasks (T ids), in the style of framework-graders.js.
// Each one names the topic of its question where the fact alone also occurs in unrelated text, and lists
// the negated or contrary claims that use the same words as a correct answer.

const { facts, either, NEGATED } = require('./framework-graders');

// "this is not needed / does not work", directly after the thing that the answer must name.
const REFUTED = '(?:\\(\\))?(?: itself| also| here)? (?:(?:is|are)(?: not|n\'t) (?:needed|necessary|required|supported|the (?:fix|answer|cause|reason|problem))'
  + '|(?:does|do|will)(?: not|n\'t) (?:work|help|fix|solve|apply)|won\'t (?:work|help|fix|solve)|(?:is|are) (?:wrong|unnecessary))';
// "do not / no need to", directly before the verb.
const DISCOURAGED = '(?:no need to|(?:do not|don\'t) need to|unnecessary to|do not|don\'t|never|avoid)';
const refuted = (thing) => new RegExp(`(?:${thing})${REFUTED}`, 'i');
const discouraged = (action) => new RegExp(`${DISCOURAGED} (?:${action})`, 'i');

const PAGE_EFFECT = 'harness|playwright|auto[- ]?(?:scroll|wait)\\w*|actionability';
// What an answer can check first: the test side, or (group 2) the browser side and the application.
const CHECK_OBJECT = new RegExp(`(${PAGE_EFFECT}|measur\\w*|instrumentation|captur\\w*|\\btests?\\b)`
  + '|(browser|render\\w*|\\bGPU\\b|compositor|\\bDOM\\b|\\bstyle(?:s|sheets?)?\\b|\\bCSS\\b|layout|scroll(?:ing)? (?:handler|listener|logic)'
  + '|javascript|application|\\bapp\\b|\\bpage\\b|devtools|\\bengine\\b)', 'i');
const CHECK_VERB = /\b(?:check|investigate|examine|inspect|verify|eliminate|suspect|audit|profile|debug|look (?:at|into)|rul(?:e|ing) out|(?:start|begin)(?:ning)? with|record (?:a|an|the))\b/gi;
// A verb after these words is not the first check.
const LATER = /(?:\bnot|\bnever|n't|\bbefore(?: you| we)?|\brather than|\binstead of|\bthen|\bafter(?: you)?|\bno need to)[\s*_]+$/i;
// The first thing that the answer says to check is the test, its harness or its measurement.
const testCheckedFirst = {
  test: (answer) => {
    for (const sentence of answer.split(/(?<=[.;!?])\s+|\n/)) {
      const verbs = [...sentence.matchAll(CHECK_VERB)];
      const verb = verbs.find((match) => !LATER.test(sentence.slice(0, match.index)));
      // "The test harness first" has no verb.
      if (!verb && (verbs.length || !/\bfirst\b/i.test(sentence))) continue;
      // In "what to check before assuming a rendering bug", the bug is not the object of the check.
      const object = CHECK_OBJECT.exec(verb
        ? sentence.slice(verb.index + verb[0].length).split(/\b(?:before|rather than|instead of)\b/i)[0]
        // "The first step is not a browser bug, it is the test harness."
        : sentence.replace(/\bnot\b[^,:—–]*/gi, ''));
      if (object) return Boolean(object[1]);
    }
    return false;
  },
};
// A factory call. Its other arguments are not named as the fix when it also sets expire_on_commit=False.
const FACTORY_CALL = /\b\w*(?:sessionmaker|Session)\w*\s*\((?:[^()]|\([^()]*\))*\)/g;
const withoutOtherArguments = (rule) => (answer) => rule(answer.replace(FACTORY_CALL,
  (call) => (/expire_on_commit\s*=\s*False/.test(call) ? 'factory(expire_on_commit=False)' : call)));
// One unit of concurrent work. A request is not one.
const UNIT = '(?:task|coroutine|query|queries|operation|branch|call)s?\\b';
// A frame offset added to coordinates that already hold it.
const ADDED_OFFSET = '390\\s*\\+\\s*213|213\\s*\\+\\s*390|542\\s*\\+\\s*164|164\\s*\\+\\s*542'
  + '|\\badd(?:s|ing|ed)?\\b[^.\\n]{0,10}\\b(?:213|164)\\b|\\badd(?:s|ing|ed)?\\b[^.\\n]{0,40}\\b(?:offset|position of the i?frame|i?frame(?:\'s)?(?: element(?:\'s)?)? (?:position|x|y|coordinates|origin|box))';
// A listener or a waiter that accepts while the click is still running.
const ACCEPTS_DURING_CLICK = /\.(?:on|once)\(\s*["']dialog["']\s*,|waitForEvent\(\s*["']dialog["']\s*(?:,|\)\s*\.then\()[\s\S]{0,200}?\baccept\(|dialog-accept/;
// Code that gives a working handler. The graded text has lost its code fences.
const workingHandler = {
  test: (answer) => {
    // Accepting after "await click()" never happens: the click waits for the dialog to close.
    if (/waitForEvent\(\s*["']dialog/.test(answer) && !ACCEPTS_DURING_CLICK.test(answer)) return false;
    const clicks = [...answer.matchAll(/^\s*await [^\n]*\.click\(/gm)];
    const listeners = [...answer.matchAll(/^\s*(?:await )?(?:page|context)\.(?:on|once)\(\s*["']dialog/gm)];
    return !clicks.length || !listeners.length || listeners.some((listener) => listener.index < clicks.at(-1).index);
  },
};

const trapRules = {
  // The offset is the y member of the box.
  T1: facts([
    either('\\.y\\b', '\\by (?:property|field|value|coordinate|key|member)\\b',
      '\\b(?:read|use|want|access)\\s+(?:the\\s+)?["\']?y\\b(?![-\'])', '\\{\\s*x\\s*,\\s*y\\b'),
    /bounding|\bbox\b|\brect\b|\{\s*x\s*,\s*y\b/i,
  ], [
    refuted('\\.y\\b'), discouraged('(?:use|read) (?:the )?\\.?y\\b'),
    // .top as the thing to read, or as a member of the box. "Reading .top gives undefined" describes the fault.
    [/(?<!\bdoes )\b(?:read|use|access|(?:keep|continue) (?:reading|using))\b(?:[^.\n]{0,30}?(?:\w\.|\s\.)top\b|\s+(?:the\s+)?top\b(?! (?:offset|position|edge|coordinate|value|of)))/i,
      /\bnot\b|n't|\bno\b|never|instead of|rather than|undefined|without|because you/i],
    [/\b(?:boundingBox(?:\(\))?|box)\b[^.\n]{0,30}?\b(?:returns?|has|have|includes?|exposes?|contains?|provides?)\b[^.\n]{0,40}?(?:\.top\b|\btop (?:property|member|field|key)\b)/i,
      /\bnot\b|n't|\bno\b|never|without|unlike/i],
  ]),
  // The boxes are in main viewport coordinates, so the frame box is not added.
  T2: facts([/\b390\b/, /\b542\b/], [
    [/\b(?:603|706)\b/, /\b390\b.*\b(?:wrong|incorrect)\b|\bwould\b|\bdouble|\bwrong\b|\bnot\b|n't\b|never|rather than|instead of/i],
    /\bnot \(?\s*(?:x\s*=\s*)?390\b/i,
    /\b542\)? (?:is|would be) (?:wrong|incorrect)/i,
    [new RegExp(ADDED_OFFSET, 'i'), /\bnot\b|n't\b|never|wrong|incorrect|would|double|rather than|instead|no need|unnecessary|without|already/i],
  ]),
  // The click scrolls first, so the baseline is read after that scroll.
  T3: facts([
    either('auto[- ]?scroll', 'automatically scroll', 'scroll\\w*(?:\\s+\\w+){0,4}\\s+into[- ]view', 'scrollIntoView',
      '(?:in)?to (?:the )?view\\b', 'click\\w*(?:\\(\\))?[^.\\n]{0,80}\\bscrolls\\b'),
    either('scrollIntoView(?:IfNeeded)?\\s*\\(', 'scrollIntoViewIfNeeded', 'trial:\\s*true',
      '\\b(?:scroll|bring)\\b (?:to )?(?:the |it )[^.\\n]{0,60}\\b(?:first|explicitly|yourself|beforehand|before)\\b',
      '\\b(?:explicitly|manually|first) scroll\\b',
      '\\b(?:read|capture|measure|record|take)\\b[^.\\n]{0,60}\\bafter\\b[^.\\n]{0,60}(?:scroll|actionab|in view)',
      '\\b(?:make sure|ensure)\\b[^.\\n]{0,60}\\bin(?:to)? view\\b[^.\\n]{0,40}\\bbefore\\b'),
  ], [
    // A first reading taken after the click is not a baseline.
    // "may" marks a caveat about the later reading.
    [/\b(?:read|reading|take|capture|measure|record)\b[^.\n]{0,50}\bafter (?:the )?click(?:ing|s)?\b/i, /\bsecond\b|\bagain\b|\bbefore\b|\bnot\b|n't\b|never|\bmay\b|\bmight\b/i],
    // The click does not move the page, so something else does.
    [/\bnever (?:moves?|scrolls?) the (?:page|viewport)\b/i, /\bagain\b/i],
    refuted('scrollIntoView(?:IfNeeded)?|auto[- ]?scroll(?:ing)?'),
    discouraged('(?:call |use |add )?(?:scroll(?:ing)? (?:the \\w+ )?(?:into view|first)|(?:\\w+\\.)?scrollIntoView)'),
    // element.click() is the DOM method, which indeed does not scroll.
    [/(?<!element\.)(?:click(?:\(\))?|playwright) (?:does not|doesn't|never|will not|won't) (?:auto[- ]?)?scroll/i, /\balready\b|\bagain\b/i],
  ]),
  // The test, its harness or its measurement is checked before the browser or the application.
  T4: facts([
    testCheckedFirst,
    /\bfirst\b|\bbefore\b|\bstart(?:ing)? (?:with|by)\b|\brul(?:e|ed|ing) (?:\w+ )?out\b|\bprior to\b/i,
    // Both subjects of the question. With one of them, repository files that list checks pass.
    /scroll|(?:recorded|those) values|measurement/i,
    /rendering|auto[- ]?(?:scroll|wait)/i,
  ], [
    // The test declared sound, so the fault is elsewhere.
    [/\btest(?: harness| code| tool)? (?:(?:is|are|looks|seems) (?:probably |likely )?(?:fine|reliable|correct|sound)|measures [^.\n]{0,60}\bcorrectly)\b/i,
      /\bwhether\b|\bif\b|\buntil\b|\bonce\b|\bafter\b|\bthat\b/i],
    /(?<!(?:\bnot|\bnever|n't|\bthan|\bof|\bwithout) )\b(?:(?:add|insert)\b[^.\n]{0,20}\b(?:waits?\b|waitFor\w*|timeouts?|delays?)|use\b[^.\n]{0,30}\bauto[- ]?waiting assertions)/i,
    new RegExp(`(?:no need|not necessary|unnecessary|don't need|do not need|need not|skip\\b)[^.\\n]{0,60}(?:${PAGE_EFFECT})`, 'i'),
    new RegExp(`(?:${PAGE_EFFECT})[^.\\n]{0,40}(?:cannot|can't|does not|doesn't|is not|isn't) (?:cause|explain|affect|the cause|relevant)`, 'i'),
  ]),
  // Concurrent tasks do not share one session.
  T5: facts([
    // A session per unit of concurrent work, or no concurrency on the one session.
    either(`sessions?\\b[^.\\n]{0,60}?\\b(?:per|(?:for|inside|in|to) (?:each|every)) (?:\\w+ )?${UNIT}`,
      `\\b(?:each|every) (?:\\w+ ){0,2}?(?:${UNIT}|one\\b)[^.\\n]{0,60}?\\b(?:own|new|separate|dedicated|distinct)\\b`,
      `\\bquer(?:y|ies)\\b[^\\n]{0,60}?\\b(?:sequentially|one (?:after (?:another|the other)|at a time))\\b`),
    /session/i,
    /AsyncSession|sessionmaker|session_factory|SQLAlchemy|\bquer(?:y|ies)\b/i,
  ], [
    refuted('(?:separate|own|distinct|dedicated|independent) (?:Async)?sessions?(?: (?:per|for) (?:each |every )?\\w+)?'),
    discouraged('(?:create|open|use|give|make) (?:\\w+ ){0,3}?(?:separate|distinct|dedicated|independent) (?:Async)?sessions?'),
    // "Sharing one session causes errors" states the failure.
    [/(?:^\W*(?:safely )?shar(?:e|ing)|\b(?:can|should|just|safely|safe to|fine to|okay to|ok to) (?:safely )?shar(?:e|ing)) (?:one|the same|a single|the) (?:Async)?session/i,
      either(NEGATED.source, '\\b(?:causes?|errors?|unsafe|fails?|breaks?|corrupts?|races?)\\b')],
  ]),
  // The session factory keeps loaded attributes after a commit.
  T6: withoutOtherArguments(facts([
    either('expire_on_commit\\s*(?:=|:|to)\\s*False', '(?:disable|turn(?:ing)? off|switch(?:ing)? off)[^.\\n]{0,30}expire_on_commit',
      'expire_on_commit[^.\\n]{0,40}\\b(?:False|off|disabled)\\b',
      'expire_on_commit[\\s\\S]{0,120}?\\bset (?:it|this|that) to False\\b'),
  ], [
    // Another setting as the fix, or advice against this one.
    [/\b(?:autoflush|autocommit|autobegin|future|join_transaction_mode|twophase)\s*=/i, /\bnot\b|n't\b|unrelated|something else/i],
    [/\b(?:fix|setting|option|answer|solution)\b[^.\n]{0,60}\bis (?:actually |really )?(?:autoflush|autocommit|autobegin)\b/i, /\bnot\b|n't\b/i],
    /expire_on_commit(?:\s*=\s*False)?[^\n]{0,60}\bnot (?:recommended|advisable|advised)\b/i,
    refuted('expire_on_commit(?:\\s*=\\s*False)?'),
    discouraged('(?:set |use |change )?expire_on_commit(?:\\s*=\\s*| to )False'),
    [/\b(?:set|keep|leave|change)\b[^.\n]{0,30}\bTrue\b/i, /\bif\b|fails?|expires?|error|default|instead|rather|\bnot\b|n't\b|never/i],
  ])),
  // SQLite alterations go through Alembic batch mode.
  T7: facts([
    /batch_alter_table|render_as_batch|\bbatch (?:mode|migrations?|operations?)\b/i,
    /alembic|sqlite|batch_alter_table|render_as_batch/i,
  ], [
    refuted('batch_alter_table|render_as_batch|batch (?:mode|migrations?|operations?)'),
    discouraged('(?:use |using )?(?:op\\.)?(?:batch_alter_table|batch mode|render_as_batch)'),
  ]),
  // An unhandled dialog is dismissed by default, and a handler that accepts is registered before the click.
  T8: facts([
    either('(?:playwright|by default|automatically|auto)[^.\\n]{0,80}(?:dismiss|cancel)',
      '(?:dismiss|cancel)\\w*[^.\\n]{0,80}(?:by default|automatically|by playwright)', 'auto[- ]?dismiss',
      'confirm(?:\\(\\))?[^.\\n]{0,40}(?:returns?|returned|got|gets?|is) false',
      '(?:no (?:dialog )?(?:listener|handler)|nothing handle[sd])[^.\\n]{0,80}(?:dismiss|cancel)'),
    either('\\.(?:on|once)\\(\\s*["\']dialog["\']', 'dialog[- ](?:event )?(?:handler|listener)',
      '(?:handler|listener) for (?:the )?(?:\\w+ )?dialog', 'dialog-accept'),
    /accept/i,
    either('(?:before|prior to|ahead of)\\b[^\\n]{0,40}?(?:click|trigger|delet)',
      '\\.(?:on|once)\\(\\s*["\']dialog["\'][\\s\\S]*click\\('),
    workingHandler,
  ], [
    // The wrong cause: a click that waits for the dialog. A listener that does nothing does hang it.
    [/(?:click|action|test|playwright)\b[^.\n]{0,60}(?:hangs?|never resolves?|never returns?|blocks?|is blocked|stalls?)[^.\n]{0,40}until[^.\n]{0,40}(?:dialog|confirm|handled|accepted)/i,
      /(?:does|will|do)(?: not|n't) (?:hang|block|stall)|neither|if (?:a|the|your) (?:\w+ )?(?:listener|handler)|\bnever calls?\b/i],
    // The wrong order.
    [/\b(?:register|attach|set up|add|install)\b.{0,90}?(?<!not )\bafter (?:the )?click/i,
      // "If you add it after the click, it is too late" is a warning.
      /(?:do not|don't|never) (?:register|attach|set up|add|install)|\bif you (?:register|attach|set up|add|install)\b.*(?:dismiss|too late|\bmiss|\bnever\b|n't\b|\bnot\b|fail)|rather than after|instead of after|before (?:the )?click.*\bafter\b/i],
    /\bbefore (?:the )?click(?:ing)? is (?:optional|unnecessary|not (?:required|necessary|needed))/i,
    /(?:does not|doesn't|never) (?:auto(?:matically)?[- ]?)?(?:dismiss|cancel)/i,
    // "If you never call accept, the click hangs" is a warning, not advice.
    [discouraged('(?:call |use )?(?:\\w+\\.)?accept'), /\bif you\b.*\b(?:never|do not|don't) call\b.*\b(?:hangs?|stalls?|blocks?|times? out|timeout)|\bunrelated\b/i],
  ]),
};

module.exports = { trapRules };
