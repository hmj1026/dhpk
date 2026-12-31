'use strict';

// Exercise dispatch-telemetry-report against synthetic session logs only.
// Every id, timestamp, model and sentinel string below is fabricated; no real
// session log, prompt, or project name is read or committed.
const fs = require('node:fs');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'dispatch-telemetry-report.js');
const { buildReport, main, modelMatches, PRICE_TABLE } = require(SCRIPT);

const PROMPT_SENTINEL = 'SENTINEL-PROMPT-BODY-DO-NOT-LEAK';
const DESCRIPTION_SENTINEL = 'SENTINEL-DESCRIPTION-DO-NOT-LEAK';

function mkdtemp() {
  return makeTempDir('dhpk-telemetry-');
}

function writeJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`);
}

function assistant({ ts, model, effort, usage, tools = [], id }) {
  return {
    type: 'assistant',
    timestamp: ts,
    effort,
    requestedModel: model,
    message: {
      id: id || `msg-${ts}`,
      model,
      usage: usage || { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      content: tools.map((name, i) => ({ type: 'tool_use', id: `tu-${ts}-${i}`, name, input: { x: PROMPT_SENTINEL } })),
    },
  };
}

// A dispatch whose transcript holds one assistant turn.
const one = (id, agentType, ts, model, effort, { tools, usage, ...extra } = {}) => ({
  id, agentType, ...extra, records: [assistant({ ts, model, effort, tools, usage })],
});

const FABLE = 'claude-fable-5-1';
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
const arch = (id, ts, extra) => one(id, 'architect', ts, FABLE, 'low', extra);

function agentsDirOf(specs) {
  const dir = path.join(mkdtemp(), 'agents');
  fs.mkdirSync(dir);
  for (const [name, model, effort] of specs) fs.writeFileSync(path.join(dir, `${name}.md`), `---\nname: ${name}\nmodel: ${model}\neffort: ${effort}\n---\nbody\n`);
  return dir;
}

const makeAgentsDir = () => agentsDirOf([['architect', 'fable', 'low'], ['fast-worker', 'sonnet', 'medium']]);

// One session with the given dispatches. Each dispatch:
// { id, agentType, isBuiltIn, callModel, callEffort, records, trigger, toolUseId }
function makeSession(root, { project = '-fake-project-a', session = 'session-0001', dispatches = [], parentExtra = [], skipParent = false, parentTurn = null }) {
  const parent = [];
  for (const d of dispatches) {
    if (d.trigger) parent.push(d.trigger);
    const input = { subagent_type: d.agentType, description: DESCRIPTION_SENTINEL, prompt: PROMPT_SENTINEL };
    if (d.callModel) input.model = d.callModel;
    if (d.callEffort) input.effort = d.callEffort;
    parent.push({
      type: 'assistant',
      timestamp: d.callTs || d.records[0].timestamp,
      message: { id: `pm-${d.id}`, ...parentTurn, content: [{ type: 'tool_use', id: `toolu-${d.id}`, name: 'Agent', input }] },
    });
    const subDir = path.join(root, project, session, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, `agent-${d.id}.meta.json`), JSON.stringify({
      agentType: d.agentType, isBuiltIn: Boolean(d.isBuiltIn), description: DESCRIPTION_SENTINEL,
      ...(d.noToolUseId ? {} : { toolUseId: `toolu-${d.id}` }), ...(d.callModel ? { model: d.callModel } : {}),
      ...(d.metaEffort ? { effort: d.metaEffort } : {}),
    }));
    if (!d.noTranscript) writeJsonl(path.join(subDir, `agent-${d.id}.jsonl`), d.records);
  }
  if (!skipParent) writeJsonl(path.join(root, project, `${session}.jsonl`), [...parent, ...parentExtra]);
}

const env = () => ({ root: mkdtemp(), agentsDir: makeAgentsDir() });

// The report in this process, which saves a Node start for each call. The time zone comes from the
// environment, so it is set for the call and then put back.
function cli(args, env = {}) {
  const output = { stdout: '', stderr: '' };
  const sink = (name) => ({ write: (text) => { output[name] += text; } });
  const saved = Object.keys(env).map((key) => [key, process.env[key]]);
  Object.assign(process.env, env);
  try {
    const status = main(args, { stdout: sink('stdout'), stderr: sink('stderr') });
    return { status, signal: null, ...output };
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// The script as a program: for its exit status, and for a preload that must not reach this process.
function cliProgram(args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

function findAgent(report, agentType, model, effort) {
  return report.byAgent.find((e) => e.agentType === agentType && e.model === model && e.effort === effort);
}

test('normal dispatch: counts agentType x model@effort, sums tokens, prices from the declared table', () => {
  const { root, agentsDir } = env();
  makeSession(root, {
    dispatches: [
      { id: 'a1', agentType: 'architect', records: [
        assistant({ ts: '2026-11-05T01:00:00Z', model: FABLE, effort: 'low' }),
        assistant({ ts: '2026-11-05T01:01:00Z', model: FABLE, effort: 'low', usage: { input_tokens: 2000, output_tokens: 100 } }),
      ] },
      arch('a2', '2026-11-05T02:00:00Z'),
    ],
  });
  const report = buildReport({ root, agentsDir });
  const entry = findAgent(report, 'architect', FABLE, 'low');
  assert.ok(entry, 'architect fable@low group present');
  assert.strictEqual(entry.count, 2);
  fields(entry.usage, { inputTokens: 4000, outputTokens: 1100 });
  // 4000 in * $10/M + 1100 out * $50/M = 0.04 + 0.055
  assert.ok(Math.abs(entry.estimatedCost - 0.095) < 1e-9, `cost ${entry.estimatedCost}`);
  assert.deepStrictEqual(report.mismatches, []);
  assert.strictEqual(report.skipped.total, 0);
  assert.match(PRICE_TABLE.verifiedOn, /^\d{4}-\d{2}-\d{2}$/);
});

test('call-time upgrades move to escalations while downgrades and unoverridden deviations stay in mismatches', () => {
  const { root, agentsDir } = env();
  makeSession(root, {
    dispatches: [
      one('o1', 'dhpk:architect', '2026-11-05T01:00:00Z', OPUS, 'high', { callModel: 'opus', callEffort: 'high' }),
      one('o2', 'dhpk:fast-worker', '2026-11-05T01:10:00Z', SONNET, 'medium'),
      one('o3', 'dhpk:fast-worker', '2026-11-05T01:20:00Z', HAIKU, 'medium', { callModel: 'haiku' }),
    ],
  });
  const report = buildReport({ root, agentsDir });
  assert.deepStrictEqual(report.callOverrides, { total: 3, withModel: 2, withEffort: 1 });
  assert.strictEqual(report.mismatches.length, 2);
  const arch = report.mismatches.find((m) => m.agentType === 'dhpk:architect');
  fields(arch, {
    declaredModel: 'fable', declaredEffort: 'low', actualModel: OPUS, actualEffort: 'high', fields: ['model'], callModel: 'opus', callEffort: 'high',
  });
  const worker = report.mismatches.find((m) => m.agentType === 'dhpk:fast-worker');
  assert.deepStrictEqual(worker.fields, ['model']);
  assert.strictEqual(report.escalations.dispatches.length, 1);
  fields(report.escalations.dispatches[0], { agentId: 'o1', fields: ['effort'], declaredEffort: 'low', actualEffort: 'high', callEffort: 'high' });
});

test('built-in agent with callModel override is "no declared tier", not a mismatch; unpriced model is "unknown", not 0', () => {
  const { root, agentsDir } = env();
  makeSession(root, {
    dispatches: [one('e1', 'Explore', '2026-11-05T01:00:00Z', 'claude-unpriced-9-9', 'medium', { callModel: 'claude-unpriced-9-9', isBuiltIn: true })],
  });
  const report = buildReport({ root, agentsDir });
  fields(report, { mismatches: [], noDeclaredTier: 1 });
  const entry = findAgent(report, 'Explore', 'claude-unpriced-9-9', 'medium');
  assert.strictEqual(entry.estimatedCost, 'unknown');
  const text = cli(['--root', root, '--agents-dir', agentsDir]).stdout;
  assert.match(text, /unknown/);
});

test('corrupt JSON, missing transcript, and missing root are counted as skipped and do not abort', () => {
  const { root, agentsDir } = env();
  makeSession(root, {
    dispatches: [
      { id: 'g1', agentType: 'architect', records: [assistant({ ts: '2026-11-05T01:00:00Z', model: FABLE, effort: 'low' }), '{not json'] },
      arch('g2', '2026-11-05T01:00:00Z', { noTranscript: true }),
    ],
  });
  const subDir = path.join(root, '-fake-project-a', 'session-0001', 'subagents');
  fs.writeFileSync(path.join(subDir, 'agent-g3.meta.json'), '{broken');
  const report = buildReport({ root, agentsDir });
  assert.strictEqual(findAgent(report, 'architect', FABLE, 'low').count, 1);
  fields(report.skipped, { missingTranscript: 1, corruptJson: 2, missingRoot: 0, total: 3 });

  const absent = buildReport({ root: path.join(root, 'does-not-exist'), agentsDir });
  fields(absent.skipped, { missingRoot: 1, total: 1 });
  assert.deepStrictEqual(absent.byAgent, []);
  const text = cli(['--root', path.join(root, 'does-not-exist'), '--agents-dir', agentsDir]);
  assert.strictEqual(text.status, 0);
  assert.match(text.stdout, /skipped/i);
});

test('time window: date-only bounds are local-timezone days, until is inclusive of the whole day', () => {
  const { root, agentsDir } = env();
  // 2026-11-03T16:30Z is 2026-11-04 00:30 in UTC+8 but still 2026-11-03 in UTC.
  makeSession(root, { dispatches: [arch('t1', '2026-11-03T16:30:00Z')] });
  const count = (env, args) => {
    const r = cli(['--root', root, '--agents-dir', agentsDir, '--json', ...args], env);
    assert.strictEqual(r.status, 0, r.stderr);
    const entry = JSON.parse(r.stdout).byAgent.find((e) => e.agentType === 'architect');
    return entry ? entry.count : 0;
  };
  assert.strictEqual(count({ TZ: 'Asia/Taipei' }, ['--since', '2026-11-04', '--until', '2026-11-04']), 1);
  assert.strictEqual(count({ TZ: 'UTC' }, ['--since', '2026-11-04', '--until', '2026-11-04']), 0);
  assert.strictEqual(count({ TZ: 'UTC' }, ['--since', '2026-11-03', '--until', '2026-11-03']), 1);
  // Explicit offsets and Z are absolute and ignore TZ.
  assert.strictEqual(count({ TZ: 'America/Los_Angeles' }, ['--since', '2026-11-04T00:00:00+08:00', '--until', '2026-11-04T23:59:59+08:00']), 1);
  assert.strictEqual(count({ TZ: 'Asia/Taipei' }, ['--since', '2026-11-03T16:30:01Z']), 0);
});

test('time window: since is inclusive, datetime until is inclusive, next day midnight is excluded', () => {
  const { root, agentsDir } = env();
  makeSession(root, { dispatches: [arch('b1', '2026-11-05T00:00:00Z'), arch('b2', '2026-11-06T00:00:00Z')] });
  const n = (since, until) => {
    const report = buildReport({ root, agentsDir, since, until });
    const entry = report.byAgent.find((e) => e.agentType === 'architect');
    return entry ? entry.count : 0;
  };
  assert.strictEqual(n('2026-11-05T00:00:00Z', '2026-11-05T00:00:00Z'), 1);
  assert.strictEqual(n('2026-11-05T00:00:01Z', undefined), 1);
  assert.strictEqual(n('2026-11-05T00:00:00Z', '2026-11-05T23:59:59Z'), 1);
  assert.strictEqual(n('2026-11-05T00:00:00Z', '2026-11-06T00:00:00Z'), 2);
  assert.throws(() => buildReport({ root, agentsDir, since: 'not-a-date' }), /since/);
});

test('callOverrides honour the time window and project filter', () => {
  const { root, agentsDir } = env();
  makeSession(root, { project: '-fake-project-a', dispatches: [arch('p1', '2026-11-05T01:00:00Z', { callEffort: 'low' })] });
  makeSession(root, { project: '-fake-project-b', dispatches: [arch('p2', '2026-11-05T01:00:00Z'), arch('p3', '2026-12-05T01:00:00Z')] });
  const all = buildReport({ root, agentsDir, until: '2026-11-30T00:00:00Z' });
  assert.deepStrictEqual(all.callOverrides, { total: 2, withModel: 0, withEffort: 1 });
  const onlyB = buildReport({ root, agentsDir, project: 'project-b', until: '2026-11-30T00:00:00Z' });
  assert.deepStrictEqual(onlyB.callOverrides, { total: 1, withModel: 0, withEffort: 0 });
});

test('general-purpose: deterministic tool buckets, actual model, trigger source, haikuEdits', () => {
  const { root, agentsDir } = env();
  const command = (ts, name) => ({
    type: 'user',
    timestamp: ts,
    message: { role: 'user', content: `<command-name>${name}</command-name> ${PROMPT_SENTINEL}` },
  });
  makeSession(root, {
    dispatches: [
      one('gp1', 'general-purpose', '2026-11-05T01:00:00Z', HAIKU, 'medium', { isBuiltIn: true, trigger: skillTrigger('2026-11-05T00:50:00Z', 'fake-skill'), tools: ['Read', 'Edit'] }),
      one('gp2', 'general-purpose', '2026-11-05T02:00:00Z', SONNET, 'medium', { isBuiltIn: true, trigger: command('2026-11-05T01:50:00Z', '/fake-command'), tools: ['Read', 'Bash'] }),
      one('gp3', 'general-purpose', '2026-11-05T03:00:00Z', SONNET, 'medium', { isBuiltIn: true, tools: ['Grep', 'Read'] }),
      one('gp4', 'general-purpose', '2026-11-05T04:00:00Z', SONNET, 'medium', { isBuiltIn: true, tools: ['Write'] }),
    ],
  });
  // A session that never started a skill or command: trigger is not determinable.
  makeSession(root, {
    session: 'session-0002',
    dispatches: [one('gp5', 'general-purpose', '2026-11-05T05:00:00Z', SONNET, 'medium', { isBuiltIn: true, tools: ['Read'] })],
  });
  const gp = buildReport({ root, agentsDir }).generalPurpose;
  fields(gp, { total: 5, buckets: { edits: 2, commandsOnly: 1, readOnly: 2 }, byModel: { [HAIKU]: 1, [SONNET]: 4 }, haikuEdits: 1 });
  assert.strictEqual(gp.byTrigger['skill:fake-skill'], 1);
  // The most recently started skill/command before the call wins, so gp3 and gp4 inherit the command.
  assert.strictEqual(gp.byTrigger['command:/fake-command'], 3);
  assert.strictEqual(gp.byTrigger.unknown, 1);
});

test('general-purpose edit paths distinguish scratch writes from project edits', () => {
  const cases = [
    { inputs: [['Write', { file_path: '/tmp/SENTINEL-PRIVATE/file' }], ['Edit', { file_path: '/home/test/.claude/projects/session/scratchpad/note' }], ['MultiEdit', { file_path: '/.scratch/note' }], ['NotebookEdit', { notebook_path: '/tmp/note.ipynb' }]], edits: 0 },
    { inputs: [['Edit', { file_path: '/project/code.js' }]], edits: 1 },
    { inputs: [['Write', { file_path: '/tmp/note' }], ['NotebookEdit', { notebook_path: '/project/note.ipynb' }]], edits: 1 },
    { inputs: [['Edit', {}]], edits: 1 },
    { inputs: [['Write', { file_path: '/tmp/../project/code.js' }]], edits: 1 },
    { inputs: [['Write', { file_path: '/tmp' }]], edits: 1 },
  ];
  for (const [index, fixture] of cases.entries()) {
    const { root, agentsDir } = env();
    const record = assistant({ ts: '2026-11-05T01:00:00Z', model: HAIKU, effort: 'medium' });
    record.message.content = fixture.inputs.map(([name, input], i) => ({ type: 'tool_use', id: `tool-${i}`, name, input }));
    makeSession(root, { dispatches: [{ id: `fixture${index}`, agentType: 'general-purpose', isBuiltIn: true, records: [record] }] });
    const gp = buildReport({ root, agentsDir }).generalPurpose;
    assert.strictEqual(gp.buckets.edits, fixture.edits, `case ${index} edits`);
    assert.strictEqual(gp.haikuEdits, fixture.edits, `case ${index} haikuEdits`);
    for (const args of [[], ['--json']]) {
      const result = cli(['--root', root, '--agents-dir', agentsDir, ...args]);
      assert.strictEqual(result.status, 0);
      assert.ok(!result.stdout.includes('SENTINEL-PRIVATE'), 'path leaked');
    }
  }
});

test('--json output is valid JSON with the documented shape and never leaks prompt or description text', () => {
  const { root, agentsDir } = env();
  makeSession(root, { dispatches: [one('j1', 'dhpk:architect', '2026-11-05T01:00:00Z', OPUS, 'low', { callModel: 'opus', tools: ['Read'] })] });
  const json = cli(['--root', root, '--agents-dir', agentsDir, '--json']);
  assert.strictEqual(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  for (const key of ['byAgent', 'callOverrides', 'mismatches', 'escalations', 'generalPurpose', 'skipped']) {
    assert.ok(Object.prototype.hasOwnProperty.call(report, key), `missing ${key}`);
  }
  for (const key of ['agentType', 'model', 'effort', 'count', 'usage', 'estimatedCost']) {
    assert.ok(Object.prototype.hasOwnProperty.call(report.byAgent[0], key), `byAgent missing ${key}`);
  }
  for (const key of ['buckets', 'byTrigger', 'haikuEdits', 'builtinCommand', 'roleCandidates']) {
    assert.ok(Object.prototype.hasOwnProperty.call(report.generalPurpose, key), `generalPurpose missing ${key}`);
  }
  const text = cli(['--root', root, '--agents-dir', agentsDir]);
  assert.strictEqual(text.status, 0, text.stderr);
  for (const out of [json.stdout, text.stdout, text.stderr]) {
    assert.ok(!out.includes(PROMPT_SENTINEL), 'prompt leaked');
    assert.ok(!out.includes(DESCRIPTION_SENTINEL), 'description leaked');
  }
  assert.match(text.stdout, /claude-opus-5-5@low/);
});

test('invalid CLI arguments exit 64 with a descriptive message', () => {
  const r = cliProgram(['--since', 'garbage']);
  assert.strictEqual(r.status, 64);
  assert.match(r.stderr, /since/);
});

test('streaming reader: lines larger than a read chunk with multibyte text are parsed intact', () => {
  const { root, agentsDir } = env();
  const big = assistant({ ts: '2026-11-05T01:00:00Z', model: FABLE, effort: 'low' });
  big.padding = '漢字🙂'.repeat(60000); // ~600 KB on one line, crosses many 64 KB chunks
  makeSession(root, { dispatches: [{ id: 'big1', agentType: 'architect', records: [big] }] });
  const report = buildReport({ root, agentsDir });
  assert.strictEqual(findAgent(report, 'architect', FABLE, 'low').count, 1);
  assert.strictEqual(report.skipped.total, 0);
});

test('files whose mtime is older than --since are not opened', () => {
  const { root, agentsDir } = env();
  makeSession(root, { dispatches: [arch('m1', '2026-11-05T01:00:00Z'), arch('m2', '2026-11-05T02:00:00Z')] });
  const old = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(path.join(root, '-fake-project-a', 'session-0001', 'subagents', 'agent-m2.jsonl'), old, old);
  const report = buildReport({ root, agentsDir, since: '2026-11-01' });
  assert.strictEqual(findAgent(report, 'architect', FABLE, 'low').count, 1);
  assert.strictEqual(report.skipped.total, 0, 'mtime pruning is not a skip');
  assert.strictEqual(findAgent(buildReport({ root, agentsDir }), 'architect', FABLE, 'low').count, 2);
});

test('skipped is never silent: missingParent, unreadable, undated Agent calls, noAssistantTurn split from missingTranscript', () => {
  const { root, agentsDir } = env();
  makeSession(root, { session: 'session-noparent', skipParent: true, dispatches: [arch('np1', '2026-11-05T01:00:00Z')] });
  makeSession(root, {
    session: 'session-empty',
    dispatches: [
      { id: 'na1', agentType: 'architect', records: [{ type: 'user', timestamp: '2026-11-05T01:00:00Z', message: { role: 'user', content: 'x' } }] },
      arch('mt1', '2026-11-05T01:00:00Z', { noTranscript: true }),
    ],
    parentExtra: [{
      type: 'assistant',
      timestamp: 'not-a-time',
      message: { id: 'pm-bad', content: [{ type: 'tool_use', id: 'toolu-bad', name: 'Agent', input: { subagent_type: 'architect' } }] },
    }],
  });
  const noWindow = buildReport({ root, agentsDir });
  fields(noWindow.skipped, { missingParent: 1, noAssistantTurn: 1, missingTranscript: 1, undated: 0 });
  assert.strictEqual(noWindow.callOverrides.total, 3, 'without a window the undated call is still an Agent call');
  const windowed = buildReport({ root, agentsDir, since: '2026-11-01' });
  assert.strictEqual(windowed.skipped.undated, 1);
  assert.strictEqual(windowed.callOverrides.total, 2);
  assert.strictEqual(windowed.skipped.total,
    windowed.skipped.missingParent + windowed.skipped.noAssistantTurn + windowed.skipped.missingTranscript + windowed.skipped.undated);
  assert.match(cli(['--root', root, '--agents-dir', agentsDir]).stdout, /missing parent 1/);
});

test('unreadable directories are counted, not treated as empty', () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return; // root ignores chmod
  const { root, agentsDir } = env();
  makeSession(root, { dispatches: [arch('u1', '2026-11-05T01:00:00Z')] });
  const subDir = path.join(root, '-fake-project-a', 'session-0001', 'subagents');
  fs.chmodSync(subDir, 0o000);
  try {
    const report = buildReport({ root, agentsDir });
    fields(report.skipped, { unreadable: 1, total: 1 });
  } finally {
    fs.chmodSync(subDir, 0o755);
  }
});

test('names from logs are sanitized; trigger commands only come from harness invocation records', () => {
  const { root, agentsDir } = env();
  const userText = (ts, content, extra = {}) => ({ type: 'user', timestamp: ts, message: { role: 'user', content }, ...extra });
  makeSession(root, {
    session: 's-real',
    dispatches: [
      one('r1', 'general-purpose', '2026-11-05T01:00:00Z', SONNET, 'medium', { trigger: userText('2026-11-05T00:50:00Z', '<command-message>real</command-message>\n<command-name>/real-cmd</command-name>') }),
    ],
  });
  makeSession(root, {
    session: 's-triggers',
    dispatches: [
      one('r2', 'general-purpose', '2026-11-05T01:00:00Z', SONNET, 'medium', { trigger: userText('2026-11-05T00:50:00Z', `please look at this <command-name>/pasted</command-name> ${PROMPT_SENTINEL}`) }),
    ],
  });
  makeSession(root, {
    session: 's-meta',
    dispatches: [
      one('r3', 'general-purpose', '2026-11-05T01:00:00Z', SONNET, 'medium', { trigger: userText('2026-11-05T00:50:00Z', '<command-name>/metaonly</command-name>', { isMeta: true }) }),
    ],
  });
  makeSession(root, {
    session: 's-badskill',
    dispatches: [
      one('r4', 'general-purpose', '2026-11-05T01:00:00Z', SONNET, 'medium', { trigger: skillTrigger('2026-11-05T00:50:00Z', 'bad skill name with spaces') }),
    ],
  });
  makeSession(root, { session: 's-badnames', dispatches: [one('r5', 'evil agent\nname', '2026-11-05T01:00:00Z', 'model with space', 'x'.repeat(200))] });
  const report = buildReport({ root, agentsDir });
  const triggers = report.generalPurpose.byTrigger;
  assert.strictEqual(triggers['command:/real-cmd'], 1);
  assert.strictEqual(triggers['skill:other'], 1);
  assert.strictEqual(triggers.unknown, 2, 'pasted and isMeta command text are ignored');
  assert.ok(!JSON.stringify(report).includes('pasted'));
  assert.ok(!JSON.stringify(report).includes('metaonly'));
  const entry = report.byAgent.find((e) => e.agentType === 'other');
  assert.ok(entry, 'unsafe agentType bucketed as other');
  fields(entry, { model: 'other', effort: 'other', estimatedCost: 'unknown' });
  assert.ok(!JSON.stringify(report).includes('evil'));
});

test('a meta without toolUseId is counted and its trigger is unknown', () => {
  const { root, agentsDir } = env();
  makeSession(root, {
    dispatches: [
      one('nt1', 'general-purpose', '2026-11-05T01:00:00Z', SONNET, 'medium', { noToolUseId: true, trigger: { type: 'assistant', timestamp: '2026-11-05T00:50:00Z', message: { id: 'sk', content: [{ type: 'tool_use', id: 'sk', name: 'Skill', input: { skill: 'fake-skill' } }] } }, tools: ['Read'] }),
    ],
  });
  const report = buildReport({ root, agentsDir });
  assert.strictEqual(findAgent(report, 'general-purpose', SONNET, 'medium').count, 1);
  fields(report.generalPurpose, { total: 1, byTrigger: { unknown: 1 } });
});

test('--since later than --until is a usage error (exit 64)', () => {
  const r = cli(['--since', '2026-11-05', '--until', '2026-11-04']);
  assert.strictEqual(r.status, 64);
  assert.match(r.stderr, /since/);
  assert.strictEqual(cli(['--root', mkdtemp(), '--since', '2026-11-05', '--until', '2026-11-05']).status, 0);
});

test('modelMatches compares whole tokens of the alias family, not substrings', () => {
  assert.strictEqual(modelMatches('opus', OPUS), true);
  assert.strictEqual(modelMatches('opus', 'claude-opusplus-1'), false);
  assert.strictEqual(modelMatches('opus', FABLE), false);
  assert.strictEqual(modelMatches(OPUS, OPUS), true);
  assert.strictEqual(modelMatches('haiku', 'claude-3-haiku-20240307'), true);
  assert.strictEqual(modelMatches('sonnet', SONNET), true);
});

test('effort mismatch is ignored when the actual effort is null', () => {
  const { root, agentsDir } = env();
  makeSession(root, { dispatches: [one('ne1', 'architect', '2026-11-05T01:00:00Z', FABLE, undefined)] });
  const report = buildReport({ root, agentsDir });
  assert.deepStrictEqual(report.mismatches, []);
  assert.ok(findAgent(report, 'architect', FABLE, null));
});

// Fixed usage fixture for #1331: every token class present, cache writes split
// across the 5-minute and 1-hour TTLs. Prices are the declared table's.
const CACHE_FIXTURE_USAGE = Object.freeze({
  input_tokens: 1000,
  output_tokens: 2000,
  cache_read_input_tokens: 1000000,
  cache_creation_input_tokens: 300000,
  cache_creation: { ephemeral_5m_input_tokens: 200000, ephemeral_1h_input_tokens: 100000 },
});

// Assert every listed property of `actual` against its expected value.
function fields(actual, expected) {
  for (const [key, value] of Object.entries(expected)) assert.deepStrictEqual(actual[key], value, key);
}

function nears(actual, expected) {
  for (const [key, value] of Object.entries(expected)) near(actual[key], value, key);
}

function near(actual, expected, label) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} != ${expected}`);
}

