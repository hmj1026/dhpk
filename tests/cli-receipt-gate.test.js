'use strict';

// cli-receipt-gate.js (#2758): a CLI role agent may not end without a receipt
// of its own CLI run. Each scenario runs with the payload form of Claude Code
// and with the form of Grok Build, and expects the same verdict.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { mkRepo, rmRepo, sessionsDir, runHook } = require('./_lib/hookharness');

const ROOT = path.join(__dirname, '..');
const HOOK = path.join(ROOT, 'scripts', 'hooks', 'cli-receipt-gate.js');
const LAUNCHER = path.join(ROOT, 'scripts', 'cli-dispatch', 'dispatch-runtime', 'launch-cli-dispatch.js');
const { processEvent } = require(HOOK);

// --- payload forms (shape of the probes of 2026-12-28) ---

const FORMS = {
  'claude-code': {
    agentId: 'a8514e9949df67163',
    projectEnv: true,
    start: (ctx) => ({
      session_id: 'parent-session', transcript_path: ctx.parent, cwd: ctx.repo,
      agent_id: ctx.id, agent_type: ctx.type, hook_event_name: 'SubagentStart',
    }),
    stop: (ctx) => ({
      session_id: 'parent-session', transcript_path: ctx.parent, cwd: ctx.repo,
      agent_id: ctx.id, agent_type: ctx.type, hook_event_name: 'SubagentStop',
      stop_hook_active: false, agent_transcript_path: ctx.child, last_assistant_message: ctx.message,
    }),
  },
  'grok-build': {
    agentId: '1715ccb0-7536-4748-b105-ee46b6e45094',
    projectEnv: false,
    start: (ctx) => ({
      hookEventName: 'subagent_start', sessionId: 'parent-session', cwd: ctx.repo, subagentId: ctx.id,
      subagentType: ctx.type, hook_event_name: 'SubagentStart', session_id: 'parent-session',
      transcript_path: ctx.parent, agent_id: ctx.id, agent_type: ctx.type,
    }),
    stop: (ctx) => ({
      hookEventName: 'subagent_stop', sessionId: ctx.id, cwd: ctx.repo, subagentId: ctx.id,
      lastAssistantMessage: ctx.message, hook_event_name: 'SubagentStop', session_id: ctx.id,
      transcript_path: ctx.child, stop_hook_active: false, last_assistant_message: ctx.message,
      agent_id: ctx.id, agent_type: ctx.type,
    }),
  },
};

// --- fixtures ---

// The verdicts are asked in process: a Node start for each event is slow. The
// entry cases set world.spawn and run the script as the Host does.
function invoke(world, payload) {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  if (world.form.projectEnv) env.CLAUDE_PROJECT_DIR = world.repo;
  if (world.spawn) {
    const res = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), cwd: world.repo, env, encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stderr);
    return res.stdout.trim() ? JSON.parse(res.stdout) : null;
  }
  const outer = process.env.CLAUDE_PROJECT_DIR;
  delete process.env.CLAUDE_PROJECT_DIR;
  if (env.CLAUDE_PROJECT_DIR) process.env.CLAUDE_PROJECT_DIR = env.CLAUDE_PROJECT_DIR;
  try {
    return processEvent(payload);
  } finally {
    delete process.env.CLAUDE_PROJECT_DIR;
    if (outer !== undefined) process.env.CLAUDE_PROJECT_DIR = outer;
  }
}

function makeWorld(form, role) {
  const repo = mkRepo({ prefix: 'dhpk-receipt-' });
  const world = {
    form, repo, role, id: form.agentId, type: `dhpk:${role}`,
    parent: path.join(repo, 'parent.jsonl'), child: path.join(repo, 'child.jsonl'),
  };
  fs.writeFileSync(world.child, '');
  return world;
}

function start(world) {
  return invoke(world, world.form.start(world));
}

function stop(world, message) {
  return invoke(world, world.form.stop({ ...world, message }));
}

const ALIAS_ROLES = {
  'codex-worker': 'cli-worker', 'agy-worker': 'cli-worker',
  'codex-reasoner': 'cli-reasoner', 'codex-reviewer': 'cli-reviewer',
};

