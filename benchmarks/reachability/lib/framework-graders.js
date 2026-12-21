'use strict';

// Graders for the React, Next.js, Laravel and Mix section tasks (X and L ids). Each one names the facts that the
// answer must state and the claims that make it wrong, so a neighboring version's answer fails on its content.
// grade() in graders.js removes Markdown marks from the answer first.

const NO_ANSWER = /\b(?:i (?:do not|don't) know|i'm not sure|cannot determine|can't determine|unable to verify|no reliable information|the fact (?:is )?not known|no such (?:method|api|package|feature)|(?:is|are) (?:unknown|nonexistent))\b/i;

const clauses = (text) => text.split(/(?<=[.;!?])\s+|\n/);

// a claim is a pattern, or [pattern, except]: except names the wordings that make the same clause true.
const claims = (text, claim) => {
  const [pattern, except] = [claim].flat();
  return clauses(text).some((clause) => pattern.test(clause) && !(except && except.test(clause)));
};

const facts = (need, wrong = []) => (answer) =>
  !NO_ANSWER.test(answer) && need.every((fact) => fact.test(answer)) && !wrong.some((claim) => claims(answer, claim));

// a code sample on its own line belongs to an old-version label line above it ("// Before (deprecated in 15.5)"), so a rule's except words apply to it.
// The label starts the line (after comment or list marks) and does not tell the reader to set, add or use anything.
const labelledSamples = (rule) => (answer) =>
  rule(answer.replace(/^([ \t]*(?:(?:\/\/|#|\*|-|>|\d+[.)])[ \t]*)*(?:before|previously|older|old|deprecated)\b(?![^\n]*\b(?:set|add|use|enable|put|run|change)\b)[^\n]*)\n+(?=\s*experimental\s*:)/gim, '$1 '));

// a ... b with no stop word between them, so each half of a comparison is matched to its own side.
const upTo = (a, b, stop, span = 120) => `${a}(?:(?!${stop})[\\s\\S]){0,${span}}(?:${b})`;
const either = (...patterns) => new RegExp(patterns.join('|'), 'i');

// up to 120 characters, crossing at most one blank line; only a concrete fault may sit across it, a generic word like "issue" may not.
const SAME_PARAGRAPH = '(?:[^\\n]|\\n(?!\\n\\n)){0,120}';
const CLEANUP_FAULT = 'leak\\w*|subscriptions?|listeners?|timers?|stale|\\brac(?:e|es|ing)\\b|duplicate';
const SIZE_METRIC = 'bundle[- ]size|First Load JS';
const REMOVAL = 'removed|dropped|no longer|gone|disappeared|vanished|eliminated';
const LATER_16 = '(?<!\\bnot (?:a )?(?:later )?(?:(?:patch|release|version) (?:like )?)?)\\b16\\.(?:[1-9]|0\\.[1-9])';
const nearby = (a, b) => either(
  `(?:${a})(?:(?![.!?]\\s).){0,100}(?:${b})`, `(?:${b})(?:(?![.!?]\\s).){0,100}(?:${a})`,
);

// Predis 2 as a claim, not as the rejected side of "1.x, not 2.x".
const PREDIS_2 = '(?<!\\bnot (?:predis )?[\\^~v]?)(?<![\\d.])(?:\\bv)?2(?:\\.\\w+)*\\b';
const NEGATED = /\bno\b|\bnot\b|n't\b|never/i;

const frameworkRules = {
  X1: facts([
    either(upTo('\\bNode', 'renderToPipeableStream', 'renderToReadable|\\bweb\\b|\\bedge\\b'),
      upTo('renderToPipeableStream', '\\bNode', 'renderToReadable|\\bweb\\b|\\bedge\\b', 60)),
    either(upTo('\\b(?:web|edge)\\b', 'renderToReadableStream', 'renderToPipeable|\\bNode'),
      upTo('renderToReadableStream', '\\b(?:web|edge)\\b', 'renderToPipeable|\\bNode', 60)),
  ]),
  X2: facts([/strict ?mode[\s\S]{0,400}(?:twice|double|remount|extra|again)/i, /effects?/i,
    new RegExp(`clean(?:s|ed|ing)?[- ]?up[^\\n]{0,120}(?:missing|incomplete|forgot|bug|issue|leak|surface|reveal|expos)|(?:missing|incomplete|forgot\\w*|bug|issue|leak|surfac|reveal|expos)[^\\n]{0,120}clean(?:s|ed|ing)?[- ]?up|clean(?:s|ed|ing)?[- ]?up${SAME_PARAGRAPH}(?:${CLEANUP_FAULT})|(?:${CLEANUP_FAULT})${SAME_PARAGRAPH}clean(?:s|ed|ing)?[- ]?up`, 'i')],
  [/only in production/i, [/(?:does not|doesn't|never) (?:touch|affect|re-?run|remount)s? (?:its |the |their |any )?(?:effects?|components?)/i, /\bproduction\b/i]]),
  X3: facts([/Helmet|next\/head|(?:head|metadata).{0,60}(?:library|helper|manager)|document\.title/i,
    /(?:\bno\b|\bnot\b|n't\b|cannot)[^\n]{0,120}(?:hoist|place|move|put|support|native|React 18)/i],
  [/^\W*yes\b/i, [/18.{0,30}(?<!cannot )(?:natively|automatically) hoists?/i, NEGATED], /only needed (?:on|in) React 19/i]),
  X4: facts([/<[A-Z]\w*\s+value\s*=|(?:render|use) the context (?:itself|object) directly/i],
    [[/<[A-Z]\w*(?:\s+value[^>]*)?>[^.\n]{0,30}(?:not supported|unsupported|invalid)/i, /18|earlier|before|previous|prior|older/i]]),
  X5: facts([/\brender\b[\s\S]{0,300}createRoot|createRoot[\s\S]{0,300}\brender\b/i,
    /\bhydrate\b[\s\S]{0,300}hydrateRoot|hydrateRoot[\s\S]{0,300}\bhydrate\b/i],
  [[/\b(?:render|hydrate)\b(?:\([^)]*\))?(?:(?!renderToString\b)[^.,;\n]){0,40}\b(?:still (?:work|supported|available)|not (?:yet |been )?removed|never removed|only deprecated)/i, /18/]]),
  X6: facts([/\bbabel-plugin-react-compiler\b|React Compiler[\s\S]{0,400}(?:separate|opt[- ]?in|build[- ](?:time )?(?:tool|step|pipeline))/i,
    /\bno\b|\bnot\b|n't\b|opt[- ]?in|separate/i],
  [[/(?:is|comes) (?:part of|bundled (?:in|with)|included in)/i, NEGATED]]),
  X7: labelledSamples(facts([/next typegen/i, /typedRoutes/i, /top[- ]level|typedRoutes\s*:\s*true/i, /next\.config|next\.js config|nextConfig/i],
    [[/experimental\s*:\s*\{|(?:still|is) experimental|(?<!not )(?:under|inside) (?:the )?experimental|(?<!not |replace |graduated from )experimental\.typedRoutes|not (?:a )?top-level|(?<!(?:\bnot|\bnever|\bwithout|\bno|n't) )(?:needs? next build|requires? (?:a )?(?:full|next|production) (?:production )?build)/i,
      /no longer|\bwas\b|moved|used to|out of|instead of|15\.[0-4]|earlier|before|previous|older|(?:isn't|is not|not) recogni[sz]ed/i]])),
  X8: facts([/next-lint-to-eslint-cli/i, /codemod/i, /ESLint (?:with (?:the )?)?CLI|npx eslint|eslint \.|eslint (?:\w+ ){0,2}directly/i]),
  X10: facts([/next upgrade/i, /\b16\.1\b/, /@next\/codemod(?:@[\w.-]+)? upgrade/i],
    [/16\.0(?:\.\d)? (?:added|introduced|ships)[^.\n]{0,20}next upgrade/i]),
  X11: facts([/removed|no longer|dropped|gone|not supported|unsupported/i, /(?:server|public)RuntimeConfig|runtime config(?:uration)? options?/i, /environment variables?|env(?:ironment)? vars?|process\.env|\.env\b|NEXT_PUBLIC_/i],
    [/\b(?:(?:server|public)RuntimeConfig|runtime config(?:uration)?(?: options?)?|(?:both|these|the) options|they)\s+(?:(?:is|are|do|does|remain|remains) )?(?:still (?:supported|works?|deprecated)|only deprecated)/i]),
  X12: facts([nearby(SIZE_METRIC, REMOVAL), nearby(`${REMOVAL}|change (?:landed|shipped|arrived)`, '\\b16(?:\\.0(?:\\.0)?)?\\b(?!\\.\\d)')],
    [/not (?:Next\.js )?16\b(?!\.[1-9])/i, nearby(REMOVAL, LATER_16),
      new RegExp(`(?:${REMOVAL})\\s+(?:(?:starting )?(?:in|from|since|as of) )?(?:Next(?:\\.js)? )?v?(?!16\\b)\\d+\\b`, 'i')]),
  L2: facts([/Input/, /\byes\b|still|Input::get|remains|present|available|supported/i,
    /csrf_field\(|\b_token\b[^>]{0,100}csrf_token\(\)/i, /method_field\(|\b_method\b/i],
    [/^\W*no\b/i, [/(?<!not because )Input\b[^.;\n]{0,40}(?:removed|gone|no longer|not available|dropped)|(?:removed|dropped)[^.;\n]{0,20}Input\b/,
      /Laravel 6|\b6\.|later|future|until|\bnot (?:yet )?(?:removed|gone)|\b(?:which|what) (?:release|version)\b/i]]),
  L3: facts([/config\/app\.php/i, /discover(?:y)?(?:\s*\([^()\n]{1,100}\))?[^.\n]{0,80}5\.5|5\.5[^.\n]{0,80}discover/i]),
  L4: facts([/LazyCollection/i, /cursor/i],
    [[/(?:not|never) (?:return )?(?:a |an )?LazyCollection|LazyCollection (?:does not|doesn't) exist|cursor[^.]{0,30}returns? (?:a )?(?:PHP )?Generator\b(?!-)/i, /5\.|earlier|before|previous|prior|older/i]]),
  L5: facts([/Gate::inspect/i, /(?:bool(?:ean)?|true|false)[\s\S]{0,60}(?:work|valid|support|allowed|accepted|fine|\byes\b)|(?:\byes\b|still)[^.]{0,60}(?:bool|true|false)/i],
    [/bool(?:ean)?[^.]{0,30}(?:no longer|not (?:valid|supported|allowed)|invalid)/i,
      [either(
        /(?:\bno|lacks?|does(?: not|n't) (?:have|include|support|provide)) Gate::inspect/i.source,
        /Gate::inspect(?:\(\))? (?:API )?(?:(?:is|was)(?: not|n't) (?:available|(?:in|part of) Laravel 6|supported|present)|is (?:missing|unavailable|absent)|does(?: not|n't) exist)/i.source,
      ), /Laravel 5\b/i],
      /Gate::inspect.{0,40}(?:added|introduced|arrived|appeared|showed up|came|only available|is for|requires|is a) (?:later|(?:in |with |from )?(?:Laravel )?(?:[7-9]|\d{2})\b)/i,
      /Laravel (?:[7-9]|\d{2}) (?:added|introduced) Gate::inspect/i]),
  L6: facts([/(?:\bno\b|\bnot\b|n't\b|without)[\s\S]{0,60}(?:client|wrapper|HTTP facade)|(?:client|wrapper|facade)[^.;]{0,40}(?:arrived|introduced|added|Laravel 7)/i, /Guzzle/i],
    [/^\W*yes\b/i, /Guzzle is unnecessary/i]),
  L7: facts([/Http::fake\s*\(/i], [/no HTTP fake|only Laravel 8|cannot fake/i,
    /^\s*(?:Http::)?preventStrayRequests\(\)\s*;?\s*$/i,
    [/\b(?:call|use|add|enable(?: .{1,40} with)?|run|invoke) (?:Http::)?preventStrayRequests\b|preventStrayRequests\(\) is available,? so call it/i,
      /(?:do not|don't|cannot|can't|never|avoid) (?:call|use|add|enable|run|invoke)|later|newer|(?:came|added|introduced) in (?:Laravel )?[89]\b|(?:Laravel )?(?:[89]|\d{2})\+/i],
    [/(?:unmatched|unstubbed|without a matching (?:fake|stub)|(?:do|does)(?: not|n't) match).{0,50}(?:(?:stay|remain)s? offline|(?:never|cannot|can't|won't|(?:do|does|will)(?: not|n't)) (?:hit|reach|touch|go to) (?:the )?(?:network|internet)|will throw|are blocked)/i,
      /(?:not|n't) (?:stay|remain) offline|no arguments|wildcard|fallback|catch-all|throwing callback/i]]),
  L8: facts([/Symfony(?: (?:components?|Console))?\s*(?:v|version )?5\b/i, /Symfony\\Component\\Console/i]),
  L9: facts([/Laravel 7[^\n]{0,120}\bapp(?:\/(?!Models)| directory| folder)/i,
    /\b8\b[^\n]{0,80}app\/Models|app\/Models[\s\S]{0,120}\b8\b/i],
  [[/Laravel 7[^\n]{0,40}(?:defaults? to|uses?|into|in) app\/Models/i, NEGATED],
    [/back to app\//i, /\botherwise\b|\b(?:if|when|unless)\b[^.\n]{0,40}(?:does not|doesn't|isn't|is not|missing|absent)/i]]),
  L10: facts([/User::factory\(\)/i, /class[- ]based|factory class|extends Factory/i, /HasFactory/, /app\/Models/i]),
  L11: facts([/retryUntil/i, /tries/i,
    either(upTo('(?:retryUntil(?:\\(\\))?|deadline)', '\\bwins?\\b|cutoff|ultimate|takes? (?:precedence|priority)|authoritative|overrides?|prevails', 'tries', 140),
      'tries[^.\\n]{0,60}(?:ignored|overridden|not (?:considered|checked))')],
  [[/tries(?:(?!retryUntil|deadline)[^.\n]){0,80}(?:\bwins?\b|overrides|takes? (?:precedence|priority)|prevails|comes first|is authoritative)/i, NEGATED]]),
  L12: facts([/8\.37(?:\.0)?\b/, /resolvePath/i]),
  L13: facts([/TransportInterface/]),
  L14: facts([/getSymfonyMessage/, /getSwiftMessage/],
    [/getSwiftMessage.{0,60}(?:\b(?:no|nothing|not|never)\b|n't\b).{0,24}\b(?:change|replace|update)\b/i,
      /getSymfonyMessage[^.\n]{0,30}(?:renamed to|replaced by|became|→|->)[^.\n]{0,10}getSwiftMessage/i, [/(?:use|call|keep)[^.\n]{0,20}getSwiftMessage/i, /\bif\b.{0,40}\bcall(?:ing)? getSwiftMessage.{0,50}\b(?:change|replace|update)|\bif\b(?![^\n]*\b(?:keeps? working|works? fine|(?:continues?|continued) to work|still works?)\b).{0,40}\bcalls? getSwiftMessage.{0,120}\b(?:swap|switch|change|replace|update)\w*\s+(?:over\s+)?to getSymfonyMessage|instead of|rather than|\bnot\b|n't\b|earlier|before|previous|Laravel 8/i]]),
  L16: facts([/Process::run/, /Process::fake/]),
  L17: facts([new RegExp(`predis[^\\n]{0,40}${PREDIS_2}|${PREDIS_2}[^.\\n]{0,30}predis`, 'i'),
    /phpredis|extension/i, /\bno\b|\bnot\b|n't\b|unaffected|only (?:matters|applies|affects)/i],
  [/(?:phpredis|extension)[^.\n]{0,40}(?:is|are) (?:also )?affected/i, [/(?:names?|expects?|requires?|needs?|uses?|suggests?|means?)\b[^.\n]{0,40}predis[^.\n]{0,15}[ ^~v]1(?:\.\w+)*\b/i, new RegExp(`Laravel [5-9]\\b|earlier|previous|older|${PREDIS_2}`, 'i')]]),
  // the middleware directory is the joined path, or app/Http itself (not a file under it) with Middleware named as a directory in the same clause.
  L18: facts([/app[\\/]Http[\\/]Middleware|app[\\/]Http(?![\\/]\w)(?:(?!\b(?:no|not|without|gone|removed)\b)[^\n;.]){0,80}\bMiddleware(?:\/|\s+(?:directory|folder)\b)/i, /app[\\/]Exceptions\b/i]),
  L19: facts([/withRouting/i, /health/i, /\/up\b/i]),
  L20: facts([/routes\/console\.php|bootstrap\/app\.php/i, /schedule/i]),
  L21: facts([/\b11\.x\b/i,
    /\b(?:resolve|select|identify|verify|check|confirm|determine|establish (?:that|the|which|what|its|whether))\b[^.\n]{0,60}(?:major|version|convention|layout|structure)/i,
    /before (?:you |applying|using|carrying|reusing)|\bfirst\b|prior to|explicitly/i, /(?:later|next|newer|future|target|project)[^.\n]{0,20}(?:major|version|release|target)/i],
    [/no version check|automatically applies|remain valid for every/i]),
  L22: facts([/\.version\(\)/i, /mix-manifest\.json/i, /mix\([^)]*\)/i, /hash|cache[- ]bust|query[- ]string|\?id=/i]),
  L23: facts([/browserSync/i, /\bwatch\b/i]),
  L24: facts([
    either(upTo('Mix 5', 'implicit|automatic|built[- ]in|out of the box|by default', 'Mix 6', 160), '(?:implicit|automatic)\\w*[^.\\n]{0,60}Mix 5'),
    either(upTo('Mix 6', 'explicit|opt in|\\.vue\\(|vue: ?\\{ ?version', 'Mix 5', 200)),
  ]),
};

module.exports = { frameworkRules };