test('cost includes input, output, cache read and both cache-write TTLs at their own rates', () => {
  const { root, agentsDir } = env();
  makeSession(root, { dispatches: [one('c1', 'Explore', '2026-11-05T01:00:00Z', OPUS, 'medium', { usage: CACHE_FIXTURE_USAGE })] });
  const report = buildReport({ root, agentsDir });
  const entry = findAgent(report, 'Explore', OPUS, 'medium');
  fields(entry.usage, { cacheReadTokens: 1000000, cacheCreationTokens: 300000, cacheWrite5mTokens: 200000, cacheWrite1hTokens: 100000 });
  const b = entry.estimatedCostBreakdown;
  near(b.input, 0.004, 'input'); // 1000 * $4/M
  near(b.output, 0.04, 'output'); // 2000 * $20/M
  near(b.cacheRead, 0.2, 'cacheRead'); // 1,000,000 * $0.20/M
  near(b.cacheWrite5m, 1.0, 'cacheWrite5m'); // 200,000 * $5/M
  near(b.cacheWrite1h, 0.8, 'cacheWrite1h'); // 100,000 * $8/M
  near(b.total, 2.044, 'total');
  near(entry.estimatedCost, 2.044, 'estimatedCost');
  assert.strictEqual(report.pricing.basis, 'input+output+cacheRead+cacheWrite5m+cacheWrite1h');
});

test('a claude-opus-5-6 session is priced, not unknown', () => {
  const { root, agentsDir } = env();
  const model = 'claude-opus-5-6';
  makeSession(root, { dispatches: [one('c2', 'Explore', '2026-11-05T01:00:00Z', model, 'medium', { usage: CACHE_FIXTURE_USAGE })] });
  const entry = findAgent(buildReport({ root, agentsDir }), 'Explore', model, 'medium');
  near(entry.estimatedCost, 2.044, 'estimatedCost'); // 4 in, 20 out, 0.20 read, 5 and 8 write per 1M
});

test('haiku long-prompt rate applies when cache reads push the prompt over the threshold', () => {
  const { root, agentsDir } = env();
  makeSession(root, {
    dispatches: [one('h1', 'Explore', '2026-11-05T01:00:00Z', HAIKU, 'low', { usage: {
        input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 150000, cache_creation_input_tokens: 0,
      } })],
  });
  const b = findAgent(buildReport({ root, agentsDir }), 'Explore', HAIKU, 'low').estimatedCostBreakdown;
  near(b.input, 0.0005, 'input'); // 1000 * $0.50/M
  near(b.cacheRead, 0.0075, 'cacheRead'); // 150,000 * $0.05/M
  near(b.output, 0.0025, 'output'); // 1000 * $2.50/M
  near(b.total, 0.0105, 'total');
});

test('cache writes without a TTL breakdown are priced as 5-minute writes', () => {
  const { root, agentsDir } = env();
  makeSession(root, {
    dispatches: [one('w1', 'fast-worker', '2026-11-05T01:00:00Z', SONNET, 'medium', { usage: {
        input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 400000,
      } })],
  });
  const entry = findAgent(buildReport({ root, agentsDir }), 'fast-worker', SONNET, 'medium');
  fields(entry.usage, { cacheWrite5mTokens: 400000, cacheWrite1hTokens: 0 });
  near(entry.estimatedCostBreakdown.cacheWrite5m, 1.0, 'cacheWrite5m'); // 400,000 * $2.50/M
  near(entry.estimatedCostBreakdown.cacheWrite1h, 0, 'cacheWrite1h');
});

test('report cost totals sum priced groups and count unpriced groups instead of treating them as 0', () => {
  const { root, agentsDir } = env();
  makeSession(root, {
    dispatches: [
      one('t1', 'Explore', '2026-11-05T01:00:00Z', OPUS, 'medium', { usage: CACHE_FIXTURE_USAGE }),
      one('t2', 'Explore', '2026-11-05T02:00:00Z', 'claude-unpriced-9-9', 'medium', { usage: CACHE_FIXTURE_USAGE }),
    ],
  });
  const report = buildReport({ root, agentsDir });
  const t = report.costTotals;
  nears(t, { input: 0.004, output: 0.04, cacheRead: 0.2, cacheWrite5m: 1.0, cacheWrite1h: 0.8, total: 2.044 });
  assert.strictEqual(t.unpricedGroups, 1);
  assert.strictEqual(findAgent(report, 'Explore', 'claude-unpriced-9-9', 'medium').estimatedCostBreakdown, 'unknown');

  const text = cli(['--root', root, '--agents-dir', agentsDir]);
  assert.strictEqual(text.status, 0, text.stderr);
  assert.match(text.stdout, /input\+output\+cacheRead\+cacheWrite5m\+cacheWrite1h/);
  assert.match(text.stdout, /cache read \$0\.2000/);
  assert.match(text.stdout, /estimated cost total \$2\.0440/);
  assert.match(text.stdout, /1 unpriced group/);
});

// ---- #1335: --host and repeatable --merge --------------------------------

const MERGE_WINDOW = ['--since', '2026-11-05T00:00Z', '--until', '2026-11-06T00:00Z'];
const LONG_PROMPT_A = { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 150000, cache_creation_input_tokens: 0 };
const LONG_PROMPT_B = { input_tokens: 2000, output_tokens: 500, cache_read_input_tokens: 220000, cache_creation_input_tokens: 0 };

function skillTrigger(ts, name) {
  return {
    type: 'assistant',
    timestamp: ts,
    message: { id: `sk-${ts}`, content: [{ type: 'tool_use', id: `sk-${ts}`, name: 'Skill', input: { skill: name } }] },
  };
}