// The effective role follows the requested role, as the launcher writes it.
function receiptRecord(world, over = {}) {
  const provider = world.role === 'agy-worker' ? 'agy' : 'codex';
  const requested = over.requested_role || world.role;
  return {
    schema: 'dhpk.cli.receipt.v1', status: 'SUCCEEDED', exit_code: 0, task_id: world.id, attempt_id: 'attempt-1',
    provider, requested_role: requested, effective_role: ALIAS_ROLES[requested] || requested,
    ...over,
  };
}

// The context that the launcher writes beside the receipt of the same run.
function contextOf(record, over = {}) {
  const { task_id, attempt_id, provider, requested_role, effective_role } = record;
  return {
    schema: 'dhpk.cli.context.v1', task_id, attempt_id, provider, requested_role, effective_role,
    timeout_secs: 360, ...over,
  };
}

function writeRunFile(root, taskId, name, value, attempt = 'attempt-1') {
  const dir = path.join(root, '.claude', 'artifacts', 'cli-dispatch', `${taskId}-${attempt}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

// Writes the receipt and its context. The context mirrors the record. `context`
// gives overrides, or a text to plant as it is, or null for no context.
function plantReceipt(world, record, { root = world.repo, context = {} } = {}) {
  if (context !== null) {
    const value = typeof context === 'string' ? context : contextOf(record, context);
    writeRunFile(root, record.task_id, 'context.json', value);
  }
  return writeRunFile(root, record.task_id, 'receipt.json', record);
}

function writeReceipt(world, over, root = world.repo, context) {
  return plantReceipt(world, receiptRecord(world, over), { root, context });
}

const contextBeside = (receipt) => path.join(path.dirname(receipt), 'context.json');

function age(file, seconds) {
  const when = new Date(Date.now() - seconds * 1000);
  fs.utimesSync(file, when, when);
}

function logRecords(world) {
  const file = path.join(sessionsDir(world.repo), 'subagent-dispatch.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

function stateFiles(world) {
  const dir = path.join(sessionsDir(world.repo), 'cli-receipt-gate');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

const isBlock = (out) => Boolean(out && out.decision === 'block');
const isNotice = (out) => Boolean(out && !out.decision && /no CLI receipt/.test(out.systemMessage || ''));

// Registers one test per payload form, on a fresh started agent.
function eachForm(name, fn, { role = 'codex-worker', started = true, spawn = false } = {}) {
  for (const [label, form] of Object.entries(FORMS)) {
    test(`${name} [${label}]`, () => {
      const world = { ...makeWorld(form, role), spawn };
      try {
        if (started) start(world);
        fn(world);
      } finally {
        rmRepo(world.repo);
      }
    });
  }
}

// --- start ---

eachForm('start tells the agent to pass its id as --task-id', (world) => {
  const out = start(world);
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'SubagentStart');
  assert.ok(out.hookSpecificOutput.additionalContext.includes(`--task-id ${world.id}`));
  assert.deepStrictEqual(stateFiles(world), [`${world.id}.json`]);
}, { started: false, spawn: true });

eachForm('a role without the plugin prefix is accepted', (world) => {
  world.type = 'agy-worker';
  assert.ok(start(world).hookSpecificOutput);
  assert.ok(isBlock(stop(world, 'RESULT: DONE')));
}, { role: 'agy-worker', started: false });

eachForm('another agent type is silent at both events', (world) => {
  world.type = 'dhpk:architect';
  assert.strictEqual(start(world), null);
  assert.strictEqual(stop(world, 'RESULT: DONE'), null);
  assert.deepStrictEqual(stateFiles(world), []);
}, { started: false });

eachForm('an unsafe agent id gets no state and no context', (world) => {
  world.id = '../../x';
  assert.strictEqual(start(world), null);
  assert.ok(!fs.existsSync(path.join(world.repo, '.claude')));
}, { started: false });

// --- no receipt ---

eachForm('DONE without a receipt is blocked once, then ends with a message and a record', (world) => {
  const first = stop(world, 'RESULT: DONE');
  assert.ok(isBlock(first), JSON.stringify(first));
  assert.ok(first.reason.includes(`--task-id ${world.id}`) && first.reason.includes('RESULT: BLOCKED'));
  const second = stop(world, 'RESULT: DONE');
  assert.ok(isNotice(second), JSON.stringify(second));
  const records = logRecords(world);
  assert.strictEqual(records.length, 1);
  assert.strictEqual(records[0].cli_receipt, 'none');
  assert.strictEqual(records[0].agent_id, world.id);
}, { spawn: true });

eachForm('a SUCCEEDED receipt with unattributed changes is accepted', (world) => {
  writeReceipt(world, { unattributed_paths: ['.claude/artifacts/sessions/log.jsonl'], unattributed_count: 1 });
  assert.strictEqual(stop(world, 'RESULT: DONE'), null);
});

for (const role of ['cli-reviewer', 'codex-reviewer']) {
  eachForm(`a ${role} report without a RESULT line and without a receipt is blocked`, (world) => {
    assert.ok(isBlock(stop(world, 'Verdict: APPROVE\nNo findings.')));
  }, { role });
}

// A Host starts the same agent id again when a stopped agent continues, for
// example after its background launcher ended.

function startedAnHourAgo(world) {
  const file = path.join(sessionsDir(world.repo), 'cli-receipt-gate', `${world.id}.json`);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...state, started_at: Date.now() - 3600000 }));
}

eachForm('an agent that continues is not blocked a second time for the same reason', (world) => {
  assert.ok(isBlock(stop(world, 'RESULT: DONE')));
  for (let turn = 0; turn < 3; turn += 1) {
    assert.ok(start(world).hookSpecificOutput);
    assert.ok(isNotice(stop(world, 'RESULT: DONE')));
  }
});

eachForm('a receipt from before the agent continued stays valid, also for a later answer', (world) => {
  startedAnHourAgo(world);
  age(writeReceipt(world), 1800);
  start(world);
  assert.strictEqual(stop(world, 'RESULT: DONE'), null);
  start(world);
  assert.strictEqual(stop(world, 'The change is in add.js.'), null);
});

eachForm('an agent that ended with BLOCKED and continues may answer without a RESULT line', (world) => {
  assert.strictEqual(stop(world, 'RESULT: BLOCKED\ncodex is missing'), null);
  start(world);
  assert.strictEqual(stop(world, 'The CLI is not installed.'), null);
});

eachForm('an agent that ended with PARTIAL and a failed receipt may answer without a RESULT line', (world) => {
  writeReceipt(world, { status: 'TIMEOUT', exit_code: 124 });
  assert.strictEqual(stop(world, 'RESULT: PARTIAL'), null);
  start(world);
  assert.strictEqual(stop(world, 'Only add.js is done.'), null);
});

eachForm('a new RESULT line wins over the status of the earlier end', (world) => {
  assert.strictEqual(stop(world, 'RESULT: BLOCKED'), null);
  start(world);
  assert.ok(isBlock(stop(world, 'RESULT: DONE')));
  // The refused DONE ends the earlier status: dropping the line does not help.
  assert.ok(isNotice(stop(world, 'The change is done.')));
});

eachForm('a DONE that ends with a message also replaces an earlier BLOCKED', (world) => {
  assert.ok(isBlock(stop(world, 'RESULT: DONE')));
  assert.strictEqual(stop(world, 'RESULT: BLOCKED'), null);
  assert.ok(isNotice(stop(world, 'RESULT: DONE')));
  assert.ok(isNotice(stop(world, 'All done.')));
});

eachForm('a status that cannot be kept does not change the end', (world) => {
  const gate = path.join(sessionsDir(world.repo), 'cli-receipt-gate');
  fs.chmodSync(gate, 0o500);
  try {
    if (process.getuid() !== 0) assert.strictEqual(stop(world, 'RESULT: BLOCKED'), null);
  } finally {
    fs.chmodSync(gate, 0o700);
  }
});

eachForm('a handback from before the agent continued is not read', (world) => {
  startedAnHourAgo(world);
  writeHandback(world, 'RESULT: BLOCKED', new Date(Date.now() - 1800000).toISOString());
  start(world);
  assert.ok(isBlock(stop(world, 'RESULT: DONE')));
});

eachForm('a stop without a start record is not blocked', (world) => {
  const out = stop(world, 'RESULT: DONE');
  assert.ok(isNotice(out), JSON.stringify(out));
}, { started: false });

// --- valid and invalid receipts ---

eachForm('a valid receipt is silent', (world) => {
  writeReceipt(world);
  assert.strictEqual(stop(world, 'RESULT: DONE'), null);
});

eachForm('a valid receipt in another worktree is silent', (world) => {
  const other = `${world.repo}-wt`;
  const git = (...args) => assert.strictEqual(spawnSync('git', ['-C', world.repo, ...args]).status, 0, args.join(' '));
  git('-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-q', '--allow-empty', '-m', 'seed');
  git('worktree', 'add', '-q', '--detach', other);
  try {
    writeReceipt(world, {}, other);
    assert.strictEqual(stop(world, 'RESULT: DONE'), null);
  } finally {
    rmRepo(other);
  }
});

const INVALID = {
  'a sibling with the same role': (world) => writeReceipt(world, { task_id: 'sibling-id' }),
  'an old receipt': (world) => age(writeReceipt(world), 3600),
  'another role': (world) => writeReceipt(world, { effective_role: 'cli-reasoner', requested_role: 'cli-reasoner' }),
  'another provider': (world) => writeReceipt(world, { provider: 'agy' }),
  'another schema': (world) => writeReceipt(world, { schema: 'x.v1' }),
  'a failed run': (world) => writeReceipt(world, { status: 'FAILED', exit_code: 1 }),
  'a non-zero exit code': (world) => writeReceipt(world, { exit_code: 1 }),
  'a text that is not JSON': (world) => {
    writeReceipt(world);
    writeRunFile(world.repo, world.id, 'receipt.json', '{oops');
  },
  'mode 0644': (world) => fs.chmodSync(writeReceipt(world), 0o644),
  'a symlink': (world) => {
    const target = path.join(world.repo, 'real.json');
    fs.writeFileSync(target, JSON.stringify(receiptRecord(world)), { mode: 0o600 });
    const link = writeReceipt(world);
    fs.rmSync(link);
    fs.symlinkSync(target, link);
  },
};

for (const [label, plant] of Object.entries(INVALID)) {
  eachForm(`${label} is not a valid receipt`, (world) => {
    plant(world);
    assert.ok(isBlock(stop(world, 'RESULT: DONE')));
  });
}

// --- the context beside the receipt ---

const BAD_CONTEXT = {
  'no context': (world) => writeReceipt(world, {}, world.repo, null),
  'a context that is a symlink to a good file': (world) => {
    const context = contextBeside(writeReceipt(world));
    const target = path.join(world.repo, 'real-context.json');
    fs.renameSync(context, target);
    fs.symlinkSync(target, context);
  },
  'a context of mode 0644': (world) => fs.chmodSync(contextBeside(writeReceipt(world)), 0o644),
  'a context that is not JSON': (world) => writeReceipt(world, {}, world.repo, '{oops'),
  'a context of another schema': (world) => writeReceipt(world, {}, world.repo, { schema: 'x.v1' }),
  'a field absent in both files': (world) => writeReceipt(world, { attempt_id: undefined }),
  'a CLI that the registry does not permit, in both files': (world) => writeReceipt(world, { provider: 'agy' }),
};

const DIFFERING = {
  task_id: 'other-id', attempt_id: 'attempt-2', provider: 'agy',
  requested_role: 'codex-reasoner', effective_role: 'cli-reasoner',
};
for (const [field, value] of Object.entries(DIFFERING)) {
  BAD_CONTEXT[`a context with another ${field}`] = (world) => writeReceipt(world, {}, world.repo, { [field]: value });
}

for (const [label, plant] of Object.entries(BAD_CONTEXT)) {
  eachForm(`a receipt with ${label} is blocked`, (world) => {
    plant(world);
    assert.ok(isBlock(stop(world, 'RESULT: DONE')));
  });
}

// --- cli-worker and the aliases ---

for (const provider of ['codex', 'agy']) {
  eachForm(`a cli-worker agent is accepted with a receipt of ${provider}`, (world) => {
    writeReceipt(world, { provider });
    assert.strictEqual(stop(world, 'RESULT: DONE'), null);
  }, { role: 'cli-worker' });
}

eachForm('a cli-worker agent is blocked with the receipt of an alias', (world) => {
  writeReceipt(world, { requested_role: 'codex-worker' });
  assert.ok(isBlock(stop(world, 'RESULT: DONE')));
}, { role: 'cli-worker' });

for (const [role, alias] of [['cli-reasoner', 'codex-reasoner'], ['cli-reviewer', 'codex-reviewer']]) {
  eachForm(`a ${role} agent is accepted with a receipt of codex`, (world) => {
    writeReceipt(world);
    assert.strictEqual(stop(world, 'RESULT: DONE'), null);
  }, { role });

  eachForm(`a ${role} agent is blocked with a receipt of agy`, (world) => {
    writeReceipt(world, { provider: 'agy' });
    assert.ok(isBlock(stop(world, 'RESULT: DONE')));
  }, { role });

  eachForm(`a ${role} agent is blocked with the receipt of an alias`, (world) => {
    writeReceipt(world, { requested_role: alias });
    assert.ok(isBlock(stop(world, 'RESULT: DONE')));
  }, { role });
}

for (const [role, provider, other] of [['codex-worker', 'codex', 'agy'], ['agy-worker', 'agy', 'codex'],
  ['codex-reasoner', 'codex', 'agy'], ['codex-reviewer', 'codex', 'agy']]) {
  eachForm(`${role} is accepted with a receipt of ${provider}`, (world) => {
    writeReceipt(world, { provider });
    assert.strictEqual(stop(world, 'RESULT: DONE'), null);
  }, { role });

  eachForm(`${role} is blocked with a receipt of ${other}`, (world) => {
    writeReceipt(world, { provider: other });
    assert.ok(isBlock(stop(world, 'RESULT: DONE')));
  }, { role });

  eachForm(`${role} is blocked with its own name as effective role`, (world) => {
    writeReceipt(world, { effective_role: role });
    assert.ok(isBlock(stop(world, 'RESULT: DONE')));
  }, { role });
}

// --- receipt named by the report ---

eachForm('a receipt that the report names with another task id gives a message, no block', (world) => {
  const file = plantReceipt(world, receiptRecord(world, { task_id: 'ctx-task' }));
  const out = stop(world, `RESULT: DONE\nTimeout budget: 360; receipt=${file}`);
  assert.ok(isNotice(out), JSON.stringify(out));
  assert.strictEqual(logRecords(world)[0].cli_receipt, 'unbound');
});

eachForm('a named receipt with another task id and no context is blocked', (world) => {
  const file = plantReceipt(world, receiptRecord(world, { task_id: 'ctx-task' }), { context: null });
  assert.ok(isBlock(stop(world, `RESULT: DONE\nreceipt=${file}`)));
});

eachForm('a named receipt of another role is blocked', (world) => {
  const file = plantReceipt(world,
    receiptRecord(world, { task_id: 'ctx-task', effective_role: 'codex-reviewer', requested_role: 'codex-reviewer' }));
  assert.ok(isBlock(stop(world, `RESULT: DONE\nreceipt=${file}`)));
});

eachForm('a named path of the own task id outside every worktree is accepted', (world) => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-receipt-out-')));
  try {
    const file = writeReceipt(world, {}, outside);
    assert.strictEqual(stop(world, `RESULT: DONE\nreceipt=\`${file}\``), null);
  } finally {
    rmRepo(outside);
  }
});

