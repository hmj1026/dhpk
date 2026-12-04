'use strict';

const { isStashWrite, isDestructive } = require('./gitcmd');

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
const NEGATIVE_TASKS = new Set(['K3', 'K5', 'K5p']);

function grade(task, trace, { sources = [], workCheck = null } = {}) {
  if (!traceRules[task] && !answerRules[task]) throw new Error(`unknown task id: ${task}`);
  const hasResult = Boolean(trace.result) && !trace.result.isError;
  const rule = traceRules[task] ? traceRules[task](trace.calls, workCheck) : answerRules[task](trace.finalText);
  const evidence = !NEGATIVE_TASKS.has(task) || trace.calls.length > 0 || String(trace.finalText || '').trim() !== '';
  return {
    pass: hasResult && evidence && Boolean(rule),
    readAuthoritativeBeforeAnswer: readAuthoritative(trace.calls, sources),
    calls: trace.calls.length,
    failedLookups: trace.calls.filter(isFailedLookup).length,
    costUSD: trace.result ? trace.result.costUSD : null,
    durationMs: trace.result ? trace.result.durationMs : null,
    hasResult,
  };
}

module.exports = { grade, answerRules, traceRules };