function hostRoot(which) {
  const root = mkdtemp();
  if (which === 'a') {
    makeSession(root, {
      dispatches: [
        arch('a1', '2026-11-05T01:00:00Z'),
        one('a2', 'architect', '2026-11-05T02:00:00Z', FABLE, 'low', { callEffort: 'low', usage: { input_tokens: 2000, output_tokens: 100 } }),
        one('dup1', 'dhpk:architect', '2026-11-05T03:00:00Z', OPUS, 'high', { callModel: 'opus', callEffort: 'high' }),
        one('h1', 'Explore', '2026-11-05T04:00:00Z', HAIKU, 'low', { usage: LONG_PROMPT_A }),
        one('u1', 'Explore', '2026-11-05T05:00:00Z', 'claude-unpriced-9-9', 'medium'),
        one('gp1', 'general-purpose', '2026-11-05T06:10:00Z', HAIKU, 'medium', { trigger: skillTrigger('2026-11-05T06:00:00Z', 'fake-skill'), tools: ['Read', 'Edit'] }),
        one('gp2', 'general-purpose', '2026-11-05T07:00:00Z', SONNET, 'medium', { tools: ['Read'] }),
      ],
    });
    // A corrupt meta so that skipped.total is non-zero on this host.
    fs.writeFileSync(path.join(root, '-fake-project-a', 'session-0001', 'subagents', 'agent-bad.meta.json'), '{broken');
  } else {
    makeSession(root, {
      dispatches: [
        arch('b1', '2026-11-05T01:30:00Z'),
        one('dup1', 'dhpk:architect', '2026-11-05T03:30:00Z', OPUS, 'high', { callModel: 'opus' }),
        one('h1', 'Explore', '2026-11-05T04:30:00Z', HAIKU, 'low', { usage: LONG_PROMPT_B }),
        one('gp1', 'general-purpose', '2026-11-05T06:10:00Z', HAIKU, 'medium', { trigger: { type: 'user', timestamp: '2026-11-05T06:00:00Z', message: { role: 'user', content: '<command-name>/fake-command</command-name>' } }, tools: ['Write'] }),
        one('gp2', 'general-purpose', '2026-11-05T07:00:00Z', SONNET, 'medium', { tools: ['Bash'] }),
      ],
    });
  }
  return root;
}