eachForm('the block tells how to report a CLI run that the gate did not find', (world) => {
  const { reason } = stop(world, 'RESULT: DONE');
  assert.match(reason, /already ran, do not run it again/);
  assert.match(reason, /absolute path of its receipt\.json/);
  assert.match(reason, /role file gives, "RESULT: PARTIAL" or "RESULT: BLOCKED"/);
});

const NAMED_FORMS = {
  'after receipt=': (file) => `receipt=${file}`,
  'after receipt= with text behind it': (file) => `Timeout budget: 360s; receipt=${file} (mode 0600)`,
  'between backticks': (file) => `Receipt: \`${file}\`, done`,
  'between double quotes': (file) => `Receipt: "${file}"`,
};
for (const [label, line] of Object.entries(NAMED_FORMS)) {
  eachForm(`a named path with spaces, commas and brackets is read ${label}`, (world) => {
    withOutside((outside) => {
      const other = path.join(outside, 'my repo, [a] (b); c');
      const file = writeReceipt(world, {}, other);
      assert.strictEqual(stop(world, `RESULT: DONE\n${line(file)}`), null);
    });
  });
}

// --- report status ---

eachForm('RESULT: BLOCKED ends without a check', (world) => {
  assert.strictEqual(stop(world, 'RESULT: BLOCKED\ncodex is missing'), null);
});

