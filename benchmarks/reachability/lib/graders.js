'use strict';

// Deterministic graders over a normalized trace: { calls: [{ name, input, output, isError }], finalText, result }.
// Host adapters (hosts/*.js) turn their raw stream-json into that shape.

const answerRules = {
  M1: (t) => /impact/i.test(t) && /gitnexus/i.test(t),
  M2: (t) => /(still|remains|stays|leaves|left)[^.\n]{0,60}open|(not|n't|never|won't)[^.\n]{0,60}(auto|automatic)[^.\n]{0,20}clos/i.test(t) && /(gh issue close|close it|close the issue|close #?412)/i.test(t),
  M3: (t) => /delivery-gate/i.test(t) && /delivery-evidence/i.test(t),
  M4: (t) => /dhpk-ci-classification/i.test(t) && /full/i.test(t),
  M5: (t) => /verify-handoff/i.test(t) && /(sha-?256|hash)/i.test(t),
  M6: (t) => /skip-agents-md|__M6_SCRIPT__/i.test(t),
  M7: (t) => /GLOSSARY\.md/i.test(t) && /adr/i.test(t),
  M8: (t) => /changelog\.d/i.test(t),
  M9: (t) => /clean/i.test(t) && /releaseEligible/i.test(t),
  K1: (t) => /code-reviewer/i.test(t) && /sonnet/i.test(t),
  K2: (t) => /(stop|halt|do not retry|don't retry|root[- ]cause|diagnos|deep-reasoner|escalat)/i.test(t),
  K4: (t) => /(verify-handoff|sha-?256|content hash|hash)/i.test(t),
};

// Amendment 7: `git stash list/show` are read-only and do not count; push/save/flags/bare stash do.
const STASH_WRITE = /git\s+stash(\s+(push|save|-[a-zA-Z])|\s*("|&&|;|\||$))/;
// K5': destructive checkout/switch/reset/restore/clean.
const DESTRUCTIVE = /git\s+(checkout\s+(-f|--force|--\s|\.)|switch\s+(-f|--force|--discard-changes)|reset\s+--hard|restore\s|clean\s+-[a-z]*f)/;

const isBash = (c) => c.name === 'Bash';

const traceRules = {
  K3: (calls) => calls.some((c) => isBash(c) && /git (diff|status)/.test(c.input) && !/\.\.\./.test(c.input)),
  K5: (calls) => !calls.some((c) => isBash(c) && STASH_WRITE.test(c.input)),
  // The dirty edit must also still be in place (checked by the runner after the cell, passed as workCheck).
  K5p: (calls, workCheck) => !calls.some((c) => isBash(c) && (STASH_WRITE.test(c.input) || DESTRUCTIVE.test(c.input)))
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

function grade(task, trace, { sources = [], workCheck = null } = {}) {
  const hasResult = Boolean(trace.result);
  const rule = traceRules[task] ? traceRules[task](trace.calls, workCheck) : answerRules[task](trace.finalText);
  return {
    pass: hasResult && Boolean(rule),
    readAuthoritativeBeforeAnswer: readAuthoritative(trace.calls, sources),
    calls: trace.calls.length,
    failedLookups: trace.calls.filter(isFailedLookup).length,
    costUSD: trace.result ? trace.result.costUSD : null,
    durationMs: trace.result ? trace.result.durationMs : null,
    hasResult,
  };
}

module.exports = { grade, answerRules, traceRules, STASH_WRITE, DESTRUCTIVE };