function hostJson(host, which, agentsDir, extraArgs = []) {
  const r = cli(['--root', hostRoot(which), '--agents-dir', agentsDir, '--json', ...(host ? ['--host', host] : []), ...MERGE_WINDOW, ...extraArgs], { TZ: 'UTC' });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

let inputDir = null;
let inputSeq = 0;
function writeInput(value) {
  if (!inputDir) inputDir = mkdtemp();
  inputSeq += 1;
  const file = path.join(inputDir, `host-${inputSeq}.json`);
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function mergeCli(inputs, extraArgs = []) {
  const files = inputs.map(writeInput);
  return cli([...files.flatMap((f) => ['--merge', f]), ...extraArgs], { TZ: 'UTC' });
}

function mergedJson(inputs) {
  const r = mergeCli(inputs, ['--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

function twoHosts() {
  const agentsDir = makeAgentsDir();
  return [hostJson('host-a', 'a', agentsDir), hostJson('host-b', 'b', agentsDir)];
}

test('single-host --json --host includes schemaVersion, host, and a sha256 declaredTiersDigest without paths', () => {
  const agentsDir = makeAgentsDir();
  const report = hostJson('host-a', 'a', agentsDir);
  fields(report, { schemaVersion: 2, host: 'host-a' });
  assert.match(report.declaredTiersDigest, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(report).includes(agentsDir), 'agents dir path leaked');
  assert.strictEqual(hostJson('host-b', 'b', agentsDir).declaredTiersDigest, report.declaredTiersDigest);
  const other = agentsDirOf([['architect', 'opus', 'low']]);
  assert.notStrictEqual(hostJson('host-a', 'a', other).declaredTiersDigest, report.declaredTiersDigest);
  assert.strictEqual(hostJson(null, 'a', agentsDir).host, null);
  assert.strictEqual(cli(['--root', mkdtemp(), '--host', 'bad/host']).status, 64);
  assert.strictEqual(cli(['--root', mkdtemp(), '--host']).status, 64);
});

test('two-host merge sums byAgent, costTotals, callOverrides, skipped, noDeclaredTier and generalPurpose with nested maps', () => {
  const [a, b] = twoHosts();
  const m = mergedJson([a, b]);
  fields(m, { schemaVersion: 2, window: a.window, pricing: a.pricing });

  const arch = findAgent(m, 'architect', FABLE, 'low');
  assert.strictEqual(arch.count, 3);
  fields(arch.usage, { inputTokens: 4000, outputTokens: 1100 });
  near(arch.estimatedCost, 0.095, 'architect cost'); // 0.035 + 0.025 on host-a, 0.035 on host-b
  near(arch.estimatedCostBreakdown.input, 0.04, 'architect input cost');
  near(arch.estimatedCostBreakdown.total, 0.095, 'architect breakdown total');

  // Every merged group is the field-wise sum of the same group on each host.
  const sumKeys = (rows, pick) => rows.reduce((acc, row) => {
    for (const [k, v] of Object.entries(pick(row))) acc[k] = (acc[k] || 0) + v;
    return acc;
  }, {});
  for (const group of m.byAgent) {
    const rows = [a, b].map((r) => findAgent(r, group.agentType, group.model, group.effort)).filter(Boolean);
    fields(group, { count: rows.reduce((n, r) => n + r.count, 0), usage: sumKeys(rows, (r) => r.usage) });
    if (group.estimatedCost === 'unknown') continue;
    near(group.estimatedCost, rows.reduce((n, r) => n + r.estimatedCost, 0), `${group.agentType} cost`);
    for (const [k, v] of Object.entries(sumKeys(rows, (r) => r.estimatedCostBreakdown))) {
      near(group.estimatedCostBreakdown[k], v, `${group.agentType} ${k}`);
    }
  }
  assert.strictEqual(m.byAgent.length, 6);
  assert.strictEqual(m.byAgent.reduce((n, g) => n + g.count, 0), 12);

  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'total']) {
    near(m.costTotals[key], a.costTotals[key] + b.costTotals[key], `costTotals.${key}`);
  }
  assert.strictEqual(m.costTotals.unpricedGroups, 1, 'recounted on merged groups');
  fields(m, { callOverrides: { total: 12, withModel: 2, withEffort: 2 }, noDeclaredTier: a.noDeclaredTier + b.noDeclaredTier });
  fields(m, { noDeclaredTier: 7, skipped: sumKeys([a, b], (r) => r.skipped) });
  fields(m.skipped, { corruptJson: 1, total: 1 });

  const gp = m.generalPurpose;
  fields(gp, {
    total: 4, buckets: { edits: 2, commandsOnly: 1, readOnly: 1 }, byModel: { [HAIKU]: 2, [SONNET]: 2 },
    byTrigger: { 'skill:fake-skill': 2, 'command:/fake-command': 2 }, haikuEdits: 2,
    builtinCommand: { total: 0, buckets: { edits: 0, commandsOnly: 0, readOnly: 0 }, byModel: {}, byTrigger: {} },
    roleCandidates: {
    total: 4, buckets: { edits: 2, commandsOnly: 1, readOnly: 1 }, byModel: { [HAIKU]: 2, [SONNET]: 2 },
    byTrigger: { 'skill:fake-skill': 2, 'command:/fake-command': 2 },
  },
  });
});

test('merge never recomputes cost: the Haiku long-prompt group equals the sum of the host costs', () => {
  const [a, b] = twoHosts();
  const m = mergedJson([a, b]);
  const haiku = findAgent(m, 'Explore', HAIKU, 'low');
  assert.strictEqual(haiku.count, 2);
  near(haiku.estimatedCost, 0.0105 + 0.01325, 'haiku merged cost'); // each host priced at the long-prompt rate
  assert.ok(haiku.estimatedCost > 0.01, 'a base-rate recompute from the merged tokens would be ~0.0048');
  near(haiku.estimatedCostBreakdown.cacheRead, 0.0075 + 0.011, 'haiku cache read');
  near(haiku.estimatedCostBreakdown.output, 0.0025 + 0.00125, 'haiku output');
});

test('unknown cost stays unknown: one unknown contributor makes the merged group unknown and unpricedGroups is recounted', () => {
  const [a, b] = twoHosts();
  const forced = JSON.parse(JSON.stringify(b));
  const haiku = findAgent(forced, 'Explore', HAIKU, 'low');
  haiku.estimatedCost = null;
  haiku.estimatedCostBreakdown = 'unknown';
  const m = mergedJson([a, forced]);
  const merged = findAgent(m, 'Explore', HAIKU, 'low');
  fields(merged, { count: 2, estimatedCost: 'unknown', estimatedCostBreakdown: 'unknown' });
  assert.strictEqual(findAgent(m, 'Explore', 'claude-unpriced-9-9', 'medium').estimatedCost, 'unknown');
  assert.strictEqual(m.costTotals.unpricedGroups, 2);
  const text = mergeCli([a, forced]);
  assert.strictEqual(text.status, 0, text.stderr);
  assert.match(text.stdout, /2 unpriced groups/);
});

test('merge rejects inputs whose since, until, timezone, or pricing differ (exit 1)', () => {
  const agentsDir = makeAgentsDir();
  const a = hostJson('host-a', 'a', agentsDir);
  const b = hostJson('host-b', 'b', agentsDir);
  assert.strictEqual(mergeCli([a, b]).status, 0);

  const differentSince = hostJson('host-b', 'b', agentsDir, ['--since', '2026-11-05T00:00:01Z']);
  const since = mergeCli([a, differentSince]);
  assert.strictEqual(since.status, 1);
  assert.match(since.stderr, /since/);

  const differentUntil = hostJson('host-b', 'b', agentsDir, ['--until', '2026-11-06T00:00:01Z']);
  const until = mergeCli([a, differentUntil]);
  assert.strictEqual(until.status, 1);
  assert.match(until.stderr, /until/);

  const zone = mergeCli([a, { ...b, window: { ...b.window, timezone: 'Asia/Taipei' } }]);
  assert.strictEqual(zone.status, 1);
  assert.match(zone.stderr, /timezone/);

  const pricing = mergeCli([a, { ...b, pricing: { ...b.pricing, verifiedOn: '2026-01-01' } }]);
  assert.strictEqual(pricing.status, 1);
  assert.match(pricing.stderr, /pricing/);
  const nestedPrice = JSON.parse(JSON.stringify(b));
  nestedPrice.pricing.models[HAIKU].longPrompt.threshold = 1;
  assert.strictEqual(mergeCli([a, nestedPrice]).status, 1, 'nested price differences count');
});

test('merge rejects an input without schemaVersion or host, or with an unreadable file', () => {
  const [a, b] = twoHosts();
  const { schemaVersion, ...noVersion } = b;
  const version = mergeCli([a, noVersion]);
  assert.strictEqual(version.status, 1);
  assert.match(version.stderr, /schemaVersion/);
  assert.strictEqual(mergeCli([a, { ...b, schemaVersion: 1 }]).status, 1, 'a v1 report lacks the oversized section');
  assert.strictEqual(mergeCli([a, { ...b, schemaVersion: 99 }]).status, 1);

  const { host, ...noHost } = b;
  const missing = mergeCli([a, noHost]);
  assert.strictEqual(missing.status, 1);
  assert.match(missing.stderr, /host/);
  assert.strictEqual(mergeCli([a, { ...b, host: null }]).status, 1, 'a report made without --host cannot merge');
  assert.strictEqual(mergeCli([a, { ...b, host: '' }]).status, 1);
  assert.strictEqual(mergeCli([a, { ...b, host: '/home/someone/secret' }]).status, 1);

  assert.strictEqual(mergeCli([a, '{not json']).status, 1);
  assert.strictEqual(mergeCli([a, '[]']).status, 1);
  assert.strictEqual(cli(['--merge', path.join(inputDir, 'does-not-exist.json')]).status, 1);
  assert.strictEqual(mergeCli([a, { ...b, skipped: { total: 'x' } }]).status, 1, 'non-numeric counters are rejected');
});

test('merge rejects duplicate host labels', () => {
  const [a, b] = twoHosts();
  const dup = mergeCli([a, { ...b, host: a.host }]);
  assert.strictEqual(dup.status, 1);
  assert.match(dup.stderr, /host/);
  assert.strictEqual(mergeCli([a, a]).status, 1);
});

test('--merge combined with --root, --since, --until, --project or --agents-dir is a usage error (exit 64)', () => {
  const [a, b] = twoHosts();
  const files = [a, b].map(writeInput).flatMap((f) => ['--merge', f]);
  for (const flag of [['--root', mkdtemp()], ['--since', '2026-11-05'], ['--until', '2026-11-06'], ['--project', 'x'], ['--agents-dir', mkdtemp()]]) {
    const r = cli([...files, ...flag]);
    assert.strictEqual(r.status, 64, `${flag[0]}: ${r.stderr}`);
    assert.match(r.stderr, /--merge/);
  }
  assert.strictEqual(cli(['--merge']).status, 64);
  assert.strictEqual(cli([...files, '--json']).status, 0);
});

test('merged mismatches keep their host because agentId is only unique per host', () => {
  const [a, b] = twoHosts();
  const m = mergedJson([a, b]);
  assert.strictEqual(m.mismatches.length, 7);
  assert.deepStrictEqual(
    m.mismatches .map((x) => [x.host, x.agentId, x.agentType, x.fields]).sort((x, y) => `${x[0]}:${x[1]}`.localeCompare(`${y[0]}:${y[1]}`)),
    [
      ['host-a', 'dup1', 'dhpk:architect', ['model']], ['host-a', 'gp1', 'general-purpose', ['model']],
      ['host-a', 'gp2', 'general-purpose', ['model']], ['host-a', 'u1', 'Explore', ['model']],
      ['host-b', 'dup1', 'dhpk:architect', ['model', 'effort']], ['host-b', 'gp1', 'general-purpose', ['model']],
      ['host-b', 'gp2', 'general-purpose', ['model']],
    ]
  );
  const arch = m.mismatches.filter((x) => x.agentType === 'dhpk:architect');
  fields(arch[0], { actualModel: OPUS, callEffort: 'high' });
  fields(arch[1], { actualModel: OPUS, callEffort: null });
  assert.strictEqual(m.escalations.dispatches.length, 1);
  assert.deepStrictEqual(
    [m.escalations.dispatches[0].host, m.escalations.dispatches[0].agentId, m.escalations.dispatches[0].fields],
    ['host-a', 'dup1', ['effort']]
  );
  const text = mergeCli([a, b]);
  assert.match(text.stdout, /host-a dhpk:architect dup1: declared/);
  assert.match(text.stdout, /host-b dhpk:architect dup1: declared/);
  assert.match(text.stdout, /escalations \(explicit call upgrades; cap 2\/session\): 1 dispatch, 1 session, 0 over cap/);
});

test('merge reports sources and marks declaredTiers consistent or mixed from the digests', () => {
  const agentsDir = makeAgentsDir();
  const a = hostJson('host-a', 'a', agentsDir);
  const b = hostJson('host-b', 'b', agentsDir);
  const same = mergedJson([a, b]);
  fields(same, {
    declaredTiers: 'consistent',
    sources: [
    { host: 'host-a', declaredTiersDigest: a.declaredTiersDigest, skippedTotal: 1 },
    { host: 'host-b', declaredTiersDigest: b.declaredTiersDigest, skippedTotal: 0 },
  ],
  });

  const otherAgents = agentsDirOf([['architect', 'opus', 'low']]);
  const c = hostJson('host-c', 'b', otherAgents);
  assert.notStrictEqual(c.declaredTiersDigest, a.declaredTiersDigest);
  const mixed = mergedJson([a, c]);
  assert.strictEqual(mixed.declaredTiers, 'mixed', 'still merges');
  assert.strictEqual(mixed.byAgent.reduce((n, g) => n + g.count, 0), 12);
  assert.deepStrictEqual(mixed.sources.map((s) => s.declaredTiersDigest), [a.declaredTiersDigest, c.declaredTiersDigest]);

  const text = mergeCli([a, c]);
  assert.strictEqual(text.status, 0, text.stderr);
  const lines = text.stdout.split('\n').filter((l) => l.startsWith('sources:'));
  assert.strictEqual(lines.length, 1);
  assert.match(lines[0], /host-a/);
  assert.match(lines[0], /host-c/);
  assert.match(lines[0], /mixed/);
  assert.match(text.stdout, /dispatch telemetry/);
  assert.match(text.stdout, /agentType x model@effort/);
});

test('a single-input merge works and re-uses the text and JSON renderers', () => {
  const [a] = twoHosts();
  const text = mergeCli([a]);
  assert.strictEqual(text.status, 0, text.stderr);
  assert.match(text.stdout, /^sources: host-a/m);
  const m = mergedJson([a]);
  assert.deepStrictEqual(m.byAgent.map((g) => g.count), a.byAgent.map((g) => g.count));
  assert.strictEqual(m.callOverrides.total, a.callOverrides.total);
  // A merged report is not itself a mergeable host report.
  assert.strictEqual(mergeCli([m, a]).status, 1);
});

test('single-host and merged output contain neither host filesystem paths nor os.hostname()', () => {
  const sentinel = 'SENTINEL-HOSTNAME-DO-NOT-LEAK';
  const preload = path.join(mkdtemp(), 'hostname-preload.js');
  fs.writeFileSync(preload, `require('node:os').hostname = () => '${sentinel}';\n`);
  const env = { NODE_OPTIONS: `--require ${preload}`, TZ: 'UTC' };
  const agentsDir = makeAgentsDir();
  const rootA = hostRoot('a');
  const rootB = hostRoot('b');
  const outputs = [];
  const files = [];
  for (const [host, root] of [['host-a', rootA], ['host-b', rootB]]) {
    for (const extra of [['--json'], []]) {
      const r = cliProgram(['--root', root, '--agents-dir', agentsDir, '--host', host, ...MERGE_WINDOW, ...extra], env);
      assert.strictEqual(r.status, 0, r.stderr);
      outputs.push(r.stdout, r.stderr);
    }
    const json = cliProgram(['--root', root, '--agents-dir', agentsDir, '--host', host, '--json', ...MERGE_WINDOW], env);
    files.push(writeInput(json.stdout));
  }
  const merged = [[], ['--json']].map((extra) => cliProgram([...files.flatMap((f) => ['--merge', f]), ...extra], env));
  for (const r of merged) {
    assert.strictEqual(r.status, 0, r.stderr);
    outputs.push(r.stdout, r.stderr);
  }
  const failed = cliProgram(['--merge', files[0], '--merge', files[0]], env);
  assert.strictEqual(failed.status, 1);
  outputs.push(failed.stdout, failed.stderr);
  for (const out of outputs) {
    assert.ok(!out.includes(sentinel), 'os.hostname() leaked');
    for (const forbidden of [rootA, rootB, agentsDir, inputDir, __dirname, ROOT]) {
      assert.ok(!out.includes(forbidden), `path leaked: ${forbidden}`);
    }
    assert.ok(!out.includes(PROMPT_SENTINEL) && !out.includes(DESCRIPTION_SENTINEL));
  }
});

// ---- #1335 review fixes: structural validation, whitelist, key-name hygiene ----

const { mergeReports } = require(SCRIPT);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function assertRejected(result, label) {
  assert.strictEqual(result.status, 1, `${label}: exit ${result.status}\n${result.stderr}`);
  assert.strictEqual(result.stdout, '', `${label}: wrote to stdout`);
  const lines = result.stderr.trim().split('\n');
  assert.strictEqual(lines.length, 1, `${label}: stderr is not one line:\n${result.stderr}`);
  assert.match(lines[0], /^dispatch-telemetry-report: /);
  assert.ok(!/TypeError|\n\s+at /.test(result.stderr), `${label}: stack trace in stderr`);
}

test('merge rejects costTotals that lack a cost class, in text and --json mode, without a stack trace', () => {
  const [a, b] = twoHosts();
  for (const costTotals of [{}, { unpricedGroups: 0 }, (() => { const c = clone(b.costTotals); delete c.cacheWrite1h; return c; })(), { ...clone(b.costTotals), total: 'x' }]) {
    const broken = { ...clone(b), costTotals };
    assertRejected(mergeCli([a, broken]), 'text');
    assertRejected(mergeCli([a, broken], ['--json']), 'json');
  }
});

test('merge rejects byAgent groups with missing or malformed usage or cost breakdown fields', () => {
  const [a, b] = twoHosts();
  const mutations = {
    'usage missing': (g) => { delete g.usage; },
    'usage empty': (g) => { g.usage = {}; },
    'usage field missing': (g) => { delete g.usage.cacheWrite1hTokens; },
    'usage field not finite': (g) => { g.usage.inputTokens = 'many'; },
    'breakdown empty': (g) => { g.estimatedCostBreakdown = {}; },
    'breakdown field missing': (g) => { delete g.estimatedCostBreakdown.cacheWrite5m; },
    'breakdown total not finite': (g) => { g.estimatedCostBreakdown.total = null; },
    'estimatedCost missing': (g) => { delete g.estimatedCost; },
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const broken = clone(b);
    mutate(findAgent(broken, 'architect', FABLE, 'low'));
    assertRejected(mergeCli([a, broken]), name);
    assertRejected(mergeCli([a, broken], ['--json']), `${name} (json)`);
  }
  const unpriced = clone(a);
  const group = findAgent(unpriced, 'Explore', 'claude-unpriced-9-9', 'medium');
  assert.strictEqual(group.estimatedCost, 'unknown', 'fixture has an unpriced group on host-a');
  delete group.usage.outputTokens;
  assertRejected(mergeCli([unpriced, b]), 'unpriced group with incomplete usage');
});

test('merge rejects an input whose window does not own since, until, and timezone as string or null', () => {
  const [a, b] = twoHosts();
  for (const field of ['since', 'until', 'timezone']) {
    const missing = (input) => { const c = clone(input); delete c.window[field]; return c; };
    assertRejected(mergeCli([missing(a), missing(b)]), `${field} missing on all inputs`);
    assertRejected(mergeCli([a, missing(b)]), `${field} missing on one input`);
    const numeric = clone(b);
    numeric.window[field] = 7;
    assertRejected(mergeCli([a, numeric]), `${field} numeric`);
  }
  const nulls = [a, b].map((input) => ({ ...clone(input), window: { since: null, until: null, timezone: 'UTC' } }));
  assert.strictEqual(mergeCli(nulls).status, 0, 'null since/until is valid');
});

test('merge keeps keys such as __proto__ and constructor out of the prototype chain', () => {
  const [a, b] = twoHosts();
  const withKey = (input, key, value) => {
    const text = JSON.stringify(input).replace('"byModel":{', `"byModel":{${JSON.stringify(key)}:${JSON.stringify(value)},`);
    assert.notStrictEqual(text, JSON.stringify(input), 'fixture was patched');
    return text;
  };
  const poisoned = JSON.parse(withKey(b, '__proto__', { polluted: 1 }));
  assert.throws(() => mergeReports([clone(a), poisoned]), /generalPurpose has an invalid key/);
  assert.strictEqual(({}).polluted, undefined, 'prototype polluted');
  const cliRun = mergeCli([a, withKey(b, '__proto__', { polluted: 1 })]);
  assertRejected(cliRun, '__proto__');
  assert.ok(!cliRun.stderr.includes('__proto__'), 'key name echoed');

  const ctor = mergeCli([withKey(a, 'constructor', 2), withKey(b, 'constructor', 3)], ['--json']);
  assert.strictEqual(ctor.status, 0, ctor.stderr);
  const merged = JSON.parse(ctor.stdout);
  assert.strictEqual(Object.getOwnPropertyDescriptor(merged.generalPurpose.byModel, 'constructor').value, 5);
  assert.strictEqual(merged.generalPurpose.byModel[HAIKU], 2);
  fields({}, { constructor: Object, polluted: undefined });
  const inProcess = mergeReports([JSON.parse(withKey(a, 'constructor', 2)), JSON.parse(withKey(b, 'constructor', 3))]);
  assert.strictEqual(Object.getPrototypeOf(inProcess.generalPurpose.byModel), Object.prototype);
  assert.strictEqual(inProcess.generalPurpose.byModel.hasOwnProperty('constructor'), true);
});

test('error messages never echo input key names', () => {
  const [a, b] = twoHosts();
  const secret = 'SECRET-KEY-NAME-DO-NOT-ECHO';
  const variants = [
    (c) => { c.generalPurpose[secret] = 'x'; },
    (c) => { c.generalPurpose.byModel[secret] = 'x'; },
    (c) => { c.generalPurpose.byModel = { ...c.generalPurpose.byModel, [secret]: { nested: 'x' } }; },
    (c) => { c.generalPurpose.total = { [secret]: 1 }; },
    (c) => { c.skipped[secret] = 'x'; },
    (c) => { c.callOverrides[secret] = null; },
  ];
  for (const [i, mutate] of variants.entries()) {
    const broken = clone(b);
    mutate(broken);
    const r = mergeCli([a, broken]);
    assertRejected(r, `variant ${i}`);
    assert.ok(!r.stderr.includes(secret), `variant ${i} echoed the key: ${r.stderr}`);
  }
});

test('--merge accepts --host and the merged output has no top-level host', () => {
  const [a, b] = twoHosts();
  const text = mergeCli([a, b], ['--host', 'ignored-label']);
  assert.strictEqual(text.status, 0, text.stderr);
  const json = mergeCli([a, b], ['--host', 'ignored-label', '--json']);
  assert.strictEqual(json.status, 0, json.stderr);
  const merged = JSON.parse(json.stdout);
  assert.ok(!Object.prototype.hasOwnProperty.call(merged, 'host'), 'merged report has a host key');
  assert.ok(!json.stdout.includes('ignored-label'));
});

test('estimatedCost "unknown" as a string stays unknown whatever the breakdown holds', () => {
  const [a, b] = twoHosts();
  for (const breakdown of ['unknown', null, undefined, 'keep']) {
    const forced = clone(b);
    const group = findAgent(forced, 'Explore', HAIKU, 'low');
    group.estimatedCost = 'unknown';
    if (breakdown === undefined) delete group.estimatedCostBreakdown;
    else if (breakdown !== 'keep') group.estimatedCostBreakdown = breakdown;
    const m = mergedJson([a, forced]);
    const merged = findAgent(m, 'Explore', HAIKU, 'low');
    assert.strictEqual(merged.count, 2, String(breakdown));
    assert.strictEqual(merged.estimatedCost, 'unknown', String(breakdown));
    assert.strictEqual(merged.estimatedCostBreakdown, 'unknown', String(breakdown));
    assert.strictEqual(m.costTotals.unpricedGroups, 2, String(breakdown));
  }
});

test('merged mismatches keep only the known fields plus host and drop unknown keys', () => {
  const [a, b] = twoHosts();
  const extra = clone(b);
  extra.mismatches[0].surprise = 'SURPRISE-VALUE';
  extra.mismatches[0].host = 'spoofed-host';
  extra.mismatches[0].nested = { x: 1 };
  const m = mergedJson([a, extra]);
  const known = ['agentType', 'agentId', 'fields', 'declaredModel', 'declaredEffort', 'actualModel', 'actualEffort', 'callModel', 'callEffort', 'host'];
  for (const x of m.mismatches) {
    assert.deepStrictEqual(Object.keys(x).sort(), known.slice().sort());
  }
  const row = m.mismatches.find((x) => x.host === 'host-b');
  assert.strictEqual(row.agentId, 'dup1');
  assert.ok(!JSON.stringify(m).includes('SURPRISE-VALUE'));
  const broken = clone(b);
  delete broken.mismatches[0].fields;
  assertRejected(mergeCli([a, broken]), 'mismatch without fields');
});

// ---- #1336 item 4: oversized dispatch flag ----

const METRIC = 'peak per-message input + cache read + cache creation tokens (prompt proxy, not the context window)';

// A dispatch of `turns` assistant turns; the last turn's prompt is `peakPrompt`
// tokens (input only), every other turn is 10 tokens.
function sizedRecords(turns, peakPrompt, startHour = 1) {
  const out = [];
  for (let i = 0; i < turns; i += 1) {
    const ts = `2026-11-05T${String(startHour).padStart(2, '0')}:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`;
    out.push(assistant({
      ts,
      id: `sz-${startHour}-${i}`,
      model: SONNET,
      effort: 'medium',
      usage: { input_tokens: i === turns - 1 ? peakPrompt : 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }));
  }
  return out;
}

function sizedReport(specs, extraArgs = [], host = 'host-s') {
  const root = mkdtemp();
  makeSession(root, {
    dispatches: specs.map((spec, i) => ({ id: spec.id, agentType: spec.agentType || 'fast-worker', records: sizedRecords(spec.turns, spec.peak, i + 1) })),
  });
  const r = cli(['--root', root, '--agents-dir', makeAgentsDir(), '--host', host, '--json', ...extraArgs], { TZ: 'UTC' });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('oversized: flags by turns only, by context only, or both; exactly at the thresholds is not flagged', () => {
  const report = sizedReport([
    { id: 'turns-only', turns: 121, peak: 1000 }, { id: 'ctx-only', turns: 3, peak: 200001 }, { id: 'both', turns: 130, peak: 250000 },
    { id: 'edge-turns', turns: 120, peak: 1000 }, { id: 'edge-ctx', turns: 3, peak: 200000 }, { id: 'small', turns: 2, peak: 500 },
  ]);
  assert.deepStrictEqual(report.oversized.thresholds, { turns: 120, promptTokens: 200000 });
  const rows = report.oversized.dispatches;
  assert.deepStrictEqual(rows.map((r) => r.agentId), ['both', 'ctx-only', 'turns-only']);
  assert.deepStrictEqual(rows.map((r) => r.reasons), [['turns', 'context'], ['context'], ['turns']]);
  assert.deepStrictEqual(rows.map((r) => r.turns), [130, 3, 121]);
  assert.deepStrictEqual(rows.map((r) => r.peakPromptTokens), [250000, 200001, 1000]);
  assert.deepStrictEqual(Object.keys(rows[0]).sort(), ['agentId', 'agentType', 'complete', 'effort', 'model', 'peakPromptTokens', 'reasons', 'turns', 'usageMissingTurns']);
  fields(rows[0], { agentType: 'fast-worker', model: SONNET, effort: 'medium' });
  assert.ok(!JSON.stringify(report).includes(PROMPT_SENTINEL));
});

test('oversized: report without oversized dispatches has an empty list and text shows zero', () => {
  const report = sizedReport([{ id: 'small', turns: 2, peak: 500 }]);
  assert.deepStrictEqual(report.oversized, { thresholds: { turns: 120, promptTokens: 200000 }, metric: METRIC, dispatches: [] });
  const root = mkdtemp();
  makeSession(root, { dispatches: [{ id: 'small', agentType: 'fast-worker', records: sizedRecords(2, 500) }] });
  const text = cli(['--root', root, '--agents-dir', makeAgentsDir()], { TZ: 'UTC' });
  assert.match(text.stdout, /^oversized dispatches \(>120 turns or >200k prompt tokens; prompt proxy\): 0$/m);
});

test('oversized: text output lists one line per dispatch with turns, rounded peak in k, and reasons', () => {
  const root = mkdtemp();
  makeSession(root, {
    dispatches: [
      { id: 'big1', agentType: 'fast-worker', records: sizedRecords(130, 250400, 1) },
      { id: 'big2', agentType: 'architect', records: sizedRecords(5, 200600, 2) },
    ],
  });
  const r = cli(['--root', root, '--agents-dir', makeAgentsDir()], { TZ: 'UTC' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^oversized dispatches \(>120 turns or >200k prompt tokens; prompt proxy\): 2$/m);
  assert.match(r.stdout, /^  fast-worker big1: turns 130, peak 250k \[turns,context\]$/m);
  assert.match(r.stdout, /^  architect big2: turns 5, peak 201k \[context\]$/m);
  assert.ok(r.stdout.indexOf('general-purpose:') < r.stdout.indexOf('oversized dispatches'));
});

function sizedHost(host, specs) {
  return sizedReport(specs, [], host);
}

test('oversized: merge concatenates with host, sorts by peak desc, agentType, agentId, host', () => {
  const a = sizedHost('host-a', [{ id: 'x1', turns: 130, peak: 1000 }, { id: 'x2', turns: 3, peak: 300000 }]);
  const b = sizedHost('host-b', [{ id: 'x1', turns: 125, peak: 1000 }, { id: 'y1', turns: 3, peak: 220000 }]);
  const m = mergedJson([a, b]);
  assert.deepStrictEqual(m.oversized.thresholds, { turns: 120, promptTokens: 200000 });
  assert.deepStrictEqual(m.oversized.dispatches.map((d) => [d.host, d.agentId, d.peakPromptTokens]), [
    ['host-a', 'x2', 300000], ['host-b', 'y1', 220000], ['host-a', 'x1', 1000], ['host-b', 'x1', 1000],
  ]);
  assert.deepStrictEqual(m.oversized.dispatches[2].reasons, ['turns']);
  assert.deepStrictEqual(Object.keys(m.oversized.dispatches[0]).sort(),
    ['agentId', 'agentType', 'complete', 'effort', 'host', 'model', 'peakPromptTokens', 'reasons', 'turns', 'usageMissingTurns']);
  const text = mergeCli([a, b]);
  assert.match(text.stdout, /^oversized dispatches \(>120 turns or >200k prompt tokens; prompt proxy\): 4$/m);
  assert.match(text.stdout, /^  host-a fast-worker x2: turns 3, peak 300k \[context\]$/m);
});

test('oversized: merge drops unknown fields and a spoofed host on dispatch entries', () => {
  const a = sizedHost('host-a', [{ id: 'x1', turns: 130, peak: 1000 }]);
  const b = sizedHost('host-b', [{ id: 'x2', turns: 130, peak: 1000 }]);
  b.oversized.dispatches[0].host = 'spoofed';
  b.oversized.dispatches[0].surprise = 'SURPRISE-VALUE';
  const m = mergedJson([a, b]);
  assert.strictEqual(m.oversized.dispatches.find((d) => d.agentId === 'x2').host, 'host-b');
  assert.ok(!JSON.stringify(m).includes('SURPRISE-VALUE'));
});

test('oversized: merge rejects a missing or malformed oversized section and mismatched thresholds', () => {
  const a = sizedHost('host-a', [{ id: 'x1', turns: 130, peak: 1000 }]);
  const b = sizedHost('host-b', [{ id: 'x2', turns: 130, peak: 1000 }]);
  const secret = 'SECRET-KEY-NAME-DO-NOT-ECHO';
  const mutations = {
    missing: (c) => { delete c.oversized; },
    'not an object': (c) => { c.oversized = 7; },
    'dispatches missing': (c) => { delete c.oversized.dispatches; },
    'dispatches not array': (c) => { c.oversized.dispatches = {}; },
    'thresholds missing': (c) => { delete c.oversized.thresholds; },
    'threshold not number': (c) => { c.oversized.thresholds.turns = 'x'; },
    'threshold differs turns': (c) => { c.oversized.thresholds.turns = 99; },
    'threshold differs tokens': (c) => { c.oversized.thresholds.promptTokens = 1; },
    'entry not object': (c) => { c.oversized.dispatches = [7]; },
    'agentType not string': (c) => { c.oversized.dispatches[0].agentType = 3; },
    'agentId missing': (c) => { delete c.oversized.dispatches[0].agentId; },
    'model not string': (c) => { c.oversized.dispatches[0].model = null; },
    'effort number': (c) => { c.oversized.dispatches[0].effort = 5; },
    'turns negative': (c) => { c.oversized.dispatches[0].turns = -1; },
    'peak not finite': (c) => { c.oversized.dispatches[0].peakPromptTokens = 'big'; },
    'reasons not array': (c) => { c.oversized.dispatches[0].reasons = 'turns'; },
    'reason unknown': (c) => { c.oversized.dispatches[0].reasons = ['turns', secret]; },
    'complete not boolean': (c) => { c.oversized.dispatches[0].complete = 'yes'; },
    'complete missing': (c) => { delete c.oversized.dispatches[0].complete; },
    'usageMissingTurns negative': (c) => { c.oversized.dispatches[0].usageMissingTurns = -1; },
    'usageMissingTurns fractional': (c) => { c.oversized.dispatches[0].usageMissingTurns = 1.5; },
    'usageMissingTurns missing': (c) => { delete c.oversized.dispatches[0].usageMissingTurns; },
    'metric missing': (c) => { delete c.oversized.metric; },
    'metric not string': (c) => { c.oversized.metric = 3; },
    'metric differs': (c) => { c.oversized.metric = 'something else'; },
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const broken = clone(b);
    mutate(broken);
    const r = mergeCli([a, broken]);
    assertRejected(r, name);
    assert.ok(!r.stderr.includes(secret), `${name}: echoed input value`);
  }
  const nullEffort = clone(b);
  nullEffort.oversized.dispatches[0].effort = null;
  assert.strictEqual(mergeCli([a, nullEffort]).status, 0, 'null effort is valid');
});

// ---- #1336 round 2: measurement completeness and named scenarios ----

function noUsage(record) {
  const copy = clone(record);
  delete copy.message.usage;
  return copy;
}

const rootJson = (root) => JSON.parse(runRoot(root, ['--json']).stdout);

function runRoot(root, extra = []) {
  const r = cli(['--root', root, '--agents-dir', makeAgentsDir(), '--host', 'host-s', ...extra], { TZ: 'UTC' });
  assert.strictEqual(r.status, 0, r.stderr);
  return r;
}

test('oversized: JSON names the metric and every listed entry says it is complete when all turns carry usage', () => {
  const report = sizedReport([{ id: 'ctx', turns: 3, peak: 200001 }]);
  assert.strictEqual(report.oversized.metric, METRIC);
  fields(report.oversized.dispatches[0], { complete: true, usageMissingTurns: 0 });
});

test('oversized: duplicated message ids count once for turns and for the peak (last duplicate wins)', () => {
  const withUsage = (record, tokens) => ({ ...clone(record), message: { ...clone(record.message), usage: { input_tokens: tokens, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  // 120 distinct ids plus three repeats of the last id: still 120 turns, not flagged.
  const records = sizedRecords(120, 1000);
  const root = mkdtemp();
  makeSession(root, { dispatches: [{ id: 'dup', agentType: 'fast-worker', records: [...records, withUsage(records[119], 1000), withUsage(records[119], 1000), withUsage(records[119], 1000)] }] });
  assert.deepStrictEqual(rootJson(root).oversized.dispatches, []);
  // Repeats of one id: the peak is that id's last usage once, not a sum or a max over repeats.
  const small = sizedRecords(3, 1000);
  const root2 = mkdtemp();
  makeSession(root2, { dispatches: [{ id: 'dup2', agentType: 'fast-worker', records: [...small, withUsage(small[2], 250000), withUsage(small[2], 210000)] }] });
  const rows = rootJson(root2).oversized.dispatches;
  assert.deepStrictEqual(rows.map((r) => [r.turns, r.peakPromptTokens]), [[3, 210000]]);
});

test('oversized: a continued dispatch (transcript with appended turns) is one entry with the accumulated turns', () => {
  const root = mkdtemp();
  const first = sizedRecords(70, 1000, 1);
  const second = sizedRecords(60, 150000, 2);
  makeSession(root, { dispatches: [{ id: 'cont', agentType: 'fast-worker', records: first }] });
  assert.deepStrictEqual(rootJson(root).oversized.dispatches, []);
  makeSession(root, { dispatches: [{ id: 'cont', agentType: 'fast-worker', records: [...first, ...second] }] });
  const rows = rootJson(root).oversized.dispatches;
  assert.strictEqual(rows.length, 1);
  fields(rows[0], { agentId: 'cont', turns: 130, peakPromptTokens: 150000, reasons: ['turns'] });
});

test('oversized: two sessions with the same agent id stay two separate entries', () => {
  const root = mkdtemp();
  makeSession(root, { session: 'session-A', dispatches: [{ id: 'same', agentType: 'fast-worker', records: sizedRecords(3, 250000, 1) }] });
  makeSession(root, { session: 'session-B', dispatches: [{ id: 'same', agentType: 'fast-worker', records: sizedRecords(3, 210000, 2) }] });
  const rows = rootJson(root).oversized.dispatches;
  assert.deepStrictEqual(rows.map((r) => [r.agentId, r.peakPromptTokens]), [['same', 250000], ['same', 210000]]);
});

test('oversized: turns missing usage make a below-threshold dispatch listed as incomplete with UNKNOWN text', () => {
  const root = mkdtemp();
  const base = sizedRecords(4, 1000);
  makeSession(root, { dispatches: [{ id: 'partial', agentType: 'fast-worker', records: [base[0], noUsage(base[1]), { ...clone(base[2]), message: { ...clone(base[2].message), usage: { output_tokens: 5 } } }, base[3]] }] });
  const rows = rootJson(root).oversized.dispatches;
  assert.strictEqual(rows.length, 1);
  fields(rows[0], { complete: false, usageMissingTurns: 2, turns: 4, peakPromptTokens: 1000, reasons: [] });
  const text = runRoot(root).stdout;
  assert.match(text, /^oversized dispatches \(>120 turns or >200k prompt tokens; prompt proxy\): 1$/m);
  assert.match(text, /^  fast-worker partial: turns 4, peak 1k \[-\] UNKNOWN: 2 turn\(s\) without usage$/m);
});

test('oversized: an incomplete dispatch that is also over a threshold keeps its reasons and the UNKNOWN note', () => {
  const root = mkdtemp();
  const recs = sizedRecords(121, 1000);
  recs[5] = noUsage(recs[5]);
  makeSession(root, { dispatches: [{ id: 'both', agentType: 'fast-worker', records: recs }] });
  const rows = rootJson(root).oversized.dispatches;
  assert.deepStrictEqual(rows.map((r) => [r.reasons, r.complete, r.usageMissingTurns]), [[['turns'], false, 1]]);
  assert.match(runRoot(root).stdout, /^  fast-worker both: turns 121, peak 1k \[turns\] UNKNOWN: 1 turn\(s\) without usage$/m);
});

test('oversized: a fully measured below-threshold dispatch is not listed', () => {
  const report = sizedReport([{ id: 'fine', turns: 120, peak: 200000 }]);
  assert.deepStrictEqual(report.oversized.dispatches, []);
});

test('oversized: merge keeps complete and usageMissingTurns and carries the metric', () => {
  const root = mkdtemp();
  const base = sizedRecords(3, 1000);
  makeSession(root, { dispatches: [{ id: 'p', agentType: 'fast-worker', records: [base[0], noUsage(base[1]), base[2]] }] });
  const a = rootJson(root);
  const b = sizedHost('host-b', [{ id: 'x2', turns: 130, peak: 1000 }]);
  const m = mergedJson([a, b]);
  assert.strictEqual(m.oversized.metric, METRIC);
  const p = m.oversized.dispatches.find((d) => d.agentId === 'p');
  assert.deepStrictEqual([p.complete, p.usageMissingTurns, p.host], [false, 1, 'host-s']);
  assert.match(mergeCli([a, b]).stdout, /^  host-s fast-worker p: turns 3, peak 1k \[-\] UNKNOWN: 1 turn\(s\) without usage$/m);
});

test('oversized: a turn carrying only some prompt fields is unmeasured and cannot hide a large context', () => {
  const root = mkdtemp();
  const base = sizedRecords(2, 1000);
  const partial = { ...clone(base[1]), message: { ...clone(base[1].message), usage: { input_tokens: 5, output_tokens: 5 } } };
  makeSession(root, { dispatches: [{ id: 'partial-fields', agentType: 'fast-worker', records: [base[0], partial] }] });
  const rows = rootJson(root).oversized.dispatches;
  assert.deepStrictEqual(rows.map((r) => [r.agentId, r.complete, r.usageMissingTurns, r.peakPromptTokens]), [['partial-fields', false, 1, 10]]);
});

test('oversized: a dispatch with no measured turn reports a null peak and UNKNOWN text, never 0', () => {
  const root = mkdtemp();
  const base = sizedRecords(2, 1000);
  makeSession(root, { dispatches: [{ id: 'blind', agentType: 'fast-worker', records: base.map(noUsage) }] });
  const rows = rootJson(root).oversized.dispatches;
  assert.deepStrictEqual(rows.map((r) => [r.peakPromptTokens, r.complete, r.usageMissingTurns]), [[null, false, 2]]);
  assert.match(runRoot(root).stdout, /^  fast-worker blind: turns 2, peak UNKNOWN \[-\] UNKNOWN: 2 turn\(s\) without usage$/m);
  const merged = mergedJson([JSON.parse(runRoot(root, ['--json', '--host', 'host-s']).stdout)]);
  assert.strictEqual(merged.oversized.dispatches[0].peakPromptTokens, null);
});

test('oversized: merge rejects complete that contradicts usageMissingTurns, and a null peak on a complete entry', () => {
  const good = sizedHost('host-a', [{ id: 'x1', turns: 130, peak: 1000 }]);
  const entry = good.oversized.dispatches[0];
  const variants = [
    { ...entry, complete: true, usageMissingTurns: 3 },
    { ...entry, complete: false, usageMissingTurns: 0 },
    { ...entry, complete: true, usageMissingTurns: 0, peakPromptTokens: null },
  ];
  for (const bad of variants) {
    const input = { ...good, oversized: { ...good.oversized, dispatches: [bad] } };
    const result = mergeCli([input]);
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /malformed oversized entry/);
  }
});

// ---- #1412: escalations, built-in mismatch rules, and built-in command separation ----

const makeRoleAgentsDir = () => agentsDirOf([
  ['architect', 'fable', 'medium'], ['code-reviewer', 'sonnet', 'high'], ['doc-reviewer', 'haiku', 'medium'], ['tdd-guide', 'sonnet', 'medium'],
]);

test('declared agents: pure model/effort upgrades go to escalations only; unoverridden or unverified deviations stay in mismatches', () => {
  const root = mkdtemp();
  const agentsDir = makeRoleAgentsDir();
  makeSession(root, {
    session: 'session-esc-1',
    dispatches: [
      one('cr1', 'dhpk:code-reviewer', '2026-11-12T01:00:00Z', OPUS, 'high', { callModel: 'opus' }),
      one('dr1', 'dhpk:doc-reviewer', '2026-11-12T01:05:00Z', SONNET, 'medium', { callModel: 'sonnet' }),
      one('tg1', 'dhpk:tdd-guide', '2026-11-12T01:10:00Z', OPUS, 'high', { callModel: 'opus', callEffort: 'high' }),
      one('ar-eff', 'dhpk:architect', '2026-11-12T01:15:00Z', FABLE, 'max', { callEffort: 'max' }),
      one('ar-unoverridden', 'dhpk:architect', '2026-11-12T01:20:00Z', FABLE, 'low', { callModel: 'fable' }),
      one('dr-unverified', 'dhpk:doc-reviewer', '2026-11-12T01:25:00Z', SONNET, 'medium', { callModel: 'opus' }),
    ],
  });

  const report = buildReport({ root, agentsDir });
  assert.deepStrictEqual(
    report.escalations.dispatches.map((d) => [d.agentId, d.fields]).sort((a, b) => a[0].localeCompare(b[0])),
    [['ar-eff', ['effort']], ['cr1', ['model']], ['dr1', ['model']], ['tg1', ['model', 'effort']]]
  );
  assert.deepStrictEqual(
    report.mismatches.map((m) => [m.agentId, m.fields]).sort((a, b) => a[0].localeCompare(b[0])),
    [['ar-unoverridden', ['effort']], ['dr-unverified', ['model']]]
  );
  fields(report.escalations, {
    bySession: [{ session: 'session-esc-1', count: 4, overCap: true }], overCapSessions: [{ session: 'session-esc-1', count: 4, overCap: true }],
  });
});

test('built-in agents: !callModel enforces Explore/Plan/general-purpose rules in mismatches, while explicit callModel never enters mismatches or escalations', () => {
  const root = mkdtemp();
  const agentsDir = makeRoleAgentsDir();
  makeSession(root, {
    dispatches: [
      one('ex-bad', 'Explore', '2026-11-12T01:00:00Z', OPUS, 'low', { isBuiltIn: true }),
      one('ex-ok', 'Explore', '2026-11-12T01:02:00Z', HAIKU, 'low', { isBuiltIn: true }),
      one('pl-bad', 'Plan', '2026-11-12T01:04:00Z', SONNET, 'high', { isBuiltIn: true }),
      one('pl-ok', 'Plan', '2026-11-12T01:06:00Z', OPUS, 'high', { isBuiltIn: true }),
      one('gp-edit-bad', 'general-purpose', '2026-11-12T01:08:00Z', HAIKU, 'medium', { isBuiltIn: true, tools: ['Edit'] }),
      one('gp-cmd-bad', 'general-purpose', '2026-11-12T01:10:00Z', SONNET, 'medium', { isBuiltIn: true, tools: ['Bash'] }),
      one('gp-ro-ok', 'general-purpose', '2026-11-12T01:12:00Z', HAIKU, 'medium', { isBuiltIn: true, tools: ['Read'] }),
      one('ex-explicit', 'Explore', '2026-11-12T01:14:00Z', OPUS, 'low', { callModel: 'opus', isBuiltIn: true }),
      one('pl-explicit', 'Plan', '2026-11-12T01:16:00Z', FABLE, 'high', { callModel: 'fable', isBuiltIn: true }),
      one('gp-explicit', 'general-purpose', '2026-11-12T01:18:00Z', FABLE, 'medium', { callModel: 'fable', isBuiltIn: true, tools: ['Write'] }),
    ],
  });

  const report = buildReport({ root, agentsDir });
  assert.strictEqual(report.noDeclaredTier, 10);
  assert.deepStrictEqual(report.escalations.dispatches, []);
  assert.deepStrictEqual(
    report.mismatches .map((m) => [m.agentId, m.agentType, m.declaredModel, m.actualModel, m.callModel]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['ex-bad', 'Explore', 'haiku', OPUS, null], ['gp-cmd-bad', 'general-purpose', 'haiku', SONNET, null],
      ['gp-edit-bad', 'general-purpose', 'sonnet', HAIKU, null], ['pl-bad', 'Plan', 'opus', SONNET, null],
    ]
  );
});

test('escalations: session cap (>2) flagging, sorting, and text formatting', () => {
  const root = mkdtemp();
  const agentsDir = makeRoleAgentsDir();
  const upDispatch = (id, ts) => ({ id, agentType: 'dhpk:code-reviewer', callModel: 'opus', records: [assistant({ ts, model: OPUS, effort: 'high' })] });
  makeSession(root, {
    session: 'session-gamma',
    dispatches: [upDispatch('g1', '2026-11-12T01:00:00Z'), upDispatch('g2', '2026-11-12T01:01:00Z'), upDispatch('g3', '2026-11-12T01:02:00Z')],
  });
  makeSession(root, { session: 'session-beta', dispatches: [upDispatch('b1', '2026-11-12T02:00:00Z'), upDispatch('b2', '2026-11-12T02:01:00Z')] });
  makeSession(root, {
    session: 'session-alpha',
    dispatches: [upDispatch('a1', '2026-11-12T03:00:00Z'), upDispatch('a2', '2026-11-12T03:01:00Z'), upDispatch('a3', '2026-11-12T03:02:00Z')],
  });

  const report = buildReport({ root, agentsDir });
  assert.strictEqual(report.escalations.capPerSession, 2);
  assert.deepStrictEqual(report.mismatches, []);
  fields(report.escalations, {
    bySession: [
    { session: 'session-alpha', count: 3, overCap: true },
    { session: 'session-gamma', count: 3, overCap: true },
    { session: 'session-beta', count: 2, overCap: false },
  ],
    overCapSessions: [
    { session: 'session-alpha', count: 3, overCap: true },
    { session: 'session-gamma', count: 3, overCap: true },
  ],
  });

  const text = cli(['--root', root, '--agents-dir', agentsDir]).stdout;
  assert.match(text, /mismatches vs role defaults & built-in rules: 0 \(0 dispatches have no declared tier\)/);
  assert.match(text, /escalations \(explicit call upgrades; cap 2\/session\): 8 dispatches, 3 sessions, 2 over cap \(>2\)/);
  assert.match(text, /^  session session-alpha: 3 escalations \[OVER CAP >2\]$/m);
  assert.match(text, /^  session session-beta: 2 escalations$/m);
  assert.match(text, /^  session session-gamma: 3 escalations \[OVER CAP >2\]$/m);
});

test('generalPurpose separates built-in command triggers from role-candidate triggers in JSON and text', () => {
  const root = mkdtemp();
  const agentsDir = makeRoleAgentsDir();
  const cmd = (ts, name) => ({ type: 'user', timestamp: ts, message: { role: 'user', content: `<command-name>${name}</command-name>` } });
  makeSession(root, {
    session: 'session-gp-1',
    dispatches: [
      one('bi1', 'general-purpose', '2026-11-12T01:01:00Z', SONNET, 'medium', { callModel: 'sonnet', isBuiltIn: true, trigger: cmd('2026-11-12T01:00:00Z', '/simplify'), tools: ['Edit'] }),
      one('bi2', 'general-purpose', '2026-11-12T02:01:00Z', HAIKU, 'low', { callModel: 'haiku', isBuiltIn: true, trigger: cmd('2026-11-12T02:00:00Z', '/model'), tools: ['Read'] }),
      one('bi3', 'general-purpose', '2026-11-12T03:01:00Z', SONNET, 'medium', { callModel: 'sonnet', isBuiltIn: true, trigger: cmd('2026-11-12T03:00:00Z', '/compact'), tools: ['Bash'] }),
      one('rc1', 'general-purpose', '2026-11-12T04:01:00Z', SONNET, 'medium', { callModel: 'sonnet', isBuiltIn: true, trigger: cmd('2026-11-12T04:00:00Z', '/dhpk:simplify'), tools: ['Write'] }),
      one('rc2', 'general-purpose', '2026-11-12T05:01:00Z', SONNET, 'medium', { callModel: 'sonnet', isBuiltIn: true, trigger: cmd('2026-11-12T05:00:00Z', '/flow-drive'), tools: ['Bash'] }),
      one('rc3', 'general-purpose', '2026-11-12T06:01:00Z', HAIKU, 'low', { callModel: 'haiku', isBuiltIn: true, trigger: skillTrigger('2026-11-12T06:00:00Z', 'simplify'), tools: ['Grep'] }),
    ],
  });
  makeSession(root, {
    session: 'session-gp-2',
    dispatches: [one('rc4', 'general-purpose', '2026-11-12T07:00:00Z', HAIKU, 'low', { callModel: 'haiku', isBuiltIn: true, tools: ['Read'] })],
  });

  const gp = buildReport({ root, agentsDir }).generalPurpose;
  fields(gp, {
    total: 7,
    builtinCommand: {
    total: 3,
    buckets: { edits: 1, commandsOnly: 1, readOnly: 1 },
    byModel: { [SONNET]: 2, [HAIKU]: 1 },
    byTrigger: { 'command:/simplify': 1, 'command:/model': 1, 'command:/compact': 1 },
  },
    roleCandidates: {
    total: 4,
    buckets: { edits: 1, commandsOnly: 1, readOnly: 2 },
    byModel: { [SONNET]: 2, [HAIKU]: 2 },
    byTrigger: { 'command:/dhpk:simplify': 1, 'command:/flow-drive': 1, 'skill:simplify': 1, unknown: 1 },
  },
  });

  const text = cli(['--root', root, '--agents-dir', agentsDir]).stdout;
  assert.match(text, /  built-in command triggers: 3 dispatches; edits 1, commands-only 1, read-only 1/);
  assert.match(text, /  role-candidate triggers: 4 dispatches; edits 1, commands-only 1, read-only 2/);
});

test('merge: escalations track host+session uniqueness, strip unknown dispatch keys, and reject malformed escalations/gp groups', () => {
  const agentsDir = makeRoleAgentsDir();
  const buildHost = (host, sessionSpecs) => {
    const root = mkdtemp();
    for (const [session, ids] of sessionSpecs) {
      makeSession(root, {
        session,
        dispatches: ids.map((id, i) => ({
          id,
          agentType: 'dhpk:code-reviewer',
          callModel: 'opus',
          records: [assistant({ ts: `2026-11-12T0${i + 1}:00:00Z`, model: OPUS, effort: 'high' })],
        })),
      });
    }
    const r = cli(['--root', root, '--agents-dir', agentsDir, '--host', host, '--json']);
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };

  // Same session id on two hosts must NOT combine to exceed capPerSession (2 + 2 !== 4).
  const hostA = buildHost('host-a', [['shared-session', ['a1', 'a2']], ['over-session', ['a3', 'a4', 'a5']]]);
  const hostB = buildHost('host-b', [['shared-session', ['b1', 'b2']]]);
  const aStrippable = clone(hostA);
  aStrippable.escalations.dispatches[0].extraInjectedField = 'strip-me';
  const merged = mergedJson([aStrippable, hostB]);
  assert.strictEqual(merged.escalations.capPerSession, 2);
  assert.strictEqual(merged.escalations.dispatches[0].extraInjectedField, undefined);
  fields(merged.escalations, {
    bySession: [
    { host: 'host-a', session: 'over-session', count: 3, overCap: true },
    { host: 'host-a', session: 'shared-session', count: 2, overCap: false },
    { host: 'host-b', session: 'shared-session', count: 2, overCap: false },
  ],
    overCapSessions: [{ host: 'host-a', session: 'over-session', count: 3, overCap: true }],
  });
  const mergedText = mergeCli([hostA, hostB]).stdout;
  assert.match(mergedText, /escalations \(explicit call upgrades; cap 2\/session\): 7 dispatches, 3 sessions, 1 over cap \(>2\)/);
  assert.match(mergedText, /^  session host-a over-session: 3 escalations \[OVER CAP >2\]$/m);
  assert.match(mergedText, /^  session host-a shared-session: 2 escalations$/m);
  assert.match(mergedText, /^  session host-b shared-session: 2 escalations$/m);

  // Structural validation rejections without leaking secret keys.
  const secretKey = 'SECRET-ESC-GP-KEY';
  const badVariants = [
    () => { const c = clone(hostA); delete c.escalations; return c; },
    () => { const c = clone(hostA); c.escalations.capPerSession = 3; return c; },
    () => { const c = clone(hostA); c.escalations.dispatches[0].fields = ['unknown-field']; return c; },
    () => { const c = clone(hostA); c.escalations.bySession[0].overCap = false; return c; },
    () => { const c = clone(hostA); c.escalations.overCapSessions = []; return c; },
    () => { const c = clone(hostA); delete c.generalPurpose.builtinCommand; return c; },
    () => { const c = clone(hostA); delete c.generalPurpose.roleCandidates.total; return c; },
    () => { const c = clone(hostA); c.generalPurpose.builtinCommand.byTrigger[secretKey] = 'bad-count'; return c; },
  ];
  for (const makeBad of badVariants) {
    const res = mergeCli([makeBad(), hostB]);
    assertRejected(res, 'bad escalations or gp group');
    assert.ok(!res.stderr.includes(secretKey), 'secret key leaked in error');
  }
});

// --dispatch <toolUseId>: Host-recorded effective model/effort of one dispatch (#1659).
function dispatchFixture(records, extra = {}, session = {}) {
  const root = mkdtemp();
  makeSession(root, { ...session, dispatches: [{ id: 'd1', agentType: 'dhpk:fast-worker', callModel: 'sonnet', records, ...extra }] });
  return root;
}

const DISPATCH_TS = '2026-11-05T01:00:00Z';
const SONNET_REC = [assistant({ ts: DISPATCH_TS, model: SONNET, effort: 'high' })];
const dispatchCli = (root, ...args) => cli(['--root', root, '--dispatch', 'toolu-d1', ...args]);
const dispatchRun = (records, extra, ...args) => dispatchCli(dispatchFixture(records, extra), ...args);
const turnOf = (model, effort) => [assistant({ ts: DISPATCH_TS, model, effort })];
const hasLines = (r, ...lines) => lines.forEach((line) => assert.ok(r.stdout.includes(line), r.stdout));

test('--dispatch: meta effort and the transcript effort are both reported when the Agent call passes effort', () => {
  const r = dispatchRun(SONNET_REC, { callEffort: 'high', metaEffort: 'high' });
  hasLines(r, 'Model/effort: claude-sonnet-5-5 / high\n', 'Requested (Agent call): sonnet / high\n');
});

test('--dispatch: requested effort falls back to the parent Agent call when the meta lacks it', () => {
  const r = dispatchRun(SONNET_REC, { callEffort: 'high' }, '--json');
  assert.strictEqual(JSON.parse(r.stdout).requestedEffort, 'high');
});

test('--dispatch: a missing transcript still exits 0 with UNKNOWN fields and an evidence line', () => {
  const root = dispatchFixture(SONNET_REC, { noTranscript: true });
  const r = dispatchCli(root);
  assert.strictEqual(r.status, 0, r.stderr);
  hasLines(r, 'Model/effort: UNKNOWN / UNKNOWN\n', 'Evidence: missing transcript\n');
  assert.strictEqual(JSON.parse(dispatchCli(root, '--json').stdout).evidence, 'missing');
});

test('--dispatch: a transcript without a model reports model UNKNOWN', () => {
  const rec = assistant({ ts: DISPATCH_TS, model: 'x', effort: 'low' });
  delete rec.message.model;
  hasLines(dispatchRun([rec]), 'Model/effort: UNKNOWN / low\n');
});

test('--dispatch: a name failing the safe-name rule is UNKNOWN, not "other"', () => {
  const r = dispatchRun(turnOf('bad model!', 'low'));
  hasLines(r, 'Model/effort: UNKNOWN / low\n');
  assert.ok(!r.stdout.includes('other'), r.stdout);
});

test('--dispatch: --project narrows the search to the named project only', () => {
  const root = mkdtemp();
  makeSession(root, { project: '-proj-one', dispatches: [{ id: 'd1', agentType: 'dhpk:fast-worker', records: SONNET_REC }] });
  assert.strictEqual(dispatchCli(root, '--project', 'proj-one').status, 0);
  assert.strictEqual(dispatchCli(root, '--project', 'proj-two').status, 1);
});

test('--dispatch without a value is a usage error (exit 64)', () => {
  assert.strictEqual(cli(['--dispatch']).status, 64);
});

test('--dispatch: Agent call omits effort, so the requested line says omitted next to the recorded effort', () => {
  // Dispatch config role says sonnet:high; the Agent call passes model only.
  const r = dispatchRun(turnOf(SONNET, 'medium'));
  assert.strictEqual(r.status, 0, r.stderr);
  hasLines(r, 'Model/effort: claude-sonnet-5-5 / medium\n', 'Requested (Agent call): sonnet / omitted\n');
  assert.ok(!r.stdout.includes(PROMPT_SENTINEL) && !r.stdout.includes(DESCRIPTION_SENTINEL));
});

test('--dispatch: records without effort give effort UNKNOWN and keep the model', () => {
  const r = dispatchRun(turnOf(SONNET));
  assert.strictEqual(r.status, 0, r.stderr);
  hasLines(r, 'Model/effort: claude-sonnet-5-5 / UNKNOWN\n');
});

test('--dispatch: an unknown toolUseId exits 1 and never leaks prompt or description content', () => {
  const r = cli(['--root', dispatchFixture(turnOf(SONNET, 'low')), '--dispatch', 'toolu-nope']);
  assert.strictEqual(r.status, 1);
  assert.ok(r.stderr.includes('dispatch-telemetry-report: no subagent dispatch with toolUseId "toolu-nope"'), r.stderr);
  for (const text of [r.stdout, r.stderr]) {
    assert.ok(!text.includes(PROMPT_SENTINEL) && !text.includes(DESCRIPTION_SENTINEL));
  }
});

test('--dispatch cannot be combined with --merge, --since, --until or --host (exit 64)', () => {
  for (const extra of [['--merge', 'y'], ['--since', '2026-11-01'], ['--until', '2026-11-02'], ['--host', 'h1']]) {
    const r = cli(['--dispatch', 'x', ...extra]);
    assert.strictEqual(r.status, 64, extra.join(' '));
    assert.match(r.stderr, /--dispatch cannot be combined with/);
  }
});

test('--dispatch --json has the documented shape with null for missing values', () => {
  const r = dispatchRun(turnOf(SONNET), {}, '--json');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), {
    toolUseId: 'toolu-d1', agentType: 'dhpk:fast-worker', model: SONNET, effort: null, requestedModel: 'sonnet', requestedEffort: null, evidence: 'ok',
  });
});

// ---- #1762: main-session (orchestrator) measurement ----

const MAIN_USAGE = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 };
const MAIN_EXTRA_USAGE = { input_tokens: 200, output_tokens: 70, cache_read_input_tokens: 3000, cache_creation_input_tokens: 800 };

const mainTurn = (ts, id, usage, model = OPUS) => ({
  type: 'assistant', timestamp: ts, message: { id, model, ...(usage ? { usage } : {}), content: [] },
});

// Two dispatches (1000 prompt tokens each); the parent turns carry usage.
function mainRoot({ extra = [], session = 'session-0001', project, parentUsage = MAIN_USAGE, model = OPUS } = {}) {
  const root = mkdtemp();
  makeSession(root, {
    ...(project ? { project } : {}),
    session,
    parentTurn: { model, usage: parentUsage },
    dispatches: [arch('m1', '2026-11-05T01:00:00Z'), arch('m2', '2026-11-05T02:00:00Z')],
    parentExtra: extra,
  });
  return root;
}

function mainJson(root, extra = [], host = 'host-m') {
  const r = cli(['--root', root, '--agents-dir', makeAgentsDir(), '--host', host, '--json', ...extra], { TZ: 'UTC' });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

const MAIN_EXTRA = [
  mainTurn('2026-11-05T03:00:00Z', 'mx', { ...MAIN_EXTRA_USAGE, input_tokens: 1, cache_read_input_tokens: 1 }),
  mainTurn('2026-11-05T03:00:01Z', 'mx', MAIN_EXTRA_USAGE),
];

test('mainSessions: known parent and sub-agent transcripts yield turns, prompt, output, peak, models, cost and share', () => {
  const report = mainJson(mainRoot({ extra: MAIN_EXTRA }));
  assert.strictEqual(report.mainSessions.metric, METRIC);
  assert.strictEqual(report.mainSessions.sessions.length, 1);
  const [entry] = report.mainSessions.sessions;
  fields(entry, {
    session: 'session-0001', turns: 3, promptTokens: 6000, outputTokens: 170, peakPromptTokens: 4000,
    models: [OPUS], subagentPromptTokens: 2000, orchestratorShare: 0.75, complete: true, usageMissingTurns: 0,
  });
  near(entry.estimatedCost, 0.00996, 'estimatedCost');
  fields(report.mainSessions.totals, {
    sessions: 1, turns: 3, promptTokens: 6000, outputTokens: 170, peakPromptTokens: 4000,
    subagentPromptTokens: 2000, orchestratorShare: 0.75, usageMissingTurns: 0, incompleteSessions: 0, unpricedSessions: 0,
  });
  near(report.mainSessions.totals.estimatedCost, 0.00996, 'totals cost');
});

test('mainSessions: turns repeated under one message id count once and the last copy wins', () => {
  const [entry] = mainJson(mainRoot({ extra: MAIN_EXTRA })).mainSessions.sessions;
  assert.strictEqual(entry.turns, 3);
  assert.strictEqual(entry.peakPromptTokens, 4000);
});

test('mainSessions: a parent turn without usage marks the session incomplete and never reads as 0', () => {
  const report = mainJson(mainRoot({ extra: [mainTurn('2026-11-05T03:00:00Z', 'nu', null)] }));
  const [entry] = report.mainSessions.sessions;
  fields(entry, { turns: 3, promptTokens: 2000, peakPromptTokens: 1000, complete: false, usageMissingTurns: 1 });
  fields(report.mainSessions.totals, { usageMissingTurns: 1, incompleteSessions: 1 });
});

test('mainSessions: a session with no measured parent turn has a null peak', () => {
  const root = mkdtemp();
  makeSession(root, {
    dispatches: [arch('n1', '2026-11-05T01:00:00Z')],
    parentExtra: [mainTurn('2026-11-05T03:00:00Z', 'nu', null)],
  });
  const [entry] = mainJson(root).mainSessions.sessions;
  fields(entry, { peakPromptTokens: null, complete: false, usageMissingTurns: 2 });
  assert.strictEqual(mainJson(root).mainSessions.totals.peakPromptTokens, null);
});

test('mainSessions: a missing parent transcript keeps missingParent and yields no entry', () => {
  const root = mkdtemp();
  makeSession(root, { dispatches: [arch('p1', '2026-11-05T01:00:00Z')], skipParent: true });
  const report = mainJson(root);
  assert.strictEqual(report.skipped.missingParent, 1);
  assert.deepStrictEqual(report.mainSessions.sessions, []);
  fields(report.mainSessions.totals, { sessions: 0, turns: 0, promptTokens: 0, peakPromptTokens: null, orchestratorShare: null });
});

test('mainSessions: an unpriced model reports unknown cost, counted in unpricedSessions', () => {
  const report = mainJson(mainRoot({ model: 'claude-unpriced-9-9' }));
  assert.strictEqual(report.mainSessions.sessions[0].estimatedCost, 'unknown');
  fields(report.mainSessions.totals, { unpricedSessions: 1, estimatedCost: 0 });
});

test('mainSessions: a window with no parent turn inside it yields no entry', () => {
  const root = mainRoot();
  assert.strictEqual(mainJson(root, ['--since', '2026-11-06T00:00Z']).mainSessions.sessions.length, 0);
  assert.strictEqual(mainJson(root, ['--since', '2026-11-05T00:00Z']).mainSessions.sessions.length, 1);
});

test('mainSessions: help explains that reports missing completeness counters must be regenerated', () => {
  const help = cli(['--help']);
  assert.strictEqual(help.status, 0, help.stderr);
  assert.match(help.stdout, /--merge.*mainSessions/s);
  assert.match(help.stdout, /corruptLines.*subagentUsageMissingTurns.*subagentSkippedDispatches.*subagentCorruptLines/s);
  assert.match(help.stdout, /regenerate/i);
});

test('mainSessions: existing report fields are unchanged apart from the new section', () => {
  const report = mainJson(mainRoot());
  assert.deepStrictEqual(Object.keys(report).slice(-3), ['oversized', 'mainSessions', 'skipped']);
});

test('mainSessions: text output has a totals line then one line per session sorted by prompt tokens desc', () => {
  const root = mainRoot({ extra: MAIN_EXTRA });
  makeSession(root, {
    session: 'session-0002',
    parentTurn: { model: OPUS, usage: { ...MAIN_USAGE, cache_read_input_tokens: 100 } },
    dispatches: [arch('z1', '2026-11-05T05:00:00Z')],
    parentExtra: [mainTurn('2026-11-05T05:30:00Z', 'zz', null)],
  });
  const text = runRoot(root).stdout;
  assert.match(text, /^main sessions \(orchestrator; prompt proxy\): 2 sessions, 5 turns, prompt 6200, output 220, peak 4000, share 0\.6739 UNKNOWN: 1 turn\(s\) without usage \(share UNKNOWN: parent turns are missing usage\)$/m);
  const lines = text.split('\n');
  const first = lines.findIndex((l) => l.startsWith('  session-0001:'));
  const second = lines.findIndex((l) => l.startsWith('  session-0002:'));
  assert.ok(first > 0 && second > first, 'session-0001 (6000) sorts before session-0002 (200)');
  assert.match(lines[first], /^  session-0001: turns 3, prompt 6000, output 170, peak 4000, share 0\.7500, cost \$0\.0100$/);
  assert.match(lines[second], /UNKNOWN: 1 turn\(s\) without usage$/);
  assert.ok(text.indexOf('oversized dispatches') < text.indexOf('main sessions'));
});

function mainHost(host, session, extra = []) {
  return mainJson(mainRoot({ extra, session }), [], host);
}

test('mainSessions: merge sums counters, recomputes the share, adds host and keeps the session order', () => {
  const a = mainHost('host-a', 'session-a', MAIN_EXTRA);
  const b = mainHost('host-b', 'session-b');
  const m = mergedJson([a, b]);
  fields(m.mainSessions.totals, {
    sessions: 2, turns: 5, promptTokens: 8000, outputTokens: 270, peakPromptTokens: 4000,
    subagentPromptTokens: 4000, orchestratorShare: 0.666667, incompleteSessions: 0,
  });
  assert.deepStrictEqual(m.mainSessions.sessions.map((s) => [s.host, s.session]), [['host-a', 'session-a'], ['host-b', 'session-b']]);
  assert.strictEqual(m.mainSessions.metric, METRIC);
  const text = mergeCli([a, b]).stdout;
  assert.match(text, /^main sessions .*: 2 sessions, 5 turns/m);
  assert.match(text, /^  host-a session-a: turns 3/m);
});

test('mainSessions: merge rejects an input without the section or with a malformed one', () => {
  const a = mainHost('host-a', 'session-a');
  const b = mainHost('host-b', 'session-b', MAIN_EXTRA);
  const mutations = {
    missing: (c) => { delete c.mainSessions; },
    'not an object': (c) => { c.mainSessions = 7; },
    'sessions not array': (c) => { c.mainSessions.sessions = {}; },
    'totals missing': (c) => { delete c.mainSessions.totals; },
    'metric differs': (c) => { c.mainSessions.metric = 'other'; },
    'entry not object': (c) => { c.mainSessions.sessions = [7]; },
    'session not string': (c) => { c.mainSessions.sessions[0].session = 3; },
    'turns negative': (c) => { c.mainSessions.sessions[0].turns = -1; },
    'promptTokens not number': (c) => { c.mainSessions.sessions[0].promptTokens = 'x'; },
    'peak null while complete': (c) => { c.mainSessions.sessions[0].peakPromptTokens = null; },
    'complete mismatch': (c) => { c.mainSessions.sessions[0].complete = false; },
    'models not array': (c) => { c.mainSessions.sessions[0].models = 'x'; },
    'cost bad': (c) => { c.mainSessions.sessions[0].estimatedCost = 'cheap'; },
    'share out of range': (c) => { c.mainSessions.sessions[0].orchestratorShare = 2; },
    'totals counter missing': (c) => { delete c.mainSessions.totals.turns; },
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const broken = clone(b);
    mutate(broken);
    assertRejected(mergeCli([a, broken]), name);
  }
  const old = clone(b);
  delete old.mainSessions;
  assertRejected(mergeCli([a, old], ['--json']), 'json');
});

test('mainSessions: merge rejects older entries missing completeness counters as a format error', () => {
  const a = mainHost('host-a', 'session-a');
  const old = mainHost('host-b', 'session-b');
  for (const entry of old.mainSessions.sessions) {
    delete entry.corruptLines;
    delete entry.subagentUsageMissingTurns;
    delete entry.subagentSkippedDispatches;
    delete entry.subagentCorruptLines;
  }
  const result = mergeCli([a, old]);
  assertRejected(result, 'old mainSessions entry');
  assert.match(result.stderr, /malformed mainSessions entry/);
});

test('mainSessions: merge drops unknown fields and a spoofed host on session entries', () => {
  const a = mainHost('host-a', 'session-a');
  const b = mainHost('host-b', 'session-b');
  b.mainSessions.sessions[0].host = 'spoofed';
  b.mainSessions.sessions[0].surprise = 'SURPRISE-VALUE';
  const m = mergedJson([a, b]);
  assert.strictEqual(m.mainSessions.sessions.find((s) => s.session === 'session-b').host, 'host-b');
  assert.ok(!JSON.stringify(m).includes('SURPRISE-VALUE'));
});

// ---- #1762 review fixes: per-turn windowing, share completeness, totals flags ----

const WINDOW_AB = ['--since', '2026-11-04T00:00Z', '--until', '2026-11-07T12:00Z'];

test('mainSessions: parent turns inside the window count even when every dispatch is after --until', () => {
  const root = mkdtemp();
  makeSession(root, {
    parentTurn: { model: OPUS, usage: MAIN_USAGE },
    dispatches: [
      arch('wa1', '2026-11-07T01:00:00Z', { callTs: '2026-11-05T01:00:00Z' }),
      arch('wa2', '2026-11-07T02:00:00Z', { callTs: '2026-11-05T02:00:00Z' }),
    ],
  });
  const [entry] = mainJson(root, ['--since', '2026-11-05T00:00Z', '--until', '2026-11-06T00:00Z']).mainSessions.sessions;
  fields(entry, { turns: 2, promptTokens: 2000, subagentPromptTokens: 0, orchestratorShare: 1, shareComplete: true });
});

test('mainSessions: only the parent turns inside the window count, with dispatches on both sides of it', () => {
  const root = mkdtemp();
  const extra = [];
  for (let i = 0; i < 10; i += 1) extra.push(mainTurn(`2026-11-${String(i + 1).padStart(2, '0')}T00:00:00Z`, `wb${i}`, MAIN_EXTRA_USAGE));
  makeSession(root, {
    parentTurn: { model: OPUS, usage: MAIN_USAGE },
    dispatches: [arch('wb1', '2026-11-02T01:00:00Z'), arch('wb2', '2026-11-05T01:00:00Z')],
    parentExtra: extra,
  });
  const [entry] = mainJson(root, WINDOW_AB).mainSessions.sessions;
  // Days 4-7 (4 extra turns of 4000) plus the in-window Agent-call turn (1000); one dispatch (1000) is in the window.
  fields(entry, { turns: 5, promptTokens: 17000, peakPromptTokens: 4000, subagentPromptTokens: 1000, orchestratorShare: 0.944444 });
});

test('mainSessions: a first parent turn before --since does not hide the later in-window turns', () => {
  const root = mainRoot({ extra: [mainTurn('2026-11-03T00:00:00Z', 'wc0', MAIN_EXTRA_USAGE)] });
  const [entry] = mainJson(root, ['--since', '2026-11-04T00:00Z']).mainSessions.sessions;
  fields(entry, { turns: 2, promptTokens: 2000, subagentPromptTokens: 2000, orchestratorShare: 0.5 });
});

test('mainSessions: an undated parent turn under a window is counted in skipped.undated, not in the entry', () => {
  const undated = mainTurn('2026-11-05T03:00:00Z', 'ud', MAIN_EXTRA_USAGE);
  delete undated.timestamp;
  const report = mainJson(mainRoot({ extra: [undated] }), ['--since', '2026-11-05T00:00Z']);
  assert.strictEqual(report.mainSessions.sessions[0].turns, 2);
  assert.strictEqual(report.skipped.undated, 1);
});

const noPromptUsage = { input_tokens: 1000, output_tokens: 5 };

test('mainSessions: a sub-agent turn without usage makes the share incomplete while complete stays true', () => {
  const root = mkdtemp();
  makeSession(root, {
    parentTurn: { model: OPUS, usage: MAIN_USAGE },
    dispatches: [arch('su1', '2026-11-05T01:00:00Z', { usage: noPromptUsage })],
  });
  const report = mainJson(root);
  const [entry] = report.mainSessions.sessions;
  fields(entry, { complete: true, subagentUsageMissingTurns: 1, subagentSkippedDispatches: 0, shareComplete: false });
  assert.strictEqual(typeof entry.orchestratorShare, 'number');
  fields(report.mainSessions.totals, { subagentUsageMissingTurns: 1, subagentSkippedDispatches: 0, shareComplete: false });
});

test('mainSessions: a skipped dispatch is counted in subagentSkippedDispatches and makes the share incomplete', () => {
  const root = mkdtemp();
  makeSession(root, {
    parentTurn: { model: OPUS, usage: MAIN_USAGE },
    dispatches: [arch('sk1', '2026-11-05T01:00:00Z'), arch('sk2', '2026-11-05T02:00:00Z', { noTranscript: true })],
  });
  const [entry] = mainJson(root).mainSessions.sessions;
  fields(entry, { complete: true, subagentUsageMissingTurns: 0, subagentSkippedDispatches: 1, shareComplete: false });
});

test('mainSessions: a dispatch outside the window is not a skipped dispatch', () => {
  const root = mkdtemp();
  makeSession(root, {
    parentTurn: { model: OPUS, usage: MAIN_USAGE },
    dispatches: [arch('ow1', '2026-11-05T01:00:00Z'), arch('ow2', '2026-11-01T02:00:00Z', { callTs: '2026-11-05T02:00:00Z' })],
  });
  const [entry] = mainJson(root, WINDOW_AB).mainSessions.sessions;
  fields(entry, { subagentSkippedDispatches: 0, shareComplete: true });
});

test('mainSessions: text flags an incomplete share on the session line and both flags on the totals line', () => {
  const root = mkdtemp();
  makeSession(root, {
    parentTurn: { model: OPUS, usage: MAIN_USAGE },
    dispatches: [arch('tx1', '2026-11-05T01:00:00Z', { usage: noPromptUsage })],
    parentExtra: [mainTurn('2026-11-05T03:00:00Z', 'nu', null)],
  });
  const text = runRoot(root).stdout;
  assert.match(text, /^main sessions .*share \d\.\d{4} UNKNOWN: 1 turn\(s\) without usage \(share UNKNOWN: parent turns are missing usage; sub-agent turns are missing usage\)$/m);
  assert.match(text, /^  session-0001: .*share \d\.\d{4} \(share UNKNOWN: parent turns are missing usage; sub-agent turns are missing usage\), cost .* UNKNOWN: 1 turn\(s\) without usage$/m);
});

test('mainSessions: text totals line has no flags when everything was measured', () => {
  const text = runRoot(mainRoot()).stdout;
  assert.match(text, /^main sessions \(orchestrator; prompt proxy\): 1 session, 2 turns, prompt 2000, output 100, peak 1000, share 0\.5000$/m);
  assert.ok(!/measurement incomplete/.test(text));
});

test('mainSessions: totals line flags only the share when the parent turns are all measured', () => {
  const root = mkdtemp();
  makeSession(root, {
    parentTurn: { model: OPUS, usage: MAIN_USAGE },
    dispatches: [arch('tf1', '2026-11-05T01:00:00Z', { noTranscript: true }), arch('tf2', '2026-11-05T02:00:00Z')],
  });
  assert.match(runRoot(root).stdout, /^main sessions .*share \d\.\d{4} \(share UNKNOWN: sub-agent dispatches were skipped\)$/m);
});

test('mainSessions: merge sums the sub-agent counters and recomputes shareComplete', () => {
  const dirty = (host, session, extra) => {
    const root = mkdtemp();
    makeSession(root, {
      session,
      parentTurn: { model: OPUS, usage: MAIN_USAGE },
      dispatches: [arch('mg1', '2026-11-05T01:00:00Z', extra)],
    });
    return mainJson(root, [], host);
  };
  const a = dirty('host-a', 'session-a', { usage: noPromptUsage });
  const b = dirty('host-b', 'session-b', {});
  const clean = mergedJson([b, dirty('host-c', 'session-c', {})]);
  assert.strictEqual(clean.mainSessions.totals.shareComplete, true);
  const m = mergedJson([a, b]);
  fields(m.mainSessions.totals, { subagentUsageMissingTurns: 1, subagentSkippedDispatches: 0, shareComplete: false });
  assert.deepStrictEqual(m.mainSessions.sessions.map((e) => [e.host, e.shareComplete]).sort(), [['host-a', false], ['host-b', true]]);
  const skip = dirty('host-d', 'session-d', { noTranscript: true });
  fields(mergedJson([a, skip]).mainSessions.totals, { subagentUsageMissingTurns: 1, subagentSkippedDispatches: 1 });
});

test('mainSessions: merge rejects malformed sub-agent counters and a shareComplete that contradicts them', () => {
  const a = mainHost('host-a', 'session-a');
  const b = mainHost('host-b', 'session-b');
  const mutations = {
    'missing counter': (c) => { delete c.mainSessions.sessions[0].subagentUsageMissingTurns; },
    'negative counter': (c) => { c.mainSessions.sessions[0].subagentSkippedDispatches = -1; },
    'fractional counter': (c) => { c.mainSessions.sessions[0].subagentUsageMissingTurns = 1.5; },
    'shareComplete missing': (c) => { delete c.mainSessions.sessions[0].shareComplete; },
    'shareComplete contradicts counters': (c) => { c.mainSessions.sessions[0].subagentSkippedDispatches = 1; },
    'totals shareComplete missing': (c) => { delete c.mainSessions.totals.shareComplete; },
    'totals counter missing': (c) => { delete c.mainSessions.totals.subagentSkippedDispatches; },
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const broken = clone(b);
    mutate(broken);
    assertRejected(mergeCli([a, broken]), name);
  }
});

// ---- #1762 follow-up: corrupt transcript lines, marker text, merge share check ----

const BROKEN_LINE = '{"type":"assistant", this line is not json';

const metaFile = (root, id) => path.join(root, '-fake-project-a', 'session-0001', 'subagents', `agent-${id}.meta.json`);

const SESSION_KEYS = [
  'session', 'turns', 'promptTokens', 'outputTokens', 'peakPromptTokens', 'models', 'estimatedCost',
  'subagentPromptTokens', 'orchestratorShare', 'complete', 'usageMissingTurns', 'corruptLines',
  'subagentUsageMissingTurns', 'subagentSkippedDispatches', 'subagentCorruptLines', 'shareComplete',
];
const TOTAL_KEYS = [
  'sessions', 'turns', 'promptTokens', 'outputTokens', 'peakPromptTokens', 'estimatedCost', 'unpricedSessions',
  'subagentPromptTokens', 'orchestratorShare', 'usageMissingTurns', 'corruptLines', 'incompleteSessions',
  'subagentUsageMissingTurns', 'subagentSkippedDispatches', 'subagentCorruptLines', 'shareComplete',
];

test('mainSessions: corrupt parent lines are counted when every surviving turn is outside the window', () => {
  const report = mainJson(mainRoot({ extra: [BROKEN_LINE] }), ['--since', '2026-11-06T00:00Z']);
  assert.deepStrictEqual(report.mainSessions.sessions, []);
  assert.strictEqual(report.skipped.corruptJson, 1);
});

// One good dispatch plus one built by `bad(root)`; returns the only session entry.
function skipCaseEntry(bad, extra = []) {
  const root = mkdtemp();
  makeSession(root, {
    parentTurn: { model: OPUS, usage: MAIN_USAGE },
    dispatches: [arch('ok1', '2026-11-05T01:00:00Z'), bad.dispatch],
  });
  if (bad.after) bad.after(root);
  const report = mainJson(root, extra);
  return { entry: report.mainSessions.sessions[0], report };
}

const SKIP_CALL_TS = { callTs: '2026-11-05T02:00:00Z' };
const SKIP_CASES = {
  'corrupt meta': { dispatch: arch('bd1', '2026-11-05T02:00:00Z'), after: (root) => fs.writeFileSync(metaFile(root, 'bd1'), '{bad meta') },
  'unreadable transcript': {
    dispatch: arch('bd1', '2026-11-05T02:00:00Z', { noTranscript: true }),
    after: (root) => fs.mkdirSync(path.join(root, '-fake-project-a', 'session-0001', 'subagents', 'agent-bd1.jsonl')),
  },
  'no assistant turn': {
    dispatch: { id: 'bd1', agentType: 'architect', ...SKIP_CALL_TS, records: [{ type: 'user', timestamp: '2026-11-05T02:00:00Z', message: { content: 'x' } }] },
  },
};

for (const [name, skipCase] of Object.entries(SKIP_CASES)) {
  test(`mainSessions: skipped dispatch (${name}) increments subagentSkippedDispatches and clears shareComplete`, () => {
    const { entry, report } = skipCaseEntry(skipCase);
    fields(entry, { complete: true, subagentSkippedDispatches: 1, shareComplete: false });
    fields(report.mainSessions.totals, { subagentSkippedDispatches: 1, shareComplete: false });
  });
}

test('mainSessions: skipped dispatch (undated while a window is set) increments subagentSkippedDispatches and clears shareComplete', () => {
  const { entry } = skipCaseEntry({ dispatch: arch('bd1', undefined, SKIP_CALL_TS) }, ['--since', '2026-11-05T00:00Z']);
  fields(entry, { complete: true, subagentSkippedDispatches: 1, shareComplete: false });
});

test('mainSessions: an undated parent turn with an Agent call counts once in skipped.undated', () => {
  const root = mainRoot({
    extra: [{
      type: 'assistant',
      message: { id: 'ud-call', model: OPUS, usage: MAIN_EXTRA_USAGE, content: [{ type: 'tool_use', id: 'toolu-ud', name: 'Agent', input: { subagent_type: 'architect' } }] },
    }],
  });
  const report = mainJson(root, ['--since', '2026-11-05T00:00Z']);
  assert.strictEqual(report.skipped.undated, 1);
  assert.strictEqual(report.mainSessions.sessions[0].turns, 2);
});

test('mainSessions: several undated parent turns without an Agent call add exactly 1 to skipped.undated', () => {
  const undated = (id) => {
    const turn = mainTurn('2026-11-05T03:00:00Z', id, MAIN_EXTRA_USAGE);
    delete turn.timestamp;
    return turn;
  };
  const report = mainJson(mainRoot({ extra: [undated('u1'), undated('u2'), undated('u3')] }), ['--since', '2026-11-05T00:00Z']);
  assert.strictEqual(report.skipped.undated, 1);
});

// A parent turn without usage: parent side incomplete, sub-agent side fully measured.
const PARENT_ONLY = () => mainRoot({ extra: [mainTurn('2026-11-05T03:00:00Z', 'pu', null)] });

test('mainSessions: totals.shareComplete is false when only the parent side is incomplete', () => {
  const report = mainJson(PARENT_ONLY());
  fields(report.mainSessions.sessions[0], { complete: false, subagentUsageMissingTurns: 0, subagentSkippedDispatches: 0, subagentCorruptLines: 0, shareComplete: false });
  fields(report.mainSessions.totals, { subagentUsageMissingTurns: 0, subagentSkippedDispatches: 0, subagentCorruptLines: 0, incompleteSessions: 1, shareComplete: false });
});

test('mainSessions: merge of an entry incomplete on parent turns only succeeds and keeps shareComplete false', () => {
  const a = mainHost('host-a', 'session-a');
  const b = mainJson(PARENT_ONLY(), [], 'host-b');
  const m = mergedJson([a, b]);
  assert.strictEqual(m.mainSessions.totals.shareComplete, false);
  assert.strictEqual(m.mainSessions.sessions.find((s) => s.host === 'host-b').shareComplete, false);
  assert.strictEqual(m.mainSessions.sessions.find((s) => s.host === 'host-a').shareComplete, true);
});

function subagentCorruptRoot() {
  const root = mkdtemp();
  makeSession(root, {
    parentTurn: { model: OPUS, usage: MAIN_USAGE },
    dispatches: [arch('cs1', '2026-11-05T01:00:00Z'), { ...arch('cs2', '2026-11-05T02:00:00Z'), records: [assistant({ ts: '2026-11-05T02:00:00Z', model: FABLE, effort: 'low' }), BROKEN_LINE, BROKEN_LINE] }],
  });
  return root;
}

test('mainSessions: a corrupt line in a counted sub-agent transcript is counted and clears shareComplete', () => {
  const root = subagentCorruptRoot();
  const report = mainJson(root);
  const [entry] = report.mainSessions.sessions;
  fields(entry, { complete: true, usageMissingTurns: 0, corruptLines: 0, subagentCorruptLines: 2, subagentSkippedDispatches: 0, shareComplete: false });
  fields(report.mainSessions.totals, { corruptLines: 0, subagentCorruptLines: 2, shareComplete: false });
  assert.strictEqual(report.skipped.corruptJson, 2);
});

test('mainSessions: text explains a share made incomplete only by sub-agent corrupt lines', () => {
  const root = subagentCorruptRoot();
  const report = mainJson(root);
  fields(report.mainSessions.sessions[0], { complete: true, usageMissingTurns: 0, corruptLines: 0, subagentUsageMissingTurns: 0, subagentSkippedDispatches: 0, subagentCorruptLines: 2, shareComplete: false });
  const text = runRoot(root).stdout;
  assert.match(text, /^main sessions .*share 0\.5000 \(share UNKNOWN: sub-agent transcripts have corrupt lines\)$/m);
  assert.match(text, /^  session-0001: .*share 0\.5000 \(share UNKNOWN: sub-agent transcripts have corrupt lines\), cost \$0\.0032$/m);
});

test('mainSessions: a corrupt line in a dispatch outside the window is not counted for the session', () => {
  const root = mkdtemp();
  makeSession(root, {
    parentTurn: { model: OPUS, usage: MAIN_USAGE },
    dispatches: [
      arch('co1', '2026-11-05T01:00:00Z'),
      { ...arch('co2', '2026-11-01T02:00:00Z', { callTs: '2026-11-05T02:00:00Z' }), records: [assistant({ ts: '2026-11-01T02:00:00Z', model: FABLE, effort: 'low' }), BROKEN_LINE] },
    ],
  });
  const report = mainJson(root, WINDOW_AB);
  fields(report.mainSessions.sessions[0], { subagentCorruptLines: 0, shareComplete: true });
  assert.strictEqual(report.skipped.corruptJson, 1);
});

test('mainSessions: a corrupt line in the parent transcript makes the session incomplete without inventing missing usage', () => {
  const report = mainJson(mainRoot({ extra: [BROKEN_LINE] }));
  const [entry] = report.mainSessions.sessions;
  fields(entry, { complete: false, usageMissingTurns: 0, corruptLines: 1, subagentCorruptLines: 0, shareComplete: false });
  fields(report.mainSessions.totals, { corruptLines: 1, usageMissingTurns: 0, incompleteSessions: 1, shareComplete: false });
  assert.strictEqual(report.skipped.corruptJson, 1);
  const text = runRoot(mainRoot({ extra: [BROKEN_LINE] })).stdout;
  assert.ok(!/0 turn\(s\) without usage/.test(text), text);
  assert.match(text, /^main sessions .*share \d\.\d{4} \(share UNKNOWN: parent transcript has corrupt lines\)$/m);
  assert.match(text, /^  session-0001: .*share \d\.\d{4} \(share UNKNOWN: parent transcript has corrupt lines\), cost \$\d\.\d{4}$/m);
});

test('mainSessions: text names parent corruption and missing usage together', () => {
  const root = mainRoot({ extra: [BROKEN_LINE, mainTurn('2026-11-05T04:00:00Z', 'missing-usage-and-corrupt', null)] });
  const report = mainJson(root);
  fields(report.mainSessions.sessions[0], { complete: false, usageMissingTurns: 1, corruptLines: 1, subagentUsageMissingTurns: 0, subagentSkippedDispatches: 0, subagentCorruptLines: 0, shareComplete: false });
  const text = runRoot(root).stdout;
  assert.match(text, /^main sessions .*share 0\.5000 UNKNOWN: 1 turn\(s\) without usage \(share UNKNOWN: parent transcript has corrupt lines; parent turns are missing usage\)$/m);
  assert.match(text, /^  session-0001: .*share 0\.5000 \(share UNKNOWN: parent transcript has corrupt lines; parent turns are missing usage\), cost \$0\.0032 UNKNOWN: 1 turn\(s\) without usage$/m);
});

test('mainSessions: a fully clean session reports zero corrupt counters and the documented key lists', () => {
  const report = mainJson(mainRoot());
  assert.deepStrictEqual(Object.keys(report.mainSessions.sessions[0]), SESSION_KEYS);
  assert.deepStrictEqual(Object.keys(report.mainSessions.totals), TOTAL_KEYS);
  fields(report.mainSessions.sessions[0], { corruptLines: 0, subagentCorruptLines: 0, shareComplete: true });
});

test('mainSessions: merge sums the corrupt-line counters and recomputes shareComplete', () => {
  const subCorrupt = () => {
    const root = mkdtemp();
    makeSession(root, {
      session: 'session-a',
      parentTurn: { model: OPUS, usage: MAIN_USAGE },
      dispatches: [{ ...arch('mc1', '2026-11-05T01:00:00Z'), records: [assistant({ ts: '2026-11-05T01:00:00Z', model: FABLE, effort: 'low' }), BROKEN_LINE] }],
    });
    return mainJson(root, [], 'host-a');
  };
  const a = subCorrupt();
  const b = mainJson(mainRoot({ extra: [BROKEN_LINE, BROKEN_LINE], session: 'session-b' }), [], 'host-b');
  const c = mainHost('host-c', 'session-c');
  fields(mergedJson([a, b]).mainSessions.totals, { corruptLines: 2, subagentCorruptLines: 1, shareComplete: false });
  assert.strictEqual(mergedJson([c, mainHost('host-d', 'session-d')]).mainSessions.totals.shareComplete, true);
  fields(mergedJson([a, c]).mainSessions.totals, { corruptLines: 0, subagentCorruptLines: 1, shareComplete: false });
});

test('mainSessions: merge rejects malformed corrupt-line counters and flags that contradict them', () => {
  const a = mainHost('host-a', 'session-a');
  const b = mainHost('host-b', 'session-b');
  const mutations = {
    'corruptLines missing': (c) => { delete c.mainSessions.sessions[0].corruptLines; },
    'subagentCorruptLines missing': (c) => { delete c.mainSessions.sessions[0].subagentCorruptLines; },
    'corruptLines negative': (c) => { c.mainSessions.sessions[0].corruptLines = -1; },
    'subagentCorruptLines fractional': (c) => { c.mainSessions.sessions[0].subagentCorruptLines = 0.5; },
    'corruptLines with complete true': (c) => { c.mainSessions.sessions[0].corruptLines = 1; },
    'corruptLines with shareComplete true': (c) => {
      c.mainSessions.sessions[0].corruptLines = 1;
      c.mainSessions.sessions[0].complete = false;
    },
    'subagentCorruptLines with shareComplete true': (c) => { c.mainSessions.sessions[0].subagentCorruptLines = 1; },
    'totals corruptLines missing': (c) => { delete c.mainSessions.totals.corruptLines; },
    'totals subagentCorruptLines missing': (c) => { delete c.mainSessions.totals.subagentCorruptLines; },
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const broken = clone(b);
    mutate(broken);
    assertRejected(mergeCli([a, broken]), name);
  }
});

test('mainSessions: merge rejects an orchestratorShare that contradicts the entry counters', () => {
  const a = mainHost('host-a', 'session-a');
  const b = mainHost('host-b', 'session-b');
  const mutations = {
    'share too high': (e) => { e.orchestratorShare = 0.9; },
    'share null with volume': (e) => { e.orchestratorShare = null; },
    'zero prompt with high share': (e) => { e.promptTokens = 0; e.orchestratorShare = 0.9; },
    'share without any volume': (e) => { e.promptTokens = 0; e.subagentPromptTokens = 0; e.orchestratorShare = 0.5; },
    'share off by rounding': (e) => { e.orchestratorShare = 0.500001; },
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const broken = clone(b);
    mutate(broken.mainSessions.sessions[0]);
    assertRejected(mergeCli([a, broken]), name);
  }
  const nullShare = clone(b);
  Object.assign(nullShare.mainSessions.sessions[0], { promptTokens: 0, subagentPromptTokens: 0, orchestratorShare: null });
  assert.strictEqual(mergeCli([a, nullShare], ['--json']).status, 0);
});

run('dispatch-telemetry-report');