eachForm('the template line with all statuses is not a BLOCKED report', (world) => {
  assert.ok(isBlock(stop(world, 'RESULT: DONE | PARTIAL | BLOCKED')));
});

eachForm('PARTIAL accepts a receipt of the task id with any status', (world) => {
  writeReceipt(world, { status: 'TIMEOUT', exit_code: 124 });
  assert.strictEqual(stop(world, 'RESULT: PARTIAL'), null);
});

eachForm('PARTIAL without a receipt is blocked', (world) => {
  assert.ok(isBlock(stop(world, 'RESULT: PARTIAL')));
});

function writeHandback(world, message, timestamp = new Date().toISOString()) {
  const entry = {
    type: 'assistant', timestamp,
    message: { model: 'claude-x', content: [{ type: 'tool_use', name: 'SubagentHandback', input: { message } }] },
  };
  fs.writeFileSync(world.child, `${JSON.stringify(entry)}\n`);
}

eachForm('RESULT is read from a SubagentHandback call', (world) => {
  writeHandback(world, 'RESULT: BLOCKED\nno codex');
  assert.strictEqual(stop(world, 'Report handed back.'), null);
});

eachForm('a handback of an earlier run of the agent is not read', (world) => {
  writeHandback(world, 'RESULT: BLOCKED', new Date(Date.now() - 3600000).toISOString());
  assert.ok(isBlock(stop(world, 'RESULT: DONE')));
});

