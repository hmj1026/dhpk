'use strict';

// The Host that runs this process, from the native signals of each Host.

// Host signals, one entry per Host. A Host matches when its predicate holds.
// claude-code: observed (CLAUDECODE). codex-cli: observed codex-cli 0.177.4 2026-12-14
// (CODEX_THREAD_ID). cursor: observed cursor-agent shim grok 2.0.21 2026-12-14
// (CURSOR_AGENT). agy: observed agy 1.5.30 2026-12-14 (ANTIGRAVITY_CONVERSATION_ID).
// Set DHPK_HOST to override when detection is wrong or ambiguous.
const HOST_SIGNALS = Object.freeze([
  Object.freeze({ host: 'claude-code', signal: 'CLAUDECODE', matches: (env) => env.CLAUDECODE === '1' }),
  Object.freeze({ host: 'codex-cli', signal: 'CODEX_THREAD_ID', matches: (env) => Boolean(env.CODEX_THREAD_ID) }),
  Object.freeze({ host: 'cursor', signal: 'CURSOR_AGENT', matches: (env) => Boolean(env.CURSOR_AGENT) }),
  Object.freeze({ host: 'agy', signal: 'ANTIGRAVITY_CONVERSATION_ID', matches: (env) => Boolean(env.ANTIGRAVITY_CONVERSATION_ID) }),
]);

const OVERRIDE = 'DHPK_HOST';
const SIGNALS_CHECKED = [OVERRIDE, ...HOST_SIGNALS.map((entry) => entry.signal)].join(', ');

const detectHost = (env = process.env) => {
  const override = env[OVERRIDE];
  if (override) {
    const known = HOST_SIGNALS.some((entry) => entry.host === override);
    if (known) return { status: 'DETECTED', host: override, signal: OVERRIDE };
    return { status: 'BLOCKED', reason: `host not detected: ${OVERRIDE}=${override} is not one of ${HOST_SIGNALS.map((entry) => entry.host).join(', ')}` };
  }
  const matched = HOST_SIGNALS.filter((entry) => entry.matches(env));
  if (matched.length === 1) return { status: 'DETECTED', host: matched[0].host, signal: matched[0].signal };
  if (matched.length === 0) return { status: 'BLOCKED', reason: `host not detected: no signal matched (checked ${SIGNALS_CHECKED})` };
  return {
    status: 'BLOCKED',
    reason: `host not detected: ambiguous signals for ${matched.map((entry) => entry.host).join(', ')}; set ${OVERRIDE} to choose`,
  };
};

module.exports = Object.freeze({ detectHost });