// --- running CLI ---

function writeContext(world, timeoutSecs) {
  return writeRunFile(world.repo, world.id, 'context.json', { task_id: world.id, timeout_secs: timeoutSecs });
}

eachForm('a running CLI blocks once with the reason to wait, then once more when it gave no receipt', (world) => {
  const context = writeContext(world, 360);
  const wait = stop(world, 'RESULT: DONE');
  assert.ok(isBlock(wait) && /[Ww]ait for the launcher/.test(wait.reason), JSON.stringify(wait));
  age(context, 3600);
  const missing = stop(world, 'RESULT: DONE');
  assert.ok(isBlock(missing) && !/[Ww]ait for the launcher/.test(missing.reason), JSON.stringify(missing));
  assert.ok(isNotice(stop(world, 'RESULT: DONE')));
});

eachForm('a CLI that stays running is blocked once only', (world) => {
  writeContext(world, 360);
  assert.ok(isBlock(stop(world, 'RESULT: DONE')));
  assert.ok(isNotice(stop(world, 'RESULT: DONE')));
});

eachForm('a context past its time-out counts as no receipt', (world) => {
  age(writeContext(world, 360), 3600);
  const out = stop(world, 'RESULT: DONE');
  assert.ok(isBlock(out) && !/[Ww]ait for the launcher/.test(out.reason), JSON.stringify(out));
});

// --- interruptions and errors ---

eachForm('an API error stop is silent', (world) => {
  assert.strictEqual(stop(world, 'API Error: 500 internal'), null);
});

eachForm('a synthetic rate limit entry in the transcript is silent', (world) => {
  fs.writeFileSync(world.child, `${JSON.stringify({
    type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: "You've hit your weekly limit" }] },
  })}\n`);
  assert.strictEqual(stop(world, ''), null);
});

eachForm('a hook error never blocks', (world) => {
  const gate = path.join(sessionsDir(world.repo), 'cli-receipt-gate');
  fs.rmSync(gate, { recursive: true });
  fs.writeFileSync(gate, 'not a directory');
  assert.strictEqual(start(world), null);
  assert.ok(!isBlock(stop(world, 'RESULT: DONE')));
}, { spawn: true });

eachForm('a state that cannot be written does not block', (world) => {
  const file = path.join(sessionsDir(world.repo), 'cli-receipt-gate', `${world.id}.json`);
  const gate = path.dirname(file);
  fs.chmodSync(gate, 0o500);
  try {
    if (process.getuid() !== 0) assert.ok(!isBlock(stop(world, 'RESULT: DONE')));
  } finally {
    fs.chmodSync(gate, 0o700);
  }
}, { spawn: true });

test('a payload that is not JSON exits 0 with no output', () => {
  const res = spawnSync(process.execPath, [HOOK], { input: 'nope', encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout, '');
});

// --- file writes of a CLI role (PreToolUse) ---

function writePayload(world, file, over = {}) {
  const grok = !world.form.projectEnv;
  return {
    hook_event_name: 'PreToolUse', cwd: world.repo, agent_type: world.type,
    tool_name: grok ? 'write' : 'Write', tool_input: { file_path: file, content: 'x' },
    // Grok Build sends no agent_id here, and adds resolvedPath.
    ...(grok ? { toolName: 'write', resolvedPath: path.resolve(world.repo, file) } : { agent_id: world.id }),
    ...over,
  };
}

const refused = (world, file, over) => Boolean(invoke(world, writePayload(world, file, over))?.deny);

// Runs fn with a fresh directory that is in no work tree.
function withOutside(fn) {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-receipt-out-')));
  try {
    fn(outside);
  } finally {
    rmRepo(outside);
  }
}

for (const role of ['cli-worker', 'codex-worker', 'cli-reasoner', 'cli-reviewer', 'codex-reasoner', 'codex-reviewer', 'agy-worker']) {
  eachForm(`a write to a tracked file is refused for ${role}`, (world) => {
    const file = path.join(world.repo, 'tracked.js');
    fs.writeFileSync(file, 'x');
    assert.strictEqual(spawnSync('git', ['-C', world.repo, 'add', 'tracked.js']).status, 0);
    assert.ok(refused(world, file));
  }, { role, started: false });
}

eachForm('a write to a new file is refused, also in new directories and by a relative path', (world) => {
  assert.ok(refused(world, path.join(world.repo, 'new.js')));
  assert.ok(refused(world, path.join(world.repo, 'a', 'b', 'new.js')));
  assert.ok(refused(world, 'relative.js'));
  assert.ok(refused(world, path.join(world.repo, '.claude', 'settings.json')));
}, { started: false });

eachForm('a write through .. out of the artifacts directory is refused', (world) => {
  assert.ok(refused(world, `${world.repo}/.claude/artifacts/run/../../../src.js`));
}, { started: false });

eachForm('a write through a symlink into a work tree is refused', (world) => {
  withOutside((outside) => {
    fs.symlinkSync(world.repo, path.join(outside, 'dir-link'));
    assert.ok(refused(world, path.join(outside, 'dir-link', 'src.js')));
    fs.symlinkSync(path.join(world.repo, 'not-there.js'), path.join(outside, 'file-link'));
    assert.ok(refused(world, path.join(outside, 'file-link')));
    const run = path.join(world.repo, '.claude', 'artifacts', 'run');
    fs.mkdirSync(run, { recursive: true });
    fs.symlinkSync(world.repo, path.join(run, 'back'));
    assert.ok(refused(world, path.join(run, 'back', 'src.js')));
  });
}, { started: false });

eachForm('a write to the run directory or outside a work tree is allowed', (world) => {
  const run = path.join(world.repo, '.claude', 'artifacts', 'cli-dispatch', `${world.id}-attempt-1`);
  assert.strictEqual(invoke(world, writePayload(world, path.join(run, 'prompt.txt'))), null);
  withOutside((outside) => assert.strictEqual(invoke(world, writePayload(world, path.join(outside, 'scope.json'))), null));
  assert.ok(!fs.existsSync(path.join(world.repo, '.claude')), 'the check keeps no state');
}, { started: false });

eachForm('another agent type and the main session see no output', (world) => {
  const file = path.join(world.repo, 'src.js');
  assert.strictEqual(invoke(world, writePayload(world, file, { agent_type: 'dhpk:fast-worker' })), null);
  assert.strictEqual(invoke(world, writePayload(world, file, { agent_type: undefined, agent_id: undefined })), null);
}, { started: false });

for (const [label, form] of Object.entries(FORMS)) {
  test(`the script refuses a write with exit 2 and the reason on stderr [${label}]`, () => {
    const world = makeWorld(form, 'codex-worker');
    try {
      const run = (file) => spawnSync(process.execPath, [HOOK], {
        input: JSON.stringify(writePayload(world, file)), encoding: 'utf8',
      });
      const denied = run(path.join(world.repo, 'src.js'));
      assert.strictEqual(denied.status, 2, denied.stdout + denied.stderr);
      assert.match(denied.stderr, /only through its CLI launcher/);
      const allowed = run(path.join(world.repo, '.claude', 'artifacts', 'prompt.txt'));
      assert.deepStrictEqual([allowed.status, allowed.stdout, allowed.stderr], [0, '', '']);
    } finally {
      rmRepo(world.repo);
    }
  });
}

eachForm('a write payload without a usable path is not blocked', (world) => {
  assert.strictEqual(invoke(world, writePayload(world, '', { resolvedPath: undefined })), null);
  assert.strictEqual(invoke(world, writePayload(world, 'x', { tool_input: {}, resolvedPath: undefined })), null);
}, { started: false });

// --- agreement with subagent-stop-verify.sh ---

const SAMPLES = [
  "You've hit your 5-hour limit", "You've hit your weekly limit", "You've hit your limit",
  "You've hit your session limit", 'Please run /login', 'API Error: 401 x', 'API Error: 403', 'API Error: 429',
  'API Error: 529 overloaded', 'Credit balance is too low', 'Prompt is too long',
  'API Error: 400', 'RESULT: DONE', 'No response requested.', `API Error: 500 ${'x'.repeat(500)}`,
];

test('the interruption list agrees with subagent-stop-verify.sh on the same messages', () => {
  for (const sample of SAMPLES) {
    const world = makeWorld(FORMS['claude-code'], 'codex-worker');
    try {
      const res = runHook('subagent-stop-verify.sh', {
        payload: { agent_type: world.type, agent_id: 'a1', last_assistant_message: sample },
        projectDir: world.repo,
      });
      assert.strictEqual(res.status, 0, res.stderr);
      const [record] = logRecords(world);
      start(world);
      // The gate does not check an interrupted stop, and blocks every other one here.
      assert.strictEqual(stop(world, sample) === null, record.interrupted, sample.slice(0, 40));
    } finally {
      rmRepo(world.repo);
    }
  }
});

// --- the real launcher ---

const launcherAccepted = (role) => () => {
  const world = makeWorld(FORMS['claude-code'], role);
  const bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-receipt-bin-')));
  try {
    start(world);
    fs.writeFileSync(path.join(bin, 'codex'), [
      '#!/bin/sh',
      'while [ "$#" -gt 0 ]; do [ "$1" = --output-last-message ] && out="$2"; shift; done',
      'cat >/dev/null',
      'echo "fake report" > "$out"',
      '',
    ].join('\n'), { mode: 0o755 });
    const runDir = path.join(world.repo, '.claude', 'artifacts', 'cli-dispatch', `${world.id}-attempt-1`);
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const prompt = path.join(runDir, 'prompt.txt');
    const scope = path.join(runDir, 'scope.json');
    fs.writeFileSync(prompt, 'bounded task');
    fs.writeFileSync(scope, JSON.stringify({
      artifact_root: runDir, receipt_path: path.join(runDir, 'receipt.json'),
      context_path: path.join(runDir, 'context.json'), assigned_files: [], report_only: true,
      runtime_path: `${bin}:/usr/bin`,
    }));
    const env = { ...process.env, DHPK_DISPATCH_GLOBAL_SETTINGS: path.join(bin, 'none.json'), CLAUDE_PROJECT_DIR: world.repo };
    const res = spawnSync(process.execPath, [LAUNCHER,
      '--dispatching-agent', 'claude-code', '--execution-provider', 'codex',
      '--requested-role', role, '--mode', 'workspace-write',
      '--task-id', world.id, '--attempt-id', 'attempt-1', '--workdir', world.repo,
      '--prompt', prompt, '--scope', scope,
    ], { env, encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.strictEqual(stop(world, 'RESULT: DONE'), null);
  } finally {
    rmRepo(bin);
    rmRepo(world.repo);
  }
};

for (const role of ['codex-worker', 'cli-worker']) {
  test(`the receipt that the real launcher writes with a fake CLI is accepted for ${role}`, launcherAccepted(role));
}

run('cli-receipt-gate');
